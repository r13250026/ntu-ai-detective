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
    intro: { ...C.intro, event_summary: C.evidence.find((e) => e.in_briefing)?.description || '' },
    evidence_order: C.evidence.filter((e) => !e.in_briefing).map((e) => e.id),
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
    evidence: state.evidence_owned
      .map((id) => evidenceById(C, id))
      .filter((e) => !e.in_briefing)
      .map((e) => ({ id: e.id, name: e.name, description: e.description, image: e.image || null, icon: e.icon || null })),
    suspects: Object.fromEntries(C.suspects.map((s) => [s.id, { confessed: state.suspects[s.id].confessed }])),
  };
}

// ---------- 從離線切回 AI：驗證並整理玩家帶來的存檔 ----------
// 離線存檔沒有簽章，所以不直接採用。只保留「玩家做過什麼」（問了幾次、出示過哪些證物、得知哪些事實），
// 階段、認罪、已取得的證物一律由規則重新推算。
// 這是單人遊戲，這裡只做基本的合理性檢查，不是防作弊的保證。
export function normalizeState(C, raw) {
  if (!raw || typeof raw !== 'object') throw new GameError('bad_state');
  const state = initState(C);
  const clamp = (v, max) => Math.max(0, Math.min(max, Number.isFinite(Number(v)) ? Math.floor(Number(v)) : 0));
  state.actions_used = clamp(raw.actions_used, C.game_rules.max_questions);
  state.accusations_used = clamp(raw.accusations_used, C.game_rules.max_accusations);
  state.hints_used = clamp(raw.hints_used, C.game_rules.max_hints);
  state.ended = Boolean(raw.ended);

  const factIds = new Set(C.facts.map((f) => f.id));
  const evIds = new Set(C.evidence.map((e) => e.id));
  const list = (a) => (Array.isArray(a) ? a : []);
  state.revealed_facts = uniq(list(raw.revealed_facts)).filter((id) => factIds.has(id));
  unlockEvidence(C, state); // 證物由「已得知的事實」推算，不採用玩家帶來的證物清單

  for (const sus of C.suspects) {
    const rs = raw.suspects?.[sus.id] || {};
    const st = state.suspects[sus.id];
    st.shown = uniq(list(rs.shown)).filter((id) => evIds.has(id) && state.evidence_owned.includes(id));
    st.stage = resolveStage(sus, st.shown);
    st.confessed = Boolean(sus.confession && condMet(sus.confession.condition, st.shown, st.stage));
    st.emotion = st.confessed ? sus.confession.emotion : stageEmotion(sus, st.stage);
    st.history = list(rs.history)
      .slice(-4)
      .map((h) => ({ q: String(h?.q ?? '').slice(0, 60), a: String(h?.a ?? '').slice(0, 140) }));
  }
  return state;
}
