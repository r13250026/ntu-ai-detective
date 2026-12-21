// index.js：Cloudflare Worker 入口。Worker 本身不存玩家資料（stateless）：
// 遊戲狀態被簽章成 state_token 交給前端保管，下次請求再帶回來。
// 簽章（HMAC）讓玩家無法竄改「已解鎖的證物 / 嫌疑人壓力」來作弊。

import CASE_BASE from '../../case/case.json';
import OFFLINE_LINES from '../../case/offline_lines.json';
import { GameError } from './engine.js';
import { startGame, act, resumeGame } from './game.js';
import { callGemini } from './gemini.js';

const CASE = { ...CASE_BASE, offline_lines: OFFLINE_LINES };

// ---------- state token ----------
const b64u = {
  enc: (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, ''),
  dec: (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0)),
};

async function hmacKey(env) {
  const secret = env.STATE_SECRET || 'dev-only-secret-change-me';
  return crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, [
    'sign',
    'verify',
  ]);
}

async function signState(env, state) {
  const body = b64u.enc(new TextEncoder().encode(JSON.stringify(state)));
  const sig = await crypto.subtle.sign('HMAC', await hmacKey(env), new TextEncoder().encode(body));
  return `${body}.${b64u.enc(new Uint8Array(sig))}`;
}

async function verifyState(env, token) {
  if (typeof token !== 'string' || !token.includes('.')) throw new GameError('bad_token');
  const [body, sig] = token.split('.');
  let ok = false;
  try {
    ok = await crypto.subtle.verify('HMAC', await hmacKey(env), b64u.dec(sig), new TextEncoder().encode(body));
  } catch {}
  if (!ok) throw new GameError('bad_token');
  return JSON.parse(new TextDecoder().decode(b64u.dec(body)));
}

// ---------- 快取：有綁 KV 就用 KV，否則用單一 isolate 的記憶體 ----------
const mem = new Map();
const makeCache = (env) => ({
  async get(k) {
    return env.CACHE ? env.CACHE.get(k) : mem.get(k) ?? null;
  },
  async set(k, v) {
    if (env.CACHE) await env.CACHE.put(k, v, { expirationTtl: 86400 });
    else {
      if (mem.size > 500) mem.clear();
      mem.set(k, v);
    }
  },
});

// ---------- 簡易限流（每個 isolate 各自計數，僅供基本保護） ----------
const hits = new Map();
function rateLimited(ip, limit = 30, windowMs = 60000) {
  const now = Date.now();
  const arr = (hits.get(ip) || []).filter((t) => now - t < windowMs);
  arr.push(now);
  hits.set(ip, arr);
  if (hits.size > 2000) hits.clear();
  return arr.length > limit;
}

// ---------- HTTP ----------
const cors = (env) => ({
  'Access-Control-Allow-Origin': env.ALLOWED_ORIGIN || '*',
  'Access-Control-Allow-Methods': 'POST, GET, OPTIONS',
  'Access-Control-Allow-Headers': 'Content-Type',
  'Access-Control-Max-Age': '86400',
});
const json = (env, data, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...cors(env) } });

const ERROR_STATUS = { game_over: 409, bad_token: 401 };

export default {
  async fetch(request, env) {
    try {
    const url = new URL(request.url);
    if (request.method === 'OPTIONS') return new Response(null, { status: 204, headers: cors(env) });
    if (url.pathname === '/api/health') return json(env, { ok: true, case: CASE.id, model: env.GEMINI_MODEL || null, thinking: env.GEMINI_THINKING_LEVEL || env.GEMINI_THINKING_BUDGET || null, has_key: Boolean(env.GEMINI_API_KEY), has_secret: Boolean(env.STATE_SECRET) });

    const ip = request.headers.get('CF-Connecting-IP') || 'local';
    if (rateLimited(ip)) return json(env, { error: 'rate_limited' }, 429);

      if (request.method !== 'POST') throw new GameError('bad_method');
      const body = await request.json().catch(() => ({}));
      const deps = {
        log: (event, data) => console.log(JSON.stringify({ event, ...data })),
        llm: (args) => callGemini(env, args, (event, data) => console.log(JSON.stringify({ event, ...data }))),
        cache: makeCache(env),
      };

      if (url.pathname === '/api/start') {
        const { state, result } = startGame(CASE);
        return json(env, { ...result, state_token: await signState(env, state) });
      }
      if (url.pathname === '/api/resume') {
        const { state, result } = resumeGame(CASE, body.state);
        return json(env, { ...result, state_token: await signState(env, state) });
      }
      if (url.pathname === '/api/act') {
        const t0 = Date.now();
        const state = await verifyState(env, body.state_token);
        const { state: next, result } = await act(CASE, state, body.action, deps);
        const out = json(env, { ...result, state_token: await signState(env, next) });
        console.log(JSON.stringify({ event: 'act', type: body.action?.type, kind: result.kind, source: result.source || null, ms: Date.now() - t0 }));
        return out;
      }
      return json(env, { error: 'not_found' }, 404);
    } catch (e) {
      if (e instanceof GameError) return json(env, { error: e.code }, ERROR_STATUS[e.code] || 400);
      console.log(JSON.stringify({ event: 'server_error', error: String(e?.message || e) }));
      return json(env, { error: 'server_error' }, 500);
    }
  },
};
