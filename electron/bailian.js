const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { randomUUID } = require('crypto');
const WebSocket = require('ws');
const { getMediaDuration, registerChild } = require('./ffmpegEngine');
const { netRequest } = require('./proxySetup');

const DASHSCOPE = 'https://dashscope.aliyuncs.com';

// ============================================================
// 音色与模型的对应关系（关键：两套音色体系不能混用）
// CosyVoice 用 longxiaochun 这类 "long" 前缀音色
// Qwen TTS 用 Cherry / Serena 这类英文名音色
// 混用会返回 HTTP 400 "url error"，极难排查。
// ============================================================
const COSY_DEFAULT_VOICE = 'longxiaochun';

const QWEN_VOICES = [
  { id: 'Cherry',   name: 'Cherry · 亲和女声' },
  { id: 'Serena',   name: 'Serena · 温柔女声' },
  { id: 'Ethan',    name: 'Ethan · 阳光男声' },
  { id: 'Chelsie',  name: 'Chelsie · 甜美女声' },
  { id: 'Dylan',    name: 'Dylan · 北京男声' },
  { id: 'Jada',     name: 'Jada · 上海女声' },
  { id: 'Sunny',    name: 'Sunny · 四川女声' },
  { id: 'Rocky',    name: 'Rocky · 粤语男声' },
  { id: 'Kiki',     name: 'Kiki · 粤语女声' },
  { id: 'Eric',     name: 'Eric · 四川男声' },
];
const QWEN_DEFAULT_VOICE = 'Cherry';

const QWEN_VOICE_IDS = new Set(QWEN_VOICES.map((v) => v.id.toLowerCase()));
const COSY_VOICE_HINT = /^(long|cosy)/i;

// ============================================================
// 真实可用的 TTS 模型白名单（实测确认）
// qwen-audio-3.0-tts-flash 是【音色 ID 前缀】，不是模型名！
// 用它当 model 会返回 HTTP 400 "url error, please check url"
// 这是本项目最容易踩的坑，必须拦截并自动纠正。
// ============================================================
const KNOWN_TTS_MODELS = [
  { id: 'qwen3-tts-flash', name: 'qwen3-tts-flash（通义千问3 TTS 推荐）' },
  { id: 'qwen3-tts-instruct-flash', name: 'qwen3-tts-instruct-flash（支持指令控制）' },
  { id: 'cosyvoice-v2', name: 'cosyvoice-v2' },
  { id: 'cosyvoice-v1', name: 'cosyvoice-v1' },
];
const DEFAULT_TTS_MODEL = 'qwen3-tts-flash';

// 常见错误模型名 → 正确模型名的映射
const MODEL_ALIAS = {
  'qwen-audio-3.0-tts-flash': 'qwen3-tts-flash',
  'qwen-audio-3.1-tts-plus': 'qwen3-tts-flash',
  'qwen-audio-tts': 'qwen3-tts-flash',
  'qwen-tts': 'qwen3-tts-flash',
  'qwen3-tts': 'qwen3-tts-flash',
};

/**
 * 纠正模型名。返回 { model, adjusted, reason }
 * 若无匹配则用默认模型。
 */
function resolveTtsModel(rawModel) {
  const m = String(rawModel || '').trim();
  if (!m) return { model: DEFAULT_TTS_MODEL, adjusted: false };
  const lower = m.toLowerCase();
  if (MODEL_ALIAS[lower]) {
    return {
      model: MODEL_ALIAS[lower],
      adjusted: true,
      reason: `模型名 "${m}" 不是有效的 TTS 模型（它是音色 ID 前缀），已改用 ${MODEL_ALIAS[lower]}`,
    };
  }
  if (KNOWN_TTS_MODELS.some((x) => x.id === lower)) {
    return { model: m, adjusted: false };
  }
  return { model: m, adjusted: false };
}

// 判断某音色是否适用于该模型族；不适用时返回推荐音色
function resolveVoiceForModel({ model, voice }) {
  const isQwen = /^qwen/i.test(String(model || ''));
  const v = String(voice || '').trim();
  if (isQwen) {
    if (!v) return { voice: QWEN_DEFAULT_VOICE, adjusted: false };
    if (QWEN_VOICE_IDS.has(v.toLowerCase())) return { voice: v, adjusted: false };
    // 克隆音色 ID 也允许（形如 qwen-audio-3.0-tts-flash-xxxx）
    if (/^qwen/i.test(v)) return { voice: v, adjusted: false };
    return { voice: QWEN_DEFAULT_VOICE, adjusted: true, reason: `音色 "${v}" 不适用于 Qwen 系列，已改用 ${QWEN_DEFAULT_VOICE}` };
  }
  if (!v) return { voice: COSY_DEFAULT_VOICE, adjusted: false };
  if (COSY_VOICE_HINT.test(v) || /^cosyvoice/i.test(v)) return { voice: v, adjusted: false };
  // 克隆音色 ID（cosyvoice-v2-xxx）也走这里
  if (QWEN_VOICE_IDS.has(v.toLowerCase())) {
    return { voice: COSY_DEFAULT_VOICE, adjusted: true, reason: `音色 "${v}" 是 Qwen 音色，不适用于 CosyVoice，已改用 ${COSY_DEFAULT_VOICE}` };
  }
  return { voice: v, adjusted: false };
}
// 从克隆音色 ID 前缀推断对应模型（接口未返回 target_model 时的兜底）
// 例：qwen-audio-3.0-tts-flash-7f3a -> qwen-audio-3.0-tts-flash；cosyvoice-v2-xxx -> cosyvoice-v2
function deriveModelFromVoiceId(voiceId) {
  const s = String(voiceId || '');
  const cosy = s.match(/^(cosyvoice-v[\d.]+(?:-(?:flash|plus))?)/i);
  if (cosy) return cosy[1];
  const qwen = s.match(/^(qwen[a-z0-9.\-]*?-tts(?:-[a-z]+)*)/i);
  if (qwen) return qwen[1];
  return '';
}

// ============================================================
// 【修复】扩展名必须和真实内容一致。
// 实测事故：qwen3-tts-flash 的响应体是 pcm_s16le / 24000Hz / 单声道（WAV），
// 但旧代码把字节直接写进 `音频缓存\<id>.mp3`，于是磁盘上出现"名字 .mp3、内容是 WAV"。
// 后果有两个，都已实测确认：
//   1) 体积大 10 倍以上（60 秒配音 2.9MB，同内容真 mp3 约 240KB）；
//   2) 下游任何按扩展名解析的播放器/平台都会踩坑。
// 处理规则（按内容判断，不看扩展名）：
//   - 识别出是真的 mp3（ID3 或 0xFF 帧同步）→ 原样保留
//   - 识别出是 RIFF/WAVE → 用 ffmpeg 转成真 mp3（24k 单声道保持）
//   - 转码失败 → 老老实实存成 .wav，并把原因写进 notices，绝不留下名实不符的文件
// ============================================================
function sniffAudioKind(buf) {
  if (!buf || buf.length < 12) return 'unknown';
  // 'ID3' 标签
  if (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) return 'mp3';
  // MPEG 帧同步：0xFF 后高 3 位全 1
  if (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0) return 'mp3';
  // RIFF....WAVE
  if (
    buf[0] === 0x52 && buf[1] === 0x49 && buf[2] === 0x46 && buf[3] === 0x46 &&
    buf[8] === 0x57 && buf[9] === 0x41 && buf[10] === 0x56 && buf[11] === 0x45
  ) return 'wav';
  return 'unknown';
}

// 用 ffmpeg 把任意音频转成真 mp3（24k 单声道，与 DashScope 输出规格一致）
function transcodeToMp3({ ffmpegPath, srcPath, destPath }) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath || 'ffmpeg', [
      '-y', '-hide_banner', '-loglevel', 'error',
      '-i', srcPath,
      '-vn', '-ac', '1', '-ar', '24000',
      '-c:a', 'libmp3lame', '-q:a', '4',
      destPath,
    ], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    registerChild(child);
    let errLog = '';
    child.stderr.on('data', (c) => { errLog += c.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) return resolve();
      reject(new Error(`转码失败（退出码 ${code}）：${errLog.slice(-300)}`));
    });
  });
}

// 把音频字节安全落盘：确保文件名后缀与真实内容一致。
// 返回 { finalPath, finalFileName, notices }
async function writeAudioConsistent({ buf, outDir, fileName, ffmpegPath, notices }) {
  const baseNoExt = fileName.replace(/\.[^./\\]+$/, '');
  const kind = sniffAudioKind(buf);

  if (kind === 'mp3') {
    const dest = path.join(outDir, `${baseNoExt}.mp3`);
    atomicWrite(dest, buf);
    return { finalPath: dest, finalFileName: `${baseNoExt}.mp3` };
  }

  if (kind === 'wav') {
    // 先落到临时 .wav，再尝试转 mp3
    const tmpWav = path.join(outDir, `${baseNoExt}.__tmp.wav`);
    fs.writeFileSync(tmpWav, buf);
    const mp3Dest = path.join(outDir, `${baseNoExt}.mp3`);
    try {
      await transcodeToMp3({ ffmpegPath, srcPath: tmpWav, destPath: mp3Dest });
      const st = fs.statSync(mp3Dest);
      if (!st || st.size <= 1024) throw new Error('转码输出为空或过小');
      try { fs.unlinkSync(tmpWav); } catch { /* ignore */ }
      return { finalPath: mp3Dest, finalFileName: `${baseNoExt}.mp3` };
    } catch (err) {
      // 转码失败：保留 wav、如实改名，并说明原因。绝不留下"名叫 mp3 实为 wav"。
      const wavDest = path.join(outDir, `${baseNoExt}.wav`);
      try {
        if (fs.existsSync(mp3Dest)) fs.unlinkSync(mp3Dest);
        fs.renameSync(tmpWav, wavDest);
      } catch {
        /* 改名失败则保持临时名，下面 finalize 会因读不到时长而报错 */
      }
      notices.push(
        `配音已保存为 ${baseNoExt}.wav（未转成 mp3）：${(err && err.message) || err}。` +
        `文件可正常使用，但体积比 mp3 大，如需压缩请稍后重试。`
      );
      return { finalPath: wavDest, finalFileName: `${baseNoExt}.wav` };
    }
  }

  // 认不出的格式：按原扩展名存，把实情告诉用户
  notices.push(
    `配音文件格式无法识别（既不是 mp3 也不是 wav），已按原文件名 ${fileName} 保存，` +
    `如果播放异常请改用其它 TTS 模型。`
  );
  const dest = path.join(outDir, fileName);
  atomicWrite(dest, buf);
  return { finalPath: dest, finalFileName: fileName };
}

// 原子写：先写 .tmp 再 rename。
// 为什么音频也要这样：写大文件要几秒，这期间目标文件名以 0 字节存在，
// 用户点「打开成品目录」会看到打不开的空音频；中途崩溃还会永久留下半截文件。
function atomicWrite(destPath, buf) {
  const tmp = `${destPath}.tmp`;
  try {
    fs.writeFileSync(tmp, buf);
    fs.renameSync(tmp, destPath); // 同盘原子替换
  } catch (err) {
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* ignore */ }
    throw err;
  }
}

async function downloadTo(url, destPath) {
  const res = await netRequest(url, { timeout: 180000 });
  if (res.status < 200 || res.status >= 300 || !res.buffer || res.buffer.length === 0) {
    throw new Error(`音频下载失败 HTTP ${res.status}`);
  }
  fs.writeFileSync(destPath, res.buffer);
}

// 统一收尾：读取精确时长并返回结果
async function finalizeAudio(dest, fileName, ffprobePath) {
  const durationSec = await getMediaDuration(dest, ffprobePath).catch(() => 0);
  return {
    name: fileName,
    path: dest,
    durationSec: Number(Number(durationSec).toFixed(1)),
  };
}

// Qwen 系列模型：HTTP 非流式合成
// POST https://dashscope.aliyuncs.com/api/v1/services/aigc/multimodal-generation/generation
// body: { model, input: { text, voice } }，响应 output.audio.url 或 output.audio.data(base64)
async function synthesizeQwenTTS({ apiKey, model, voice, text, outDir, fileName, ffprobePath, ffmpegPath, notices }) {
  // 关键修正：Qwen 系列只认 Cherry/Serena 这类音色，不能沿用 CosyVoice 的 longxiaochun
  const resolved = resolveVoiceForModel({ model, voice });
  const res = await netRequest(`${DASHSCOPE}/api/v1/services/aigc/multimodal-generation/generation`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model,
      input: { text, voice: resolved.voice },
    }),
    timeout: 120000,
  });
  const data = res.json();
  if (res.status < 200 || res.status >= 300) {
    const msg = data?.message || data?.code || res.text.slice(0, 200);
    // 克隆音色不被当前模型授权时，自动回退到系统音色重试一次
    const isCloneVoice = /^qwen.*-(?=[0-9a-f]{8,})/i.test(resolved.voice) && resolved.voice.split('-').length > 5;
    const voiceNotAllowed = /voice does not exist|not licensed|Invalid voice/i.test(String(msg));
    if (voiceNotAllowed && isCloneVoice && resolved.voice !== QWEN_DEFAULT_VOICE) {
      console.warn(`[TTS] 克隆音色 ${resolved.voice} 不被 ${model} 授权，回退到 ${QWEN_DEFAULT_VOICE}`);
      const retry = await netRequest(`${DASHSCOPE}/api/v1/services/aigc/multimodal-generation/generation`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({ model, input: { text, voice: QWEN_DEFAULT_VOICE } }),
        timeout: 120000,
      });
      const retryData = retry.json();
      if (retry.status >= 200 && retry.status < 300) {
        let buf2;
        const a2 = retryData?.output?.audio;
        if (a2?.url) {
          const rr = await netRequest(a2.url, { timeout: 120000 });
          buf2 = rr.buffer;
        } else if (a2?.data) {
          buf2 = Buffer.from(a2.data, 'base64');
        }
        if (buf2 && buf2.length > 0) {
          const w2 = await writeAudioConsistent({ buf: buf2, outDir, fileName, ffmpegPath, notices });
          return finalizeAudio(w2.finalPath, w2.finalFileName, ffprobePath);
        }
      }
      throw new Error(
        `音色不可用：克隆音色 "${resolved.voice}" 未被模型 "${model}" 授权，` +
        `自动改用系统音色也失败了。建议在设置里选「系统音色」中的 Cherry/Serena`
      );
    }
    const hint = resolved.adjusted ? `（音色已自动纠正为 ${resolved.voice}）` : '';
    throw new Error(`Qwen TTS 失败 HTTP ${res.status}${hint}：${msg}`);
  }
  const audio = data?.output?.audio;
  let buf;
  if (audio?.url) {
    const r = await netRequest(audio.url, { timeout: 120000 });
    if (r.status < 200 || r.status >= 300) throw new Error(`Qwen 音频下载失败 HTTP ${r.status}`);
    buf = r.buffer;
  } else if (audio?.data) {
    buf = Buffer.from(audio.data, 'base64');
  } else {
    throw new Error(`Qwen TTS 响应缺少音频数据：${JSON.stringify(data).slice(0, 200)}`);
  }
  if (!buf || buf.length === 0) throw new Error('Qwen TTS 返回音频为空');
  const w = await writeAudioConsistent({ buf, outDir, fileName, ffmpegPath, notices });
  return finalizeAudio(w.finalPath, w.finalFileName, ffprobePath);
}

// CosyVoice 系列模型：DashScope WebSocket 实时合成
// wss://dashscope.aliyuncs.com/api-ws/v1/inference ，二进制帧即音频流，保存为 mp3
function synthesizeCosyVoiceWS({ apiKey, model, voice, text, outDir, fileName, ffprobePath }) {
  const url = 'wss://dashscope.aliyuncs.com/api-ws/v1/inference';
  const taskId = randomUUID();
  const dest = path.join(outDir, fileName);
  const fileStream = fs.createWriteStream(dest);
  const WS_TIMEOUT = 60000;

  return new Promise((resolve, reject) => {
    let settled = false;
    let ws = null;
    let timer = null;
    let bytesReceived = 0;

    const cleanup = () => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (ws) {
        try { ws.removeAllListeners(); } catch {}
        try { ws.close(); } catch {}
        ws = null;
      }
    };
    const fail = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      fileStream.end(() => {
        try { if (fs.existsSync(dest) && bytesReceived === 0) fs.unlinkSync(dest); } catch {}
        reject(err);
      });
    };
    const succeed = () => {
      if (settled) return;
      settled = true;
      cleanup();
      fileStream.end(async () => {
        try {
          resolve(await finalizeAudio(dest, fileName, ffprobePath));
        } catch (e) {
          reject(e);
        }
      });
    };

    try {
      ws = new WebSocket(url, { headers: { Authorization: `Bearer ${apiKey}` } });
    } catch (e) {
      return fail(new Error(`CosyVoice WS 初始化失败：${e?.message || e}`));
    }

    timer = setTimeout(() => fail(new Error('CosyVoice WS 合成超时（60s）')), WS_TIMEOUT);

    ws.on('open', () => {
      ws.send(
        JSON.stringify({
          header: { action: 'run-task', task_id: taskId, streaming: 'duplex' },
          payload: {
            task_group: 'audio',
            task: 'tts',
            function: 'SpeechSynthesizer',
            // 不再写 `model || 'cosyvoice-v1'`：synthesizeTTS 入口已经用 resolveTtsModel
            // 纠正过模型名，这里再兜底就是死代码，还会造成"两套规则"的误解。
            model,
            parameters: { voice: resolveVoiceForModel({ model, voice }).voice, format: 'mp3', sample_rate: 22050 },
            input: {},
          },
        })
      );
    });

    ws.on('message', (data, isBinary) => {
      if (isBinary) {
        bytesReceived += data.length;
        fileStream.write(data);
        return;
      }
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { return; }
      const event = msg?.header?.event;
      if (event === 'task-started') {
        ws.send(
          JSON.stringify({
            header: { action: 'continue-task', task_id: taskId, streaming: 'duplex' },
            payload: { input: { text } },
          })
        );
      } else if (event === 'task-finished') {
        ws.send(
          JSON.stringify({
            header: { action: 'finish-task', task_id: taskId, streaming: 'duplex' },
            payload: { input: {} },
          })
        );
        // 兜底：若服务端未及时关闭连接，3 秒后按已接收数据收尾
        // 【修复 P2-3】原来这个 timer 从不清理，succeed/fail 之后仍会触发。
        // 现在挂到 timer 变量上，由 cleanup() 里的 clearTimeout 一并清掉。
        if (timer) { clearTimeout(timer); timer = null; }
        timer = setTimeout(() => {
          timer = null;
          if (!settled && bytesReceived > 0) succeed();
        }, 3000);
      } else if (event === 'task-failed') {
        fail(
          new Error(
            `CosyVoice WS 任务失败：${msg?.header?.error_message || JSON.stringify(msg).slice(0, 200)}`
          )
        );
      }
    });

    ws.on('error', (err) => fail(new Error(`CosyVoice WS 连接错误：${err?.message || err}`)));
    ws.on('close', (code) => {
      if (settled) return;
      if (bytesReceived > 0) {
        succeed();
      } else {
        fail(new Error(`CosyVoice WS 连接已关闭（code=${code}）但未收到音频数据`));
      }
    });
  });
}

// CosyVoice 兼容回退：异步任务模式（适用于暂不支持 WebSocket 的旧模型，如 cosyvoice-v1）
// 【修复】原来这里用裸 fetch 发请求和轮询，有两个问题：
//   1) 不走 netRequest，配了代理的用户这条通道直接连不上（而 WS 通道走的是同一套代理配置，
//      于是"两条通道都失败"，用户完全不知道为什么）；
//   2) 裸 fetch 没有超时，任务卡住时轮询会一直挂着，最长 120×2 秒。
// 现在两个请求都改走 netRequest（统一代理、统一超时）。
async function synthesizeCosyVoiceTask({ apiKey, model, voice, text, outDir, fileName, ffprobePath }) {
  const submit = await netRequest(`${DASHSCOPE}/api/v1/services/audio/tts/task`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      // 同上：入口已纠正模型名，这里不再写 `model || 'cosyvoice-v1'` 死兜底。
      model,
      input: { text },
      parameters: { voice: resolveVoiceForModel({ model, voice }).voice },
    }),
    timeout: 120000,
  });
  if (submit.status < 200 || submit.status >= 300) {
    const msg = String(submit.text || '').slice(0, 200);
    throw new Error(`百炼 TTS 提交失败 HTTP ${submit.status}：${msg}`);
  }
  const sub = submit.json();
  const taskId = sub?.output?.task_id;
  if (!taskId) throw new Error('百炼 TTS 未返回任务 ID');

  let audioUrl = null;
  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const r = await netRequest(`${DASHSCOPE}/api/v2/tasks/${taskId}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      timeout: 30000,
    });
    if (r.status < 200 || r.status >= 300) continue;
    const d = r.json();
    const status = d?.output?.task_status;
    if (status === 'SUCCEEDED') {
      audioUrl = d?.output?.results?.[0]?.url;
      break;
    }
    if (status === 'FAILED') {
      throw new Error(`百炼 TTS 任务失败: ${JSON.stringify(d?.output || {}).slice(0, 200)}`);
    }
  }
  if (!audioUrl) throw new Error('百炼 TTS 等待超时');

  const dest = path.join(outDir, fileName);
  await downloadTo(audioUrl, dest);
  return finalizeAudio(dest, fileName, ffprobePath);
}

// 统一入口：按模型名前缀分流到对应协议，避免 404 Model not exist
async function synthesizeTTS({ apiKey, model, voice, text, outDir, fileName, ffprobePath, ffmpegPath }) {
  if (!apiKey) throw new Error('缺少 DashScope API Key');
  if (!text) throw new Error('合成文本为空');
  fs.mkdirSync(outDir, { recursive: true });

  // 先纠正模型名：qwen-audio-3.0-tts-flash 这类“音色前缀”不能当模型用
  const modelFix = resolveTtsModel(model);
  if (modelFix.adjusted) {
    console.warn('[TTS]', modelFix.reason);
  }
  model = modelFix.model;

  // 【修复 P1-2】音色被自动纠正时，不能只在控制台 log 一句。
  // 用户选了 longxiaochun 却听到 Cherry，必须能立刻知道为什么。
  // 这里把纠正结果挂到返回对象上，由界面显示黄字。
  const voiceFix = resolveVoiceForModel({ model, voice });
  const notices = [];
  if (modelFix.adjusted && modelFix.reason) notices.push(modelFix.reason);
  if (voiceFix.adjusted && voiceFix.reason) notices.push(voiceFix.reason);
  const attach = (r) => ({ ...r, notices, effectiveModel: model, effectiveVoice: voiceFix.voice });

  const m = String(model).toLowerCase();
  if (m.startsWith('qwen')) {
    const r = await synthesizeQwenTTS({ apiKey, model, voice, text, outDir, fileName, ffprobePath, ffmpegPath, notices });
    return attach(r);
  }
  // cosyvoice 及其他：优先 WebSocket 实时合成，失败再回退异步任务模式。
  // 【修复 P0-1】原来 catch 不带参数，WebSocket 通道的真实失败原因被整段丢掉，
  // 用户只能看到异步通道的报错，排查方向全错。
  // 现在两个通道都失败时，把「两个原因」一起报出来。
  let wsErr = null;
  try {
    const r = await synthesizeCosyVoiceWS({ apiKey, model, voice, text, outDir, fileName, ffprobePath });
    return attach(r);
  } catch (err) {
    wsErr = err;
    console.warn(`[TTS] WebSocket 通道失败，改试异步任务通道：${err?.message || err}`);
  }
  try {
    const r = await synthesizeCosyVoiceTask({ apiKey, model, voice, text, outDir, fileName, ffprobePath });
    return attach(r);
  } catch (taskErr) {
    const wsMsg = String(wsErr?.message || wsErr || '未知');
    const taskMsg = String(taskErr?.message || taskErr || '未知');
    throw new Error(
      `配音合成失败（两条通道都失败）。\n` +
      `WebSocket 通道失败原因：${wsMsg}\n` +
      `异步任务通道失败原因：${taskMsg}\n` +
      `请到「设置 → 阿里云百炼语音接口」检查 API Key 与音色配置。`
    );
  }
}

module.exports = { synthesizeTTS, deriveModelFromVoiceId, resolveVoiceForModel, resolveTtsModel, QWEN_VOICES, COSY_DEFAULT_VOICE, QWEN_DEFAULT_VOICE, KNOWN_TTS_MODELS, DEFAULT_TTS_MODEL };
