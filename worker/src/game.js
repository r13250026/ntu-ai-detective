// game.js：一次玩家行動的完整流程（①~⑤）。不依賴 HTTP，deps 由外面注入，所以可以用假 LLM 測試。
//
//   deps = {
//     llm:   async ({ system, user, schema }) => string(JSON),
//     cache: { get(key), set(key, value) },   // 可選
//     log:   (event, data) => void            // 可選
//   }

import {
  GameError,
  clone,
  getSuspect,
  evidenceById,
  initState,
  applyShowEvidence,
  normalizeState,
  factsMatchingIntents,
  revealFacts,
  gradeAccusation,
  publicCase,
  publicView,
} from './engine.js';
import { detectIntents, isIntent } from './intents.js';
import { sanitizeText } from './prompt_builder.js';
import { suspectTurn } from './suspect_agent.js';
import { judgeFeedback } from './judge_agent.js';

export function startGame(C) {
  const state = initState(C);
  return { state, result: { kind: 'start', case: publicCase(C), view: publicView(C, state) } };
}

const pushHistory = (st, q, a) => {
  st.history.push({ q: q.slice(0, 60), a: a.slice(0, 140) });
  if (st.history.length > 4) st.history.shift();
};

async function dialogue(C, state, action, deps) {
  const sid = action.suspect_id;
  const sus = getSuspect(C, sid);
  const st = state.suspects[sid];
  const text = sanitizeText(action.text);

  let evidence = null;
  let newlyBroken = [];
  const stageBefore = st.stage;
  if (action.type === 'show_evidence') {
    evidence = evidenceById(C, action.evidence_id);
    if (!evidence || !state.evidence_owned.includes(evidence.id)) throw new GameError('evidence_locked');
    newlyBroken = applyShowEvidence(C, state, sid, evidence.id);
  } else if (!text && !action.intent) {
    throw new GameError('empty_question');
  }

  let intents = [];
  if (action.intent) {
    if (!isIntent(action.intent)) throw new GameError('bad_intent');
    intents = [action.intent];
  } else if (action.type === 'ask') {
    intents = detectIntents(text);
  }

  state.actions_used++;
  const out = await suspectTurn({ C, state, sid, action, text, intents, evidence, deps });

  // 哪些事實算「玩家已經得知」：LLM 自報（限本輪允許）＋ 意圖比對（確定性）＋ 證物戳破的謊言
  const ids = new Set(out.ids);
  if (!out.exact) {
    // 預寫台詞（exact）只算台詞實際說出口的事實（says）；LLM 回覆則另外用意圖比對補強
    for (const f of factsMatchingIntents(out.view, intents)) ids.add(f.id);
    for (const id of newlyBroken) ids.add(id);
  }
  const { fresh, gained } = revealFacts(C, state, [...ids]);

  st.emotion = st.confessed ? sus.confession.emotion : out.emotion || st.emotion;

  // 緊張表情：完全由規則決定（不看 AI 自己選的神情），線上與離線結果一致。
  // 條件：已認罪；或這次問到他正在隱瞞／閃躲的主題；或出示的證物戳破了他的說法、讓他升階。
  const evasive = new Set(
    [...out.view.concealActive.map((c) => c.fact), ...out.view.guardedLocked].flatMap((f) => f.topics || [])
  );
  let tense = st.confessed;
  if (!tense && action.type === 'ask') tense = intents.some((i) => evasive.has(i));
  if (!tense && evidence) {
    const hidden = new Set([...out.view.concealActive.map((c) => c.fact.id), ...out.view.broken.map((f) => f.id)]);
    tense = newlyBroken.length > 0 || st.stage > stageBefore || evidence.proves.some((id) => hidden.has(id));
  }
  pushHistory(st, text || evidence?.name || intents[0] || '', out.reply);

  return {
    kind: 'dialogue',
    suspect_id: sid,
    reply: out.reply,
    emotion: st.emotion,
    confessed: st.confessed,
    tense,
    new_facts: fresh,
    new_evidence: gained.map((e) => ({ id: e.id, name: e.name, description: e.description, image: e.image || null })),
    source: out.source,
  };
}

async function accuse(C, state, action, deps) {
  if (state.accusations_used >= C.game_rules.max_accusations) throw new GameError('no_accusations_left');
  getSuspect(C, action.suspect_id);
  const ids = [...new Set(Array.isArray(action.evidence_ids) ? action.evidence_ids : [])];
  if (ids.some((id) => !state.evidence_owned.includes(id))) throw new GameError('evidence_locked');

  const grade = gradeAccusation(C, action.suspect_id, ids);
  state.accusations_used++;
  const ended = grade.grade !== 'FAIL' || state.accusations_used >= C.game_rules.max_accusations;
  if (ended) state.ended = true;

  const fb = await judgeFeedback({ C, state, grade, reasoning: action.reasoning, ended, deps });
  return {
    kind: 'accusation',
    grade: grade.grade,
    grade_text: grade.text,
    culprit_correct: grade.culpritCorrect,
    covered: grade.covered,
    missing: grade.missing,
    feedback: fb.feedback,
    ended,
    // 遊戲結束才揭曉答案
    solution: ended
      ? {
          summary: C.solution.summary,
          deduction_chain: C.solution.deduction_chain,
          why_not_others: C.solution.why_not_others,
          epilogue: C.solution.epilogue,
        }
      : null,
  };
}

function hint(C, state) {
  if (state.hints_used >= C.game_rules.max_hints) throw new GameError('no_hints_left');
  const h = C.hints[state.hints_used];
  state.hints_used++;
  return { kind: 'hint', level: h.level, text: h.text };
}

export async function act(C, state0, action, deps) {
  if (state0.ended) throw new GameError('game_over');
  const state = clone(state0);
  let result;
  switch (action?.type) {
    case 'ask':
    case 'show_evidence':
      if (state.actions_used >= C.game_rules.max_questions) throw new GameError('no_actions_left');
      result = await dialogue(C, state, action, deps);
      break;
    case 'accuse':
      result = await accuse(C, state, action, deps);
      break;
    case 'hint':
      result = hint(C, state);
      break;
    default:
      throw new GameError('bad_action');
  }
  return { state, result: { ...result, view: publicView(C, state) } };
}

// 從離線切回 AI：驗證玩家帶來的存檔，回傳整理後的狀態（由 Worker 重新簽章）
export function resumeGame(C, raw) {
  const state = normalizeState(C, raw);
  return { state, result: { kind: 'resume', view: publicView(C, state) } };
}
