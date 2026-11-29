/**
 * 本地配音通道：调用 VoiceStudio 的 OpenAI 兼容接口（127.0.0.1:3900）
 *
 * 与 bailian.js 的 synthesizeTTS 返回结构完全一致：{ name, path, durationSec }
 * 这样上层 App.tsx 不用改调用方式，只需要在设置里切「配音来源」。
 *
 * 关键点：
 *  - 接口返回的是 mp3，但为防万一仍按内容嗅探（和 bailian 同样的教训）
 *  - 生成前确保 VoiceStudio 已就绪（必要时自动拉起）
 *  - 失败必须抛出可读原因，不静默
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const BASE_URL = 'http://127.0.0.1:3900';

// GPU 工作进程默认只有 1 个，并发请求会撞 429。
// 服务端明确说「未启动、可安全重试」，所以这里自动等一下再试。
const MAX_SATURATED_RETRY = 4;

/** 发一个 HTTP 请求，返回 { status, body(Buffer), text } */
function request(urlStr, { method = 'GET', headers = {}, body = null, timeoutMs = 240000 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const chunks = [];
    const req = http.request(
      {
        host: u.hostname,
        port: u.port || 80,
        path: u.pathname + u.search,
        method,
        headers,
      },
      (res) => {
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const buf = Buffer.concat(chunks);
          resolve({ status: res.statusCode, body: buf, text: buf.toString('utf8') });
        });
      }
    );
    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒）`));
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

/** 健康检查 */
async function isReady() {
  try {
    const r = await request(`${BASE_URL}/health`, { timeoutMs: 3000 });
    if (r.status !== 200) return false;
    const j = JSON.parse(r.text);
    return j && j.status === 'ok';
  } catch (_) {
    return false;
  }
}

/** 列出可用音色 */
async function listLocalVoices() {
  const r = await request(`${BASE_URL}/v1/audio/voices`, { timeoutMs: 10000 });
  if (r.status !== 200) {
    throw new Error(`读取本地音色失败 HTTP ${r.status}：${r.text.slice(0, 200)}`);
  }
  const j = JSON.parse(r.text);
  return (j.voices || []).map((v) => ({
    id: v.voice_id,
    name: v.name || v.voice_id,
    type: v.type || 'unknown',
  }));
}

/**
 * 合成语音。返回结构与 bailian.synthesizeTTS 一致。
 * @param {{ text:string, voice:string, model?:string, outDir:string, fileName:string,
 *           ffprobePath?:string, ensureReady?:()=>Promise<any> }} p
 */
async function synthesizeLocalTTS(p) {
  const {
    text,
    voice,
    model = 'tts-1',
    outDir,
    fileName,
    ffprobePath,
    ensureReady,
  } = p || {};

  if (!text || !String(text).trim()) {
    throw new Error('配音文本为空，无法合成');
  }
  const attempt = Number((p && p._attempt) || 1);
  if (!voice) {
    throw new Error('未选择本地音色。请在设置里点「读取本地音色」选一个。');
  }
  if (!outDir) {
    throw new Error('未指定配音输出目录');
  }

  // 确保服务在跑（上层可注入 ensureReady 以便自动拉起）
  if (!(await isReady())) {
    if (typeof ensureReady === 'function') {
      const r = await ensureReady();
      if (!r || !r.ok) {
        throw new Error(
          `本地配音服务未就绪：${(r && r.error) || 'VoiceStudio 未启动'}\n` +
            `请确认已安装 VoiceStudio，或手动打开它后重试。`
        );
      }
    } else {
      throw new Error(
        `本地配音服务未就绪（${BASE_URL}）。请先打开 VoiceStudio，或在设置里切换回云端配音。`
      );
    }
  }

  fs.mkdirSync(outDir, { recursive: true });

  const payload = JSON.stringify({
    model,
    input: String(text),
    voice: String(voice),
    response_format: 'mp3',
  });

  const t0 = Date.now();
  const r = await request(`${BASE_URL}/v1/audio/speech`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(payload),
    },
    body: payload,
    timeoutMs: 300000,
  });
  const elapsed = ((Date.now() - t0) / 1000).toFixed(1);

  if (r.status !== 200) {
    let msg = r.text;
    try {
      const j = JSON.parse(r.text);
      msg = (j.error && j.error.message) || j.detail || r.text;
    } catch (_) { /* 保留原文 */ }

    // 429：本地 GPU 工作进程被占满，服务端明确说「请求未启动，可直接重试」
    // 这不是失败，是排队。自动重试几次，仍不行再把原话交给上层。
    const saturated = r.status === 429 && /saturated|already queued/i.test(String(msg));
    if (saturated) {
      const waitMs = 18000;
      if (attempt < MAX_SATURATED_RETRY) {
        console.warn(`[localTts] GPU 队列满，${waitMs / 1000}s 后重试（第 ${attempt}/${MAX_SATURATED_RETRY - 1} 次）`);
        await new Promise((res) => setTimeout(res, waitMs));
        return synthesizeLocalTTS({ ...p, _attempt: attempt + 1 });
      }
      throw new Error(
        `本地配音排队超时：GPU 工作进程被占满（重试 ${MAX_SATURATED_RETRY - 1} 次仍未空闲）。\n` +
          `处理办法：① 把「同时生成」的数量调小到 1~2；② 或稍后再试。\n` +
          `服务端原话：${String(msg).slice(0, 300)}`
      );
    }

    throw new Error(`本地配音合成失败 HTTP ${r.status}（耗时 ${elapsed}s）：${String(msg).slice(0, 400)}`);
  }
  if (!r.body || r.body.length < 1024) {
    throw new Error(`本地配音返回内容异常（仅 ${r.body ? r.body.length : 0} 字节），可能服务异常`);
  }

  // 按内容判断真实格式（沿用 bailian 的教训：绝不留下名实不符的文件）
  const head = r.body;
  let realExt = 'mp3';
  if (head[0] === 0x52 && head[1] === 0x49 && head[2] === 0x46 && head[3] === 0x46) realExt = 'wav';
  else if (head[0] === 0x4f && head[1] === 0x67 && head[2] === 0x67 && head[3] === 0x53) realExt = 'ogg';

  const wantedExt = path.extname(fileName || 'voice.mp3').replace('.', '').toLowerCase() || 'mp3';
  const finalName = realExt === wantedExt ? fileName : `${path.basename(fileName || 'voice', path.extname(fileName || '.mp3'))}.${realExt}`;
  const dest = path.join(outDir, finalName);
  fs.writeFileSync(dest, r.body);

  // 量真实时长
  let durationSec = 0;
  try {
    const { execFileSync } = require('child_process');
    const probe = ffprobePath || 'ffprobe';
    const out = execFileSync(
      probe,
      ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', dest],
      { encoding: 'utf8', windowsHide: true, timeout: 20000 }
    );
    durationSec = Number(Number(out.trim()).toFixed(1)) || 0;
  } catch (e) {
    throw new Error(`配音已生成但读取时长失败：${e && e.message ? e.message : e}\n文件：${dest}`);
  }
  if (!durationSec || durationSec <= 0) {
    throw new Error(`配音文件时长为 0，合成无效：${dest}`);
  }

  return {
    name: finalName,
    path: dest,
    durationSec,
    source: 'local',
    elapsedSec: Number(elapsed),
  };
}

/** 试听：合成一句短话到临时目录，返回路径 */
async function auditionLocalVoice({ voice, text, outDir, fileName, ffprobePath, ensureReady }) {
  return synthesizeLocalTTS({
    text: text || '这是一段试听，用来确认音色是否正常。',
    voice,
    model: 'tts-1',
    outDir,
    fileName: fileName || '试听.mp3',
    ffprobePath,
    ensureReady,
  });
}

module.exports = {
  synthesizeLocalTTS,
  auditionLocalVoice,
  listLocalVoices,
  isReady,
  BASE_URL,
};
