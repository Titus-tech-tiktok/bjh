const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');
const { getMediaDuration } = require('./ffmpegEngine');

function tmpName(ext) {
  return path.join(os.tmpdir(), `bjl_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.${ext}`);
}

async function downloadUrlTo(url, destPath) {
  const res = await fetch(url, { redirect: 'follow' });
  if (!res.ok || !res.body) throw new Error(`链接下载失败 HTTP ${res.status}`);
  const ctype = res.headers.get('content-type') || '';
  if (!ctype.includes('video') && !ctype.includes('octet-stream') && !/\.mp4|\.mov|\.mkv|\.webm/i.test(url)) {
    throw new Error('该链接不是可直接下载的视频文件');
  }
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(destPath));
}

function ffmpegExtractAudio(ffmpegPath, inputPath, outputPath) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, [
      '-y', '-i', inputPath,
      '-vn', '-acodec', 'libmp3lame', '-q:a', '4',
      outputPath,
    ], { windowsHide: true });
    let errLog = '';
    child.stderr.on('data', (c) => { errLog += c.toString(); });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`音频提取失败 (退出码 ${code}): ${errLog.slice(-300)}`));
    });
  });
}

// 视频链接提取：下载 → ffmpeg 抽离音轨 → 返回音频路径与时长
async function extractFromLink({ url, ffmpegPath, ffprobePath }) {
  if (!url) throw new Error('链接为空');
  const videoTmp = tmpName('mp4');
  const audioTmp = tmpName('mp3');
  try {
    await downloadUrlTo(url, videoTmp);
    await ffmpegExtractAudio(ffmpegPath, videoTmp, audioTmp);
    const durationSec = await getMediaDuration(audioTmp, ffprobePath);
    const audioName = `提取_${path.basename(audioTmp)}`;
    return {
      script: '',
      audioName,
      audioPath: audioTmp,
      durationSec: Number(durationSec.toFixed(1)),
    };
  } finally {
    try { fs.unlinkSync(videoTmp); } catch { /* ignore */ }
  }
}

module.exports = { extractFromLink };
