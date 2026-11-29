const { netRequest } = require('./proxySetup');

// 生成 OpenAI 兼容接口的候选基础地址：末段非版本号时补 /v1，首位 404 时回退原始地址
function buildBaseCandidates(raw) {
  const trimmed = String(raw || 'https://api.deepseek.com').trim().replace(/\/+$/, '');
  const last = (trimmed.match(/\/([^/]+)$/) || [])[1] || '';
  const isVersionSegment = /^v\d+/i.test(last);
  const normalized = isVersionSegment ? trimmed : `${trimmed}/v1`;
  return [...new Set([normalized, trimmed])];
}

// ============================================================
// 把服务端返回的错误翻译成「用户看得懂、知道该改哪里」的提示
// 这个软件要给别人用，报错必须给出可操作的建议，不能只甩一个 HTTP 码
// ============================================================
function describeApiError(status, bodyText, baseUrl) {
  const t = String(bodyText || '');
  let parsed = {};
  try { parsed = JSON.parse(t); } catch { /* ignore */ }
  const msg = parsed?.error?.message || parsed?.message || parsed?.msg || t.slice(0, 200);

  if (status === 401 || /invalid.*api.?key|authentication fail|unauthorized|invalid token/i.test(msg)) {
    return `API Key 无效或已过期（HTTP ${status}）。请到服务商后台重新创建 Key，并确认：\n  1) Key 没有多余空格\n  2) Key 属于当前接口地址对应的服务商\n  3) 该 Key 没有被吊销\n服务商原文：${msg}`;
  }
  if (status === 403 || /forbidden|permission|not authorized/i.test(msg)) {
    return `没有权限访问该模型（HTTP 403）。请确认账号已开通对应模型，或换一个模型。服务商原文：${msg}`;
  }
  if (status === 429 || /rate.?limit|too many requests|quota/i.test(msg)) {
    return `请求太频繁或额度用尽（HTTP 429）。请在设置里调低「并发数」，或检查账户余额。服务商原文：${msg}`;
  }
  if (status === 404 || /model.*not.*(exist|found)|no such model/i.test(msg)) {
    return `接口地址或模型名不存在（HTTP 404）。当前地址：${baseUrl}\n请检查：1) 地址是否应以 /v1 结尾 2) 模型名是否拼写正确。服务商原文：${msg}`;
  }
  if (status === 400 || /invalid.*parameter|bad request/i.test(msg)) {
    return `请求参数被拒绝（HTTP 400）。可能是模型名不支持或参数格式问题。服务商原文：${msg}`;
  }
  if (status >= 500) {
    return `服务商服务器故障（HTTP ${status}），不是你的配置问题，稍后重试。服务商原文：${msg}`;
  }
  return `请求失败 HTTP ${status}：${msg}`;
}
// 从兼容接口响应中稳健提取文本内容：兼容 string、content 数组、多模态结构
function extractMessageContent(data) {
  const msg = data?.choices?.[0]?.message;
  if (!msg) return '';
  let content = msg.content;
  if (content == null) content = msg.text || data?.choices?.[0]?.text || '';
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part === 'object') return part.text || part.content || '';
        return '';
      })
      .join('');
  }
  return String(content || '');
}

// 将 fetch 网络层错误翻译为可读提示（区分 DNS 污染 / 超时 / 拒绝连接）
// 【修复 P1-3】原来超时会被归因成「DNS 污染，请更换 DNS」——这是把用户带去查错方向。
// 现在先把「超时」单独判定出来（含 AbortSignal.timeout 抛的 DOMException），再谈 DNS。
function describeFetchError(err, url) {
  const cause = err?.cause;
  const code = cause?.code || err?.code || '';
  const name = String(err?.name || cause?.name || '');
  let host = '';
  try { host = new URL(url).hostname; } catch { host = ''; }
  const msg = String(cause?.message || err?.message || err);

  // 超时优先判定：AbortSignal.timeout → DOMException name=TimeoutError
  // 或 message 含 timeout / aborted / timed out
  const isTimeout =
    /TimeoutError|AbortError/i.test(name) ||
    /aborted|timed out|timeout/i.test(msg) ||
    /ETIMEDOUT|TIMEOUT/i.test(code);
  if (isTimeout) {
    return `连接 ${host} 超时（90 秒内没有响应）。不是接口地址写错，通常是网络慢或代理不稳定：\n  1) 检查「设置 → 网络代理」是否可用\n  2) 或把接口地址换成能直连的服务商\n原始信息：${msg}`;
  }
  if (/ENOTFOUND|EAI_AGAIN|getaddrinfo/i.test(code) || /dns|getaddrinfo/i.test(msg)) {
    return `无法解析域名 ${host}（DNS 解析失败），请检查网络/DNS 或更换接口地址`;
  }
  if (/ECONNREFUSED|ECONNRESET|EPROTO|certificate|self-signed/i.test(msg)) {
    return `连接 ${host} 被拒绝/握手失败：${msg}`;
  }
  return `请求 ${host} 失败（${msg}）`;
}

// DeepSeek 兼容接口：批量生成口播文案
// IPC 通道 deepseek:generate-scripts（main.js 注册 / preload 暴露 / 前端调用，三者一致）
//
// 【修复 P1-4】原来第 i 条失败就直接 throw，前面已生成的 1..i-1 条全部丢失，
// 用户生成 10 条、第 7 条网络抖动，前 6 条白等。现在改成"先跑满、失败记下来、最后统一返回"：
//   返回 { scripts: string[], errors: [{ index, message }] }
// 调用方按 scripts 逐条建任务，按 errors 逐条标 error。
async function generateScripts({ baseUrl, apiKey, model, systemPrompt, topic, count }) {
  if (!apiKey) {
    throw new Error(
      '文案接口未配置：请在「设置 → AI 文案接口 → API Key」填入 Key。\n' +
      '支持任意 OpenAI 兼容接口（DeepSeek / 通义 / Kimi / 智谱 / 中转站等）'
    );
  }
  if (!model || !String(model).trim()) {
    throw new Error(
      '文案模型未填写：请在「设置 → AI 文案接口 → 模型名称」填写。\n' +
      '建议先点「获取模型」，从接口实际返回的列表里选一个（例如 deepseek-flash）。'
    );
  }
  // 【修复】模型名写错时，服务端只回一句 HTTP 400/404，用户不知道该填什么。
  // 这里先用 GET /models 探测一次真实可用列表，把可用模型名直接摆给用户。
  // 注意：不复用 apiService.fetchLlmModels —— apiService 已经 require('./deepseek')，
  // 反向 require 会形成循环依赖。这里就地探测，逻辑很短。
  // 【严重修复】bases 必须在这里先声明：probeAvailableModels 里要用它，
  // 原来把它写在后面，导致 "Cannot access 'bases' before initialization"，
  // 所有文案生成会 100% 失败。这是实测发现的，不是推测。
  const bases = buildBaseCandidates(baseUrl);
  const probeAvailableModels = async () => {
    for (const b of bases) {
      try {
        const r = await netRequest(`${b}/models`, {
          headers: { Authorization: `Bearer ${apiKey}` },
          timeout: 20000,
        });
        if (r.status >= 200 && r.status < 300) {
          const d = r.json();
          const ids = ((d && d.data) || []).map((m) => m && m.id).filter(Boolean);
          if (ids.length > 0) return ids.sort();
        }
      } catch {
        // 这个候选地址连不上，试下一个；全失败就返回 null
      }
    }
    return null;
  };
  const availableModels = await probeAvailableModels();
  if (availableModels && !availableModels.includes(String(model).trim())) {
    throw new Error(
      `模型名「${model}」不在这个接口的可用列表里，所以请求一定失败。\n` +
      `当前接口可用的模型：${availableModels.join('、')}\n` +
      `请到「设置 → AI 文案接口 → 模型名称」改成上面其中一个。`
    );
  }
  const n = Math.max(1, Math.min(100, count | 0));
  const sys = systemPrompt || '你是一名资深自媒体口播文案专家，输出节奏紧凑、开头吸睛的口播文稿。';
  const scripts = [];
  const errors = [];
  let workingBase = bases[0];

  for (let i = 0; i < n; i++) {
    const user = `${topic || '商业认知'}。请输出一篇完整口播文案，序号 ${i + 1}。要求：${sys}。直接输出文案正文，不要标题、前缀或解释。`;
    const order = [workingBase, ...bases.filter((b) => b !== workingBase)];
    let ok = false;
    let lastErr = null;
    for (const b of order) {
      const url = `${b}/chat/completions`;
      let res;
      try {
        // 走统一代理出口，避免 laozhang 这类需要代理的域名直连超时
        res = await netRequest(url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${apiKey}`,
          },
          body: JSON.stringify({
            // 【P2-1】不再写 `model || 'deepseek-chat'`：上面已经拦过空模型，
            // 这里的兜底是死代码，留着会出现"两套规则"的误解。
            model,
            messages: [
              { role: 'system', content: sys },
              { role: 'user', content: user },
            ],
            temperature: 0.9,
          }),
          timeout: 90000,
        });
      } catch (err) {
        // 网络层错误（fetch 直接抛异常）：记录可读原因并尝试下一个候选地址
        lastErr = describeFetchError(err, url);
        continue;
      }
      if (res.status >= 200 && res.status < 300) {
        workingBase = b; // 缓存可用地址，后续直接命中
        const data = res.json();
        const content = extractMessageContent(data);
        if (!content.trim()) {
          lastErr = `接口返回成功但未解析到文案内容（choices[0].message.content 为空），请确认模型与中转地址是否正确。原始响应：${JSON.stringify(data).slice(0, 200)}`;
          break;
        }
        scripts.push(content.trim());
        ok = true;
        break;
      }
      lastErr = describeApiError(res.status, res.text, b);
      if (res.status !== 404) break; // 仅 404 触发回退到原始地址
    }
    if (!ok) {
      // 单条失败不再中断整批：记下第几条、什么原因，继续跑下一条
      errors.push({ index: i + 1, message: lastErr || '请求失败' });
      console.warn(`[deepseek] 第 ${i + 1} 条文案生成失败：${lastErr || '请求失败'}`);
    }
  }
  // 全失败时仍然抛错（调用方不需要区分"全失败"和"部分失败"之外的情况）
  if (scripts.length === 0 && errors.length > 0) {
    throw new Error(errors[0].message);
  }
  return { scripts, errors };
}

module.exports = { generateScripts, describeApiError, buildBaseCandidates, extractMessageContent };
