// LIFE QUEST 画面
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const WD = ['日', '月', '火', '水', '木', '金', '土'];
const STAT_KEYS = ['body', 'mind', 'life'];
const STAT_COLOR = { body: '#f08a6c', mind: '#8aa8ff', life: '#5fcfae' };
const REDUCED = matchMedia('(prefers-reduced-motion: reduce)').matches;

let state = null;
let viewDate = null;
let pollTimer = null;
let firstPaint = true;
let sound = localStorage.getItem('lq-sound') !== 'off';
// GitHub だけで動かす版（GitHub Pages に置いたとき config.js で LQ_GH = true）
const GH = !!window.LQ_GH;
let backend = null;
const ghReady = GH ? import('./backend-gh.mjs').then(async (m) => { backend = m; await m.init(); return m; }) : null;

// ── 通信 ──
// ── オフライン対応：つながらない間はiPhoneに貯めて、戻ったら送る ──
const QUEUEABLE = ['/api/log', '/api/photo', '/api/review', '/api/main', '/api/entry', '/api/game'];
let offline = false;
let outbox = [];
const idb = (() => {
  let dbp = null;
  const open = () => (dbp ||= new Promise((res, rej) => { const r = indexedDB.open('lifequest', 1); r.onupgradeneeded = () => r.result.createObjectStore('outbox', { keyPath: 'id' }); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }));
  const tx = async (mode, fn) => { const db = await open(); return new Promise((res, rej) => { const t = db.transaction('outbox', mode); const st = t.objectStore('outbox'); const out = fn(st); t.oncomplete = () => res(out?.result ?? out); t.onerror = () => rej(t.error); }); };
  return {
    all: () => tx('readonly', (st) => st.getAll()),
    put: (v) => tx('readwrite', (st) => st.put(v)),
    del: (id) => tx('readwrite', (st) => st.delete(id)),
  };
})();
async function refreshOutbox() { try { outbox = (await idb.all()).sort((a, b) => a.ts.localeCompare(b.ts)); } catch { outbox = []; } paintNet(); }
function paintNet(sync) {
  const el = $('#netState'); if (!el) return;
  const n = sync ? sync.pendingOps + sync.pendingPhotos : outbox.length;
  el.hidden = (!offline && !n) || (GH && backend?.settings.demo);
  el.textContent = offline ? (n ? `オフライン・未送信 ${n}件` : 'オフライン') : `送信中 ${n}件`;
  el.classList.toggle('off', offline);
}

async function rawFetch(path, opts, timeout = 8000) {
  const ctl = new AbortController(); const t = setTimeout(() => ctl.abort(), timeout);
  try { return await fetch(path, { headers: { 'Content-Type': 'application/json' }, ...opts, body: opts.body ? JSON.stringify(opts.body) : undefined, signal: ctl.signal }); } finally { clearTimeout(t); }
}

async function api(path, opts = {}) {
  const method = opts.method || 'GET';
  if (GH) {
    await ghReady;
    if (!backend.settings.token && !backend.settings.demo) { showSetup(); throw new Error('最初に鍵を設定してください'); }
    const out = await backend.handle(path, method, opts.body || {});
    offline = !backend.status.online;
    paintNet(out.sync);
    return out;
  }
  // オフラインと分かっている間は待たずにすぐ貯める
  if (offline && QUEUEABLE.includes(path) && method !== 'GET') {
    const item = { id: `${Date.now()}-${Math.random().toString(16).slice(2)}`, path, method, body: { ...(opts.body || {}), ts: new Date().toISOString() }, ts: new Date().toISOString() };
    await idb.put(item); await refreshOutbox();
    toast('オフライン：iPhoneに保存しました。Macにつながったら自動で送ります', '保');
    setTimeout(flushOutbox, 1500);
    return { ...state, _offline: true, _queued: true };
  }
  let res;
  try {
    res = await rawFetch(path, opts, path.startsWith('/api/photo') ? 30000 : 5000);
  } catch (e) {
    // つながらない
    offline = true;
    if (method === 'GET' && path.startsWith('/api/state')) {
      const d = new URL(path, location.href).searchParams.get('date');
      const cached = localStorage.getItem(`lq-state:${d || 'last'}`) || localStorage.getItem('lq-state:last');
      paintNet();
      if (cached) return { ...JSON.parse(cached), _offline: true };
      throw new Error('Macにつながりません。電源とTailscaleを確かめてください');
    }
    if (QUEUEABLE.includes(path) && method !== 'GET') {
      const item = { id: `${Date.now()}-${Math.random().toString(16).slice(2)}`, path, method, body: { ...(opts.body || {}), ts: new Date().toISOString() }, ts: new Date().toISOString() };
      await idb.put(item); await refreshOutbox();
      toast('オフライン：iPhoneに保存しました。Macにつながったら自動で送ります', '保');
      return { ...state, _offline: true, _queued: true };
    }
    paintNet();
    throw new Error('Macにつながらないため、今はできません');
  }
  if (offline) { offline = false; paintNet(); setTimeout(flushOutbox, 300); }
  const json = await res.json();
  if (!res.ok) throw new Error(json.error || '通信エラー');
  if (method === 'GET' && path.startsWith('/api/state')) {
    try { localStorage.setItem(`lq-state:${json.date}`, JSON.stringify(json)); localStorage.setItem('lq-state:last', JSON.stringify(json)); } catch { /* 容量オーバーは無視 */ }
  }
  return json;
}

let flushing = false;
async function flushOutbox() {
  if (flushing) return;
  await refreshOutbox();
  if (!outbox.length) return;
  flushing = true;
  let sent = 0;
  for (const it of outbox) {
    try {
      const res = await rawFetch(it.path, { method: it.method, body: it.body }, 30000);
      if (!res.ok && res.status >= 500) break;
      await idb.del(it.id); sent += 1;
    } catch { offline = true; break; }
  }
  flushing = false;
  await refreshOutbox();
  if (sent) { offline = false; toast(`未送信だった ${sent} 件を送りました`, '送'); load(viewDate, true); }
}
setInterval(() => { if (!GH && outbox.length) flushOutbox(); }, 20000);
addEventListener('online', () => { if (!GH) flushOutbox(); });

async function load(date, animate = false) { apply(await api(`/api/state${date ? `?date=${date}` : ''}`), animate); }
function apply(next, animate) {
  const prev = state;
  state = next;
  viewDate = next.date;
  render();
  if (animate && prev) celebrate(prev, next);
  if (firstPaint) { revealAll(); firstPaint = false; setTimeout(maybeChest, REDUCED ? 0 : 700); }
  clearTimeout(pollTimer);
  if (state.ai.waiting || state.ai.pending || (GH && state.sync?.pendingOps)) pollTimer = setTimeout(() => { keepInputs = true; load(viewDate, true); }, GH ? 20000 : 4000);
}

// ── 小さな道具 ──
const fmtDate = (d) => { const x = new Date(`${d}T12:00:00+09:00`); return `${x.getMonth() + 1}月${x.getDate()}日 ${WD[x.getDay()]}`; };
const pct = (v) => `${Math.max(0, Math.min(100, v * 100)).toFixed(1)}%`;
const shiftDate = (d, n) => { const x = new Date(`${d}T12:00:00+09:00`); x.setDate(x.getDate() + n); return x.toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' }); };

function countUp(el, to) {
  const from = Number(el.dataset.v ?? to);
  el.dataset.v = to;
  if (REDUCED || from === to) { el.textContent = to.toLocaleString(); return; }
  const t0 = performance.now(); const d = 480;
  const step = (t) => {
    const p = Math.min(1, (t - t0) / d); const e = 1 - Math.pow(1 - p, 4);
    el.textContent = Math.round(from + (to - from) * e).toLocaleString();
    if (p < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

function revealAll() {}
const hourNow = () => Number(new Date().toLocaleString('en-US', { hour: 'numeric', hour12: false, timeZone: 'Asia/Tokyo' }));
const hhmm = (ts) => new Date(ts).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Tokyo' });
const svgi = (d) => `<svg viewBox="0 0 24 24">${d}</svg>`;
const CHEV = svgi('<path d="M9 5l7 7-7 7"/>');

// ── 画面の切り替え ──
let page = 'today';
let prevPage = 'today';
let dailySub = 'input';
const MAIN_PAGES = ['today', 'reflect', 'me', 'quest', 'journal'];
const PAGE_NAME = { journal: '物語', today: '今日', reflect: '内省', me: '自分', quest: '冒険', tasks: 'やること', recipes: 'レシピ帳', body: '体のデータ', money: 'お金' };
const DAILY_SUB = { input: '今夜の内省', calendar: 'カレンダー', week: '週', growth: '月', past: 'これまで' };

let keepInputs = false;
function render() {
  const snap = keepInputs ? [...document.querySelectorAll('#app input[id], #app textarea[id]')].filter((el) => el.type !== 'checkbox' && el.value).map((el) => [el.id, el.value, document.activeElement === el]) : [];
  keepInputs = false;
  renderTop();
  renderNav();
  if (page === 'today') { renderHero(); renderPage(); vitalFx(); streakFx(); renderNext(); renderQuests(); renderMain(); renderTaskPanel(); renderCoach(); renderFood(); renderEntries(); renderTodayPhoto(); renderMemo(); }
  if (page === 'reflect') renderDaily();
  if (page === 'me') renderMe();
  if (page === 'journal') renderJournal();
  if (page === 'quest') { renderAdventure(); renderBoss(); renderTrophies(); renderAlbum(); }
  if (page === 'tasks') renderTasks();
  if (page === 'recipes') renderRecipes();
  if (page === 'body') renderBody();
  if (page === 'money') renderMoney();
  if (!$('#logForm').classList.contains('open')) renderSheet();
  for (const [id, v, focus] of snap) { const el = document.getElementById(id); if (el && el.value !== v) el.value = v; if (el && focus && document.activeElement !== el) el.focus(); }
  hydratePhotos();
}

function renderTop() {
  const sub = !MAIN_PAGES.includes(page);
  const dated = page === 'today' || (page === 'reflect' && dailySub === 'input');
  $('#backBtn').hidden = !sub;
  $('#datepill').hidden = !dated;
  $('#topTitle').hidden = dated;
  $('#topTitle').textContent = PAGE_NAME[page];
  $('#dateLabel').textContent = viewDate === state.today ? `今日・${fmtDate(viewDate)}` : fmtDate(viewDate);
  $('#nextDay').disabled = viewDate >= state.today;
  document.body.dataset.page = page;
}

function renderNav() {
  const openTasks = (state.tasks || []).filter((t) => t.status !== 'done');
  const set = (id, html) => { const el = $(id); if (el) el.innerHTML = html; };
  set('#navTasks', openTasks.length ? `${openTasks.length}` : '');
  set('#navRecipes', (state.recipes || []).length ? `${state.recipes.length}` : '');
  const submitted = !!state.day.review?.submittedAt;
  $('#dotReflect')?.classList.toggle('on', viewDate === state.today && !submitted && hourNow() >= 19);
  $('#dotQuest')?.classList.toggle('on', !state.loginClaimed);
  const ins = insights();
  $('#dotMe')?.classList.toggle('on', ins.unlocked > Number(localStorage.getItem('lq-ins-seen') || 0));
  set('#navMe', `${faceSrc() ? `<img class="av" src="${faceSrc()}" alt="">` : `<span class="av">${esc((state.character.name || '').slice(0, 1))}</span>`}<div><b>${esc(state.character.name)}</b><span>Lv ${state.character.level}・${stageOf(state.character.level)}</span></div>`);
  const cur = MAIN_PAGES.includes(page) ? page : page;
  document.querySelectorAll('.nav [data-go]').forEach((b) => b.classList.toggle('active', b.dataset.go === cur));
}

// ── 育つ木（レベルで枝が増え、今日の実践で葉が色づき、パーフェクトの日は花になる）──
function rng(seed) { let a = seed >>> 0; return () => { a |= 0; a = (a + 0x6D2B79F5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
const STAGES = [[1, '芽'], [3, '若木'], [6, '木'], [10, '大きな木'], [15, '大樹'], [25, '森の主']];
const stageOf = (lv) => STAGES.reduce((a, [n, t]) => (lv >= n ? t : a), '芽');
const nextStage = (lv) => STAGES.find(([n]) => n > lv) || null;
let sceneN = 0;
// 今日のページ：写真・話したことば・Edge から入ったデータを1枚にまとめる。人生の物語の1ページ
const MIC = '<svg viewBox="0 0 24 24"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5.500 11a6.500 6.500 0 0013 0M12 17.500V21"/></svg>';
function dayNo(date) { const f = (state.timeline || [])[0]?.date || state.today; return Math.max(1, Math.round((Date.parse(date) - Date.parse(f)) / 86400000) + 1); }
// コーチのことば：その日のコーチがあれば4行、なければ前の日の「明日の一手」を今日の一手として出す
const coachLines = (text) => String(text || '').split('\n').map((l) => l.trim()).filter(Boolean).map((l) => { const i = l.search(/[:：]/); return i > 0 && i < 8 ? [l.slice(0, i), l.slice(i + 1).trim()] : ['', l]; });
function pageCoach() {
  const own = state.day.review?.coach;
  if (own) return `<div class="pg-coach"><em>コーチ</em>${coachLines(own).map(([k, t]) => `<p>${k ? `<b>${esc(k)}</b>` : ''}${esc(t)}</p>`).join('')}</div>`;
  const t = new Date(`${viewDate}T12:00:00+09:00`); t.setDate(t.getDate() - 1);
  const prev = (state.timeline || []).find((x) => x.date === dkey(t))?.coach; const one = coachLines(prev).find(([k]) => /一手/.test(k));
  return one ? `<div class="pg-coach"><em>コーチ</em><p><b>今日の一手</b>${esc(one[1])}</p></div>` : '';
}
function renderPage() {
  let el = $('#pageCard'); if (!el) { el = document.createElement('div'); el.id = 'pageCard'; el.className = 'page-card'; $('#hero').after(el); }
  const d = state.day; const m = d.metrics || {}; const ps = d.photos || [];
  const words = (d.review?.text || '').replace(/【問い】[^\n]*\n?/g, '').trim();
  const auto = [m.steps ? `${m.steps.toLocaleString()}歩` : '', ...(m.workouts || []).slice(0, 2).map((w) => `${w.name || '運動'}${w.minutes ? ` ${w.minutes}分` : ''}`), m.sleep ? `睡眠 ${m.sleep}時間` : ''].filter(Boolean);
  el.innerHTML = `<div class="pg-h"><b>${dayNo(viewDate)}</b><span>ページ目</span><i>${fmtDate(viewDate)}</i></div>
    ${ps.length ? `<div class="pg-photos" data-n="${Math.min(ps.length, 3)}">${ps.slice(0, 3).map((p) => `<img data-src="${photoUrl(viewDate, p.id)}" alt="" data-view="${p.id}">`).join('')}<button data-act="photo" aria-label="写真を足す">＋</button></div>` : `<button class="pg-empty" data-act="photo">${CAM}<span>今日の1枚</span></button>`}
    ${words ? `<button type="button" class="pg-words" data-act="pg-edit" aria-label="ことばを書き直す">${esc(words.length > 140 ? `…${words.slice(-140)}` : words)}</button>` : ''}
    <button class="pg-mic" data-act="mic">${MIC}<span>${words ? '話して書き足す' : '話して刻む'}</span></button>
    ${viewDate === state.today ? `<button class="pg-metta" data-mt="open">${(d.entries || []).some((e) => String(e.raw || '').startsWith('気持ち')) ? '今日の気持ちは言葉にしました' : '今日の気持ちを言葉にする（慈悲の瞑想）'}</button>` : ''}
    ${auto.length ? `<div class="pg-auto">${auto.map((a) => `<span>${esc(a)}</span>`).join('')}</div>` : ''}${pageCoach()}`;
}
// 連続記録：1日に1つでもミッションをやれば続く。7日続くごとに休み札が1枚たまり（2枚まで）、休んだ日に自動で使う
const dkey = (d) => d.toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });
function streak() {
  const act = new Map((state.timeline || []).map((x) => [x.date, x])); const dates = [...act.keys()].sort();
  let n = 0; let freeze = 0; let lost = 0; let best = 0; const used = [];
  if (dates.length) {
    const d = new Date(`${dates[0]}T12:00:00+09:00`);
    for (let k = dkey(d); k <= state.today; d.setDate(d.getDate() + 1), k = dkey(d)) {
      const on = (act.get(k)?.doneCount || 0) >= 1;
      if (on) { n += 1; lost = 0; if (n % 7 === 0) freeze = Math.min(2, freeze + 1); best = Math.max(best, n); }
      else if (k === state.today) { /* 今日はまだこれから */ }
      else if (n > 0 && freeze > 0) { freeze -= 1; used.push(k); }
      else { if (n > 0) lost = n; n = 0; }
    }
  }
  const todayDone = (act.get(state.today)?.doneCount || 0) >= 1;
  const week = []; const t = new Date(`${state.today}T12:00:00+09:00`); t.setDate(t.getDate() - ((t.getDay() + 6) % 7));
  for (let i = 0; i < 7; i += 1, t.setDate(t.getDate() + 1)) { const k = dkey(t); week.push({ k, wd: WD[t.getDay()], on: (act.get(k)?.doneCount || 0) >= 1, rest: used.includes(k), today: k === state.today, future: k > state.today }); }
  return { n, freeze, lost, best, todayDone, week };
}
const FLAME = '<svg class="flame-ic" viewBox="0 0 24 24"><path d="M12 2c1 4 5 5.500 5 10.500a5 5 0 01-10 0c0-2 1-3.500 2-4.500 0 2 1 3 2 3 0-3-1-5 1-9z"/></svg>';
const MILESTONES = [3, 7, 14, 30, 50, 100, 200, 365];
// その日の最初の1つをやったときに、連続記録を画面いっぱいに見せる
var lastStreakDone = null;
function streakFx() {
  const st = streak(); const was = lastStreakDone; lastStreakDone = st.todayDone;
  if (was !== false || !st.todayDone || viewDate !== state.today) return;
  const big = MILESTONES.includes(st.n);
  const el = document.createElement('div'); el.className = `streak-fx ${big ? 'big' : ''}`;
  el.innerHTML = `${big ? `<div class="stars">${Array.from({ length: 14 }, (_, i) => `<i style="left:${(i * 37) % 100}%;top:${(i * 23) % 60}%;animation-delay:${(i * 0.17).toFixed(2)}s"></i>`).join('')}</div>` : ''}
    <div class="streak-box">${FLAME}<div class="streak-n">${st.n}</div><div class="streak-t">${st.n === 1 ? '1日目' : `${st.n}日連続`}</div>
    <div class="streak-week">${st.week.map((w) => `<span class="${w.on ? 'on' : w.rest ? 'rest' : ''} ${w.today ? 'today' : ''}"><i></i><b>${w.wd}</b></span>`).join('')}</div>
    <p>${big ? `${st.n}日つづきました。` : ''}${st.freeze ? `休み札 ${st.freeze}枚` : `あと${7 - (st.n % 7)}日で休み札が1枚たまります`}</p>
    <button class="btn gold now-go" data-act="streak-ok"><span>つづける</span></button></div>`;
  document.body.append(el); sfx(big ? 'level' : 'done');
  el.addEventListener('click', (e) => { if (e.target.closest('[data-act="streak-ok"]')) el.remove(); });
}
// やり終えたときの、短いひとこと
const SAY = ['よし', 'できた', 'いい感じ', 'ひとつ進んだ', 'この調子'];
function say(text) { const sc = $('#hero .scene-wrap'); if (!sc) return; sc.querySelector('.say')?.remove(); const b = document.createElement('div'); b.className = 'say'; b.textContent = text; sc.append(b); setTimeout(() => b.remove(), 2400); }
// 森：ミッションをやった日に木が1本立つ。たくさんやった日ほど大きく、パーフェクトの日は花が咲く
function forestHtml() {
  const by = new Map((state.timeline || []).map((x) => [x.date, x])); const cells = []; const t = new Date(`${state.today}T12:00:00+09:00`); t.setDate(t.getDate() - 34 - ((t.getDay() + 6) % 7) + 6 - 6);
  const start = new Date(`${state.today}T12:00:00+09:00`); start.setDate(start.getDate() - ((start.getDay() + 6) % 7) - 28);
  let count = 0;
  for (let i = 0; i < 35; i += 1) { const d = new Date(start); d.setDate(start.getDate() + i); const k = dkey(d); const x = by.get(k); const n = x?.doneCount || 0; const fut = k > state.today;
    if (n) count += 1; const h = 8 + n * 2.2; const r = 4 + n * 1.1;
    cells.push(`<span class="ft ${k === state.today ? 'today' : ''} ${fut ? 'fut' : ''}" title="${k}">${n ? `<svg viewBox="0 0 32 36"><path d="M16 34V${(34 - h).toFixed(1)}" stroke="#6b4f3a" stroke-width="2.4" stroke-linecap="round"/><circle cx="16" cy="${(34 - h - r * 0.5).toFixed(1)}" r="${r.toFixed(1)}" fill="${x.perfect ? '#86d9a6' : '#4d9a6b'}"/><circle cx="${(16 - r * 0.5).toFixed(1)}" cy="${(34 - h).toFixed(1)}" r="${(r * 0.7).toFixed(1)}" fill="#3a8259"/>${x.perfect ? `<circle cx="${(16 + r * 0.4).toFixed(1)}" cy="${(34 - h - r * 0.8).toFixed(1)}" r="1.8" fill="#fff0c2"/><circle cx="${(16 - r * 0.5).toFixed(1)}" cy="${(34 - h - r * 0.3).toFixed(1)}" r="1.5" fill="#ffc9d6"/>` : ''}</svg>` : '<i></i>'}</span>`); }
  return { html: `<div class="forest">${cells.join('')}</div>`, count };
}
// 元気ゲージ（0〜100）。クエストをクリアすると上がり、放っておくと下がる。日ごとの集計から毎回計算するので端末が違っても同じ値になる
//   毎朝 −10 / クエスト1つ +3 / パーフェクト +6 / 運動なしの日 −5 / 外食1回 −4 / 記録のない日 −12
function vital() {
  const day = 86400000; const at = (s) => new Date(`${s}T12:00:00+09:00`).getTime(); const cl = (n) => Math.max(0, Math.min(100, n));
  let g = 50; let prev = null; let before = 50; let why = [];
  const tl = (state.timeline || []).filter((x) => x.date <= state.today);
  const step = (x, isToday) => {
    const w = [['朝の目減り', -10]];
    if (x.doneCount) w.push([`クエスト ${x.doneCount}つ`, x.doneCount * 3]);
    if (x.perfect) w.push(['パーフェクト', 6]);
    if (!isToday && !((x.steps || 0) >= 4000 || x.workouts || x.mornings)) w.push(['運動なし', -5]);
    if (x.eatOut) w.push([`外食 ${x.eatOut}回`, -4 * x.eatOut]);
    return w;
  };
  for (const x of tl) {
    if (prev) { const gap = Math.round((at(x.date) - at(prev)) / day) - 1; if (gap > 0) g = cl(g - Math.min(24, 12 * gap)); }
    const isToday = x.date === state.today; const w = step(x, isToday);
    if (isToday) { before = g; why = w; }
    g = cl(g + w.reduce((a, b) => a + b[1], 0)); prev = x.date;
  }
  if (prev !== state.today) { const gap = prev ? Math.round((at(state.today) - at(prev)) / day) - 1 : 0; if (gap > 0) g = cl(g - Math.min(24, 12 * gap)); before = g; why = [['朝の目減り', -10]]; if (gap > 0) why.unshift([`記録のない日 ${gap}日`, -Math.min(24, 12 * gap)]); g = cl(g - 10); }
  const mood = g >= 75 ? '絶好調' : g >= 50 ? '元気' : g >= 25 ? 'ちょっと元気がない' : 'ぐったり';
  return { g, diff: g - before, why, mood };
}
const PHASES = {
  night: { sky: ['#050916', '#0d1a35', '#1d3049'], m: ['#18263f', '#111c30', '#0b1523'], ground: '#07120e', trunk: '#2b211a', leaf: ['#1c6451', '#2c8566', '#5fc095'], stars: 46, glow: '#dfe9ff' },
  dawn: { sky: ['#2a2b57', '#c66f8c', '#f8cb93'], m: ['#75678f', '#4a426b', '#2b2a47'], ground: '#121a1a', trunk: '#2b2019', leaf: ['#2c7659', '#4d9a6b', '#a3d28b'], stars: 10, glow: '#ffe2b0' },
  day: { sky: ['#3d8cbd', '#9ccfdb', '#eef0d5'], m: ['#8fb6c4', '#5e8f9b', '#3a6b69'], ground: '#17352a', trunk: '#3a2a1e', leaf: ['#2d8753', '#57ad61', '#abd97a'], stars: 0, glow: '#fff6cf' },
  dusk: { sky: ['#221e4b', '#a54c7a', '#f39c5c'], m: ['#5f4b7c', '#3e345f', '#241f3e'], ground: '#0f1619', trunk: '#251a16', leaf: ['#296c57', '#468d65', '#d3b36b'], stars: 14, glow: '#ffd9a0' },
};
const phaseNow = () => { const q = new URLSearchParams(location.search).get('sky'); if (PHASES[q]) return q; const h = hourNow(); return h >= 5 && h < 7 ? 'dawn' : h >= 7 && h < 16 ? 'day' : h >= 16 && h < 19 ? 'dusk' : 'night'; };
// 風景：時刻で空が変わる。エネルギーは空の光、今日のクエストは蛍と葉の茂り、パーフェクトの日は花、レベルは木の大きさ
function sceneSvg() {
  const id = `sc${sceneN += 1}`; const ph = phaseNow(); const P = PHASES[ph];
  const lv = state.character.level; const e = state.day.energy; const en = (e ?? 35) / 100;
  const R = rng(11); const S2 = rng(97);
  const W = 400; const H = 300;
  const gy = (x) => 238 - 12 * Math.exp(-((x - 150) ** 2) / 9000) + 3 * Math.sin(x / 37) + 2 * Math.sin(x / 11);
  const ridge = (seed, base, amp) => { const r = rng(seed); const a = r() * 6; const b = r() * 6; let d = `M0 ${H}L0 ${base}`; for (let x = 0; x <= W; x += 10) d += `L${x} ${(base - amp * (0.55 * Math.sin(x / 61 + a) + 0.3 * Math.sin(x / 23 + b) + 0.25 * (r() - 0.5)) - amp * 0.5).toFixed(1)}`; return `${d}L${W} ${H}Z`; };
  // 木
  const depth = Math.max(1, Math.min(7, 1 + Math.floor(lv / 2))); const len0 = Math.min(40, 16 + lv * 2.2);
  const segs = []; const tips = [];
  (function grow(x, y, a, len, d, w) {
    const x2 = x + Math.sin(a) * len; const y2 = y - Math.cos(a) * len; const bend = (R() - 0.5) * len * 0.34;
    segs.push(`<path d="M${x.toFixed(1)} ${y.toFixed(1)}Q${((x + x2) / 2 + Math.cos(a) * bend).toFixed(1)} ${((y + y2) / 2 + Math.sin(a) * bend).toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}" stroke-width="${w.toFixed(1)}"/>`);
    if (d <= 0) { tips.push([x2, y2]); return; }
    const n = d > 1 && R() < 0.22 ? 3 : 2;
    for (let i = 0; i < n; i += 1) { const side = n === 3 ? i - 1 : (i ? 1 : -1); grow(x2, y2, a + side * (0.3 + R() * 0.34) + (R() - 0.5) * 0.14, len * (0.66 + R() * 0.14), d - 1, Math.max(0.8, w * 0.64)); }
  })(150, gy(150) + 2, (R() - 0.5) * 0.12, len0, depth, 2.4 + depth * 0.95);
  const done = state.day.doneCount; const vg = vital().g; const lush = 0.45 + 0.55 * (vg / 100);
  const lr = depth >= 6 ? 5 : depth >= 4 ? 6.5 : 8;
  const leaves = tips.map(([x, y]) => [0, 1, 2].map((k) => `<circle cx="${(x + (R() - 0.5) * lr * 1.6).toFixed(1)}" cy="${(y + (R() - 0.5) * lr * 1.3 - 1).toFixed(1)}" r="${(lr * (0.6 + R() * 0.6)).toFixed(1)}" fill="${P.leaf[k]}" opacity="${(0.55 + R() * 0.4).toFixed(2)}"/>`).join('')).join('');
  const perfects = state.character.counters?.perfectDays ?? state.timeline.filter((x) => x.perfect).length;
  const blossoms = tips.slice().sort(() => R() - 0.5).slice(0, Math.min(perfects, tips.length)).map(([x, y]) => `<circle cx="${(x + (R() - 0.5) * 6).toFixed(1)}" cy="${(y + (R() - 0.5) * 6).toFixed(1)}" r="1.7"/>`).join('');
  // 空
  const stars = Array.from({ length: P.stars }, () => `<circle class="tw" cx="${(S2() * W).toFixed(0)}" cy="${(S2() * 150).toFixed(0)}" r="${(0.4 + S2() * 0.9).toFixed(1)}" style="animation-delay:${(S2() * 5).toFixed(1)}s"/>`).join('');
  const h = hourNow(); const t = ph === 'night' ? ((h + 24 - 19) % 24) / 10 : (h - 5) / 14;
  const cx = 60 + t * 300; const cy = 96 - Math.sin(Math.min(1, Math.max(0, t)) * Math.PI) * 58;
  const orb = ph === 'night' ? `<circle cx="${cx}" cy="${cy}" r="${60 + en * 40}" fill="url(#${id}g)" opacity="${0.25 + en * 0.5}"/><circle cx="${cx}" cy="${cy}" r="11" fill="#f4f1e4"/><circle cx="${cx + 5}" cy="${cy - 3}" r="10" fill="${P.sky[0]}" opacity=".92"/>`
    : `<circle cx="${cx}" cy="${cy}" r="${70 + en * 60}" fill="url(#${id}g)" opacity="${0.35 + en * 0.6}"/><circle cx="${cx}" cy="${cy}" r="${9 + en * 5}" fill="${P.glow}"/>`;
  const aurora = ph === 'night' || ph === 'dusk' ? `<g filter="url(#${id}b)" opacity="${(e == null ? 0.12 : 0.15 + en * 0.75).toFixed(2)}" class="aurora"><path d="M-20 92C60 40 120 120 200 70S330 30 430 84" stroke="#5fe0b0" stroke-width="${10 + en * 16}"/><path d="M-20 70C80 96 150 30 230 58S340 100 430 50" stroke="#8f9cff" stroke-width="${6 + en * 12}" opacity=".7"/></g>` : `<g opacity="${(0.1 + en * 0.35).toFixed(2)}" class="rays">${[-0.5, -0.15, 0.2, 0.55].map((a) => `<path d="M${cx} ${cy}L${cx + Math.sin(a) * 420 - 26} ${cy + Math.cos(a) * 420}L${cx + Math.sin(a) * 420 + 26} ${cy + Math.cos(a) * 420}Z" fill="${P.glow}"/>`).join('')}</g>`;
  // 地面
  let ground = `M0 ${H}L0 ${gy(0).toFixed(1)}`; for (let x = 0; x <= W; x += 8) ground += `L${x} ${gy(x).toFixed(1)}`; ground += `L${W} ${H}Z`;
  const grass = Array.from({ length: 70 }, () => { const x = S2() * W; const y = gy(x) + 1; const hgt = 4 + S2() * 8; const lean = (S2() - 0.5) * 6; return `<path d="M${x.toFixed(1)} ${y.toFixed(1)}q${(lean / 2).toFixed(1)} ${(-hgt / 2).toFixed(1)} ${lean.toFixed(1)} ${(-hgt).toFixed(1)}"/>`; }).join('');
  const FL = ['#fff0c2', '#ffc9d6', '#cfe3ff', '#ffe08a'];
  const flowers = Array.from({ length: Math.min(perfects, 18) }, (_, i) => { const x = 20 + S2() * 360; const y = gy(x) + 4 + S2() * 26; return `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${(1.4 + S2()).toFixed(1)}" fill="${FL[i % 4]}"/>`; }).join('');
  const flies = Array.from({ length: Math.min(18, done * 2 + (ph === 'day' ? 0 : 2)) }, () => `<circle class="ff" cx="${(40 + S2() * 320).toFixed(0)}" cy="${(120 + S2() * 120).toFixed(0)}" r="1.6" style="animation-delay:${(-S2() * 9).toFixed(1)}s;animation-duration:${(7 + S2() * 6).toFixed(1)}s"/>`).join('');
  // 主人公：エネルギーが高い日は両手を上げ、夜や低い日は焚き火のそばに座る。金のマフラーが目印
  const px = 232; const py = gy(px) + 1; const dark = ph === 'day' ? '#0f2019' : '#04080a';
  const pose = vg >= 75 ? 'cheer' : vg >= 50 ? 'stand' : vg >= 25 ? 'sit' : 'down';
  const scarf = (x, y) => `<path class="scarf" d="M${x} ${y}q-6 -1.5 -10 1.5q-3 2 -7 .5" stroke="#f3c05b" stroke-width="2.2"/>`;
  const body = pose === 'down'
    ? `<path d="M-12 -2.5L6 -2.5" stroke-width="6"/><path d="M6 -2L15 -1.5" stroke-width="3.6"/><circle cx="-16.5" cy="-3.4" r="3.7" fill="${dark}" stroke="none"/><path class="scarf" d="M-12 -1q-3 2 -8 1" stroke="#f3c05b" stroke-width="2.2"/>`
    : pose === 'sit'
    ? `<path d="M-2 -2L0 -14" stroke-width="6.4"/><path d="M-2 -2L6 -6L9 0" stroke-width="3.6"/><path d="M0 -11L7 -7" stroke-width="2.8"/><circle cx="1" cy="-19.6" r="3.7" fill="${dark}" stroke="none"/>${scarf(0, -15)}`
    : `<path d="M-2.5 0L-1 -13M3 0L1 -13" stroke-width="3.6"/><path d="M0 -13L0 -25" stroke-width="6.4"/><circle cx="0" cy="-30.6" r="3.7" fill="${dark}" stroke="none"/>${pose === 'cheer' ? '<path d="M0 -23L-7.5 -34M0 -23L7.5 -34" stroke-width="2.8"/>' : '<path d="M0 -23L-4 -14M0 -23L6 -17" stroke-width="2.8"/><path d="M7 0L6.4 -31" stroke-width="1.3"/>'}${scarf(0, -26)}`;
  const fire = pose === 'sit' ? `<g transform="translate(17 0)"><circle r="30" cy="-6" fill="url(#${id}h)" stroke="none"/><path d="M-5 0L5 -2M-5 -2L5 0" stroke="#3a2a1e" stroke-width="2"/><path class="flame" d="M0 -1C-5 -6 -1 -9 0 -15C2 -9 5 -7 0 -1Z" fill="#ffb347" stroke="none"/><path class="flame f2" d="M0 -1C-2.5 -4 -.5 -6 0 -9C1 -6 2.5 -4.5 0 -1Z" fill="#fff1c2" stroke="none"/></g>` : '';
  const figure = `<g class="me-fig ${pose}" transform="translate(${px} ${py.toFixed(1)})" stroke="${dark}">${fire}${body}</g>`;
  return `<svg class="scenery ${ph}" viewBox="0 0 ${W} ${H}" preserveAspectRatio="xMidYMax slice" role="img" aria-label="今日の風景">
    <defs><linearGradient id="${id}s" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${P.sky[0]}"/><stop offset=".55" stop-color="${P.sky[1]}"/><stop offset=".85" stop-color="${P.sky[2]}"/></linearGradient>
      <radialGradient id="${id}g"><stop offset="0" stop-color="${P.glow}" stop-opacity=".9"/><stop offset="1" stop-color="${P.glow}" stop-opacity="0"/></radialGradient>
      <linearGradient id="${id}f" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${P.ground}" stop-opacity="0"/><stop offset="1" stop-color="#0a1411"/></linearGradient>
      <radialGradient id="${id}h"><stop offset="0" stop-color="#ffb347" stop-opacity=".55"/><stop offset="1" stop-color="#ffb347" stop-opacity="0"/></radialGradient><filter id="${id}b" x="-20%" y="-80%" width="140%" height="260%"><feGaussianBlur stdDeviation="9"/></filter><filter id="${id}m"><feGaussianBlur stdDeviation="7"/></filter><filter id="${id}l" x="-200%" y="-200%" width="500%" height="500%"><feGaussianBlur stdDeviation="1.6" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter></defs>
    <rect width="${W}" height="${H}" fill="url(#${id}s)" stroke="none"/><g class="stars">${stars}</g>${aurora}${orb}
    <path d="${ridge(3, 176, 46)}" fill="${P.m[0]}" stroke="none"/><path d="${ridge(8, 198, 34)}" fill="${P.m[1]}" stroke="none"/>
    <ellipse class="mist" cx="210" cy="206" rx="230" ry="10" fill="#fff" opacity=".13" filter="url(#${id}m)" stroke="none"/>
    <path d="${ridge(15, 222, 22)}" fill="${P.m[2]}" stroke="none"/>
    <path d="${ground}" fill="${P.ground}" stroke="none"/><g class="grass" stroke="${P.leaf[1]}">${grass}</g><g stroke="none" filter="url(#${id}l)">${flowers}</g>
    <g class="tree-g"><g class="wood" stroke="${P.trunk}">${segs.join('')}</g><g class="foliage" stroke="none" style="opacity:${lush.toFixed(2)}">${leaves}</g><g class="blossoms" filter="url(#${id}l)">${blossoms}</g></g>
    ${figure}<g class="flies" filter="url(#${id}l)">${flies}</g><rect y="${H - 70}" width="${W}" height="70" fill="url(#${id}f)" stroke="none"/></svg>`;
}

// ── 調子がいい日の傾向：記録から「体感エネルギーが高い日の共通点」を出す ──
let insCache = null;
function insights() {
  if (insCache && insCache.src === state.timeline) return insCache;
  const tl = state.timeline; const byDate = new Map(tl.map((x) => [x.date, x]));
  const steps = tl.map((x) => x.steps).filter(Boolean).sort((a, b) => a - b);
  const stepMed = steps.length ? Math.round(steps[Math.floor(steps.length / 2)] / 100) * 100 : 0;
  const defs = [
    { id: 'sleep', cat: 'sleep', a: '7時間以上寝た日', b: '7時間未満の日', has: (x) => x.sleep != null, on: (x) => x.sleep >= 7 },
    { id: 'morning', cat: 'morning', a: '朝イチの負荷をした日', b: 'しなかった日', on: (x) => x.mornings > 0 },
    { id: 'salt', cat: 'salt', a: '塩を8g以上とった日', b: '8g未満の日', on: (x) => x.salt >= 8 },
    { id: 'walk', cat: 'move', a: stepMed ? `${stepMed.toLocaleString()}歩以上歩いた日` : 'よく歩いた日', b: 'それより少ない日', has: (x) => x.steps > 0, on: (x) => x.steps >= stepMed },
    { id: 'breath', cat: 'breath', a: '呼吸・瞑想をした日', b: 'しなかった日', on: (x) => x.breathMin > 0 },
    { id: 'cook', cat: 'cook', a: '自炊した日', b: 'しなかった日', on: (x) => x.cooks > 0 },
    { id: 'read', cat: 'read', a: '本を読んだ日', b: '読まなかった日', on: (x) => x.pages > 0 },
    { id: 'night', cat: 'night', a: '夜の引き算をした翌日', b: 'しなかった翌日', on: (x) => x.nights > 0, next: true },
    { id: 'diary', cat: 'diary', a: '内省を書いた翌日', b: '書かなかった翌日', on: (x) => !!x.diary, next: true },
  ];
  const avg = (a) => a.reduce((p, q) => p + q, 0) / a.length;
  const list = defs.map((df) => {
    const A = []; const B = [];
    for (const x of tl) {
      if (df.has && !df.has(x)) continue;
      const y = (df.next ? byDate.get(shiftDate(x.date, 1)) : x)?.mood;
      if (y == null) continue;
      (df.on(x) ? A : B).push(y);
    }
    const unlocked = A.length >= 3 && B.length >= 3;
    return { ...df, nA: A.length, nB: B.length, unlocked, need: Math.max(0, 3 - A.length) + Math.max(0, 3 - B.length), avgA: A.length ? avg(A) : null, avgB: B.length ? avg(B) : null, diff: unlocked ? avg(A) - avg(B) : 0 };
  });
  const days = tl.filter((x) => (x.entries ?? 1) > 0 || x.energy != null).length;
  const diaryDays = tl.filter((x) => x.diary).length;
  const unlocked = list.filter((i) => i.unlocked).length;
  const score = Math.min(100, Math.round(40 * Math.min(1, days / 30) + 40 * (unlocked / list.length) + 20 * Math.min(1, diaryDays / 14)));
  const label = score >= 80 ? 'ほぼ分かった' : score >= 60 ? 'だいぶ分かった' : score >= 40 ? '半分ほど分かった' : score >= 20 ? '少し分かった' : 'まだこれから';
  const nextUp = list.filter((i) => !i.unlocked).sort((p, q) => p.need - q.need)[0] || null;
  insCache = { src: tl, list, days, diaryDays, unlocked, score, label, nextUp };
  return insCache;
}
const insTitle = (i) => (i.diff >= 0.3 ? `${i.a}は、体感が高い` : i.diff <= -0.3 ? `${i.a}は、体感が低い` : `${i.a}も${i.b}も、体感はほぼ同じ`);

// ひとこと：自分の傾向 → 今朝の作戦 → 次に分かること の順
function voice() {
  if (viewDate !== state.today) return null;
  const ins = insights(); const done = doneCats(); const d = state.day;
  const tip = ins.list.filter((i) => i.unlocked && i.diff >= 0.3 && !i.next && !done[i.cat]).sort((p, q) => q.diff - p.diff)[0];
  if (tip) return { k: 'あなたの傾向', t: `${tip.a}は、体感エネルギーが平均 +${tip.diff.toFixed(1)}。今日はまだです。`, cat: tip.cat };
  if (d.energy != null && d.energy >= 80) return { k: '今日の状態', t: `エネルギー ${d.energy}。ハイエネルギーの日です。何がよかったかを夜の内省に1行書いてください。`, go: 'reflect' };
  if (state.morning?.message) return { k: '今朝の作戦', t: state.morning.message };
  const y = state.timeline.find((x) => x.date === shiftDate(state.today, -1));
  if (ins.nextUp && ins.days >= 1) return { k: `理解度 ${ins.score}%`, t: `あと${ins.nextUp.need}日ぶんの記録で「${ins.nextUp.a}」と体感の関係が分かります。睡眠と体感（1〜5）を毎日入れると早く分かります。`, cat: 'sleep' };
  if (y?.energy != null) return { k: '昨日', t: `昨日のエネルギーは ${y.energy}。今日は朝の小さな負荷から始めてください。` };
  return { k: 'はじめまして', t: '記録がたまると、調子がいい日に共通することが分かります。まず睡眠と体感エネルギーを入れてください。', cat: 'sleep' };
}

function renderHero() {
  const ch = state.character; const d = state.day; const e = d.energy;
  const h = hourNow();
  const hello = h < 4 ? 'こんばんは' : h < 11 ? 'おはようございます' : h < 18 ? 'こんにちは' : 'こんばんは';
  const isToday = viewDate === state.today;
  const parts = (d.energyParts || []).filter((p) => p.v != null);
  const v = voice();
  $('#hero').innerHTML = `<div class="scene-wrap"><button class="scene" data-go="me" aria-label="自分の木を見る">${sceneSvg()}</button>
      <div class="scene-top">${faceHtml('sm')}<span class="hello"><i>${esc(ch.name)}・${insights().days}日目</i>${isToday ? `${hello}、${esc(ch.name)}` : `${fmtDate(viewDate)}の記録`}</span>${(() => { const st = streak(); return `<span class="lv streak-pill ${st.todayDone ? 'on' : ''}">${FLAME}<b id="lvNum">${st.n}</b>日${st.freeze ? `<em>休み札 ${st.freeze}</em>` : ''}</span>`; })()}</div>
      <button class="e-read" data-cat="sleep" aria-label="睡眠と体感を記録"><b id="energyNum" class="${e == null ? 'none' : e >= 80 ? 'hi' : ''}">${e ?? '?'}</b><span><i>今日のエネルギー</i><em>${e == null ? '睡眠と体感を入れると出ます' : e >= 80 ? 'ハイエネルギー' : `80まで あと${80 - e}`}</em></span></button>
      ${(d.photos || []).length ? `<span class="polaroid"><img data-src="${photoUrl(viewDate, d.photos[0].id)}" alt="" data-view="${d.photos[0].id}"></span>` : (isToday ? `<button class="polaroid empty" data-act="photo" aria-label="今日の一枚を残す">${CAM}<i>今日の一枚</i></button>` : '')}
    </div>
    ${isToday ? (() => { const vt = vital(); return `<div class="vital ${vt.g < 25 ? 'low' : ''}" data-act="vital" role="button" aria-label="元気の内訳を見る"><div class="vital-h"><b>元気</b><span class="vital-n">${vt.g}</span><span class="vital-m">${vt.mood}</span><span class="vital-d ${vt.diff < 0 ? 'dn' : 'up'}">今日 ${vt.diff >= 0 ? '+' : '−'}${Math.abs(vt.diff)}</span></div><div class="vital-bar"><i style="width:${vt.g}%"></i></div><div class="vital-rule">ミッションをやると上がり、放っておくと下がります</div><div class="vital-w">${vt.why.map(([t, n]) => `<span class="${n < 0 ? 'dn' : 'up'}">${esc(t)} ${n >= 0 ? '+' : '−'}${Math.abs(n)}</span>`).join('')}</div></div>`; })() : ''}
    <div class="eparts">${parts.map((p) => `<span>${esc(p.name)} <b>${p.v}</b></span>`).join('') || `<span>${esc(ch.purpose || 'ハイエネルギーで生きる')}</span>`}${ch.energyStreak > 1 ? `<span class="gold">ハイエネルギー ${ch.energyStreak}日連続</span>` : ''}</div>
    ${v ? `<button class="voice" ${v.cat ? `data-cat="${v.cat}"` : v.go ? `data-go="${v.go}"` : 'data-go="me"'}><span class="vk">${esc(v.k)}</span><span class="vt">${esc(v.t)}</span></button>` : ''}
    <div class="hero-stats">${STAT_KEYS.map((k) => { const s = state.stats[k]; return `<div class="stat" id="stat-${k}"><div class="stat-name"><i style="background:${STAT_COLOR[k]}"></i>${esc(s.name)}<b>Lv ${s.lv}</b></div><div class="thin"><i style="width:${pct(s.cur / s.next)};background:${STAT_COLOR[k]}"></i></div><div class="stat-xp">${s.cur} / ${s.next}</div></div>`; }).join('')}</div>`;
}

// 次の一手：1つだけ
// 次にやること：やることは常に1つだけ見せる。「あとにする」で次の候補へ
var skipped = new Set(); var lastVital = null;
function vitalFx() {
  const vt = vital(); const bar = $('.vital-bar i'); const num = $('.vital-n');
  if (bar && lastVital != null && vt.g !== lastVital && viewDate === state.today) {
    const from = lastVital; bar.style.transition = 'none'; bar.style.width = `${from}%`;
    requestAnimationFrame(() => requestAnimationFrame(() => { bar.style.transition = ''; bar.style.width = `${vt.g}%`; }));
    if (vt.g > from) { say(SAY[Math.floor(Math.random() * SAY.length)]); num.classList.add('bump'); const pop = document.createElement('span'); pop.className = 'vital-pop'; pop.textContent = `+${vt.g - from}`; $('.vital-h').append(pop); setTimeout(() => pop.remove(), 1400); $('.me-fig')?.classList.add('joy'); }
  }
  lastVital = vt.g;
}
function renderNext() {
  const el = $('#nextAction');
  if (viewDate !== state.today) { el.hidden = true; return; }
  el.hidden = false;
  const d = state.day; const m = d.metrics; const done = doneCats(); const h = hourNow();
  const q = (id) => !(d.dailies.find((x) => x.id === id) || { done: true }).done;
  const saltNeed = h < 11 ? 1 : h < 16 ? 2 : 3;
  const C = (id) => CATS.find((c) => c.id === id);
  const mk = (ok, id, t, s, act = 'cat', btn = '入れる', send = '') => (ok ? { cat: id, color: C(id)?.color || 'var(--sun)', t, s, act, btn, send } : null);
  const list = [
    !state.loginClaimed ? { cat: 'chest', color: 'var(--sun)', t: '今日の宝箱を開ける', s: '1日1つ開けられます。7日目はいい報酬が出ます', act: 'chest', btn: '開ける' } : null,
    mk(q('morning') && h < 12, 'morning', '朝のうちに小さな負荷を1つ', '外を歩く・冷水シャワー・億劫なことを1分', 'cat', 'やった'),
    mk(!done.sleep && h < 14, 'sleep', '睡眠と体感を入れる', '今日のエネルギーが出ます', 'cat', '入れる'),
    mk(q('salt') && m.saltTimes < saltNeed, 'salt', '白湯に塩3gを入れて飲む', `${m.saltTimes + 1}回目・今日は ${m.saltG} / ${state.saltTarget}g`, 'cat', 'やった', '白湯 塩3g'),
    mk(!done.food && h >= 10, 'food', '食べたものを記録する', 'だいたいで構いません', 'cat', '入れる'),
    mk(false, 'move', '外を歩く', `あと ${Math.max(0, (d.stepsTarget || 6000) - m.steps).toLocaleString()} 歩。早歩き20分でも達成です`, 'cat', '入れる'),
    mk(q('breath'), 'breath', '5分、呼吸法をする', '5秒吸って5秒吐きます', 'cat', 'やった', '呼吸法 5分'),
    mk(q('read'), 'read', '本を1ページ読む', '1ページで達成です', 'cat', 'やった', '読書 1ページ'),
    mk(q('cook') && h >= 17, 'cook', '1食つくる', '質の良い素材で', 'cat', '入れる'),
    mk(q('night') && h >= 20, 'night', '部屋を暗くして、スマホを手元から離す', 'ロウソク1本くらいの明るさにします', 'cat', 'やった', '照明を落とした。スマホを離した'),
    mk(!state.day.review?.submittedAt && h >= 19, 'diary', '今日を1行だけ振り返る', '問いに1行で答えます', 'reflect', '書く'),
    mk(!done.photo, 'photo', '今日の一枚を残す', '食事でも景色でも', 'photo', '撮る'),
  ].filter(Boolean);
  let rest = list.filter((x) => !skipped.has(x.cat)); if (!rest.length && list.length) { skipped.clear(); rest = list; }
  const p = rest[0];
  const dots = `<span class="now-dots">${d.dailies.map((x) => `<i class="${x.done ? 'on' : ''}"></i>`).join('')}</span>`;
  const block = h < 4 ? '夜' : h < 11 ? '朝' : h < 17 ? '昼' : '夜'; const stk = streak();
  const back = !stk.todayDone && stk.n === 0 && stk.lost > 0 ? '<div class="now-back">おかえりなさい</div>' : '';
  const head = `<div class="now-k">${block} ${d.doneCount} / ${d.dailies.length}${dots}</div>${back}`;
  if (!p) { el.innerHTML = `${head}<div class="now-t">今日のミッションは全部終わりました</div><div class="now-s">おつかれさまでした</div>`; return; }
  const quest = d.dailies.some((x) => (QUEST_CAT[x.id] || x.id) === p.cat && !x.done);
  el.innerHTML = `${head}<div class="now-ic">${tileHtml(p.cat === 'chest' ? 'main' : p.cat, p.color)}</div><div class="now-t">${esc(p.t)}</div><div class="now-s">${esc(p.s)}</div>
    <button class="btn gold now-go" ${p.send ? `data-send="${esc(p.send)}"` : `data-next="${p.act}" data-cat="${p.cat}"`}><span>${p.btn}</span>${quest ? '<small>元気 +3</small>' : ''}</button>${rest.length > 1 ? `<button class="link-btn now-skip" data-act="skip" data-skip="${p.cat}">あとにする</button>` : ''}`;
}

const QUEST_CAT = { morning: 'morning', walk: 'move', salt: 'salt', read: 'read', breath: 'breath', reflect: 'diary', cook: 'cook', night: 'night', checkin: 'sleep', protein: 'food', move: 'move', expense: 'money' };
const QUEST_SHORT = { morning: '朝の負荷', walk: '歩く', salt: '水と塩', read: '読書', breath: '呼吸・瞑想', reflect: '内省', cook: '自炊', night: '夜の引き算' };
function questRing(q) {
  const r = 20; const c = 2 * Math.PI * r; const cat = CATS.find((x) => x.id === QUEST_CAT[q.id]);
  return `<svg class="ring-s" viewBox="0 0 48 48"><circle class="bg" cx="24" cy="24" r="${r}"/><circle class="fg" cx="24" cy="24" r="${r}" stroke="${cat?.color || 'var(--sun)'}" stroke-dasharray="${c}" stroke-dashoffset="${c * (1 - (q.done ? 1 : q.progress || 0))}" transform="rotate(-90 24 24)"/>
    ${q.done ? '<circle class="dot" cx="24" cy="24" r="17"/><path class="ck" d="M17 24.5l5 5 9.5-10.5"/>' : `<svg x="14" y="14" width="20" height="20" viewBox="0 0 24 24" class="qi">${IC[QUEST_CAT[q.id]] || IC.main}</svg>`}</svg>`;
}
function renderQuests() {
  const d = state.day; const w = state.week; const th = Math.max(1, d.dailies.length - 2);
  const left = Math.max(0, th - d.doneCount);
  $('#questPanel').innerHTML = `<div class="card-head"><h2>今日のクエスト</h2>${d.perfect ? '<span class="badge gold">パーフェクト</span>' : `<span class="sub">${d.doneCount} / ${d.dailies.length}・押すと記録できます</span>`}</div>
    <div class="quests">${d.dailies.map((q) => `<button class="quest ${q.done ? 'done' : ''}" id="q-${q.id}" data-quest="${q.id}">${questRing(q)}<b>${esc(QUEST_SHORT[q.id] || q.title)}</b></button>`).join('')}</div>`;
}

function renderMain() {
  const m = state.day.main; const statName = (k) => state.stats[k]?.name || '';
  const el = $('#mainCard');
  if (m) {
    const why = state.morning?.main && state.morning.main.title === m.title ? state.morning.main.why : '';
    el.innerHTML = `<div class="card-head"><h2>メインクエスト</h2><span class="sub">${esc(statName(m.stat))} +40 XP${m.suggested ? '・提案から' : ''}</span></div>
      <button class="mq ${m.done ? 'done' : ''}" data-act="mq-toggle"><span class="cb"></span><span class="mq-title">${esc(m.title)}</span></button>${why ? `<p class="note">${esc(why)}</p>` : ''}
      <div class="row-end"><button class="link-btn" data-act="mq-clear">別のにする</button></div>`;
    return;
  }
  el.innerHTML = `<div class="card-head"><h2>メインクエスト</h2><span class="sub">今日いちばん大事なこと・+40 XP</span></div>
    <div class="inline-form"><input class="in" id="mqInput" placeholder="例：週末の作り置きを済ませる"><select class="in" id="mqStat"><option value="life">生活力</option><option value="body">体力</option><option value="mind">知力</option></select><button class="btn" data-act="mq-set">決める</button></div>
    ${state.carryMain ? `<button class="link-btn" data-act="mq-carry">昨日の持ち越し「${esc(state.carryMain.title)}」にする</button>` : ''}`;
}

// やること（タスク）
function taskDue(t) {
  if (!t.due) return { cls: '', label: '' };
  if (t.due < state.today) { const n = Math.round((Date.parse(state.today) - Date.parse(t.due)) / 86400000); return { cls: 'over', label: `${n}日超過` }; }
  if (t.due === state.today) return { cls: 'today', label: '今日' };
  const x = new Date(`${t.due}T12:00:00+09:00`); return { cls: '', label: `${x.getMonth() + 1}/${x.getDate()}` };
}
const taskRow = (t) => { const du = taskDue(t); const done = t.status === 'done'; return `<div class="task ${done ? 'done' : ''}"><button class="cb" data-task-toggle="${t.id}" data-to="${done ? 'todo' : 'done'}" aria-label="${done ? '戻す' : '完了'}"></button><span class="tt">${esc(t.title)}</span>${du.label && !done ? `<span class="due ${du.cls}">${du.label}</span>` : ''}<button class="x" data-task-del="${t.id}" aria-label="消す">${X_ICON}</button></div>`; };
function renderTaskPanel() {
  const open = (state.tasks || []).filter((t) => t.status !== 'done');
  const over = open.filter((t) => t.due && t.due < state.today).length;
  $('#taskPanel').innerHTML = `<div class="card-head"><h2>やること</h2><span class="sub">${open.length ? `${open.length}件${over ? `・期限切れ ${over}` : ''}` : ''}</span>${open.length > 5 ? '<button class="link-btn" data-go="tasks">すべて</button>' : ''}</div>
    ${open.slice(0, 5).map(taskRow).join('')}
    <input class="in ghost" id="taskIn" placeholder="＋ やることを足す（Enter）" enterkeyhint="done">`;
}
function renderTasks() {
  const ts = state.tasks || []; const open = ts.filter((t) => t.status !== 'done');
  const g = [['期限切れ', open.filter((t) => t.due && t.due < state.today)], ['今日', open.filter((t) => t.due === state.today)], ['これから', open.filter((t) => t.due && t.due > state.today)], ['いつでも', open.filter((t) => !t.due)]];
  const done = ts.filter((t) => t.status === 'done').slice(-20).reverse();
  $('#taskView').innerHTML = `<article class="card"><div class="inline-form"><input class="in" id="ntTitle" placeholder="やることを書く" enterkeyhint="done"><input class="in" id="ntDue" type="date"><button class="btn primary" data-act="nt-save">足す</button></div></article>
    ${g.filter(([, l]) => l.length).map(([n, l]) => `<article class="card"><div class="card-head"><h2>${n}</h2><span class="sub">${l.length}件</span></div>${l.map(taskRow).join('')}</article>`).join('') || '<article class="card empty">やることはありません。内省の「明日の一手」からも作れます</article>'}
    ${done.length ? `<details class="card fold"><summary>終わったこと<span class="sub">${done.length}件</span></summary>${done.map(taskRow).join('')}</details>` : ''}`;
}

// 今日の提案（朝のブリーフィング＋今からの提案）
function renderCoach() {
  const el = $('#coachCard'); const m = state.morning; const isToday = viewDate === state.today;
  if (!isToday && !m) { el.hidden = true; return; }
  el.hidden = false;
  const pg = state.program || {};
  const plan = (p, label) => (p && p.steps?.length ? `<div class="adv-sec"><b>${label}　${esc(p.title)}</b><ul>${p.steps.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>` : '');
  let brief = '';
  if (state.morningRunning) brief = '<p class="wait">今日の予定と昨日の結果を読んでいます</p>';
  else if (m) {
    const sched = m.schedule?.length ? `<ul class="sched">${m.schedule.map((s) => { const mm = s.match(/^(\d{1,2}:\d{2})\s*(.*)$/); return `<li><span>${esc(mm ? mm[1] : '終日')}</span>${esc(mm ? mm[2] : s)}</li>`; }).join('')}</ul>` : '';
    brief = `<p class="brief-msg">${esc(m.message)}</p>${sched}${plan(m.move, '運動')}${plan(m.food, '食事')}${m.focus?.length ? `<p class="note">優先するクエスト　<b>${m.focus.map(esc).join('・')}</b></p>` : ''}`;
  } else if (isToday) brief = `<p class="note">毎朝 ${state.schedule.morning} に、予定と昨日の結果から今日の作戦を立てます。${state.ai.enabled ? '<button class="link-btn" data-act="morning">今すぐ作る</button>' : ''}</p>`;
  let adv = '';
  if (isToday) {
    const r = adviceRules(); const ai = state.advice;
    const item = (x, cat) => `<li><div><b>${esc(x.t)}</b><span>${esc(x.s)}</span></div><button class="chip" data-cat="${cat}">記録</button></li>`;
    const rows = [...r.move.slice(0, 2).map((x) => item(x, /呼吸/.test(x.tmpl) ? 'breath' : /朝散歩/.test(x.tmpl) ? 'morning' : 'move')), ...r.food.slice(0, 2).map((x) => item(x, x.tmpl.startsWith('白湯') ? 'salt' : 'food'))];
    const aiBlock = state.adviceRunning ? '<p class="wait">今日の記録と予定を読んで、提案を考えています</p>'
      : ai ? `<div class="adv-ai"><div class="label">提案・${hhmm(ai.at)}</div>${ai.one ? `<p class="brief-msg">${esc(ai.one)}</p>` : ''}
        ${ai.food ? `<div class="adv-sec"><b>食事　${esc(ai.food.title)}</b><ul>${ai.food.menu.map((x) => `<li>${esc(x)}</li>`).join('')}</ul><span>${esc(ai.food.why)}</span></div>` : ''}
        ${ai.move ? `<div class="adv-sec"><b>運動　${esc(ai.move.title)}</b><ul>${ai.move.steps.map((x) => `<li>${esc(x)}</li>`).join('')}</ul><span>${esc(ai.move.why)}</span></div>` : ''}</div>` : '';
    adv = `<div class="label mt">今からできること</div><ul class="adv">${rows.join('') || '<li><div><b>今日やることは残っていません</b><span>寝る前に呼吸法をすれば終わりです</span></div></li>'}</ul>${aiBlock}
      ${state.ai.enabled && !offline && !state.adviceRunning ? `<div class="row-end"><button class="link-btn" data-act="advice">${ai ? '提案を作り直す' : 'くわしい提案を見る'}</button></div>` : ''}`;
  }
  el.innerHTML = `<div class="card-head"><h2>今日の提案</h2><span class="sub">${pg.theme ? `第${pg.week}週・${esc(pg.theme.replace(/^WEEK\d+\s*/, ''))}` : ''}</span></div>
    ${pg.tip ? `<p class="theme">${esc(pg.tip)}</p>` : ''}${brief}${adv}`;
}

function renderFood() {
  const m = state.day.metrics; const st = state.saltTarget || 10; const et = state.eggTarget || 4;
  const r = 30; const c = 2 * Math.PI * r; const p = Math.min(1, m.saltG / st);
  const rows = [['卵', `${m.eggs} / ${et}個`, m.eggs / et, '#e5a23a'], ['糖質', `${Math.round(m.c)} g`, Math.min(1, m.c / 200), '#8aa8ff'], ['脂質', `${Math.round(m.f)} g`, Math.min(1, m.f / 100), '#d1ab6e']];
  $('#foodCard').innerHTML = `<div class="card-head"><h2>今日の食</h2><span class="sub">${m.meals}回・${m.kcal.toLocaleString()} kcal</span><button class="link-btn" data-go="recipes">レシピ帳</button></div>
    <div class="food"><button class="salt-ring" data-cat="salt" aria-label="水と塩を記録"><svg viewBox="0 0 72 72"><circle class="bg" cx="36" cy="36" r="${r}"/><circle class="fg" cx="36" cy="36" r="${r}" stroke-dasharray="${c}" stroke-dashoffset="${c * (1 - p)}" transform="rotate(-90 36 36)"/></svg><span><b>${Math.round(m.saltG * 10) / 10}</b><i>塩 / ${st}g</i></span></button>
    <div class="macros">${rows.map(([n, label, frac, col]) => `<div><div class="macro-head"><span>${n}</span><span>${label}</span></div><div class="thin"><i style="width:${pct(frac)};background:${col}"></i></div></div>`).join('')}</div></div>
    ${m.unknownFoods ? `<p class="note">辞書にない食品が ${m.unknownFoods} 品。栄養はあとで推定します。</p>` : ''}`;
}

function renderEntries() {
  const es = state.day.entries;
  const pend = outbox.filter((o) => (o.body.date || state.today) === viewDate && (o.path === '/api/log' || o.path === '/api/photo'));
  const pendHtml = pend.map((o) => `<div class="entry pending">${tileHtml(o.path === '/api/photo' ? 'photo' : 'diary', 'var(--card-3)')}<div class="e-main">${o.path === '/api/photo' ? '写真' : esc(o.body.text)}<div class="e-sub">未送信・つながったら送ります</div></div><span class="e-time">${hhmm(o.ts)}</span><span></span></div>`).join('');
  $('#entriesPanel').innerHTML = `<div class="card-head"><h2>${viewDate === state.today ? '今日の記録' : 'この日の記録'}</h2><span class="sub">${es.length ? `${es.length}件` : ''}</span><button class="link-btn" data-act="sheet">＋ 記録する</button></div>
    ${es.length ? es.slice().reverse().map((e) => {
      const [t, s] = entryText(e);
      const cat = CATS.find((c) => c.id === KIND_CAT[e.kind]) || CATS.find((c) => c.id === 'diary');
      return `<div class="entry ${e.pending ? 'pending' : ''}">${tileHtml(cat.id, cat.color)}<div class="e-main">${esc(t)}<div class="e-sub">${esc(s)}${e.pending ? '・確認中' : ''}</div></div><span class="e-time">${hhmm(e.ts)}</span><button class="x ed" data-edit="${e.id}" aria-label="書き直す">✎</button><button class="x" data-del="${e.id}" aria-label="消す">${X_ICON}</button></div>`;
    }).join('') + pendHtml : (pendHtml || '<div class="empty">まだ記録がありません。＋ を押して記録してください</div>')}`;
}

// 自分の顔写真：この端末の中にだけ置く（小さく縮めて保存）
const faceSrc = () => { try { return localStorage.getItem('lq.face') || ''; } catch { return ''; } };
const faceHtml = (size) => (faceSrc() ? `<button class="face ${size}" data-act="face" aria-label="顔写真を替える"><img src="${faceSrc()}" alt=""></button>` : (size === 'lg' ? `<button class="face lg empty" data-act="face">${CAM}<i>顔写真を入れる</i></button>` : ''));
function setFace(file) {
  const img = new Image(); const url = URL.createObjectURL(file);
  img.onload = () => { const n = 320; const c = document.createElement('canvas'); c.width = n; c.height = n; const s = Math.min(img.width, img.height); c.getContext('2d').drawImage(img, (img.width - s) / 2, (img.height - s) / 2, s, s, 0, 0, n, n); URL.revokeObjectURL(url);
    try { localStorage.setItem('lq.face', c.toDataURL('image/jpeg', 0.85)); toast('顔写真を入れました', '顔'); } catch { toast('保存できませんでした', '!'); } render(); };
  img.onerror = () => toast('この写真は読めませんでした', '!'); img.src = url;
}
// 毎日の一枚：直近7日のコマ。撮っていない今日は撮るボタンになる
function photoStrip() {
  const by = new Map((state.album || []).map((x) => [x.date, x.photo])); const out = []; let run = 0;
  for (let i = 6; i >= 0; i -= 1) { const d = new Date(`${state.today}T12:00:00+09:00`); d.setDate(d.getDate() - i); const k = d.toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' }); const id = k === viewDate && (state.day.photos || []).length ? state.day.photos[0].id : by.get(k);
    out.push(id ? `<button class="fr" data-goto-day="${k}"><img data-src="${photoUrl(k, id)}" alt=""><i>${d.getDate()}</i></button>` : (k === state.today ? `<button class="fr now" data-act="photo">${CAM}<i>今日</i></button>` : `<span class="fr none"><i>${d.getDate()}</i></span>`)); }
  for (let i = 0; i < 400; i += 1) { const d = new Date(`${state.today}T12:00:00+09:00`); d.setDate(d.getDate() - i); const k = d.toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' }); if (by.has(k)) run += 1; else if (i > 0) break; }
  return { html: `<div class="filmstrip">${out.join('')}</div>`, run };
}
function renderTodayPhoto() {
  const ps = state.day.photos || []; const el = $('#photoCard'); if (!el) return;
  const st = photoStrip();
  const head = `<div class="card-head"><h2>${viewDate === state.today ? '毎日の一枚' : 'この日の写真'}</h2><span class="sub">${st.run > 1 ? `${st.run}日つづいている` : ps.length ? `${ps.length}枚` : '1日1枚、写真を残します'}</span></div>${st.html}`;
  if (!ps.length) { el.innerHTML = `${head}<button class="snap-empty" data-act="photo">${CAM}<b>${uploading ? '写真を保存しています' : '今日の一枚を残す'}</b></button>`; return; }
  el.innerHTML = `${head}<div class="snaps">${ps.map((p) => `<img data-src="${photoUrl(viewDate, p.id)}" alt="${esc(p.caption || '')}" data-view="${p.id}">`).join('')}<button data-act="photo" aria-label="写真を足す">${uploading ? '…' : '＋'}</button></div>`;
}

function renderMemo() {
  const ms = state.memos || [];
  $('#memoCard').innerHTML = `<div class="card-head"><h2>メモ</h2></div>
    ${ms.map((m) => `<div class="task ${m.done ? 'done' : ''}"><button class="cb" data-memo-toggle="${m.id}" aria-label="済"></button><span class="tt">${esc(m.text)}</span><button class="x" data-memo-del="${m.id}" aria-label="消す">${X_ICON}</button></div>`).join('')}
    <input class="in ghost" id="memoIn" placeholder="＋ メモを1行書く（Enter）" enterkeyhint="done">`;
}

const IC = {
  food: '<path d="M7 3v8a2 2 0 0 0 4 0V3M9 11v10M16 3c-1.7 1.3-2.5 3.3-2.5 6s1 3.5 2.5 3.5V21"/>',
  body: '<path d="M5 20h14l-1.5-11h-11z"/><path d="M9 9a3 3 0 0 1 6 0"/>',
  sleep: '<path d="M20 14.5A8 8 0 0 1 9.5 4 8 8 0 1 0 20 14.5z"/>',
  move: '<path d="M6 8v8M18 8v8M3 10v4M21 10v4M6 12h12"/>',
  read: '<path d="M4 5h6a2 2 0 0 1 2 2v12a2 2 0 0 0-2-2H4zM20 5h-6a2 2 0 0 0-2 2v12a2 2 0 0 1 2-2h6z"/>',
  money: '<rect x="3" y="6" width="18" height="12" rx="2"/><circle cx="12" cy="12" r="2.5"/>',
  cook: '<path d="M4 11h16v3a6 6 0 0 1-6 6h-4a6 6 0 0 1-6-6z"/><path d="M9 7c0-1 1-1.5 1-2.5M13 7c0-1 1-1.5 1-2.5"/>',
  diary: '<path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13 7l4 4"/>',
  photo: '<path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/>',
  main: '<path d="M12 3l2.5 5.5L20 9l-4 4 1 6-5-3-5 3 1-6-4-4 5.5-.5z"/>',
  morning: '<circle cx="12" cy="14" r="4"/><path d="M12 4v3M4.5 8.5l2 2M19.5 8.5l-2 2M3 18h18"/>',
  salt: '<path d="M8 3h8l-1 4H9z"/><path d="M9 7l-1 13h8l-1-13"/><path d="M11 11h2M11 14h2"/>',
  breath: '<path d="M3 9h11a3 3 0 1 0-3-3M3 14h15a3 3 0 1 1-3 3M3 19h7"/>',
  night: '<path d="M9 3h6l-1 5h-4zM12 8v2"/><path d="M8 21h8M10 21v-6h4v6"/><circle cx="12" cy="12" r="1"/>',
};
const CATS = [
  { id: 'morning', name: '朝の負荷', color: '#e0b25a', tmpl: '冷水シャワー', help: '<b>起きてすぐ、スマホより先に小さな負荷</b>。外を歩く・冷水シャワー・億劫なことを1分でも。<br>例：<code>冷水シャワー</code>　<code>朝散歩 15分</code>　<code>億劫なこと: 机の片付け</code>' },
  { id: 'salt', name: '水と塩', color: '#8fbfd6', tmpl: '白湯 塩3g', help: '<b>白湯に塩を入れて1日3回・合計10g</b>（天然塩・食塩相当量90%以下）。断食の日は＋2〜3g。<br>例：<code>白湯 塩3g</code>　<code>白湯に塩 3回</code>' },
  { id: 'food', name: '食事', color: '#d98f6a', tmpl: '昼 ', help: '<b>いつ・何を・どれだけ</b>。糖は悪ではなく過剰が問題。夜の糖質はむしろOK。<br>例：<code>朝 卵2個 納豆1パック</code>　<code>夜 全粒粉パスタ1皿 バター1かけ</code><br>自分で作ったら頭に「自炊」：<code>自炊 夜 鮭1切れ 味噌汁</code>' },
  { id: 'move', name: '歩く・動く', color: '#a9c46f', tmpl: '歩数 ', help: '<b>歩数は自分の平均＋5〜10%</b>（3日分の記録から自動で目安を出します）。早歩き・HIIT・発汗有酸素・ヨガも。<br>例：<code>歩数 7200</code>　<code>早歩き 20分</code>　<code>HIIT 4分</code>　<code>発汗有酸素 25分</code>　<code>ヨガ 30分</code>' },
  { id: 'breath', name: '呼吸・瞑想', color: '#9fc7b8', tmpl: '呼吸法 5分', help: '<b>呼吸法か瞑想を5分</b>。5秒吸って5秒吐く／4-7-8呼吸。1分間の呼吸数も記録できます（安静時5〜6回が理想）。<br>例：<code>呼吸法 5分</code>　<code>瞑想 15分</code>　<code>呼吸数 8回</code>' },
  { id: 'read', name: '読書', color: '#c9ad7a', tmpl: '読書『』ページ', help: '<b>1ページでもOK</b>。古典がおすすめ。<br>例：<code>読書『老子』3ページ</code>　<code>読書 10分</code>' },
  { id: 'diary', name: '日報', color: '#b59ccf', tmpl: '振り返り: ', help: '<b>事実と解釈を分けて書く</b>。「もう無理」は解釈、「心拍が上がっていた」は事実。<br>例：<code>振り返り: HIIT中に心拍が上がった（事実）。無理だと思った（解釈）</code>　じっくり書くなら「内省」へ' },
  { id: 'cook', name: '自炊', color: '#e08a5f', tmpl: '自炊した', help: '<b>質の良い素材で1食</b>。「自炊した」だけでもOK。下の<b>レシピ帳のボタン</b>を押すと、料理名つきで1タップで記録できます。<br>例：<code>自炊 夜 鮭1切れ 味噌汁 ご飯150g</code>' },
  { id: 'night', name: '夜の引き算', color: '#8794c9', tmpl: '照明を落とした', help: '<b>照明をロウソク1本くらいまで落とす・スマホを離す</b>。スクリーンタイムも記録できます。<br>例：<code>照明を落とした</code>　<code>スマホを玄関に置いた</code>　<code>スクリーンタイム 3時間</code>' },
  { id: 'sleep', name: '睡眠・体感', color: '#9aa7e6', tmpl: '寝た 0:00 起きた 7:00 エネルギー4', help: '<b>寝た時刻・起きた時刻・今の体感エネルギー（1〜5）</b>。今日のエネルギーの土台になります。昼や夜にも「エネルギー3」だけで書き足せます。<br>例：<code>寝た 0:30 起きた 7:00 エネルギー4</code><br>目安：5 みなぎる／4 良い／3 ふつう／2 だるい／1 空っぽ' },
  { id: 'photo', name: '写真', color: '#d99aab', tmpl: '', help: '<b>今日の一枚</b>。食事・景色・芸術、なんでも。' },
  { id: 'money', name: 'お金', color: '#9cc48a', tmpl: ' 円', help: '<b>何に・いくら</b>。<br>例：<code>コンビニ 680円</code>　<code>支出なし</code>' },
];
const tileHtml = (id, color) => `<span class="tile" style="--c:${color}"><svg viewBox="0 0 24 24">${IC[id] || IC.main}</svg></span>`;

// 今日すでに記録した項目
function doneCats() {
  const es = state.day.entries; const m = state.day.metrics;
  return {
    morning: m.mornings > 0, salt: m.saltTimes > 0, food: m.meals > 0, move: m.steps > 0 || m.workouts.length > 0,
    breath: m.breathMin + m.meditateMin > 0 || m.breathRate != null, read: m.pages + m.minutes > 0, diary: m.reflections > 0,
    cook: m.cooks > 0, night: m.nights > 0, sleep: m.sleep != null, photo: (state.day.photos || []).length > 0,
    body: m.weight != null, money: m.expenses > 0,
  };
}
const KIND_STAT = { food: 'body', workout: 'body', sleep: 'body', weight: 'body', mood: 'body', steps: 'body', reading: 'mind', reflection: 'mind', note: 'mind', expense: 'life', cooking: 'life', chore: 'life' };
function entryText(e) {
  const d = e.data || {};
  switch (e.kind) {
    case 'food': {
      const items = d.items.map((i) => (i.known ? `${i.label} ${i.grams}g` : `${i.label}（推定待ち）`)).join('、');
      const k = d.items.reduce((a, i) => a + (i.kcal || 0), 0); const p = d.items.reduce((a, i) => a + (i.p || 0), 0);
      return [`${d.meal}　${items}`, `${k} kcal・たんぱく質 ${Math.round(p)} g${d.cooked ? '・自炊' : ''}`];
    }
    case 'workout': return [`${d.name}${d.kg ? ` ${d.kg}kg` : ''}${d.reps ? ` ${d.reps}回` : ''}${d.sets ? ` × ${d.sets}` : ''}${d.minutes ? ` ${d.minutes}分` : ''}${d.km ? ` ${d.km}km` : ''}`, d.part || '運動'];
    case 'sleep': return [`睡眠 ${d.hours} 時間`, d.bed ? `${d.bed} — ${d.wake}` : '睡眠'];
    case 'weight': return [`体重 ${d.weight} kg${d.bodyFat ? `・体脂肪 ${d.bodyFat}%` : ''}`, '体'];
    case 'mood': return [`体感エネルギー ${d.mood} / 5`, '体感'];
    case 'steps': return [`${(d.steps || 0).toLocaleString()} 歩`, '歩数'];
    case 'reading': return [`読書${d.title ? `『${d.title}』` : ''}`, `${d.pages ? `${d.pages}ページ` : ''}${d.minutes ? ` ${d.minutes}分` : ''}` || '読書'];
    case 'reflection': return [d.text, d.tag];
    case 'expense': return [d.yen ? `${d.label}　${d.yen.toLocaleString()} 円` : '支出なし', '支出'];
    case 'cooking': return [d.recipeId || (d.label && d.label !== '自炊') ? `自炊：${d.label}` : '自炊した', d.recipeId ? 'レシピ帳から' : '暮らし'];
    case 'chore': return [d.label, '暮らし'];
    case 'salt': return [`白湯と塩 ${d.g}g${d.times > 1 ? `（${d.times}回）` : ''}`, '水と塩'];
    case 'morning': return [d.label, '朝イチの小さな負荷'];
    case 'breath': return [`${d.type === 'meditate' ? '瞑想' : '呼吸法'}${d.minutes ? ` ${d.minutes}分` : ''}${d.rate ? `・呼吸数 ${d.rate}回/分` : ''}`, '呼吸・瞑想'];
    case 'night': return [d.label, '夜の引き算'];
    case 'fast': return [d.protein ? 'タンパク質ファスティング' : `断食 ${d.hours}時間`, '引き算'];
    case 'art': return [d.label, '芸術'];
    default: return [d.text || e.raw, 'メモ'];
  }
}
const X_ICON = '<svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg>';
const KIND_CAT = { food: 'food', workout: 'move', sleep: 'sleep', weight: 'body', mood: 'sleep', steps: 'move', reading: 'read', reflection: 'diary', note: 'diary', expense: 'money', cooking: 'cook', chore: 'cook', salt: 'salt', morning: 'morning', breath: 'breath', night: 'night', fast: 'salt', art: 'diary' };
function sigil(shape, hpFrac) {
  const s = 'fill="none" stroke="var(--ink-2)" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round"';
  const inner = {
    slime: `<path d="M30 64c0-14 8-26 18-26s18 12 18 26z" ${s}/><path d="M36 64c0-9 5-17 12-17s12 8 12 17" ${s}/><path d="M42 64c0-5 3-9 6-9s6 4 6 9" ${s}/>`,
    ogre: `<path d="M48 26L72 68H24z" ${s}/><path d="M48 40L62 64H34z" ${s}/><path d="M48 26v42" ${s}/>`,
    mimic: `<rect x="31" y="31" width="34" height="34" ${s} transform="rotate(45 48 48)"/><rect x="38" y="38" width="20" height="20" ${s}/><path d="M38 48h20" ${s}/>`,
    ghost: `<path d="M26 40c7-6 15 6 22 0s15-6 22 0" ${s}/><path d="M26 50c7-6 15 6 22 0s15-6 22 0" ${s}/><path d="M26 60c7-6 15 6 22 0s15-6 22 0" ${s}/>`,
    griffon: `<path d="M48 24l6 17h18l-14 11 5 18-15-11-15 11 5-18-14-11h18z" ${s}/><circle cx="48" cy="50" r="5" ${s}/>`,
  }[shape] || '';
  const r = 44; const c = 2 * Math.PI * r;
  return `<svg viewBox="0 0 96 96"><circle cx="48" cy="48" r="${r}" fill="none" stroke="var(--line-2)" stroke-width="1"/>
    <circle cx="48" cy="48" r="${r}" fill="none" stroke="var(--danger)" stroke-width="1.6" stroke-dasharray="${c}" stroke-dashoffset="${c * (1 - hpFrac)}" transform="rotate(-90 48 48)" style="transition:stroke-dashoffset .48s cubic-bezier(.16,1,.3,1)"/>
    <circle cx="48" cy="48" r="36" fill="none" stroke="var(--line)" stroke-width="1"/>${inner}</svg>`;
}
const CAM = '<svg viewBox="0 0 24 24"><path d="M4 8h3l2-3h6l2 3h3v11H4z"/><circle cx="12" cy="13" r="3.5"/></svg>';
const photoUrl = (date, id) => `photos/${date}/${id}.jpg`;
async function hydratePhotos() {
  for (const img of document.querySelectorAll('img[data-src]:not([src])')) {
    const src = img.dataset.src;
    if (!GH) { img.src = src; continue; }
    const m = src.match(/photos\/(\d{4}-\d{2}-\d{2})\/([0-9a-f]+)\.jpg/);
    if (!m) continue;
    backend.photoObjectUrl(m[1], m[2]).then((u) => { if (u) img.src = u; });
  }
}
let uploading = false;
function resizeImage(file, max = 1600) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      const r = Math.min(1, max / Math.max(img.width, img.height));
      const w = Math.round(img.width * r); const h = Math.round(img.height * r);
      const cv = document.createElement('canvas'); cv.width = w; cv.height = h;
      cv.getContext('2d').drawImage(img, 0, 0, w, h);
      URL.revokeObjectURL(url);
      resolve({ data: cv.toDataURL('image/jpeg', 0.84), w, h });
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('写真を読み込めませんでした')); };
    img.src = url;
  });
}

async function uploadPhoto(file, many) {
  uploading = true; renderTodayPhoto();
  try {
    const { data, w, h } = await resizeImage(file);
    const r = await api('/api/photo', { method: 'POST', body: { date: viewDate, data, w, h } });
    uploading = false;
    apply(r, true);
    const last = r._queued ? null : r.day.photos[r.day.photos.length - 1];
    if (last && !many) openViewer(viewDate, last.id, true);
    return true;
  } catch (e) { uploading = false; renderTodayPhoto(); toast(e.message, '！'); return false; }
}

function openViewer(date, id, fresh = false) {
  const day = date === viewDate ? state.day : null;
  const p = day?.photos.find((x) => x.id === id) || { id, caption: '' };
  const v = $('#viewer');
  v.hidden = false;
  v.innerHTML = `<div class="viewer-top"><span class="label">${esc(fmtDate(date))}</span><button class="btn quiet" data-act="viewer-close">閉じる</button></div>
    <div class="viewer-body"><img data-src="${photoUrl(date, id)}" alt=""></div>
    <div class="viewer-foot">${day ? `<input id="capInput" placeholder="ひとこと（例：初めて作り置きした日）" value="${esc(p.caption)}" maxlength="200">
      <div class="row"><button class="btn quiet" data-act="photo-del" data-id="${id}">消す</button><button class="btn gold" data-act="cap-save" data-id="${id}">${fresh ? '残す' : '保存'}</button></div>`
    : `<div class="row"><span></span><button class="btn gold" data-act="viewer-go" data-date="${date}">この日をひらく</button></div>`}</div>`;
  hydratePhotos();
  if (fresh) setTimeout(() => $('#capInput')?.focus(), 400);
}
function closeViewer() { $('#viewer').hidden = true; $('#viewer').innerHTML = ''; }
const RARITY = { common: ['ふつう', 'r-common'], rare: ['レア', 'r-rare'], epic: ['すごい', 'r-epic'], legend: ['伝説', 'r-legend'] };
function chestSvg() {
  const rays = Array.from({ length: 12 }, (_, i) => { const a = (i / 12) * Math.PI * 2; return `<line x1="${90 + Math.cos(a) * 40}" y1="${80 + Math.sin(a) * 40}" x2="${90 + Math.cos(a) * 110}" y2="${80 + Math.sin(a) * 110}" stroke="var(--brass)" stroke-width="1" opacity=".5"/>`; }).join('');
  return `<svg viewBox="0 0 180 160"><g class="rays">${rays}</g>
    <rect x="30" y="72" width="120" height="70" rx="4" fill="#1d1a14" stroke="var(--brass)" stroke-width="1.5"/>
    <path d="M30 96h120M90 72v70" stroke="var(--brass)" stroke-width="1" opacity=".6"/>
    <rect x="82" y="88" width="16" height="18" rx="2" fill="none" stroke="var(--brass)" stroke-width="1.5"/>
    <g class="lid"><path d="M30 72v-14a30 22 0 0 1 30-22h60a30 22 0 0 1 30 22v14z" fill="#24201a" stroke="var(--brass)" stroke-width="1.5"/><path d="M60 36v36M120 36v36" stroke="var(--brass)" stroke-width="1" opacity=".6"/></g></svg>`;
}

let chestShown = false;
function maybeChest() {
  if (chestShown || state.loginClaimed || viewDate !== state.today || state._offline) return;
  chestShown = true;
  openChest();
}
function openChest() {
  const ch = state.character;
  const day = ((ch.loginStreak || 0) % 7) + 1;
  const L = $('#chestLayer'); L.hidden = false;
  L.innerHTML = `<div><div class="chest-kicker">LOGIN BONUS</div><div class="chest-day">${day}日目の宝箱${day === 7 ? '・すごい以上確定' : ''}</div>
    <button class="chest idle" data-act="chest-open">${chestSvg()}</button><div class="chest-hint">箱をタップして開ける</div><div id="rewardBox"></div></div>`;
}
async function openChestNow() {
  const box = $('#chestLayer .chest');
  if (!box || box.classList.contains('open')) return;
  box.classList.remove('idle');
  note(0);
  const prev = state;
  const next = await api('/api/login', { method: 'POST' });
  const r = next.todayLogin.reward;
  box.classList.add('open');
  $('#chestLayer .chest-hint').remove();
  setTimeout(() => { note(2); if (r.rarity !== 'common') note(4); if (r.rarity === 'legend' || r.rarity === 'epic') { const b = box.getBoundingClientRect(); sparks(b.left + b.width / 2, b.top + b.height / 2); } }, 350);
  $('#rewardBox').innerHTML = `<div class="reward"><div class="rarity ${RARITY[r.rarity][1]}">${RARITY[r.rarity][0]}</div><div class="amount ${RARITY[r.rarity][1]}">+<span id="rwNum">0</span></div><div class="to">${esc(next.stats[r.stat].name)}の経験値</div><button class="btn gold" data-act="chest-close">受け取る</button></div>`;
  setTimeout(() => { const el = $('#rwNum'); el.dataset.v = 0; countUp(el, r.xp); }, 650);
  pendingChest = { prev, next };
}
let pendingChest = null;
function closeChest() {
  $('#chestLayer').hidden = true; $('#chestLayer').innerHTML = '';
  if (pendingChest) { const { prev, next } = pendingChest; pendingChest = null; state = prev; apply(next, true); }
}
const game = { on: false, score: 0, lives: 3, pos: 0, dir: 1, speed: 0.45, zone: { l: 0.4, w: 0.22 }, last: 0, raf: 0, lock: false };
function openGame() {
  const L = $('#gameLayer'); L.hidden = false;
  L.innerHTML = `<div class="g-top"><span class="label">一閃</span><button class="btn quiet" data-act="game-quit">やめる</button></div>
    <div class="g-mid"><div><div class="g-score num" id="gScore">0</div><div class="g-combo" id="gCombo"></div></div>
    <div class="g-track" id="gTrack"><div class="g-zone" id="gZone"></div><div class="g-needle" id="gNeedle"></div></div></div>
    <div><div class="g-top" style="justify-content:center;margin-bottom:16px"><div class="g-lives" id="gLives"></div></div><div class="g-hint">画面のどこをタップしても斬れます</div></div>`;
  Object.assign(game, { on: true, score: 0, lives: 3, pos: 0, dir: 1, speed: 0.45, zone: { l: 0.39, w: 0.22 }, last: performance.now(), lock: false });
  paintGame();
  cancelAnimationFrame(game.raf);
  game.raf = requestAnimationFrame(tickGame);
}
function paintGame() {
  $('#gZone').style.left = `${game.zone.l * 100}%`; $('#gZone').style.width = `${game.zone.w * 100}%`;
  $('#gLives').innerHTML = [0, 1, 2].map((i) => `<i class="${i < game.lives ? 'on' : ''}"></i>`).join('');
}
function tickGame(t) {
  if (!game.on) return;
  const dt = Math.min(0.05, (t - game.last) / 1000); game.last = t;
  game.pos += game.dir * game.speed * dt;
  if (game.pos > 1) { game.pos = 1; game.dir = -1; } if (game.pos < 0) { game.pos = 0; game.dir = 1; }
  const n = $('#gNeedle'); if (n) n.style.left = `${game.pos * 100}%`;
  game.raf = requestAnimationFrame(tickGame);
}
function strike() {
  if (!game.on || game.lock) return;
  const track = $('#gTrack');
  const hit = game.pos >= game.zone.l && game.pos <= game.zone.l + game.zone.w;
  track.classList.remove('hit', 'miss'); void track.offsetWidth;
  if (hit) {
    game.score += 1;
    note(Math.min(8, game.score % 9));
    track.classList.add('hit');
    const sc = $('#gScore'); sc.textContent = game.score; sc.classList.remove('bump'); void sc.offsetWidth; sc.classList.add('bump');
    $('#gCombo').textContent = game.score >= 25 ? '神速' : game.score >= 15 ? '達人' : game.score >= 10 ? '一閃' : game.score >= 5 ? '冴え' : '';
    game.speed *= 1.07;
    game.zone.w = Math.max(0.05, game.zone.w * 0.9);
    game.zone.l = Math.random() * (1 - game.zone.w);
  } else {
    game.lives -= 1;
    track.classList.add('miss'); if (sound) sfx('hit');
    if (game.lives <= 0) { paintGame(); return endGame(); }
  }
  paintGame();
}
async function endGame() {
  game.on = false; cancelAnimationFrame(game.raf);
  const prevBest = state.character.issenBest || 0;
  const prev = state;
  const next = await api('/api/game', { method: 'POST', body: { score: game.score } });
  const todayBest = next.day.games?.issen?.best || 0;
  const record = game.score > prevBest;
  $('#gameLayer').innerHTML = `<div class="g-top"><span class="label">一閃</span><span></span></div>
    <div class="g-mid"><div class="g-result"><div class="label">RESULT</div><div class="big num">${game.score}</div>
    ${record ? '<div class="rec">自己ベスト更新</div>' : `<div class="sub">自己ベスト ${prevBest}</div>`}
    <div class="xp">今日の知力 +${Math.min(30, todayBest * 2)} XP（今日のベスト ${todayBest}・最大30）</div>
    <div class="actions"><button class="btn quiet" data-act="game-quit">戻る</button><button class="btn gold" data-act="game">もう一度</button></div></div></div><div></div>`;
  if (record && game.score > 0) { note(6); sparks(innerWidth / 2, innerHeight / 2 - 60); }
  pendingGame = { prev, next };
}
let pendingGame = null;
function closeGame() {
  game.on = false; cancelAnimationFrame(game.raf);
  $('#gameLayer').hidden = true; $('#gameLayer').innerHTML = '';
  if (pendingGame) { const { prev, next } = pendingGame; pendingGame = null; state = prev; apply(next, true); }
}
$('#gameLayer').addEventListener('pointerdown', (e) => { if (e.target.closest('button')) return; e.preventDefault(); strike(); });
addEventListener('keydown', (e) => { if (game.on && (e.code === 'Space' || e.key === 'Enter')) { e.preventDefault(); strike(); } });
const WHEAT = ['食パン', 'うどん', 'パスタ', 'ラーメン', 'おにぎり', '牛丼', 'カレーライス'];
const FERMENT = ['納豆', '味噌汁', '味噌', 'キムチ', 'ヨーグルト', 'ギリシャヨーグルト', 'ナチュラルチーズ', '甘酒'];
function adviceRules() {
  const d = state.day; const m = d.metrics;
  const h = Number(new Date().toLocaleString('en-US', { hour: 'numeric', hour12: false, timeZone: 'Asia/Tokyo' }));
  const dow = new Date(`${viewDate}T12:00:00+09:00`).getDay();
  const pw = state.program?.week || 1;
  const foods = d.entries.filter((e) => e.kind === 'food').flatMap((e) => e.data.items.filter((i) => i.known).map((i) => ({ ...i, meal: e.data.meal })));
  const move = []; const food = [];
  const hp = d.energy;
  const left = Math.max(0, (d.stepsTarget || 6000) - m.steps);
  // 運動
  if (hp != null && hp < 50) move.push({ t: 'エネルギーを戻す日。頑張らない', s: `エネルギー ${hp}。外の光を浴びて超スローウォーク10分、白湯と塩、呼吸5分だけでOK`, tmpl: 'スローウォーク 10分' });
  else if (hp != null && hp >= 80) move.push({ t: 'ハイエネルギーの日。少し負荷を', s: `エネルギー ${hp}。HIITか早歩きで心拍を上げると、さらに上がる`, tmpl: 'HIIT 4分' });
  if (!m.mornings && h < 12) move.push({ t: '朝の外歩き10分', s: '日光で体内時計が整い、夜の眠りも深くなる。スマホより先に', tmpl: '朝散歩 10分' });
  if ((dow === 3 || dow === 6 || pw === 3) && !m.hiit) move.push({ t: '今日はHIITの日', s: '20秒動く＋10秒休む×6〜8（3〜5分）。終わったら瞑想5分', tmpl: 'HIIT 4分' });
  if (pw === 6 && m.sweat < 1) move.push({ t: '発汗有酸素 25分', s: '40〜45秒動く＋15〜20秒休む。会話できるけど少しきつい強度。塩を多めに', tmpl: '発汗有酸素 25分' });
  if (pw === 7 && !m.yoga) move.push({ t: 'ヨガ 30分', s: '動きながら「今」に戻る。固有感覚が整う', tmpl: 'ヨガ 30分' });
  if (left > 0) move.push({ t: `あと ${left.toLocaleString()} 歩`, s: `早歩きで約${Math.max(5, Math.ceil(left / 110))}分。歩く時間の1〜2割を早歩きに（心拍110〜130）`, tmpl: `早歩き ${Math.max(5, Math.ceil(left / 110))}分` });
  if (h >= 21) move.push({ t: '寝る前に呼吸5分', s: '5秒吸って5秒吐く（約6回/分）。照明を落としてから', tmpl: '呼吸法 5分' });
  else if (!(m.breathMin + m.meditateMin)) move.push({ t: '仕事の合間に呼吸5分', s: '鼻呼吸・舌を上あごに。5秒吸って5秒吐く', tmpl: '呼吸法 5分' });
  // 食事
  const saltNeed = h < 11 ? 3 : h < 16 ? 6 : 10;
  if (m.saltG < Math.min(saltNeed, state.saltTarget || 10)) food.push({ t: `塩があと ${Math.round(((state.saltTarget || 10) - m.saltG) * 10) / 10}g`, s: '白湯に天然塩をひとつまみ（約3g）。1日3回に分けて。足りないとだるさや甘い物欲しさにつながる', tmpl: '白湯 塩3g' });
  if (m.eggs < (state.eggTarget || 4)) food.push({ t: `卵があと ${(state.eggTarget || 4) - m.eggs} 個で目安`, s: 'TWCの目安は1日4〜5個。ゆで卵を作り置きしておくと楽', tmpl: '卵2個' });
  const dayCarb = foods.filter((f) => f.meal !== '夕食').reduce((a, f) => a + f.c, 0);
  if (dayCarb > 90 && h < 18) food.push({ t: '昼までの糖質が多め', s: `ここまで糖質 約${Math.round(dayCarb)}g。次は卵・天然魚・味噌汁・野菜を中心に。夜の糖質はOK`, tmpl: '夜 鮭1切れ 味噌汁 ' });
  if (foods.some((f) => WHEAT.includes(f.food))) food.push({ t: '小麦の多い日', s: '次の主食は米か全粒粉に。食パンやラーメンは小麦の比率が高い', tmpl: '' });
  if (h >= 17 && m.c < 40) food.push({ t: '夜は糖質を少し', s: '夜の糖質は夜間の低血糖を防ぎ、眠りが安定する。全粒粉パスタ＋バター、ご飯＋味噌汁など', tmpl: '夜 全粒粉パスタ1皿 バター1かけ' });
  if (!foods.some((f) => FERMENT.includes(f.food)) && m.meals > 0) food.push({ t: '発酵食品を1品', s: '納豆・味噌汁・キムチ・ヨーグルト。腸が整うと全部が整う', tmpl: '納豆1パック' });
  if (!m.meals) {
    const menu = h < 11 ? '朝：卵2個・納豆・味噌汁' : h < 16 ? '昼：鮭1切れ・玄米ご飯150g・味噌汁' : '夜：豚ロース120g・キャベツ・ご飯150g・味噌汁';
    food.push({ t: 'おすすめの一食', s: `${menu}。ながら食べをせず、よく噛む`, tmpl: '' });
  }
  return { move: move.slice(0, 3), food: food.slice(0, 3) };
}
function showSetup() {
  const L = $('#helpLayer'); if (!L.hidden && L.dataset.setup) return;
  L.hidden = false; L.dataset.setup = '1';
  L.innerHTML = `<div class="help-box"><div class="card-head"><h2>最初の設定</h2></div>
    <p class="sub" style="font-size:13px;line-height:20px;margin:0 0 12px">記録は GitHub の非公開リポジトリに保存します。そのリポジトリだけに書き込める鍵（トークン）を貼ってください。この端末の中にだけ保存されます。</p>
    <label class="sub">記録のリポジトリ</label>
    <input id="ghRepo" class="setup-in" value="${esc(backend?.settings.repo || 'nnn-sugimura/life-quest-data')}">
    <label class="sub">鍵（github_pat_ で始まる文字列）</label>
    <input id="ghToken" class="setup-in" type="password" autocomplete="off" placeholder="github_pat_...">
    <div class="actions"><button class="btn gold" data-act="setup-save">保存して始める</button></div></div>`;
}
function spark(name, vals, unit, color) {
  const pts = vals.map((v, i) => [i, v]).filter(([, v]) => v != null && v !== 0);
  const last = pts.length ? pts[pts.length - 1][1] : null;
  const head = `<div class="chart-head"><span>${name}</span><b>${last ?? '—'}${last != null ? unit : ''}</b></div>`;
  if (pts.length < 2) return `<div class="chart">${head}<div class="sub">2日分の記録から線になります</div></div>`;
  const xs = pts.map((p) => p[0]); const ys = pts.map((p) => p[1]);
  const [x0, x1] = [Math.min(...xs), Math.max(...xs)]; let [y0, y1] = [Math.min(...ys), Math.max(...ys)];
  if (y0 === y1) { y0 -= 1; y1 += 1; }
  const W = 320; const H = 56;
  const P = pts.map(([x, y]) => [((x - x0) / (x1 - x0 || 1)) * (W - 8) + 4, H - 4 - ((y - y0) / (y1 - y0)) * (H - 8)]);
  const d = P.map((p, i) => `${i ? 'L' : 'M'}${p[0].toFixed(1)} ${p[1].toFixed(1)}`).join(' ');
  return `<div class="chart">${head}<svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none"><line x1="0" y1="${H - 0.5}" x2="${W}" y2="${H - 0.5}" stroke="var(--line)"/>
    <path d="${d}" fill="none" stroke="${color}" stroke-width="1.4" vector-effect="non-scaling-stroke"/><circle cx="${P[P.length - 1][0]}" cy="${P[P.length - 1][1]}" r="2.5" fill="${color}"/></svg></div>`;
}

let recipeQ = ''; let recipeTag = '';
const fmtShort = (d) => { const x = new Date(`${d}T12:00:00+09:00`); return `${x.getMonth() + 1}/${x.getDate()}`; };
function renderRecipes() {
  const rs = state.recipes || [];
  const tags = [...new Set(rs.flatMap((r) => r.tags || []))];
  const q = recipeQ.trim();
  const shown = rs.filter((r) => (!recipeTag || (r.tags || []).includes(recipeTag)) && (!q || [r.name, ...(r.tags || []), ...(r.ingredients || [])].join(' ').includes(q)));
  const bar = $('#recipeBar'); if (!bar) return;
  if (!bar.querySelector('#recipeQ')) {
    bar.innerHTML = `<input class="in" id="recipeQ" placeholder="料理名・材料で探す（例：ラム、エビ、低温）" style="flex:1;min-width:180px"><button class="btn primary" data-act="recipe-new">＋ レシピを書く</button><div class="tagrow" id="recipeTags"></div>`;
  }
  $('#recipeTags').innerHTML = tags.length ? `<button class="tagchip ${recipeTag ? '' : 'on'}" data-rtag="">すべて ${rs.length}</button>${tags.map((t) => `<button class="tagchip ${recipeTag === t ? 'on' : ''}" data-rtag="${esc(t)}">${esc(t)}</button>`).join('')}` : '';
  $('#recipeGrid').innerHTML = shown.map((r) => `<article class="rcard" data-recipe="${r.id}">
      <div class="rc-top">${tileHtml('cook', '#2fa8a0')}<div class="rc-name"><b>${r.fav ? '<span class="star">★</span>' : ''}${esc(r.name)}</b><span class="sub">${r.cooked ? `${r.cooked}回つくった・最後 ${fmtShort(r.last)}` : 'まだつくっていない'}</span></div></div>
      <div class="rc-ing">${(() => { const ing = (r.ingredients || []).filter((x) => !/^(たれ|湯)/.test(x)).map((x) => x.split(/\s/)[0].replace(/（.*?）/g, '')); return esc(ing.slice(0, 4).join('・') + (ing.length > 4 ? ' ほか' : '')); })()}</div>
      <div class="rc-foot">${(r.tags || []).slice(0, 3).map((t) => `<span class="tag">${esc(t)}</span>`).join('')}<span class="grow"></span><button class="btn sm" data-cooked="${r.id}">今日つくった</button></div>
    </article>`).join('') || `<div class="card empty">${rs.length ? '見つかりませんでした' : 'まだレシピがありません。「＋ レシピを書く」から1品目を残しましょう'}</div>`;
}
function openRecipe(id) {
  const r = (state.recipes || []).find((x) => x.id === id); if (!r) return;
  const L = $('#overlay'); L.hidden = false; L.dataset.mode = 'recipe';
  const list = (xs, tag) => (xs || []).map((x) => `<${tag === 'ol' ? 'li' : 'li'}>${esc(x)}</li>`).join('');
  L.innerHTML = `<div class="help-box recipe-box"><div class="card-head"><h2>${r.fav ? '<span class="star">★</span>' : ''}${esc(r.name)}</h2><button class="btn quiet sm" data-act="ov-close">閉じる</button></div>
    <div class="rc-meta">${(r.tags || []).map((t) => `<span class="tag">${esc(t)}</span>`).join('')}${r.serves ? `<span class="sub">${esc(r.serves)}</span>` : ''}<span class="sub">${r.cooked ? `${r.cooked}回つくった・最後 ${fmtDate(r.last)}` : 'まだつくっていない'}</span></div>
    <div class="cook-now"><span class="sub">つくったら記録（自炊クエストがクリアになります）</span><div class="seg">${['朝', '昼', '夜'].map((m) => `<button data-cooked="${r.id}" data-meal="${m}">${m}</button>`).join('')}<button data-cooked="${r.id}">今</button></div></div>
    ${r.ingredients?.length ? `<h3 class="rh">材料</h3><ul class="r-ing">${list(r.ingredients)}</ul>` : ''}
    ${r.steps?.length ? `<h3 class="rh">手順</h3><ol class="r-steps">${list(r.steps, 'ol')}</ol>` : ''}
    ${r.tips?.length ? `<h3 class="rh">コツ</h3><ul class="r-tips">${list(r.tips)}</ul>` : ''}
    ${r.source ? `<p class="sub" style="margin-top:10px">出典：${esc(r.source)}</p>` : ''}
    <div class="actions"><button class="btn sm" data-recipe-fav="${r.id}" data-on="${r.fav ? '' : '1'}">${r.fav ? '★ お気に入りを外す' : '☆ お気に入り'}</button><span class="grow"></span><button class="btn sm" data-recipe-edit="${r.id}">編集</button><button class="btn sm danger" data-recipe-del="${r.id}">消す</button></div></div>`;
}
function recipeForm(id = null) {
  const r = id ? (state.recipes || []).find((x) => x.id === id) : null;
  const L = $('#overlay'); L.hidden = false; L.dataset.mode = 'recipe-form';
  const v = (xs) => esc((xs || []).join('\n'));
  L.innerHTML = `<div class="help-box recipe-box"><div class="card-head"><h2>${r ? 'レシピを直す' : 'レシピを書く'}</h2><button class="btn quiet sm" data-act="ov-close">閉じる</button></div>
    <label class="fl">料理名<input class="in" id="rfName" value="${esc(r?.name || '')}" placeholder="例：鶏ももの低温調理 皮目焼き"></label>
    <div class="fl-row"><label class="fl">タグ（空白区切り）<input class="in" id="rfTags" value="${esc((r?.tags || []).join(' '))}" placeholder="例：鶏 低温 主菜"></label><label class="fl">分量<input class="in" id="rfServes" value="${esc(r?.serves || '')}" placeholder="例：2人前"></label></div>
    <label class="fl">材料（1行に1つ）<textarea id="rfIng" rows="5" placeholder="鶏もも（PL203） 500g&#10;塩 5g">${v(r?.ingredients)}</textarea></label>
    <label class="fl">手順（1行に1つ）<textarea id="rfSteps" rows="6" placeholder="塩をふって30分おく&#10;低温調理 70℃ 40分">${v(r?.steps)}</textarea></label>
    <label class="fl">コツ・注意（1行に1つ・任意）<textarea id="rfTips" rows="3">${v(r?.tips)}</textarea></label>
    <div class="actions"><button class="btn primary" data-act="recipe-save" data-id="${r?.id || ''}">${r ? '保存する' : 'レシピ帳に入れる'}</button></div></div>`;
  setTimeout(() => $('#rfName')?.focus(), 50);
}
const VALUES = [
  { id: '頑張らない', short: '頑張\nらない', c: '#5b8def' }, { id: '引き算', short: '引き\n算', c: '#3fb27f' }, { id: 'まず観測', short: 'まず\n観測', c: '#9b7be8' },
  { id: '事実と解釈', short: '事実\n解釈', c: '#e5a23a' }, { id: '質の追求', short: '質の\n追求', c: '#c9688a' }, { id: '長期報酬', short: '長期\n報酬', c: '#2fa8a0' },
];
let draft = null;
function reportDraft() {
  const rv = state.day.review || {};
  if (!draft || draft.date !== viewDate) draft = { date: viewDate, hitokoto: rv.hitokoto || '', values: rv.values || [], text: rv.text || '', tomorrow: (rv.tomorrow || []).join('\n'), toTasks: true };
  return draft;
}
function dailyCalendar() {
  const first = viewDate.slice(0, 8) + '01';
  const d0 = new Date(`${first}T12:00:00+09:00`);
  const days = new Date(d0.getFullYear(), d0.getMonth() + 1, 0).getDate();
  const lead = d0.getDay();
  const tl = new Map(state.timeline.map((x) => [x.date, x]));
  const cells = [];
  for (let i = 0; i < lead; i += 1) cells.push('<div class="blank"></div>');
  for (let i = 1; i <= days; i += 1) {
    const ds = `${first.slice(0, 8)}${String(i).padStart(2, '0')}`; const x = tl.get(ds);
    cells.push(`<button data-daily-date="${ds}"><div class="dn">${i}</div>${x ? `<div class="dv ${x.energy >= 80 ? 'hi' : ''}">${x.energy ?? '–'}</div><div class="sub">${x.doneCount}/8${x.diary ? '・内省' : ''}</div>` : ''}</button>`);
  }
  return `<article class="card"><div class="card-head"><h2>${d0.getFullYear()}年${d0.getMonth() + 1}月</h2><span class="sub">数字はその日のエネルギー</span></div>
    <div class="daycal">${WD.map((w) => `<div class="hd">${w}</div>`).join('')}${cells.join('')}</div></article>`;
}
function dailyWeek() {
  const ws = state.week.weekStart; const w = (state.weekly || {})[ws] || {};
  const days = state.week.days;
  const tl = new Map(state.timeline.map((x) => [x.date, x]));
  return `<div class="rp"><article class="card"><div class="card-head"><h2>この週のふりかえり</h2><span class="sub">${fmtDate(ws)}〜</span></div>
      <div class="label" style="margin-bottom:4px"><span class="badge done">よかったこと</span></div><textarea class="ta" id="wkGood" placeholder="できたこと・続けられたこと">${esc(w.good || '')}</textarea>
      <div class="label" style="margin:10px 0 4px"><span class="badge todo">つまずいたこと</span></div><textarea class="ta" id="wkBad" placeholder="エネルギーが下がったこと・詰まったこと">${esc(w.bad || '')}</textarea>
      <div class="label" style="margin:10px 0 4px"><span class="badge count">来週やること</span></div><textarea class="ta" id="wkNext" placeholder="次に試すこと">${esc(w.next || '')}</textarea>
      <div class="actions" style="justify-content:flex-start"><button class="btn primary" data-act="wk-save" data-week="${ws}">保存する</button></div></article>
    <article class="card"><div class="card-head"><h2>この週のエネルギー</h2></div>
      <div class="daycal">${days.map((x) => { const t = tl.get(x.date); return `<button data-daily-date="${x.date}"><div class="dn">${WD[new Date(`${x.date}T12:00:00+09:00`).getDay()]} ${Number(x.date.slice(8))}</div><div class="dv ${t?.energy >= 80 ? 'hi' : ''}">${t?.energy ?? '–'}</div><div class="sub">${x.doneCount}/8</div></button>`; }).join('')}</div></article></div>`;
}
function dailyGrowth() {
  const mk = viewDate.slice(0, 7); const g = (state.growth || {})[mk] || {};
  return `<div class="rp"><article class="card" style="background:var(--blue-bg);border-color:transparent"><span class="sub" style="color:var(--ink-2)">自分の成長を振り返るための月次レポートです。月の終わりに書くと、提案にも使われます。</span></article>
    <article class="card"><div class="card-head"><h2>${Number(mk.slice(0, 4))}年${Number(mk.slice(5))}月のレポート</h2></div>
      <div class="label" style="margin-bottom:4px"><span class="badge done">伸びたこと</span></div><textarea class="ta" id="grGrew" placeholder="例：朝の冷水シャワーが習慣になり、午前のエネルギーが上がった">${esc(g.grew || '')}</textarea>
      <div class="label" style="margin:10px 0 4px"><span class="badge todo">繰り返し詰まっていること</span></div><textarea class="ta" id="grStuck" placeholder="例：会食の次の日はエネルギーが60を切る">${esc(g.stuck || '')}</textarea>
      <div class="label" style="margin:10px 0 4px"><span class="badge count">次に試すこと</span></div><textarea class="ta" id="grNext" placeholder="例：会食の前に白湯と塩、翌朝は外歩き15分">${esc(g.next || '')}</textarea>
      <div class="label" style="margin:10px 0 4px"><span class="badge mute">目標</span></div><textarea class="ta" id="grGoal" placeholder="例：ハイエネルギーの日を月15日">${esc(g.goal || '')}</textarea>
      <div class="actions" style="justify-content:flex-start"><button class="btn primary" data-act="gr-save" data-month="${mk}">保存する</button></div></article></div>`;
}
function dailyPast() {
  const tlr = state.timeline.slice().reverse().slice(0, 40);
  return `<div class="past">${tlr.map((x) => `<button data-daily-date="${x.date}"><span class="pd">${fmtDate(x.date)}</span><span class="ps">${x.diary ? esc(x.diary) : '内省なし'}<br>エネルギー ${x.energy ?? '–'}・デイリー ${x.doneCount}/8</span><span class="sub">+${Object.values(x.gained).reduce((a, b) => a + b, 0)} XP</span></button>`).join('') || '<div class="empty">まだありません</div>'}</div>`;
}
function syncDraft() {
  const dr = reportDraft();
  if ($('#rpHito')) dr.hitokoto = $('#rpHito').value;
  if ($('#rpText')) dr.text = $('#rpText').value;
  if ($('#rpTomorrow')) dr.tomorrow = $('#rpTomorrow').value;
  if ($('#rpToTasks')) dr.toTasks = $('#rpToTasks').checked;
}
async function saveReport(submit) {
  syncDraft(); const dr = reportDraft();
  const r = await api('/api/report', { method: 'POST', body: { date: viewDate, hitokoto: dr.hitokoto, values: dr.values, text: dr.text, tomorrow: dr.tomorrow, toTasks: dr.toTasks, submit, coach: submit && state.ai.enabled, rest: false } });
  toast(submit ? '送りました。返事を作っています' : '下書きを保存しました', '日');
  apply(r, true);
}
function toast(text, glyph = '・', extra = '') {
  const el = document.createElement('div');
  el.className = 'toast';
  el.innerHTML = `<span class="tg">${esc(glyph)}</span><span>${esc(text)}</span><span class="tx">${esc(extra)}</span>`;
  $('#toasts').append(el);
  setTimeout(() => el.remove(), 3000);
}
function floatXp(stat, amount) {
  const row = document.getElementById(`stat-${stat}`);
  if (!row) return;
  const r = row.getBoundingClientRect();
  const el = document.createElement('div');
  el.className = 'xp-float';
  el.style.left = `${r.left + (row.previousElementSibling ? 16 : 0)}px`;
  el.style.top = `${r.top + 4}px`;
  el.style.color = STAT_COLOR[stat];
  el.textContent = `+${amount}`;
  document.body.append(el);
  setTimeout(() => el.remove(), 1300);
}
const moments = []; let momentOpen = false;
function moment(label, big, sub, numeric = false) { moments.push({ label, big, sub, numeric }); if (!momentOpen) nextMoment(); }
function nextMoment() {
  const m = moments.shift(); const box = $('#modal');
  if (!m) { box.hidden = true; momentOpen = false; return; }
  momentOpen = true; box.hidden = false;
  const big = m.numeric && typeof m.big === 'object'
    ? `<span class="odo"><span class="roll"><span>${m.big.from}</span><span>${m.big.to}</span></span></span>`
    : esc(m.big);
  box.innerHTML = `<div class="moment"><span class="label">${esc(m.label)}</span><div class="moment-big ${m.numeric ? 'numeric' : ''}">${big}</div><div class="moment-rule"></div><div class="moment-sub">${esc(m.sub)}</div><button class="btn gold" data-act="moment-ok">つづける</button></div>`;
  sfx('level');
  setTimeout(() => { const r = box.querySelector('.moment-big').getBoundingClientRect(); sparks(r.left + r.width / 2, r.top + r.height / 2); }, REDUCED ? 0 : 700);
}

let actx = null;
function sfxOld(kind) {
  if (!sound) return;
  actx = actx || new (window.AudioContext || window.webkitAudioContext)();
  const notes = { xp: [1046], level: [523, 784, 1046], ach: [784, 1175], hit: [196] }[kind] || [660];
  notes.forEach((f, i) => {
    const o = actx.createOscillator(); const g = actx.createGain();
    o.type = 'sine'; o.frequency.value = f;
    const t0 = actx.currentTime + i * 0.11;
    g.gain.setValueAtTime(0.0001, t0); g.gain.exponentialRampToValueAtTime(0.12, t0 + 0.015); g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.5);
    o.connect(g).connect(actx.destination); o.start(t0); o.stop(t0 + 0.55);
  });
}

// 報酬は「順番に」見せる。1つずつ音が上がっていく
const PENTA = [523, 587, 659, 784, 880, 1046, 1175, 1318, 1568];
let chain = 0;
function noteOld(i) {
  if (!sound) return;
  actx = actx || new (window.AudioContext || window.webkitAudioContext)();
  const f = PENTA[Math.min(i, PENTA.length - 1)];
  const o = actx.createOscillator(); const g = actx.createGain();
  o.type = 'sine'; o.frequency.value = f;
  const t0 = actx.currentTime;
  g.gain.setValueAtTime(0.0001, t0); g.gain.exponentialRampToValueAtTime(0.1, t0 + 0.01); g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.45);
  o.connect(g).connect(actx.destination); o.start(t0); o.stop(t0 + 0.5);
}

function flyOrb(fromEl, toEl, delay = 0) {
  if (!fromEl || !toEl || REDUCED) return Promise.resolve();
  const a = fromEl.getBoundingClientRect(); const b = toEl.getBoundingClientRect();
  const x0 = a.left + a.width / 2; const y0 = a.top + a.height / 2;
  const x1 = b.left + 24; const y1 = b.top + b.height / 2;
  const orb = document.createElement('div'); orb.className = 'orb'; document.body.append(orb);
  const mx = (x0 + x1) / 2 + (x1 > x0 ? -40 : 40); const my = Math.min(y0, y1) - 80;
  const anim = orb.animate([
    { transform: `translate(${x0}px, ${y0}px) scale(.4)`, opacity: 0 },
    { transform: `translate(${x0}px, ${y0}px) scale(1.2)`, opacity: 1, offset: 0.12 },
    { transform: `translate(${mx}px, ${my}px) scale(1)`, opacity: 1, offset: 0.55 },
    { transform: `translate(${x1}px, ${y1}px) scale(.5)`, opacity: .2 },
  ], { duration: 720, delay, easing: 'cubic-bezier(.65,0,.35,1)', fill: 'both' });
  return anim.finished.then(() => orb.remove());
}

function sparks(x, y) {
  if (REDUCED) return;
  const cv = $('#fx'); const ctx = cv.getContext('2d'); const dpr = devicePixelRatio || 1;
  cv.width = innerWidth * dpr; cv.height = innerHeight * dpr; ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const ps = Array.from({ length: 36 }, (_, i) => { const a = (i / 36) * Math.PI * 2 + Math.random() * 0.2; const v = 2.4 + Math.random() * 3.2; return { x, y, vx: Math.cos(a) * v, vy: Math.sin(a) * v, life: 1 }; });
  (function frame() {
    ctx.clearRect(0, 0, innerWidth, innerHeight);
    let alive = false;
    for (const p of ps) {
      if (p.life <= 0) continue; alive = true;
      const px = p.x; const py = p.y;
      p.vx *= 0.94; p.vy *= 0.94; p.x += p.vx; p.y += p.vy; p.life -= 0.022;
      ctx.strokeStyle = `rgba(243,192,91,${Math.max(0, p.life)})`; ctx.lineWidth = 1.2;
      ctx.beginPath(); ctx.moveTo(px, py); ctx.lineTo(p.x + p.vx * 2, p.y + p.vy * 2); ctx.stroke();
    }
    if (alive) requestAnimationFrame(frame); else ctx.clearRect(0, 0, innerWidth, innerHeight);
  })();
}

function statPulse(k, prevStat, nextStat) {
  const card = document.getElementById(`stat-${k}`);
  if (!card) return;
  card.classList.remove('receive'); void card.offsetWidth; card.classList.add('receive');
  const bar = card.querySelector('.thin i');
  if (bar) {
    if (nextStat.lv > prevStat.lv) { bar.style.transition = 'none'; bar.style.width = '0%'; void bar.offsetWidth; bar.style.transition = ''; bar.style.width = pct(nextStat.cur / nextStat.next); }
    bar.classList.remove('glint'); void bar.offsetWidth; bar.classList.add('glint');
  }
  const xp = card.querySelector('.stat-xp');
  if (xp) { const span = document.createElement('span'); xp.innerHTML = ''; xp.append(span); span.dataset.v = nextStat.lv > prevStat.lv ? 0 : prevStat.cur; countUp(span, nextStat.cur); xp.append(` / ${nextStat.next}`); }
}

const wait = (ms) => new Promise((r) => setTimeout(r, REDUCED ? 0 : ms));
async function celebrate(prev, next) {
  if (prev.date !== next.date) return;
  chain = 0;
  const steps = [];
  // 1) 新しく達成したクエスト：チェックが弾み、光の粒がステータスへ飛ぶ
  const before = new Set(prev.day.dailies.filter((q) => q.done).map((q) => q.id));
  for (const q of next.day.dailies) {
    if (q.done && !before.has(q.id)) steps.push(async () => {
      const row = document.getElementById(`q-${q.id}`);
      row?.classList.add('just'); note(chain++);
      await flyOrb(row?.querySelector('.ring-s'), document.getElementById(`stat-${q.stat}`));
      statPulse(q.stat, prev.stats[q.stat], next.stats[q.stat]);
    });
  }
  // 2) クエスト以外の経験値（記録した分など）
  const questStats = new Set(next.day.dailies.filter((q) => q.done && !before.has(q.id)).map((q) => q.stat));
  for (const k of STAT_KEYS) {
    const diff = next.stats[k].total - prev.stats[k].total;
    if (diff > 0 && !questStats.has(k)) steps.push(async () => { floatXp(k, diff); note(chain++); statPulse(k, prev.stats[k], next.stats[k]); });
  }
  // 3) メインクエスト
  if (next.day.main?.done && !prev.day.main?.done) steps.push(async () => { note(chain++); toast(`メインクエスト　${next.day.main.title}`, '主', '+40'); });
  // 4) ボスに一撃
  const pw = prev.week; const nw = next.week;
  if (nw.boss && pw.boss?.id === nw.boss.id && nw.count > pw.count && !nw.defeatedOn) steps.push(async () => {
    note(chain++);
    const sig = $('#bossSigil'); sig?.classList.remove('hit'); void sig?.offsetWidth; sig?.classList.add('hit');
    toast(`${nw.boss.name}に一撃`, '撃', `残り ${nw.boss.target - nw.count}`);
  });
  // 5) 実績
  const had = new Set(prev.achievements.filter((a) => a.unlockedOn).map((a) => a.id));
  for (const a of next.achievements) if (a.unlockedOn && !had.has(a.id)) steps.push(async () => { note(chain++); toast(`実績　${a.name}`, a.glyph); });
  const newAllClearAch = next.achievements.some((a) => a.id === 'allclear_1' && a.unlockedOn) && !had.has('allclear_1');
  if (next.day.allClear && !prev.day.allClear && !newAllClearAch) steps.push(async () => { note(chain++); toast('全クリア', '冠', '全 +10'); });
  if (next.character.streak > prev.character.streak) steps.push(async () => {});
  if (next.day.energy != null && (prev.day.energy == null || next.day.energy > prev.day.energy)) steps.push(async () => { const el = $('#energyNum'); if (el) { el.classList.remove('streak-pulse'); void el.offsetWidth; el.classList.add('streak-pulse'); } });
  if ((prev.day.energy ?? 0) < 80 && (next.day.energy ?? 0) >= 80) moment('HIGH ENERGY', `${next.day.energy}`, '今日のエネルギーが80を超えました', false);
  if (!prev.morning && next.morning && next.date === next.today) steps.push(async () => toast('今日の作戦が届きました', '朝'));
  if (!prev.day.review?.coach && next.day.review?.coach) steps.push(async () => toast('返事が届きました', '書'));
  if ((!prev.advice && next.advice) || (prev.advice && next.advice && prev.advice.at !== next.advice.at)) steps.push(async () => toast('提案が届きました', '案'));

  for (const s of steps) { await s(); await wait(260); }

  // 6) 大きな瞬間（最後にまとめて）
  for (const k of STAT_KEYS) if (next.stats[k].lv > prev.stats[k].lv) moment('LEVEL UP', { from: prev.stats[k].lv, to: next.stats[k].lv }, `${next.stats[k].name}が上がった`, true);
  if (next.character.level > prev.character.level) $('#lvNum')?.classList.add('bump');
  if (next.day.perfect && !prev.day.perfect) moment('PERFECT DAY', 'パーフェクト', '今日のクエストをやり切った。全ステータス +10 XP');
  if (nw.defeatedOn && !pw.defeatedOn && nw.boss) moment('BOSS DEFEATED', nw.boss.name, `${next.stats[nw.boss.stat].name} +${nw.boss.xp} XP`);
}
let bodyDay = null;
let bodyData = null;
let bodyLoading = false;
function bodyLiveLine(fetched) {
  const h = backend?.health || {};
  if (backend?.settings.google) {
    const at = h.liveAt ? h.liveAt.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' }) : '';
    return `<p class="sub">今日と昨日は Google から直接取り込み${at ? `（${esc(at)}）` : ''}。「最新にする」で取り直し。${h.liveError ? `<b>取り込みに失敗: ${esc(h.liveError)}</b>` : ''}</p>`;
  }
  return `<p class="sub">最終取り込み ${esc(fetched)}（1日4回：6・12・18・24時）。<button class="btn sm" data-act="google-connect">Google とつないで常に最新にする</button></p>`;
}
async function loadBody(force = false) {
  if (!GH || !backend?.healthSummary || bodyLoading) return;
  bodyLoading = true;
  try { bodyData = await backend.healthSummary(force); } catch { /* 通信できないときは前の表示のまま */ }
  bodyLoading = false;
  if (page === 'body') renderBody();
}
const BODY_DAILY = [
  ['daily-resting-heart-rate', '安静時心拍', 'bpm'],
  ['daily-heart-rate-variability', 'HRV', 'ms'],
  ['daily-oxygen-saturation', '血中酸素', '%'],
  ['daily-respiratory-rate', '呼吸数', '回/分'],
  ['daily-sleep-temperature-derivations', '皮膚温の変化', '℃'],
  ['daily-vo2-max', '最大酸素摂取量', ''],
];
function numIn(o) {
  if (o == null) return null;
  if (typeof o === 'number') return o;
  if (typeof o === 'string') { const n = Number(o); return Number.isFinite(n) ? n : null; }
  if (typeof o === 'object') for (const k of Object.keys(o)) { if (/date|time|offset/i.test(k)) continue; const v = numIn(o[k]); if (v != null) return v; }
  return null;
}
function hrChart(hr5) {
  const vals = (hr5 || []).filter((v) => v != null);
  if (!vals.length) return '<p class="sub">まだ心拍のデータがありません</p>';
  const lo = Math.max(30, Math.min(...vals) - 5), hi = Math.max(...vals) + 5;
  const W = 288, H = 90, y = (v) => H - ((v - lo) / (hi - lo)) * H;
  let d = '', pen = false;
  hr5.forEach((v, i) => { if (v == null) { pen = false; return; } d += `${pen ? 'L' : 'M'}${i},${y(v).toFixed(1)}`; pen = true; });
  const ticks = [0, 6, 12, 18, 24].map((h) => `<span>${h}時</span>`).join('');
  return `<svg class="hr-chart" viewBox="0 -4 ${W} ${H + 8}" preserveAspectRatio="none" role="img" aria-label="心拍の1日の流れ"><path d="${d}"/></svg><div class="hr-scale"><span>${hi}</span><span>${lo}</span></div><div class="hr-ticks">${ticks}</div>`;
}
// Edge の睡眠1回ぶんを、寝た・起きた・眠った分・段階ごとの分にする
const STAGE = { DEEP: ['深い', '#5b6cff'], REM: ['レム', '#4fc3f7'], LIGHT: ['浅い', '#8fb3ff'], AWAKE: ['目覚め', '#f2a65a'] };
const jhm = (iso) => new Date(iso).toLocaleTimeString('en-GB', { timeZone: 'Asia/Tokyo', hour: '2-digit', minute: '2-digit' });
function sleepOf(list) {
  const ss = (list || []).filter((x) => x.interval?.startTime && x.interval?.endTime).sort((a, b) => Date.parse(b.interval.endTime) - Date.parse(a.interval.endTime));
  const x = ss.find((v) => (Date.parse(v.interval.endTime) - Date.parse(v.interval.startTime)) >= 3 * 3600e3) || ss[0]; if (!x) return null;
  const st = Date.parse(x.interval.startTime); const en = Date.parse(x.interval.endTime); const by = { DEEP: 0, REM: 0, LIGHT: 0, AWAKE: 0 };
  for (const g of x.stages || []) { const k = by[g.type] != null ? g.type : 'LIGHT'; by[k] += (Date.parse(g.endTime) - Date.parse(g.startTime)) / 60000; }
  const inBed = (en - st) / 60000; const asleep = (x.stages || []).length ? inBed - by.AWAKE : inBed;
  return { bed: jhm(x.interval.startTime), wake: jhm(x.interval.endTime), st, en, inBed, asleep, by, stages: x.stages || [] };
}
const hmTxt = (min) => `${Math.floor(min / 60)}時間${String(Math.round(min % 60)).padStart(2, '0')}分`;
function sleepBar(sl) {
  if (!sl?.stages.length) return '';
  const row = { AWAKE: 0, REM: 1, LIGHT: 2, DEEP: 3 }; const W = 300; const H = 64; const span = sl.en - sl.st;
  const rects = sl.stages.map((g) => { const x = ((Date.parse(g.startTime) - sl.st) / span) * W; const w = Math.max(0.6, ((Date.parse(g.endTime) - Date.parse(g.startTime)) / span) * W); const r = row[g.type] ?? 2; return `<rect x="${x.toFixed(1)}" y="${r * 16}" width="${w.toFixed(1)}" height="14" rx="2" fill="${(STAGE[g.type] || STAGE.LIGHT)[1]}"/>`; }).join('');
  return `<svg class="sl-bar" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" role="img" aria-label="睡眠の段階">${rects}</svg><div class="sl-axis"><span>${sl.bed}</span><span>${sl.wake}</span></div>`;
}
const VO2_LV = { POOR: 'とても低い', FAIR: '低い', AVERAGE: 'ふつう', GOOD: '良い', VERY_GOOD: 'とても良い', EXCELLENT: '最高' };
function renderBody() {
  const box = $('#bodyView'); if (!box) return;
  if (page !== 'body') return;
  if (!GH) { box.innerHTML = '<div class="card"><p>体のデータは GitHub 版の LIFE QUEST で見られます。</p></div>'; return; }
  if (!bodyData && !bodyLoading) { loadBody(); }
  if (!bodyData) { box.innerHTML = `<div class="card"><p class="sub">${bodyLoading ? '読み込み中…' : 'まだデータがありません。Fitbit Edge を着けて、Google Health アプリを開くと届きます。'}</p></div>`; return; }
  const days = Object.keys(bodyData).sort();
  if (!bodyDay || !bodyData[bodyDay]) bodyDay = days[days.length - 1];
  const d = bodyData[bodyDay];
  const i = days.indexOf(bodyDay);
  const hr = d.heartRate;
  const tile = (label, value, unit = '', note = '') => `<div class="b-tile"><span class="b-lab">${esc(label)}</span><b>${value ?? '—'}</b><span class="b-unit">${esc(unit)}</span>${note ? `<span class="b-note">${esc(note)}</span>` : ''}</div>`;
  const dailyTiles = BODY_DAILY.map(([k, lab, unit]) => { const v = numIn(d.daily?.[k]?.[0]); return tile(lab, v == null ? null : Math.round(v * 10) / 10, unit); }).join('');
  const sl = sleepOf(d.sleep);
  const vo2 = d.daily?.['daily-vo2-max']?.[0]; const vo2Lv = VO2_LV[vo2?.cardioFitnessLevel] || '';
  const exList = (d.exercise || []).slice().sort((a, b) => Date.parse(a.interval?.startTime) - Date.parse(b.interval?.startTime)).map((e) => { const ms = e.metricsSummary || {}; const min = e.activeDuration ? Math.round(parseFloat(e.activeDuration) / 60) : Math.round((Date.parse(e.interval.endTime) - Date.parse(e.interval.startTime)) / 60000); const km = ms.distanceMillimeters ? (ms.distanceMillimeters / 1e6).toFixed(2) : '';
    return `<div class="ex-row"><b>${esc(e.displayName || EX_NAME[e.exerciseType] || '運動')}</b><span>${jhm(e.interval.startTime)}</span><span>${min}分</span><span>${km ? `${km}km` : ''}</span><span>${ms.caloriesKcal ? `${ms.caloriesKcal}kcal` : ''}</span><span>${ms.averageHeartRateBeatsPerMinute ? `平均${ms.averageHeartRateBeatsPerMinute}bpm` : ''}</span></div>`; }).join('');
  const fetched = d.fetchedAt ? new Date(d.fetchedAt).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
  const recent = days.slice(-14).reverse().map((k) => { const x = bodyData[k]; const rhr = numIn(x.daily?.['daily-resting-heart-rate']?.[0]); const hrv = numIn(x.daily?.['daily-heart-rate-variability']?.[0]); return `<tr data-bodyday="${k}" class="${k === bodyDay ? 'on' : ''}"><td>${fmtDate(k)}</td><td>${(() => { const q = sleepOf(x.sleep); return q ? hmTxt(q.asleep) : '—'; })()}</td><td>${rhr ?? '—'}</td><td>${hrv == null ? '—' : Math.round(hrv)}</td><td>${x.steps ? x.steps.toLocaleString() : '—'}</td></tr>`; }).join('');
  box.innerHTML = `
    <div class="b-head">
      <button class="b-btn" data-bodynav="-1" ${i <= 0 ? 'disabled' : ''} aria-label="前の日">‹</button>
      <h2>${fmtDate(bodyDay)}</h2>
      <button class="b-btn" data-bodynav="1" ${i >= days.length - 1 ? 'disabled' : ''} aria-label="次の日">›</button>
      <button class="b-btn b-reload" data-bodyreload>最新にする</button>
    </div>
    ${bodyLiveLine(fetched)}${(() => { const k = (d.hr5 || []).map((v, i) => (v == null ? -1 : i)).filter((i) => i >= 0).pop(); if (k == null) return ''; const t = k * 5 + 5; return `<p class="b-last">Edge のデータは <b>${String(Math.floor(t / 60) % 24).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}</b> ごろまで Google に届いています。これより新しい歩数は、スマホの Google Health アプリを開いて Edge を同期すると入ります</p>`; })()}
    <div class="card"><div class="sec-head"><h3>心拍</h3><span class="sub">${hr ? `${hr.count.toLocaleString()}件・2秒ごと` : ''}</span></div>
      <div class="b-tiles">${tile('平均', hr?.avg, 'bpm')}${tile('最低', hr?.min, 'bpm')}${tile('最高', hr?.max, 'bpm')}</div>
      <div class="hr-wrap">${hrChart(d.hr5)}</div></div>
    <div class="card"><div class="sec-head"><h3>睡眠</h3><span class="sub">${sl ? `${sl.bed} 〜 ${sl.wake}` : ''}</span></div>
      ${sl ? `<div class="sl-top"><b>${hmTxt(sl.asleep)}</b><span>眠った時間（ベッドにいた時間 ${hmTxt(sl.inBed)}）</span></div>${sleepBar(sl)}
      <div class="sl-legend">${['DEEP', 'LIGHT', 'REM', 'AWAKE'].map((k) => `<span><i style="background:${STAGE[k][1]}"></i>${STAGE[k][0]} ${Math.round(sl.by[k])}分</span>`).join('')}</div>` : '<p class="sub">この日の睡眠のデータはありません</p>'}</div>
    <div class="card"><div class="sec-head"><h3>夜の回復</h3><span class="sub">寝ている間に測るもの</span></div>
      <div class="b-tiles">${dailyTiles}</div>${vo2Lv ? `<p class="sub">有酸素の体力（最大酸素摂取量）: ${vo2Lv}</p>` : ''}</div>
    <div class="card"><div class="sec-head"><h3>活動</h3></div>
      <div class="b-tiles">${tile('歩数', d.steps?.toLocaleString(), '歩')}${tile('距離', d.distanceKm ? d.distanceKm.toFixed(2) : null, 'km')}${tile('アクティブゾーン', d.activeZoneMinutes, '分')}${tile('活動時間', d.activeMinutes, '分')}${tile('座っていた時間', d.sedentaryMinutes, '分')}</div></div>
    <div class="card"><div class="sec-head"><h3>運動</h3><span class="sub">${(d.exercise || []).length}回</span></div>
      ${exList || '<p class="sub">この日の運動の記録はありません</p>'}</div>
    <div class="card"><div class="sec-head"><h3>最近14日</h3><span class="sub">行を押すとその日へ</span></div>
      <div class="b-table-wrap"><table class="b-table"><thead><tr><th>日付</th><th>睡眠</th><th>安静時心拍</th><th>HRV</th><th>歩数</th></tr></thead><tbody>${recent}</tbody></table></div></div>`;
}
document.addEventListener('click', (ev) => {
  const nav = ev.target.closest('[data-bodynav]');
  if (nav && bodyData) { const days = Object.keys(bodyData).sort(); const i = days.indexOf(bodyDay) + Number(nav.dataset.bodynav); if (days[i]) { bodyDay = days[i]; renderBody(); } return; }
  if (ev.target.closest('[data-bodyreload]')) { loadBody(true); return; }
  const row = ev.target.closest('[data-bodyday]');
  if (row) { bodyDay = row.dataset.bodyday; renderBody(); }
});

// ── 内省 ──
const QUESTIONS = ['今日いちばん心が動いた瞬間は？', '今日の自分に、ひとこと声をかけるなら？', '今日やらなくてよかったことは？', '今日ありがたかったことを1つ', '事実と解釈がごちゃ混ぜになった場面は？', '今日の自分は、何を大事にしていた？', '体の調子はどうだった？', '明日の自分に引き継ぎたいことは？', '今日いちばん楽しかったことは？', '10年後の自分が今日を見たら、何と言う？'];
let qShift = 0;
function nightQuestions() {
  const d = state.day; const out = [];
  if (d.energy != null && d.energy >= 80) out.push(`今日のエネルギーは ${d.energy}。何がよかったと思う？`);
  if (d.energy != null && d.energy < 50) out.push(`今日のエネルギーは ${d.energy}。体の調子はどうだった？（事実だけ書く）`);
  if (d.main?.done) out.push(`「${d.main.title}」を達成。やる前とやった後で、何が変わった？`);
  if (d.main && !d.main.done) out.push(`「${d.main.title}」は今日は進まなかった。進まなかった理由は何？（責めずに事実だけ書く）`);
  const miss = d.dailies.filter((q) => !q.done && q.id !== 'reflect');
  if (d.perfect) out.push('今日はパーフェクト。いちばんよかった習慣はどれ？');
  else if (miss.length && miss.length <= 3) out.push(`「${QUEST_SHORT[miss[0].id] || miss[0].title}」が残った。明日できる形にするなら、どう小さくする？`);
  const seed = Number(viewDate.replace(/-/g, ''));
  for (let i = 0; i < QUESTIONS.length; i += 1) out.push(QUESTIONS[(seed + i * 3) % QUESTIONS.length]);
  return [...new Set(out)];
}
function renderDaily() {
  if (page !== 'reflect') return;
  $('#reflectTabs').innerHTML = Object.entries(DAILY_SUB).map(([k, v]) => `<button class="${dailySub === k ? 'on' : ''}" data-dsub="${k}">${v}${k === 'input' && (state.unsubmitted || []).length ? `<i>${state.unsubmitted.length}</i>` : ''}</button>`).join('');
  const body = $('#reflectBody');
  const keep = document.activeElement && body.contains(document.activeElement) ? document.activeElement.id : null;
  if (dailySub === 'input') body.innerHTML = dailyInput();
  else if (dailySub === 'calendar') body.innerHTML = dailyCalendar();
  else if (dailySub === 'week') body.innerHTML = dailyWeek();
  else if (dailySub === 'growth') body.innerHTML = dailyGrowth();
  else body.innerHTML = dailyPast();
  if (keep) { const el = document.getElementById(keep); if (el) { el.focus(); if (el.setSelectionRange && el.value) el.setSelectionRange(el.value.length, el.value.length); } }
}
function coachHtml(rv) {
  if (!rv) return '';
  if (rv.requested && !rv.coach) return '<article class="card letter"><p class="wait">返事を作っています（1〜2分）</p></article>';
  if (!rv.coach) return '';
  const lines = rv.coach.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => { const m = l.match(/^(良かった|気づき|問い|明日の一手)\s*[:：]\s*(.+)$/); return m ? `<div class="coach-line"><b>${m[1]}</b><span>${esc(m[2])}</span></div>` : `<div class="coach-line"><b></b><span>${esc(l)}</span></div>`; }).join('');
  return `<article class="card letter"><div class="card-head"><h2>返事</h2><span class="sub">${rv.auto ? '夜の自動ふりかえり' : ''}</span></div>${lines}</article>`;
}
function dailyInput() {
  const d = state.day; const rv = d.review || {}; const dr = reportDraft();
  const doneQ = d.dailies.filter((q) => q.done);
  const unsub = (state.unsubmitted || []).filter((x) => x !== viewDate);
  const qs = nightQuestions(); const q = qs[qShift % qs.length];
  const otd = state.onThisDay || [];
  const streak = state.character.counters?.reflectStreak;
  return `<div class="rp">
    ${otd.length ? `<div class="otd-wrap">${otd.map((o) => `<button class="otd" data-daily-date="${o.date}">${o.photo ? `<img data-src="${photoUrl(o.date, o.photo)}" alt="">` : ''}<span><b>${esc(o.label)}の自分</b><i>${esc(o.text || '写真だけの日')}</i></span></button>`).join('')}</div>` : ''}
    ${unsub.length ? `<div class="unsub">まだ書いていない日　${unsub.slice(-5).map((x) => `<button class="chip" data-daily-date="${x}">${fmtShort(x)}</button>`).join('')}</div>` : ''}
    <article class="card day-sum"><div class="ds-energy"><b class="${d.energy >= 80 ? 'hi' : ''}">${d.energy ?? '?'}</b><span>エネルギー</span></div>
      <div class="ds-body"><div class="ds-title">${fmtDate(viewDate)}${rv.submittedAt ? '<span class="badge gold">書いた</span>' : ''}${streak > 1 ? `<span class="badge">${streak}日連続</span>` : ''}</div>
      <div class="ds-chips">${doneQ.map((x) => `<span>${esc(QUEST_SHORT[x.id] || x.title)}</span>`).join('') || '<span class="none">クエストはまだ</span>'}</div>
      ${d.main ? `<div class="sub">メイン：${esc(d.main.title)}${d.main.done ? '（達成）' : ''}</div>` : ''}</div>
      ${(d.photos || []).length ? `<img class="ds-photo" data-src="${photoUrl(viewDate, d.photos[0].id)}" alt="" data-view="${d.photos[0].id}">` : ''}</article>
    <article class="card"><label class="step" for="rpHito"><i>1</i>今日をひとことで</label>
      <input class="in big" id="rpHito" placeholder="例：よく歩いた日" value="${esc(dr.hitokoto)}" maxlength="80">
      <div class="step"><i>2</i>今夜の問い</div>
      <div class="qcard"><p>${esc(q)}</p><div><button class="chip" data-act="q-use" data-q="${esc(q)}">この問いに答える</button><button class="chip ghost" data-act="q-next">別の問い</button></div></div>
      <textarea class="ta" id="rpText" rows="5" placeholder="思いついたことを書いてください。事実と解釈を分けて書くと、あとで読み返しやすくなります">${esc(dr.text)}</textarea>
      <div class="step"><i>3</i>今日できた「あり方」<span class="sub">いくつでも</span></div>
      <div class="values">${VALUES.map((v) => `<button class="vchip ${dr.values.includes(v.id) ? 'on' : ''}" data-value="${v.id}" style="--c:${v.c}">${v.id}</button>`).join('')}</div>
      <div class="step"><i>4</i>明日の一手<label class="sub right"><input type="checkbox" id="rpToTasks" ${dr.toTasks ? 'checked' : ''}> やることに入れる</label></div>
      <textarea class="ta" id="rpTomorrow" rows="2" placeholder="1行に1つ書きます">${esc(dr.tomorrow)}</textarea>
      <div class="submit-row"><button class="link-btn" data-act="rp-rest">${rv.rest ? '休みを取り消す' : '今日は休む'}</button><span class="grow"></span><button class="btn" data-act="rp-save">下書き</button><button class="btn gold" data-act="rp-submit">${rv.submittedAt ? '書き直して送る' : '送る'}</button></div></article>
    ${coachHtml(rv)}
  </div>`;
}

// ── 自分 ──
function pastVoice() {
  const xs = state.timeline.filter((x) => x.diary && x.date !== state.today);
  if (!xs.length) return { d: '', t: ['頑張らない。引き算する。', 'まず観測。事実と解釈を分ける。', '質を追う。長い報酬を選ぶ。'][Math.floor(Math.random() * 3)] };
  const x = xs[Math.floor(Math.random() * xs.length)];
  return { d: fmtDate(x.date), t: x.diary };
}
function insightCard(i) {
  const cat = CATS.find((c) => c.id === i.cat);
  if (!i.unlocked) return `<div class="ins locked">${tileHtml(i.cat, 'var(--card-3)')}<div><b>${esc(i.a)}は、どうなる？</b><span>あと${i.need}日ぶんの記録で分かる（今 ${i.nA}日 と ${i.nB}日）</span></div></div>`;
  const bar = (v, on) => `<div class="cmp"><i style="width:${(v / 5) * 100}%;background:${on ? cat.color : 'var(--ink-3)'}"></i><b>${v.toFixed(1)}</b></div>`;
  return `<div class="ins ${i.diff >= 0.3 ? 'up' : i.diff <= -0.3 ? 'down' : ''}">${tileHtml(i.cat, cat.color)}<div><b>${esc(insTitle(i))}${Math.abs(i.diff) >= 0.3 ? `<em>${i.diff > 0 ? '+' : ''}${i.diff.toFixed(1)}</em>` : ''}</b>
    <div class="cmp-row"><span>${esc(i.a)}（${i.nA}日）</span>${bar(i.avgA, true)}</div><div class="cmp-row"><span>${esc(i.b)}（${i.nB}日）</span>${bar(i.avgB, false)}</div></div></div>`;
}
// 日記とアルバム：自分の毎日を1冊にして読み返す
var jView = 'diary';
function renderJournal() {
  const tl = (state.timeline || []).slice().reverse();
  const ym = (d) => `${d.slice(0, 4)}年 ${Number(d.slice(5, 7))}月`;
  const group = (rows, fn) => { let cur = ''; return rows.map((x) => { const h = ym(x.date) !== cur ? `<h3 class="j-month"><em>第${chap(x.date)}章</em>${cur = ym(x.date)}</h3>` : ''; return h + fn(x); }).join(''); };
  const shots = tl.reduce((a, x) => a + (x.photos?.length || (x.photo ? 1 : 0)), 0); const first = (state.timeline || [])[0]?.date || state.today;
  const chap = (d) => (Number(d.slice(0, 4)) - Number(first.slice(0, 4))) * 12 + Number(d.slice(5, 7)) - Number(first.slice(5, 7)) + 1;
  const top = `<div class="j-top"><b>${dayNo(state.today)}</b><span>ページ</span><i>写真 ${shots}枚</i></div>`;
  const tabs = `<div class="seg j-tabs"><button class="${jView === 'diary' ? 'on' : ''}" data-jview="diary">日記</button><button class="${jView === 'album' ? 'on' : ''}" data-jview="album">アルバム</button><button class="${jView === 'report' ? 'on' : ''}" data-jview="report">レポート</button><button class="${jView === 'coach' ? 'on' : ''}" data-jview="coach">コーチ</button></div>`;
  let body = '';
  if (jView === 'coach') {
    const chat = (state.chat || []).slice().reverse();
    body = `<div class="ask"><textarea id="askText" class="in" rows="2" placeholder="例：最近よく眠れているのは、何をした日？"></textarea><div class="ask-b"><button type="button" class="btn" data-act="ask-mic">${MIC}</button><button type="button" class="btn gold" data-act="ask-send">コーチに聞く</button></div></div>
      ${chat.map((c) => `<article class="qa"><p class="qa-q">${esc(c.q)}</p>${c.a ? `<p class="qa-a">${esc(c.a)}</p>` : '<p class="qa-a wait">考えています（1〜2分）</p>'}</article>`).join('')}`;
  } else if (jView === 'report') {
    const reps = Object.values(state.reports || {}).sort((a, b) => b.from.localeCompare(a.from));
    const md = (d) => `${Number(d.slice(5, 7))}/${Number(d.slice(8))}`;
    body = dashHtml() + (reps.length ? reps.map((r) => `<article class="rep"><div class="rep-h"><i>${md(r.from)} 〜 ${md(r.to)}</i><h3>${esc(r.title)}</h3></div>
      <div class="rep-stats"><span><b>${r.stats?.days ?? 0}</b>日</span><span><b>${r.stats?.quests ?? 0}</b>クエスト</span><span><b>${(r.stats?.steps ?? 0).toLocaleString()}</b>歩</span><span><b>${r.stats?.photos ?? 0}</b>枚</span></div>
      <p class="rep-story">${esc(r.story)}</p>
      ${(r.good || []).map((g) => `<p class="rep-l"><b>できた</b>${esc(g)}</p>`).join('')}
      ${r.pattern ? `<p class="rep-l"><b>傾向</b>${esc(r.pattern)}</p>` : ''}${r.money ? `<p class="rep-l"><b>お金</b>${esc(r.money)}</p>` : ''}
      ${r.next ? `<p class="rep-l next"><b>来週の一手</b>${esc(r.next)}</p>` : ''}${r.question ? `<p class="rep-q">${esc(r.question)}</p>` : ''}</article>`).join('') : '<div class="empty">週が終わると、ここにレポートが届きます</div>');
  } else if (jView === 'diary') {
    const rows = tl.filter((x) => x.diary || x.hito || x.photo);
    const wrote = !!state.day.review?.submittedAt && viewDate === state.today;
    body = `<button class="btn gold j-write" data-act="mic">話して刻む</button>
      ${rows.length ? `<div class="j-list">${group(rows, (x) => { const d = new Date(`${x.date}T12:00:00+09:00`);
        return `<button class="j-day" data-daily-date="${x.date}"><span class="j-date"><b>${d.getDate()}</b><i>${WD[d.getDay()]}</i><em>p.${dayNo(x.date)}</em></span><span class="j-body">${x.photo ? `<img loading="lazy" data-src="${photoUrl(x.date, x.photo)}" alt="">` : ''}${x.hito ? `<strong>${esc(x.hito)}</strong>` : ''}${x.diary ? `<span class="j-text">${esc(x.diary.replace(/【問い】[^\n]*\n?/g, ''))}</span>` : (x.hito ? '' : '<span class="j-text dim">写真だけの日</span>')}</span></button>`; })}</div>` : '<div class="empty">日記を書くと、ここに1日ずつ並びます</div>'}`;
  } else {
    const rows = tl.filter((x) => x.photo);
    const n = rows.reduce((a, x) => a + (x.photos?.length || 1), 0);
    body = `<button class="btn gold j-write" data-act="photo">写真を足す</button><p class="j-note">いま開いている日（${fmtDate(viewDate)}）に入ります。まとめて選べます</p>
      ${rows.length ? `<div class="j-album">${group(rows, (x) => `<div class="j-shots" data-n="${(x.photos || [x.photo]).length}">${(x.photos || [x.photo]).map((id, i) => `<button data-album="${x.date}" data-id="${id}"><img loading="lazy" data-src="${photoUrl(x.date, id)}" alt="">${i === 0 ? `<i>${Number(x.date.slice(8))}日</i>` : ''}</button>`).join('')}</div>`)}</div><p class="j-note">${n}枚</p>` : '<div class="empty">写真を入れると、ここがアルバムになります</div>'}`;
  }
  $('#journalView').innerHTML = `<div class="journal">${top}${tabs}${body}</div>`;
}
var meOpen = false;
function renderMe() {
  const ch = state.character; const c = ch.counters || {}; const ins = insights();
  localStorage.setItem('lq-ins-seen', String(ins.unlocked));
  const ns = nextStage(ch.level);
  const near = STAT_KEYS.map((k) => ({ k, left: state.stats[k].next - state.stats[k].cur })).sort((a, b) => a.left - b.left)[0];
  const tl = state.timeline; const perfects = tl.filter((x) => x.perfect).length;
  const withE = tl.filter((x) => x.energy != null);
  const best = withE.slice().sort((a, b) => b.energy - a.energy)[0];
  const wdAvg = WD.map((w, i) => { const xs = withE.filter((x) => new Date(`${x.date}T12:00:00+09:00`).getDay() === i); return { w, n: xs.length, v: xs.length ? xs.reduce((a, x) => a + x.energy, 0) / xs.length : null }; }).filter((x) => x.n >= 2).sort((a, b) => b.v - a.v);
  const sleeps = tl.map((x) => x.sleep).filter((v) => v != null);
  const facts = [
    ['記録した日', `${ins.days}`, '日'], ['パーフェクト', `${perfects}`, '日'], ['ハイエネルギー', `${ch.highEnergyDays ?? tl.filter((x) => x.energy >= 80).length}`, '日'],
    ['内省を書いた日', `${ins.diaryDays}`, '日'], ['いちばん調子のいい曜日', wdAvg.length >= 3 ? wdAvg[0].w : '?', wdAvg.length >= 3 ? '曜' : ''], ['平均の睡眠', sleeps.length >= 3 ? (sleeps.reduce((a, b) => a + b, 0) / sleeps.length).toFixed(1) : '?', sleeps.length >= 3 ? '時間' : ''],
  ];
  const found = ins.list.filter((i) => i.unlocked).sort((p, q) => Math.abs(q.diff) - Math.abs(p.diff));
  const locked = ins.list.filter((i) => !i.unlocked).sort((p, q) => p.need - q.need);
  const series = (k) => tl.slice(-30).map((x) => x[k]);
  const r = 34; const cc = 2 * Math.PI * r;
  $('#meView').classList.toggle('open', meOpen);
  $('#meView').innerHTML = `<div class="grid2"><div class="col">
    <article class="card tree-card"><button class="big-tree scene" data-act="tree" aria-label="木をつつく">${sceneSvg()}</button><div id="leafWord" class="leaf-word" hidden></div>
      <div class="tree-meta">${faceHtml('lg')}<div class="protag">主人公</div><div class="pname">${esc(ch.name)}</div><div class="lvl">Lv <b>${ch.level}</b><span>${stageOf(ch.level)}・${ins.days}日目</span></div><div class="sub">${ns ? `Lv ${ns[0]} で「${ns[1]}」に育つ` : 'いちばん大きく育ちました'}・あと ${near.left} XP（${esc(state.stats[near.k].name)}）で次のレベル</div></div>
      <div class="legend"><span>金のマフラーの人があなた。元気が減ると座り、なくなると倒れる</span><span>木はレベルで育つ</span><span>葉は今日のクエストで茂る</span><span>蛍は今日クリアした数</span><span>花はパーフェクトの日</span><span>空の光は今日のエネルギー</span></div>
      ${(() => { const st = streak(); const f = forestHtml(); return `<div class="me-streak"><span>${FLAME}<b>${st.n}</b>日連続</span><span>最長 <b>${st.best}</b>日</span><span>休み札 <b>${st.freeze}</b>枚</span></div><div class="forest-h">森<i>ミッションをやった日に木が1本立ちます</i></div>${f.html}`; })()}
      <div class="mstats">${STAT_KEYS.map((k) => { const s = state.stats[k]; return `<div class="mstat"><div class="stat-name"><i style="background:${STAT_COLOR[k]}"></i>${esc(s.name)}<b>Lv ${s.lv}</b><span>${s.cur} / ${s.next}</span></div><div class="thin"><i style="width:${pct(s.cur / s.next)};background:${STAT_COLOR[k]}"></i></div></div>`; }).join('')}</div>
      <button class="link-btn me-more" data-act="me-more">${meOpen ? '閉じる' : 'これまでの記録と傾向を見る'}</button></article>
    <article class="card"><div class="card-head"><h2>これまでの記録</h2><span class="sub">累計 ${ch.totalXp.toLocaleString()} XP</span></div>
      <div class="facts">${facts.map(([n, v, u]) => `<div><b>${v}<small>${u}</small></b><span>${n}</span></div>`).join('')}</div>
      ${best ? `<button class="best" data-goto-day="${best.date}"><span>いちばん調子がよかった日</span><b>${fmtDate(best.date)}・エネルギー ${best.energy}</b>${CHEV}</button>` : ''}</article>
    <article class="card charts"><div class="card-head"><h2>30日の流れ</h2></div>${[['エネルギー', series('energy'), '', '#f3c05b'], ['体感', series('mood'), ' / 5', '#f08a6c'], ['睡眠', series('sleep'), ' 時間', '#8aa8ff'], ['歩数', series('steps'), ' 歩', '#5fcfae']].map(([n, v, u, col]) => spark(n, v, u, col)).join('')}</article>
  </div><div class="col">
    <article class="card know"><div class="know-ring"><svg viewBox="0 0 80 80"><circle class="bg" cx="40" cy="40" r="${r}"/><circle class="fg" cx="40" cy="40" r="${r}" stroke-dasharray="${cc}" stroke-dashoffset="${cc * (1 - ins.score / 100)}" transform="rotate(-90 40 40)"/></svg><b>${ins.score}<small>%</small></b></div>
      <div><div class="know-k">分かったことの割合</div><div class="know-t">${ins.label}</div><div class="sub">${ins.nextUp ? `次に分かること：${esc(ins.nextUp.a)}と体感の関係（あと${ins.nextUp.need}日）` : '調べている項目はすべて結果が出ています'}</div></div></article>
    <article class="card"><div class="card-head"><h2>調子がいい日の傾向</h2><span class="sub">${found.length} / ${ins.list.length} 判明</span></div>
      <p class="note">毎日の体感エネルギー（1〜5）と記録を見比べて、調子がいい日の共通点を探しています。日数が少ないうちは目安として見てください。</p>
      ${found.map(insightCard).join('')}${locked.map(insightCard).join('')}</article>
    <button class="card link-card" data-go="body">${tileHtml('move', '#e2557a')}<div><b>体のデータ</b><span>心拍・睡眠・HRV（Fitbit）</span></div>${CHEV}</button>
  </div></div>`;
}

// ── 冒険 ──
function renderTrophies() {
  const a = state.achievements; const n = a.filter((x) => x.unlockedOn).length;
  $('#achCard').innerHTML = `<div class="card-head"><h2>実績</h2><span class="sub">${n} / ${a.length}</span></div>
    <div class="ach-grid">${a.slice().sort((p, q) => (q.unlockedOn ? 1 : 0) - (p.unlockedOn ? 1 : 0)).map((x) => `<div class="ach ${x.unlockedOn ? 'on' : ''}"><div class="glyph">${x.unlockedOn ? esc(x.glyph) : '?'}</div><div class="an">${esc(x.name)}</div><div class="ad">${x.unlockedOn ? fmtDate(x.unlockedOn) : esc(x.desc)}</div></div>`).join('')}</div>`;
}
function renderAlbum() {
  const al = state.album || [];
  $('#albumCard').innerHTML = `<div class="card-head"><h2>思い出</h2><span class="sub">${al.length ? `${al.length}日` : ''}</span></div>
    <div class="album">${al.length ? al.map((x) => { const d = new Date(`${x.date}T12:00:00+09:00`); return `<button data-album="${x.date}" data-id="${x.photo}"><img loading="lazy" data-src="${photoUrl(x.date, x.photo)}" alt=""><span>${d.getMonth() + 1}.${d.getDate()}</span></button>`; }).join('') : '<div class="empty">写真を残すと、ここがアルバムになります</div>'}</div>`;
}
function renderAdventure() {
  const ch = state.character; const login = state.todayLogin;
  const day = login ? login.streakDay : ((ch.loginStreak || 0) % 7) + 1;
  $('#loginCard').innerHTML = `<div class="card-head"><h2>毎日の宝箱</h2><span class="sub">${ch.loginStreak || 0}日連続</span></div>
    <div class="login-days">${Array.from({ length: 7 }, (_, i) => { const n = i + 1; const got = login ? n <= day : n < day; return `<div class="${got ? 'got' : ''} ${n === day ? 'now' : ''} ${n === 7 ? 'seven' : ''}"><b>${n}</b>${n === 7 ? '確定' : '日目'}</div>`; }).join('')}</div>
    ${login ? `<p class="note">今日の宝箱　<b class="${RARITY[login.reward.rarity][1]}">${RARITY[login.reward.rarity][0]}</b>　${esc(state.stats[login.reward.stat].name)} +${login.reward.xp} XP。7日目は「すごい」以上が確定。</p>` : '<button class="btn gold wide" data-act="chest">今日の宝箱を開ける</button>'}`;
  const best = ch.issenBest || 0; const g = state.day.games?.issen;
  $('#gameCard').innerHTML = `<div class="card-head"><h2>一閃</h2><span class="sub">集中のミニゲーム</span></div>
    <p class="note">動く針を、光る区間で止める。当てるほど狭く、速くなる。3回外すと終わり。</p>
    <div class="facts three"><div><b>${best}</b><span>自己ベスト</span></div><div><b>${g?.best ?? 0}</b><span>今日のベスト</span></div><div><b>+${Math.min(30, (g?.best || 0) * 2)}</b><span>今日の知力 XP</span></div></div>
    <button class="btn gold wide" data-act="game">遊ぶ</button>`;
}
function renderBoss() {
  const w = state.week; const b = w.boss;
  if (!b) { $('#bossCard').innerHTML = '<div class="empty">今週のボスはまだいません</div>'; } else {
    const left = Math.max(0, b.target - w.count); const dead = !!w.defeatedOn;
    $('#bossCard').innerHTML = `<div class="card-head"><h2>今週のボス</h2><span class="sub">第${w.programWeek || 1}週・${esc((b.theme || '').replace(/^WEEK\d+\s*/, ''))}</span></div>
      <div class="boss-body"><div class="sigil ${dead ? 'dead' : ''}" id="bossSigil">${sigil(b.shape, left / b.target)}</div>
        <div><div class="boss-name">${esc(b.name)}</div>${dead ? `<div class="defeated">討伐</div><div class="sub">${fmtDate(w.defeatedOn)}・${esc(state.stats[b.stat].name)} +${b.xp} XP</div>` : `<div class="boss-cond">あと ${left}${esc(b.unit)}で撃破</div><div class="sub">報酬　${esc(state.stats[b.stat].name)} +${b.xp} XP</div>`}</div></div>
      <div class="segbar" style="grid-template-columns:repeat(${b.target},1fr)">${Array.from({ length: b.target }, (_, i) => `<i class="${i < left ? 'on' : ''}"></i>`).join('')}</div>
      ${b.tip ? `<p class="note">${esc(b.tip)}</p>` : ''}`;
  }
  const r = state.raid;
  $('#raidCard').innerHTML = `<div class="card-head"><h2>今月の大物</h2><span class="sub">${r.count} / ${r.target}</span></div><div class="boss-name sm">${esc(r.name)}</div>
    <div class="thin"><i style="width:${pct(r.count / r.target)};background:var(--sun)"></i></div>
    <p class="note">${r.defeatedOn ? `${fmtDate(r.defeatedOn)}に討伐。全ステータスに計 ${r.xp} XP。` : `今月、エネルギー80以上の日を ${r.target} 日つくると討伐。報酬は全ステータスに計 ${r.xp} XP。`}</p>`;
}

// ── さがす・メニュー・使い方 ──
function openSearch() {
  const L = $('#overlay'); L.hidden = false; L.dataset.mode = 'search';
  L.innerHTML = `<div class="search-box"><input id="sq" placeholder="記録・内省・やることを探す（例：鮭、HIIT、会食）" autocomplete="off" enterkeyhint="search"><div class="sres" id="sres"></div></div>`;
  setTimeout(() => $('#sq')?.focus(), 30);
}
function runSearch(q) {
  const box = $('#sres'); if (!box) return;
  q = q.trim(); if (!q) { box.innerHTML = ''; return; }
  const hl = (t) => esc(t).split(esc(q)).join(`<mark>${esc(q)}</mark>`);
  const out = [];
  for (const x of state.timeline.slice().reverse()) if (x.diary && x.diary.includes(q)) out.push({ d: x.date, t: `内省：${x.diary}` });
  for (const t of state.tasks || []) if (t.title.includes(q)) out.push({ d: t.due || '', t: `やること：${t.title}`, task: true });
  for (const m of state.memos || []) if (m.text.includes(q)) out.push({ d: '', t: `メモ：${m.text}` });
  if (GH && backend?.searchEntries) for (const e of backend.searchEntries(q)) out.push({ d: e.date, t: e.recipe ? e.raw : `記録：${e.raw}`, recipe: e.recipe });
  box.innerHTML = out.slice(0, 60).map((r) => `<button ${r.recipe ? `data-recipe="${r.recipe}"` : r.task ? 'data-go="tasks"' : r.d ? `data-goto-day="${r.d}"` : ''}><span class="d">${r.d ? fmtShort(r.d) : ''}</span><span>${hl(r.t)}</span></button>`).join('') || '<div class="empty">見つかりませんでした</div>';
}
function openMenu() {
  const L = $('#overlay'); L.hidden = false; L.dataset.mode = 'menu';
  const open = (state.tasks || []).filter((t) => t.status !== 'done').length;
  const row = (go, cat, col, t, s) => `<button class="menu-row" ${go}>${tileHtml(cat, col)}<div><b>${t}</b><span>${s}</span></div>${CHEV}</button>`;
  L.innerHTML = `<div class="menu-box"><div class="sheet-grip"></div>
    ${row('data-go="reflect"', 'diary', '#b59ccf', '内省', '今夜の問い・カレンダー・これまで')}
    ${row('data-go="quest"', 'main', '#f2c66a', '冒険', '宝箱・ボス・実績・思い出')}
    ${row('data-go="tasks"', 'main', '#8aa8ff', 'やること', open ? `${open}件` : 'タスクと明日の一手')}
    ${row('data-go="recipes"', 'cook', '#2fa8a0', 'レシピ帳', `${(state.recipes || []).length}品・1タップで自炊を記録`)}
    ${row('data-go="body"', 'move', '#e2557a', '体のデータ', '心拍・睡眠・HRV')}
    ${row('data-go="money"', 'money', '#d9a441', 'お金', '今月の収支と費目')}
    ${row('data-mt="open"', 'breath', '#c79ad8', '慈悲の瞑想', '気持ちを言葉にして、小さいころの自分に声をかける')}
    ${row('data-act="howto"', 'main', '#f2c66a', '遊び方', '3行で分かります')}
    ${row('data-act="help"', 'read', '#9b7be8', '使い方・設定', '書き方の見本・効果音・鍵')}</div>`;
}
function openHelp() {
  const L = $('#helpLayer'); L.hidden = false; delete L.dataset.setup;
  L.innerHTML = `<div class="help-box"><div class="card-head"><h2>LIFE QUEST の遊び方</h2><button class="btn sm" data-act="help-close">閉じる</button></div>
    <div class="help-steps">
      <div class="help-step"><span class="n">1</span><div><b>今日：クエストを押して記録する</b><span>8つのクエストを押すと、ワンタップの選択肢が出ます。記録するとクエストが自動でクリアになり、木の葉が茂ります。</span></div></div>
      <div class="help-step"><span class="n">2</span><div><b>内省：夜に問いへ1行だけ答える</b><span>ひとこと・今夜の問い・明日の一手。送ると返事が届きます。</span></div></div>
      <div class="help-step"><span class="n">3</span><div><b>自分：木の育ち具合と、調子がいい日の傾向を見る</b><span>睡眠と体感（1〜5）を毎日入れると、調子がいい日に共通することが少しずつ分かります。</span></div></div>
      <div class="help-step"><span class="n">4</span><div><b>冒険：宝箱・ボス・ミニゲーム</b><span>毎日の宝箱、週のボス、月の大物、実績があります。</span></div></div>
    </div>
    <div class="set-row"><button class="btn sm" data-act="sound">押したときの音 ${sound ? 'ON' : 'OFF'}</button><button class="btn sm" id="bgmBtn2" data-act="bgm">自然の音 ${bgm ? 'ON' : 'OFF'}</button>${backend?.settings.token ? '<button class="btn sm" data-act="keylink">鍵つきリンクをコピー</button>' : ''}</div>
    <div class="card-head" style="margin-top:14px"><h2>文章で書くときの見本</h2></div>
    <table class="help-table">${CATS.filter((c) => c.id !== 'photo').map((c) => `<tr><td>${c.name}</td><td>${c.help}</td></tr>`).join('')}
      <tr><td>メイン</td><td><code>メイン 体: ジムに行く</code>　達成したら <code>メイン 完了</code></td></tr>
      <tr><td>登録</td><td><code>登録 いつもの朝 = 卵2個 ご飯150g 納豆1パック</code> → 次から食事の画面に1タップのボタンが出ます</td></tr>
      <tr><td>その他</td><td>決まった書き方でなくても構いません。内容を見て振り分けます</td></tr></table></div>`;
}

// ── 記録シート：項目を選ぶ → ワンタップ。文章でも書ける ──
let sheetCat = null;
const LS = (k, v) => (v === undefined ? localStorage.getItem(`lq-${k}`) : localStorage.setItem(`lq-${k}`, v));
const chips = (xs) => xs.map(([l, t]) => `<button type="button" class="chip big" data-send="${esc(t)}">${esc(l)}</button>`).join('');
function quickHtml(id) {
  const m = state.day.metrics; const h = hourNow();
  switch (id) {
    case 'morning': return `<div class="q-label">スマホより先に、小さな負荷をひとつ</div><div class="chiprow">${chips([['冷水シャワー', '冷水シャワー'], ['朝散歩 10分', '朝散歩 10分'], ['朝散歩 20分', '朝散歩 20分'], ['億劫なことを1分', '億劫なこと: 1分だけやった']])}</div>`;
    case 'salt': return `<div class="q-label">白湯に塩。今日は ${m.saltTimes}回・${m.saltG}g（目安 3回・${state.saltTarget}g）</div><div class="chiprow">${chips([['2g', '白湯 塩2g'], ['3g', '白湯 塩3g'], ['4g', '白湯 塩4g'], ['5g', '白湯 塩5g']])}</div>`;
    case 'move': return `<div class="fit-auto"><b>${(m.steps || 0).toLocaleString()}</b><span>歩</span><i>Edge から自動で入ります</i></div>
      <details class="free-food"><summary>手で入れる</summary><div class="inline-form"><input class="in big" id="qSteps" type="number" inputmode="numeric" placeholder="歩数"><button type="button" class="btn gold" data-act="q-steps">記録</button></div>
      <div class="chiprow">${chips([['早歩き 15分', '早歩き 15分'], ['HIIT 4分', 'HIIT 4分'], ['発汗有酸素 25分', '発汗有酸素 25分'], ['ヨガ 30分', 'ヨガ 30分']])}</div></details>`;
    case 'breath': return `<div class="q-label">5秒吸って5秒吐きます</div><div class="chiprow">${chips([['呼吸法 5分', '呼吸法 5分'], ['瞑想 5分', '瞑想 5分'], ['瞑想 15分', '瞑想 15分'], ['4-7-8呼吸', '4-7-8 呼吸 5分']])}</div>`;
    case 'read': return `<div class="q-label">1ページでもクリア</div><div class="inline-form"><input class="in" id="qBook" placeholder="本の名前（なくてもOK）" value="${esc(LS('book') || '')}"><input class="in num" id="qPages" type="number" inputmode="numeric" placeholder="ページ"><button type="button" class="btn gold" data-act="q-read">記録</button></div>
      <div class="chiprow">${chips([['1ページ読んだ', '読書 1ページ'], ['10分読んだ', '読書 10分'], ['30分読んだ', '読書 30分']])}</div>`;
    case 'night': return `<div class="q-label">ロウソク1本くらいの明るさにします</div><div class="chiprow">${chips([['照明を落とした', '照明を落とした'], ['スマホを離した', 'スマホを離した'], ['両方やった', '照明を落とした。スマホを離した']])}</div>
      <div class="inline-form"><input class="in num" id="qScreen" type="number" inputmode="decimal" step="0.5" placeholder="スクリーンタイム"><span class="unit">時間</span><button type="button" class="btn" data-act="q-screen">記録</button></div>`;
    case 'sleep': {
      if (!fitLast) syncFit(true);
      const bed = LS('bed') || '00:00'; const wake = LS('wake') || '07:00';
      const esl = m.sleep == null ? sleepOf(fitLast?.sleep) : null;
      return `${esl ? `<div class="q-label">昨夜の睡眠（Edge）</div><div class="sl-auto"><b>${hmTxt(esl.asleep)}</b><span>${esl.bed} 〜 ${esl.wake}・自動で入ります</span></div>` : m.sleep == null ? `<div class="q-label">昨夜の睡眠</div><div class="inline-form times"><label>寝た<input class="in" id="qBed" type="time" value="${bed}"></label><label>起きた<input class="in" id="qWake" type="time" value="${wake}"></label></div>` : `<div class="q-label">睡眠は記録済み（${m.sleep}時間）。今の体感だけ足せます</div>`}
        <div class="q-label">今の体感エネルギー</div><div class="feel">${[[1, '空っぽ'], [2, 'だるい'], [3, 'ふつう'], [4, '良い'], [5, 'みなぎる']].map(([n, t]) => `<button type="button" data-act="q-feel" data-n="${n}"><b>${n}</b><span>${t}</span></button>`).join('')}</div>`;
    }
    case 'food': {
      const def = h < 10 ? '朝' : h < 15 ? '昼' : h < 18 ? '間食' : '夜'; const meal = LS('meal-tmp') || def;
      return `<div class="seg meal">${['朝', '昼', '夜', '間食'].map((x) => `<button type="button" class="${x === meal ? 'on' : ''}" data-act="q-meal" data-meal="${x}">${x}</button>`).join('')}</div>
        <input class="in big" id="qSearch" type="search" placeholder="食材をさがす" autocomplete="off"><div id="foodPick">${foodPickHtml('')}</div>
        <details class="free-food"><summary>書いて入れる</summary><div class="inline-form"><input class="in big" id="qFood" placeholder="卵2個 納豆1パック ご飯150g" enterkeyhint="done"><button type="button" class="btn gold" data-act="q-food">記録</button></div>
        <label class="sub check"><input type="checkbox" id="qCooked"> 自分で作った（自炊もクリア）</label></details>
        ${state.presets.length ? `<div class="q-label">いつもの</div><div class="chiprow">${state.presets.map((p) => `<button type="button" class="chip big" data-send="${esc(p)}">${esc(p)}</button>`).join('')}</div>` : ''}`;
    }
    case 'cook': {
      const recs = (state.recipes || []).slice().sort((a, b) => (b.cooked || 0) - (a.cooked || 0)).slice(0, 12);
      return `<div class="q-label">つくったものを押す（食事も一緒に記録されます）</div><div class="chiprow">${recs.map((r) => `<button type="button" class="chip big" data-cooked="${r.id}">${esc(r.name)}</button>`).join('')}<button type="button" class="chip big" data-send="自炊した">自炊した（名前なし）</button><button type="button" class="chip ghost" data-go="recipes">レシピ帳を開く</button></div>`;
    }
    case 'money': return `<div class="inline-form"><input class="in" id="qWhat" placeholder="何に"><input class="in num" id="qYen" type="number" inputmode="numeric" placeholder="円"><button type="button" class="btn gold" data-act="q-money">記録</button></div><div class="chiprow">${chips([['今日は支出なし', '支出なし']])}</div>`;
    case 'diary': return `<div class="q-label">ひとこと書けます。長く書くときは内省を使ってください</div><div class="inline-form"><input class="in big" id="qNote" placeholder="気づいたこと" enterkeyhint="done"><button type="button" class="btn gold" data-act="q-note">記録</button></div><div class="chiprow"><button type="button" class="chip ghost" data-go="reflect">今夜の内省をひらく</button></div>`;
    default: return '';
  }
}
function renderSheet() {
  $('#sheetDate').textContent = viewDate === state.today ? '' : fmtDate(viewDate);
  const done = doneCats(); const cat = CATS.find((c) => c.id === sheetCat);
  $('#sheetTitle').textContent = cat ? cat.name : '何を記録しますか？';
  $('#cats').innerHTML = CATS.map((c) => `<button type="button" class="cat ${sheetCat === c.id ? 'on' : ''} ${done[c.id] ? 'done' : ''}" data-pick="${c.id}">${tileHtml(c.id, c.color)}<span>${c.name}</span></button>`).join('');
  $('#cats').classList.toggle('compact', !!cat);
  $('#quick').innerHTML = cat ? quickHtml(cat.id) : '';
  const hp = $('#helper'); hp.innerHTML = cat ? cat.help : '決まった書き方でなくても構いません。1行に1つずつ、まとめて書けます。';
  const n = state.ai.pending;
  $('#aiHint').textContent = n ? `${n} 件を確認中` : (state.ai.lastError ? '確認に失敗（記録は残っています）' : '');
}
function pickCat(id) {
  if (id === 'photo') { closeSheet(); $('#photoInput').click(); return; }
  sheetCat = sheetCat === id ? null : id;
  $('#freeBox').open = !sheetCat;
  renderSheet();
  const first = $('#quick input:not([type=checkbox]):not([type=time])');
  if (first && matchMedia('(min-width: 960px)').matches) first.focus();
}
let pvTimer = 0;
function updatePreview() {
  clearTimeout(pvTimer);
  pvTimer = setTimeout(async () => {
    const text = $('#logText').value; const box = $('#preview');
    if (!text.trim()) { box.innerHTML = ''; return; }
    try {
      const { lines } = await api('/api/preview', { method: 'POST', body: { text } });
      box.innerHTML = lines.map((l) => `<div class="pv ${l.ok ? '' : 'warn'}"><b>${esc(l.kind)}</b><span>${esc(l.text)}</span></div>`).join('');
      $('#submitBtn').textContent = lines.length > 1 ? `${lines.length}件を記録する` : '記録する';
    } catch { box.innerHTML = ''; }
  }, 180);
}
function openSheet(cat = null) {
  $('#sheetBackdrop').hidden = false;
  requestAnimationFrame(() => { $('#sheetBackdrop').classList.add('open'); $('#logForm').classList.add('open'); });
  $('#logForm').setAttribute('aria-hidden', 'false');
  sheetCat = null; LS('meal-tmp', '');
  if (cat && CATS.some((c) => c.id === cat)) pickCat(cat); else { $('#freeBox').open = false; renderSheet(); }
}
function closeSheet() {
  $('#sheetBackdrop').classList.remove('open'); $('#logForm').classList.remove('open');
  $('#logForm').setAttribute('aria-hidden', 'true');
  setTimeout(() => { $('#sheetBackdrop').hidden = true; }, 260);
  document.activeElement?.blur?.();
}
async function submitLog(text) {
  if (!text.trim()) return;
  try {
    const r = await api('/api/log', { method: 'POST', body: { text, date: viewDate } });
    $('#logText').value = ''; $('#preview').innerHTML = ''; sheetCat = null;
    closeSheet();
    if (r.messages?.length) toast(r.messages.join('・'), '記');
    apply(r, true);
  } catch (e) { toast(e.message, '！'); }
}

function switchTab(name) {
  if (!PAGE_NAME[name]) name = 'today';
  if (MAIN_PAGES.includes(page)) prevPage = page;
  page = name;
  if (name === 'body') loadBody();
  if (name === 'money') loadMoney();
  document.querySelectorAll('.page').forEach((s) => { s.hidden = s.dataset.page !== name; });
  if (state) render();
  window.scrollTo({ top: 0 });
}
const closeOverlay = () => { $('#overlay').hidden = true; $('#overlay').innerHTML = ''; };
const val = (id) => ($(id)?.value || '').trim();

// ── 操作 ──
document.addEventListener('click', async (ev) => {
  if (ev.target.id === 'overlay') return closeOverlay();
  if (ev.target.id === 'helpLayer' && !ev.target.dataset.setup) { ev.target.hidden = true; return; }
  const img = ev.target.closest('img[data-view]');
  if (img) return openViewer(viewDate, img.dataset.view);
  const card = ev.target.closest('article[data-recipe]');
  if (card && !ev.target.closest('button')) return openRecipe(card.dataset.recipe);
  const t = ev.target.closest('button');
  if (!t) return;
  const act = t.dataset.act; const ds = t.dataset;
  try {
    if (act === 'moment-ok') return nextMoment();
    if (act === 'setup-save') { const tok = $('#ghToken').value.trim(); if (!tok) return; backend.settings.save(tok, $('#ghRepo').value); $('#helpLayer').hidden = true; delete $('#helpLayer').dataset.setup; await backend.kick(); return load(); }
    if (act === 'sheet') return openSheet();
    if (act === 'sheet-close') return closeSheet();
    if (act === 'search') return openSearch();
    if (act === 'menu') return openMenu();
    if (act === 'ov-close') return closeOverlay();
    if (act === 'tree') { const v = pastVoice(); const el = $('#leafWord'); el.hidden = false; el.innerHTML = `<span>${v.d ? `${esc(v.d)}の自分` : '木のことば'}</span>${esc(v.t)}`; el.classList.remove('pop'); void el.offsetWidth; el.classList.add('pop'); t.classList.remove('sway'); void t.offsetWidth; t.classList.add('sway'); note(Math.floor(Math.random() * 6)); return; }
    // 記録シートのワンタップ
    if (ds.send !== undefined) { if (ds.ask && !confirm(`「${ds.send}」を記録しますか？`)) return; return submitLog(ds.send); }
    if (act === 'q-steps') { const n = val('#qSteps'); if (!n) return $('#qSteps').focus(); return submitLog(`歩数 ${n}`); }
    if (act === 'q-read') { const b = val('#qBook'); const p = val('#qPages') || '1'; LS('book', b); return submitLog(`読書${b ? `『${b}』` : ' '}${p}ページ`); }
    if (act === 'q-screen') { const n = val('#qScreen'); if (!n) return $('#qScreen').focus(); return submitLog(`スクリーンタイム ${n}時間`); }
    if (act === 'q-feel') { const bed = val('#qBed'); const wake = val('#qWake'); if (bed && wake) { LS('bed', bed); LS('wake', wake); return submitLog(`寝た ${bed.replace(/^0/, '')} 起きた ${wake.replace(/^0/, '')} エネルギー${ds.n}`); } return submitLog(`エネルギー${ds.n}`); }
    if (act === 'q-meal') { LS('meal-tmp', ds.meal); const keep = val('#qFood'); renderSheet(); $('#qFood').value = keep; return; }
    if (act === 'm-shot') return moneyShotInput().click();
    if (ds.mmonth) { moneyMonth = ds.mmonth; moneyOpen = ''; return renderMoney(); }
    if (ds.mcat !== undefined) { moneyOpen = moneyOpen === ds.mcat ? '' : ds.mcat; return renderMoney(); }
    if (ds.mfix) { const k = ds.mfix; const c = ds.c; moneyData.fix = { ...(moneyData.fix || {}), [k]: c }; renderMoney(); sfx('done'); await backend.moneyFix(k, c); return; }
    if (act === 'ask-send') { const q = val('#askText'); if (!q) return $('#askText').focus(); const r = await api('/api/ask', { method: 'POST', body: { text: q, date: viewDate } }); toast('コーチに送りました', '問'); apply(r, false); askPoll(); return; }
    if (act === 'ask-mic') { micTarget = '#askText'; return micStart(); }
    if (act === 'mic') return micStart();
    if (act === 'mic-stop') return micStop(true);
    if (act === 'mic-cancel') return micStop(false);
    if (ds.fhow) { foodHow = foodHow === ds.fhow ? '' : ds.fhow; $('#foodPick').innerHTML = foodPickHtml(val('#qSearch')); return; }
    if (ds.fgroup) { foodGroup = ds.fgroup; LS('food-group', foodGroup); $('#foodPick').innerHTML = foodPickHtml(val('#qSearch')); return; }
    if (act === 'f-add' || act === 'f-sub') { const cur0 = picked.get(ds.name) || 0; const pack = foods.find((f) => f.name === ds.name)?.unitName === 'パック'; const step = pack && (ds.half || act === 'f-sub') ? 0.5 : 1; const n = cur0 + (act === 'f-add' ? step : -step); if (n > 0) picked.set(ds.name, n); else picked.delete(ds.name); sfx('pick'); $('#foodPick').innerHTML = foodPickHtml(val('#qSearch')); return; }
    if (act === 'f-send') { const meal = document.querySelector('.seg.meal .on')?.dataset.meal || '昼'; const text = [...picked].map(([name, n]) => `${name}${Math.round((foods.find((f) => f.name === name)?.unit || 100) * n)}g`).join(' '); picked.clear(); const how = foodHow; foodHow = ''; return submitLog(`${how ? `自炊（${how}） ` : ''}${meal} ${text}`); }
    if (act === 'q-food') { const f = val('#qFood'); if (!f) return $('#qFood').focus(); const meal = document.querySelector('.seg.meal .on')?.dataset.meal || '昼'; return submitLog(`${$('#qCooked').checked ? '自炊 ' : ''}${meal} ${f}`); }
    if (act === 'q-money') { const y = val('#qYen'); if (!y) return $('#qYen').focus(); return submitLog(`${val('#qWhat') || '支出'} ${y}円`); }
    if (act === 'q-note') { const n = val('#qNote'); if (!n) return $('#qNote').focus(); return submitLog(`気づき: ${n}`); }
    if (ds.pick) return pickCat(ds.pick);
    if (ds.quest) { if (ds.quest === 'reflect') { dailySub = 'input'; return switchTab('reflect'); } return openSheet(QUEST_CAT[ds.quest]); }
    // レシピ
    if (ds.cooked) { closeOverlay(); closeSheet(); const r = await api('/api/cooked', { method: 'POST', body: { id: ds.cooked, meal: ds.meal || '', date: viewDate } }); toast(r.messages?.[0] || '記録しました', '厨'); return apply(r, true); }
    if (act === 'recipe-new') return recipeForm();
    if (ds.recipeEdit) return recipeForm(ds.recipeEdit);
    if (ds.recipeFav) return apply(await api('/api/recipe', { method: 'POST', body: { id: ds.recipeFav, fav: !!ds.on, onlyFav: true, date: viewDate } }), false), openRecipe(ds.recipeFav);
    if (ds.recipeDel) { if (!confirm('このレシピを消しますか？（つくった記録は残ります）')) return; closeOverlay(); return apply(await api('/api/recipe', { method: 'DELETE', body: { id: ds.recipeDel, date: viewDate } }), false); }
    if (act === 'recipe-save') {
      const name = val('#rfName'); if (!name) { $('#rfName').focus(); return; }
      const r = await api('/api/recipe', { method: 'POST', body: { id: ds.id || undefined, name, tags: $('#rfTags').value, serves: $('#rfServes').value, ingredients: $('#rfIng').value, steps: $('#rfSteps').value, tips: $('#rfTips').value, date: viewDate } });
      closeOverlay(); toast(ds.id ? 'レシピを直しました' : 'レシピ帳に入れました', '厨'); apply(r, false);
      if (ds.id) openRecipe(ds.id);
      return;
    }
    if (ds.rtag !== undefined) { recipeTag = ds.rtag; return renderRecipes(); }
    if (ds.recipe) { closeOverlay(); if (page !== 'recipes') switchTab('recipes'); return openRecipe(ds.recipe); }
    // やること・メモ
    if (act === 'nt-save') { const title = val('#ntTitle'); if (!title) return $('#ntTitle').focus(); toast('足しました', '✓'); return apply(await api('/api/task', { method: 'POST', body: { title, due: $('#ntDue').value || null, priority: 'mid', tag: '', status: 'todo', date: viewDate } }), false); }
    if (ds.taskToggle) { if (ds.to === 'done') { toast('おつかれさま', '✓'); note(3); } return apply(await api('/api/task', { method: 'POST', body: { id: ds.taskToggle, patch: { status: ds.to }, date: viewDate } }), false); }
    if (ds.taskDel) { if (!confirm('消しますか？')) return; return apply(await api('/api/task', { method: 'DELETE', body: { id: ds.taskDel, date: viewDate } }), false); }
    if (ds.memoToggle) return apply(await api('/api/memo', { method: 'POST', body: { action: 'toggle', id: ds.memoToggle, date: viewDate } }), false);
    if (ds.memoDel) return apply(await api('/api/memo', { method: 'POST', body: { action: 'del', id: ds.memoDel, date: viewDate } }), false);
    // 内省
    if (ds.dsub) { syncDraft(); dailySub = ds.dsub; renderTop(); return renderDaily(); }
    if (ds.dailyDate) { closeOverlay(); draft = null; qShift = 0; switchTab('today'); await load(ds.dailyDate); const mb = $('#moreBox'); if (mb && ds.dailyDate !== state.today) mb.open = true; return; }
    if (ds.value) { syncDraft(); const dr = reportDraft(); dr.values = dr.values.includes(ds.value) ? dr.values.filter((v) => v !== ds.value) : [...dr.values, ds.value]; return renderDaily(); }
    if (act === 'q-next') { syncDraft(); qShift += 1; return renderDaily(); }
    if (act === 'q-use') { const ta = $('#rpText'); ta.value = `${ta.value.trim() ? `${ta.value.trim()}\n\n` : ''}【問い】${ds.q}\n`; syncDraft(); ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); return; }
    if (act === 'rp-save') return saveReport(false);
    if (act === 'rp-submit') return saveReport(true);
    if (act === 'rp-rest') { const rest = !state.day.review?.rest; return apply(await api('/api/report', { method: 'POST', body: { date: viewDate, rest, submit: rest, hitokoto: '', values: [], text: '', tomorrow: '' } }), false); }
    if (act === 'wk-save') { toast('週のふりかえりを残しました', '週'); return apply(await api('/api/weekly', { method: 'POST', body: { week: ds.week, good: $('#wkGood').value, bad: $('#wkBad').value, next: $('#wkNext').value, date: viewDate } }), false); }
    if (act === 'gr-save') { toast('月のふりかえりを残しました', '月'); return apply(await api('/api/growth', { method: 'POST', body: { month: ds.month, grew: $('#grGrew').value, stuck: $('#grStuck').value, next: $('#grNext').value, goal: $('#grGoal').value, date: viewDate } }), false); }
    // 設定
    if (act === 'google-connect') { const k = prompt('Google Health の鍵を貼ってください'); if (!k) return; if (!backend.settings.saveGoogle(k)) { toast('鍵の形が違います'); return; } toast('Google とつなぎました'); return loadBody(true); }
    if (act === 'keylink') { try { await navigator.clipboard.writeText(backend.settings.link()); toast('鍵つきリンクをコピーしました。ブックマークに入れてください'); } catch { prompt('このリンクをブックマークしてください', backend.settings.link()); } return; }
    if (act === 'sound') { sound = !sound; localStorage.setItem('lq-sound', sound ? 'on' : 'off'); sfx('xp'); return openHelp(); }
    if (act === 'help') { closeOverlay(); return openHelp(); }
    if (act === 'help-close') { $('#helpLayer').hidden = true; return; }
    if (act === 'advice') { toast('提案を作っています', '案'); return apply(await api('/api/advice', { method: 'POST', body: {} }), true); }
    if (act === 'morning') { toast('今日の作戦を立てています', '朝'); return apply(await api('/api/morning', { method: 'POST', body: { date: viewDate } }), true); }
    if (ds.next) {
      if (ds.next === 'chest') return openChest();
      if (ds.next === 'photo') return $('#photoInput').click();
      if (ds.next === 'reflect') return switchTab('reflect');
      return openSheet(ds.cat);
    }
    if (ds.cat) return openSheet(ds.cat);
    if (ds.go) { closeOverlay(); if ($('#logForm').classList.contains('open')) closeSheet(); if (ds.go === 'reflect') dailySub = 'input'; return switchTab(ds.go); }
    if (ds.edit) { const e0 = (state.day.entries || []).find((x) => x.id === ds.edit); if (!e0) return; editBar('この記録を書き直す', e0.raw || '', async (text) => { await api('/api/entry', { method: 'DELETE', body: { id: e0.id, date: viewDate } }); const r = await api('/api/log', { method: 'POST', body: { text, date: viewDate } }); toast('書き直しました', '記'); apply(r, false); }); return; }
    if (act === 'pg-edit') { editBar(`${fmtDate(viewDate)}のことば`, (state.day.review?.text || ''), async (text) => { const r = await api('/api/review', { method: 'POST', body: { date: viewDate, text, coach: false } }); toast('書き直しました', '記'); apply(r, false); }); return; }
    if (act === 'edit-save') { const f = editFn; const text = val('#editTa'); editFn = null; $('#editBar')?.remove(); if (f && text) await f(text); return; }
    if (act === 'edit-cancel') { editFn = null; $('#editBar')?.remove(); return; }
    if (ds.mrow !== undefined) { moneyEdit = moneyEdit === ds.mrow ? '' : ds.mrow; return renderMoney(); }
    if (ds.del) { if (!confirm('この記録を消しますか？（経験値も計算し直します）')) return; return apply(await api('/api/entry', { method: 'DELETE', body: { id: ds.del, date: viewDate } }), false); }
    if (act === 'mq-set') { const title = val('#mqInput'); if (!title) return $('#mqInput').focus(); return apply(await api('/api/main', { method: 'POST', body: { date: viewDate, title, stat: $('#mqStat').value } }), true); }
    if (act === 'mq-toggle') return apply(await api('/api/main', { method: 'POST', body: { date: viewDate, toggle: true } }), true);
    if (act === 'mq-clear') return apply(await api('/api/main', { method: 'POST', body: { date: viewDate, clear: true } }), false);
    if (act === 'mq-carry') return apply(await api('/api/main', { method: 'POST', body: { date: viewDate, title: state.carryMain.title, stat: state.carryMain.stat } }), true);
    if (act === 'photo') { $('#photoInput').click(); return; }
    if (act === 'face') { $('#faceInput').click(); return; }
    if (act === 'j-write') { dailySub = 'input'; draft = null; qShift = 0; switchTab('reflect'); return load(state.today); }
    if (ds.jview) { jView = ds.jview; renderJournal(); return hydratePhotos(); }
    if (act === 'howto') { closeOverlay(); return howto(true); }
    if (act === 'me-more') { meOpen = !meOpen; return renderMe(); }
    if (act === 'skip') { skipped.add(ds.skip); return renderNext(); }
    if (act === 'bgm') { bgm = !bgm; localStorage.setItem('lq-bgm2', bgm ? 'on' : 'off'); if (bgm) bgmStart(); else bgmStop(); renderBgmBtn(); return openHelp(); }
    if (act === 'chest') return openChest();
    if (act === 'chest-open') return openChestNow();
    if (act === 'chest-close') return closeChest();
    if (act === 'game') { pendingGame && closeGame(); $('#gameLayer').hidden = false; return openGame(); }
    if (act === 'game-quit') return closeGame();
    if (act === 'viewer-close') return closeViewer();
    if (act === 'cap-save') { const r = await api('/api/photo', { method: 'PATCH', body: { date: viewDate, id: ds.id, caption: $('#capInput').value } }); closeViewer(); toast('写真を保存しました', '写'); return apply(r, true); }
    if (act === 'photo-del') { if (!confirm('この写真を消しますか？')) return; const r = await api('/api/photo', { method: 'DELETE', body: { date: viewDate, id: ds.id } }); closeViewer(); return apply(r, false); }
    if (act === 'viewer-go') { closeViewer(); switchTab('today'); return load(ds.date); }
    if (ds.album) return openViewer(ds.album, ds.id);
    if (ds.goto) return load(ds.goto);
    if (ds.gotoDay) { closeOverlay(); switchTab('today'); return load(ds.gotoDay); }
  } catch (e) { toast(e.message, '！'); }
});

$('#sheetBackdrop').addEventListener('click', closeSheet);
$('#backBtn').addEventListener('click', () => switchTab(prevPage));
$('#faceInput').addEventListener('change', (e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) setFace(f); });
// 写真はアルバムから何枚でもまとめて選べる。1枚ずつ順に保存する
async function uploadPhotos(files) {
  if (files.length === 1) return uploadPhoto(files[0]);
  let ok = 0;
  for (let i = 0; i < files.length; i += 1) { toast(`写真を保存しています ${i + 1} / ${files.length}`, '写'); if (await uploadPhoto(files[i], true)) ok += 1; }
  toast(ok === files.length ? `${ok}枚 保存しました` : `${ok}枚 保存しました（${files.length - ok}枚は失敗）`, '写');
}
$('#photoInput').addEventListener('change', (e) => { const fs = [...(e.target.files || [])].slice(0, 20); e.target.value = ''; if (fs.length) { closeSheet(); uploadPhotos(fs); } });
$('#logForm').addEventListener('submit', (e) => { e.preventDefault(); if ($('#freeBox').open) submitLog($('#logText').value); });
$('#logText').addEventListener('input', updatePreview);
const ENTER_BTN = { ntTitle: 'nt-save', mqInput: 'mq-set', qSteps: 'q-steps', qFood: 'q-food', qPages: 'q-read', qBook: 'q-read', qYen: 'q-money', qNote: 'q-note', qScreen: 'q-screen' };
document.addEventListener('keydown', async (e) => {
  if (e.isComposing) return;
  const id = e.target.id;
  if (e.key === 'Enter' && !e.metaKey && !e.ctrlKey) {
    if (id === 'memoIn' && e.target.value.trim()) { e.preventDefault(); const text = e.target.value; e.target.value = ''; return apply(await api('/api/memo', { method: 'POST', body: { action: 'add', text, date: viewDate } }), false); }
    if (id === 'taskIn' && e.target.value.trim()) { e.preventDefault(); const title = e.target.value.trim(); e.target.value = ''; apply(await api('/api/task', { method: 'POST', body: { title, due: null, priority: 'mid', tag: '', status: 'todo', date: viewDate } }), false); $('#taskIn')?.focus(); return; }
    if (ENTER_BTN[id]) { e.preventDefault(); document.querySelector(`[data-act="${ENTER_BTN[id]}"]`)?.click(); return; }
  }
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
    if (id === 'logText') { e.preventDefault(); return submitLog(e.target.value); }
    if (page === 'reflect' && dailySub === 'input') { e.preventDefault(); return saveReport(true); }
  }
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); return openSearch(); }
  if (e.key === 'Escape') { if (!$('#overlay').hidden) return closeOverlay(); if (!$('#helpLayer').hidden && !$('#helpLayer').dataset.setup) { $('#helpLayer').hidden = true; return; } if ($('#logForm').classList.contains('open')) return closeSheet(); }
  const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || '');
  if (!typing && !game.on && !e.metaKey && !e.ctrlKey && !e.altKey) {
    if (e.key.toLowerCase() === 'n') { e.preventDefault(); return openSheet(); }
    if (/^[1-4]$/.test(e.key)) return switchTab(MAIN_PAGES[Number(e.key) - 1]);
  }
});
document.addEventListener('input', (e) => { if (e.target.id === 'recipeQ') { recipeQ = e.target.value; renderRecipes(); } if (e.target.id === 'sq') runSearch(e.target.value); if (['rpHito', 'rpText', 'rpTomorrow'].includes(e.target.id)) syncDraft(); });
document.addEventListener('change', (e) => { if (e.target.id === 'rpToTasks') syncDraft(); });
$('#prevDay').addEventListener('click', () => { draft = null; qShift = 0; load(shiftDate(viewDate, -1)); });
$('#nextDay').addEventListener('click', () => { draft = null; qShift = 0; load(shiftDate(viewDate, 1)); });
$('#dateLabel').addEventListener('click', () => { draft = null; load(); });
addEventListener('scroll', () => $('.top').classList.toggle('scrolled', scrollY > 8), { passive: true });
document.addEventListener('visibilitychange', () => { if (!document.hidden && state) { keepInputs = true; load(viewDate, true); } });

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
if (!GH) refreshOutbox().then(() => flushOutbox());
load().catch((e) => {
  if (GH && !backend?.settings.token && !backend?.settings.demo) return;
  document.body.insertAdjacentHTML('afterbegin', `<div class="card" style="margin:24px">読み込めませんでした：${esc(e.message)}</div>`);
});

document.addEventListener('click', (e) => { const v = e.target.closest('.vital'); if (v) v.classList.toggle('open'); });

// はじめて開いたときだけ、遊び方を3行で見せる
function howto(force) {
  if (!force && localStorage.getItem('lq-howto') === '1') return;
  const el = document.createElement('div'); el.className = 'howto';
  el.innerHTML = `<div class="howto-box"><h2>遊び方</h2><ol><li><b>1</b><span>画面に出たミッションを1つやる</span></li><li><b>2</b><span>金色のボタンを押す</span></li><li><b>3</b><span>元気が上がって、キャラが育つ</span></li></ol><button class="btn gold now-go" data-act="howto-ok"><span>はじめる</span></button></div>`;
  document.body.append(el);
  el.addEventListener('click', (e) => { if (e.target.closest('[data-act="howto-ok"]')) { localStorage.setItem('lq-howto', '1'); el.remove(); } });
}
setTimeout(() => howto(false), 1200);

// 食材リスト（seed/foods.json）。食事の画面で、さがして押すだけで記録できる。product: true の製品は先頭に出す
var foodHow = ''; var foodGroup = localStorage.getItem('lq-food-group'); if (!['肉・魚・卵', '野菜', 'ほか'].includes(foodGroup)) foodGroup = '肉・魚・卵'; var foods = []; var picked = new Map();
const kana = (s) => String(s || '').toLowerCase().replace(/[\u30a1-\u30f6]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));
const YOMI = { ご飯: 'ごはん', 玄米ご飯: 'げんまい', 食パン: 'しょくぱん', 鶏むね: 'とりむね', 鶏もも: 'とりもも', 豚ロース: 'ぶたろーす', 豚ヒレ: 'ぶたひれ', 牛もも: 'ぎゅうもも', 焼肉: 'やきにく', 刺身: 'さしみ', 寿司: 'すし', 卵: 'たまご', 納豆: 'なっとう', 豆腐: 'とうふ', 牛乳: 'ぎゅうにゅう', 玉ねぎ: 'たまねぎ', 味噌汁: 'みそしる', 唐揚げ: 'からあげ', 牛丼: 'ぎゅうどん', 全粒粉パスタ: 'ぜんりゅうふん', 甘酒: 'あまざけ', 味噌: 'みそ' };
function foodPickHtml(q) {
  const k = kana(q).trim();
  const list = foods.filter((f) => (k || (f.group || 'ほか') === foodGroup)).filter((f) => !k || kana(f.name).includes(k) || kana(f.label).includes(k) || (f.yomi || YOMI[f.name] || '').includes(k) || (f.aliases || []).some((a) => kana(a).includes(k)));
  const sel = [...picked].map(([name, n]) => { const f = foods.find((x) => x.name === name) || {}; return `<span class="pk"><button type="button" data-act="f-sub" data-name="${esc(name)}" aria-label="減らす">−</button><b>${esc(f.label || name)}</b><i>${f.unitName ? `${n}${esc(f.unitName)}` : `${n * (f.unit || 100)}g`}</i><button type="button" data-act="f-add" data-half="1" data-name="${esc(name)}" aria-label="増やす">＋</button></span>`; }).join('');
  const kcal = [...picked].reduce((a, [name, n]) => { const f = foods.find((x) => x.name === name); return a + (f ? f.kcal * (f.unit || 100) / 100 * n : 0); }, 0);
  return `${picked.size ? `<div class="pk-h">えらんだ食材 ${picked.size}つ（いくつでも足せます）</div><div class="pks">${sel}</div><div class="fhow">${['圧力', '低温調理', '炒め', '焼き', '煮る', '茹でる', '生'].map((h) => `<button type="button" class="${h === foodHow ? 'on' : ''}" data-fhow="${h}">${h}</button>`).join('')}</div><button type="button" class="btn gold now-go" data-act="f-send"><span>食べた</span><small>${Math.round(kcal)} kcal</small></button>` : ''}
    <div class="fgroups">${['肉・魚・卵', '野菜', 'ほか'].map((g) => `<button type="button" class="${g === foodGroup ? 'on' : ''}" data-fgroup="${g}">${g}</button>`).join('')}</div>
    <div class="fitems">${list.length ? list.map((f) => `<button type="button" class="fitem ${picked.has(f.name) ? 'on' : ''}" data-act="f-add" data-name="${esc(f.name)}"><b>${esc(f.label || f.name)}</b><span>${f.unitName ? `1${esc(f.unitName)} ` : ''}${f.unit || 100}g・${Math.round(f.kcal * (f.unit || 100) / 100)}kcal</span></button>`).join('') : '<div class="empty">見つかりません。「書いて入れる」から入れられます</div>'}</div>`;
}
document.addEventListener('input', (e) => { if (e.target.id === 'qSearch') $('#foodPick').innerHTML = foodPickHtml(e.target.value); });
fetch(new URL('seed/foods.json', location.href)).then((r) => r.json()).then((d) => { const all = d.foods || []; foods = all.filter((f) => f.product); }).catch(() => {});

// Fitbit Edge の歩数と運動を、開いたときに自動で記録へ入れる（歩数は大きいほうが残る。運動は開始時刻の印で重複を防ぐ）
var fitAt = 0;
const EX_NAME = { RUNNING: 'ランニング', TREADMILL: 'ランニング', WALKING: 'ウォーキング', HIKING: 'ウォーキング', BIKING: 'バイク', CYCLING: 'バイク', SPINNING: 'バイク', SWIMMING: '水泳', YOGA: 'ヨガ', HIIT: 'HIIT', INTERVAL_WORKOUT: 'HIIT', STRETCHING: 'ストレッチ' };
async function syncFit(force) {
  if (!state) return setTimeout(syncFit, 2000);
  if (fitBusy || !backend?.fitToday || viewDate !== state.today || (!force && Date.now() - fitAt < 300000)) return; fitAt = Date.now(); fitBusy = true; try { await syncFitRun(); } finally { fitBusy = false; }
}
var fitBusy = false; var fitLast = null;
async function syncFitRun() {
  let t; try { t = await backend.fitToday(); } catch { return; }
  if (!t || viewDate !== state.today) return;
  fitLast = t; const lines = [];
  const sl = sleepOf(t.sleep); if (sl && state.day.metrics.sleep == null && sl.asleep >= 60) lines.push(`寝た ${sl.bed} 起きた ${sl.wake} 睡眠 ${(Math.round(sl.asleep / 6) / 10)}時間`); const raws = (state.day.entries || []).map((e) => e.raw || '').join('\n');
  if ((t.steps || 0) > (state.day.metrics.steps || 0) + 200) lines.push(`歩数 ${t.steps}`);
  for (const e of t.exercise || []) {
    const s = Date.parse(e.interval?.startTime); const en = Date.parse(e.interval?.endTime); const name = EX_NAME[e.exerciseType]; if (!name || !s || !en) continue;
    const tag = `Edge${new Date(s).toLocaleTimeString('en-GB', { timeZone: 'Asia/Tokyo', hour: '2-digit', minute: '2-digit' }).replace(':', '')}`;
    if (!raws.includes(tag)) lines.push(`${name} ${Math.max(1, Math.round((en - s) / 60000))}分 ${tag}`);
  }
  if (!lines.length) return;
  try { let r; for (const line of lines) r = await api('/api/log', { method: 'POST', body: { text: line, date: state.today } }); toast(`Edge から ${lines.length}件`, '動'); apply(r, true); } catch { /* 次に開いたときにもう一度 */ }
}
setTimeout(syncFit, 2500);
document.addEventListener('visibilitychange', () => { if (!document.hidden) syncFit(); });

// 話して刻む：マイクを押して話すと、今日のページのことばになる。食事や運動など読み取れる内容は記録にも入る
var rec = null;
function micUi(on) {
  let el = $('#micBar');
  if (!on) { el?.remove(); return; }
  if (el) return;
  el = document.createElement('div'); el.id = 'micBar'; el.className = 'mic-bar'; document.body.append(el);
  el.innerHTML = `<div class="mic-wave"><i></i><i></i><i></i><i></i><i></i></div><textarea id="micTa" class="in" rows="3" placeholder="話してください"></textarea><div class="mic-btns"><button type="button" class="btn" data-act="mic-cancel">やめる</button><button type="button" class="btn gold" data-act="mic-stop">刻む</button></div>`;
}
function micStart() {
  if ($('#micBar')) return;
  micUi(true); sfx('open');
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition; const ta = $('#micTa');
  if (!SR) { ta.placeholder = 'キーボードのマイクで話せます'; $('#micBar').classList.add('nosr'); ta.focus(); return; }
  let base = '';
  const r = new SR(); rec = r; r.lang = 'ja-JP'; r.interimResults = true; r.continuous = true;
  r.onresult = (e) => { const t2 = $('#micTa'); if (t2) t2.value = base + [...e.results].map((x) => x[0].transcript).join(''); };
  r.onerror = (e) => { if (e.error === 'not-allowed' || e.error === 'service-not-allowed') { toast('マイクの許可が必要です', '！'); $('#micBar')?.classList.add('nosr'); $('#micTa')?.focus(); } };
  r.onend = () => { if (rec === r) { rec = null; $('#micBar')?.classList.add('nosr'); } };
  try { r.start(); } catch { rec = null; $('#micBar').classList.add('nosr'); ta.focus(); }
}
function micStop(send) {
  const text = ($('#micTa')?.value || '').trim(); const r = rec; rec = null; const target = micTarget; micTarget = '';
  try { r?.abort(); } catch { /* もう止まっている */ }
  micUi(false);
  if (send && text && target && $(target)) { $(target).value = text; return; }
  if (send && text) micCommit(text);
}
async function micCommit(text) {
  try {
    const { lines } = await api('/api/preview', { method: 'POST', body: { text } });
    const prev = (state.day.review?.text || '').trim();
    let r = await api('/api/review', { method: 'POST', body: { date: viewDate, text: prev ? `${prev}\n${text}` : text, coach: false } });
    if ((lines || []).length && lines.every((l) => l.ok)) r = await api('/api/log', { method: 'POST', body: { text, date: viewDate } });
    toast('刻みました', '声'); apply(r, true);
  } catch (e) { toast(e.message, '！'); }
}
{ const b = document.createElement('button'); b.type = 'button'; b.className = 'nav-mic'; b.dataset.act = 'mic'; b.setAttribute('aria-label', '話して記録する'); b.innerHTML = MIC; document.body.append(b); }

// ── お金（家計簿）：今月の収支・費目ごとの内訳・仕分け待ちだけを見せる ──
var moneyData = null; var moneyMonth = ''; var moneyOpen = ''; var moneyLoading = false;
const MONEY_CATS = ['食費', '日用品', '交通費', '交際費', '娯楽費', '教養', '美容費', '医療費', '被服費', 'サブスクリプション', 'その他'];
const yen = (n) => `${n < 0 ? '−' : ''}${Math.abs(Math.round(n)).toLocaleString()}`;
async function loadMoney(force) {
  if (!backend?.moneyLedger || moneyLoading) return; moneyLoading = true; renderMoney();
  try { moneyData = await backend.moneyLedger(force); } catch { /* 通信できないときは前の表示のまま */ }
  moneyLoading = false; renderMoney();
}
function renderMoney() {
  const el = $('#moneyView'); if (!el) return;
  if (!moneyData?.rows?.length) { el.innerHTML = `<div class="money"><div class="empty">${moneyLoading ? '読み込んでいます' : 'まだ明細がありません'}</div></div>`; return; }
  const fix = moneyData.fix || {};
  const rows = moneyData.rows.map((r, i) => { const key = `${r[0]}|${r[6]}|${r[5]}`; const fixed = fix[key]; return { key, d: r[0], acct: r[1], item: r[2], cat: fixed || r[3], sub: r[4], y: r[5], shop: r[6] || r[4] || r[3], plan: !!r[8], wait: !fixed && (r[4] === '未分類' || /要確認/.test(r[7] || '')) }; });
  const months = [...new Set(rows.map((r) => r.d.slice(0, 7)))].sort();
  const nowM = state.today.slice(0, 7);
  if (!moneyMonth || !months.includes(moneyMonth)) moneyMonth = months.includes(nowM) ? nowM : months.filter((m) => m <= nowM).pop() || months[months.length - 1];
  const mi = months.indexOf(moneyMonth); const cur = rows.filter((r) => r.d.startsWith(moneyMonth));
  const sum = (f) => cur.filter(f).reduce((a, r) => a + r.y, 0);
  const inc = sum((r) => r.item === '収入'); const fixedC = sum((r) => r.item === '固定費'); const vari = sum((r) => r.item === '変動費' || r.item === '特別費'); const net = inc - fixedC - vari;
  const hasPlan = cur.some((r) => r.plan);
  const byCat = new Map(); for (const r of cur) if (r.item !== '収入') byCat.set(r.cat, (byCat.get(r.cat) || 0) + r.y);
  const cats = [...byCat].sort((a, b) => b[1] - a[1]); const max = Math.max(1, ...cats.map((c) => c[1]));
  const waits = rows.filter((r) => r.wait);
  const w = waits[0];
  el.innerHTML = `<div class="money">
    <div class="m-nav"><button ${mi > 0 ? `data-mmonth="${months[mi - 1]}"` : 'disabled'} aria-label="前の月">‹</button><b>${Number(moneyMonth.slice(0, 4))}年 ${Number(moneyMonth.slice(5))}月</b><button ${mi < months.length - 1 ? `data-mmonth="${months[mi + 1]}"` : 'disabled'} aria-label="次の月">›</button></div>
    <button class="btn gold j-write" data-act="m-shot">${moneyBusy ? `送っています ${moneyBusy}` : '取引履歴のスクショを入れる'}</button>
    ${moneyData.inbox ? `<p class="j-note">読み取り中 ${moneyData.inbox}枚（1〜3分）</p>` : ''}
    <div class="m-net ${net < 0 ? 'neg' : ''}"><span>収支${hasPlan ? '（予定をふくむ）' : ''}</span><b>${yen(net)}</b><i>円</i></div>
    <div class="m-three"><span><i>収入</i><b>${yen(inc)}</b></span><span><i>固定費</i><b>${yen(fixedC)}</b></span><span><i>変動費</i><b>${yen(vari)}</b></span></div>
    ${w ? `<div class="m-wait"><div class="m-wait-h">仕分け待ち ${waits.length}件</div><b>${esc(w.shop)}</b><span>${Number(w.d.slice(5, 7))}月${Number(w.d.slice(8))}日・${yen(w.y)}円</span><div class="chiprow">${MONEY_CATS.map((c) => `<button type="button" class="chip big" data-mfix="${esc(w.key)}" data-c="${c}">${c}</button>`).join('')}</div></div>` : ''}
    <div class="m-cats">${cats.map(([c, v]) => `<button class="m-cat ${moneyOpen === c ? 'on' : ''}" data-mcat="${esc(c)}"><span><b>${esc(c)}</b><em>${yen(v)}</em></span><i style="width:${Math.max(2, Math.round(v / max * 100))}%"></i></button>${moneyOpen === c ? `<div class="m-rows">${cur.filter((r) => r.item !== '収入' && r.cat === c).sort((a, b) => b.y - a.y).map((r) => `<button type="button" class="m-row" data-mrow="${esc(r.key)}"><span>${Number(r.d.slice(8))}日</span><b>${esc(r.shop)}${r.plan ? '（予定）' : ''}</b><em>${yen(r.y)}</em></button>${moneyEdit === r.key ? `<div class="chiprow m-recat">${MONEY_CATS.filter((x) => x !== c).map((x) => `<button type="button" class="chip" data-mfix="${esc(r.key)}" data-c="${x}">${x}</button>`).join('')}</div>` : ''}`).join('')}</div>` : ''}`).join('')}</div>
    <p class="j-note">${esc(moneyData.updated || '')} 時点</p></div>`;
}

var moneyBusy = ''; var moneyPoll = null;
function moneyShotInput() {
  let i = $('#moneyShot'); if (i) return i;
  i = document.createElement('input'); i.type = 'file'; i.id = 'moneyShot'; i.accept = 'image/*'; i.multiple = true; i.hidden = true; document.body.append(i);
  i.addEventListener('change', async () => {
    const fs = [...i.files].slice(0, 20); i.value = ''; if (!fs.length) return;
    try {
      for (let k = 0; k < fs.length; k += 1) {
        moneyBusy = `${k + 1} / ${fs.length}`; renderMoney();
        const bmp = await createImageBitmap(fs[k]); const sc = Math.min(1, 2200 / Math.max(bmp.width, bmp.height));
        const cv = document.createElement('canvas'); cv.width = Math.round(bmp.width * sc); cv.height = Math.round(bmp.height * sc); cv.getContext('2d').drawImage(bmp, 0, 0, cv.width, cv.height);
        await backend.moneyUpload(cv.toDataURL('image/jpeg', 0.88), k);
      }
      toast(`${fs.length}枚を送りました`, '金'); sfx('done');
    } catch (e) { toast(e.message, '！'); }
    moneyBusy = ''; await loadMoney(true);
    clearInterval(moneyPoll); let n = 0; moneyPoll = setInterval(async () => { n += 1; await loadMoney(true); if (!moneyData?.inbox || n > 12) clearInterval(moneyPoll); }, 30000);
  });
  return i;
}

var micTarget = ''; var askTimer = null;
// 答えが届くまで、30秒ごとに取り直す
function askPoll() { clearInterval(askTimer); let n = 0; askTimer = setInterval(() => { n += 1; if (n > 12 || !(state.chat || []).some((c) => !c.a)) return clearInterval(askTimer); load(viewDate, false); }, 30000); }
// ダッシュボード：直近4週の、1日ごとのクエスト数と平均
function dashHtml() {
  const by = new Map((state.timeline || []).map((x) => [x.date, x])); const days = [];
  const t = new Date(`${state.today}T12:00:00+09:00`); t.setDate(t.getDate() - 27);
  for (let i = 0; i < 28; i += 1, t.setDate(t.getDate() + 1)) days.push(by.get(dkey(t)) || { date: dkey(t), doneCount: 0 });
  const half = (a) => { const v = a.filter((x) => x != null && x > 0); return v.length ? v.reduce((p, c) => p + c, 0) / v.length : null; };
  const cmp = (f, fmt) => { const now = half(days.slice(14).map(f)); const old = half(days.slice(0, 14).map(f)); if (now == null) return '<b>—</b>'; const d = old ? now - old : 0; return `<b>${fmt(now)}</b>${old && Math.abs(d) / old >= 0.03 ? `<em class="${d > 0 ? 'up' : 'dn'}">${d > 0 ? '↑' : '↓'}</em>` : ''}`; };
  return `<div class="dash"><div class="dash-h">この4週間</div><div class="dash-bars">${days.map((x) => `<i class="${x.perfect ? 'pf' : ''}" style="height:${Math.max(4, (x.doneCount || 0) / 8 * 100)}%" title="${x.date}"></i>`).join('')}</div>
    <div class="dash-nums"><span><i>クエスト</i>${cmp((x) => x.doneCount, (v) => v.toFixed(1))}</span><span><i>歩数</i>${cmp((x) => x.steps, (v) => Math.round(v).toLocaleString())}</span><span><i>睡眠</i>${cmp((x) => x.sleep, (v) => v.toFixed(1))}</span><span><i>気分</i>${cmp((x) => x.mood, (v) => v.toFixed(1))}</span></div></div>`;
}

// ── 音：自然音のBGMと、押したときの音。音源ファイルは使わず、その場で鳴らす ──
var bgm = localStorage.getItem('lq-bgm2') === 'on';
var sndOut = null, sfxBus = null, bgmBus = null, bgmNodes = [], bgmTimers = [], bgmOn = false, noiseBuf = null;
function audio() {
  actx = actx || new (window.AudioContext || window.webkitAudioContext)();
  if (!sndOut) {
    sndOut = actx.createDynamicsCompressor(); sndOut.connect(actx.destination);
    sfxBus = actx.createGain(); sfxBus.gain.value = 0.9; sfxBus.connect(sndOut);
    const dl = actx.createDelay(1); dl.delayTime.value = 0.19; const fb = actx.createGain(); fb.gain.value = 0.28; const wet = actx.createGain(); wet.gain.value = 0.22;
    sfxBus.connect(dl); dl.connect(fb).connect(dl); dl.connect(wet).connect(sndOut);
    bgmBus = actx.createGain(); bgmBus.gain.value = 0; bgmBus.connect(sndOut);
    noiseBuf = actx.createBuffer(1, actx.sampleRate * 3, actx.sampleRate); const ch = noiseBuf.getChannelData(0); let last = 0;
    for (let i = 0; i < ch.length; i += 1) { const w = Math.random() * 2 - 1; last = (last + 0.04 * w) / 1.04; ch[i] = last * 5 + w * 0.15; }
  }
  if (actx.state === 'suspended') actx.resume();
  return actx;
}
// 木琴のような、丸くて余韻のある音
function bell(f, at = 0, vol = 0.14, dur = 0.7) {
  const a = audio(); const t0 = a.currentTime + at;
  [[1, 1, 'sine'], [2, 0.32, 'sine'], [4.02, 0.12, 'sine'], [0.5, 0.2, 'triangle']].forEach(([m, v, type], i) => {
    const o = a.createOscillator(); const g = a.createGain(); o.type = type; o.frequency.value = f * m;
    const d = dur / (i === 0 ? 1 : i + 0.6);
    g.gain.setValueAtTime(0.0001, t0); g.gain.exponentialRampToValueAtTime(vol * v, t0 + 0.006); g.gain.exponentialRampToValueAtTime(0.0001, t0 + d);
    o.connect(g).connect(sfxBus); o.start(t0); o.stop(t0 + d + 0.05);
  });
}
// 水滴や木をたたくような短い音
function tok(f = 420, vol = 0.1, drop = 0.55) {
  const a = audio(); const t0 = a.currentTime; const o = a.createOscillator(); const g = a.createGain();
  o.type = 'sine'; o.frequency.setValueAtTime(f, t0); o.frequency.exponentialRampToValueAtTime(f * drop, t0 + 0.07);
  g.gain.setValueAtTime(0.0001, t0); g.gain.exponentialRampToValueAtTime(vol, t0 + 0.004); g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.11);
  o.connect(g).connect(sfxBus); o.start(t0); o.stop(t0 + 0.14);
}
function swish(up = true, vol = 0.05) {
  const a = audio(); const t0 = a.currentTime; const s = a.createBufferSource(); s.buffer = noiseBuf; const f = a.createBiquadFilter(); f.type = 'bandpass'; f.Q.value = 1.2; const g = a.createGain();
  f.frequency.setValueAtTime(up ? 500 : 2400, t0); f.frequency.exponentialRampToValueAtTime(up ? 2600 : 420, t0 + 0.22);
  g.gain.setValueAtTime(0.0001, t0); g.gain.exponentialRampToValueAtTime(vol, t0 + 0.06); g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.26);
  s.connect(f).connect(g).connect(sfxBus); s.start(t0, Math.random() * 2); s.stop(t0 + 0.3);
}
const buzz = (ms) => { try { navigator.vibrate?.(ms); } catch { /* 無い端末 */ } };
function sfx(kind) {
  if (!sound) return;
  if (kind === 'tap') return tok(520 + Math.random() * 60, 0.07);
  if (kind === 'nav') return tok(680, 0.08, 0.7);
  if (kind === 'open') { swish(true); return bell(784, 0.03, 0.05, 0.35); }
  if (kind === 'close') return swish(false, 0.035);
  if (kind === 'pick') return bell(880, 0, 0.08, 0.3);
  if (kind === 'hit') return tok(170, 0.16, 0.5);
  if (kind === 'xp') { buzz(12); bell(1046, 0, 0.13, 0.6); return bell(1568, 0.07, 0.08, 0.5); }
  if (kind === 'done') { buzz([12, 40, 18]); [659, 880, 1318].forEach((f, i) => bell(f, i * 0.08, 0.13, 0.8)); return; }
  if (kind === 'ach') { buzz([10, 30, 10, 30, 24]); [784, 1175, 1568, 2349].forEach((f, i) => bell(f, i * 0.07, 0.11, 0.9)); return; }
  if (kind === 'level') { buzz([20, 50, 20, 50, 60]); [523, 659, 784, 1046, 1318, 1568].forEach((f, i) => bell(f, i * 0.09, 0.14, 1.1)); [523, 784, 1046, 1568].forEach((f) => bell(f, 0.62, 0.09, 1.8)); return; }
  bell(660, 0, 0.1, 0.4);
}
function note(i) {
  if (!sound) return;
  const f = PENTA[Math.min(i, PENTA.length - 1)]; buzz(10);
  bell(f, 0, 0.13, 0.7); if (i >= 2) bell(f * 1.5, 0.05, 0.06, 0.6);
}

// BGM：風はいつも。昼は小川と鳥、夜は虫と焚き火
function bgmStart() {
  if (bgmOn || !bgm || document.hidden) return; const a = audio(); if (a.state !== 'running') return; bgmOn = true; const ph = phaseNow();
  const loop = (type, freq, q, vol, lfoHz, lfoDepth) => {
    const s = a.createBufferSource(); s.buffer = noiseBuf; s.loop = true; const f = a.createBiquadFilter(); f.type = type; f.frequency.value = freq; f.Q.value = q; const g = a.createGain(); g.gain.value = vol;
    const l = a.createOscillator(); l.frequency.value = lfoHz; const lg = a.createGain(); lg.gain.value = lfoDepth; l.connect(lg).connect(f.frequency);
    const l2 = a.createOscillator(); l2.frequency.value = lfoHz * 0.63; const lg2 = a.createGain(); lg2.gain.value = vol * 0.5; l2.connect(lg2).connect(g.gain);
    s.connect(f).connect(g).connect(bgmBus); s.start(0, Math.random() * 2); l.start(); l2.start(); bgmNodes.push(s, l, l2);
  };
  loop('lowpass', 420, 0.4, 0.5, 0.07, 220);
  loop('bandpass', 900, 0.5, 0.1, 0.11, 300);
  if (ph === 'day' || ph === 'dawn') { loop('bandpass', 2400, 0.7, 0.045, 0.9, 700); loop('highpass', 5200, 0.3, 0.012, 1.7, 900); }
  const every = (min, max, fn) => { const go = () => { if (!bgmOn) return; fn(); bgmTimers.push(setTimeout(go, (min + Math.random() * (max - min)) * 1000)); }; bgmTimers.push(setTimeout(go, Math.random() * max * 600)); };
  const chirp = (f0, f1, at, len, vol) => { const t0 = a.currentTime + at; const o = a.createOscillator(); const g = a.createGain(); o.type = 'sine'; o.frequency.setValueAtTime(f0, t0); o.frequency.exponentialRampToValueAtTime(f1, t0 + len);
    g.gain.setValueAtTime(0.0001, t0); g.gain.exponentialRampToValueAtTime(vol, t0 + len * 0.3); g.gain.exponentialRampToValueAtTime(0.0001, t0 + len); const p = a.createStereoPanner ? a.createStereoPanner() : null;
    if (p) { p.pan.value = chirp.pan; o.connect(g).connect(p).connect(bgmBus); } else o.connect(g).connect(bgmBus); o.start(t0); o.stop(t0 + len + 0.02); };
  const bird = () => { chirp.pan = Math.random() * 1.6 - 0.8; const base = 2200 + Math.random() * 1800; const n = 2 + Math.floor(Math.random() * 5); const kind = Math.random();
    for (let i = 0; i < n; i += 1) { const up = kind < 0.5 ? 1.25 : 0.8; chirp(base * (1 + (Math.random() - 0.5) * 0.1), base * up, i * (0.09 + (kind > 0.8 ? 0.08 : 0)), 0.07 + Math.random() * 0.05, 0.05 + Math.random() * 0.04); } };
  const cricket = () => { chirp.pan = Math.random() * 1.6 - 0.8; const f = 3900 + Math.random() * 900; const n = 3 + Math.floor(Math.random() * 3); for (let k = 0; k < n; k += 1) for (let i = 0; i < 3; i += 1) chirp(f, f * 1.01, k * 0.34 + i * 0.045, 0.03, 0.022); };
  const crackle = () => { const t0 = a.currentTime; const s = a.createBufferSource(); s.buffer = noiseBuf; const f = a.createBiquadFilter(); f.type = 'highpass'; f.frequency.value = 1800 + Math.random() * 2500; const g = a.createGain();
    g.gain.setValueAtTime(0.0001, t0); g.gain.exponentialRampToValueAtTime(0.05 + Math.random() * 0.1, t0 + 0.003); g.gain.exponentialRampToValueAtTime(0.0001, t0 + 0.03 + Math.random() * 0.05); s.connect(f).connect(g).connect(bgmBus); s.start(t0, Math.random() * 2.5); s.stop(t0 + 0.12); };
  const owl = () => { chirp.pan = Math.random() - 0.5; chirp(340, 300, 0, 0.35, 0.05); chirp(330, 290, 0.5, 0.5, 0.05); };
  if (ph === 'day') every(2, 7, bird);
  if (ph === 'dawn') every(1, 4, bird);
  if (ph === 'dusk') { every(5, 12, bird); every(2, 5, cricket); }
  if (ph === 'night') { every(1.2, 3.5, cricket); every(0.8, 3, crackle); every(25, 60, owl); }
  bgmBus.gain.cancelScheduledValues(a.currentTime); bgmBus.gain.setValueAtTime(bgmBus.gain.value, a.currentTime); bgmBus.gain.linearRampToValueAtTime(0.5, a.currentTime + 3);
}
function bgmStop() {
  if (!bgmOn) return; bgmOn = false; bgmTimers.forEach(clearTimeout); bgmTimers = [];
  const a = actx; const ns = bgmNodes; bgmNodes = []; bgmBus.gain.cancelScheduledValues(a.currentTime); bgmBus.gain.setValueAtTime(bgmBus.gain.value, a.currentTime); bgmBus.gain.linearRampToValueAtTime(0, a.currentTime + 0.6);
  setTimeout(() => ns.forEach((n) => { try { n.stop(); } catch { /* 済み */ } }), 700);
}
function renderBgmBtn() { const b = $('#bgmBtn'); if (b) { b.classList.toggle('off', !bgm); b.setAttribute('aria-label', bgm ? '自然の音を止める' : '自然の音を流す'); } }
// ブラウザの決まりで、音は最初に画面を触ったあとから鳴る
// iPhone は消音スイッチが入っていると画面の音が鳴らない。「再生」の扱いにして、スイッチに関係なく流す
var keepAlive = null;
function unlockAudio() {
  try { if (navigator.audioSession) navigator.audioSession.type = 'playback'; } catch { /* 古い端末 */ }
  if (!keepAlive) { keepAlive = new Audio('data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAQB8AAIA+AAACABAAZGF0YQAAAAA='); keepAlive.loop = true; keepAlive.setAttribute('playsinline', ''); }
  keepAlive.play().catch(() => {});
}
const wake = () => { if (!bgm || document.hidden) return; unlockAudio(); const a = audio(); if (a.state === 'running') bgmStart(); else a.resume().then(() => bgmStart()).catch(() => {}); };
['pointerdown', 'touchend', 'keydown', 'click'].forEach((ev) => document.addEventListener(ev, wake, { capture: true, passive: true }));
// 画面を離れたら止め、戻ったらすぐ流し直す
document.addEventListener('visibilitychange', () => { if (document.hidden) bgmStop(); else wake(); });
window.addEventListener('pageshow', wake); window.addEventListener('focus', wake);
// 音が途切れていたら流し直す
setInterval(() => { if (bgm && !document.hidden && actx && actx.state === 'running' && !bgmOn) bgmStart(); else if (bgm && !document.hidden && actx && actx.state !== 'running') actx.resume().catch(() => {}); }, 4000);
wake();
document.addEventListener('click', (e) => {
  const t = e.target.closest('button, [data-go], [data-act], [data-send], [data-pick], [data-cat], summary, .quest'); if (!t) return;
  if (t.closest('#bgmBtn')) { bgm = !bgm; localStorage.setItem('lq-bgm2', bgm ? 'on' : 'off'); if (bgm) bgmStart(); else bgmStop(); renderBgmBtn(); toast(bgm ? '自然の音を流します' : '自然の音を止めました', '音'); return; }
  if (!sound) return;
  const ds = t.dataset;
  if (ds.send || ds.act === 'rp-submit' || t.id === 'submitBtn') return;
  if (t.classList.contains('nav-fab') || ds.act === 'sheet' || ds.cat || t.classList.contains('quest') || ds.act === 'menu' || ds.act === 'search') sfx('open');
  else if (ds.go || ds.dsub) sfx('nav');
  else if (ds.pick || t.classList.contains('chip') || t.classList.contains('vchip')) sfx('pick');
  else if (ds.act === 'close' || ds.act === 'help-close' || ds.act === 'sheet-close') sfx('close');
  else sfx('tap');
}, true);
renderBgmBtn();

// 書き直し用の入力欄（記録・日記で共用）
var editFn = null; var moneyEdit = '';
function editBar(title, text, fn) {
  $('#editBar')?.remove(); editFn = fn;
  const el = document.createElement('div'); el.id = 'editBar'; el.className = 'mic-bar nosr';
  el.innerHTML = `<div class="edit-h">${esc(title)}</div><textarea id="editTa" class="in" rows="4"></textarea><div class="mic-btns"><button type="button" class="btn" data-act="edit-cancel">やめる</button><button type="button" class="btn gold" data-act="edit-save">保存</button></div>`;
  document.body.append(el); const ta = $('#editTa'); ta.value = text; ta.focus();
}

// ── 慈悲の瞑想（対話）：小さいころの自分への言葉を声に出して読み、問いに自分の言葉で答える ──
// ねらいは、毎日ポジティブな気持ちを言葉にする練習。言葉は夜と朝に AI が用意する（meta.metta[日付].turns）。無い日は下の3通りを順に使う。
// 声は端末の音声認識で文字にし、答えには画面の中ですぐ返事をする。会話は保存し、AI が「返事の手紙」と翌日の言葉に生かす。
const METTA_BASE = [
  [['小さいころのぼくへ。今日も、ここに来たよ。息をひとつはいて、肩の力を少し抜こう。', '今、体はどんな感じ？'],
   ['今日一日を、ゆっくり思い出してみる。大きな出来事でなくていい。あたたかい飲み物、外の空気、だれかの一言。そんな小さな場面でいい。', '今日、少しでも「よかった」と思えた場面はどこ？'],
   ['その場面に、もう一度戻ってみよう。どこにいたか。何が見えていたか。胸やお腹のあたりに、何か残っていないかな。', 'そのとき、体のどこがどんな感じだった？'],
   ['その感じに名前をつけてみる。ほっとした。うれしかった。おだやかだった。ありがたかった。少し誇らしかった。ぴったりでなくていい。近い言葉でいい。', '声に出して言ってみよう。「ぼくは今日、〇〇と感じた」'],
   ['きみは小さいころ、うれしい気持ちをうまく言えなかったね。はしゃぐと何か言われる気がして、そっとしまっておくことが多かった。', '小さいころのきみは、本当は何がうれしかったんだろう？'],
   ['もうしまわなくていいよ。うれしいときは、うれしいと言っていい。ほっとしたときは、ほっとしたと言っていい。その気持ちは、きみが今日をちゃんと生きたしるしだから。', '今日の気持ちを、小さいころのきみに伝えるとしたら、なんて言う？'],
   ['ぼくは、きみの小さな「よかった」を、ちゃんと聞きたい。きみが笑うと、ぼくもうれしい。きみが安心していると、ぼくも安心する。', '明日、どんな「よかった」に気づけたらいい？'],
   ['小さいころのぼくへ。きみが、安心していられますように。きみが、自分のうれしさを大切にできますように。きみが、ありのままで愛されますように。きみが、しあわせでありますように。', '']],
  [['小さいころのぼくへ。今日もおつかれさま。鼻からゆっくり息を吸って、口から長くはこう。', '息をはいたあと、どんな感じがする？'],
   ['今日、ぼくの体はたくさん働いてくれた。歩いて、食べて、考えて、ここまで連れてきてくれた。', '今日、体がよく動いてくれたと思う場面は？'],
   ['ありがたいと感じることは、うれしいと感じることの入り口になる。大きな感謝でなくていい。小さな「助かった」でいい。', '今日、何かに「助かった」と感じたことはある？'],
   ['その「助かった」のとき、胸の奥が少しゆるまなかったかな。その感じを、言葉にしてみよう。ありがたい。ほっとした。あたたかい。安心した。', '今の気持ちにいちばん近い言葉を、声に出して言ってみよう'],
   ['小さいころのきみは、だれかに「ありがとう」と言われると、どこかくすぐったかったね。受け取っていいのか、迷っていたのかもしれない。', '小さいころ、言われてうれしかった言葉を覚えている？'],
   ['今のぼくから、きみに言うよ。ここまで来てくれて、ありがとう。きみがいたから、今日のぼくがいる。', 'きみに「ありがとう」と言ってみて、どんな感じがした？'],
   ['うれしさや感謝は、言葉にするたびに少しずつ大きくなる。今日言えた一言は、明日のきみの支えになる。', '今日の気持ちを、ひとことでまとめると？'],
   ['小さいころのぼくへ。きみの体が、やすらいでいますように。きみが、受け取ったやさしさに気づけますように。きみが、ありのままで愛されますように。きみが、しあわせでありますように。', '']],
  [['小さいころのぼくへ。今日もここに来られたね。それだけで、ひとつできたことがある。息をひとつはいて、背中をゆるめよう。', '今日、ここに来るまでに何をしてきた？'],
   ['ぼくたちは、できなかったことばかり数えてしまう。でも今日は、できたことのほうを数えてみよう。小さくていい。起きた。水を飲んだ。だれかに返事をした。', '今日できたことを、3つ言ってみよう'],
   ['その中で、少しだけ胸を張れるものはどれだろう。自分でやると決めて、やったこと。', 'いちばん「やれた」と思えるのはどれ？'],
   ['それをやれたとき、どんな気持ちだった？ 誇らしい。すっきりした。満たされた。気持ちよかった。照れくさかった。どれも、ちゃんとした気持ちだよ。', '声に出して言ってみよう。「ぼくは今日、〇〇できて、〇〇と感じた」'],
   ['小さいころのきみは、ほめられても「たいしたことない」と言ってしまったね。自分で自分を認めるのが、少しこわかったのかもしれない。', '小さいころのきみが、本当はほめてほしかったことは？'],
   ['今のぼくが、ほめるよ。きみは、よくやっている。結果がどうでも、やろうとしたことを、ぼくは知っている。', 'ほめられて、今どんな気持ち？'],
   ['誇らしい気持ちを感じるのは、わがままではない。きみが自分を大切にしている、というしるしだよ。', '明日、自分をほめるとしたら、何をほめたい？'],
   ['小さいころのぼくへ。きみが、自分のがんばりを認められますように。きみが、安心して喜べますように。きみが、ありのままで愛されますように。きみが、しあわせでありますように。', '']],
];
// 気持ちの言葉（声の中から見つける）。[見つける言い方, 画面に出す言葉]
const POS_WORDS = [['うれし', 'うれしい'], ['嬉し', 'うれしい'], ['ほっと', 'ほっとした'], ['ホッと', 'ほっとした'], ['楽し', '楽しい'], ['ありがた', 'ありがたい'], ['有難', 'ありがたい'], ['感謝', 'ありがたい'], ['ありがとう', 'ありがたい'], ['誇らし', '誇らしい'], ['誇り', '誇らしい'], ['わくわく', 'わくわく'], ['ワクワク', 'わくわく'], ['満た', '満たされた'], ['充実', '満たされた'], ['おだやか', 'おだやか'], ['穏やか', 'おだやか'], ['落ち着', 'おだやか'], ['安心', '安心した'], ['気持ちよ', '気持ちよかった'], ['気持ち良', '気持ちよかった'], ['心地よ', '気持ちよかった'], ['すっきり', 'すっきりした'], ['スッキリ', 'すっきりした'], ['あたたか', 'あたたかい'], ['温か', 'あたたかい'], ['暖か', 'あたたかい'], ['感動', '感動した'], ['なつかし', 'なつかしい'], ['懐かし', 'なつかしい'], ['すがすがし', 'すがすがしい'], ['清々し', 'すがすがしい'], ['愛おし', 'いとおしい'], ['いとおし', 'いとおしい'], ['面白', 'おもしろい'], ['おもしろ', 'おもしろい'], ['幸せ', 'しあわせ'], ['しあわせ', 'しあわせ'], ['達成感', '誇らしい'], ['照れ', '照れくさい'], ['好き', '好き'], ['やすら', 'やすらいだ'], ['ゆるん', 'ゆるんだ'], ['軽く', '軽くなった']];
const NEG_WORDS = [['不安', '不安'], ['焦', '焦り'], ['心配', '心配'], ['こわ', 'こわい'], ['怖', 'こわい'], ['悲し', '悲しい'], ['さみし', 'さみしい'], ['寂し', 'さみしい'], ['むなし', 'むなしい'], ['がっかり', 'がっかり'], ['イライラ', 'イライラ'], ['いらいら', 'イライラ'], ['悔し', '悔しい'], ['腹が立', '腹が立った'], ['疲れ', '疲れた'], ['しんど', 'しんどい'], ['だる', 'だるい'], ['モヤモヤ', 'モヤモヤ'], ['もやもや', 'モヤモヤ'], ['恥ずかし', '恥ずかしい'], ['申し訳', '申し訳ない'], ['つら', 'つらい'], ['辛', 'つらい']];
const PICK_WORDS = ['うれしい', 'ほっとした', 'おだやか', '安心した', 'ありがたい', '楽しい', 'すっきりした', '誇らしい', '満たされた', 'あたたかい', '気持ちよかった', 'わくわく'];
const findWords = (t, list) => [...new Set(list.filter(([k]) => t.includes(k)).map(([, v]) => v))];
var mt = null;
function mettaTurns() {
  const ai = state.metta?.[state.today]?.turns;
  if (Array.isArray(ai) && ai.length >= 4) return { from: 'ai', turns: ai.map((x) => [String(x.read || ''), String(x.ask || '')]) };
  return { from: 'base', turns: METTA_BASE[dayNo(state.today) % METTA_BASE.length] };
}
function mettaOpen() {
  closeOverlay?.(); const { from, turns } = mettaTurns();
  const prev = Object.keys(state.metta || {}).filter((d) => d < state.today && state.metta[d].letter).sort().pop();
  mt = { step: 'intro', from, turns, i: 0, phase: 'read', said: '', reply: '', chips: false, talk: [], pos: new Set(), neg: new Set(), t0: Date.now(), letter: prev ? state.metta[prev].letter : '' };
  let el = $('#metta'); if (!el) { el = document.createElement('div'); el.id = 'metta'; el.className = 'metta'; document.body.append(el); }
  el.hidden = false; mettaRender();
}
function mettaClose() { mtListen(false); mt = null; const el = $('#metta'); if (el) { el.hidden = true; el.innerHTML = ''; } }
// 声を文字にする（端末の音声認識）。使えない端末では、文字で書く欄だけを出す
var mtRec = null;
function mtListen(on) {
  if (mtRec) { const r = mtRec; mtRec = null; try { r.stop(); } catch { /* 済み */ } }
  if (!on || !mt) return;
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition; if (!SR) { toast('この端末では声の文字起こしが使えません。下の欄に書いてください', '！'); return; }
  const r = new SR(); mtRec = r; r.lang = 'ja-JP'; r.interimResults = true; r.continuous = true; const base = mt.said ? `${mt.said} ` : '';
  r.onresult = (e) => { if (!mt) return; mt.said = base + [...e.results].map((x) => x[0].transcript).join(''); const ta = $('#mtSaid'); if (ta) ta.value = mt.said; };
  r.onerror = (e) => { if (e.error === 'not-allowed' || e.error === 'service-not-allowed') toast('マイクの許可が必要です', '！'); };
  r.onend = () => { if (mtRec === r) { mtRec = null; $('#metta .mt-mic')?.classList.remove('on'); } };
  try { r.start(); $('#metta .mt-mic')?.classList.add('on'); } catch { mtRec = null; }
}
// 答えへの返事。気持ちの言葉が出ていれば受け止め、出ていなければ近い言葉を選べるようにする
function mettaReply(ask, said) {
  const p = findWords(said, POS_WORDS); const n = findWords(said, NEG_WORDS); const k = mt.i;
  p.forEach((w) => mt.pos.add(w)); n.forEach((w) => mt.neg.add(w));
  if (p.length) return { text: `「${p.join('」「')}」と言えたね。${['その気持ちを、もう一度胸の中で感じてみよう。', '小さいころのきみも、それを聞いてうれしいと思う。', '言葉にできた。それがいちばん大事なことだよ。', 'その言葉を、今日のきみの中にしまっておこう。'][k % 4]}`, chips: false };
  if (n.length) return { text: `「${n.join('」「')}」もあったんだね。そう感じていいよ。そのうえで、ほんの少しでも「よかった」と思えたことはなかったかな。近い言葉があれば選んでみよう。`, chips: true };
  const snip = said.replace(/\s+/g, '').slice(0, 24);
  if (!snip) return { text: 'うまく言えなくても大丈夫。近い言葉を選んでみよう。', chips: true };
  return { text: `「${snip}${said.length > 24 ? '…' : ''}」なんだね。話してくれてありがとう。そのとき、どんな気持ちだった？ 近い言葉を選んで、声に出してみよう。`, chips: true };
}
function mettaRender() {
  const el = $('#metta'); if (!el || !mt) return; let body = '';
  const mic = (label) => `<button class="mt-mic ${mtRec ? 'on' : ''}" data-mt="mic">${MIC}<span>${label}</span></button>`;
  if (mt.step === 'intro') body = `<p class="mt-lead">小さいころの自分と話す時間です。</p><p class="mt-sub">出てくる言葉を声に出して読み、問いには自分の言葉で答えます。${mt.from === 'ai' ? '今日の言葉は、最近の記録から用意しました。' : ''}</p>
    ${mt.letter ? `<div class="mt-letter"><em>きのうの話への返事</em><p>${esc(mt.letter)}</p></div>` : ''}<button class="mt-go" data-mt="begin">はじめる</button>`;
  if (mt.step === 'talk') {
    const [read, ask] = mt.turns[mt.i];
    body = `<p class="mt-count">${mt.i + 1} / ${mt.turns.length}</p><p class="mt-line">${esc(read)}</p>`;
    if (mt.phase === 'read') body += `<p class="mt-sub">声に出して、ゆっくり読みます</p>${mic(mtRec ? '聞いています' : '読み上げる')}<button class="mt-go" data-mt="readdone">読んだ</button>`;
    if (mt.phase === 'answer') body += `<p class="mt-ask">${esc(ask)}</p>${mic(mtRec ? '聞いています' : '答える')}<textarea id="mtSaid" class="in mt-in" rows="3" placeholder="話した言葉がここに出ます（書いてもいい）">${esc(mt.said)}</textarea><button class="mt-go" data-mt="answered">言い終えた</button>`;
    if (mt.phase === 'reply') body += `<p class="mt-ask">${esc(ask)}</p><div class="mt-said">${esc(mt.said || '（言葉にならなかった）')}</div><div class="mt-reply">${esc(mt.reply)}</div>
      ${mt.chips ? `<div class="mt-feels"><div>${PICK_WORDS.map((w) => `<button class="${mt.pos.has(w) ? 'on' : ''}" data-mt="pick" data-w="${w}">${w}</button>`).join('')}</div></div>` : ''}<button class="mt-go" data-mt="next">${mt.i < mt.turns.length - 1 ? '次へ' : '終える'}</button>`;
  }
  if (mt.step === 'end') body = `<p class="mt-lead">おつかれさまでした。</p><p class="mt-sub">今日、言葉にできた気持ち</p>
    <div class="mt-feels"><div>${[...mt.pos].map((w) => `<button class="on" disabled>${w}</button>`).join('') || '<span class="mt-sub">今日は見つからなかった。探そうとしたことが、練習になっています</span>'}</div></div>
    ${mt.neg.size ? `<p class="mt-sub">ほかに出てきた気持ち: ${esc([...mt.neg].join('・'))}</p>` : ''}<button class="mt-go" data-mt="save">残して終える</button>`;
  el.innerHTML = `<button class="mt-x" data-mt="close" aria-label="やめる">×</button><div class="mt-box">${body}</div>`;
}
async function mettaSave() {
  const m = mt; mettaClose(); if (!m) return;
  const min = Math.max(1, Math.round((Date.now() - m.t0) / 60000)); const feels = [...m.pos, ...m.neg];
  try {
    let r; for (const t of [`瞑想 ${min}分 慈悲の瞑想`, ...(feels.length ? [`気持ち：${feels.join('・')}`] : [])]) r = await api('/api/log', { method: 'POST', body: { text: t, date: state.today } });
    r = await api('/api/metta', { method: 'POST', body: { date: state.today, talk: m.talk, feels } }); apply(r, true);
  } catch { /* オフラインのときは貯めて、あとで送る */ }
  const n = backend?.daysWith ? backend.daysWith('気持ち') : 0;
  toast(`${n ? `気持ちを言葉にした日 ${n}日目` : '残しました'}${m.pos.size ? `・今日の言葉 ${m.pos.size}つ` : ''}`, '心');
}
document.addEventListener('input', (ev) => { if (mt && ev.target.id === 'mtSaid') mt.said = ev.target.value; });
document.addEventListener('click', (ev) => {
  const b = ev.target.closest('[data-mt]'); if (!b) return; const a = b.dataset.mt;
  if (a === 'open') { ev.preventDefault(); ev.stopPropagation(); return mettaOpen(); }
  if (!mt) return;
  if (a === 'close') { if (mt.talk.length && !confirm('ここまでの話を残さずにやめますか？')) return; return mettaClose(); }
  if (a === 'begin') { mt.step = 'talk'; mt.phase = 'read'; return mettaRender(); }
  if (a === 'mic') { if (mtRec) { mtListen(false); return mettaRender(); } if (mt.phase === 'read') mt.said = ''; mtListen(true); return mettaRender(); }
  if (a === 'readdone') { mtListen(false); const [, ask] = mt.turns[mt.i]; mt.said = ''; if (!ask) { mt.talk.push({ read: mt.turns[mt.i][0], ask: '', said: '', reply: '' }); mt.step = 'end'; return mettaRender(); } mt.phase = 'answer'; return mettaRender(); }
  if (a === 'answered') { mtListen(false); const [read, ask] = mt.turns[mt.i]; mt.said = ($('#mtSaid')?.value || mt.said || '').trim(); const r = mettaReply(ask, mt.said); mt.reply = r.text; mt.chips = r.chips; mt.talk.push({ read, ask, said: mt.said, reply: mt.reply }); mt.phase = 'reply'; return mettaRender(); }
  if (a === 'pick') { const w = b.dataset.w; if (mt.pos.has(w)) mt.pos.delete(w); else { mt.pos.add(w); mt.reply = `「${w}」だね。声に出して、言ってみよう。「ぼくは今日、${w}と感じた」`; } const last = mt.talk[mt.talk.length - 1]; if (last) last.picked = [...mt.pos]; return mettaRender(); }
  if (a === 'next') { mt.said = ''; mt.reply = ''; mt.chips = false; if (mt.i < mt.turns.length - 1) { mt.i += 1; mt.phase = 'read'; } else mt.step = 'end'; return mettaRender(); }
  if (a === 'save') return mettaSave();
}, true);
