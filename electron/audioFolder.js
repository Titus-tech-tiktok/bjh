const fs = require('fs');
const path = require('path');
const { getMediaDuration } = require('./ffmpegEngine');

// ============================================================
// 本地音频批量导入
//
// 为什么需要这个：快手、视频号的视频链接无法用 yt-dlp 解析
// （无提取器 + 强反爬），抖音虽支持但要导 Cookie。
// 最稳的路径是用户自己把音频/视频下到本地文件夹，
// 程序扫描文件夹，一个音频 = 一个生产任务。
// ============================================================

// 支持的音频格式
const AUDIO_EXT = new Set(['.mp3', '.wav', '.m4a', '.aac', '.flac', '.ogg', '.wma', '.opus']);

// 支持的视频格式（会自动抽取音轨）
const VIDEO_EXT = new Set(['.mp4', '.mov', '.mkv', '.avi', '.webm', '.flv', '.m4v', '.ts']);

/**
 * 递归扫描文件夹，返回所有可用的音频文件。
 * 视频文件也一并列出，但标记 type='video'，需要先抽音轨。
 *
 * @param {string} dir 目标文件夹
 * @param {object} opts
 * @param {boolean} opts.includeVideo 是否包含视频文件（默认 true）
 * @param {number} opts.maxDepth 最大递归深度（默认 5）
 * @returns {Promise<{files: Array, stats: object}>}
 */
async function scanAudioFolder(dir, { includeVideo = true, maxDepth = 5, onProgress } = {}) {
  if (!dir) throw new Error('文件夹路径为空');

  let stat;
  try {
    stat = fs.statSync(dir);
  } catch {
    throw new Error(`文件夹不存在或无法访问：${dir}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`不是文件夹：${dir}`);
  }

  const found = [];
  const errors = [];

  const walk = (current, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (err) {
      errors.push(`${current}: ${err.message}`);
      return;
    }
    for (const entry of entries) {
      // 跳过隐藏文件/目录
      if (entry.name.startsWith('.')) continue;
      const full = path.join(current, entry.name);

      if (entry.isDirectory()) {
        if (depth < maxDepth) walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;

      const ext = path.extname(entry.name).toLowerCase();
      const isAudio = AUDIO_EXT.has(ext);
      const isVideo = VIDEO_EXT.has(ext);
      if (!isAudio && !(includeVideo && isVideo)) continue;

      found.push({
        path: full,
        name: entry.name,
        ext,
        type: isAudio ? 'audio' : 'video',
        size: (() => {
          try { return fs.statSync(full).size; } catch { return 0; }
        })(),
      });
    }
  };

  walk(dir, 0);

  // 按文件名自然排序（数字顺序，避免 10 排在 2 前面）
  found.sort((a, b) =>
    a.name.localeCompare(b.name, 'zh-CN', { numeric: true, sensitivity: 'base' })
  );

  // 并发读取时长。串行 ffprobe 在几千个文件时会让界面卡几分钟，
  // 这里用有限并发（默认 8 路）并在每完成 50 个时回调进度。
  const ffprobePath = require('ffprobe-static').path;
  const CONCURRENCY = 8;
  const usable = [];
  const unreadable = [];
  let done = 0;

  const tooSmall = found.filter((f) => f.size < 1024);
  for (const item of tooSmall) {
    unreadable.push({ ...item, reason: '文件过小（<1KB），可能是占位或损坏' });
  }
  const candidates = found.filter((f) => f.size >= 1024);

  let cursor = 0;
  const worker = async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= candidates.length) return;
      const item = candidates[idx];
      try {
        const durationSec = await getMediaDuration(item.path, ffprobePath);
        if (!Number.isFinite(durationSec) || durationSec <= 0) {
          unreadable.push({ ...item, reason: '无法读取时长，文件可能损坏' });
        } else {
          usable.push({ ...item, durationSec: Number(Number(durationSec).toFixed(2)) });
        }
      } catch (err) {
        unreadable.push({ ...item, reason: String(err?.message || err).slice(0, 120) });
      }
      done += 1;
      if (onProgress && done % 50 === 0) {
        try { onProgress({ done, total: candidates.length }); } catch { /* ignore */ }
      }
    }
  };

  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, candidates.length || 1) }, worker));
  if (onProgress) {
    try { onProgress({ done: candidates.length, total: candidates.length }); } catch { /* ignore */ }
  }

  usable.sort((a, b) => a.name.localeCompare(b.name, 'zh-CN', { numeric: true }));
  const totalSec = usable.reduce((sum, f) => sum + f.durationSec, 0);

  return {
    files: usable,
    unreadable,
    stats: {
      dir,
      totalFiles: found.length,
      usableCount: usable.length,
      unreadableCount: unreadable.length,
      totalSec: Number(totalSec.toFixed(1)),
      audioCount: usable.filter((f) => f.type === 'audio').length,
      videoCount: usable.filter((f) => f.type === 'video').length,
      scanErrors: errors,
    },
  };
}

/**
 * 从视频文件抽取音轨为 mp3。
 * 用于"文件夹里放的是视频，但我只要声音"的场景。
 */
function extractAudioFromVideo({ videoPath, outputPath, ffmpegPath }) {
  const { spawn } = require('child_process');
  return new Promise((resolve, reject) => {
    // 输出目录必须先建好：用户首次使用时 输出目录\音频缓存 还不存在，
    // ffmpeg 会直接以退出码 -2 失败（Error opening output files: No such file or directory），
    // 表现为"抽音轨失败"，但真正原因是目录没建。
    if (!videoPath || !fs.existsSync(videoPath)) {
      return reject(new Error(`视频文件不存在：${videoPath}`));
    }
    try {
      fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    } catch (err) {
      return reject(new Error(`无法创建输出目录 ${path.dirname(outputPath)}：${err.message}`));
    }

    const args = [
      '-y',
      '-i', videoPath,
      '-vn',
      '-acodec', 'libmp3lame',
      '-q:a', '2',
      outputPath,
    ];
    const child = spawn(ffmpegPath, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (c) => { stderr += c.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      const exists = fs.existsSync(outputPath);
      const size = exists ? fs.statSync(outputPath).size : 0;
      if (code === 0 && exists && size > 1024) {
        resolve({ outputPath, bytes: size });
        return;
      }
      // 区分两种失败：视频本身没有音轨 vs 其他真实错误。
      // 前者是用户选错文件（选了无声视频），提示要让他看得懂。
      const noStream = /does not contain any stream|Output file does not contain any stream|matches no streams/i.test(stderr);
      if (noStream) {
        reject(
          new Error(
            `这个视频没有音频轨道，无法作为配音源：${path.basename(videoPath)}。` +
            `请换一个有声音的视频，或直接选择音频文件（mp3/wav/m4a）。`
          )
        );
        return;
      }
      reject(new Error(`抽取音轨失败（退出码 ${code}）：${stderr.slice(-200)}`));
    });
  });
}

module.exports = { scanAudioFolder, extractAudioFromVideo, AUDIO_EXT, VIDEO_EXT };
