const fs = require('fs');
const path = require('path');
const { getMediaDuration } = require('./ffmpegEngine');

const VALID_EXT = new Set(['.mp4', '.mov', '.mkv', '.avi', '.webm', '.m4v', '.flv']);

function listVideos(dir) {
  if (!dir) return [];
  try {
    if (!fs.existsSync(dir)) return [];
    return fs
      .readdirSync(dir)
      .filter((f) => VALID_EXT.has(path.extname(f).toLowerCase()))
      .map((f) => path.join(dir, f));
  } catch {
    return [];
  }
}

// 从素材库随机抽取 count 个视频路径（允许重复以凑够数量）
function pickRandomClips({ dir, count }) {
  const files = listVideos(dir);
  if (files.length === 0) throw new Error('素材文件夹为空或不存在');
  const n = Math.max(1, count | 0);
  const out = [];
  for (let i = 0; i < n; i++) {
    out.push(files[Math.floor(Math.random() * files.length)]);
  }
  return out;
}

// 素材池总可用时长（秒）与文件数
async function getPoolInfo({ dir }, ffprobePath) {
  const files = listVideos(dir);
  let total = 0;
  for (const f of files) {
    try {
      total += await getMediaDuration(f, ffprobePath);
    } catch {
      /* 忽略损坏文件 */
    }
  }
  return { totalSec: Math.round(total), fileCount: files.length };
}

module.exports = { listVideos, pickRandomClips, getPoolInfo };
