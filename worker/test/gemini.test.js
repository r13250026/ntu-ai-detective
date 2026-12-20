// callGemini 的行為：思考設定、400 退回、503 重試、時間預算。使用假的 fetch，不會呼叫真的 API。
import test from 'node:test';
import assert from 'node:assert/strict';
import { callGemini } from '../src/gemini.js';

const realFetch = globalThis.fetch;
test.afterEach(() => { globalThis.fetch = realFetch; });

const ok = (text) => new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }] }), { status: 200 });
const status = (s, msg = 'x') => new Response(JSON.stringify({ error: { message: msg } }), { status: s });
const ENV = { GEMINI_API_KEY: 'k', GEMINI_MODEL: 'm' };
const ARGS = { system: 's', user: 'u', schema: { type: 'object' } };

function fakeFetch(responses) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body), headers: init.headers });
    const r = responses[Math.min(calls.length - 1, responses.length - 1)];
    return typeof r === 'function' ? r(init) : r.clone();
  };
  return calls;
}

test('預設請求：JSON 輸出、2048 token、帶 schema、不帶思考設定', async () => {
  const calls = fakeFetch([ok('{"a":1}')]);
  assert.equal(await callGemini(ENV, ARGS), '{"a":1}');
  const g = calls[0].body.generationConfig;
  assert.equal(g.responseMimeType, 'application/json');
  assert.equal(g.maxOutputTokens, 2048);
  assert.ok(g.responseJsonSchema);
  assert.equal(g.thinkingConfig, undefined);
  assert.equal(calls[0].headers['x-goog-api-key'], 'k');
});

test('思考設定：level 與 budget 都會帶進請求（budget 0 也要帶）', async () => {
  let calls = fakeFetch([ok('{}')]);
  await callGemini({ ...ENV, GEMINI_THINKING_LEVEL: 'low' }, ARGS);
  assert.deepEqual(calls[0].body.generationConfig.thinkingConfig, { thinkingLevel: 'low' });
  calls = fakeFetch([ok('{}')]);
  await callGemini({ ...ENV, GEMINI_THINKING_BUDGET: '0' }, ARGS);
  assert.deepEqual(calls[0].body.generationConfig.thinkingConfig, { thinkingBudget: 0 });
});

test('思考參數被拒絕（400）：自動退回不帶思考設定的請求，並成功', async () => {
  const logs = [];
  const calls = fakeFetch([status(400, 'bad thinking level'), ok('{"ok":true}')]);
  const out = await callGemini({ ...ENV, GEMINI_THINKING_LEVEL: 'bogus' }, ARGS, (e, d) => logs.push([e, d]));
  assert.equal(out, '{"ok":true}');
  assert.equal(calls.length, 2);
  assert.ok(calls[0].body.generationConfig.thinkingConfig);
  assert.equal(calls[1].body.generationConfig.thinkingConfig, undefined);
  assert.ok(calls[1].body.generationConfig.responseJsonSchema);
  assert.equal(logs[0][0], 'gemini_400');
  assert.match(logs[0][1].detail, /bad thinking level/);
});

test('schema 被拒絕（400）：退回純 JSON 模式', async () => {
  const calls = fakeFetch([status(400), ok('{}')]);
  await callGemini(ENV, ARGS);
  assert.equal(calls.length, 2);
  assert.ok(calls[0].body.generationConfig.responseJsonSchema);
  assert.equal(calls[1].body.generationConfig.responseJsonSchema, undefined);
});

test('設定了思考時的三階段退回：schema+思考 → schema → 純 JSON', async () => {
  const calls = fakeFetch([status(400), status(400), ok('{}')]);
  await callGemini({ ...ENV, GEMINI_THINKING_LEVEL: 'low' }, ARGS);
  assert.equal(calls.length, 3);
  assert.ok(calls[0].body.generationConfig.thinkingConfig && calls[0].body.generationConfig.responseJsonSchema);
  assert.ok(!calls[1].body.generationConfig.thinkingConfig && calls[1].body.generationConfig.responseJsonSchema);
  assert.ok(!calls[2].body.generationConfig.thinkingConfig && !calls[2].body.generationConfig.responseJsonSchema);
});

test('所有形式都被拒絕：丟出 gemini_http_400', async () => {
  fakeFetch([status(400)]);
  await assert.rejects(() => callGemini(ENV, ARGS), { message: 'gemini_http_400' });
});

test('503（暫時過載）：重試一次後成功', async () => {
  const calls = fakeFetch([status(503), ok('{"ok":1}')]);
  assert.equal(await callGemini(ENV, ARGS), '{"ok":1}');
  assert.equal(calls.length, 2);
});

test('503 連續兩次：丟出 gemini_http_503', async () => {
  fakeFetch([status(503)]);
  await assert.rejects(() => callGemini(ENV, ARGS), { message: 'gemini_http_503' });
});

test('401/403/404/429：不重試，直接丟出對應錯誤', async () => {
  for (const s of [401, 403, 404, 429]) {
    const calls = fakeFetch([status(s)]);
    await assert.rejects(() => callGemini(ENV, ARGS), { message: `gemini_http_${s}` });
    assert.equal(calls.length, 1, `status ${s} should not retry`);
  }
});

test('時間預算：Gemini 一直不回應時，在預算內中止並丟出 gemini_timeout', async () => {
  globalThis.fetch = (url, init) => new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }))));
  const t0 = Date.now();
  await assert.rejects(() => callGemini({ ...ENV, GEMINI_BUDGET_MS: '400' }, ARGS), { message: 'gemini_timeout' });
  assert.ok(Date.now() - t0 < 1500);
});

test('回覆是空的（例如被截斷）：丟出 gemini_empty 並附上原因', async () => {
  fakeFetch([new Response(JSON.stringify({ candidates: [{ content: { parts: [] }, finishReason: 'MAX_TOKENS' }] }), { status: 200 })]);
  await assert.rejects(() => callGemini(ENV, ARGS), { message: 'gemini_empty:MAX_TOKENS' });
});

test('思考片段（thought）不會被當成回答', async () => {
  fakeFetch([new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: '我在想…', thought: true }, { text: '{"r":1}' }] } }] }), { status: 200 })]);
  assert.equal(await callGemini(ENV, ARGS), '{"r":1}');
});

test('缺少設定：明確的錯誤訊息', async () => {
  await assert.rejects(() => callGemini({ GEMINI_API_KEY: 'k' }, ARGS), /GEMINI_MODEL/);
  await assert.rejects(() => callGemini({ GEMINI_MODEL: 'm' }, ARGS), /GEMINI_API_KEY/);
});
