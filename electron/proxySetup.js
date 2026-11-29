const { execFileSync } = require('child_process');
const http = require('http');
const https = require('https');
const { URL } = require('url');

// ============================================================
// 网络代理统一出口（零第三方依赖）
//
// 为什么不用 undici：
//   实测 undici 6/8 在 Electron 33（内置 Node 20）下会破坏
//   require('electron') 的解析，使 app 变成 undefined，应用直接崩溃。
//   所以这里改用 Node 原生 http/https + CONNECT 隧道，最稳。
//
// 覆盖范围：
//   - 本项目自己写的 httpRequest / httpsRequest 走代理
//   - 全局 fetch 通过 patch 注入 dispatcher 的方式不可行，故：
//     凡需要代理的请求，统一改走 netRequest()
// ============================================================

let current = { mode: 'system', proxy: null, note: '未初始化' };

// ---------- 读取 Windows 系统代理 ----------
function readSystemProxy() {
  if (process.platform !== 'win32') return null;
  const reg = (key) => {
    try {
      const out = execFileSync(
        'reg',
        ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings', '/v', key],
        { windowsHide: true, timeout: 4000, encoding: 'latin1' }
      );
      return out;
    } catch {
      return '';
    }
  };

  const enableOut = reg('ProxyEnable');
  if (!/ProxyEnable\s+REG_DWORD\s+0x1/i.test(enableOut)) return null;

  const serverOut = reg('ProxyServer');
  const m = serverOut.match(/ProxyServer\s+REG_SZ\s+(\S+)/i);
  if (!m) return null;

  let server = m[1].trim();
  if (server.includes('=')) {
    const parts = {};
    for (const kv of server.split(';')) {
      const [k, v] = kv.split('=');
      if (k) parts[String(k).trim().toLowerCase()] = String(v || '').trim();
    }
    server = parts.https || parts.http || '';
  }
  if (!server) return null;
  if (!/^https?:\/\//i.test(server)) server = `http://${server}`;
  return server;
}

// ---------- 配置 ----------
function applyProxy(options = {}) {
  const mode = options.mode || 'system';
  let proxy = null;
  let note = '';

  if (mode === 'off') {
    note = '已关闭代理，所有请求直连';
  } else if (mode === 'manual') {
    proxy = String(options.proxyUrl || '').trim();
    if (proxy && !/^https?:\/\//i.test(proxy)) proxy = `http://${proxy}`;
    note = proxy ? `使用手动代理 ${proxy}` : '手动模式但未填写地址，改为直连';
    if (!proxy) proxy = null;
  } else {
    proxy = readSystemProxy();
    note = proxy ? `跟随系统代理 ${proxy}` : '系统未启用代理，使用直连';
  }

  current = { mode, proxy, note };
  return { ...current };
}

function getProxyState() {
  return { ...current };
}

// ---------- 代理隧道请求 ----------
// 把一次 HTTP(S) 请求通过 HTTP CONNECT 隧道发出去
function proxyRequest({ proxyUrl, targetUrl, method = 'GET', headers = {}, body, timeout = 30000 }) {
  return new Promise((resolve, reject) => {
    const target = new URL(targetUrl);
    const proxy = new URL(proxyUrl);
    const isHttps = target.protocol === 'https:';
    const targetPort = target.port || (isHttps ? 443 : 80);
    const hostPort = `${target.hostname}:${targetPort}`;

    // 1. 和代理建立 CONNECT 隧道
    const req = http.request({
      host: proxy.hostname,
      port: proxy.port || 80,
      method: 'CONNECT',
      path: hostPort,
      headers: { Host: hostPort },
      timeout,
    });

    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy();
        reject(new Error(`代理 CONNECT 失败 HTTP ${res.statusCode}`));
        return;
      }

      const mod = isHttps ? https : http;
      const opts = {
        host: target.hostname,
        port: targetPort,
        path: target.pathname + target.search,
        method,
        headers: { Host: target.host, ...headers },
        socket,          // 复用隧道
        agent: false,
        timeout,
      };

      const inner = mod.request(opts, (res2) => {
        const chunks = [];
        res2.on('data', (c) => chunks.push(c));
        res2.on('end', () => {
          resolve({
            status: res2.statusCode,
            headers: res2.headers,
            body: Buffer.concat(chunks),
          });
        });
      });
      inner.on('error', reject);
      inner.on('timeout', () => inner.destroy(new Error('请求超时')));
      if (body) inner.write(body);
      inner.end();
    });

    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('代理连接超时')));
    req.end();
  });
}

// ---------- 统一请求入口 ----------
/**
 * 走当前代理配置发起请求，返回 { status, headers, buffer, text, json() }
 */
async function netRequest(url, { method = 'GET', headers = {}, body, timeout = 30000, forceDirect = false } = {}) {
  const proxy = current.proxy;

  // 无代理：直连
  if (!proxy || forceDirect) {
    const res = await fetch(url, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(timeout),
    });
    const buf = Buffer.from(await res.arrayBuffer());
    return makeResult(res.status, res.headers, buf);
  }

  // 有代理：走隧道
  const r = await proxyRequest({
    proxyUrl: proxy,
    targetUrl: url,
    method,
    headers,
    body,
    timeout,
  });
  if (r.status === 407) {
    throw new Error(`代理需要认证（HTTP 407），请检查代理设置`);
  }
  return makeResult(r.status, r.headers, r.body);
}

function makeResult(status, headers, buf) {
  const hdrs = new Map();
  if (headers && typeof headers.forEach === 'function') {
    headers.forEach((v, k) => hdrs.set(String(k).toLowerCase(), v));
  } else if (headers) {
    for (const [k, v] of Object.entries(headers)) hdrs.set(String(k).toLowerCase(), v);
  }
  return {
    status,
    headers: hdrs,
    buffer: buf,
    get text() {
      return buf.toString('utf8');
    },
    json() {
      try {
        return JSON.parse(buf.toString('utf8'));
      } catch {
        return {};
      }
    },
  };
}

module.exports = { applyProxy, getProxyState, readSystemProxy, netRequest, proxyRequest };
