// 生成 OpenAI 兼容接口的候选基础地址：末段非版本号时补 /v1，首位 404 时回退原始地址
function buildBaseCandidates(raw) {
  const trimmed = String(raw || 'https://api.deepseek.com').trim().replace(/\/+$/, '');
  const last = (trimmed.match(/\/([^/]+)$/) || [])[1] || '';
  const isVersionSegment = /^v\d+/i.test(last);
  const normalized = isVersionSegment ? trimmed : `${trimmed}/v1`;
  return [...new Set([normalized, trimmed])];
}

// DeepSeek 兼容接口：批量生成口播文案
async function generateScripts({ baseUrl, apiKey, model, systemPrompt, topic, count }) {
  if (!apiKey) throw new Error('缺少 DeepSeek API Key');
  const n = Math.max(1, Math.min(100, count | 0));
  const bases = buildBaseCandidates(baseUrl);
  const sys = systemPrompt || '你是一名资深自媒体口播文案专家，输出节奏紧凑、开头吸睛的口播文稿。';
  const scripts = [];
  let workingBase = bases[0];
  let lastErr = null;

  for (let i = 0; i < n; i++) {
    const user = `${topic || '商业认知'}。请输出一篇完整口播文案，序号 ${i + 1}。要求：${sys}。直接输出文案正文，不要标题、前缀或解释。`;
    const order = [workingBase, ...bases.filter((b) => b !== workingBase)];
    let ok = false;
    for (const b of order) {
      const url = `${b}/chat/completions`;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: model || 'deepseek-chat',
          messages: [
            { role: 'system', content: sys },
            { role: 'user', content: user },
          ],
          temperature: 0.9,
        }),
      });
      if (res.ok) {
        workingBase = b; // 缓存可用地址，后续直接命中
        const data = await res.json();
        const content = data?.choices?.[0]?.message?.content || '';
        scripts.push(content.trim());
        ok = true;
        break;
      }
      const txt = await res.text().catch(() => '');
      lastErr = `DeepSeek 请求失败 HTTP ${res.status}：${txt.slice(0, 200)}`;
      if (res.status !== 404) break; // 仅 404 触发回退到原始地址
    }
    if (!ok) throw new Error(lastErr || 'DeepSeek 请求失败');
  }
  return scripts;
}

module.exports = { generateScripts };
