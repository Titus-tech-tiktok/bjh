const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { getMediaDuration } = require('./ffmpegEngine');

const DASHSCOPE = 'https://dashscope.aliyuncs.com';

async function downloadTo(url, destPath) {
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`音频下载失败 HTTP ${res.status}`);
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(destPath));
}

// 阿里云百炼 DashScope 语音合成（cosyvoice 异步任务模式）
async function synthesizeTTS({ apiKey, model, voice, text, outDir, fileName, ffprobePath }) {
  if (!apiKey) throw new Error('缺少 DashScope API Key');
  if (!text) throw new Error('合成文本为空');
  fs.mkdirSync(outDir, { recursive: true });

  const submit = await fetch(`${DASHSCOPE}/api/v1/services/audio/tts/task`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: model || 'cosyvoice-v1',
      input: { text },
      parameters: { voice: voice || 'longxiaochun' },
    }),
  });
  if (!submit.ok) {
    const msg = await submit.text().catch(() => '');
    throw new Error(`百炼 TTS 提交失败 HTTP ${submit.status}：${msg.slice(0, 200)}`);
  }
  const sub = await submit.json();
  const taskId = sub?.output?.task_id;
  if (!taskId) throw new Error('百炼 TTS 未返回任务 ID');

  let audioUrl = null;
  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const r = await fetch(`${DASHSCOPE}/api/v2/tasks/${taskId}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    if (!r.ok) continue;
    const d = await r.json();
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
  const durationSec = await getMediaDuration(dest, ffprobePath);
  return {
    name: fileName,
    path: dest,
    durationSec: Number(durationSec.toFixed(1)),
  };
}

module.exports = { synthesizeTTS };
