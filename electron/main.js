const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const ffmpegPath = require('ffmpeg-static') || 'ffmpeg';
const ffprobePath = require('ffprobe-static').path;
const { detectHardwareEncoder } = require('./gpuDetector');
const { getMediaDuration, renderTaskCard, registerChild, killAllChildren } = require('./ffmpegEngine');
const { generateScripts, synthesizeTTS, transcribeAudio, fetchLlmModels, listVoices, createVoice } = require('./apiService');
const { extractFromLink } = require('./linkExtractor');
const { scanPool, consumeClipsForDuration } = require('./materialPool');
const { queryGpuMetrics } = require('./gpuMonitor');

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

// DeepSeek / OpenAI 兼容：生成文案
ipcMain.handle('deepseek:generate-scripts', async (_event, payload) => generateScripts(payload));

// 拉取模型列表（主进程发起以规避浏览器跨域）
ipcMain.handle('llm:fetch-models', async (_event, { baseUrl, apiKey }) =>
  fetchLlmModels({ baseUrl, apiKey })
);

// 阿里云百炼 TTS 语音合成
ipcMain.handle('bailian:synthesize-tts', async (_event, payload) =>
  synthesizeTTS({ ...payload, ffprobePath })
);

// 阿里云百炼：拉取已克隆音色并与内置音色合并返回
ipcMain.handle('bailian:list-voices', async (_event, { apiKey }) => listVoices({ apiKey }));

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
  const { url, bailianKey, bailianAsrModel, bailianTtsModel, bailianVoice, outDir } = payload || {};
  const ex = await extractFromLink({ url, ffmpegPath, ffprobePath });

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
});

// 消耗型素材库：持互斥锁按目标时长截取 3~6 秒片段，剩余部分无损覆盖原文件
ipcMain.handle('material:pick-clips', async (_event, { dir, count, clipDuration }) => {
  const target = Math.max(1, Number(count) || 1) * Math.max(1.5, Number(clipDuration) || 5);
  const { clips } = await consumeClipsForDuration({
    dir,
    targetSeconds: target,
    ffmpegPath,
    ffprobePath,
  });
  return clips;
});

// 消耗型素材库：扫描剩余总时长与文件数
ipcMain.handle('material:get-pool-info', async (_event, { dir }) =>
  scanPool(dir, ffprobePath)
);

// 显卡直出：自动建立 成品总目录 / 账号分组 / 任务编号 / 文件名.mp4
ipcMain.handle(
  'render:export-card',
  async (event, { groupName, masterTaskId, fileName, videoClips, audioPath, outputDir }) => {
    const taskFolder = path.join(
      outputDir || 'D:\\百金来成品输出',
      groupName || '默认分组',
      masterTaskId || '未命名'
    );
    fs.mkdirSync(taskFolder, { recursive: true });
    const outputPath = path.join(taskFolder, fileName);

    const gpuConfig = cachedGpuConfig || (await detectHardwareEncoder(ffmpegPath));
    cachedGpuConfig = gpuConfig;

    const result = await renderTaskCard({
      videoClips,
      audioPath,
      outputPath,
      gpuConfig,
      ffmpegPath,
      ffprobePath,
      onProgress: (progress) => {
        event.sender.send('render:progress', { fileName, progress });
      },
    });
    // 渲染完成后清理临时切片文件（仅清理本程序生成的 bjl_seg 切片，不动素材原文件）
    for (const clip of videoClips || []) {
      try {
        if (typeof clip === 'string' && clip.includes('bjl_seg')) fs.unlinkSync(clip);
      } catch { /* ignore */ }
    }
    return result;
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
