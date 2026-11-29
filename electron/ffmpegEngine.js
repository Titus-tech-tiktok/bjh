const { execFile, spawn } = require('child_process');
const path = require('path');
const fs = require('fs');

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
    try {
      // 先打标记，让 ffmpegCut 能区分"用户主动停止"和"ffmpeg 自己失败"
      if (typeof child.bjlStopRequested === 'function') child.bjlStopRequested();
      child.kill();
    } catch { /* ignore */ }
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
 * 成片体检：确认这是一个"能播放、有画面、有时长"的视频文件。
 * 为什么不能只看 size>0：实测发现 50000 字节全是 0x07 的垃圾文件，
 * ffprobe 会把它识别成 amrnb 音频并给出 76.9 秒的假时长 —— 只有音频流、没有视频流。
 * 用户要的是一个能看的 mp4，所以必须同时具备：视频流 + 时长 > 0。
 */
function probeVideoFile(filePath, ffprobePath = 'ffprobe') {
  return new Promise((resolve) => {
    execFile(
      ffprobePath,
      [
        '-v', 'error',
        '-show_entries', 'format=duration,format_name',
        '-show_entries', 'stream=codec_type',
        '-of', 'json',
        filePath,
      ],
      { windowsHide: true, maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        if (err) return resolve({ ok: false, reason: 'ffprobe 打不开这个文件（可能已损坏）', durationSec: 0 });
        let info;
        try { info = JSON.parse(stdout); } catch { return resolve({ ok: false, reason: 'ffprobe 输出无法解析', durationSec: 0 }); }
        const streams = Array.isArray(info?.streams) ? info.streams : [];
        const hasVideo = streams.some((s) => s && s.codec_type === 'video');
        const duration = Number(info?.format?.duration);
        const formatName = String(info?.format?.format_name || '');
        const durSec = Number.isFinite(duration) ? duration : 0;
        if (!hasVideo) {
          return resolve({
            ok: false,
            reason: `文件里没有视频画面（ffprobe 识别为 ${formatName || '未知格式'}，只有 ${streams.length} 条流）`,
            durationSec: durSec,
            formatName,
          });
        }
        if (!(durSec > 0)) return resolve({ ok: false, reason: '视频时长读不出来或为 0', durationSec: 0, formatName });
        return resolve({ ok: true, reason: '', durationSec: durSec, formatName });
      }
    );
  });
}

/**
 * 把已存在的旧成片移进同目录的「历史\」并加时间戳，绝不直接覆盖。
 * 为什么不能直接 unlink：用户重跑一次，上一版成片就没了，找不回来。
 * 文件夹里的 历史\ 让"每次重跑都留一份"，用户自己能翻回去看。
 * 文件名格式：母版_20261129-093512.mp4（同一秒重名会加 (2)、(3)）
 */
function archiveExisting(outputPath) {
  if (!fs.existsSync(outputPath)) return null;
  const dir = path.dirname(outputPath);
  const ext = path.extname(outputPath);
  const stem = path.basename(outputPath, ext);
  const histDir = path.join(dir, '历史');
  try {
    fs.mkdirSync(histDir, { recursive: true });
  } catch (err) {
    // 建不了历史目录就报错，不能悄悄覆盖掉用户上一版成片
    throw new Error(`无法创建「历史」文件夹，为避免覆盖旧成片本次不计为完成：${(err && err.message) || err}`);
  }

  const now = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;

  let dest = path.join(histDir, `${stem}_${stamp}${ext}`);
  let n = 2;
  while (fs.existsSync(dest)) {
    dest = path.join(histDir, `${stem}_${stamp}(${n})${ext}`);
    n += 1;
  }

  try {
    fs.renameSync(outputPath, dest); // 同盘原子移动
  } catch (err) {
    throw new Error(`旧成片移入「历史」失败，为避免覆盖本次不计为完成：${(err && err.message) || err}`);
  }
  return dest;
}

/**
 * 成片落盘终检 + 原子转正。
 * 把这段单独抽成函数，是为了能被真实调用测到——内联在 IPC handler 里时
 * 只能靠"造一个坏场景"碰运气，而坏场景（0 字节、截断、断电）恰恰最难自然复现。
 *
 * 规则（任何一项不过都抛错，绝不返回成功）：
 *   1. tmp 文件必须存在
 *   2. size 必须 > 1024（0 字节和几乎空的都不算成片）
 *   3. 必须能读出来时长
 *   4. 必须有视频流（实测教训：全 0x07 的垃圾会被 ffprobe 认成 amrnb 并给出假时长）
 * 全部通过后，才把 tmp 原子 rename 成最终名；失败一律删掉 tmp，不留半截文件。
 */
async function finalizeRenderedVideo({ tmpPath, outputPath, ffprobePath = 'ffprobe', minBytes = 1024 }) {
  const drop = () => {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch { /* ignore */ }
  };

  let st = null;
  try { st = fs.statSync(tmpPath); } catch { st = null; }
  if (!st) {
    drop();
    throw new Error('输出文件不存在，本次不计为完成');
  }
  if (st.size <= minBytes) {
    const size = st.size;
    drop();
    throw new Error(`输出文件只有 ${size} 字节，不是有效视频，本次不计为完成`);
  }

  const dur = await getMediaDuration(tmpPath, ffprobePath).catch(() => 0);
  if (!Number.isFinite(dur) || dur <= 0) {
    drop();
    throw new Error('输出文件无法解析出时长，可能是损坏的 mp4，本次不计为完成');
  }

  const probe = await probeVideoFile(tmpPath, ffprobePath);
  if (!probe.ok) {
    drop();
    throw new Error(`${probe.reason}，本次不计为完成`);
  }

  try {
    // 目标已存在 = 这是重跑。先把旧成片移进「历史\」，再放新片。
    const archivedTo = archiveExisting(outputPath);
    fs.renameSync(tmpPath, outputPath);
    return {
      outputPath,
      bytes: st.size,
      durationSec: Number(Number(probe.durationSec).toFixed(2)),
      archivedTo: archivedTo || null,
    };
  } catch (renameErr) {
    drop();
    if (renameErr && /不计为完成/.test(String(renameErr.message))) throw renameErr;
    throw new Error(
      `成片已渲染完成但改名失败，本次不计为完成：${(renameErr && renameErr.message) || renameErr}`
    );
  }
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
  //
  // 【竖屏出片】输出统一 1080x1920（9:16）30fps，这是抖音/快手/视频号/小红书
  // 的标准竖屏规格。原实现是 1920x1080 横屏，发到短视频平台会带上下黑边。
  // force_original_aspect_ratio=increase + crop 表示"铺满并居中裁切"：
  // 源素材无论横竖、宽高比如何，都会填满整个竖屏画面，不留黑边。
  const OUT_W = 1080;
  const OUT_H = 1920;
  const OUT_FPS = 30;

  const inputArgs = [];
  const filterParts = [];

  videoClips.forEach((clipPath, idx) => {
    inputArgs.push('-i', clipPath);
    filterParts.push(
      `[${idx}:v]scale=${OUT_W}:${OUT_H}:force_original_aspect_ratio=increase,` +
      `crop=${OUT_W}:${OUT_H},fps=${OUT_FPS},format=yuv420p,setsar=1[v${idx}]`
    );
  });

  const audioInputIndex = videoClips.length;
  inputArgs.push('-i', audioPath);

  const concatInputs = videoClips.map((_, idx) => `[v${idx}]`).join('');
  filterParts.push(`${concatInputs}concat=n=${videoClips.length}:v=1:a=0[outv]`);

  // 输出路径可能是 xxx.mp4.tmp（渲染先写临时文件、校验通过再 rename 成 xxx.mp4）。
  // ffmpeg 默认按扩展名猜封装格式，末尾的 .tmp 它认不出来会直接失败；
  // 所以只要目标不是 .mp4 就必须显式指定容器为 mp4。
  const outExt = path.extname(outputPath).toLowerCase();
  const formatArgs = outExt === '.mp4' ? [] : ['-f', 'mp4'];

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
    ...formatArgs,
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

module.exports = { getMediaDuration, probeVideoFile, finalizeRenderedVideo, renderTaskCard, registerChild, killAllChildren };
