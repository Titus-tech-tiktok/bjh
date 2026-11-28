const fs = require('fs');
const path = require('path');
const { generateScripts } = require('./deepseek');
const { synthesizeTTS } = require('./bailian');
const { getMediaDuration } = require('./ffmpegEngine');

const DASHSCOPE = 'https://dashscope.aliyuncs.com';

async function fetchJson(url, opts) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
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

  const tr = await fetch(transcriptionUrl);
  if (!tr.ok) throw new Error(`下载转写结果失败 HTTP ${tr.status}`);
  const trData = await tr.json();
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

// 拉取 OpenAI 兼容接口的模型列表（在主进程发起以规避浏览器跨域）
async function fetchLlmModels({ baseUrl, apiKey }) {
  if (!baseUrl) throw new Error('缺少接口地址');
  if (!apiKey) throw new Error('缺少 API Key');
  const bases = buildLlmBaseCandidates(baseUrl);
  let lastErr = null;
  for (const b of bases) {
    const url = `${b}/models`;
    const res = await fetch(url, {
      headers: { Authorization: `Bearer ${apiKey}` },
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
      custom.push({ id: v.voice_id, model: v.target_model, status: v.status });
    }
    if (list.length < pageSize) break;
    pageIndex += 1;
  }
  return custom;
}

// 合并返回克隆音色与内置音色
async function listVoices({ apiKey }) {
  let custom = [];
  let error = null;
  try {
    custom = await listClonedVoices({ apiKey });
  } catch (err) {
    error = String((err && err.message) || err);
  }
  return { custom, builtin: BUILTIN_VOICES, error };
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
  } catch {
    // 回退到 Base64 Data URI
    const buf = fs.readFileSync(audioPath);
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
