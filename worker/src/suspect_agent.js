// suspect_agent.js：一次嫌疑人回合 = 查快取 → 呼叫 LLM → 驗證 JSON → 洩漏檢查 → （必要時重試一次）→ 降級。

import { getSuspect, factsMatchingIntents } from './engine.js';
import { buildSuspectPrompt, SUSPECT_SCHEMA } from './prompt_builder.js';
import { checkLeak } from './leak_check.js';
import { pickOfflineReply } from './offline_lines.js';

const STRICT_NOTE =
  '\n\n# 重要\n上一次的回答含有你此刻不該知道或不該說的內容。這次只能使用上面列出的事實與說法，不要補充任何其他細節。';

async function sha256Hex(s) {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// 同一個嫌疑人、同一階段、同一組已出示證物、同一個問題 → 同一個答案（也順便保證前後一致）
async function cacheKey({ state, sid, action, text, intents }) {
  const st = state.suspects[sid];
  const parts = [
    'v1',
    sid,
    st.stage,
    st.confessed,
    [...st.shown].sort(),
    action.type,
    action.evidence_id || '',
    [...intents].sort(),
    intents.length ? '' : text.toLowerCase().replace(/\s+/g, ''),
  ];
  return 'sus:' + (await sha256Hex(JSON.stringify(parts)));
}

function parseJson(raw) {
  const cleaned = raw.replace(/^\s*```(?:json)?/i, '').replace(/```\s*$/, '').trim();
  return JSON.parse(cleaned);
}

function validate(obj, built, C) {
  if (!obj || typeof obj.reply !== 'string' || !obj.reply.trim()) throw new Error('bad_reply');
  const allowed = new Set(built.view.allowedIds);
  return {
    reply: obj.reply.trim().slice(0, 300),
    emotion: C.game_rules.emotions.includes(obj.emotion) ? obj.emotion : null,
    // 只接受「本輪 prompt 裡有的事實」，其餘一律丟棄
    ids: Array.isArray(obj.revealed_fact_ids) ? obj.revealed_fact_ids.filter((id) => allowed.has(id)) : [],
  };
}

// LLM 失敗時的降級回覆。離線模式也可以重用同一套邏輯。
export function fallbackReply({ C, state, sid, intents, built, action, evidence }) {
  // 優先使用預寫台詞（in-character，且每句都經過洩漏測試）
  const pre = pickOfflineReply({ C, state, sid, action, intents, evidence });
  if (pre) return pre;
  // 沒有台詞包時的最後手段
  const sus = getSuspect(C, sid);
  const st = state.suspects[sid];
  if (st.confessed && sus.confession) return { reply: sus.confession.text, emotion: sus.confession.emotion, ids: [] };
  const matched = factsMatchingIntents(built.view, intents);
  if (matched.length) {
    return { reply: `我知道的是：${matched[0].text}`, emotion: st.emotion, ids: [matched[0].id] };
  }
  const lie = built.view.concealActive.find(({ fact }) => (fact.topics || []).some((t) => intents.includes(t)));
  if (lie) return { reply: lie.lie, emotion: st.emotion, ids: [] };
  return { reply: sus.sample_lines[st.stage % sus.sample_lines.length], emotion: st.emotion, ids: [] };
}

export async function suspectTurn({ C, state, sid, action, text, intents, evidence, deps }) {
  const built = buildSuspectPrompt({ C, state, sid, action, text, intents, evidence });

  const key = await cacheKey({ state, sid, action, text, intents });
  const hit = await deps.cache?.get(key);
  if (hit) {
    const v = JSON.parse(hit);
    return { ...v, view: built.view, source: 'cache' };
  }

  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const raw = await deps.llm({
        system: built.system + (attempt ? STRICT_NOTE : ''),
        user: built.user,
        schema: SUSPECT_SCHEMA(C.game_rules.emotions),
      });
      const v = validate(parseJson(raw), built, C);
      const leak = checkLeak(v.reply, built.leakCtx);
      if (leak.leaked) {
        deps.log?.('leak_blocked', { sid, attempt, reasons: leak.reasons });
        continue;
      }
      await deps.cache?.set(key, JSON.stringify(v));
      return { ...v, view: built.view, source: 'llm' };
    } catch (e) {
      // LLM 呼叫失敗（逾時、額度、金鑰、模型名稱錯誤…）：直接降級，不重試，避免玩家等太久
      deps.log?.('llm_error', { sid, attempt, error: String(e?.message || e) });
      break;
    }
  }
  return { ...fallbackReply({ C, state, sid, intents, built, action, evidence }), view: built.view, source: 'fallback' };
}
