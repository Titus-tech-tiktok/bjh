const { execFile, spawn } = require('child_process');

// 全局活跃子进程注册表：供 render:stop-all 一键终止所有正在执行的 FFmpeg 进程
const activeChildren = new Set();
function registerChild(child) {
  if (!child) return;
  activeChildren.add(child);
  const cleanup = () => activeChildren.delete(child);
  child.on('close', cleanup);
  child.on('error', cleanup);
  child.on('exit', cleanup);
}
function killAllChildren() {
  for (const child of activeChildren) {
    try { child.kill(); } catch { /* ignore */ }
  }
  activeChildren.clear();
}

/**
 * 获取音视频文件精确时长（秒）
 */
function getMediaDuration(filePath, ffprobePath = 'ffprobe') {
  return new Promise((resolve, reject) => {
    execFile(
      ffprobePath,
      [
        '-v', 'error',
        '-show_entries', 'format=duration',
        '-of', 'default=noprint_wrappers=1:nokey=1',
        filePath,
      ],
      { windowsHide: true },
      (err, stdout) => {
        if (err) return reject(err);
        const duration = parseFloat(stdout.trim());
        resolve(Number.isFinite(duration) ? duration : 0);
      }
    );
  });
}

/**
 * 任务卡片直出合成（多段本地视频混剪 + 音频合成 + 显卡加速）
 */
async function renderTaskCard({
  videoClips,
  audioPath,
  outputPath,
  gpuConfig,
  onProgress,
  ffmpegPath = 'ffmpeg',
  ffprobePath = 'ffprobe',
}) {
  if (!videoClips || videoClips.length === 0) {
    throw new Error('混剪画面列表为空');
  }

  const totalAudioDuration = await getMediaDuration(audioPath, ffprobePath);
  if (totalAudioDuration <= 0) {
    throw new Error('无法读取配音时长或配音文件为空');
  }

  // 素材池已预切好独立片段（总时长略大于配音），这里使用全长度拼接，
  // 最终由 -shortest 对齐到配音时长，避免重复截取造成的二次损耗
  const inputArgs = [];
  const filterParts = [];

  videoClips.forEach((clipPath, idx) => {
    inputArgs.push('-i', clipPath);
    filterParts.push(
      `[${idx}:v]scale=1920:1080:force_original_aspect_ratio=increase,crop=1920:1080,fps=30,format=yuv420p,setsar=1[v${idx}]`
    );
  });

  const audioInputIndex = videoClips.length;
  inputArgs.push('-i', audioPath);

  const concatInputs = videoClips.map((_, idx) => `[v${idx}]`).join('');
  filterParts.push(`${concatInputs}concat=n=${videoClips.length}:v=1:a=0[outv]`);

  const args = [
    '-y',
    ...inputArgs,
    '-filter_complex', filterParts.join(';'),
    '-map', '[outv]',
    '-map', `${audioInputIndex}:a`,
    '-c:v', gpuConfig.encoder,
    ...gpuConfig.extraArgs,
    '-c:a', 'aac',
    '-b:a', '192k',
    '-shortest',
    outputPath,
  ];

  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    registerChild(child);
    let stderrLog = '';

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      stderrLog += text;
      const match = text.match(/time=(\d+):(\d+):(\d+\.\d+)/);
      if (match && onProgress) {
        const currentSec =
          parseInt(match[1], 10) * 3600 +
          parseInt(match[2], 10) * 60 +
          parseFloat(match[3]);
        const percent = Math.min(99, Math.round((currentSec / totalAudioDuration) * 100));
        onProgress(percent);
      }
    });

    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        if (onProgress) onProgress(100);
        resolve({ success: true, outputPath });
      } else {
        reject(new Error(`FFmpeg 渲染失败 (退出码 ${code}): ${stderrLog.slice(-300)}`));
      }
    });
  });
}

module.exports = { getMediaDuration, renderTaskCard, registerChild, killAllChildren };
