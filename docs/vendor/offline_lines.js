// offline_lines.js：從預寫台詞（case/offline_lines.json）挑出此刻最適合的一句。
// 離線模式與「LLM 失敗時的降級」共用這支，所以回覆風格一致，也不會洩漏——
// 每句台詞都有自動測試檢查（見 test/offline_lines.test.js）。
//
// 重點：回傳的 ids 是這句台詞「實際說出口」的事實（lines[].says）。
// 遊戲只把 says 內的事實算作玩家已得知，所以不會出現「畫面沒講卻拿到證物」。

import { condMet, getSuspect } from './engine.js';
import { INTENTS } from './intents.js';

// 同一個 groups 陣列裡，取「最後一個 when 成立」的 group；沒有 when 的是預設。
function lastMatch(groups, shown, stage) {
  let hit = null;
  for (const g of groups || []) if (condMet(g.when || {}, shown, stage)) hit = g;
  return hit;
}

export function pickOfflineReply({ C, state, sid, action, intents = [], evidence = null }) {
  const pack = C.offline_lines?.suspects?.[sid];
  if (!pack) return null;
  const sus = getSuspect(C, sid);
  const st = state.suspects[sid];
  const n = state.actions_used; // 輪流使用同一組的多句台詞，結果仍然是確定的

  const out = (line) => ({
    reply: line.text.replace(/\{evidence\}/g, evidence?.name || ''),
    emotion: st.emotion,
    ids: line.says || [],
    exact: true,
  });
  const pickFrom = (group) => out(group.lines[n % group.lines.length]);

  if (st.confessed) {
    if (action.type === 'show_evidence' && sus.confession) {
      return { reply: sus.confession.text, emotion: sus.confession.emotion, ids: [], exact: true };
    }
    if (pack.confessed?.length) return out(pack.confessed[n % pack.confessed.length]);
  }

  if (action.type === 'show_evidence' && evidence) {
    const g = lastMatch(pack.evidence?.[evidence.id], st.shown, st.stage) || lastMatch(pack.evidence_default, st.shown, st.stage);
    return g ? pickFrom(g) : null;
  }

  // 提問：先把意圖換成代表意圖；較晚定義的意圖（較具體）優先
  const aliases = C.offline_lines.intent_aliases || {};
  const order = Object.keys(INTENTS);
  const canon = [...new Set(intents.map((i) => aliases[i] || i))].sort((a, b) => order.indexOf(b) - order.indexOf(a));
  for (const c of canon) {
    const g = lastMatch(pack.intents?.[c], st.shown, st.stage);
    if (g) return pickFrom(g);
  }
  const g = lastMatch(pack.generic, st.shown, st.stage);
  return g ? pickFrom(g) : null;
}
