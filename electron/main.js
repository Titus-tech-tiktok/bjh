const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const ffmpegPath = require('ffmpeg-static') || 'ffmpeg';
const ffprobePath = require('ffprobe-static').path;
const { detectHardwareEncoder } = require('./gpuDetector');
const { getMediaDuration, probeVideoFile, finalizeRenderedVideo, renderTaskCard, registerChild, killAllChildren } = require('./ffmpegEngine');
const { generateScripts, synthesizeTTS, transcribeAudio, fetchLlmModels, listVoices, createVoice } = require('./apiService');
const { extractFromLink } = require('./linkExtractor');
const { extractAudioByYtDlp, findYtDlpSync, detectPlatform } = require('./ytdlpExtractor');
const { applyProxy, getProxyState, readSystemProxy } = require('./proxySetup');
const { scanAudioFolder, extractAudioFromVideo } = require('./audioFolder');
const { scanPool, inspectPool, consumeClipsForDuration, cleanupSegments } = require('./materialPool');
const { queryGpuMetrics } = require('./gpuMonitor');
const voiceStudio = require('./voiceStudioManager');
const localTts = require('./localTts');

// ============================================================
// 启动即装配网络代理：Electron 的 Node fetch 默认不走 Windows 系统代理，
// 会导致 api.laozhang.ai 等接口超时。必须在任何网络请求前执行。
// ============================================================
const initialProxy = applyProxy({ mode: 'system' });
console.log('[proxy]', initialProxy.note);

let cachedGpuConfig = null;

let gpuTimer = null;
function startGpuTelemetry(win) {
  if (gpuTimer) clearInterval(gpuTimer);
  gpuTimer = setInterval(async () => {
    if (!win || win.isDestroyed()) return;
    const metrics = await queryGpuMetrics();
    win.webContents.send('gpu:metrics', metrics);
  }, 1000);
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    backgroundColor: '#0B0D12',
    title: '百发百中百金来 - BaiJinLai Studio',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  if (process.env.VITE_DEV_SERVER_URL) {
    win.loadURL(process.env.VITE_DEV_SERVER_URL);
  } else {
    win.loadFile(path.join(__dirname, '../dist/index.html'));
  }

  startGpuTelemetry(win);
}

app.whenReady().then(async () => {
  cachedGpuConfig = await detectHardwareEncoder(ffmpegPath);
  createWindow();

  // 【解耦】不再自动拉起 VoiceStudio。
  // 用户要求：配音自己创作好存进文件夹即可，本软件不负责启停它。
  // 本地配音通道仅在用户手动打开 VoiceStudio 后才可用（见 localTts.js）。
});

ipcMain.handle('system:get-gpu', async () => {
  if (!cachedGpuConfig) {
    cachedGpuConfig = await detectHardwareEncoder(ffmpegPath);
  }
  return cachedGpuConfig;
});

// 单次查询 GPU 实时性能指标
ipcMain.handle('gpu:get-metrics', async () => {
  return await queryGpuMetrics();
});

// 通用选文件夹（设置弹窗浏览按钮用）
ipcMain.handle('dialog:pick-folder', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openDirectory', 'createDirectory'],
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
});

// 选择本地混剪视频素材库文件夹（返回扫描到的视频文件）
ipcMain.handle('dialog:select-folder', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openDirectory'],
    title: '选择本地混剪视频素材库文件夹',
  });
  if (result.canceled || result.filePaths.length === 0) return null;

  const folderPath = result.filePaths[0];
  const validExts = new Set(['.mp4', '.mov', '.mkv', '.avi', '.webm']);
  const files = fs
    .readdirSync(folderPath)
    .filter((file) => validExts.has(path.extname(file).toLowerCase()))
    .map((file) => ({
      name: file,
      path: path.join(folderPath, file),
    }));

  return { folderPath, files };
});

ipcMain.handle('dialog:select-audio', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openFile'],
    title: '选择任务卡片配音文件',
    filters: [
      { name: '音频文件', extensions: ['mp3', 'wav', 'm4a', 'aac', 'flac', 'ogg', 'wma'] },
    ],
  });
  if (result.canceled || result.filePaths.length === 0) return null;

  const audioPath = result.filePaths[0];
  const duration = await getMediaDuration(audioPath, ffprobePath);
  return { name: path.basename(audioPath), path: audioPath, duration };
});

ipcMain.handle('dialog:select-output-folder', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openDirectory', 'createDirectory'],
    title: '选择成片输出目录',
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
});

ipcMain.handle('shell:open-path', async (_event, targetPath) => {
  if (!targetPath) return;
  try {
    fs.mkdirSync(targetPath, { recursive: true });
  } catch {
    /* ignore */
  }
  await shell.openPath(targetPath);
});

// 产物落盘确认：渲染层拿到 exportTask 的 outputPath 后要确认文件真的存在，
// 否则会出现"界面显示完成、磁盘上什么都没有"的假成功。
ipcMain.handle('fs:file-exists', async (_event, targetPath) => {
  if (!targetPath || typeof targetPath !== 'string') return false;
  try {
    const st = fs.statSync(targetPath);
    return st.isFile() && st.size > 1024;
  } catch {
    return false;
  }
});

// 【新增】目录体检：存在性 + 是否目录 + 真实可写。
// 为什么不能只用 fs.existsSync：
//   1) 只判断存在，判不出"目录被用户权限锁住"、"移动硬盘只读挂载"、
//      "OneDrive 占位目录"这几种情况，用户点生成照样静默失败；
//   2) 只判断存在，也判不出"填的是文件不是目录"。
// 所以真写一个探测文件再删掉。目录不存在时绝不自动创建——那是替用户做决定，
// 建错位置（比如盘符根）比报错更难收拾。
ipcMain.handle('fs:check-dir', async (_event, dirPath) => {
  if (!dirPath || typeof dirPath !== 'string') {
    return { exists: false, isDir: false, writable: false, reason: '路径为空' };
  }
  let st;
  try {
    st = fs.statSync(dirPath);
  } catch (err) {
    return {
      exists: false,
      isDir: false,
      writable: false,
      reason: err && err.code === 'EACCES' ? '没有访问权限' : '路径不存在',
    };
  }
  if (!st.isDirectory()) {
    return { exists: true, isDir: false, writable: false, reason: '这个路径是文件，不是文件夹' };
  }
  const probe = path.join(dirPath, `.bjl_write_probe_${process.pid}_${Date.now()}`);
  try {
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
    return { exists: true, isDir: true, writable: true, reason: '' };
  } catch (err) {
    try { if (fs.existsSync(probe)) fs.unlinkSync(probe); } catch { /* ignore */ }
    const code = err && err.code;
    return {
      exists: true,
      isDir: true,
      writable: false,
      reason:
        code === 'EROFS' ? '所在磁盘是只读的'
          : code === 'ENOSPC' ? '磁盘空间已满'
            : code === 'EACCES' || code === 'EPERM' ? '没有写入权限（可能是系统保护或权限不足）'
              : `无法写入：${(err && err.message) || err}`,
    };
  }
});

// DeepSeek / OpenAI 兼容：生成文案
ipcMain.handle('deepseek:generate-scripts', async (_event, payload) => generateScripts(payload));

// 拉取模型列表（主进程发起以规避浏览器跨域）
ipcMain.handle('llm:fetch-models', async (_event, { baseUrl, apiKey }) =>
  fetchLlmModels({ baseUrl, apiKey })
);

// 阿里云百炼 TTS 语音合成
// ffmpegPath 必须传进去：Qwen TTS 返回的是 WAV 字节流，要转成真 mp3 才落盘，
// 否则会出现"扩展名 .mp3、内容是 wav"的文件（体积大 10 倍、下游按扩展名解析会踩坑）。
ipcMain.handle('bailian:synthesize-tts', async (_event, payload) =>
  synthesizeTTS({ ...payload, ffprobePath, ffmpegPath })
);

// 阿里云百炼：拉取已克隆音色并与内置音色合并返回
ipcMain.handle('bailian:list-voices', async (_event, { apiKey, model }) => listVoices({ apiKey, model }));

// ============================================================
// 本地配音通道（VoiceStudio / OpenAI 兼容接口，127.0.0.1:3900）
// 与百炼通道返回结构一致：{ name, path, durationSec }
// ============================================================
// 【解耦】不传 ensureReady：不会再自动拉起 VoiceStudio。
// 用户自己开着 3900 端口就能用；没开就报一句明确原因，不去替他启停。
ipcMain.handle('localtts:synthesize', async (_event, payload) =>
  localTts.synthesizeLocalTTS({
    ...payload,
    ffprobePath,
  })
);
ipcMain.handle('localtts:list-voices', async () => localTts.listLocalVoices());
ipcMain.handle('localtts:ready', async () => localTts.isReady());
ipcMain.handle('localtts:audition', async (_event, payload) =>
  localTts.auditionLocalVoice({ ...payload, ffprobePath })
);

// 阿里云百炼：新建声音克隆（上传参考音频 → create_voice → 轮询至可用）
ipcMain.handle('bailian:create-voice', async (_event, { apiKey, targetModel, audioPath, prefix }) =>
  createVoice({ apiKey, targetModel, audioPath, prefix })
);

// 阿里云百炼：试听选中音色（合成短样本并返回临时音频路径）
ipcMain.handle('bailian:audition-voice', async (_event, { apiKey, model, voice, text }) => {
  const outDir = path.join(os.tmpdir(), 'bjl_audition');
  const fileName = `audition_${Date.now()}.mp3`;
  const sampleText =
    text || '这是一段音色试听，用于验证当前选择的声音效果是否符合预期。';
  return synthesizeTTS({ apiKey, model, voice, text: sampleText, outDir, fileName, ffprobePath });
});

// 视频链接提取：下载 → ffmpeg 抽离音轨 → 百炼 ASR 识别文案 → 百炼 TTS 重新合成配音
ipcMain.handle('link:extract', async (_event, payload) => {
  // 【改造】优先走 yt-dlp：能处理分享页链接，原直链方案对抖音/B站 100% 失败
  const { url, bailianKey, bailianAsrModel, bailianTtsModel, bailianVoice, outDir, cookiesFile } = payload || {};
  if (findYtDlpSync()) {
    let audio;
    try {
      audio = await extractAudioByYtDlp({
        url,
        outDir: outDir || path.join(os.tmpdir(), 'bjl_link_audio'),
        ffmpegPath,
        ffprobePath,
        cookiesFile,
      });
    } catch (ytErr) {
      // yt-dlp 失败时回退到旧的直链方案（仅对真实 mp4 直链有效）
      try {
        const ex = await extractFromLink({ url, ffmpegPath, ffprobePath });
        return await legacyLinkExtract({
          url, bailianKey, bailianAsrModel, bailianTtsModel, bailianVoice, outDir,
          _pre: ex,
        });
      } catch {
        throw new Error(`链接解析失败：${ytErr.message}`);
      }
    }
    if (!bailianKey) {
      // 无百炼 key：只返回原音轨，不转写
      return {
        script: '',
        audioName: audio.audioName,
        audioPath: audio.audioPath,
        durationSec: audio.durationSec,
        asrError: '未配置 DashScope API Key，已保留原音轨但未做文案识别',
        title: audio.title,
        platform: audio.platform,
      };
    }
    try {
      const script = await transcribeAudio({
        apiKey: bailianKey,
        model: bailianAsrModel,
        filePath: audio.audioPath,
      });
      const cacheDir = outDir || path.join(os.tmpdir(), 'bjl_audio_cache');
      const fileName = `百炼提取_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.mp3`;
      const out = await synthesizeTTS({
        apiKey: bailianKey,
        model: bailianTtsModel,
        voice: bailianVoice,
        text: script,
        outDir: cacheDir,
        fileName,
        ffprobePath,
      });
      try { fs.unlinkSync(audio.audioPath); } catch { /* ignore */ }
      return {
        script: script || '',
        audioName: out.name,
        audioPath: out.path,
        durationSec: out.durationSec,
        title: audio.title,
        platform: audio.platform,
      };
    } catch (err) {
      return {
        script: '',
        audioName: audio.audioName,
        audioPath: audio.audioPath,
        durationSec: audio.durationSec,
        asrError: String((err && err.message) || err),
        title: audio.title,
        platform: audio.platform,
      };
    }
  }
  return legacyLinkExtract({ url, bailianKey, bailianAsrModel, bailianTtsModel, bailianVoice, outDir });
});

// 旧直链方案的原逻辑（保持不变，供回退使用）
async function legacyLinkExtract({ url, bailianKey, bailianAsrModel, bailianTtsModel, bailianVoice, outDir, _pre }) {
  const ex = _pre || (await extractFromLink({ url, ffmpegPath, ffprobePath }));

  if (bailianKey && ex.audioPath) {
    try {
      const script = await transcribeAudio({
        apiKey: bailianKey,
        model: bailianAsrModel,
        filePath: ex.audioPath,
      });
      const cacheDir = outDir || path.join(os.tmpdir(), 'bjl_audio_cache');
      const fileName = `百炼提取_${Date.now()}_${Math.random().toString(36).slice(2, 6)}.mp3`;
      const audio = await synthesizeTTS({
        apiKey: bailianKey,
        model: bailianTtsModel,
        voice: bailianVoice,
        text: script,
        outDir: cacheDir,
        fileName,
        ffprobePath,
      });
      try {
        fs.unlinkSync(ex.audioPath);
      } catch {
        /* ignore */
      }
      return {
        script: script || '',
        audioName: audio.name,
        audioPath: audio.path,
        durationSec: audio.durationSec,
      };
    } catch (err) {
      return {
        script: '',
        audioName: ex.audioName,
        audioPath: ex.audioPath,
        durationSec: ex.durationSec,
        asrError: String((err && err.message) || err),
      };
    }
  }
  return ex;
}

// ============================================================
// 【新增】链接原声模式：直接保留原音轨，不走 ASR/TTS
// ============================================================
ipcMain.handle('link:extract-audio', async (_event, payload) => {
  const { url, outDir, cookiesFile, cookiesFromBrowser } = payload || {};
  if (!url) throw new Error('链接为空');
  return extractAudioByYtDlp({
    url,
    outDir: outDir || path.join(os.tmpdir(), 'bjl_link_audio'),
    ffmpegPath,
    ffprobePath,
    cookiesFile,
    cookiesFromBrowser,
  });
});

// 【新增】不下载，只探测链接信息（平台/标题/时长），用于前端预检
ipcMain.handle('link:probe', async (_event, { url }) => {
  if (!url) throw new Error('链接为空');
  return { platform: detectPlatform(url), ytDlpAvailable: !!findYtDlpSync() };
});

// 【新增】选择 cookies.txt 文件（抖音等需要登录态的站点）
ipcMain.handle('dialog:select-cookies', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openFile'],
    title: '选择 cookies.txt 文件（Netscape 格式）',
    filters: [
      { name: 'Cookie 文件', extensions: ['txt'] },
      { name: '所有文件', extensions: ['*'] },
    ],
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  const filePath = result.filePaths[0];

  // 简单校验格式，避免用户误选其他文件
  let valid = false;
  let domainCount = 0;
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    const lines = content.split('\n').filter((l) => l.trim() && !l.startsWith('#'));
    valid = lines.some((l) => l.split('\t').length >= 7);
    domainCount = new Set(
      lines.map((l) => (l.split('\t')[0] || '').replace(/^\./, '')).filter(Boolean)
    ).size;
  } catch (err) {
    return { path: filePath, valid: false, error: String(err.message || err) };
  }
  return { path: filePath, valid, domainCount };
});
// ============================================================
// 【新增】本地音频文件夹：扫描 + 抽音轨
// 用户自己把音频/视频下到文件夹，这里扫描出可用任务
// ============================================================
ipcMain.handle('audio:scan-folder', async (_event, { dir, includeVideo }) => {
  if (!dir) throw new Error('请先选择音频文件夹');
  return scanAudioFolder(dir, { includeVideo: includeVideo !== false });
});

ipcMain.handle('dialog:select-audio-folder', async () => {
  const result = await dialog.showOpenDialog({
    properties: ['openDirectory'],
    title: '选择音频/视频文件夹（每个文件生成一个任务）',
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  return result.filePaths[0];
});

ipcMain.handle('audio:extract-from-video', async (_event, { videoPath, outputPath }) => {
  if (!videoPath || !outputPath) throw new Error('参数缺失');
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  return extractAudioFromVideo({ videoPath, outputPath, ffmpegPath });
});
// 【新增】代理配置：读取当前状态 / 切换模式
ipcMain.handle('proxy:get', async () => ({
  state: getProxyState(),
  systemProxy: readSystemProxy(),
}));

ipcMain.handle('proxy:apply', async (_event, { mode, proxyUrl }) => applyProxy({ mode, proxyUrl }));
// 【新增】环境自检：ffmpeg / ffprobe / yt-dlp / GPU 一次性回报
ipcMain.handle('system:diagnose', async () => {
  const { execFileSync } = require('child_process');
  const probe = (bin, args) => {
    try {
      return String(execFileSync(bin, args, { windowsHide: true, timeout: 8000 })).split('\n')[0].trim();
    } catch (e) {
      return `ERR: ${String(e.message || e).slice(0, 120)}`;
    }
  };
  const gpu = cachedGpuConfig || (await detectHardwareEncoder(ffmpegPath));
  return {
    ffmpeg: { path: ffmpegPath, version: probe(ffmpegPath, ['-version']), ok: fs.existsSync(ffmpegPath) },
    ffprobe: { path: ffprobePath, version: probe(ffprobePath, ['-version']), ok: fs.existsSync(ffprobePath) },
    ytdlp: { path: findYtDlpSync(), version: findYtDlpSync() ? probe(findYtDlpSync(), ['--version']) : null },
    gpu,
    platform: process.platform,
    node: process.versions.node,
    electron: process.versions.electron,
  };
});
// 消耗型素材库：按音频时长取足画面。每段目标 clipSeconds（默认 10 秒），
// 素材不足 10 秒时按实际长度贡献；同一条视频内同一文件只用一次。
// 素材总量不够时直接抛错、不出片（避免生成"看起来正常但内容被截断"的成片）。
ipcMain.handle('material:pick-clips', async (_event, payload) => {
  const {
    dir,
    audioDurationSec,
    clipSeconds = 10,
    // 兼容旧调用方：count × clipDuration 仍可作为目标时长来源
    count,
    clipDuration,
  } = payload || {};

  let target = Number(audioDurationSec) || 0;
  if (target <= 0) {
    // 旧调用路径：目标 = 段数 × 段长
    target = Math.max(1, Number(count) || 1) * Math.max(1.5, Number(clipDuration) || 5);
  }
  if (!(target > 0)) {
    throw new Error('无法确定需要的画面时长：音频时长缺失。请重新选择音频或视频源。');
  }

  const picked = await consumeClipsForDuration({
    dir,
    targetSeconds: target,
    ffmpegPath,
    ffprobePath,
    clipSeconds: Math.max(1, Number(clipSeconds) || 10),
  });
  // 兜底：如果这里拿不到切片列表就直接放行，
  // 前端会带着空列表去渲染，得到一句没有信息量的失败，或者干脆假装成功。
  // 宁可在这里抛出明确原因，也不要让 undefined 流到渲染层。
  const clips = picked && picked.clips;
  if (!Array.isArray(clips) || clips.length === 0) {
    throw new Error(
      `素材池未能产出任何片段：目录 ${dir || '(空)'}。` +
      `请确认该目录存在且包含 .mp4/.mov/.mkv/.avi/.webm 视频；` +
      `若目录为空或素材已被消耗完，请更换素材文件夹。`
    );
  }
  return clips;
});

// 消耗型素材库：扫描剩余总时长与文件数
ipcMain.handle('material:get-pool-info', async (_event, { dir }) =>
  scanPool(dir, ffprobePath)
);

// 【新增】素材预检：只统计、不消耗。
// 为什么需要它：母版 + N 条裂变是在循环里逐条取片的，每条单独预检都"够"，
// 但总消耗是累加的，可能跑到一半池子就空了，产出被截断的成片。
// 这个接口让前端在开始渲染之前，用一次调用确认"整批"够不够。
ipcMain.handle('material:precheck', async (_event, { dir, audioDurationSec, itemCount, clipSeconds }) => {
  const perItem = Number(audioDurationSec) || 0;
  const count = Math.max(1, Number(itemCount) || 1);
  const needTotal = perItem * count;
  if (!(needTotal > 0)) {
    return { ok: false, reason: '未知', needTotal: 0, availableTotal: 0, fileCount: 0 };
  }
  const pool = await inspectPool(dir, ffprobePath, Math.max(1, Number(clipSeconds) || 10));
  return {
    ok: pool.totalAvailable >= needTotal && pool.usefulFiles >= 1,
    reason: pool.totalAvailable < needTotal ? 'total' : 'ok',
    needTotal,
    availableTotal: pool.totalAvailable,
    fileCount: pool.usefulFiles,
    perItem,
    itemCount: count,
    clipSeconds: Math.max(1, Number(clipSeconds) || 10),
  };
});

// 显卡直出：自动建立 成品总目录 / 账号分组 / 显示名 / 文件名.mp4
ipcMain.handle(
  'render:export-card',
  async (event, { groupName, masterTaskId, displayName, fileName, videoClips, audioPath, outputDir }) => {
    const base = outputDir || 'D:\\百金来成品输出';
    const groupDir = path.join(base, groupName || '默认分组');
    // 目录名优先用显示名（"013_S"），用户一眼能看懂；
    // 没有显示名（老任务/其它来源）才退回内部 id。
    const folderBase = (displayName || masterTaskId || '未命名').trim() || '未命名';
    fs.mkdirSync(groupDir, { recursive: true });

    // 【唯一性】同一分组下如果这个目录已经属于别的任务，追加 (2)、(3)…
    // 判断依据：目录里已有成品、且这个任务自己的成品不在里面。
    // 同一个任务重复跑（同一个 id）不会新建目录，会原地覆盖自己的成品。
    // 目录里放一个 .bjl_task_id 标记文件，用来认领归属，避免把别人的目录当成自己的。
    const claimTaskFolder = () => {
      let candidate = path.join(groupDir, folderBase);
      for (let n = 1; n <= 999; n += 1) {
        const marker = path.join(candidate, '.bjl_task_id');
        if (!fs.existsSync(candidate)) {
          fs.mkdirSync(candidate, { recursive: true });
          try { fs.writeFileSync(marker, masterTaskId || '', 'utf8'); } catch { /* ignore */ }
          return candidate;
        }
        let owner = '';
        try { owner = fs.readFileSync(marker, 'utf8').trim(); } catch { owner = ''; }
        // 同一个任务：复用目录
        if (owner && masterTaskId && owner === masterTaskId) return candidate;
        // 目录存在但没有归属标记（老任务产出）：认为被别人占用，换名
        candidate = path.join(groupDir, `${folderBase} (${n + 1})`);
      }
      // 极端情况：所有候选都被占，用 id 兜底，保证一定写得进去
      const fallback = path.join(groupDir, `${folderBase} (${masterTaskId || 'x'})`);
      fs.mkdirSync(fallback, { recursive: true });
      try { fs.writeFileSync(path.join(fallback, '.bjl_task_id'), masterTaskId || '', 'utf8'); } catch { /* ignore */ }
      return fallback;
    };

    const taskFolder = claimTaskFolder();
    const outputPath = path.join(taskFolder, fileName);
    // 【修复】不许直接写最终文件。
    // 实测事故：T-785-3\母版.mp4 在 09:30:58 时是 0 字节，而界面已经显示"全部完成"。
    // 原因是 ffmpeg 直接以最终路径为输出，文件被立刻创建出来、内容慢慢填；
    // 这个窗口里用户点「打开成品目录」看到的就是一个打不开的空 mp4；
    // 万一中途崩溃/断电，空文件会永久留下，任务卡却还写着完成。
    // 现在：先写 .tmp → ffprobe 校验能读且时长 > 0 → 原子 rename 成最终名。
    // 校验不过就把 .tmp 删掉并抛错，由上层标 error，绝不留下"完成"的空文件。
    const tmpPath = path.join(taskFolder, `${fileName}.tmp`);

    const gpuConfig = cachedGpuConfig || (await detectHardwareEncoder(ffmpegPath));
    cachedGpuConfig = gpuConfig;

    // 清理临时切片：无论渲染成功还是失败都要清理，避免残留占空间。
    // 只删本程序生成的 bjl_* 前缀文件，绝不碰素材原文件。
    const cleanupClips = () => {
      for (const clip of videoClips || []) {
        try {
          if (typeof clip === 'string' && clip.includes('bjl_seg_')) {
            if (fs.existsSync(clip)) fs.unlinkSync(clip);
          }
        } catch {
          /* ignore */
        }
      }
      // 顺带清掉临时目录里过期的旧产物。切片目录已经从"盘符根目录"
      // 改到用户级临时目录，但历史遗留和其它任务留下的文件仍需要回收。
      try {
        const c = cleanupSegments();
        if (c && c.removed > 0) {
          console.log(`[cleanup] 清理临时切片 ${c.removed} 个，释放 ${c.freed} 字节`);
        }
      } catch {
        /* ignore */
      }
    };

    try {
      // 渲染写到 .tmp，不碰最终文件名
      const result = await renderTaskCard({
        videoClips,
        audioPath,
        outputPath: tmpPath,
        gpuConfig,
        ffmpegPath,
        ffprobePath,
        onProgress: (progress) => {
          event.sender.send('render:progress', { fileName, progress });
        },
      });

      // ---- 落盘终检 + 原子转正 ----
      // 规则集中在 ffmpegEngine.finalizeRenderedVideo 里（可被单独调用测试）：
      // 存在 + size>1024 + 能读出时长 + 必须有视频流，全过才 rename 成最终名。
      // 任何一项不过都抛错，由上层标 error，绝不让界面显示"完成"而磁盘是空文件。
      const finalized = await finalizeRenderedVideo({ tmpPath, outputPath, ffprobePath });

      cleanupClips();
      return { ...result, ...finalized };
    } catch (err) {
      // 失败路径也要把 .tmp 清干净，别留半截文件占空间
      try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch { /* ignore */ }
      cleanupClips();
      throw err;
    }
  }
);

// 停止运行：终止所有正在执行的 FFmpeg 子进程（渲染 + 素材裁剪）
ipcMain.handle('render:stop-all', async () => {
  killAllChildren();
  return { stopped: true };
});

// 重新划分分组：把已导出的成品文件夹从旧分组目录平滑移动到新分组目录
ipcMain.handle(
  'task:move-group',
  async (_event, { oldGroup, newGroup, masterTaskId, outputDir }) => {
    const base = outputDir || 'D:\\百金来成品输出';
    const groupOld = oldGroup || '默认分组';
    const groupNew = newGroup || '默认分组';
    const taskId = masterTaskId || '未命名';

    const src = path.join(base, groupOld, taskId);
    if (!fs.existsSync(src)) {
      return { moved: false, reason: 'source-not-found' };
    }

    const destParent = path.join(base, groupNew);
    const dest = path.join(destParent, taskId);
    if (src === dest) {
      return { moved: false, reason: 'same-group' };
    }

    fs.mkdirSync(destParent, { recursive: true });

    // 目标已存在：将源目录内文件逐个并入目标，再清空源目录
    if (fs.existsSync(dest)) {
      try {
        const entries = fs.readdirSync(src);
        for (const name of entries) {
          fs.renameSync(path.join(src, name), path.join(dest, name));
        }
        fs.rmdirSync(src);
        return { moved: true };
      } catch (err) {
        return { moved: false, reason: String(err?.message || err) };
      }
    }

    try {
      fs.renameSync(src, dest);
      return { moved: true };
    } catch (err) {
      return { moved: false, reason: String(err?.message || err) };
    }
  }
);

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

// 【解耦】退出时不再关闭 VoiceStudio——它不是本软件启动的，本软件也不该关掉它。
// 保留接口返回"未接管"状态，供界面显示。

// IPC：让界面能查本地配音服务状态
ipcMain.handle('voicestudio:status', async () => voiceStudio.getStatus());
ipcMain.handle('voicestudio:ensure', async () => voiceStudio.ensureRunning());
