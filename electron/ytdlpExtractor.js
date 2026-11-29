const fs = require('fs');
const path = require('path');
const os = require('os');
const { execFile } = require('child_process');
const { getMediaDuration } = require('./ffmpegEngine');

// ============================================================
// yt-dlp 驱动的小红书/抖音/B站/视频号等平台链接解析
// 原直链方案只接受 content-type 含 video/ 的直接 mp4，
// 对分享页 100% 失败；这里改为优先调用 yt-dlp 解析出真实媒体流。
// ============================================================

const PLATFORM_HOSTS = {
  douyin: ['douyin.com', 'iesdouyin.com', 'v.douyin.com'],
  bilibili: ['bilibili.com', 'b23.tv'],
  kuaishou: ['kuaishou.com', 'chenzhongtech.com'],
  xiaohongshu: ['xiaohongshu.com', 'xhslink.com'],
  weixin: ['channels.weixin.qq.com', 'mp.weixin.qq.com'],
  toutiao: ['toutiao.com', 'ixigua.com'],
  baijiahao: ['baijiahao.baidu.com'],
  weibo: ['weibo.com', 'weibo.cn'],
};

/**
 * 从任意文本中抽取第一个可用 URL
 * 用户经常直接粘贴整段抖音分享文案，形如：
 *   "7.43 复制打开抖音，看看【某某的作品】 # 热门 https://v.douyin.com/iRNBho6u/"
 * 直接丢给 yt-dlp 会报 "is not a valid URL"。
 */
const KNOWN_HOSTS = [
  'douyin.com', 'iesdouyin.com', 'bilibili.com', 'b23.tv',
  'xiaohongshu.com', 'xhslink.com', 'kuaishou.com', 'chenzhongtech.com',
  'weixin.qq.com', 'channels.weixin.qq.com', 'toutiao.com', 'ixigua.com',
  'weibo.com', 'weibo.cn', 'baijiahao.baidu.com', 'youtube.com', 'youtu.be',
  'mp.weixin.qq.com', 'haokan.baidu.com', 'pipix.com',
];

// 是否属于已知短视频平台
function isKnownPlatformUrl(u) {
  try {
    const host = new URL(u).hostname.toLowerCase();
    return KNOWN_HOSTS.some((h) => host === h || host.endsWith('.' + h));
  } catch {
    return false;
  }
}

/**
 * 从任意文本中抽取第一个可用 URL
 * 用户经常直接粘贴整段抖音分享文案，形如：
 *   "7.43 复制打开抖音，看看【某某的作品】 # 热门 https://v.douyin.com/iRNBho6u/"
 * 直接丢给 yt-dlp 会报 "is not a valid URL"。
 */
function extractUrlFromText(text) {
  const s = String(text || '').trim();
  if (!s) return null;

  // 统一收集所有 http(s) 链接，不做“纯 URL 提前返回”，
  // 否则 URL 后面紧跟中文时会把中文一起带出去。
  // 字符类排除：空白、中文、全角标点、常见结束符
  const urlRe = /https?:\/\/[^\s\u4e00-\u9fa5，。！？、；：（）【】《》「」『』""'']+/gi;
  const raw = s.match(urlRe) || [];

  const cleaned = raw
    .map((u) =>
      u
        // 尾部可能粘着的英文标点
        .replace(/[.,;:!?)\]}'"]+$/g, '')
        // 尾部可能粘着的中文（不在字符类里被排除的情况，兜底再剥一次）
        .replace(/[\u4e00-\u9fa5，。！？、；：（）【】《》「」『』]+$/g, '')
        .trim()
    )
    .filter(Boolean);

  if (cleaned.length === 0) return null;

  // 优先返回已知短视频平台的链接（分享文案里可能混入短链和长链）
  const preferred = cleaned.find(isKnownPlatformUrl);
  return preferred || cleaned[0];
}
function detectPlatform(url) {
  let host = '';
  try {
    host = new URL(String(url)).hostname.toLowerCase();
  } catch {
    return 'unknown';
  }
  for (const [name, hosts] of Object.entries(PLATFORM_HOSTS)) {
    if (hosts.some((h) => host === h || host.endsWith('.' + h))) return name;
  }
  return 'unknown';
}

// 查找本机 yt-dlp：PATH → pip Scripts → Python -m 兜底
// 结果缓存，避免每次调用都探测
let cachedYtDlp = undefined;

function findYtDlpSync() {
  if (cachedYtDlp !== undefined) return cachedYtDlp;
  const candidates = [];

  const exts = ['.exe', '']; // Windows 用 exe，其它平台无后缀
  const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
  const pythonVersionDirs = ['Python313', 'Python312', 'Python311', 'Python314', 'Python310'];

  // 1. PATH 里的 yt-dlp
  for (const dir of pathDirs) {
    for (const ext of exts) {
      candidates.push(path.join(dir, `yt-dlp${ext}`));
    }
  }

  // 2. 常见 Python Scripts 目录（PATH 里不一定有）
  const home = os.homedir();
  const scriptRoots = [
    `C:\\Users\\${process.env.USERNAME || ''}\\AppData\\Local\\Programs\\Python`,
    'C:\\Program Files\\Python',
    'D:\\DevTools',
    path.join(home, 'AppData', 'Roaming', 'Python'),
  ];
  for (const root of scriptRoots) {
    for (const ver of pythonVersionDirs) {
      for (const ext of exts) {
        candidates.push(path.join(root, ver, 'Scripts', `yt-dlp${ext}`));
        candidates.push(path.join(root, `Python${ver.replace('Python', '')}`, 'Scripts', `yt-dlp${ext}`));
      }
    }
  }
  // 精确补上用户机器上已知的路径
  candidates.push('D:\\DevTools\\Python313\\Scripts\\yt-dlp.exe');

  for (const c of candidates) {
    try {
      if (c && fs.existsSync(c) && fs.statSync(c).isFile()) {
        cachedYtDlp = c;
        return c;
      }
    } catch {
      /* ignore */
    }
  }
  cachedYtDlp = null;
  return null;
}

function execFileAsync(file, args, options = {}) {
  return new Promise((resolve) => {
    execFile(file, args, { windowsHide: true, maxBuffer: 16 * 1024 * 1024, ...options }, (err, stdout = '', stderr = '') => {
      resolve({ err, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

// 从 yt-dlp 的 stderr 中提炼人类可读的错误
function describeYtDlpError(stderr, url) {
  const t = String(stderr || '');
  if (/Fresh cookies|Sign in to confirm|cookies are needed/i.test(t)) {
    return '该平台需要登录 Cookie 才能解析。请在浏览器登录后导出 cookies.txt，或在设置中填写 Cookie 文件路径';
  }
  if (/Unsupported URL/i.test(t)) return `yt-dlp 不支持该链接：${url}`;
  if (/Video unavailable|This video is unavailable|已被删除|不存在/i.test(t)) return '视频不存在、已删除或仅作者可见';
  if (/Private video/i.test(t)) return '该视频为私密视频，无法访问';
  if (/ffmpeg is not installed/i.test(t)) return 'yt-dlp 未找到 ffmpeg，请检查 ffmpeg 路径设置';
  if (/is older than|update/i.test(t) && /ERROR/i.test(t)) return `yt-dlp 版本过旧，请执行 yt-dlp -U 更新：${t.slice(0, 200)}`;
  const line = t.split('\n').find((l) => /ERROR/i.test(l)) || t.split('\n')[0] || '未知错误';
  return line.replace(/^ERROR:\s*/i, '').slice(0, 300);
}

/**
 * 用 yt-dlp 解析链接并下载【音频轨】
 * @returns {{ audioPath, audioName, durationSec, title, platform, uploader }}
 */
async function extractAudioByYtDlp({ url, outDir, ffmpegPath, ffprobePath, cookiesFile, cookiesFromBrowser }) {
  // 关键：用户常粘贴整段分享文案，必须先抽出真实 URL 再交给 yt-dlp
  const realUrl = extractUrlFromText(url);
  if (!realUrl) {
    throw new Error(
      '没有从输入中找到有效链接。抖音/快手请复制完整分享文案（里面含 https://v.douyin.com/... 这类短链），或直接粘贴视频页面地址'
    );
  }
  url = realUrl;

  const ytdlp = findYtDlpSync();
  if (!ytdlp) {
    throw new Error(
      '本机未找到 yt-dlp。请先安装：pip install -U yt-dlp，或在设置中指定 yt-dlp 路径'
    );
  }

  const stamp = `${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const destDir = outDir || path.join(os.tmpdir(), 'bjl_link_audio');
  fs.mkdirSync(destDir, { recursive: true });

  // 用 .%(ext)s 让 yt-dlp 自己定容器，避免非法扩展名
  const outTpl = path.join(destDir, `原声_${stamp}.%(ext)s`);

  const baseArgs = [
    '--no-update',
    '--no-warnings',
    '--no-playlist',
    '--newline',
    '-f', 'bestaudio[ext=m4a]/bestaudio/best',
    '-o', outTpl,
  ];

  // ffmpeg 位置：优先项目内置 ffmpeg-static，保证抽轨/转封装可用
  if (ffmpegPath && fs.existsSync(ffmpegPath)) {
    baseArgs.push('--ffmpeg-location', path.dirname(ffmpegPath));
  }
  if (cookiesFile && fs.existsSync(cookiesFile)) {
    baseArgs.push('--cookies', cookiesFile);
  } else if (cookiesFromBrowser) {
    baseArgs.push('--cookies-from-browser', cookiesFromBrowser);
  }

  // 第一步：只取元信息（标题/时长），快速失败
  const meta = await execFileAsync(
    ytdlp,
    [...baseArgs, '--skip-download', '--print', '%(title)s\t%(duration)s\t%(uploader)s', url],
    { timeout: 60000 }
  );
  if (meta.err) {
    throw new Error(describeYtDlpError(meta.stderr, url));
  }
  const metaLine = meta.stdout.trim().split('\n').filter(Boolean).pop() || '';
  const [title = '', durationRaw = '', uploader = ''] = metaLine.split('\t');

  // 第二步：真正下载音频
  const dl = await execFileAsync(ytdlp, [...baseArgs, url], { timeout: 15 * 60 * 1000 });
  if (dl.err) {
    throw new Error(describeYtDlpError(dl.stderr, url));
  }

  // 找出产物文件
  const produced = fs
    .readdirSync(destDir)
    .filter((f) => f.startsWith(`原声_${stamp}.`))
    .map((f) => path.join(destDir, f))
    .filter((f) => {
      try {
        return fs.statSync(f).size > 1024;
      } catch {
        return false;
      }
    });

  if (produced.length === 0) {
    throw new Error('yt-dlp 执行完成但未生成音频文件，请检查链接或 yt-dlp 版本');
  }

  let audioPath = produced[0];
  let audioName = path.basename(audioPath);

  // 统一转成 mp3，方便后续 ffmpeg 拼接（保证播放器兼容）
  if (!/\.mp3$/i.test(audioPath)) {
    const mp3Path = audioPath.replace(/\.[^.]+$/, '.mp3');
    const conv = await execFileAsync(
      ffmpegPath,
      ['-y', '-i', audioPath, '-vn', '-acodec', 'libmp3lame', '-q:a', '2', mp3Path],
      { timeout: 10 * 60 * 1000 }
    );
    if (!conv.err && fs.existsSync(mp3Path) && fs.statSync(mp3Path).size > 1024) {
      try { fs.unlinkSync(audioPath); } catch { /* ignore */ }
      audioPath = mp3Path;
      audioName = path.basename(mp3Path);
    }
  }

  const probed = await getMediaDuration(audioPath, ffprobePath).catch(() => 0);
  const durationSec = Number(probed) > 0 ? Number(probed) : Number(parseFloat(durationRaw)) || 0;

  return {
    audioPath,
    audioName,
    durationSec: Number(durationSec.toFixed(1)),
    title: title || '',
    uploader: uploader || '',
    platform: detectPlatform(url),
    via: 'yt-dlp',
  };
}

module.exports = {
  extractUrlFromText,
  detectPlatform,
  findYtDlpSync,
  extractAudioByYtDlp,
  describeYtDlpError,
  PLATFORM_HOSTS,
};
