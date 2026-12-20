// 預寫台詞的品質檢查。每句台詞都要通過：結構正確、不洩漏、只說出此階段允許說的事實，
// 而且「只靠預寫台詞」就能從頭玩到破案。
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { initState, resolveStage, getSuspect, factView, evidenceById } from '../src/engine.js';
import { INTENTS } from '../src/intents.js';
import { buildSuspectPrompt } from '../src/prompt_builder.js';
import { checkLeak } from '../src/leak_check.js';
import { pickOfflineReply } from '../src/offline_lines.js';
import { startGame, act } from '../src/game.js';

const read = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url), 'utf8'));
const C = { ...read('../../case/case.json'), offline_lines: read('../../case/offline_lines.json') };
const LINES = C.offline_lines;
const deadLlm = { llm: async () => { throw new Error('offline'); } };

// ---------- 把「某個 when 條件剛好成立」的最小狀態做出來 ----------
function ladderNeeds(sus, n) {
  const shown = [];
  for (const st of sus.break_ladder) {
    if (st.stage === 0 || st.stage > n) continue;
    const r = st.requires || {};
    shown.push(...(r.all || []));
    if (r.any?.length && !r.any.some((i) => shown.includes(i))) shown.push(r.any[0]);
  }
  return shown;
}
function witness(sus, when = {}, extra = []) {
  const shown = [...(when.all || [])];
  if (when.any?.length) shown.push(when.any[0]);
  if (when.min_stage) shown.push(...ladderNeeds(sus, when.min_stage));
  shown.push(...extra);
  return [...new Set(shown)];
}
function stateFor(sid, shown) {
  const s = initState(C);
  const sus = getSuspect(C, sid);
  const st = s.suspects[sid];
  st.shown = shown;
  st.stage = resolveStage(sus, shown);
  for (const id of shown) if (!s.evidence_owned.includes(id)) s.evidence_owned.push(id);
  return s;
}

// 走遍所有 group：回傳 { sid, kind, key, group, evidenceId }
function* allGroups() {
  for (const [sid, pack] of Object.entries(LINES.suspects)) {
    for (const [key, groups] of Object.entries(pack.intents || {})) for (const group of groups) yield { sid, kind: 'intent', key, group };
    for (const [key, groups] of Object.entries(pack.evidence || {})) for (const group of groups) yield { sid, kind: 'evidence', key, group };
    for (const group of pack.evidence_default || []) yield { sid, kind: 'evidence', key: null, group };
    for (const group of pack.generic || []) yield { sid, kind: 'generic', key: 'generic', group };
  }
}

// =============== 結構 ===============
test('台詞包結構：id、意圖、別名、says 都對得上案件檔', () => {
  const ids = new Set(C.facts.map((f) => f.id));
  const evIds = new Set(C.evidence.map((e) => e.id));
  for (const [a, target] of Object.entries(LINES.intent_aliases)) {
    assert.ok(INTENTS[a], `alias source unknown: ${a}`);
    assert.ok(INTENTS[target], `alias target unknown: ${target}`);
  }
  for (const [sid, pack] of Object.entries(LINES.suspects)) {
    const sus = getSuspect(C, sid);
    for (const key of Object.keys(pack.intents || {})) assert.ok(INTENTS[key], `${sid}: unknown intent ${key}`);
    for (const key of Object.keys(pack.evidence || {})) assert.ok(evIds.has(key), `${sid}: unknown evidence ${key}`);
    assert.ok(pack.generic?.length && pack.evidence_default?.length && pack.confessed?.length, `${sid}: missing pools`);
    for (const { kind, key, group } of allGroups()) void kind, void key, void group;
  }
  for (const { sid, kind, key, group } of allGroups()) {
    const sus = getSuspect(C, sid);
    assert.ok(group.lines?.length, `${sid}/${key}: empty group`);
    for (const line of group.lines) {
      assert.ok(line.text?.trim(), `${sid}/${key}: empty text`);
      assert.ok(!line.text.includes('我知道的是'), 'third-person placeholder text');
      if (kind !== 'evidence') assert.ok(!line.text.includes('{evidence}'), `${sid}/${key}: placeholder in non-evidence line`);
      for (const f of line.says || []) {
        assert.ok(ids.has(f), `${sid}/${key}: unknown fact ${f}`);
        assert.ok(f in sus.fact_rules, `${sid}/${key}: says ${f} but no fact_rule`);
      }
    }
  }
});

test('每位嫌疑人對每個快速提問按鈕、每項證物都有回應', () => {
  const buttons = Object.entries(INTENTS).filter(([, v]) => v.button).map(([id]) => id);
  for (const s of C.suspects) {
    const state = stateFor(s.id, []);
    for (const b of buttons) {
      const r = pickOfflineReply({ C, state, sid: s.id, action: { type: 'ask' }, intents: [b] });
      assert.ok(r?.reply, `${s.id} has no reply for button ${b}`);
    }
    for (const e of C.evidence) {
      const r = pickOfflineReply({ C, state, sid: s.id, action: { type: 'show_evidence' }, intents: [], evidence: e });
      assert.ok(r?.reply, `${s.id} has no reaction to ${e.id}`);
    }
  }
});

// =============== 每句台詞：不洩漏、只說允許的事實 ===============
test('每一句預寫台詞在它能被採用的最嚴格狀態下都不洩漏任何未解鎖內容', () => {
  let checked = 0;
  const leaks = [];
  for (const { sid, kind, key, group } of allGroups()) {
    const sus = getSuspect(C, sid);
    const evidence = kind === 'evidence' && key ? evidenceById(C, key) : kind === 'evidence' ? evidenceById(C, 'E01') : null;
    const shown = witness(sus, group.when, evidence ? [evidence.id] : []);
    const state = stateFor(sid, shown);
    assert.ok(state.suspects[sid].stage >= (group.when?.min_stage || 0), `${sid}/${key}: witness stage too low`);
    const action = { type: evidence ? 'show_evidence' : 'ask' };
    const { leakCtx } = buildSuspectPrompt({ C, state, sid, action, text: '', intents: [], evidence });
    for (const line of group.lines) {
      const text = line.text.replace(/\{evidence\}/g, evidence?.name || '');
      const r = checkLeak(text, leakCtx);
      if (r.leaked) leaks.push(`${sid}/${key} ${JSON.stringify(group.when || {})} "${line.text}" -> ${r.reasons.join(',')}`);
      checked++;
    }
  }
  assert.deepEqual(leaks, [], '\nLEAKS:\n' + leaks.join('\n'));
  assert.ok(checked > 80, `only checked ${checked} lines`);
});

test('says 只包含「該階段允許說出」的事實', () => {
  for (const { sid, kind, key, group } of allGroups()) {
    const sus = getSuspect(C, sid);
    const evidence = kind === 'evidence' && key ? evidenceById(C, key) : null;
    const state = stateFor(sid, witness(sus, group.when, evidence ? [evidence.id] : []));
    const allowed = new Set(factView(C, state, sid).allowedIds);
    for (const line of group.lines)
      for (const f of line.says || []) assert.ok(allowed.has(f), `${sid}/${key} [${JSON.stringify(group.when || {})}] says ${f} but it is not allowed yet`);
  }
});

test('認罪後的台詞池與認罪台詞不含出戲用語', () => {
  for (const s of C.suspects) {
    const state = stateFor(s.id, []);
    state.suspects[s.id].confessed = true;
    const { leakCtx } = buildSuspectPrompt({ C, state, sid: s.id, action: { type: 'ask' }, text: '', intents: [], evidence: null });
    for (const l of LINES.suspects[s.id].confessed) assert.equal(checkLeak(l.text, leakCtx).leaked, false, l.text);
  }
});

// =============== 只靠預寫台詞玩完一整局 ===============
test('離線完整破案：只用預寫台詞，解鎖鏈、認罪、S 級都成立', async () => {
  let { state } = startGame(C);
  const step = async (action) => {
    const r = await act(C, state, action, deadLlm);
    state = r.state;
    assert.equal(r.result.source ?? 'fallback', 'fallback');
    return r.result;
  };

  let r = await step({ type: 'ask', suspect_id: 'lin', intent: 'residence' });
  assert.match(r.reply, /宿舍/);
  assert.deepEqual(r.new_evidence.map((e) => e.id).sort(), ['E05', 'E10']);

  r = await step({ type: 'ask', suspect_id: 'lin', intent: 'relationship' });
  assert.deepEqual(r.new_evidence.map((e) => e.id), ['E08']);

  r = await step({ type: 'ask', suspect_id: 'tsai', intent: 'alibi' });
  assert.deepEqual(r.new_evidence.map((e) => e.id), ['E09']);

  r = await step({ type: 'ask', suspect_id: 'zhang', text: '你當晚有值班嗎？' });
  assert.deepEqual(r.new_evidence.map((e) => e.id).sort(), ['E06', 'E07']);

  r = await step({ type: 'show_evidence', suspect_id: 'lin', evidence_id: 'E05' });
  assert.equal(r.confessed, false);
  await step({ type: 'show_evidence', suspect_id: 'lin', evidence_id: 'E02' });
  r = await step({ type: 'show_evidence', suspect_id: 'lin', evidence_id: 'E08' });
  assert.equal(r.confessed, true);
  assert.equal(r.reply, C.suspects.find((s) => s.id === 'lin').confession.text);

  r = await step({ type: 'accuse', suspect_id: 'lin', evidence_ids: ['E02', 'E05', 'E08', 'E09'] });
  assert.equal(r.grade, 'S');
});

// =============== 內容會隨狀態改變 ===============
test('林芷涵的說法隨階段改變：先說去總圖，被門禁戳破後改口', async () => {
  let { state } = startGame(C);
  const ask = async () => {
    const r = await act(C, state, { type: 'ask', suspect_id: 'lin', intent: 'alibi' }, deadLlm);
    state = r.state;
    return r.result.reply;
  };
  assert.match(await ask(), /總圖/);
  ({ state } = await act(C, state, { type: 'ask', suspect_id: 'lin', intent: 'residence' }, deadLlm));
  ({ state } = await act(C, state, { type: 'show_evidence', suspect_id: 'lin', evidence_id: 'E05' }, deadLlm));
  assert.match(await ask(), /沒有去總圖|說謊|騙/);
});

test('自由輸入的中文問句會被導到正確的台詞；聽不懂時用通用台詞', async () => {
  const { state } = startGame(C);
  let r = await act(C, state, { type: 'ask', suspect_id: 'lin', text: '你有沒有傳檔案給誰？' }, deadLlm);
  assert.match(r.result.reply, /沒有任何檔案往來|外流/);
  r = await act(C, state, { type: 'ask', suspect_id: 'lin', text: '今天天氣如何' }, deadLlm);
  assert.ok(r.result.reply.length > 5);
});

test('張宇軒：監視器的說法隨 E06、E07 逐步鬆動，最後才承認', async () => {
  let { state } = startGame(C);
  const step = async (a) => { const r = await act(C, state, a, deadLlm); state = r.state; return r.result; };
  await step({ type: 'ask', suspect_id: 'zhang', intent: 'alibi' }); // 取得 E06/E07
  assert.match((await step({ type: 'ask', suspect_id: 'zhang', text: '監視器為什麼會空白' })).reply, /全程|一直都有在錄/);
  await step({ type: 'show_evidence', suspect_id: 'zhang', evidence_id: 'E06' });
  assert.match((await step({ type: 'ask', suspect_id: 'zhang', text: '監視器為什麼會空白' })).reply, /當一下|不確定/);
  await step({ type: 'show_evidence', suspect_id: 'zhang', evidence_id: 'E07' });
  const r = await step({ type: 'ask', suspect_id: 'zhang', text: '監視器為什麼會空白' });
  assert.match(r.reply, /我暫停的/);
  assert.ok(state.revealed_facts.includes('F11'));
});
