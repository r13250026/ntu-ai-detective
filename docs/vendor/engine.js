// engine.js：純函式的遊戲邏輯，不碰網路、不碰 LLM，方便單元測試。
// 核心原則：LLM 只負責「把已決定好的內容說得像角色」，能說什麼由這裡決定。

import { INTENTS } from './intents.js';

export class GameError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

const uniq = (a) => [...new Set(a)];
export const clone = (o) => JSON.parse(JSON.stringify(o));

export const getSuspect = (C, id) => {
  const s = C.suspects.find((x) => x.id === id);
  if (!s) throw new GameError('bad_suspect', `unknown suspect: ${id}`);
  return s;
};
export const factById = (C, id) => C.facts.find((f) => f.id === id);
export const evidenceById = (C, id) => C.evidence.find((e) => e.id === id);

// ---------- 條件：{ all, any, min_stage }，欄位 AND ----------
export function condMet(cond = {}, shown = [], stage = 0) {
  if (cond.all && !cond.all.every((i) => shown.includes(i))) return false;
  if (cond.any && cond.any.length && !cond.any.some((i) => shown.includes(i))) return false;
  if (cond.min_stage != null && stage < cond.min_stage) return false;
  return true;
}

// 階段 = 最大的 n，使得階段 1..n 的 requires 都已被「出示給該嫌疑人的證物」滿足。與出示順序無關。
export function resolveStage(sus, shown) {
  let n = 0;
  const ladder = [...sus.break_ladder].sort((a, b) => a.stage - b.stage);
  for (const st of ladder) {
    if (st.stage === 0) continue;
    if (condMet(st.requires, shown)) n = st.stage;
    else break;
  }
  return n;
}

export const stageEmotion = (sus, stage) =>
  (sus.break_ladder.find((s) => s.stage === stage) || sus.break_ladder[0]).emotion;

// ---------- 初始狀態 ----------
export function initState(C) {
  const suspects = {};
  for (const s of C.suspects) {
    suspects[s.id] = { stage: 0, emotion: s.baseline_emotion, confessed: false, shown: [], history: [] };
  }
  const state = {
    v: 1,
    actions_used: 0,
    accusations_used: 0,
    hints_used: 0,
    ended: false,
    revealed_facts: [],
    evidence_owned: [],
    suspects,
  };
  unlockEvidence(C, state);
  return state;
}

// 依 start / fact_revealed 解鎖證物，回傳新取得的證物
export function unlockEvidence(C, state) {
  const gained = [];
  for (const e of C.evidence) {
    if (state.evidence_owned.includes(e.id)) continue;
    const u = e.unlock;
    if (u.type === 'start' || (u.type === 'fact_revealed' && state.revealed_facts.includes(u.fact_id))) {
      state.evidence_owned.push(e.id);
      gained.push(e);
    }
  }
  return gained;
}

// ---------- 這位嫌疑人「此刻」能說什麼 ----------
export function factView(C, state, sid) {
  const sus = getSuspect(C, sid);
  const st = state.suspects[sid];
  const v = { free: [], asked: [], guardedOpen: [], guardedLocked: [], concealActive: [], broken: [] };
  for (const [fid, r] of Object.entries(sus.fact_rules)) {
    const fact = factById(C, fid);
    if (!fact) continue;
    switch (r.policy) {
      case 'free':
        v.free.push(fact);
        break;
      case 'asked':
        v.asked.push(fact);
        break;
      case 'guarded':
        (condMet(r.reveal_when || {}, st.shown, st.stage) ? v.guardedOpen : v.guardedLocked).push(fact);
        break;
      case 'conceal':
        if (st.confessed || condMet(r.break_with, st.shown, st.stage)) v.broken.push(fact);
        else v.concealActive.push({ fact, lie: r.lie });
        break;
    }
  }
  v.allowedIds = [...v.free, ...v.asked, ...v.guardedOpen, ...v.broken].map((f) => f.id);
  return v;
}

// 出示證物給某嫌疑人：更新該嫌疑人的階段、情緒、是否認罪，回傳「這次新被戳破」的事實 id
export function applyShowEvidence(C, state, sid, eid) {
  const sus = getSuspect(C, sid);
  const st = state.suspects[sid];
  const before = new Set(factView(C, state, sid).broken.map((f) => f.id));
  if (!st.shown.includes(eid)) st.shown.push(eid);
  st.stage = resolveStage(sus, st.shown);
  const conf = sus.confession;
  if (conf && !st.confessed && condMet(conf.condition, st.shown, st.stage)) st.confessed = true;
  st.emotion = st.confessed ? conf.emotion : stageEmotion(sus, st.stage);
  return factView(C, state, sid).broken.map((f) => f.id).filter((id) => !before.has(id));
}

// 玩家問到的意圖（按鈕 id 或關鍵字偵測）→ 此刻允許說出、且主題吻合的事實
export function factsMatchingIntents(view, intents) {
  if (!intents.length) return [];
  const allowed = [...view.free, ...view.asked, ...view.guardedOpen, ...view.broken];
  return allowed.filter((f) => (f.topics || []).some((t) => intents.includes(t)));
}

export function revealFacts(C, state, ids) {
  const fresh = ids.filter((id) => !state.revealed_facts.includes(id));
  state.revealed_facts.push(...fresh);
  return { fresh, gained: unlockEvidence(C, state) };
}

// ---------- 指控評分（完全由程式判定，不靠 LLM） ----------
export function gradeAccusation(C, sid, evidenceIds) {
  const A = C.accusation;
  const ids = uniq(evidenceIds);
  const covered = uniq(
    ids.map((id) => evidenceById(C, id)?.category).filter((c) => A.counted_categories.includes(c))
  );
  const missing = A.counted_categories.filter((c) => !covered.includes(c));
  const culpritCorrect = sid === A.correct_culprit;
  for (const g of A.grading) {
    const r = g.requires || {};
    if (r.culprit && r.culprit !== sid) continue;
    if (r.categories_covered_min != null && covered.length < r.categories_covered_min) continue;
    if (r.must_cover && !r.must_cover.every((c) => covered.includes(c))) continue;
    if (r.any_of && !r.any_of.some((i) => ids.includes(i))) continue;
    return { grade: g.grade, text: g.text, covered, missing, culpritCorrect };
  }
  return { grade: 'FAIL', text: '', covered, missing, culpritCorrect };
}

// ---------- 給前端看的資料（不含任何真相、規則、秘密） ----------
export function publicCase(C) {
  return {
    id: C.id,
    title: C.title,
    difficulty: C.difficulty,
    disclaimer: C.disclaimer,
    intro: C.intro,
    victim: { name: C.victim.name, role: C.victim.role },
    rules: {
      max_actions: C.game_rules.max_questions,
      max_accusations: C.game_rules.max_accusations,
      max_hints: C.game_rules.max_hints,
    },
    scenes: C.scenes.map(({ id, name }) => ({ id, name })),
    suspects: C.suspects.map((s) => ({
      id: s.id,
      name: s.name,
      age: s.age,
      role: s.role,
      relationship_to_victim: s.relationship_to_victim,
      opening_line: s.opening_line,
      baseline_emotion: s.baseline_emotion,
      scene: s.scene || null,
    })),
    buttons: Object.entries(INTENTS)
      .filter(([, v]) => v.button)
      .map(([id, v]) => ({ id, label: v.label })),
  };
}

export function publicView(C, state) {
  return {
    actions_left: C.game_rules.max_questions - state.actions_used,
    accusations_left: C.game_rules.max_accusations - state.accusations_used,
    hints_left: C.game_rules.max_hints - state.hints_used,
    ended: state.ended,
    evidence: state.evidence_owned.map((id) => {
      const e = evidenceById(C, id);
      return { id: e.id, name: e.name, description: e.description, image: e.image || null };
    }),
    suspects: Object.fromEntries(
      C.suspects.map((s) => {
        const st = state.suspects[s.id];
        const max = Math.max(...s.break_ladder.map((l) => l.stage), 1);
        return [s.id, { emotion: st.emotion, pressure: Math.round((st.stage / max) * 100), confessed: st.confessed }];
      })
    ),
  };
}
