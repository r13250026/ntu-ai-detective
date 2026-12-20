// gemini.js：呼叫 Google AI Studio（Gemini API）。只做文字，要求 JSON 輸出。
//
// 環境變數（都放在 wrangler.toml 的 [vars]，只有 GEMINI_API_KEY 要用 secret）：
//   GEMINI_MODEL           模型名稱（必填；請以官方文件為準）
//   GEMINI_THINKING_LEVEL  選填。Gemini 3 之後的模型用，例如 "low" 或 "minimal"（依模型支援的值）
//   GEMINI_THINKING_BUDGET 選填。Gemini 2.5 系列用，數字；0 代表關閉（Flash 與 Flash-Lite 支援）
//   GEMINI_BUDGET_MS       選填。單次呼叫的總時間上限，預設 15000
//   GEMINI_MAX_TOKENS      選填。預設 2048（思考型模型的思考 token 也算在內，太小會讓回覆被截斷）
//
// 為什麼要設定思考程度：思考型模型預設會先「想」一段時間，對這個遊戲（短短幾句角色台詞）是浪費，
// 也容易逾時。選 Flash-Lite 系列，或把思考調到最低，通常能把回應時間降到幾秒內。

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function thinkingConfig(env) {
  const level = String(env.GEMINI_THINKING_LEVEL ?? '').trim();
  if (level) return { thinkingLevel: level };
  const budget = String(env.GEMINI_THINKING_BUDGET ?? '').trim();
  if (budget !== '' && !Number.isNaN(Number(budget))) return { thinkingBudget: Number(budget) };
  return null;
}

export async function callGemini(env, { system, user, schema }, log = () => {}) {
  const model = env.GEMINI_MODEL;
  if (!model) throw new Error('GEMINI_MODEL is not set');
  if (!env.GEMINI_API_KEY) throw new Error('GEMINI_API_KEY is not set');
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

  const budget = Number(env.GEMINI_BUDGET_MS) || 15000;
  const started = Date.now();
  const left = () => budget - (Date.now() - started);
  const thinking = thinkingConfig(env);

  // 遇到 400（參數不被這個模型接受）時，依序退回更保守的請求，直到成功
  const variants = [
    ...(thinking ? [{ name: 'schema+thinking', schema: true, thinking }] : []),
    { name: 'schema', schema: true },
    { name: 'plain', schema: false },
  ];

  const body = (v) => ({
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: 'user', parts: [{ text: user }] }],
    generationConfig: {
      temperature: 0.7,
      maxOutputTokens: Number(env.GEMINI_MAX_TOKENS) || 2048,
      responseMimeType: 'application/json',
      ...(v.schema && schema ? { responseJsonSchema: schema } : {}),
      ...(v.thinking ? { thinkingConfig: v.thinking } : {}),
    },
  });

  async function once(v, timeoutMs) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), timeoutMs);
    try {
      return await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-goog-api-key': env.GEMINI_API_KEY },
        body: JSON.stringify(body(v)),
        signal: ctl.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  }

  for (const v of variants) {
    for (let retry = 0; retry < 2; retry++) {
      if (left() < 500) throw new Error('gemini_timeout');
      let res;
      try {
        res = await once(v, left());
      } catch (e) {
        throw new Error(e?.name === 'AbortError' || /abort/i.test(String(e?.message)) ? 'gemini_timeout' : 'gemini_network');
      }

      if (res.ok) {
        const data = await res.json();
        const cand = data.candidates?.[0];
        const text = (cand?.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || '').join('');
        log('gemini', { variant: v.name, status: 200, ms: Date.now() - started, finish: cand?.finishReason || null });
        if (!text) throw new Error(`gemini_empty${cand?.finishReason ? ':' + cand.finishReason : ''}`);
        return text;
      }

      const detail = (await res.text().catch(() => '')).slice(0, 300);
      if (res.status === 400) {
        log('gemini_400', { variant: v.name, detail });
        break; // 換下一種請求形式
      }
      // 503 / 500 多半是暫時過載：在時間預算內重試一次
      if ((res.status === 503 || res.status === 500) && retry === 0 && left() > 3000) {
        log('gemini_retry', { variant: v.name, status: res.status });
        await sleep(400);
        continue;
      }
      log('gemini_error', { variant: v.name, status: res.status, detail });
      const err = new Error(`gemini_http_${res.status}`);
      err.status = res.status;
      throw err;
    }
  }
  const err = new Error('gemini_http_400');
  err.status = 400;
  throw err;
}
