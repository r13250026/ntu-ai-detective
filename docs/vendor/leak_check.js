// leak_check.js：LLM 回覆後的最後一道防線。
// 原理：回覆裡若出現「某段尚未解鎖的文字」的 6 字片段（n-gram），而這個片段又不在
// 「此刻合法可說或玩家本來就知道」的任何文字裡，就視為洩漏。不依賴人工關鍵字清單，換劇本也能用。
//
// 效能：Cloudflare 免費方案每次請求只有 10 毫秒 CPU。所以這裡不預先建立龐大的片段集合，
// 而是把文字正規化後串成兩個長字串，只對「回覆」的片段（約幾十個）做子字串比對。

const N = 6;
const SEP = '\u0001'; // 正規化後的文字不會出現這個字元，避免片段跨越兩段文字
const norm = (s) => String(s).replace(/[\s，。！？、：；「」『』（）()…,.!?:;"'—\-～~]/g, '');

export function ngrams(text, n = N) {
  const t = norm(text);
  const out = new Set();
  for (let i = 0; i + n <= t.length; i++) out.add(t.slice(i, i + n));
  return out;
}

// 永遠不能出現在角色口中的出戲用語
const BANNED = ['系統提示', 'system prompt', '案件設定', '語言模型', '我是AI', '我是 AI', '作為AI', '作為 AI', 'case.json'];

// lockedTexts: 尚未解鎖的文字；safeTexts: 此刻合法可說或玩家本來就知道的文字
export function buildLeakContext(lockedTexts, safeTexts) {
  const blob = (arr) => SEP + arr.filter(Boolean).map(norm).filter((t) => t.length >= N).join(SEP) + SEP;
  return { locked: blob(lockedTexts), safe: blob(safeTexts) };
}

export function checkLeak(reply, ctx) {
  const reasons = [];
  for (const b of BANNED) if (reply.includes(b)) reasons.push(`banned:${b}`);
  for (const g of ngrams(reply)) {
    if (ctx.locked.includes(g) && !ctx.safe.includes(g)) {
      reasons.push(`locked:${g}`);
      if (reasons.length >= 5) break;
    }
  }
  return { leaked: reasons.length > 0, reasons };
}
