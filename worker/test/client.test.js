// 前端 client.js 的測試：離線載入、連線失敗自動降級、進度還原、vendor 複本是否與 worker/src 同步
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { AutoClient, ApiError, decodeToken } from '../../docs/client.js';
import { initState } from '../src/engine.js';

const C = JSON.parse(readFileSync(new URL('../../case/case.json', import.meta.url), 'utf8'));
const LINES = JSON.parse(readFileSync(new URL('../../case/offline_lines.json', import.meta.url), 'utf8'));
const offlineLoader = async () => ({ game: await import('../src/game.js'), C: { ...C, offline_lines: LINES } });
const tokenOf = (state) => Buffer.from(JSON.stringify(state)).toString('base64url') + '.sig';

const realFetch = globalThis.fetch;
const withFetch = (impl) => () => { globalThis.fetch = impl; };
test.afterEach(() => { globalThis.fetch = realFetch; });

const json = (status, data) => new Response(JSON.stringify(data), { status });

test('沒有 API 網址：直接離線，能開局並提問', async () => {
  const c = new AutoClient({ apiBase: '', offlineLoader });
  const start = await c.start();
  assert.equal(c.mode, 'offline');
  assert.equal(start.view.actions_left, 18);
  const r = await c.act({ type: 'ask', suspect_id: 'lin', intent: 'residence' });
  assert.equal(r.kind, 'dialogue');
  assert.ok(r.new_evidence.some((e) => e.id === 'E05'));
});

test('線上途中伺服器 500：自動切到離線，進度（含中文對話摘要）完整還原並重做該動作', async () => {
  const state = initState(C);
  state.actions_used = 3;
  state.revealed_facts = ['F05'];
  state.evidence_owned.push('E05', 'E10');
  state.suspects.lin.history.push({ q: '你住在哪裡？', a: '我住學生宿舍。' });
  assert.deepEqual(decodeToken(tokenOf(state)).suspects.lin.history[0].a, '我住學生宿舍。');

  let calls = 0;
  withFetch(async (url) => {
    calls++;
    if (url.endsWith('/api/start')) return json(200, { kind: 'start', case: {}, view: {}, state_token: tokenOf(state) });
    return json(503, { error: 'server_error' });
  })();
  const modes = [];
  const c = new AutoClient({ apiBase: 'https://w.example', onModeChange: (m) => modes.push(m), offlineLoader });
  await c.start();
  assert.equal(c.mode, 'online');
  const r = await c.act({ type: 'show_evidence', suspect_id: 'lin', evidence_id: 'E05' });
  assert.deepEqual(modes, ['offline']);
  assert.equal(c.mode, 'offline');
  assert.equal(r.kind, 'dialogue');
  assert.equal(r.view.actions_left, 18 - 4); // 已用 3 次 + 這次重做的 1 次
  assert.equal(c.off.state.suspects.lin.stage, 1);
  assert.ok(calls >= 2);
});

test('網路完全斷線（fetch 丟例外）：開局直接走離線', async () => {
  withFetch(async () => { throw new TypeError('Failed to fetch'); })();
  const c = new AutoClient({ apiBase: 'https://w.example', offlineLoader });
  const start = await c.start();
  assert.equal(c.mode, 'offline');
  assert.equal(start.kind, 'start');
});

test('遊戲規則錯誤（HTTP 400）不會觸發離線，直接回報給畫面', async () => {
  withFetch(async (url) =>
    url.endsWith('/api/start')
      ? json(200, { kind: 'start', case: {}, view: {}, state_token: tokenOf(initState(C)) })
      : json(400, { error: 'evidence_locked' }))();
  const c = new AutoClient({ apiBase: 'https://w.example', offlineLoader });
  await c.start();
  await assert.rejects(() => c.act({ type: 'show_evidence', suspect_id: 'lin', evidence_id: 'E08' }), (e) => e instanceof ApiError && e.code === 'evidence_locked');
  assert.equal(c.mode, 'online');
});

test('離線存檔與還原', async () => {
  const a = new AutoClient({ apiBase: '', offlineLoader });
  await a.start();
  await a.act({ type: 'ask', suspect_id: 'zhang', intent: 'team' });
  const snap = JSON.parse(JSON.stringify(a.snapshot()));
  const b = new AutoClient({ apiBase: '', offlineLoader });
  await b.restore(snap);
  const r = await b.act({ type: 'ask', suspect_id: 'zhang', intent: 'alibi' });
  assert.equal(r.view.actions_left, 16);
});

test('docs/vendor 的複本與 worker/src 完全一致（沒有忘記執行 sync:frontend）', () => {
  for (const m of ['engine', 'intents', 'prompt_builder', 'suspect_agent', 'judge_agent', 'leak_check', 'offline_lines', 'game'])
    assert.equal(
      readFileSync(new URL(`../../docs/vendor/${m}.js`, import.meta.url), 'utf8'),
      readFileSync(new URL(`../src/${m}.js`, import.meta.url), 'utf8'),
      `${m}.js 不同步`
    );
  for (const f of ['case.json', 'offline_lines.json'])
    assert.equal(
      readFileSync(new URL(`../../docs/vendor/${f}`, import.meta.url), 'utf8'),
      readFileSync(new URL(`../../case/${f}`, import.meta.url), 'utf8'),
      `${f} 不同步`
    );
});

test('遊戲中切換：線上→離線保留進度；離線→AI 由 Worker 驗證後重新簽章', async () => {
  const state = initState(C);
  state.actions_used = 4;
  const posted = [];
  withFetch(async (url, init) => {
    const body = JSON.parse(init.body);
    posted.push([url, body]);
    if (url.endsWith('/api/start')) return json(200, { kind: 'start', case: {}, view: {}, state_token: tokenOf(state) });
    if (url.endsWith('/api/resume')) return json(200, { kind: 'resume', view: { actions_left: 14 }, state_token: 'RESUMED.sig' });
    return json(500, {});
  })();
  const c = new AutoClient({ apiBase: 'https://w.example', offlineLoader });
  await c.start();
  assert.equal(c.mode, 'online');

  assert.equal(await c.switchTo('offline'), null);
  assert.equal(c.mode, 'offline');
  assert.equal(c.off.state.actions_used, 4);              // 進度由 token 還原

  const r = await c.switchTo('online');
  assert.equal(c.mode, 'online');
  assert.equal(c.token, 'RESUMED.sig');
  assert.equal(r.view.actions_left, 14);
  const resume = posted.find(([u]) => u.endsWith('/api/resume'));
  assert.equal(resume[1].state.actions_used, 4);          // 送去驗證的是離線的存檔內容
});

test('切回 AI 失敗：維持離線，並丟出可讀的錯誤', async () => {
  withFetch(async () => { throw new TypeError('Failed to fetch'); })();
  const c = new AutoClient({ apiBase: 'https://w.example', startOffline: true, offlineLoader });
  await c.start();
  assert.equal(c.mode, 'offline');
  await assert.rejects(() => c.switchTo('online'), (e) => e instanceof ApiError && e.status === 0);
  assert.equal(c.mode, 'offline');
});

test('沒有設定 AI 網址：不能切到 AI', async () => {
  const c = new AutoClient({ apiBase: '', offlineLoader });
  await c.start();
  await assert.rejects(() => c.switchTo('online'), { code: 'no_api' });
});

test('從離線開始但保留網址：之後可以切到 AI', async () => {
  const c = new AutoClient({ apiBase: 'https://w.example', startOffline: true, offlineLoader });
  await c.start();
  assert.equal(c.mode, 'offline');
  assert.equal(c.base, 'https://w.example');
});
