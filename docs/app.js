import * as CFG from './config.js';
import { AutoClient, describeError } from './client.js';

// 設定缺少某項時使用預設值（升級程式但保留舊的 config.js 也不會壞）
const API_BASE = CFG.API_BASE || '';
const SCENE_EXT = CFG.SCENE_EXT || 'svg';
const AVATAR_EXT = CFG.AVATAR_EXT || 'svg';

const SAVE_KEY = 'ntu-detective-save-v1';
const ERRORS = {
  evidence_locked: '這項證物還沒取得。',
  no_actions_left: '行動次數用完了，只能提出指控。',
  no_accusations_left: '指控次數用完了。',
  no_hints_left: '提示用完了。',
  empty_question: '請先輸入問題。',
  bad_token: '存檔已失效，請重新開始。',
  bad_state: '存檔內容無法驗證。',
  game_over: '這一局已經結束。',
  offline_pack_missing: '找不到離線資料。請先執行 npm run sync:frontend 再部署。',
};

const $ = (s) => document.querySelector(s);

// 所有來自伺服器或 AI 的文字都用 textContent 輸出，避免 XSS
function h(tag, props = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (['hidden', 'disabled', 'checked', 'value'].includes(k)) el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : document.createTextNode(String(kid)));
  }
  return el;
}

// replaceChildren(null) 會把空值印成文字「null」，所以一律過濾掉空值與 false
const fill = (el, ...kids) => el.replaceChildren(...kids.flat(Infinity).filter((k) => k != null && k !== false));

function icon(name) {
  const NS = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(NS, 'svg');
  svg.setAttribute('class', 'ic');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(NS, 'use');
  use.setAttribute('href', `#ic-${name || 'list'}`);
  svg.append(use);
  return svg;
}

// 圖片：優先使用設定的格式（例如自己生成的 webp），載入失敗時退回內建 SVG
function imgWithFallback(base, ext, alt, cls = '', eager = false) {
  const img = h('img', { class: cls, alt, decoding: 'async', loading: eager ? 'eager' : 'lazy' });
  img.addEventListener('error', () => {
    if (!img.dataset.fb && ext !== 'svg') {
      img.dataset.fb = '1';
      img.src = `${base}.svg`;
    }
  });
  img.src = `${base}.${ext}`;
  return img;
}
const sceneImg = (id, alt = '', cls = '', eager = false) => imgWithFallback(`assets/scenes/${id}`, SCENE_EXT, alt, cls, eager);
const avatarImg = (id, tense, alt) => imgWithFallback(`assets/avatars/${id}_${tense ? 'tense' : 'calm'}`, AVATAR_EXT, alt, '', true);
const sceneName = (id) => S.info?.scenes.find((x) => x.id === id)?.name || '';

const S = {
  client: null,
  info: null,
  view: null,
  mode: 'offline',
  offlineReason: null,
  sid: null,
  chats: {},
  hints: [],
  stamped: {},
  tense: {},
  newEvidence: new Set(),
  thinking: null,
  busy: false,
  ended: false,
  evPick: false,
  evSel: null,
};

/* ---------------- 存檔 ---------------- */
function save() {
  if (S.ended) return clearSave();
  if (!S.client || !S.info) return;
  try {
    localStorage.setItem(
      SAVE_KEY,
      JSON.stringify({
        snap: S.client.snapshot(), info: S.info, view: S.view, sid: S.sid, chats: S.chats,
        hints: S.hints, stamped: S.stamped, tense: S.tense, newEvidence: [...S.newEvidence],
      })
    );
  } catch {}
}
const loadSave = () => {
  try {
    return JSON.parse(localStorage.getItem(SAVE_KEY));
  } catch {
    return null;
  }
};
function clearSave() {
  try {
    localStorage.removeItem(SAVE_KEY);
  } catch {}
}

/* ---------------- 小工具 ---------------- */
let toastTimer;
function toast(msg, ms = 4500) {
  const t = $('#toast');
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (t.hidden = true), ms);
}
const explain = (e) => ERRORS[e?.code] || (e?.status != null ? describeError(e) : '發生錯誤，請再試一次。');
const suspectOf = (id) => S.info.suspects.find((s) => s.id === id);
const show = (id) => {
  for (const s of ['#cover', '#briefing', '#game']) $(s).hidden = s !== id;
  window.scrollTo(0, 0);
};

function newClient(startOffline) {
  return new AutoClient({
    apiBase: API_BASE,
    startOffline,
    onModeChange: (m, reason) => {
      S.mode = m;
      S.offlineReason = reason || null;
      toast(`連線失敗，已切換成離線模式，進度保留。原因：${reason || '未知'}`, 12000);
      if (S.info && !$('#game').hidden) render();
    },
  });
}

/* ---------------- 首頁 ---------------- */
let userPickedMode = false;

async function checkAi() {
  const online = $('#modeOnline');
  const status = $('#aiStatus');
  const pick = (m) => {
    if (!userPickedMode) $(m === 'online' ? '#modeOnline' : '#modeOffline').checked = true;
  };
  if (!API_BASE) {
    online.disabled = true;
    status.textContent = '尚未設定 AI 伺服器，目前只能使用離線模式';
    status.dataset.ok = '0';
    $('#modeOffline').checked = true;
    return;
  }
  online.disabled = false;
  status.textContent = '檢查連線中…';
  delete status.dataset.ok;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 6000);
  try {
    const res = await fetch(`${API_BASE.replace(/\/$/, '')}/api/health`, { signal: ctl.signal });
    const j = await res.json();
    if (!res.ok || !j.ok) throw new Error('unhealthy');
    status.textContent = '可使用';
    status.dataset.ok = '1';
    pick('online');
    if (new URLSearchParams(location.search).has('debug')) {
      const n = $('#modeNote');
      n.hidden = false;
      n.textContent = `[debug] ${new URL(API_BASE).host} ${JSON.stringify(j)}`;
    }
  } catch {
    status.textContent = '目前無法連線，建議先使用離線模式（遊戲中隨時可以再切換）';
    status.dataset.ok = '0';
    pick('offline');
  } finally {
    clearTimeout(timer);
  }
}

function refreshResume() {
  const sv = loadSave();
  $('#resumeBtn').hidden = !sv;
}

function goHome() {
  save();
  show('#cover');
  refreshResume();
}

/* ---------------- 案情 ---------------- */
function caseContent() {
  const { title, intro } = S.info;
  return h('div', { class: 'case-sec' },
    h('div', { class: 'case-art' }, sceneImg('lab305', sceneName('lab305'), '', true)),
    h('h2', {}, title),
    h('p', {}, intro.briefing),
    h('h3', {}, '受害者'), h('p', {}, intro.victim_summary),
    h('h3', {}, '現場'), h('p', {}, intro.location_summary),
    h('h3', {}, '事件摘要'), h('p', {}, intro.event_summary));
}

function openCase() {
  fill($('#caseBody'), 
    caseContent(),
    h('div', { class: 'actions' }, h('button', { class: 'btn primary', type: 'button', onclick: () => $('#caseDialog').close() }, '回到偵訊室'))
  );
  $('#caseDialog').showModal();
}

/* ---------------- 開局 / 續玩 ---------------- */
async function startNew() {
  const err = $('#coverError');
  err.hidden = true;
  const btn = $('#startBtn');
  btn.disabled = true;
  btn.textContent = '載入中…';
  try {
    const wantOffline = !API_BASE || document.querySelector('input[name="mode"]:checked')?.value === 'offline';
    S.offlineReason = null;
    S.client = newClient(wantOffline);
    const data = await S.client.start();
    Object.assign(S, {
      info: data.case, view: data.view, mode: S.client.mode, chats: {}, hints: [], stamped: {}, tense: {},
      newEvidence: new Set(), ended: false, sid: data.case.suspects[0].id,
    });
    S.offlineReason = S.client.offlineReason;
    const note = !wantOffline && S.mode === 'offline' && S.offlineReason
      ? h('p', { class: 'form-error', role: 'alert' }, `無法連到 AI 伺服器，這一局改用離線模式（遊戲中可以再切換）。原因：${S.offlineReason}`)
      : null;
    fill($('#briefFolder'), 
      caseContent(), note,
      h('div', { class: 'actions' }, h('button', { class: 'btn primary', type: 'button', onclick: () => { enterGame(); save(); } }, '進入偵訊室'))
    );
    show('#briefing');
  } catch (e) {
    err.textContent = explain(e);
    err.hidden = false;
  } finally {
    btn.disabled = false;
    btn.textContent = '開始偵訊';
  }
}

async function resume() {
  const sv = loadSave();
  if (!sv) return;
  try {
    S.client = newClient(sv.snap.mode === 'offline');
    await S.client.restore(sv.snap);
    Object.assign(S, {
      info: sv.info, view: sv.view, sid: sv.sid, chats: sv.chats, hints: sv.hints, stamped: sv.stamped,
      tense: sv.tense || {}, newEvidence: new Set(sv.newEvidence), mode: S.client.mode, ended: false,
    });
    S.offlineReason = null;
    enterGame();
  } catch {
    clearSave();
    $('#resumeBtn').hidden = true;
    const err = $('#coverError');
    err.textContent = '存檔無法讀取，請重新開始。';
    err.hidden = false;
  }
}

function enterGame() {
  show('#game');
  preloadAvatars();
  selectSuspect(S.sid, true);
}

/* ---------------- 畫面 ---------------- */
function render() {
  renderBar();
  renderTabs();
  renderPortrait();
  renderProfile();
  renderScene();
  renderTranscript();
  renderComposer();
  renderHints();
}

function renderBar() {
  const { rules, evidence_order } = S.info;
  const left = S.view.actions_left;
  $('#actionsLeft').textContent = left;
  fill($('#ticks'), ...Array.from({ length: rules.max_actions }, (_, i) => h('i', { class: i < left ? 'on' : '' })));
  const online = S.mode === 'online';
  const mb = $('#modeBtn');
  mb.textContent = `模式：${online ? 'AI' : '離線'}`;
  mb.setAttribute('aria-checked', String(online));
  mb.disabled = S.busy || S.ended || (!API_BASE && !online);
  mb.title = !API_BASE && !online ? '尚未設定 AI 伺服器（docs/config.js）'
    : S.offlineReason && !online ? `已切換成離線模式。原因：${S.offlineReason}。點一下可以嘗試切回 AI`
    : '點一下切換 AI／離線模式';
  const cnt = $('#evCount');
  cnt.textContent = `${S.view.evidence.length}/${evidence_order.length}`;
  cnt.className = 'count' + (S.newEvidence.size ? ' new' : '');
  $('#hintBtn').disabled = S.busy || S.ended || S.view.hints_left <= 0;
  $('#hintBtn').textContent = `提示（${S.view.hints_left}）`;
  $('#accuseBtn').disabled = S.busy || S.ended || S.view.accusations_left <= 0;
}

function renderTabs() {
  fill($('#tabs'), 
    ...S.info.suspects.map((s) =>
      h('button', {
        class: 'tab' + (S.view.suspects[s.id]?.confessed ? ' confessed' : ''),
        type: 'button', 'aria-pressed': String(s.id === S.sid), onclick: () => selectSuspect(s.id),
      }, s.name)
    )
  );
}

// 沿用同一個 <img>，只在內容真的改變時才換圖，避免每次更新畫面都閃一下
function setImg(img, base, ext, alt, animate = false) {
  img.alt = alt;
  if (img.dataset.base === base) return;
  img.dataset.base = base;
  img.dataset.ext = ext;
  img.dataset.fb = '';
  img.src = `${base}.${ext}`;
  if (animate) {
    img.classList.remove('swap');
    void img.offsetWidth;
    img.classList.add('swap');
  }
}
function bindFallback(img) {
  img.addEventListener('error', () => {
    if (!img.dataset.fb && img.dataset.ext && img.dataset.ext !== 'svg') {
      img.dataset.fb = '1';
      img.src = `${img.dataset.base}.svg`;
    }
  });
}
function preloadAvatars() {
  for (const s of S.info.suspects) for (const t of ['calm', 'tense']) new Image().src = `assets/avatars/${s.id}_${t}.${AVATAR_EXT}`;
}

function renderPortrait() {
  const s = suspectOf(S.sid);
  const tense = Boolean(S.tense[S.sid]);
  setImg($('#portraitImg'), `assets/avatars/${s.id}_${tense ? 'tense' : 'calm'}`, AVATAR_EXT, `${s.name}，${tense ? '神情緊張' : '神情平靜'}`, true);
}

function renderProfile() {
  const s = suspectOf(S.sid);
  fill($('#profile'), h('h2', {}, s.name), h('p', { class: 'role' }, s.role), h('p', { class: 'rel' }, s.relationship_to_victim));
}

function renderScene() {
  const s = suspectOf(S.sid);
  setImg($('#sceneImg'), `assets/scenes/${s.scene}`, SCENE_EXT, sceneName(s.scene));
  $('#sceneLoc').textContent = sceneName(s.scene);
  $('#sceneTitle').textContent = `正在偵訊：${s.name}`;
}

function entryNode(e) {
  switch (e.t) {
    case 'ask':
      return h('div', { class: 'line you' }, h('div', { class: 'who' }, '偵探'), h('div', { class: 'text' }, e.text));
    case 'show':
      return h('div', { class: 'line you' }, h('div', { class: 'who' }, '偵探'),
        h('div', { class: 'text' }, h('span', { class: 'tag-inline' }, `出示證物：${e.name}`), e.text ? h('div', {}, e.text) : null));
    case 'reply':
      return h('div', { class: 'line' }, h('div', { class: 'who' }, e.who),
        h('div', { class: 'text' }, e.text, e.badge ? h('span', { class: 'src' }, e.badge) : null));
    case 'note':
      return h('div', { class: 'note' }, e.text);
    case 'stamp':
      return h('div', { class: 'stamp-row' }, h('span', { class: 'stamp' }, e.text));
  }
}

function renderTranscript() {
  const box = $('#transcript');
  const nodes = (S.chats[S.sid] || []).map(entryNode);
  if (S.thinking === S.sid) nodes.push(h('div', { class: 'line' }, h('div', { class: 'who' }, suspectOf(S.sid).name), h('div', { class: 'text thinking' }, '思考中…')));
  fill(box, ...nodes);
  box.scrollTop = box.scrollHeight;
}

function renderComposer() {
  const noActions = S.view.actions_left <= 0;
  const locked = S.busy || S.ended || noActions;
  fill($('#quick'), 
    ...S.info.buttons.map((b) => h('button', { class: 'chip', type: 'button', disabled: locked, onclick: () => ask({ intent: b.id, label: b.label }) }, b.label))
  );
  $('#askInput').disabled = locked;
  $('#askBtn').disabled = locked;
  $('#showBtn').disabled = locked || S.view.evidence.length === 0;
  const offlineHint = S.mode === 'offline' && !S.ended && !noActions;
  const note = $('#composerNote');
  note.hidden = !((noActions && !S.ended) || offlineHint);
  note.textContent = noActions
    ? '行動次數用完了。整理你手上的證據，提出指控吧。'
    : '離線模式只聽得懂特定主題的問題，建議用上面的快速提問，或問得簡單明確一點。';
}

function renderHints() {
  $('#hintBox').hidden = !S.hints.length;
  fill($('#hintList'), ...S.hints.map((x) => h('li', {}, x.text)));
}

/* ---------------- 證物彈窗 ---------------- */
const evDlg = $('#evidenceDialog');

function openEvidence(pick) {
  S.evPick = pick;
  S.evSel = null;
  renderEvidenceDialog();
  evDlg.showModal();
}

function closeEvidence() {
  evDlg.close();
  S.newEvidence.clear(); // 看過了，「新」的標記消失
  if (S.view) renderBar();
  save();
}

function renderEvidenceDialog() {
  const order = S.info.evidence_order;
  const owned = new Map(S.view.evidence.map((e) => [e.id, e]));
  const who = suspectOf(S.sid).name;
  $('#evTitle').textContent = `證物（已取得 ${owned.size} / ${order.length}）`;
  $('#evHint').textContent = S.evPick ? `選擇要出示給「${who}」的證物。` : '點選已取得的證物查看內容。還沒取得的證物會顯示「？」。';
  fill($('#evGrid'), 
    ...order.map((id) => {
      const e = owned.get(id);
      if (!e) {
        return h('div', { class: 'ev-slot locked', role: 'img', 'aria-label': '尚未取得的證物' }, icon('lock'), h('span', { class: 'q' }, '？'));
      }
      return h('button', {
        class: 'ev-slot', type: 'button', 'aria-pressed': String(S.evSel?.id === id),
        onclick: () => { S.evSel = e; S.newEvidence.delete(id); renderEvidenceDialog(); },
      }, icon(e.icon), h('span', { class: 'ev-name' }, e.name), S.newEvidence.has(id) ? h('span', { class: 'ev-new' }, '新') : null);
    })
  );
  const e = S.evSel;
  fill($('#evDetail'), 
    ...(e
      ? [
          h('h3', {}, e.name),
          h('p', {}, e.description),
          e.image ? sceneImg(e.image, sceneName(e.image), '', true) : null,
          S.evPick
            ? h('div', { class: 'actions' }, h('button', {
                class: 'btn primary', type: 'button', disabled: S.busy,
                onclick: () => { const t = $('#askInput').value.trim(); $('#askInput').value = ''; closeEvidence(); showEvidence(e, t); },
              }, `出示給${who}`))
            : null,
        ]
      : [h('p', { class: 'ev-empty' }, '點選上面的證物查看內容。')])
  );
}

/* ---------------- 互動 ---------------- */
function selectSuspect(id, silent) {
  S.sid = id;
  if (!S.chats[id]) S.chats[id] = [{ t: 'reply', who: suspectOf(id).name, text: suspectOf(id).opening_line }];
  render();
  if (!silent) save();
}

const ask = ({ intent, label, text }) =>
  perform({ type: 'ask', suspect_id: S.sid, ...(intent ? { intent } : { text }) }, { t: 'ask', text: label || text });

const showEvidence = (e, text) =>
  perform({ type: 'show_evidence', suspect_id: S.sid, evidence_id: e.id, text }, { t: 'show', name: e.name, text });

async function perform(action, echo) {
  if (S.busy || S.ended) return;
  const sid = action.suspect_id;
  S.busy = true;
  if (echo) S.chats[sid].push(echo);
  S.thinking = sid || null;
  render();
  try {
    const res = await S.client.act(action);
    S.thinking = null;
    S.view = res.view;
    handle(res, sid);
    save();
  } catch (e) {
    S.thinking = null;
    if (echo) S.chats[sid].pop();
    toast(explain(e));
    if (e?.code === 'bad_token') clearSave();
  } finally {
    S.busy = false;
    render();
  }
}

function handle(res, sid) {
  switch (res.kind) {
    case 'dialogue': {
      const chat = S.chats[sid];
      S.tense[sid] = Boolean(res.tense);
      chat.push({
        t: 'reply', who: suspectOf(sid).name, text: res.reply,
        badge: S.mode === 'online' && res.source === 'fallback' ? 'AI 暫時沒有回應，這是備用回覆' : null,
      });
      for (const ev of res.new_evidence) {
        chat.push({ t: 'note', text: `取得新證物：${ev.name}` });
        S.newEvidence.add(ev.id);
      }
      if (res.confessed && !S.stamped[sid]) {
        S.stamped[sid] = true;
        chat.push({ t: 'stamp', text: '認罪' });
      }
      break;
    }
    case 'hint':
      S.hints.push({ level: res.level, text: res.text });
      toast('已加入提示。');
      break;
    case 'accusation':
      if (res.ended) S.ended = true;
      showResult(res);
      break;
  }
}

/* 遊戲中切換模式 */
async function toggleMode() {
  if (S.busy || S.ended) return;
  const target = S.mode === 'online' ? 'offline' : 'online';
  S.busy = true;
  render();
  try {
    const r = await S.client.switchTo(target);
    S.mode = S.client.mode;
    S.offlineReason = null;
    if (r?.view) S.view = r.view;
    toast(target === 'online' ? '已切換成 AI 模式。' : '已切換成離線模式。進度保留。');
    save();
  } catch (e) {
    toast(`無法切換成 AI 模式：${explain(e)}`, 8000);
  } finally {
    S.busy = false;
    render();
  }
}

/* 輸入 */
$('#composer').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const input = $('#askInput');
  const text = input.value.trim();
  if (!text) return toast(ERRORS.empty_question);
  input.value = '';
  ask({ text });
});
$('#showBtn').addEventListener('click', () => openEvidence(true));
$('#evBtn').addEventListener('click', () => openEvidence(false));
$('#evClose').addEventListener('click', closeEvidence);
evDlg.addEventListener('cancel', () => setTimeout(closeEvidence, 0));
$('#hintBtn').addEventListener('click', () => perform({ type: 'hint' }));
$('#modeBtn').addEventListener('click', toggleMode);
$('#homeBtn').addEventListener('click', goHome);
$('#caseBtn').addEventListener('click', openCase);

/* ---------------- 指控 ---------------- */
const accuseDlg = $('#accuseDialog');

$('#accuseBtn').addEventListener('click', () => {
  $('#accuseLeft').textContent = `還能指控 ${S.view.accusations_left} 次。指控錯誤會用掉一次機會。`;
  fill($('#accuseSuspects'), 
    ...S.info.suspects.map((s) =>
      h('label', { class: 'choice' }, h('input', { type: 'radio', name: 'culprit', value: s.id }), h('span', {}, s.name, h('small', {}, s.role)))
    )
  );
  fill($('#accuseEvidence'), 
    ...S.view.evidence.map((e) =>
      h('label', { class: 'choice' }, h('input', { type: 'checkbox', name: 'ev', value: e.id }), h('span', {}, e.name))
    )
  );
  $('#accuseReason').value = '';
  $('#accuseError').hidden = true;
  accuseDlg.showModal();
});
$('#accuseCancel').addEventListener('click', () => accuseDlg.close());
$('#accuseForm').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const culprit = document.querySelector('input[name="culprit"]:checked')?.value;
  const ids = [...document.querySelectorAll('input[name="ev"]:checked')].map((i) => i.value);
  const err = $('#accuseError');
  if (!culprit) {
    err.textContent = '請先選一位嫌疑人。';
    err.hidden = false;
    return;
  }
  accuseDlg.close();
  perform({ type: 'accuse', suspect_id: culprit, evidence_ids: ids, reasoning: $('#accuseReason').value.trim() });
});

/* ---------------- 評分 / 結局 ---------------- */
function showResult(r) {
  const dlg = $('#resultDialog');
  const body = [];
  body.push(h('div', { class: `grade ${r.grade}` }, r.grade === 'FAIL' ? (r.culprit_correct ? '證據不足' : '指控不成立') : r.grade));
  if (r.grade_text) body.push(h('p', {}, r.grade_text));
  body.push(h('p', { class: 'result-block' }, r.feedback));
  if (r.ended && r.solution) {
    const s = r.solution;
    body.push(
      h('div', { class: 'result-block' }, h('h3', {}, '真相'), h('p', {}, s.summary)),
      h('div', { class: 'result-block' }, h('h3', {}, '推理過程'), h('ol', {}, s.deduction_chain.map((x) => h('li', {}, x)))),
      h('div', { class: 'result-block' }, h('h3', {}, '為什麼不是其他人'),
        h('dl', {}, Object.entries(s.why_not_others).flatMap(([id, why]) => [h('dt', {}, nameOf(id)), h('dd', {}, why)]))),
      h('div', { class: 'result-block' }, h('h3', {}, '後來'), h('p', {}, s.epilogue))
    );
    body.push(h('div', { class: 'actions result-block' }, h('button', { class: 'btn primary', type: 'button', onclick: () => location.reload() }, '重新開始')));
  } else {
    body.push(h('div', { class: 'actions result-block' }, h('button', { class: 'btn primary', type: 'button', onclick: () => dlg.close() }, '繼續調查')));
  }
  fill($('#resultBody'), h('h2', {}, r.ended ? '結案' : '評分結果'), ...body);
  dlg.showModal();
}
const nameOf = (id) => S.info.suspects.find((s) => s.id === id)?.name || (id === 'chen_captain' ? '陳柏諺（隊長）' : id);

/* ---------------- 開機 ---------------- */
$('#coverArt').append(
  sceneImg('palm_avenue_tall', '夜晚的椰林大道，兩排椰子樹與路燈', 'tall', true),
  sceneImg('palm_avenue', '', 'wide', true)
);
bindFallback($('#portraitImg'));
bindFallback($('#sceneImg'));
$('#startBtn').addEventListener('click', startNew);
$('#resumeBtn').addEventListener('click', resume);
document.querySelectorAll('input[name="mode"]').forEach((r) => r.addEventListener('change', () => (userPickedMode = true)));
refreshResume();
checkAi();
