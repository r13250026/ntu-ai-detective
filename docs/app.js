import { API_BASE, SCENE_EXT } from './config.js';
import { AutoClient, describeError } from './client.js';

const SAVE_KEY = 'ntu-detective-save-v1';
const EMOTION = { calm: '冷靜', uneasy: '不安', nervous: '緊張', defensive: '防備', angry: '憤怒', cornered: '被逼到牆角', broken: '崩潰' };
const ERRORS = {
  evidence_locked: '這項證物還沒取得。',
  no_actions_left: '行動次數用完了，只能提出指控。',
  no_accusations_left: '指控次數用完了。',
  no_hints_left: '提示用完了。',
  empty_question: '請先輸入問題。',
  bad_token: '存檔已失效，請重新開始。',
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

// 場景圖：優先使用設定的格式（例如自己生成的 webp），載入失敗時退回內建 SVG
function sceneImg(id, alt = '', cls = '') {
  const img = h('img', { class: cls, alt, loading: 'lazy', decoding: 'async' });
  img.addEventListener('error', () => {
    if (!img.dataset.fb && SCENE_EXT !== 'svg') {
      img.dataset.fb = '1';
      img.src = `assets/scenes/${id}.svg`;
    }
  });
  img.src = `assets/scenes/${id}.${SCENE_EXT}`;
  return img;
}
const sceneName = (id) => S.info?.scenes.find((x) => x.id === id)?.name || '';

const S = {
  client: null,
  info: null,
  view: null,
  mode: 'online',
  sid: null,
  chats: {},
  hints: [],
  stamped: {},
  newEvidence: new Set(),
  picked: null,
  thinking: null,
  offlineReason: null,
  busy: false,
  ended: false,
};

/* ---------------- 存檔 ---------------- */
function save() {
  if (S.ended) return clearSave();
  try {
    localStorage.setItem(
      SAVE_KEY,
      JSON.stringify({
        snap: S.client.snapshot(),
        info: S.info,
        view: S.view,
        sid: S.sid,
        chats: S.chats,
        hints: S.hints,
        stamped: S.stamped,
        newEvidence: [...S.newEvidence],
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

function newClient(offline) {
  return new AutoClient({
    apiBase: offline ? '' : API_BASE,
    onModeChange: (m, reason) => {
      S.mode = m;
      S.offlineReason = reason || null;
      toast(`連線失敗，已切換成離線模式，進度保留。原因：${reason || '未知'}`, 12000);
      showOfflineNote();
      if (S.info) render();
    },
  });
}

/* ---------------- 開局 / 續玩 ---------------- */
async function startNew() {
  const err = $('#coverError');
  err.hidden = true;
  const btn = $('#startBtn');
  btn.disabled = true;
  btn.textContent = '載入中…';
  try {
    const offline = $('#offlineToggle').checked || !API_BASE;
    S.offlineReason = null;
    S.client = newClient(offline);
    const data = await S.client.start();
    Object.assign(S, {
      info: data.case, view: data.view, mode: S.client.mode, chats: {}, hints: [], stamped: {},
      newEvidence: new Set(), picked: null, ended: false, sid: data.case.suspects[0].id,
    });
    showOfflineNote();
    $('#briefArt').replaceChildren(sceneImg('lab305', sceneName('lab305')));
    $('#briefTitle').textContent = data.case.title;
    $('#briefText').textContent = data.case.intro.briefing;
    $('#briefVictim').textContent = data.case.intro.victim_summary;
    $('#briefPlace').textContent = data.case.intro.location_summary;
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
    S.client = newClient(sv.snap.mode === 'offline' && !API_BASE);
    await S.client.restore(sv.snap);
    Object.assign(S, {
      info: sv.info, view: sv.view, sid: sv.sid, chats: sv.chats, hints: sv.hints, stamped: sv.stamped,
      newEvidence: new Set(sv.newEvidence), mode: S.client.mode, picked: null, ended: false,
    });
    enterGame();
  } catch (e) {
    clearSave();
    $('#resumeBtn').hidden = true;
    const err = $('#coverError');
    err.textContent = '存檔無法讀取，請重新開始。';
    err.hidden = false;
  }
}

// 簡報畫面上的提醒：說明這一局為什麼是離線
function showOfflineNote() {
  const n = $('#briefNote');
  if (!n) return;
  if (S.mode === 'offline' && S.offlineReason) {
    n.textContent = `無法連到 AI 伺服器，這一局改用離線模式。原因：${S.offlineReason}`;
    n.hidden = false;
  } else n.hidden = true;
}

function enterGame() {
  show('#game');
  selectSuspect(S.sid, true);
}

/* ---------------- 畫面 ---------------- */
function render() {
  renderBar();
  renderSuspects();
  renderScene();
  renderTranscript();
  renderComposer();
  renderEvidence();
}

function renderBar() {
  const { rules } = S.info;
  const left = S.view.actions_left;
  $('#actionsLeft').textContent = left;
  $('#ticks').replaceChildren(...Array.from({ length: rules.max_actions }, (_, i) => h('i', { class: i < left ? 'on' : '' })));
  const badge = $('#modeBadge');
  badge.textContent = S.mode === 'offline' ? '離線模式' : '連線模式';
  badge.className = 'badge' + (S.mode === 'offline' ? ' offline' : '');
  badge.title = S.mode === 'offline'
    ? S.offlineReason ? `已切換成離線模式。原因：${S.offlineReason}` : '你選擇了離線模式：不使用 AI，嫌疑人用預寫台詞回答'
    : 'AI 嫌疑人';
  $('#hintBtn').disabled = S.busy || S.ended || S.view.hints_left <= 0;
  $('#hintBtn').textContent = `提示（${S.view.hints_left}）`;
  $('#accuseBtn').disabled = S.busy || S.ended || S.view.accusations_left <= 0;
}

function renderSuspects() {
  $('#suspects').replaceChildren(
    ...S.info.suspects.map((s) => {
      const st = S.view.suspects[s.id];
      return h(
        'button',
        {
          class: 'suspect' + (st.confessed ? ' confessed' : ''),
          type: 'button',
          'aria-pressed': String(s.id === S.sid),
          onclick: () => selectSuspect(s.id),
        },
        h('span', { class: 's-name' }, s.name),
        h('span', { class: 's-role' }, s.role),
        h('span', { class: 's-state' }, h('span', {}, `神情：${EMOTION[st.emotion] || st.emotion}`), h('span', {}, st.confessed ? '已認罪' : `壓力 ${st.pressure}%`)),
        h('span', { class: 'pressure', role: 'img', 'aria-label': `壓力 ${st.pressure}%` }, h('span', { style: `width:${st.pressure}%` }))
      );
    })
  );
}

function renderScene() {
  const s = suspectOf(S.sid);
  $('#sceneHead').replaceChildren(
    s.scene ? sceneImg(s.scene, sceneName(s.scene)) : null,
    h('span', { class: 'loc' }, sceneName(s.scene)),
    h('div', { class: 'scene-cap' }, h('h2', {}, `正在偵訊：${s.name}`), h('p', {}, s.relationship_to_victim))
  );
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
  box.replaceChildren(...nodes);
  box.scrollTop = box.scrollHeight;
}

function renderComposer() {
  const noActions = S.view.actions_left <= 0;
  const locked = S.busy || S.ended || noActions;
  $('#quick').replaceChildren(
    ...S.info.buttons.map((b) => h('button', { class: 'chip', type: 'button', disabled: locked, onclick: () => ask({ intent: b.id, label: b.label }) }, b.label))
  );
  const picked = $('#picked');
  if (S.picked) {
    picked.hidden = false;
    picked.replaceChildren(h('span', { class: 'tag-inline' }, `已選證物：${S.picked.name}`), h('button', { type: 'button', onclick: () => pick(null) }, '取消選取'));
  } else picked.hidden = true;
  $('#askInput').disabled = locked;
  $('#askBtn').disabled = locked;
  $('#showBtn').disabled = locked || !S.picked;
  const note = $('#composerNote');
  const offlineHint = S.mode === 'offline' && !S.ended && !noActions;
  note.hidden = !((noActions && !S.ended) || offlineHint);
  note.textContent = noActions
    ? '行動次數用完了。整理你手上的證據，提出指控吧。'
    : '離線模式只聽得懂特定主題的問題，建議用上面的快速提問，或問得簡單明確一點。';
}

function renderEvidence() {
  $('#evidenceList').replaceChildren(
    ...S.view.evidence.map((e) =>
      h('li', {},
        h('button', { class: 'ev', type: 'button', 'aria-pressed': String(S.picked?.id === e.id), onclick: () => pick(e) },
          h('span', { class: 'ev-name' }, e.name, S.newEvidence.has(e.id) ? h('span', { class: 'ev-new' }, '新') : null),
          e.image ? sceneImg(e.image, sceneName(e.image), 'ev-img') : null,
          h('span', { class: 'ev-desc' }, e.description)))
    )
  );
  $('#hintBox').hidden = !S.hints.length;
  $('#hintList').replaceChildren(...S.hints.map((x) => h('li', {}, x.text)));
}

/* ---------------- 互動 ---------------- */
function selectSuspect(id, silent) {
  S.sid = id;
  if (!S.chats[id]) {
    S.chats[id] = [{ t: 'reply', who: suspectOf(id).name, text: suspectOf(id).opening_line }];
  }
  render();
  if (!silent) save();
}

function pick(ev) {
  S.picked = ev && S.picked?.id !== ev.id ? ev : null;
  if (S.picked) S.newEvidence.delete(S.picked.id);
  render();
}

const ask = ({ intent, label, text }) =>
  perform({ type: 'ask', suspect_id: S.sid, ...(intent ? { intent } : { text }) }, { t: 'ask', text: label || text });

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
    if (e?.code === 'bad_token') {
      clearSave();
    }
  } finally {
    S.busy = false;
    render();
  }
}

function handle(res, sid) {
  switch (res.kind) {
    case 'dialogue': {
      const chat = S.chats[sid];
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

/* 輸入 */
$('#composer').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const input = $('#askInput');
  const text = input.value.trim();
  if (!text) return toast(ERRORS.empty_question);
  input.value = '';
  ask({ text });
});
$('#showBtn').addEventListener('click', () => {
  if (!S.picked) return;
  const input = $('#askInput');
  const text = input.value.trim();
  const ev = S.picked;
  input.value = '';
  S.picked = null;
  perform({ type: 'show_evidence', suspect_id: S.sid, evidence_id: ev.id, text }, { t: 'show', name: ev.name, text });
});
$('#hintBtn').addEventListener('click', () => perform({ type: 'hint' }));

/* ---------------- 指控 ---------------- */
const accuseDlg = $('#accuseDialog');

$('#accuseBtn').addEventListener('click', () => {
  $('#accuseLeft').textContent = `還能指控 ${S.view.accusations_left} 次。指控錯誤會用掉一次機會。`;
  $('#accuseSuspects').replaceChildren(
    ...S.info.suspects.map((s) =>
      h('label', { class: 'choice' }, h('input', { type: 'radio', name: 'culprit', value: s.id }), h('span', {}, s.name, h('small', {}, s.role)))
    )
  );
  $('#accuseEvidence').replaceChildren(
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
  $('#resultBody').replaceChildren(h('h2', {}, r.ended ? '結案' : '評分結果'), ...body);
  dlg.showModal();
}
const nameOf = (id) => S.info.suspects.find((s) => s.id === id)?.name || (id === 'chen_captain' ? '陳柏諺（隊長）' : id);

/* ---------------- 開機 ---------------- */
$('#coverArt').append(sceneImg('palm_avenue', '夜晚的椰林大道，兩排椰子樹與路燈'));
$('#startBtn').addEventListener('click', startNew);
$('#briefGo').addEventListener('click', () => {
  enterGame();
  save();
});
$('#resumeBtn').addEventListener('click', resume);
// 封面：明確顯示目前讀到的設定，並重設核取方塊（避免瀏覽器記住舊的勾選狀態）
$('#offlineToggle').checked = !API_BASE;
$('#offlineToggle').disabled = !API_BASE;
$('#modeNote').textContent = API_BASE
  ? `AI 伺服器：${new URL(API_BASE).host}`
  : '尚未設定 API_BASE（docs/config.js），目前只能使用離線模式。';
const sv0 = loadSave();
if (sv0) {
  const lbl = sv0.snap?.mode === 'offline' ? '離線' : '連線';
  $('#resumeBtn').textContent = `繼續上次進度（${lbl}）`;
  $('#resumeBtn').hidden = false;
}
