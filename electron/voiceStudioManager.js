/**
 * VoiceStudio 本地配音服务管理器
 *
 * 职责：
 *   1. 百家号启动时，自动拉起 VoiceStudio（若未运行）
 *   2. 等它的 OpenAI 兼容接口（/v1/audio/speech）就绪
 *   3. 百家号退出时，只关掉「我自己拉起来的那一个」
 *
 * 设计要点：
 *   - 如果用户自己已开着 VoiceStudio，我**不接管、不关闭**它（避免杀掉用户的窗口）
 *   - 只有 spawnedByUs = true 时才在退出时关闭
 *   - 关闭用 WM_CLOSE 优雅关闭，等不到再用 taskkill
 *   - 所有失败都写进状态，不静默吞
 */
const { spawn, execFile } = require('child_process');
const http = require('http');
const path = require('path');
const fs = require('fs');

// 常见安装位置（按优先级）
const CANDIDATE_PATHS = [
  path.join(process.env.LOCALAPPDATA || '', 'Programs', 'VoiceStudio', 'VoiceStudio.exe'),
  path.join(process.env.LOCALAPPDATA || '', 'Programs', 'voicestudio', 'VoiceStudio.exe'),
  'C:\\Program Files\\VoiceStudio\\VoiceStudio.exe',
];

const BASE_URL = 'http://127.0.0.1:3900';
const HEALTH_PATH = '/health';
const READY_TIMEOUT_MS = 180000; // 首次启动要加载模型，给足 3 分钟
const POLL_INTERVAL_MS = 1500;

let spawnedByUs = false;
let childPid = null;
let ready = false;
let lastError = null;
let readyWaiters = [];

function findExe() {
  for (const p of CANDIDATE_PATHS) {
    try {
      if (p && fs.existsSync(p)) return p;
    } catch (_) { /* ignore */ }
  }
  return null;
}

/**
 * 给子进程用的代理地址。
 * 优先用本进程已有的 HTTP(S)_PROXY；其次读 Windows 系统代理（注册表 ProxyServer）。
 * 读不到就返回 null（直连）。
 */
function resolveProxyForChild() {
  const own = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy;
  if (own) return own.trim();

  // Windows 系统代理
  if (process.platform === 'win32') {
    try {
      const { execFileSync } = require('child_process');
      const out = execFileSync(
        'reg',
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', 'ProxyServer'],
        { encoding: 'utf8', windowsHide: true, timeout: 3000 }
      );
      const m = out.match(/ProxyServer\s+REG_SZ\s+(\S+)/i);
      if (m && m[1]) {
        let s = m[1].trim();
        // 可能是 "http=1.2.3.4:8080;https=..." 这种分段格式，取 https 或 http
        if (s.includes('=')) {
          const parts = {};
          for (const seg of s.split(';')) {
            const [k, v] = seg.split('=');
            if (k && v) parts[k.trim().toLowerCase()] = v.trim();
          }
          s = parts.https || parts.http || '';
        }
        if (s) {
          if (!/^https?:\/\//i.test(s)) s = 'http://' + s;
          return s;
        }
      }
    } catch (_) { /* 读不到就直连 */ }
  }
  return null;
}

/** 问一次 /health，返回 true 表示后端已在监听且健康 */
function probeHealth(timeoutMs = 2500) {
  return new Promise((resolve) => {
    const req = http.get(
      { host: '127.0.0.1', port: 3900, path: HEALTH_PATH, timeout: timeoutMs },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { body += c; });
        res.on('end', () => {
          try {
            const j = JSON.parse(body);
            resolve(j && j.status === 'ok');
          } catch (_) {
            resolve(false);
          }
        });
      }
    );
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

function notifyWaiters() {
  const list = readyWaiters;
  readyWaiters = [];
  for (const fn of list) fn(ready);
}

/**
 * 确保 VoiceStudio 已启动且接口可用。
 * @param {{ exePath?: string, timeoutMs?: number, silent?: boolean }} opts
 * @returns {Promise<{ ok: boolean, alreadyRunning: boolean, started: boolean, error?: string }>}
 */
async function ensureRunning(opts = {}) {
  const timeoutMs = opts.timeoutMs || READY_TIMEOUT_MS;

  // 【解耦】默认不自动拉起 VoiceStudio。
  // 用户明确要求：配音自己创作好存进文件夹即可，软件不该去管 VoiceStudio 的死活。
  // 只有当调用方显式传 { autostart: true } 时才启动。
  if (!opts.autostart) {
    const alive = await probeHealth();
    if (alive) {
      ready = true;
      lastError = null;
      return { ok: true, alreadyRunning: true, started: false };
    }
    lastError = null;
    ready = false;
    return {
      ok: false,
      alreadyRunning: false,
      started: false,
      error: '未连接 VoiceStudio（当前为手动解耦模式，不自动启动）',
    };
  }

  // 1) 已经在跑（用户自己开的，或者上次没关干净）
  const already = await probeHealth();
  if (already) {
    ready = true;
    lastError = null;
    return { ok: true, alreadyRunning: true, started: false };
  }

  // 2) 需要拉起
  const exe = opts.exePath || findExe();
  if (!exe) {
    lastError = '找不到 VoiceStudio.exe。请先安装 VoiceStudio，或在设置里指定它的路径。';
    return { ok: false, alreadyRunning: false, started: false, error: lastError };
  }

  try {
    // 关键：必须清掉 ELECTRON_RUN_AS_NODE。
    // 本进程若是被以该变量启动的（或从这种环境继承），子 Electron 会退化成纯 Node，
    // 表现为「启动后立刻 exit 0，无窗口、无后端、无任何报错」。
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;

    // 关键二：VoiceStudio 启动时后端会调 huggingface_hub.list_repo_tree 校验权重，
    // 必须能连上 HF。若本进程有代理，一并传给子进程；没有则用系统代理。
    // 否则报 WinError 10060 连接失败 -> 503 TTS engine could not load its model。
    const proxy = resolveProxyForChild();
    if (proxy) {
      for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy']) {
        if (!env[k]) env[k] = proxy;
      }
      if (!env.NO_PROXY) {
        env.NO_PROXY = '127.0.0.1,localhost,::1';
        env.no_proxy = env.NO_PROXY;
      }
    }

    const child = spawn(exe, [], {
      detached: true,
      stdio: 'ignore',
      windowsHide: false,
      env,
    });
    child.on('error', (e) => {
      lastError = `启动 VoiceStudio 出错：${e && e.message ? e.message : e}`;
    });
    child.unref();
    childPid = child.pid;
    spawnedByUs = true;
  } catch (err) {
    lastError = `启动 VoiceStudio 失败：${err && err.message ? err.message : err}`;
    return { ok: false, alreadyRunning: false, started: false, error: lastError };
  }

  // 3) 轮询等待就绪
  const deadline = Date.now() + timeoutMs;
  let minimized = false;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    // 窗口一出现就最小化，别让它挡在用户面前
    // 注意：只做「最小化」，不做隐藏——隐藏可能触发它的省电策略把模型卸掉
    if (!minimized && childPid) {
      try {
        if (minimizeWindowOfPid(childPid)) minimized = true;
      } catch (_) { /* 拿不到窗口就下轮再试 */ }
    }
    if (await probeHealth()) {
      ready = true;
      lastError = null;
      notifyWaiters();
      // 就绪后再补一次：有的 Electron 应用是后台才建窗口
      if (!minimized) {
        try { minimizeWindowOfPid(childPid); } catch (_) {}
      }
      return { ok: true, alreadyRunning: false, started: true };
    }
  }

  lastError = `VoiceStudio 启动后 ${Math.round(timeoutMs / 1000)} 秒内接口仍未就绪（${BASE_URL}${HEALTH_PATH}）`;
  return { ok: false, alreadyRunning: false, started: true, error: lastError };
}

/**
 * 把这个 PID 的主窗口最小化。
 * Electron 的 PID 和窗口句柄不直接对应，用 EnumWindows + GetWindowThreadProcessId 找。
 * 返回 true 表示找到了窗口并已最小化。
 */
function minimizeWindowOfPid(targetPid) {
  if (!targetPid || process.platform !== 'win32') return false;
  const { execFileSync } = require('child_process');
  // 用 PowerShell 做枚举：FindWindow 类 API 在纯 Node 里要额外依赖，这里复用系统能力
  const script = `
$ErrorActionPreference='SilentlyContinue'
Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
using System.Text;
public class W {
  [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
  public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
  [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
}
"@
$target = ${targetPid}
$found = 0
$cb = [W+EnumWindowsProc]{
  param($h, $l)
  $p = 0
  [void][W]::GetWindowThreadProcessId($h, [ref]$p)
  if ($p -eq $target -and [W]::IsWindowVisible($h) -and [W]::GetWindowTextLength($h) -gt 0) {
    [void][W]::ShowWindow($h, 6)  # SW_MINIMIZE
    $script:found = 1
  }
  return $true
}
[void][W]::EnumWindows($cb, [IntPtr]::Zero)
Write-Output $script:found
`;
  try {
    const out = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      windowsHide: true,
      timeout: 8000,
    });
    return String(out).trim().includes('1');
  } catch (_) {
    return false;
  }
}

/** 只关闭「我们拉起来的」那个；用户自己开的不动 */
function shutdownIfOurs() {
  if (!spawnedByUs) return { stopped: false, reason: '不是本程序启动的，保持不动' };
  const pid = childPid;
  spawnedByUs = false;
  childPid = null;
  ready = false;
  if (!pid) return { stopped: false, reason: '无 PID 记录' };

  // 优雅关闭：先 taskkill 不带 /F，让它有机会走 WM_CLOSE / 正常退出
  execFile('taskkill', ['/PID', String(pid), '/T'], { windowsHide: true }, (err) => {
    if (err) {
      // 兜底强杀
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {});
    }
  });
  return { stopped: true, pid };
}

function getStatus() {
  return {
    ready,
    spawnedByUs,
    childPid,
    baseUrl: BASE_URL,
    exePath: findExe(),
    lastError,
  };
}

module.exports = {
  ensureRunning,
  shutdownIfOurs,
  getStatus,
  probeHealth,
  BASE_URL,
};
