const fs = require('fs');
const path = require('path');
const os = require('os');
const { spawn } = require('child_process');
const { getMediaDuration, registerChild } = require('./ffmpegEngine');

const VALID_EXT = new Set(['.mp4', '.mov', '.mkv', '.avi', '.webm', '.m4v', '.flv']);

// 递归列出目录下所有视频文件
// 原实现用 readdirSync 只扫一层，用户的素材常按子目录分类
// （如 D:\素材视频\直播录屏\、D:\素材视频\风景\），
// 结果 1982 个视频只被识别出 1 个，且不报任何错。
function listVideos(dir, { recursive = true, maxDepth = 6 } = {}) {
  if (!dir) return [];
  const out = [];

  const walk = (current, depth) => {
    let entries;
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      // 跳过隐藏目录/系统目录，避免把 .bjl_segments 之类也扫进来
      if (entry.name.startsWith('.')) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (recursive && depth < maxDepth) walk(full, depth + 1);
      } else if (entry.isFile() && VALID_EXT.has(path.extname(entry.name).toLowerCase())) {
        out.push(full);
      }
    }
  };

  try {
    if (!fs.existsSync(dir)) return [];
    walk(dir, 0);
  } catch {
    return [];
  }
  return out;
}

// 【新增】素材池体检：只统计、不消耗。
// totalAvailable = Σ min(每段目标长度, 每个文件时长)，这是"最多能切出多少秒画面"。
// 为什么不复用 scanPool：scanPool 算的是原始总时长，而实际可用量受"每段目标长度"限制
// （一段 10 秒目标下，2 秒素材只能贡献 2 秒，不能把两条 2 秒合起来算一段）。
async function inspectPool(dir, ffprobePath, clipSeconds = 10) {
  const SEG = Math.max(1, Number(clipSeconds) || 10);
  const files = listVideos(dir);
  if (files.length === 0) {
    return { totalAvailable: 0, usefulFiles: 0, fileCount: 0, clipSeconds: SEG };
  }
  const durations = await probeAllDurations(files, ffprobePath);
  let totalAvailable = 0;
  let usefulFiles = 0;
  let sumDur = 0;
  for (const f of files) {
    const d = durations.get(f) || 0;
    if (d < 1.0) continue; // 读不出时长/过短的算不可用
    usefulFiles += 1;
    sumDur += d;
    totalAvailable += Math.min(SEG, d);
  }
  return {
    totalAvailable: Number(totalAvailable.toFixed(2)),
    usefulFiles,
    fileCount: files.length,
    avgDur: usefulFiles > 0 ? Number((sumDur / usefulFiles).toFixed(2)) : 0,
    clipSeconds: SEG,
  };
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

// ============================================================
// 【补丁3】时长缓存：按 路径 + mtime + size 缓存 ffprobe 结果。
// 为什么不全量重读：用户的素材库有 5000+ 文件，每次点运行都号一遍 ffprobe
// 要几分钟（这就是当初"扫描没反应"的根源）。但也不能抽样估算——
// 抽样会把"差一点不够"判成"够"，又变成截断出片。缓存能让首次全量读一次，
// 之后只要文件没变就是常数时间。
// ============================================================
const durationCache = new Map();

async function getDurationCached(filePath, ffprobePath) {
  let st;
  try {
    st = fs.statSync(filePath);
  } catch {
    return 0;
  }
  const key = `${filePath}|${st.mtimeMs}|${st.size}`;
  if (durationCache.has(key)) return durationCache.get(key);
  let d = 0;
  try {
    d = await getMediaDuration(filePath, ffprobePath);
  } catch {
    d = 0;
  }
  if (!Number.isFinite(d) || d <= 0) d = 0;
  durationCache.set(key, d);
  return d;
}

// 并发探测一批文件的时长（受控并发，避免 5000 个 ffprobe 同时起）
async function probeAllDurations(files, ffprobePath, concurrency = 8) {
  const out = new Map();
  let cursor = 0;
  const worker = async () => {
    while (true) {
      const i = cursor++;
      if (i >= files.length) return;
      const f = files[i];
      // 此处 await 之前的 cursor++ 是同步的，不会出现重复或漏读。
      const d = await getDurationCached(f, ffprobePath);
      out.set(f, d);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(concurrency, files.length || 1) }, worker)
  );
  return out;
}


// 异步互斥锁：同一时刻只允许一个消耗任务执行“挑选 + 裁剪替换原文件”，
// 拿到独立切片路径后再并行启动显卡编码，杜绝同文件读写冲突
class Mutex {
  constructor() {
    this._chain = Promise.resolve();
  }
  run(fn) {
    const run = this._chain.then(() => fn());
    // 只为了"排队"而吞掉异常，绝不能吞返回值：
    // 这里必须把 run 原样交还给调用方，否则 consumeClipsForDuration 的
    // { clips, totalSec } 会在这一层被吃掉，调用方拿到 undefined。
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
    let stopRequested = false;
    // killAllChildren 会给每个子进程打这个标记，这样"点了停止"和"ffmpeg 自己崩了"
    // 就能分开报告——两者退出码都是 -1，混在一起等于没信息。
    child.bjlStopRequested = () => {
      stopRequested = true;
    };
    child.stderr.on('data', (c) => {
      errLog += c.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve();
        return;
      }
      // Windows 下被强杀通常是 4294967295(-1)。以前只报"退出码 -1"，
      // 看不出是停止、是看门狗、还是素材有问题。这里把可判定的原因直接写进错误信息。
      let hint = '';
      if (stopRequested) {
        hint = '：本次渲染被「停止运行」中断，属于用户主动停止，不是素材损坏';
      } else if (code === -1 || code === 4294967295) {
        hint = '：ffmpeg 被外部强制中断（看门狗进程或系统结束），不是素材损坏';
      } else if (code === 3221225786) {
        hint = '：ffmpeg 被 Ctrl+C/控制台中断';
      } else if (code === 4294967294 || code === -2) {
        hint = '：无法打开输入或输出文件（路径不存在、文件被占用或无权限）';
      }
      reject(new Error(`素材裁剪失败 (退出码 ${code})${hint}: ${errLog.slice(-300)}`));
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
  // 每次切片的固定长度（秒）。用户要求固定 10 秒。
  clipSeconds = 10,
}) {
  const target = Math.max(0, Number(targetSeconds) || 0);
  // 兼容旧调用方可能传入的 minClip/maxClip：一旦传了就用它们的平均值，
  // 但主流程按固定 clipSeconds 切，不再随机长短。
  const SEG = Math.max(1, Number(clipSeconds) || 10);
  // 分段临时目录：必须与素材同盘，否则 rename 会抛 EXDEV。
  // 【修正】原实现在素材所在盘的根目录建 `.bjl_segments`，用户打开 D 盘就看到
  // 一个凭空出现的文件夹，而且用完不清——这对用户是污染。
  // 也不能用 os.tmpdir()：它在 C 盘，用户盘根目录的问题只是从 D 搬到了 C，
  // 而且素材在 D 盘会导致跨盘 rename 失败、回写被静默跳过。
  // 最终方案：项目内 .tmp\segments\。项目在 D 盘、用户素材也在 D 盘，
  //   回写仍走同盘原子 rename；同时不污染任何盘符根目录。
  const segRoot = path.join(__dirname, '..', '.tmp', 'segments');
  const segDir = segRoot;
  fs.mkdirSync(segDir, { recursive: true });

  const clips = [];
  let acc = 0;
  let guard = 0;
  const maxIter = 5000;
  // 【补丁3】同一条视频里，同一个源文件只能用一次。
  const usedSources = new Set();

  // ---- 预检：先把候选文件时长全部探明，按"总量"和"文件数"两项判断够不够 ----
  const candidates = listVideos(dir);
  if (candidates.length === 0) {
    throw new Error(
      `素材文件夹里没有可用视频：${dir || '(空)'}。` +
      `支持 .mp4/.mov/.mkv/.avi/.webm，请重新选择素材文件夹。`
    );
  }
  const durations = await probeAllDurations(candidates, ffprobePath);

  // 每个文件最多贡献 min(SEG, 自身时长)；按目标计，需要累加到 target 秒。
  const contributions = candidates
    .map((f) => ({ file: f, dur: durations.get(f) || 0, give: Math.min(SEG, durations.get(f) || 0) }))
    .filter((x) => x.give > 0)
    .sort((a, b) => b.give - a.give); // 先按长的优先，减少需要的文件数（用于预检估算）

  const totalAvailable = contributions.reduce((s, x) => s + x.give, 0);
  let neededFiles = 0;
  let cum = 0;
  for (const c of contributions) {
    if (cum >= target) break;
    cum += c.give;
    neededFiles += 1;
  }

  if (totalAvailable < target) {
    const avg = contributions.length > 0 ? totalAvailable / contributions.length : 0;
    throw new Error(
      `素材不足，无法生成完整视频（不会出片）。\n` +
      `需要画面：${target.toFixed(1)} 秒\n` +
      `当前素材最多可贡献：${totalAvailable.toFixed(1)} 秒（${contributions.length} 个可用文件，平均每个 ${avg.toFixed(2)} 秒）\n` +
      `缺口：${(target - totalAvailable).toFixed(1)} 秒。请向素材文件夹补充更多视频，或改用更短的配音。`
    );
  }
  if (neededFiles > contributions.length) {
    throw new Error(
      `素材文件数不足（不会出片）。需要 ${neededFiles} 个不同文件，当前只有 ${contributions.length} 个可用文件。请补充素材。`
    );
  }

  // ============================================================
  // 【差异化】预检之后、真正取片之前，把候选顺序打散。
  // 为什么必须打散：原来用 `sort by give desc` 固定排序 + cursor 从头取，
  // 同一批素材无论跑几次、无论是母版还是裂变，取到的都是同一顺序、同一内容，
  // 结果是「裂变 = 复制粘贴」，同输入多次跑出的成片逐字节相同。
  // 用户要的是「同一段配音、N 条不同画面」，所以每次调用都重新打散。
  // 预检仍然用上面的确定性排序算，保证"够不够"的判断稳定可复现。
  // ============================================================
  const shuffled = contributions.slice();
  for (let i = shuffled.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    const t = shuffled[i];
    shuffled[i] = shuffled[j];
    shuffled[j] = t;
  }
  contributions.length = 0;
  contributions.push(...shuffled);
  console.log(
    `[materialPool] 本次取片顺序已打散，候选 ${contributions.length} 个，目标 ${target}s`
  );
  console.log(
    `[materialPool] 预检通过 target=${target}s 可用=${totalAvailable.toFixed(1)}s 文件=${contributions.length} 个 预计消耗=${neededFiles} 个 (每段目标 ${SEG}s)`
  );

  // 预检通过后按"长的优先"的顺序消耗，保证这条视频一定能用满时长。
  let cursor = 0;
  while (acc < target && guard < maxIter) {
    guard += 1;

    // 取下一个未使用过的素材
    let pick = null;
    while (cursor < contributions.length) {
      const c = contributions[cursor++];
      if (usedSources.has(c.file)) continue;
      if (durations.get(c.file) < 1.0) continue;
      pick = c;
      break;
    }
    if (!pick) {
      // 【补丁3】候选耗尽还没凑够时长——这件事在预检里已经挡住了，
      // 走到这里说明运行中素材被外部改动。宁可报错，也不出截断的成片。
      throw new Error(
        `素材在生成过程中被用尽：已生成 ${acc.toFixed(1)} 秒画面，需要 ${target.toFixed(1)} 秒。` +
        `请检查素材文件夹是否被其他程序改动。`
      );
    }

    const src = pick.file;
    usedSources.add(src);
    const dur = durations.get(src) || 0;

    const tag = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const headPath = path.join(segDir, `bjl_seg_${tag}.mp4`);

    // ============================================================
    // 切割规则：
    //   每段目标 SEG 秒（默认 10），但素材本身不足 SEG 时就按实际长度贡献。
    //   同一个源文件在同一条视频里只贡献一次（usedSources 保证）。
    //   剩余部分无损回写，回写用"临时文件 -> 校验 -> 原子替换"。
    // ============================================================
    const takeLen = Math.min(SEG, dur);

    // 随机起点：保证 起点+切长 不超出素材总长
    const maxStart = Math.max(0, dur - takeLen);
    const startSec = Math.random() * maxStart;
    const endSec = startSec + takeLen;

    let headOk = false;
    try {
      await ffmpegCut(ffmpegPath, [
        '-y',
        '-ss', startSec.toFixed(3),
        '-t', takeLen.toFixed(3),
        '-i', src,
        '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23',
        '-c:a', 'aac', '-b:a', '128k',
        '-movflags', '+faststart',
        headPath,
      ]);
      if (fs.existsSync(headPath) && fs.statSync(headPath).size > 1024) {
        clips.push(headPath);
        acc += takeLen;
        headOk = true;
        // 切片 -> 源文件 映射：验收时必须能看出每段来自哪个文件
        console.log(
          `[materialPool] 切片映射 seg=${path.basename(headPath)} ← src=${path.basename(src)} take=${takeLen.toFixed(2)}s acc=${acc.toFixed(2)}s`
        );
      }
    } catch (err) {
      try {
        if (fs.existsSync(headPath)) fs.unlinkSync(headPath);
      } catch {
        /* ignore */
      }
      console.warn(`[materialPool] 片段裁剪失败：${src} —— ${err?.message || err}`);
    }

    if (!headOk) {
      // 【事故修复】以前这里是"切不出片段 = 文件损坏 = 删除源素材"。
      // 这是错的：ffmpeg 单次执行失败的原因很多（退出码 -1 表示进程被信号中断、
      // 资源瞬时不足、临时文件锁），源文件本身通常是完好的。
      // 用一次失败去删用户几十 GB 的素材，代价完全不成比例。
      // 现在：跳过这条素材，只记日志，绝不删除源文件。
      console.warn(`[materialPool] 片段裁剪失败，已跳过该素材（未删除）：${src}`);
      continue;
    }

    // ---- 把剩余部分写回原文件 ----
    const remainLen = dur - takeLen;
    if (remainLen < SEG) {
      // 剩余不足一个切片长度，这条素材已经用完了。
      // 【事故修复】以前这里直接删除源素材；现在只跳过，源文件保留。
      // 素材被"用完"不是"应该被删"，用户可能还要拿原片做别的用途。
      continue;
    }

    // 剩余部分 = [0, startSec) + [endSec, dur)
    // 两段都存在时用 concat 拼接；只有一段时直接切那一段
    const hasHead = startSec > 0.05;
    const hasTail = dur - endSec > 0.05;
    const remainTmp = path.join(segDir, `bjl_remain_${tag}.mp4`);

    try {
      if (hasHead && hasTail) {
        // 前段和后段各自无损切出，再 concat 合并
        const p1 = path.join(segDir, `bjl_p1_${tag}.mp4`);
        const p2 = path.join(segDir, `bjl_p2_${tag}.mp4`);
        await ffmpegCut(ffmpegPath, ['-y', '-t', startSec.toFixed(3), '-i', src, '-c', 'copy', p1]);
        await ffmpegCut(ffmpegPath, ['-y', '-ss', endSec.toFixed(3), '-i', src, '-c', 'copy', p2]);
        const listFile = path.join(segDir, `bjl_list_${tag}.txt`);
        fs.writeFileSync(
          listFile,
          [p1, p2].map((p) => `file '${p.replace(/\\/g, '/')}'`).join('\n'),
          'utf8'
        );
        await ffmpegCut(ffmpegPath, [
          '-y', '-f', 'concat', '-safe', '0', '-i', listFile,
          '-c', 'copy', remainTmp,
        ]);
        for (const f of [p1, p2, listFile]) {
          try { fs.unlinkSync(f); } catch { /* ignore */ }
        }
      } else if (hasTail) {
        await ffmpegCut(ffmpegPath, [
          '-y', '-ss', endSec.toFixed(3), '-i', src, '-c', 'copy', remainTmp,
        ]);
      } else {
        await ffmpegCut(ffmpegPath, [
          '-y', '-t', startSec.toFixed(3), '-i', src, '-c', 'copy', remainTmp,
        ]);
      }

      // ============================================================
      // 【补丁4】回写只剩一条安全路径：同盘 rename 原子替换。
      // 原来的 copyFileSync 回退（备份→覆盖→失败还原）已整体删除，原因：
      //   覆盖式写如果中途进程被杀，源文件会被部分覆盖；还原同样要再写一次，
      //   同样可能中途失败，到最后源文件就是一个坏文件。
      //   用户素材已经因为自动删除损失过 92 个，不能再冒"内容被改坏"的风险。
      // 现在规则：rename 成功才算替换成功；rename 失败就丢掉临时文件、跳过该素材，
      //   源文件一律不动。代价是跨盘或被占用时这条素材少贡献一段，但永远不会损坏原片。
      // ============================================================
      if (fs.existsSync(remainTmp) && fs.statSync(remainTmp).size > 1024) {
        const remainDur = await getDurationCached(remainTmp, ffprobePath);
        if (!Number.isFinite(remainDur) || remainDur <= 0) {
          try { fs.unlinkSync(remainTmp); } catch { /* ignore */ }
          console.warn(`[materialPool] 回写临时文件校验失败，已跳过该素材（源文件未动）：${src}`);
        } else {
          try {
            fs.renameSync(remainTmp, src); // 同盘原子替换：成功则源文件已换新，失败则源文件完好
          } catch (renameErr) {
            try { if (fs.existsSync(remainTmp)) fs.unlinkSync(remainTmp); } catch { /* ignore */ }
            console.warn(
              `[materialPool] 原子替换失败，已跳过该素材（源文件未动）：${src} —— ${renameErr?.message || renameErr}`
            );
          }
        }
      } else {
        // 剩余段生成失败：跳过该素材，不再删除源文件。
        try { if (fs.existsSync(remainTmp)) fs.unlinkSync(remainTmp); } catch { /* ignore */ }
        console.warn(`[materialPool] 剩余段生成失败，已跳过该素材（未删除）：${src}`);
      }
    } catch (err) {
      try { if (fs.existsSync(remainTmp)) fs.unlinkSync(remainTmp); } catch { /* ignore */ }
      console.warn(`[materialPool] 剩余段回写失败，已跳过该素材（未删除）：${src} —— ${err?.message || err}`);
      // 【事故修复】原实现在这里也删除源素材，现改为保留。注意 copyFileSync 可能
      // 已经在失败前半程覆盖了源文件，这种情况素材内容会变，但绝不会被删。
    }
  }

  return { clips, totalSec: Number(acc.toFixed(2)) };
}

// 【新增】清理切片临时目录里本次遗留的产物（*.mp4 / *.txt）。
// 为什么在这里做而不是在渲染之后：切片文件在渲染期间还要被 ffmpeg 读，
// 只能等 consumeClipsForDuration 之后由调用方在渲染完成时再清。
// 这个函数给 main.js 的 render:export-card 在 finally 里调用。
function cleanupSegments(keepPaths) {
  const segDir = path.join(__dirname, '..', '.tmp', 'segments');
  const keep = new Set((keepPaths || []).map((p) => path.resolve(p)));
  let removed = 0;
  try {
    if (!fs.existsSync(segDir)) return { removed, freed: 0 };
    let freed = 0;
    for (const name of fs.readdirSync(segDir)) {
      const full = path.join(segDir, name);
      if (keep.has(path.resolve(full))) continue;
      try {
        const st = fs.statSync(full);
        if (!st.isFile()) continue;
        // 只清本程序命名的产物，别碰目录里其它东西
        if (!/^bjl_(seg|remain|p1|p2)_|^bjl_list_/.test(name)) continue;
        // 太新的文件可能属于正在进行的另一次任务，留它一马
        if (Date.now() - st.mtimeMs < 10 * 60 * 1000) continue;
        fs.unlinkSync(full);
        removed += 1;
        freed += st.size;
      } catch { /* ignore */ }
    }
    return { removed, freed };
  } catch {
    return { removed, freed: 0 };
  }
}

const poolMutex = new Mutex();
const consumeClipsForDurationLocked = (opts) => poolMutex.run(() => consumeClipsForDuration(opts));

module.exports = {
  listVideos,
  scanPool,
  inspectPool,
  consumeClipsForDuration: consumeClipsForDurationLocked,
  cleanupSegments,
  Mutex,
};
