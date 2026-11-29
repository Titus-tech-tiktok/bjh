const fs = require('fs');
const path = require('path');
const { generateScripts } = require('./deepseek');
const { synthesizeTTS, deriveModelFromVoiceId, QWEN_VOICES, QWEN_DEFAULT_VOICE, COSY_DEFAULT_VOICE, KNOWN_TTS_MODELS, DEFAULT_TTS_MODEL } = require('./bailian');
const { getMediaDuration } = require('./ffmpegEngine');

const DASHSCOPE = 'https://dashscope.aliyuncs.com';

async function fetchJson(url, opts = {}) {
  // 统一走代理出口：DashScope 国内可直连，但经代理同样可用，保持一致行为
  const { netRequest } = require('./proxySetup');
  const res = await netRequest(url, {
    method: opts.method || 'GET',
    headers: opts.headers || {},
    body: opts.body,
    timeout: 90000,
  });
  const text = res.text;
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`HTTP ${res.status}: ${text.slice(0, 300)}`);
  }
  return data;
}

// 申请百炼临时存储上传凭证 → 直传 OSS → 返回 oss:// 临时地址（48 小时有效）
async function uploadToTempOss({ apiKey, model, filePath }) {
  if (!apiKey) throw new Error('缺少 DashScope API Key');
  if (!filePath || !fs.existsSync(filePath)) throw new Error('待上传文件不存在');

  const policy = await fetchJson(
    `${DASHSCOPE}/api/v1/uploads?action=getPolicy&model=${encodeURIComponent(model)}`,
    {
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
    }
  );
  const d = policy && policy.data;
  if (!d || !d.upload_host || !d.upload_dir) {
    throw new Error('获取百炼上传凭证失败');
  }

  const fileName = path.basename(filePath);
  const key = `${d.upload_dir}/${fileName}`;
  const buf = fs.readFileSync(filePath);

  const form = new FormData();
  form.append('OSSAccessKeyId', d.oss_access_key_id);
  form.append('Signature', d.signature);
  form.append('policy', d.policy);
  if (d.x_oss_object_acl) form.append('x-oss-object-acl', d.x_oss_object_acl);
  if (d.x_oss_forbid_overwrite) form.append('x-oss-forbid-overwrite', d.x_oss_forbid_overwrite);
  form.append('key', key);
  form.append('success_action_status', '200');
  // OSS 表单上传要求 file 字段位于最后
  form.append('file', new Blob([buf]), fileName);

  const up = await fetch(d.upload_host, { method: 'POST', body: form });
  if (!up.ok) {
    const t = await up.text().catch(() => '');
    throw new Error(`上传至百炼临时存储失败 HTTP ${up.status}：${t.slice(0, 200)}`);
  }
  return `oss://${key}`;
}

// 阿里云百炼语音识别：本地音频 → 临时 OSS → 提交转写任务 → 轮询 → 下载结果文本
async function transcribeAudio({ apiKey, model, filePath }) {
  const asrModel = model || 'paraformer-v2';
  const fileUrl = await uploadToTempOss({ apiKey, model: asrModel, filePath });

  const submit = await fetchJson(`${DASHSCOPE}/api/v1/services/audio/asr/transcription`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
      'X-DashScope-Async': 'enable',
      'X-DashScope-OssResourceResolve': 'enable',
    },
    body: JSON.stringify({
      model: asrModel,
      input: { file_urls: [fileUrl] },
      parameters: { channel_id: [0], language_hints: ['zh', 'en'] },
    }),
  });
  const taskId = submit && submit.output && submit.output.task_id;
  if (!taskId) throw new Error('百炼 ASR 未返回任务 ID');

  let transcriptionUrl = null;
  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 2500));
    const q = await fetchJson(`${DASHSCOPE}/api/v1/tasks/${taskId}`, {
      headers: { Authorization: `Bearer ${apiKey}` },
    });
    const status = q && q.output && q.output.task_status;
    if (status === 'SUCCEEDED') {
      const result = (q.output && q.output.results && q.output.results[0]) || {};
      if (result.subtask_status === 'FAILED') {
        throw new Error(`百炼 ASR 子任务失败: ${result.message || result.code || ''}`);
      }
      transcriptionUrl = result.transcription_url;
      break;
    }
    if (status === 'FAILED') {
      throw new Error(`百炼 ASR 任务失败: ${JSON.stringify(q.output || {}).slice(0, 200)}`);
    }
  }
  if (!transcriptionUrl) throw new Error('百炼 ASR 等待超时');

  // 【修复 P2-2】原来用裸 fetch，代理模式下会直连超时（用户开了代理就下不来转写结果）。
  // 统一走 netRequest，和其余请求保持一致的行为。
  const tr = await netRequest(transcriptionUrl, { timeout: 120000 });
  if (tr.status < 200 || tr.status >= 300) throw new Error(`下载转写结果失败 HTTP ${tr.status}`);
  const trData = tr.json();
  const transcripts = (trData && trData.transcripts) || [];
  const text =
    (transcripts[0] && transcripts[0].text) ||
    transcripts.map((t) => (t && t.text) || '').join('');
  return String(text || '').trim();
}

// 生成 OpenAI 兼容接口的候选基础地址：末段非版本号时补 /v1，首位 404 时回退原始地址
function buildLlmBaseCandidates(raw) {
  const trimmed = String(raw || '').trim().replace(/\/+$/, '');
  const last = (trimmed.match(/\/([^/]+)$/) || [])[1] || '';
  const isVersionSegment = /^v\d+/i.test(last);
  const normalized = isVersionSegment ? trimmed : `${trimmed}/v1`;
  return [...new Set([normalized, trimmed])];
}

// ============================================================
// HTTP header 值必须是 ASCII（0x20-0x7E）。
// undici/fetch 遇到中文、全角字符会直接抛：
//   TypeError: Cannot convert argument to a ByteString because the character
//   at index N has a value of X which is greater than 255.
// 用户看到的是一句英文崩溃，完全不知道是自己把中文复制进了 Key 或地址。
// 这里提前拦住，报"哪个字段、含什么非法字符"，让用户知道去改哪一栏。
// ============================================================
function assertAsciiHeader(value, fieldName) {
  const s = String(value == null ? '' : value);
  const trimmed = s.trim();
  if (!trimmed) throw new Error(`${fieldName} 为空，请到「设置」里填写。`);
  const bad = [...trimmed].find((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) > 0x7e);
  if (bad !== undefined) {
    const code = bad.charCodeAt(0).toString(16).toUpperCase().padStart(4, '0');
    throw new Error(
      `${fieldName} 里含有中文或全角字符（“${bad}”，U+${code}），接口地址和 Key 只能是英文字母、数字和符号。\n` +
      `请到「设置」里重新粘贴这一栏，注意不要带中文引号、空格或说明文字。`
    );
  }
  return trimmed;
}

// 拉取 OpenAI 兼容接口的模型列表（在主进程发起以规避浏览器跨域）
async function fetchLlmModels({ baseUrl, apiKey }) {
  if (!baseUrl) throw new Error('缺少接口地址');
  if (!apiKey) throw new Error('缺少 API Key');
  const safeKey = assertAsciiHeader(apiKey, 'API Key');
  const bases = buildLlmBaseCandidates(baseUrl);
  let lastErr = null;
  for (const b of bases) {
    // baseUrl 也可能被塞进中文，直接在这里拦，否则 fetch 会抛英文 TypeError
    const safeBase = assertAsciiHeader(b, '接口地址');
    const url = `${safeBase}/models`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${safeKey}` },
    });
    if (res.ok) {
      const text = await res.text();
      let data;
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        data = {};
      }
      const ids = ((data && data.data) || [])
        .map((m) => m && m.id)
        .filter(Boolean)
        .sort();
      return { models: ids, count: ids.length };
    }
    const text = await res.text().catch(() => '');
    lastErr = `请求失败 HTTP ${res.status}：${text.slice(0, 200)}`;
    if (res.status !== 404) break; // 仅 404 触发回退到原始地址
  }
  throw new Error(lastErr || '请求失败');
}

// 常用内置系统音色（CosyVoice）
const BUILTIN_VOICES = [
  { id: 'longxiaochun', name: 'longxiaochun' },
  { id: 'longwan', name: 'longwan' },
  { id: 'longshu', name: 'longshu' },
  { id: 'longjing', name: 'longjing' },
  { id: 'longfei', name: 'longfei' },
  { id: 'longruoxi', name: 'longruoxi' },
  { id: 'longxia', name: 'longxia' },
  { id: 'longbiao', name: 'longbiao' },
  { id: 'longqi', name: 'longqi' },
  { id: 'longqin', name: 'longqin' },
  { id: 'longcheng', name: 'longcheng' },
  { id: 'longmo', name: 'longmo' },
];

const customizationUrl = `${DASHSCOPE}/api/v1/services/audio/tts/customization`;

// 拉取账号下已克隆的音色（action=list_voice），分页取全量
async function listClonedVoices({ apiKey }) {
  if (!apiKey) throw new Error('缺少 DashScope API Key');
  const custom = [];
  let pageIndex = 0;
  const pageSize = 100;
  for (let i = 0; i < 20; i++) {
    const data = await fetchJson(customizationUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: 'voice-enrollment',
        input: { action: 'list_voice', page_size: pageSize, page_index: pageIndex },
      }),
    });
    const list = (data && data.output && data.output.voice_list) || [];
    for (const v of list) {
      custom.push({ id: v.voice_id, model: v.target_model || deriveModelFromVoiceId(v.voice_id), status: v.status });
    }
    if (list.length < pageSize) break;
    pageIndex += 1;
  }
  return custom;
}

// 合并返回克隆音色与内置音色
// 【改造】按模型族返回对应音色体系，避免 Qwen 界面里出现 longxiaochun 这种不兼容音色
async function listVoices({ apiKey, model }) {
  let custom = [];
  let error = null;
  try {
    custom = await listClonedVoices({ apiKey });
  } catch (err) {
    error = String((err && err.message) || err);
  }
  const isQwen = /^qwen/i.test(String(model || ''));
  const builtin = isQwen ? QWEN_VOICES : BUILTIN_VOICES;
  return {
    custom,
    builtin,
    voiceFamily: isQwen ? 'qwen' : 'cosyvoice',
    defaultVoice: isQwen ? QWEN_DEFAULT_VOICE : COSY_DEFAULT_VOICE,
    models: KNOWN_TTS_MODELS,
    defaultModel: DEFAULT_TTS_MODEL,
    error,
  };
}

// 创建克隆音色：复用临时 OSS 上传获取 oss:// 地址 → create_voice → 轮询至可用
async function createVoice({ apiKey, targetModel, audioPath, prefix }) {
  if (!apiKey) throw new Error('缺少 DashScope API Key');
  if (!audioPath || !fs.existsSync(audioPath)) throw new Error('参考音频文件不存在');
  const model = targetModel || 'cosyvoice-v1';
  const cleanPrefix =
    String(prefix || 'myvoice').replace(/[^A-Za-z0-9]/g, '').slice(0, 10) || 'myvoice';

  let audioRef;
  try {
    audioRef = await uploadToTempOss({ apiKey, model, filePath: audioPath });
  } catch (uploadErr) {
    // 【留痕】按管理员决定，暂不改"回退 Base64"这个逻辑（克隆音色不是第一阶段必经路径），
    // 但原因必须记下来，否则真出问题时完全看不出是上传失败引起的。
    console.warn(
      `[createVoice] 上传临时 OSS 失败，回退 Base64：${uploadErr?.message || uploadErr}`
    );
    const buf = fs.readFileSync(audioPath);
    const sizeMb = (buf.length / 1024 / 1024).toFixed(1);
    if (buf.length > 10 * 1024 * 1024) {
      console.warn(`[createVoice] 参考音频 ${sizeMb}MB，Base64 后约 ${(buf.length * 1.34 / 1024 / 1024).toFixed(1)}MB，可能被服务端拒绝`);
    }
    audioRef = `data:audio/wav;base64,${buf.toString('base64')}`;
  }

  const submit = await fetchJson(customizationUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
      'X-DashScope-OssResourceResolve': 'enable',
    },
    body: JSON.stringify({
      model: 'voice-enrollment',
      input: {
        action: 'create_voice',
        target_model: model,
        prefix: cleanPrefix,
        audio: audioRef,
        language_hints: ['zh'],
      },
    }),
  });
  const voiceId = submit && submit.output && submit.output.voice_id;
  if (!voiceId) throw new Error('未返回音色 ID');

  for (let i = 0; i < 120; i++) {
    await new Promise((r) => setTimeout(r, 2000));
    const q = await fetchJson(customizationUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify({
        model: 'voice-enrollment',
        input: { action: 'query_voice', voice_id: voiceId },
      }),
    });
    const status = q && q.output && q.output.status;
    if (status === 'OK') break;
    if (status === 'UNDEPLOYED') throw new Error('音色审核未通过');
  }
  return { voiceId, model, prefix: cleanPrefix };
}

module.exports = {
  generateScripts,
  synthesizeTTS,
  transcribeAudio,
  getMediaDuration,
  fetchLlmModels,
  listVoices,
  createVoice,
};
