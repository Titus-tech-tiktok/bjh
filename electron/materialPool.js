const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { getMediaDuration, registerChild } = require('./ffmpegEngine');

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

// 静默扫描素材池：统计视频文件数与总剩余秒数（逐个 ffprobe，损坏文件忽略）
async function scanPool(dir, ffprobePath) {
  const files = listVideos(dir);
  let total = 0;
  for (const f of files) {
    try {
      const d = await getMediaDuration(f, ffprobePath);
      if (Number.isFinite(d) && d > 0) total += d;
    } catch {
      /* 忽略损坏文件 */
    }
  }
  return { totalSec: Math.round(total), fileCount: files.length };
}

// 异步互斥锁：同一时刻只允许一个消耗任务执行“挑选 + 裁剪替换原文件”，
// 拿到独立切片路径后再并行启动显卡编码，杜绝同文件读写冲突
class Mutex {
  constructor() {
    this._chain = Promise.resolve();
  }
  run(fn) {
    const run = this._chain.then(() => fn());
    this._chain = run.then(
      () => {},
      () => {}
    );
    return run;
  }
}

function ffmpegCut(ffmpegPath, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, args, {
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    registerChild(child);
    let errLog = '';
    child.stderr.on('data', (c) => {
      errLog += c.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`素材裁剪失败 (退出码 ${code}): ${errLog.slice(-300)}`));
    });
  });
}

// 消耗型素材池：随机挑选视频，每次截取 3~6 秒片段，累加至总时长达到 targetSeconds。
// 每次截取后，原文件剩余不足 2.0 秒则物理删除，否则用 ffmpeg -ss 无损裁剪剩余部分覆盖原文件，
// 确保用过的片段绝不重复使用。最后一段允许略超 targetSeconds，保证成片不短于配音。
async function consumeClipsForDuration({
  dir,
  targetSeconds,
  ffmpegPath,
  ffprobePath,
  minClip = 3,
  maxClip = 6,
}) {
  const target = Math.max(0, Number(targetSeconds) || 0);
  const segDir = path.join(os.tmpdir(), 'bjl_segments');
  fs.mkdirSync(segDir, { recursive: true });

  const clips = [];
  let acc = 0;
  let guard = 0;
  const maxIter = 2000;

  while (acc < target && guard < maxIter) {
    guard += 1;
    const files = listVideos(dir);
    if (files.length === 0) break;

    const src = files[Math.floor(Math.random() * files.length)];
    let dur = 0;
    try {
      dur = await getMediaDuration(src, ffprobePath);
    } catch {
      dur = 0;
    }
    if (!Number.isFinite(dur) || dur < 1.0) {
      try {
        fs.unlinkSync(src);
      } catch {
        /* ignore */
      }
      continue;
    }

    let segLen = minClip + Math.random() * (maxClip - minClip);
    segLen = Math.min(segLen, dur);
    if (segLen <= 0) break;

    const tag = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const headPath = path.join(segDir, `bjl_seg_${tag}.mp4`);
    const tailPath = path.join(segDir, `bjl_tail_${tag}.mp4`);

    let headOk = false;
    try {
      await ffmpegCut(ffmpegPath, [
        '-y', '-ss', '0', '-t', segLen.toFixed(3),
        '-i', src,
        '-c', 'copy', '-movflags', '+faststart',
        headPath,
      ]);
      if (fs.existsSync(headPath) && fs.statSync(headPath).size > 1024) {
        clips.push(headPath);
        acc += segLen;
        headOk = true;
      }
    } catch {
      try {
        if (fs.existsSync(headPath)) fs.unlinkSync(headPath);
      } catch {
        /* ignore */
      }
    }

    if (!headOk) {
      try {
        fs.unlinkSync(src);
      } catch {
        /* ignore */
      }
      continue;
    }

    const remaining = dur - segLen;
    if (remaining < 2.0) {
      try {
        fs.unlinkSync(src);
      } catch {
        /* ignore */
      }
      continue;
    }

    try {
      await ffmpegCut(ffmpegPath, [
        '-y', '-ss', segLen.toFixed(3), '-i', src, '-c', 'copy', tailPath,
      ]);
      if (fs.existsSync(tailPath) && fs.statSync(tailPath).size > 1024) {
        fs.renameSync(tailPath, src);
      } else {
        try {
          if (fs.existsSync(tailPath)) fs.unlinkSync(tailPath);
        } catch {
          /* ignore */
        }
        try {
          fs.unlinkSync(src);
        } catch {
          /* ignore */
        }
      }
    } catch {
      try {
        if (fs.existsSync(tailPath)) fs.unlinkSync(tailPath);
      } catch {
        /* ignore */
      }
      try {
        fs.unlinkSync(src);
      } catch {
        /* ignore */
      }
    }
  }

  return { clips, totalSec: Number(acc.toFixed(2)) };
}

const poolMutex = new Mutex();
const consumeClipsForDurationLocked = (opts) => poolMutex.run(() => consumeClipsForDuration(opts));

module.exports = {
  listVideos,
  scanPool,
  consumeClipsForDuration: consumeClipsForDurationLocked,
  Mutex,
};
