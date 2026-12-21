// client.js：前端與遊戲引擎之間的唯一介面。
//
//   online  → 呼叫 Cloudflare Worker（AI 嫌疑人）
//   offline → 在瀏覽器裡直接跑同一套 engine/game（vendor/ 內的複本），LLM 一律視為失敗，
//             所以嫌疑人走預寫的降級回覆。因為是同一套程式，離線與線上的規則完全一致。
//
// 連線失敗（斷網、429、5xx）時自動切換成離線，並用 Worker 回傳的 state_token 還原進度。
// 離線資料（vendor/）採用「需要時才載入」，線上玩家平常不會下載到案件檔。

export class ApiError extends Error {
  constructor(status, code) {
    super(code || `http_${status}`);
    this.status = status;
    this.code = code || `http_${status}`;
  }
}

// 把錯誤翻成人看得懂的原因（會顯示在畫面上，也會印在 console）
export function describeError(e) {
  if (!(e instanceof ApiError)) return String(e?.message || e);
  if (e.code === 'no_api') return '尚未設定 AI 伺服器（docs/config.js 的 API_BASE）';
  if (e.code === 'bad_state') return '存檔內容無法驗證';
  if (e.code === 'timeout') return '伺服器太久沒有回應（超過 30 秒）。可能是 Gemini 回應太慢，請稍後再試';
  if (e.status === 0) return '連不上伺服器。可能原因：網路中斷、網址填錯、Worker 的 ALLOWED_ORIGIN 沒有允許這個網站，或 Worker 執行到一半被中止（超過 CPU 限制或發生例外，請用 npx wrangler tail 查看）';
  if (e.status === 404) return '找不到 API（網址是否多了路徑？API_BASE 只要填到 workers.dev 結尾）';
  if (e.status === 429) return '請求太頻繁，被限流了';
  return `伺服器錯誤（HTTP ${e.status}${e.code && e.code !== `http_${e.status}` ? '，' + e.code : ''}）`;
}

const isDegradable = (e) => e instanceof ApiError && (e.status === 0 || e.status === 429 || e.status >= 500);

// state_token = base64url(JSON) + "." + 簽章。前端只讀、不驗證（驗證在 Worker）。
export function decodeToken(token) {
  const body = token.split('.')[0].replace(/-/g, '+').replace(/_/g, '/');
  const bytes = Uint8Array.from(atob(body), (c) => c.charCodeAt(0));
  return JSON.parse(new TextDecoder().decode(bytes));
}

// 瀏覽器預設的離線資料載入方式（測試時可注入別的 loader）
async function browserOfflineLoader() {
  const [game, res, lines] = await Promise.all([import('./vendor/game.js'), fetch('./vendor/case.json'), fetch('./vendor/offline_lines.json')]);
  if (!res.ok || !lines.ok) throw new Error('offline_pack_missing');
  return { game, C: { ...(await res.json()), offline_lines: await lines.json() } };
}

class OfflineEngine {
  constructor(loader) {
    this.loader = loader || browserOfflineLoader;
    this.state = null;
  }
  async load() {
    if (this.game) return;
    const { game, C } = await this.loader();
    this.game = game;
    this.C = C;
  }
  async start() {
    await this.load();
    const { state, result } = this.game.startGame(this.C);
    this.state = state;
    return result;
  }
  async act(action) {
    await this.load();
    try {
      const { state, result } = await this.game.act(this.C, this.state, action, {
        llm: async () => {
          throw new Error('offline');
        },
      });
      this.state = state;
      return result;
    } catch (e) {
      throw new ApiError(400, e.code || 'error');
    }
  }
}

const stripToken = ({ state_token, ...rest }) => rest;

export class AutoClient {
  constructor({ apiBase = '', startOffline = false, onModeChange, offlineLoader, timeoutMs = 30000 } = {}) {
    this.base = apiBase.replace(/\/$/, '');
    this.mode = this.base && !startOffline ? 'online' : 'offline';
    this.token = null;
    this.timeoutMs = timeoutMs;
    this.onModeChange = onModeChange || (() => {});
    this.offlineReason = null;
    this.off = new OfflineEngine(offlineLoader);
  }

  async _post(path, body) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.timeoutMs);
    let res;
    try {
      res = await fetch(this.base + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: ctl.signal,
      });
    } catch (err) {
      throw new ApiError(0, err?.name === 'AbortError' ? 'timeout' : 'network');
    } finally {
      clearTimeout(timer);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(res.status, data.error);
    return data;
  }

  async _goOffline(e) {
    await this.off.load();
    if (this.token) this.off.state = decodeToken(this.token);
    this.mode = 'offline';
    this.offlineReason = describeError(e);
    console.warn('[offline] 切換成離線模式：', this.offlineReason, e);
    this.onModeChange('offline', this.offlineReason);
  }

  async start() {
    if (this.mode === 'online') {
      try {
        const d = await this._post('/api/start', {});
        this.token = d.state_token;
        return stripToken(d);
      } catch (e) {
        if (!isDegradable(e)) throw e;
        this.mode = 'offline';
        this.offlineReason = describeError(e);
        console.warn('[offline] 開局時連不上伺服器：', this.offlineReason, e);
        this.onModeChange('offline', this.offlineReason);
      }
    }
    return this.off.start();
  }

  async act(action) {
    if (this.mode === 'online') {
      try {
        const d = await this._post('/api/act', { state_token: this.token, action });
        this.token = d.state_token;
        return stripToken(d);
      } catch (e) {
        if (!isDegradable(e)) throw e;
        await this._goOffline(e); // 進度由 token 還原，這個動作改在離線重做
      }
    }
    return this.off.act(action);
  }

  // 遊戲中切換模式。
  //   → 離線：隨時可以，進度由 Worker 簽發的 token 還原。
  //   → AI  ：離線的進度沒有簽章，必須送到 Worker 驗證並重新簽章，通過才算數；失敗就維持離線。
  async switchTo(target) {
    if (target === this.mode) return null;
    if (target === 'offline') {
      await this.off.load();
      if (this.token) this.off.state = decodeToken(this.token);
      this.mode = 'offline';
      this.offlineReason = null;
      return null;
    }
    if (!this.base) throw new ApiError(0, 'no_api');
    const d = await this._post('/api/resume', { state: this.off.state });
    this.token = d.state_token;
    this.mode = 'online';
    this.offlineReason = null;
    return stripToken(d);
  }

  // 存檔：線上存 token，離線存完整 state（兩者都不含簽章金鑰）
  snapshot() {
    return { mode: this.mode, token: this.token, state: this.mode === 'offline' ? this.off.state : null };
  }
  async restore(s) {
    this.mode = s.mode;
    this.token = s.token;
    if (s.mode === 'offline') {
      await this.off.load();
      this.off.state = s.state;
    }
  }
}
