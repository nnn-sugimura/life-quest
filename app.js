// LIFE QUEST 画面
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const WD = ['日', '月', '火', '水', '木', '金', '土'];
const STAT_KEYS = ['body', 'mind', 'life'];
const STAT_COLOR = { body: '#e07a52', mind: '#6e9be8', life: '#5fb88a' };
const REDUCED = matchMedia('(prefers-reduced-motion: reduce)').matches;

let state = null;
let viewDate = null;
let pollTimer = null;
let firstPaint = true;
let sound = localStorage.getItem('lq-sound') === 'on';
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
  if (state.ai.waiting || state.ai.pending || (GH && state.sync?.pendingOps)) pollTimer = setTimeout(() => load(viewDate, true), GH ? 20000 : 4000);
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

// ── 表示 ──
let page = 'home';
let dailySub = 'input';
let remindSub = 'mine';
let taskView = 'all';
function render() {
  renderTop();
  renderGreet();
  renderOnboard();
  renderStatus();
  renderMemo();
  renderNext();
  renderAdvice();
  renderBriefing();
  renderTodayPhoto();
  renderDailies();
  renderTaskPanel();
  renderNutrition();
  renderEntries();
  renderBoss();
  renderAdventure();
  renderMemories();
  renderTrophies();
  renderTasks();
  renderRecipes();
  renderBody();
  renderRemind();
  renderDaily();
  renderSheet();
  renderNav();
  hydratePhotos();
}

const TAB_NAME = { home: 'ホーム', remind: '日次リマインド', tasks: 'タスク', daily: '日報', boss: '冒険', trophy: '実績', album: '思い出', recipes: 'レシピ帳', body: '体のデータ' };
const DAILY_SUB = { input: '入力', calendar: 'カレンダー', week: '振り返り', growth: '成長レポート', past: 'これまでの日報' };
function renderTop() {
  $('#dateLabel').textContent = viewDate === state.today ? `今日・${fmtDate(viewDate)}` : fmtDate(viewDate);
  $('#nextDay').disabled = viewDate >= state.today;
  const parts = page === 'home' ? ['<b>ホーム</b>'] : ['ホーム', page === 'daily' ? `${TAB_NAME.daily}` : `<b>${TAB_NAME[page]}</b>`];
  if (page === 'daily') { parts[1] = '日報'; parts.push(`<b>${DAILY_SUB[dailySub]}</b>`); }
  $('#crumb').innerHTML = parts.join('<span class="sep">/</span>');
}

function renderStatus() {
  const ch = state.character; const d = state.day;
  const e = d.energy;
  const near = STAT_KEYS.map((k) => ({ k, left: state.stats[k].next - state.stats[k].cur })).sort((a, b) => a.left - b.left)[0];
  const avg = STAT_KEYS.reduce((a, k) => a + state.stats[k].cur / state.stats[k].next, 0) / 3;
  const parts = (d.energyParts || []).filter((p) => p.v != null);
  $('#statusCard').innerHTML = `<div class="card-head"><h2>今日のエネルギー</h2>${ch.energyStreak ? `<span class="badge done">ハイエネルギー ${ch.energyStreak}日連続</span>` : `<span class="sub">人生の目的：${esc(ch.purpose || 'ハイエネルギーで生きる')}</span>`}</div>
    <div class="status-row"><div class="energy-big"><b id="energyNum" class="${e == null ? '' : e >= 80 ? 'hi' : e < 50 ? 'lo' : ''}">${e ?? '–'}</b><span>${e == null ? '睡眠と体感で決まる' : e >= 80 ? 'ハイエネルギー' : `80まであと${80 - e}`}</span></div>
    <div class="status-lines"><div class="bar ${e >= 80 ? 'green' : ''}"><i style="width:${e ?? 0}%"></i></div>
      <div class="eparts">${parts.map((p) => `<span class="ep">${p.name} <b>${p.v}</b></span>`).join('') || '<span class="sub">「寝た 0:30 起きた 7:00 エネルギー4」と記録すると出ます</span>'}</div>
      <div class="status-top"><span>Lv <b id="lvNum">${ch.level}</b>・レベル${ch.level + 1}まで あと ${near.left} XP（${state.stats[near.k].name}）</span><span class="sub">累計 ${ch.totalXp.toLocaleString()} XP</span></div>
      <div class="bar"><i style="width:${pct(avg)}"></i></div></div></div>
    <div class="stats3">${STAT_KEYS.map((k) => { const s = state.stats[k]; return `<div class="stat" id="stat-${k}"><div class="stat-name"><i style="background:${STAT_COLOR[k]}"></i>${esc(s.name)}<b>Lv ${s.lv}</b></div><div class="thin"><i style="width:${pct(s.cur / s.next)};background:${STAT_COLOR[k]}"></i></div><div class="stat-xp">${s.cur} / ${s.next}</div></div>`; }).join('')}</div>`;
}

// 自分の重要事項（HUBと同じ。1行ずつ）
function renderMemo() {
  const ms = state.memos || [];
  $('#memoCard').innerHTML = `<div class="card-head"><h2>自分の重要事項<small>忘れたくないこと</small></h2></div>
    ${ms.map((m) => `<div class="memo ${m.done ? 'done' : ''}"><button class="ck" data-memo-toggle="${m.id}" aria-label="済"></button><span>${esc(m.text)}</span><button class="x" data-memo-del="${m.id}" aria-label="消す">×</button></div>`).join('')}
    <input class="memo-in" id="memoIn" placeholder="・ 忘れたくないことを1行ずつ入力…（Enterで追加）">`;
}

// 右側のタスク欄（HUBと同じ：今週の残り・期限切れ・一覧）
function taskDue(t) {
  if (!t.due) return { cls: '', label: '' };
  if (t.due < state.today) { const n = Math.round((Date.parse(state.today) - Date.parse(t.due)) / 86400000); return { cls: 'over', label: `${n}日超過` }; }
  if (t.due === state.today) return { cls: 'today', label: '今日' };
  const x = new Date(`${t.due}T12:00:00+09:00`); return { cls: '', label: `${x.getMonth() + 1}/${x.getDate()}` };
}
function renderTaskPanel() {
  const open = (state.tasks || []).filter((t) => t.status !== 'done');
  const weekEnd = shiftDate(state.week.weekStart, 6);
  const thisWeek = open.filter((t) => !t.due || t.due <= weekEnd);
  const over = open.filter((t) => t.due && t.due < state.today);
  $('#taskPanel').innerHTML = `<div class="card-head"><h2>タスク<small>全${open.length}件</small></h2><div class="acts"><button class="link-btn" data-go="tasks">すべて見る</button><button class="link-btn" data-act="newtask" aria-label="タスクを作成">＋</button></div></div>
    <div class="remain">今週の残り <b>${thisWeek.length}</b> 件</div>
    ${over.length ? `<div class="overdue-line">${over.length} 期限切れ</div>` : ''}
    ${open.slice(0, 6).map((t) => { const du = taskDue(t); return `<div class="task-row"><button class="cb" data-task-done="${t.id}" aria-label="完了"></button><span class="tt">${esc(t.title)}</span><span class="due ${du.cls}">${du.label}</span></div>`; }).join('') || '<div class="empty">タスクはありません。＋ か日報の「明日やること」から作れます</div>'}`;
}

// ── 記録の項目（近道・記録シート・クエストで共通）──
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
  { id: 'morning', name: '朝の負荷', color: '#e5a23a', tmpl: '冷水シャワー', help: '<b>起きてすぐ、スマホより先に小さな負荷</b>。外を歩く・冷水シャワー・億劫なことを1分でも。<br>例：<code>冷水シャワー</code>　<code>朝散歩 15分</code>　<code>億劫なこと: 机の片付け</code>' },
  { id: 'salt', name: '水と塩', color: '#7aa6c2', tmpl: '白湯 塩3g', help: '<b>白湯に塩を入れて1日3回・合計10g</b>（天然塩・食塩相当量90%以下）。断食の日は＋2〜3g。<br>例：<code>白湯 塩3g</code>　<code>白湯に塩 3回</code>' },
  { id: 'food', name: '食事', color: '#e07a52', tmpl: '昼 ', help: '<b>いつ・何を・どれだけ</b>。糖は悪ではなく過剰が問題。夜の糖質はむしろOK。<br>例：<code>朝 卵2個 納豆1パック</code>　<code>夜 全粒粉パスタ1皿 バター1かけ</code><br>自分で作ったら頭に「自炊」：<code>自炊 夜 鮭1切れ 味噌汁</code>' },
  { id: 'move', name: '歩く・動く', color: '#d9608f', tmpl: '歩数 ', help: '<b>歩数は自分の平均＋5〜10%</b>（3日分の記録から自動で目安を出します）。早歩き・HIIT・発汗有酸素・ヨガも。<br>例：<code>歩数 7200</code>　<code>早歩き 20分</code>　<code>HIIT 4分</code>　<code>発汗有酸素 25分</code>　<code>ヨガ 30分</code>' },
  { id: 'breath', name: '呼吸・瞑想', color: '#8b7cf0', tmpl: '呼吸法 5分', help: '<b>呼吸法か瞑想を5分</b>。5秒吸って5秒吐く／4-7-8呼吸。1分間の呼吸数も記録できます（安静時5〜6回が理想）。<br>例：<code>呼吸法 5分</code>　<code>瞑想 15分</code>　<code>呼吸数 8回</code>' },
  { id: 'read', name: '読書', color: '#4f8fe6', tmpl: '読書『』ページ', help: '<b>1ページでもOK</b>。古典がおすすめ。<br>例：<code>読書『老子』3ページ</code>　<code>読書 10分</code>' },
  { id: 'diary', name: '日報', color: '#9b7be8', tmpl: '振り返り: ', help: '<b>事実と解釈を分けて書く</b>。「もう無理」は解釈、「心拍が上がっていた」は事実。<br>例：<code>振り返り: HIIT中に心拍が上がった（事実）。無理だと思った（解釈）</code>　長く書くなら「日記」タブへ' },
  { id: 'cook', name: '自炊', color: '#2fa8a0', tmpl: '自炊した', help: '<b>質の良い素材で1食</b>。「自炊した」だけでもOK。下の<b>レシピ帳のボタン</b>を押すと、料理名つきで1タップで記録できます。<br>例：<code>自炊 夜 鮭1切れ 味噌汁 ご飯150g</code>' },
  { id: 'night', name: '夜の引き算', color: '#5b6b8c', tmpl: '照明を落とした', help: '<b>照明をロウソク1本くらいまで落とす・スマホを離す</b>。スクリーンタイムも記録できます。<br>例：<code>照明を落とした</code>　<code>スマホを玄関に置いた</code>　<code>スクリーンタイム 3時間</code>' },
  { id: 'sleep', name: '睡眠・体感', color: '#6e7fd1', tmpl: '寝た 0:00 起きた 7:00 エネルギー4', help: '<b>寝た時刻・起きた時刻・今の体感エネルギー（1〜5）</b>。今日のエネルギーの土台になります。昼や夜にも「エネルギー3」だけで書き足せます。<br>例：<code>寝た 0:30 起きた 7:00 エネルギー4</code><br>目安：5 みなぎる／4 良い／3 ふつう／2 だるい／1 空っぽ' },
  { id: 'photo', name: '写真', color: '#c9688a', tmpl: '', help: '<b>今日の一枚</b>。食事・景色・芸術、なんでも。' },
  { id: 'money', name: 'お金', color: '#3fae7f', tmpl: ' 円', help: '<b>何に・いくら</b>。<br>例：<code>コンビニ 680円</code>　<code>支出なし</code>' },
];
const tileHtml = (id, color) => `<span class="tile" style="background:${color}"><svg viewBox="0 0 24 24">${IC[id] || IC.main}</svg></span>`;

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

function renderGreet() {
  const h = Number(new Date().toLocaleString('en-US', { hour: 'numeric', hour12: false, timeZone: 'Asia/Tokyo' }));
  const hello = h < 4 ? 'こんばんは' : h < 11 ? 'おはようございます' : h < 18 ? 'こんにちは' : 'こんばんは';
  $('#greet').textContent = viewDate === state.today ? `${hello}、${state.character.name}さん。` : `${fmtDate(viewDate)}の記録`;
  const done = doneCats();
  const unsub = (state.unsubmitted || []).length;
  const openTasks = (state.tasks || []).filter((t) => t.status !== 'done').length;
  const fixed = [
    `<button class="sc" data-go="tasks">${tileHtml('main', '#4f7df3')}タスク${openTasks ? `<span class="badge count">${openTasks}</span>` : ''}</button>`,
    `<button class="sc" data-go="daily">${tileHtml('diary', '#3fae7f')}日報${unsub ? `<span class="badge todo">未提出 ${unsub}日</span>` : (state.day.review?.submittedAt ? '<span class="badge done">提出済</span>' : '')}</button>`,
  ];
  $('#shortcuts').innerHTML = fixed.join('') + CATS.filter((c) => !['money', 'photo', 'diary'].includes(c.id)).map((c) => `<button class="sc" data-cat="${c.id}">${tileHtml(c.id, c.color)}${c.name}${done[c.id] ? '<span class="badge done">済</span>' : ''}</button>`).join('');
}

function onboardItems() {
  const c = state.character.counters || {};
  return [
    { t: '朝イチの小さな負荷を記録する（冷水シャワー・朝散歩）', done: (c.morningDays || 0) > 0 || state.day.metrics.mornings > 0, act: 'cat', cat: 'morning' },
    { t: '白湯に塩を入れて飲み、記録する', done: state.timeline.some((x) => x.salt > 0), act: 'cat', cat: 'salt' },
    { t: '食事を1回記録する', done: state.timeline.some((x) => x.kcal > 0), act: 'cat', cat: 'food' },
    { t: '日報を書いてコーチに聞く', done: (c.reflectDays || 0) > 0, act: 'go', go: 'book' },
    { t: '宝箱を開けてミニゲームで遊ぶ', done: (state.character.issenBest || 0) > 0, act: 'go', go: 'boss' },
  ];
}

function renderOnboard() {
  const items = onboardItems(); const n = items.filter((i) => i.done).length;
  if (n === items.length || localStorage.getItem('lq-ob-hide') === '1') { $('#onboardSide').innerHTML = ''; $('#onboardMobile').innerHTML = ''; return; }
  const html = `<div class="onboard"><div class="ob-head"><b>はじめての方へ</b><button class="link-btn" data-act="ob-hide">閉じる</button></div>
    <div class="ob-sub"><span class="num">${n} / ${items.length}</span>この5つで使い方がわかります</div>
    <div class="ob-bar">${items.map((i) => `<i class="${i.done ? 'on' : ''}"></i>`).join('')}</div>
    <div class="ob-list">${items.map((i, k) => `<button class="ob-item ${i.done ? 'done' : ''}" data-ob="${k}"><i></i>${esc(i.t)}</button>`).join('')}</div></div>`;
  $('#onboardSide').innerHTML = html; $('#onboardMobile').innerHTML = html;
}

// 今やること：次の1手を1つだけ
function renderNext() {
  const el = $('#nextAction');
  if (viewDate !== state.today) { el.innerHTML = ''; el.style.display = 'none'; return; }
  el.style.display = '';
  const d = state.day; const m = d.metrics; const done = doneCats();
  const h = Number(new Date().toLocaleString('en-US', { hour: 'numeric', hour12: false, timeZone: 'Asia/Tokyo' }));
  const q = (id) => d.dailies.find((x) => x.id === id) || { done: true };
  const saltNeed = h < 11 ? 1 : h < 16 ? 2 : 3;
  const C = (id) => CATS.find((c) => c.id === id);
  const mk = (id, k, t, sub, act = 'cat', btn = '記録する') => ({ cat: id, color: C(id)?.color || '#d1ab6e', k, t, s: sub, act, btn });
  let pick = null;
  if (!state.loginClaimed) pick = { cat: 'main', color: '#d1ab6e', k: 'まずはここから', t: '今日の宝箱を開ける', s: '毎日開くと経験値。7日目は大当たり確定', act: 'chest', btn: '開ける' };
  else if (!q('morning').done && h < 12) pick = mk('morning', '朝イチ', 'スマホより先に、小さな負荷を1つ', '外を歩く・冷水シャワー・億劫なことを1分でも');
  else if (!done.sleep && h < 12) pick = mk('sleep', '朝', '睡眠と体感エネルギーを記録する', '例：寝た 0:30 起きた 7:00 エネルギー4（今日のエネルギーの土台）');
  else if (!q('salt').done && m.saltTimes < saltNeed) pick = mk('salt', '水と塩', `白湯に塩を入れて飲む（${m.saltTimes + 1}回目）`, `1日3回・合計${state.saltTarget}g。今 ${m.saltG}g`);
  else if (!done.food && h >= 10) pick = mk('food', '食事', '食べたものを記録する', '例：朝 卵2個 納豆1パック');
  else if (!q('walk').done && h >= 12) pick = mk('move', '歩く', `あと ${Math.max(0, (d.stepsTarget || 6000) - m.steps).toLocaleString()} 歩`, `今日の目安 ${(d.stepsTarget || 6000).toLocaleString()}歩（平均＋5〜10%）。早歩き20分でもクリア`);
  else if (!q('breath').done) pick = mk('breath', '呼吸', '呼吸法か瞑想を5分', '5秒吸って5秒吐く。仕事の合間や寝る前に');
  else if (!q('read').done) pick = mk('read', '読書', '本を1ページだけ読む', '1ページでもクリア。古典がおすすめ');
  else if (!q('cook').done && h >= 17) pick = mk('cook', '自炊', '質の良い素材で1食つくる', '「自炊した」だけでも記録できます');
  else if (!q('night').done && h >= 20) pick = mk('night', '夜の引き算', '照明を落として、スマホを離す', 'ロウソク1本くらいの明るさへ。スマホは玄関や別室に');
  else if (!q('reflect').done && h >= 19) pick = mk('diary', '日報', '今日を、事実と解釈に分けて書く', 'コーチが一言返します', 'go-book', '書く');
  else if (!done.photo) pick = mk('photo', '思い出', '今日の一枚を残す', '食事でも景色でも', 'photo', '撮る');
  if (!pick) {
    const left = d.dailies.filter((x) => !x.done).length;
    el.className = 'card next';
    el.innerHTML = `${tileHtml('main', '#3a3b41')}<div><div class="next-k">今やること</div><div class="next-t">${left ? `残りのデイリーはあと${left}つ` : '今日のデイリーは全部クリア'}</div><div class="next-s">${left ? 'デイリーの行を押すと、その記録画面が開きます' : '冒険タブのミニゲームで遊べます'}</div></div>`;
    return;
  }
  el.className = 'card next';
  el.innerHTML = `${tileHtml(pick.cat, pick.color)}<div><div class="next-k">今やること・${esc(pick.k)}</div><div class="next-t">${esc(pick.t)}</div><div class="next-s">${esc(pick.s)}</div></div>
    <button class="btn gold" data-next="${pick.act}" data-cat="${pick.cat}">${pick.btn}</button>`;
}

function renderBriefing() {
  const el = $('#briefing');
  const m = state.morning;
  const isToday = viewDate === state.today;
  const pg = state.program || {};
  const theme = pg.theme ? `<div class="brief-focus" style="margin:0 0 10px"><b>TWC 第${pg.week}週・${esc(pg.theme.replace(/^WEEK\d+\s*/, ''))}</b><br>${esc(pg.tip)}</div>` : '';
  const head = `<div class="card-head"><h2>今日の作戦<small>AIの朝のブリーフィング</small></h2><span class="sub num">${m ? new Date(m.at).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Tokyo' }) : `毎朝 ${state.schedule.morning}`}</span></div>`;
  if (state.morningRunning) { el.innerHTML = `${head}${theme}<p class="brief-wait">今日の予定と昨日の結果を読んでいます</p>`; return; }
  if (!m) {
    el.innerHTML = `${head}${theme}${mainHtml()}<p class="brief-empty">${isToday ? `毎朝 ${state.schedule.morning} に、Googleカレンダーの予定と昨日の結果から、今日のメインクエストと一言を出します。` : 'この日のブリーフィングはありません。'}</p>
      ${isToday && state.ai.enabled ? '<div class="actions" style="justify-content:flex-start"><button class="btn" data-act="morning">今すぐ作る</button></div>' : ''}`;
    return;
  }
  const sched = m.schedule.length ? `<ul class="brief-sched">${m.schedule.map((s) => { const mm = s.match(/^(\d{1,2}:\d{2})\s*(.*)$/); return `<li><span class="t">${esc(mm ? mm[1] : '終日')}</span><span>${esc(mm ? mm[2] : s)}</span></li>`; }).join('')}</ul>` : '';
  const plan = (p, label) => (p && p.steps?.length ? `<div class="adv-sec"><b>${label}　${esc(p.title)}</b><ul>${p.steps.map((x) => `<li>${esc(x)}</li>`).join('')}</ul></div>` : '');
  el.innerHTML = `${head}${theme}<p class="brief-msg">${esc(m.message)}</p>${sched}${plan(m.move, '運動')}${plan(m.food, '食事')}${mainHtml()}
    ${m.focus.length ? `<div class="brief-focus">優先するデイリー　<b>${m.focus.map(esc).join('・')}</b></div>` : ''}`;
}

function mainHtml() {
  const m = state.day.main;
  const statName = (k) => state.stats[k]?.name || '';
  if (m) {
    const why = state.morning?.main && state.morning.main.title === m.title ? state.morning.main.why : '';
    return `<div class="brief-theme"><b>メインクエスト</b>（${esc(statName(m.stat))} +40 XP${m.suggested ? '・AIの提案' : ''}）<div class="mq-title ${m.done ? 'done' : ''}">${esc(m.title)}</div>${why ? `<div class="sub">${esc(why)}</div>` : ''}
      <div class="actions" style="justify-content:flex-start"><button class="btn sm ${m.done ? '' : 'primary'}" data-act="mq-toggle">${m.done ? '未達成に戻す' : '達成した'}</button><button class="btn sm quiet" data-act="mq-clear">別のにする</button></div></div>`;
  }
  return `<div class="brief-theme"><b>メインクエスト</b>（今日いちばん大事なこと・+40 XP）<div class="mq-form" style="margin-top:6px"><input id="mqInput" placeholder="例：週末の作り置きを済ませる"><select id="mqStat"><option value="life">生活力</option><option value="body">体力</option><option value="mind">知力</option></select><button class="btn sm primary" data-act="mq-set">決める</button></div>
    ${state.carryMain ? `<button class="link-btn" style="margin-top:6px" data-act="mq-carry">昨日の持ち越し「${esc(state.carryMain.title)}」にする</button>` : ''}</div>`;
}
function renderMain() {}

function ringSmall(progress, color, done) {
  const r = 14; const c = 2 * Math.PI * r;
  return `<svg class="ring-s" viewBox="0 0 32 32">${done
    ? `<circle class="dot" cx="16" cy="16" r="15"/><path class="ck" d="M10.5 16.5l3.5 3.5 7.5-8"/>`
    : `<circle class="bg" cx="16" cy="16" r="${r}"/><circle class="fg" cx="16" cy="16" r="${r}" stroke="${color}" stroke-dasharray="${c}" stroke-dashoffset="${c * (1 - progress)}" transform="rotate(-90 16 16)"/>`}</svg>`;
}

const QUEST_CAT = { morning: 'morning', walk: 'move', salt: 'salt', read: 'read', breath: 'breath', reflect: 'diary', cook: 'cook', night: 'night', checkin: 'sleep', protein: 'food', move: 'move', expense: 'money' };
function renderDailies() {
  const d = state.day;
  const left = d.dailies.filter((q) => !q.done).length;
  const w = state.week;
  $('#dailyPanel').innerHTML = `<div class="card-head"><h2>デイリークエスト<small>全${d.dailies.length}件</small></h2><button class="link-btn" data-act="help">書き方</button></div>
    <div class="remain">今日の残り <b>${left}</b> 件${d.perfect ? '<span class="badge done">パーフェクト</span>' : `<span class="sub">あと${Math.max(0, 6 - d.doneCount)}つでパーフェクト</span>`}</div>
    <div class="week">${w.days.map((x) => `<div class="${x.perfect ? 'pf' : ''} ${x.date === state.today ? 'today' : ''}">${x.date === state.today ? '今日' : WD[new Date(`${x.date}T12:00:00+09:00`).getDay()]}<b>${x.hasData ? x.doneCount : '–'}</b></div>`).join('')}</div>
    ${d.dailies.map((q) => `<div class="quest ${q.done ? 'done' : ''}" id="q-${q.id}" data-quest="${q.id}" role="button" tabindex="0">
      ${ringSmall(q.progress, STAT_COLOR[q.stat], q.done)}
      <div><div class="q-title">${esc(q.title)}</div><div class="q-sub">${q.done ? esc(q.label) : `${esc(q.desc || '')}・<span class="q-go">押して記録</span>`}</div></div>
      <div class="q-xp"><b>+${q.xp}</b>${q.done ? 'クリア' : esc(q.label)}</div></div>`).join('')}`;
}

function renderNutrition() {
  const m = state.day.metrics; const st = state.saltTarget || 10; const et = state.eggTarget || 4;
  const r = 44; const c = 2 * Math.PI * r; const p = Math.min(1, m.saltG / st);
  const rows = [['卵', m.eggs, `${m.eggs} / ${et}〜5 個`, m.eggs / et, '#e5a23a'], ['糖質', m.c, `${Math.round(m.c)} g`, Math.min(1, m.c / 200), '#6e9be8'], ['脂質', m.f, `${Math.round(m.f)} g`, Math.min(1, m.f / 100), '#d1ab6e']];
  $('#nutrition').innerHTML = `<div class="card-head"><h2>今日の食<small>水と塩・卵・糖質</small></h2><button class="link-btn" data-cat="salt">白湯と塩を記録</button></div>
    <div class="nutrition"><div class="kcal-ring"><svg viewBox="0 0 96 96"><circle cx="48" cy="48" r="${r}" stroke="var(--line)" /><circle class="fg" cx="48" cy="48" r="${r}" stroke-dasharray="${c}" stroke-dashoffset="${c * (1 - p)}" style="stroke:#7aa6c2"/></svg>
    <div class="center"><b>${Math.round(m.saltG * 10) / 10}</b><span>塩 / ${st}g</span></div></div>
    <div class="macros">${rows.map(([n, , label, frac, col]) => `<div><div class="macro-head"><span>${n}</span><span>${label}</span></div><div class="thin"><i style="width:${pct(frac)};background:${col}"></i></div></div>`).join('')}
    <div class="macro-head"><span>食事</span><span>${m.meals}回・${m.kcal.toLocaleString()} kcal</span></div></div>
    <div class="note">糖は悪ではなく過剰が問題。夜の糖質はむしろOK（夜間の低血糖を防ぐ）。${m.unknownFoods ? `辞書にない食品が ${m.unknownFoods} 品あり、AIが栄養を推定します。` : ''}</div></div>`;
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
    case 'mood': return [`気分 ${d.mood} / 5`, '体調'];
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
function renderEntries() {
  const es = state.day.entries;
  const pend = outbox.filter((o) => (o.body.date || state.today) === viewDate && (o.path === '/api/log' || o.path === '/api/photo'));
  const pendHtml = pend.map((o) => `<div class="entry pending-send">${tileHtml(o.path === '/api/photo' ? 'photo' : 'diary', '#3a3b41')}<div class="e-main">${o.path === '/api/photo' ? '写真' : esc(o.body.text)}<div class="e-sub">未送信・Macにつながったら送ります</div></div><span class="e-time">${new Date(o.ts).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Tokyo' })}</span><span></span></div>`).join('');
  $('#entriesPanel').innerHTML = `<div class="card-head"><h2>今日の記録<small>${es.length}件</small></h2><button class="link-btn" data-act="sheet">＋ 記録する</button></div>
    ${es.length ? es.slice().reverse().map((e) => {
      const [t, s] = entryText(e);
      const cat = CATS.find((c) => c.id === KIND_CAT[e.kind]) || CATS.find((c) => c.id === 'diary');
      const time = new Date(e.ts).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Tokyo' });
      return `<div class="entry ${e.pending ? 'pending' : ''}">${tileHtml(cat.id, cat.color)}
        <div class="e-main">${esc(t)}<div class="e-sub">${esc(s)}</div></div><span class="e-time">${time}</span>
        <button class="del" data-del="${e.id}" aria-label="消す">${X_ICON}</button></div>`;
    }).join('') + pendHtml : (pendHtml || '<div class="empty">まだ記録がありません。<br><b>上の「食事」「体重」などのボタン</b>か、下の <b>＋</b> から記録できます</div>')}`;
}

// ── ボス（紋章で表す）──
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

function renderBoss() {
  const w = state.week; const b = w.boss;
  if (!b) { $('#bossCard').innerHTML = '<div class="empty">今週のボスはまだいません</div>'; return; }
  const left = Math.max(0, b.target - w.count); const dead = !!w.defeatedOn;
  $('#bossCard').innerHTML = `<div class="boss-kicker"><span>WEEKLY BOSS</span><span>${fmtDate(w.weekStart).split(' ')[0]} 〜</span></div>
    <div class="boss-body"><div class="sigil ${dead ? 'dead' : ''}" id="bossSigil">${sigil(b.shape, left / b.target)}</div>
      <div><div class="sub">TWC 第${w.programWeek || 1}週・${esc((b.theme || '').replace(/^WEEK\d+\s*/, ''))}</div><div class="boss-name">${esc(b.name)}</div>
      ${dead ? `<div class="defeated">討伐</div><div class="boss-reward">${fmtDate(w.defeatedOn)}・${esc(state.stats[b.stat].name)} +${b.xp} XP</div>`
    : `<div class="boss-cond">あと ${left}${esc(b.unit)}で撃破</div><div class="boss-reward">報酬　${esc(state.stats[b.stat].name)} +${b.xp} XP</div>`}</div></div>
    ${b.tip ? `<div class="login-note" style="margin:0 0 12px">${esc(b.tip)}</div>` : ''}<div class="boss-hp-head"><span class="label">HP</span><span class="num sub">${left} / ${b.target}</span></div>
    <div class="segbar" style="grid-template-columns:repeat(${b.target},1fr)">${Array.from({ length: b.target }, (_, i) => `<i class="${i < left ? 'on' : ''}"></i>`).join('')}</div>
    <div class="week">${w.days.map((d) => `<div class="${d.perfect ? 'pf' : ''} ${d.date === state.today ? 'today' : ''}"><b>${d.hasData ? d.doneCount : '—'}</b>${WD[new Date(`${d.date}T12:00:00+09:00`).getDay()]}</div>`).join('')}</div>`;
  const r = state.raid;
  $('#raidCard').innerHTML = `<div class="raid"><div class="raid-head"><b>${esc(r.name)}</b><span class="num sub">${r.count} / ${r.target}</span></div>
    <div class="thin"><i style="width:${pct(r.count / r.target)}"></i></div>
    <p>${r.defeatedOn ? `${fmtDate(r.defeatedOn)}に討伐。全ステータスに計 ${r.xp} XP。` : `今月、エネルギー80以上の日を ${r.target} 日つくると討伐。報酬は全ステータスに計 ${r.xp} XP。`}</p></div>`;
}


// ── 写真（今日の一枚・アルバム）──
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
function renderTodayPhoto() {
  const ps = state.day.photos || [];
  const el = $('#todayPhoto');
  const head = `<div class="card-head"><h2>${viewDate === state.today ? '今日の一枚' : 'この日の写真'}<small>${ps.length ? `${ps.length}枚` : '思い出を残す'}</small></h2>${ps.length ? '<button class="link-btn" data-act="photo">＋ 写真を足す</button>' : ''}</div>`;
  if (!ps.length) {
    el.innerHTML = `${head}<button class="snap-empty" data-act="photo">${CAM}<b>${uploading ? '写真を保存しています' : 'タップして写真を残す'}</b><span>カメラで撮るか、アルバムから選べます</span></button>`;
    return;
  }
  const first = ps[0];
  const d = new Date(`${viewDate}T12:00:00+09:00`);
  const stamp = `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`;
  el.innerHTML = `${head}<div class="snap-frame"><img data-src="${photoUrl(viewDate, first.id)}" alt="" data-view="${first.id}">
    <span class="snap-stamp">${stamp}</span>${first.caption ? `<span class="snap-cap">${esc(first.caption)}</span>` : ''}
    ${uploading ? '<div class="uploading">写真を保存しています</div>' : ''}</div>
    <div class="snap-strip">${ps.slice(1).map((p) => `<img data-src="${photoUrl(viewDate, p.id)}" alt="" data-view="${p.id}">`).join('')}<button data-act="photo" aria-label="写真を足す">+</button></div>`;
}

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

async function uploadPhoto(file) {
  uploading = true; renderTodayPhoto();
  try {
    const { data, w, h } = await resizeImage(file);
    const r = await api('/api/photo', { method: 'POST', body: { date: viewDate, data, w, h } });
    uploading = false;
    apply(r, true);
    const last = r._queued ? null : r.day.photos[r.day.photos.length - 1];
    if (last) openViewer(viewDate, last.id, true);
  } catch (e) { uploading = false; renderTodayPhoto(); toast(e.message, '！'); }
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

function renderMemories() {
  const otd = state.onThisDay || [];
  $('#onThisDay').innerHTML = otd.length ? `<div class="sec-head reveal in"><h2>あの日の今日</h2></div><div class="otd-wrap">${otd.map((o) => `<button class="otd" data-goto="${o.date}">
      ${o.photo ? `<img data-src="${photoUrl(o.date, o.photo)}" alt="">` : '<span class="ph"></span>'}
      <span><div class="ol">${esc(o.label)}</div><div class="od">${fmtDate(o.date)}</div><div class="ot">${esc(o.text || '写真だけの日')}</div></span></button>`).join('')}</div>` : '';
  const al = state.album || [];
  $('#albumCount').textContent = al.length ? `${al.length} 日` : '';
  const series = (k) => state.timeline.slice(-30).map((x) => x[k]);
  $('#charts').innerHTML = [['エネルギー', series('energy'), '', '#3fb27f'], ['歩数', series('steps'), ' 歩', '#5b8def'], ['塩', series('salt'), ' g', '#7aa6c2'], ['デイリー達成', series('doneCount'), '', '#e5a23a']].map(([n, v, u, c]) => spark(n, v, u, c)).join('');
  $('#album').innerHTML = al.length ? al.map((a) => { const d = new Date(`${a.date}T12:00:00+09:00`); return `<button data-album="${a.date}" data-id="${a.photo}"><img loading="lazy" data-src="${photoUrl(a.date, a.photo)}" alt=""><span>${d.getMonth() + 1}.${d.getDate()}</span></button>`; }).join('')
    : '<div class="empty" style="grid-column:1/-1">写真を残すと、ここが思い出のアルバムになります</div>';
}


// ── ログインボーナス（宝箱）──
const RARITY = { common: ['ふつう', 'r-common'], rare: ['レア', 'r-rare'], epic: ['すごい', 'r-epic'], legend: ['伝説', 'r-legend'] };
function renderAdventure() {
  const ch = state.character;
  const login = state.todayLogin;
  const day = login ? login.streakDay : ((ch.loginStreak || 0) % 7) + 1;
  $('#loginStreak').textContent = `${ch.loginStreak || 0}日連続`;
  $('#loginCard').innerHTML = `<div class="login-days">${Array.from({ length: 7 }, (_, i) => {
    const n = i + 1; const got = login ? n <= day : n < day;
    return `<div class="${got ? 'got' : ''} ${n === day ? 'now' : ''} ${n === 7 ? 'seven' : ''}"><b>${n}</b>${n === 7 ? '確定' : '日目'}</div>`;
  }).join('')}</div>
    <div class="login-note">${login ? `今日の宝箱　<b class="${RARITY[login.reward.rarity][1]}">${RARITY[login.reward.rarity][0]}</b>　${esc(state.stats[login.reward.stat].name)} +${login.reward.xp} XP` : '今日の宝箱はまだ開けていません'}<br>7日続けて開くと、7日目は「すごい」以上が確定します。</div>
    ${login ? '' : '<div class="actions" style="justify-content:flex-start"><button class="btn gold" data-act="chest">宝箱を開ける</button></div>'}`;
  const best = ch.issenBest || 0; const g = state.day.games?.issen;
  $('#gameCard').innerHTML = `<div><div class="game-name">一閃</div><div class="game-desc">動く針を、金の区間で止める。当てるほど区間は狭く、針は速くなる。3回外すと終わり。</div>
    <div class="game-stats"><span><b>${best}</b>自己ベスト</span><span><b>${g?.best ?? 0}</b>今日のベスト</span><span><b>+${Math.min(30, (g?.best || 0) * 2)}</b>今日の知力 XP</span></div></div>
    <button class="btn gold" data-act="game">遊ぶ</button>`;
}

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

// ── ミニゲーム「一閃」──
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


// ── 運動と食事の提案（その場で出す分はAIなし・オフラインでも出る）──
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

function renderAdvice() {
  const el = $('#adviceCard');
  if (viewDate !== state.today) { el.style.display = 'none'; return; }
  el.style.display = '';
  const r = adviceRules(); const ai = state.advice;
  const item = (x, cat) => `<li><div><b>${esc(x.t)}</b><span>${esc(x.s)}</span></div>${x.tmpl !== undefined ? `<button class="link-btn" data-fill-open="${esc(x.tmpl)}" data-cat-open="${cat}">記録</button>` : ''}</li>`;
  const aiBlock = state.adviceRunning
    ? '<div class="adv-ai"><span class="coach-wait">今日の記録と予定を読んで、提案を考えています</span></div>'
    : ai ? `<div class="adv-ai"><div class="label">AIの提案・${new Date(ai.at).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit', timeZone: 'Asia/Tokyo' })}</div>
        ${ai.one ? `<p class="adv-one">${esc(ai.one)}</p>` : ''}
        ${ai.food ? `<div class="adv-sec"><b>食事　${esc(ai.food.title)}</b><ul>${ai.food.menu.map((x) => `<li>${esc(x)}</li>`).join('')}</ul><span>${esc(ai.food.why)}</span></div>` : ''}
        ${ai.move ? `<div class="adv-sec"><b>運動　${esc(ai.move.title)}</b><ul>${ai.move.steps.map((x) => `<li>${esc(x)}</li>`).join('')}</ul><span>${esc(ai.move.why)}</span></div>` : ''}</div>` : '';
  el.innerHTML = `<div class="card-head"><h2>アドバイス<small>運動と食事・今の時点から</small></h2>${state.ai.enabled && !offline ? `<button class="btn ${ai ? 'quiet' : 'gold'}" data-act="advice">${ai ? 'AIに聞き直す' : 'AIに提案をもらう'}</button>` : ''}</div>
    <div class="adv-cols"><div><div class="adv-h">${tileHtml('move', '#d9608f')}運動</div><ul class="adv">${r.move.map((x) => item(x, 'move')).join('') || '<li><div><b>今日の運動は十分</b><span>あとは寝る前の呼吸だけ</span></div></li>'}</ul></div>
    <div><div class="adv-h">${tileHtml('food', '#e07a52')}食事</div><ul class="adv">${r.food.map((x) => item(x, x.tmpl.startsWith('白湯') ? 'salt' : 'food')).join('') || '<li><div><b>食事は整っています</b><span>この調子で。夜は照明を落として、よく噛んで</span></div></li>'}</ul></div></div>
    ${aiBlock}`;
}

// ── 最初の設定（GitHub版）──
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

function renderCoach(rv) {
  if (!rv) return '';
  if (rv.requested && !rv.coach) return '<div class="coach"><span class="label">COACH</span><span class="coach-wait">今日の記録を読んでいます</span></div>';
  if (!rv.coach) return '';
  const lines = rv.coach.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => {
    const m = l.match(/^(良かった|気づき|問い|明日の一手)\s*[:：]\s*(.+)$/);
    return m ? `<div class="coach-line"><b>${m[1]}</b><span>${esc(m[2])}</span></div>` : `<div class="coach-line"><b></b><span>${esc(l)}</span></div>`;
  }).join('');
  return `<div class="coach"><span class="label">COACH${rv.auto ? '・夜の自動振り返り' : ''}</span>${lines}</div>`;
}

function renderBook() {}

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


// ── タスク（HUBのタスク：3列のボード）──
const COLS = [['todo', '未着手', '#3a3b40'], ['doing', '進行中', '#2f4f8f'], ['done', '完了', '#2a5a45']];
function renderTasks() {
  const ts = state.tasks || [];
  const over = (t) => t.due && t.due < state.today && t.status !== 'done';
  const shown = taskView === 'over' ? ts.filter(over) : taskView === 'today' ? ts.filter((t) => t.due && t.due <= state.today && t.status !== 'done') : ts;
  $('#taskBar').innerHTML = `<div class="seg"><button class="${taskView === 'all' ? 'on' : ''}" data-tview="all">すべて ${ts.length}</button><button class="${taskView === 'today' ? 'on' : ''}" data-tview="today">今日まで</button><button class="${taskView === 'over' ? 'on' : ''}" data-tview="over">期限切れ ${ts.filter(over).length}</button></div>
    <span class="grow"></span><button class="btn primary" data-act="newtask">＋ 新しいタスク</button>`;
  $('#board').innerHTML = COLS.map(([st, name, col]) => {
    const list = shown.filter((t) => t.status === st);
    return `<div class="colm"><div class="colm-head"><span><span class="pill" style="background:${col}">${name}</span> <span class="sub">${list.length}</span></span><button class="add" data-act="newtask" data-status="${st}">＋</button></div>
      ${list.map((t) => { const du = taskDue(t); return `<div class="tcard"><div class="tt">${esc(t.title)}</div><div class="meta">${t.tag ? `<span class="tag">${esc(t.tag)}</span>` : ''}<span class="prio ${t.priority === 'high' ? 'high' : ''}">${t.priority === 'high' ? '▲ 高' : t.priority === 'low' ? '低' : '中'}</span>${du.label ? `<span class="due ${du.cls}">${du.label}</span>` : ''}</div>
        <div class="ops">${st !== 'todo' ? `<button data-task-move="${t.id}" data-to="todo">未着手へ</button>` : ''}${st !== 'doing' ? `<button data-task-move="${t.id}" data-to="doing">進行中へ</button>` : ''}${st !== 'done' ? `<button data-task-move="${t.id}" data-to="done">完了</button>` : ''}<button data-task-del="${t.id}">消す</button></div></div>`; }).join('') || '<div class="empty">なし</div>'}</div>`;
  }).join('');
}
function newTaskForm(status = 'todo') {
  const L = $('#overlay'); L.hidden = false;
  L.innerHTML = `<div class="help-box" style="width:min(460px,100%)"><div class="card-head"><h2>タスクを作成</h2><button class="btn quiet sm" data-act="ov-close">閉じる</button></div>
    <input class="in" id="ntTitle" style="width:100%;margin-bottom:8px" placeholder="例：ボーンブロスの材料を買う">
    <div class="newtask"><input class="in" id="ntDue" type="date" value="${state.today}"><select class="in" id="ntPrio"><option value="mid">重要度：中</option><option value="high">重要度：高</option><option value="low">重要度：低</option></select><input class="in" id="ntTag" placeholder="タグ（任意）" style="width:110px"></div>
    <div class="actions"><button class="btn primary" data-act="nt-save" data-status="${status}">作成する</button></div></div>`;
  setTimeout(() => $('#ntTitle')?.focus(), 50);
}

// ── レシピ帳（つくった料理を残し、1タップで自炊の記録にする）──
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

// ── 日次リマインド（HUB：期限切れ・未入力）──
function renderRemind() {
  const over = (state.tasks || []).filter((t) => t.status !== 'done' && t.due && t.due < state.today);
  const unsub = state.unsubmitted || [];
  const yest = state.timeline.find((x) => x.date === shiftDate(state.today, -1));
  $('#remindTabs').innerHTML = `<button class="${remindSub === 'mine' ? 'on' : ''}" data-rsub="mine">自分 ${over.length + unsub.length}</button><button class="${remindSub === 'kind' ? 'on' : ''}" data-rsub="kind">種類別</button>`;
  const rows = [
    ...over.map((t) => `<div class="row">${tileHtml('main', '#e5484d')}<div><b>${esc(t.title)}</b><div class="sub">タスク・${taskDue(t).label}</div></div><button class="btn sm" data-task-move="${t.id}" data-to="done">完了</button></div>`),
    ...unsub.map((d) => `<div class="row">${tileHtml('diary', '#f0913a')}<div><b>${fmtDate(d)}の日報が未提出</b><div class="sub">日報</div></div><button class="btn sm" data-daily-date="${d}">書く</button></div>`),
  ];
  $('#remindBody').innerHTML = `<p class="sub" style="margin:0 0 10px">自分の分・滞留日数の長い順</p>
    <div class="remind-stats"><div class="rstat"><span>期限切れ</span><b>${over.length}</b></div><div class="rstat"><span>未提出の日報</span><b>${unsub.length}</b></div><div class="rstat"><span>昨日のデイリー</span><b>${yest ? `${yest.doneCount}/8` : '–'}</b></div></div>
    <div class="rlist">${rows.join('') || '<div class="card empty">要対応の項目はありません</div>'}</div>`;
}

// ── 日報（HUBの日報：入力・カレンダー・振り返り・成長レポート・これまで）──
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
function renderDaily() {
  if (page !== 'daily') return;
  $('#dailyTabs').innerHTML = Object.entries(DAILY_SUB).map(([k, v]) => `<button class="${dailySub === k ? 'on' : ''}" data-dsub="${k}">${v}${k === 'input' && (state.unsubmitted || []).length ? ` <span class="badge alert">${state.unsubmitted.length}</span>` : ''}</button>`).join('');
  const body = $('#dailyBody');
  const keep = document.activeElement && body.contains(document.activeElement) ? document.activeElement.id : null;
  if (dailySub === 'input') body.innerHTML = dailyInput();
  else if (dailySub === 'calendar') body.innerHTML = dailyCalendar();
  else if (dailySub === 'week') body.innerHTML = dailyWeek();
  else if (dailySub === 'growth') body.innerHTML = dailyGrowth();
  else body.innerHTML = dailyPast();
  if (keep) { const el = document.getElementById(keep); if (el) { el.focus(); if (el.setSelectionRange && el.value) el.setSelectionRange(el.value.length, el.value.length); } }
}
function dailyInput() {
  const d = state.day; const rv = d.review || {}; const dr = reportDraft();
  const doneQ = d.dailies.filter((q) => q.done);
  const unsub = (state.unsubmitted || []).filter((x) => x !== viewDate);
  const chips = [['ひとこと', !!dr.hitokoto.trim()], ['行動指針', dr.values.length > 0], ['内省', !!dr.text.trim()], ['明日', !!dr.tomorrow.trim()]];
  return `<div class="rp">
    <article class="card"><div class="card-head"><h2>${tileHtml('diary', '#5b8def')}今日</h2>${rv.submittedAt ? '<span class="badge done">提出済</span>' : ''}</div>
      <div class="rp-date"><span class="in" style="display:inline-flex;align-items:center">${fmtDate(viewDate)}</span></div>
      ${unsub.length ? `<div class="unsub">未提出の日：${unsub.map((x) => `<button data-daily-date="${x}">${fmtDate(x)}</button>`).join('・')}</div>` : ''}
      <input class="in" id="rpHito" style="width:100%;margin-top:10px" placeholder="ひとこと" value="${esc(dr.hitokoto)}">
      <div style="margin-top:8px"><button class="btn sm quiet" data-act="rp-rest">${rv.rest ? '休みを取り消す' : '今日を休みにする（記録なし）'}</button></div></article>
    <article class="card"><div class="card-head"><h2>${tileHtml('main', '#5b8def')}今日やったこと<small>記録とクエストから自動で入ります</small></h2></div>
      <div class="done-list">${doneQ.map((q) => `<div>${tileHtml(QUEST_CAT[q.id] || 'main', '#3fb27f')}${esc(q.title)}<span class="sub">${esc(q.label)}</span></div>`).join('') || '<div class="sub">まだありません。記録するとここに並びます</div>'}
      ${d.entries.length ? `<div class="sub" style="margin-top:4px">記録 ${d.entries.length}件・エネルギー ${d.energy ?? '–'}</div>` : ''}</div></article>
    ${(d.photos || []).length ? `<article class="card"><div class="card-head"><h2>${tileHtml('photo', '#c9688a')}今日の写真</h2></div><div class="day-photos">${d.photos.map((p) => `<img data-src="${photoUrl(viewDate, p.id)}" alt="" data-view="${p.id}">`).join('')}</div></article>` : ''}
    <article class="card"><div class="card-head"><h2>${tileHtml('diary', '#5b8def')}振り返り</h2></div>
      <div class="label" style="margin-bottom:6px">体現できたTWCの原則　<span class="sub">当てはまるものを選ぶ（複数可）</span></div>
      <div class="values">${VALUES.map((v) => `<button class="vcard ${dr.values.includes(v.id) ? 'on' : ''}" data-value="${v.id}"><span class="vic" style="background:${v.c}">${esc(v.short).replace('\n', '<br>')}</span>${v.id}</button>`).join('')}</div>
      <div class="label" style="margin:14px 0 6px">内省・学び　<span class="sub">事実と解釈を分けて</span></div>
      <textarea class="ta" id="rpText" placeholder="例：事実：会議が3本続き、夕方に甘いものを食べた。解釈：意志が弱いと思った。実際は塩が足りていなかった">${esc(dr.text)}</textarea>
      <div class="label" style="margin:14px 0 6px;display:flex;justify-content:space-between"><span>明日やること　<span class="sub">1行に1件</span></span><label class="sub"><input type="checkbox" id="rpToTasks" ${dr.toTasks ? 'checked' : ''}> 提出時にタスクにする</label></div>
      <textarea class="ta" id="rpTomorrow" placeholder="例：昼までに白湯と塩を2回&#10;HIIT 4分">${esc(dr.tomorrow)}</textarea></article>
    ${rv.requested && !rv.coach ? '<article class="card"><span class="wait">コーチが今日の記録を読んでいます（1〜2分）</span></article>' : rv.coach ? `<article class="card"><div class="card-head"><h2>${tileHtml('main', '#9b7be8')}コーチ${rv.auto ? '<small>夜の自動振り返り</small>' : ''}</h2></div>${rv.coach.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => { const m = l.match(/^(良かった|気づき|問い|明日の一手)\s*[:：]\s*(.+)$/); return m ? `<div class="coach-line"><b>${m[1]}</b><span>${esc(m[2])}</span></div>` : `<div class="coach-line"><b></b><span>${esc(l)}</span></div>`; }).join('')}</article>` : ''}
    <div class="submitbar"><div class="chipset"><span class="en">${d.energy ?? '–'}</span><span class="sub">エネルギー</span>${chips.map(([n, ok]) => `<span class="${ok ? 'ok' : ''}">${n}</span>`).join('')}</div>
      <div style="display:flex;gap:6px"><button class="btn quiet" data-act="rp-save">下書き保存</button><button class="btn primary" data-act="rp-submit">${rv.submittedAt ? '更新して提出' : '日報を提出'} <kbd>⌘↵</kbd></button></div></div>
  </div>`;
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
    cells.push(`<button data-daily-date="${ds}"><div class="dn">${i}</div>${x ? `<div class="dv ${x.energy >= 80 ? 'hi' : ''}">${x.energy ?? '–'}</div><div class="sub">${x.doneCount}/8${x.diary ? '・日報' : ''}</div>` : ''}</button>`);
  }
  return `<article class="card"><div class="card-head"><h2>${d0.getFullYear()}年${d0.getMonth() + 1}月<small>数字はその日のエネルギー</small></h2></div>
    <div class="daycal">${WD.map((w) => `<div class="hd">${w}</div>`).join('')}${cells.join('')}</div></article>`;
}
function dailyWeek() {
  const ws = state.week.weekStart; const w = (state.weekly || {})[ws] || {};
  const days = state.week.days;
  const tl = new Map(state.timeline.map((x) => [x.date, x]));
  return `<div class="rp"><article class="card"><div class="card-head"><h2>${tileHtml('diary', '#5b8def')}この週の振り返り<small>${fmtDate(ws)}〜</small></h2></div>
      <div class="label" style="margin-bottom:4px"><span class="badge done">よかったこと</span></div><textarea class="ta" id="wkGood" placeholder="できたこと・続けられたこと">${esc(w.good || '')}</textarea>
      <div class="label" style="margin:10px 0 4px"><span class="badge todo">つまずいたこと</span></div><textarea class="ta" id="wkBad" placeholder="エネルギーが下がったこと・詰まったこと">${esc(w.bad || '')}</textarea>
      <div class="label" style="margin:10px 0 4px"><span class="badge count">来週やること</span></div><textarea class="ta" id="wkNext" placeholder="次に試すこと">${esc(w.next || '')}</textarea>
      <div class="actions" style="justify-content:flex-start"><button class="btn primary" data-act="wk-save" data-week="${ws}">保存する</button></div></article>
    <article class="card"><div class="card-head"><h2>${tileHtml('main', '#3fb27f')}エネルギー<small>この週</small></h2></div>
      <div class="daycal">${days.map((x) => { const t = tl.get(x.date); return `<button data-daily-date="${x.date}"><div class="dn">${WD[new Date(`${x.date}T12:00:00+09:00`).getDay()]} ${Number(x.date.slice(8))}</div><div class="dv ${t?.energy >= 80 ? 'hi' : ''}">${t?.energy ?? '–'}</div><div class="sub">${x.doneCount}/8</div></button>`; }).join('')}</div></article></div>`;
}
function dailyGrowth() {
  const mk = viewDate.slice(0, 7); const g = (state.growth || {})[mk] || {};
  return `<div class="rp"><article class="card" style="background:var(--blue-bg);border-color:transparent"><span class="sub" style="color:var(--ink-2)">自分の成長を振り返るための月次レポートです。月の終わりに書くと、AIコーチの提案にも使われます。</span></article>
    <article class="card"><div class="card-head"><h2>${tileHtml('main', '#5b8def')}${Number(mk.slice(0, 4))}年${Number(mk.slice(5))}月のレポート</h2></div>
      <div class="label" style="margin-bottom:4px"><span class="badge done">伸びたこと</span></div><textarea class="ta" id="grGrew" placeholder="例：朝の冷水シャワーが習慣になり、午前のエネルギーが上がった">${esc(g.grew || '')}</textarea>
      <div class="label" style="margin:10px 0 4px"><span class="badge todo">繰り返し詰まっていること</span></div><textarea class="ta" id="grStuck" placeholder="例：会食の次の日はエネルギーが60を切る">${esc(g.stuck || '')}</textarea>
      <div class="label" style="margin:10px 0 4px"><span class="badge count">次に試すこと</span></div><textarea class="ta" id="grNext" placeholder="例：会食の前に白湯と塩、翌朝は外歩き15分">${esc(g.next || '')}</textarea>
      <div class="label" style="margin:10px 0 4px"><span class="badge mute">目標</span></div><textarea class="ta" id="grGoal" placeholder="例：ハイエネルギーの日を月15日">${esc(g.goal || '')}</textarea>
      <div class="actions" style="justify-content:flex-start"><button class="btn primary" data-act="gr-save" data-month="${mk}">保存する</button></div></article></div>`;
}
function dailyPast() {
  const tlr = state.timeline.slice().reverse().slice(0, 40);
  return `<div class="past">${tlr.map((x) => `<button data-daily-date="${x.date}"><span class="pd">${fmtDate(x.date)}</span><span class="ps">${x.diary ? esc(x.diary) : '日報なし'}<br>エネルギー ${x.energy ?? '–'}・デイリー ${x.doneCount}/8</span><span class="sub">+${Object.values(x.gained).reduce((a, b) => a + b, 0)} XP</span></button>`).join('') || '<div class="empty">まだありません</div>'}</div>`;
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
  toast(submit ? '日報を提出しました。コーチが読んでいます' : '下書きを保存しました', '日');
  apply(r, true);
}

// ── クイック操作（HUBの＋）と検索（⌘K）──
const QA = [
  ['食事を記録', '何を・どれだけ食べたか', () => openSheet('food')],
  ['水と塩を記録', '白湯に塩・1日3回', () => openSheet('salt')],
  ['運動を記録', '歩数・早歩き・HIIT・ヨガ', () => openSheet('move')],
  ['睡眠と体感', '寝た・起きた・エネルギー', () => openSheet('sleep')],
  ['タスクを作成', '期限と重要度を指定', () => newTaskForm()],
  ['日報を書く', '振り返り・明日やること', () => { switchTab('daily'); dailySub = 'input'; renderDaily(); }],
  ['写真を残す', '今日の一枚', () => $('#photoInput').click()],
  ['AIに提案をもらう', '運動と食事・今の時点から', () => document.querySelector('[data-act="advice"]')?.click()],
  ['レシピを見る・つくった', 'レシピ帳から1タップで記録', () => switchTab('recipes')],
  ['体のデータを見る', 'Fitbit Edge の心拍・睡眠・HRV', () => switchTab('body')],
];
const QA_IC = '<svg class="i" viewBox="0 0 24 24"><path d="M12 5v14M5 12h14"/></svg>';
function openQuick() {
  const L = $('#overlay'); L.hidden = false; L.dataset.mode = 'quick';
  L.innerHTML = `<div class="qa"><div class="qa-head"><span>クイック操作</span><span class="sub">数字キーでも選べます　<button class="btn quiet sm" data-act="ov-close">閉じる</button></span></div>
    <div class="qa-grid">${QA.map(([t, d], i) => `<button class="qa-card" data-qa="${i}"><span class="k">${i + 1}</span>${QA_IC}<b>${t}</b><span>${d}</span></button>`).join('')}</div></div>`;
}
function openSearch() {
  const L = $('#overlay'); L.hidden = false; L.dataset.mode = 'search';
  L.innerHTML = `<div class="search-box"><input id="sq" placeholder="記録・日報・タスクを探す（例：鮭、HIIT、会食）" autocomplete="off"><div class="sres" id="sres"></div></div>`;
  setTimeout(() => $('#sq')?.focus(), 30);
}
function runSearch(q) {
  const box = $('#sres'); if (!box) return;
  q = q.trim(); if (!q) { box.innerHTML = ''; return; }
  const hl = (t) => esc(t).split(esc(q)).join(`<mark>${esc(q)}</mark>`);
  const out = [];
  for (const x of state.timeline.slice().reverse()) {
    if (x.diary && x.diary.includes(q)) out.push({ d: x.date, t: `日報：${x.diary}` });
  }
  for (const t of state.tasks || []) if (t.title.includes(q)) out.push({ d: t.due || '', t: `タスク：${t.title}`, task: true });
  for (const m of state.memos || []) if (m.text.includes(q)) out.push({ d: '', t: `重要事項：${m.text}` });
  if (GH && backend?.searchEntries) for (const e of backend.searchEntries(q)) out.push({ d: e.date, t: e.recipe ? e.raw : `記録：${e.raw}`, recipe: e.recipe });
  box.innerHTML = out.slice(0, 60).map((r) => `<button ${r.recipe ? `data-recipe="${r.recipe}"` : r.d ? `data-daily-date="${r.d}"` : r.task ? 'data-go="tasks"' : ''}><span class="d">${r.d ? fmtDate(r.d) : ''}</span><span>${hl(r.t)}</span></button>`).join('') || '<div class="empty">見つかりませんでした</div>';
}

// ── 実績 ──
function renderTrophies() {
  const a = state.achievements;
  $('#achCount').textContent = `${a.filter((x) => x.unlockedOn).length} / ${a.length}`;
  $('#achGrid').innerHTML = a.map((x) => `<div class="ach ${x.unlockedOn ? 'on' : ''}"><div class="glyph">${x.unlockedOn ? esc(x.glyph) : '?'}</div><div class="an">${esc(x.name)}</div><div class="ad">${x.unlockedOn ? fmtDate(x.unlockedOn) : esc(x.desc)}</div></div>`).join('');
}

function renderNav() {
  const openTasks = (state.tasks || []).filter((t) => t.status !== 'done');
  const over = openTasks.filter((t) => t.due && t.due < state.today).length;
  const unsub = (state.unsubmitted || []).length + (state.day.review?.submittedAt || viewDate !== state.today ? 0 : 0);
  const remind = over + (state.unsubmitted || []).length;
  const set = (id, html) => { const el = $(id); if (el) el.innerHTML = html; };
  set('#navRemind', remind ? `<span class="badge alert">${remind}</span>` : '');
  set('#navTasks', openTasks.length ? `<span class="badge count">${openTasks.length}</span>` : '');
  set('#navDaily', unsub ? `<span class="badge todo">${unsub}</span>` : '');
  set('#navBoss', state.loginClaimed ? '' : '<span class="badge alert">1</span>');
  set('#navTrophy', `${state.achievements.filter((x) => x.unlockedOn).length}`);
  set('#navAlbum', `${(state.album || []).length}`);
  set('#navBody', bodyData ? `${Object.keys(bodyData).length}日` : '');
  set('#navRecipes', `${(state.recipes || []).length || ''}`);
  const rb = (id, n) => { const el = $(id); if (!el) return; el.textContent = n || ''; el.classList.toggle('on', !!n); };
  rb('#rbTasks', over || 0); rb('#rbDaily', unsub || 0); rb('#rbBoss', state.loginClaimed ? 0 : 1);
  $('#dotTasks')?.classList.toggle('on', over > 0);
  $('#dotDaily')?.classList.toggle('on', !state.day.review?.submittedAt && viewDate === state.today);
  $('#dotBoss')?.classList.toggle('on', !state.loginClaimed);
  const done = doneCats(); const m = state.day.metrics;
  const cnt = { morning: m.mornings, salt: `${m.saltTimes}/3`, food: m.meals, move: m.steps ? `${(m.steps / 1000).toFixed(1)}k` : m.workouts.length, breath: m.breathMin + m.meditateMin ? `${m.breathMin + m.meditateMin}分` : '', read: m.pages ? `${m.pages}p` : '', diary: m.reflections, cook: m.cooks, night: m.nights, sleep: m.sleep ?? '' };
  set('#navCats', CATS.filter((c) => cnt[c.id] !== undefined).map((c) => `<button class="navcat" data-cat="${c.id}">${tileHtml(c.id, c.color)}<span>${c.name}</span><span class="c ${done[c.id] ? 'ok' : ''}">${done[c.id] ? (cnt[c.id] || '済') : ''}</span></button>`).join(''));
  set('#me', `<span class="av">${esc((state.character.name || '').slice(0, 1))}</span><div><div>${esc(state.character.name)}</div><span class="role">Lv ${state.character.level}・エネルギー ${state.day.energy ?? '–'}</span></div>`);
  document.querySelectorAll('[data-go]').forEach((b) => b.classList.toggle('active', b.dataset.go === page));
}

function openHelp() {
  const L = $('#helpLayer'); L.hidden = false;
  L.innerHTML = `<div class="help-box"><div class="card-head"><h2>LIFE QUEST の使い方</h2><div class="acts"><button class="btn sm" data-act="sound">効果音 ${sound ? 'ON' : 'OFF'}</button>${backend?.settings.token ? '<button class="btn sm" data-act="keylink">鍵つきリンクをコピー</button>' : ''}<button class="btn quiet sm" data-act="help-close">閉じる</button></div></div>
    <div class="help-steps">
      <div class="help-step"><span class="n">1</span><div><b>記録する</b><span>下の ＋（パソコンは左上の「記録する」）か、ホーム上の「食事」「体重」などのボタンを押す。項目を選ぶと書き方の見本が出ます。</span></div></div>
      <div class="help-step"><span class="n">2</span><div><b>クエストは自動でクリア</b><span>記録するとデイリークエストが自動で判定されます。デイリーの行を押すと、その項目の記録画面が開きます。</span></div></div>
      <div class="help-step"><span class="n">3</span><div><b>夜は日記</b><span>「日記」タブに一言書いて「コーチに聞く」。写真もここに並びます。22:30に自動でも振り返ります。</span></div></div>
      <div class="help-step"><span class="n">4</span><div><b>冒険で遊ぶ</b><span>毎日の宝箱、今週のボス、ミニゲーム「一閃」。続けるほど強くなります。</span></div></div>
    </div>
    <div class="card-head" style="margin:8px 0 0"><h2>書き方の見本</h2></div>
    <table class="help-table">${CATS.filter((c) => c.id !== 'photo').map((c) => `<tr><td>${c.name}</td><td>${c.help}</td></tr>`).join('')}
      <tr><td>メイン</td><td><code>メイン 体: ジムに行く</code>　達成したら <code>メイン 完了</code></td></tr>
      <tr><td>登録</td><td><code>登録 いつもの朝 = 卵2個 ご飯150g 納豆1パック</code> → 次から「いつもの朝」の1タップで入る</td></tr>
      <tr><td>その他</td><td>決まった書き方でなくても大丈夫。AIが中身を判断して振り分けます</td></tr></table></div>`;
}

// ── 入力シート ──
const QUICK = [['体重', '体重 '], ['睡眠', '寝た 0:00 起きた 7:00 気分4'], ['食事', '昼 '], ['筋トレ', 'スクワット 60kg 10回×3'], ['歩数', '歩数 '], ['読書', '読書 ページ'], ['支出', ' 円'], ['支出なし', '支出なし'], ['自炊', '自炊 夜 '], ['振り返り', '振り返り: ']];
let sheetCat = null;
function renderSheet() {
  $('#sheetDate').textContent = fmtDate(viewDate);
  const done = doneCats();
  $('#cats').innerHTML = CATS.map((c) => `<button type="button" class="cat ${sheetCat === c.id ? 'on' : ''}" data-pick="${c.id}">${tileHtml(c.id, c.color)}${c.name}<span class="chk">${done[c.id] ? '済' : ''}</span></button>`).join('');
  const cat = CATS.find((c) => c.id === sheetCat);
  const hp = $('#helper'); hp.innerHTML = cat ? cat.help : ''; hp.classList.toggle('show', !!cat);
  const recs = sheetCat === 'cook' ? (state.recipes || []).slice(0, 10) : [];
  $('#quickChips').innerHTML = (recs.length ? `<span class="chips-label">レシピ帳から（押すとつくった記録）</span>${recs.map((r) => `<button type="button" class="rc-chip" data-cooked="${r.id}">${esc(r.name)}</button>`).join('')}<button type="button" class="rc-chip ghost" data-go="recipes">レシピ帳を開く</button>` : '')
    + state.presets.map((p) => `<button type="button" data-fill="${esc(p)}" data-send="1">${esc(p)}</button>`).join('');
  const n = state.ai.pending;
  $('#aiHint').textContent = n ? `AIが ${n} 件を確認中` : (state.ai.lastError ? 'AIの確認に失敗（記録は残っています）' : '');
}

function pickCat(id) {
  if (id === 'photo') { closeSheet(); $('#photoInput').click(); return; }
  sheetCat = id;
  const cat = CATS.find((c) => c.id === id);
  const ta = $('#logText');
  if (!ta.value.trim() || CATS.some((c) => c.tmpl && ta.value === c.tmpl)) ta.value = cat.tmpl;
  renderSheet();
  updatePreview();
  ta.focus();
  const pos = { '寝た 0:00 起きた 7:00 気分4': 3, '読書『』ページ': 3, ' 円': 0 }[cat.tmpl];
  if (pos !== undefined) ta.setSelectionRange(pos, pos); else ta.setSelectionRange(ta.value.length, ta.value.length);
}

let pvTimer = 0;
function updatePreview() {
  clearTimeout(pvTimer);
  pvTimer = setTimeout(async () => {
    const text = $('#logText').value;
    const box = $('#preview');
    const cat = CATS.find((c) => c.id === sheetCat);
    if (!text.trim() || (cat && text === cat.tmpl)) { box.innerHTML = ''; $('#submitBtn').disabled = !text.trim(); return; }
    if (offline) { box.innerHTML = '<div class="pv warn"><b>オフライン</b><span>読み取りの確認はMacにつながってから。記録はiPhoneに保存できます</span></div>'; $('#submitBtn').disabled = false; return; }
    try {
      const { lines } = await api('/api/preview', { method: 'POST', body: { text } });
      box.innerHTML = lines.map((l) => `<div class="pv ${l.ok ? '' : 'warn'}"><b>${l.ok ? '✓ ' : ''}${esc(l.kind)}</b><span>${esc(l.text)}</span></div>`).join('');
      $('#submitBtn').disabled = false;
      $('#submitBtn').textContent = lines.length > 1 ? `${lines.length}件を記録する` : '記録する';
    } catch { box.innerHTML = ''; }
  }, 180);
}

function openSheet(cat = null) {
  $('#sheetBackdrop').hidden = false;
  requestAnimationFrame(() => { $('#sheetBackdrop').classList.add('open'); $('#logForm').classList.add('open'); });
  $('#logForm').setAttribute('aria-hidden', 'false');
  sheetCat = null;
  if (cat) pickCat(cat); else { renderSheet(); updatePreview(); setTimeout(() => $('#logText').focus(), REDUCED ? 0 : 250); }
}

function closeSheet() {
  $('#sheetBackdrop').classList.remove('open'); $('#logForm').classList.remove('open');
  $('#logForm').setAttribute('aria-hidden', 'true');
  setTimeout(() => { $('#sheetBackdrop').hidden = true; }, 260);
  $('#logText').blur();
}

// ── 演出（静かに）──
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
function sfx(kind) {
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
function note(i) {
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
      ctx.strokeStyle = `rgba(201,164,106,${Math.max(0, p.life)})`; ctx.lineWidth = 1.2;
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
  if ((prev.day.energy ?? 0) < 80 && (next.day.energy ?? 0) >= 80) moment('HIGH ENERGY', `${next.day.energy}`, '今日はハイエネルギー。これが人生の目的の状態', false);
  if (!prev.morning && next.morning && next.date === next.today) steps.push(async () => toast('今日の作戦が届きました', '朝'));
  if (!prev.day.review?.coach && next.day.review?.coach) steps.push(async () => toast('コーチの振り返りが届きました', '書'));
  if ((!prev.advice && next.advice) || (prev.advice && next.advice && prev.advice.at !== next.advice.at)) steps.push(async () => toast('AIの提案が届きました', '案'));

  for (const s of steps) { await s(); await wait(260); }

  // 6) 大きな瞬間（最後にまとめて）
  for (const k of STAT_KEYS) if (next.stats[k].lv > prev.stats[k].lv) moment('LEVEL UP', { from: prev.stats[k].lv, to: next.stats[k].lv }, `${next.stats[k].name}が上がった`, true);
  if (next.character.level > prev.character.level) $('#lvNum')?.classList.add('bump');
  if (next.day.perfect && !prev.day.perfect) moment('PERFECT DAY', 'パーフェクト', 'デイリーを5つ以上達成。全ステータス +10 XP');
  if (nw.defeatedOn && !pw.defeatedOn && nw.boss) moment('BOSS DEFEATED', nw.boss.name, `${next.stats[nw.boss.stat].name} +${nw.boss.xp} XP`);
}

// ── 操作 ──
// ── 体のデータ（Fitbit Edge。GitHub Actions が health/summary.json を1日4回更新）──
let bodyDay = null;
let bodyData = null;
let bodyLoading = false;
function bodyLiveLine(fetched) {
  const h = backend?.health || {};
  if (backend?.settings.google) {
    const at = h.liveAt ? h.liveAt.toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' }) : '';
    return `<p class="sub">今日と昨日は Google から直接取り込み${at ? `（${esc(at)}）` : ''}。開いている間は5分ごとに更新。${h.liveError ? `<b>取り込みに失敗: ${esc(h.liveError)}</b>` : ''}</p>`;
  }
  return `<p class="sub">最終取り込み ${esc(fetched)}（1日4回：6・12・18・24時）。<button class="btn sm" data-act="google-connect">Google とつないで常に最新にする</button></p>`;
}
// 体のデータを開いている間は5分ごとに取り直す
setInterval(() => { if (page === 'body' && !document.hidden) loadBody(true); }, 300000);
document.addEventListener('visibilitychange', () => { if (page === 'body' && !document.hidden) loadBody(); });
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
  const sleepMin = (d.sleep || []).reduce((t, s) => { const iv = s.interval; return t + (iv ? (Date.parse(iv.endTime) - Date.parse(iv.startTime)) / 60000 : 0); }, 0);
  const sleepTxt = sleepMin ? `${Math.floor(sleepMin / 60)}時間${Math.round(sleepMin % 60)}分` : null;
  const fetched = d.fetchedAt ? new Date(d.fetchedAt).toLocaleString('ja-JP', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
  const recent = days.slice(-14).reverse().map((k) => { const x = bodyData[k]; const rhr = numIn(x.daily?.['daily-resting-heart-rate']?.[0]); const hrv = numIn(x.daily?.['daily-heart-rate-variability']?.[0]); return `<tr data-bodyday="${k}" class="${k === bodyDay ? 'on' : ''}"><td>${fmtDate(k)}</td><td>${x.heartRate?.avg ?? '—'}</td><td>${rhr ?? '—'}</td><td>${hrv == null ? '—' : Math.round(hrv)}</td><td>${x.steps ?? '—'}</td></tr>`; }).join('');
  box.innerHTML = `
    <div class="b-head">
      <button class="b-btn" data-bodynav="-1" ${i <= 0 ? 'disabled' : ''} aria-label="前の日">‹</button>
      <h2>${fmtDate(bodyDay)}</h2>
      <button class="b-btn" data-bodynav="1" ${i >= days.length - 1 ? 'disabled' : ''} aria-label="次の日">›</button>
      <button class="b-btn b-reload" data-bodyreload>最新にする</button>
    </div>
    ${bodyLiveLine(fetched)}
    <div class="card"><div class="sec-head"><h3>心拍</h3><span class="sub">${hr ? `${hr.count.toLocaleString()}件・2秒ごと` : ''}</span></div>
      <div class="b-tiles">${tile('平均', hr?.avg, 'bpm')}${tile('最低', hr?.min, 'bpm')}${tile('最高', hr?.max, 'bpm')}</div>
      <div class="hr-wrap">${hrChart(d.hr5)}</div></div>
    <div class="card"><div class="sec-head"><h3>夜の回復</h3><span class="sub">寝ている間に測るもの</span></div>
      <div class="b-tiles">${tile('睡眠', sleepTxt)}${dailyTiles}</div></div>
    <div class="card"><div class="sec-head"><h3>活動</h3></div>
      <div class="b-tiles">${tile('歩数', d.steps?.toLocaleString(), '歩')}${tile('活動時間', d.activeMinutes, '分')}${tile('アクティブゾーン', d.activeZoneMinutes, '分')}${tile('座っていた時間', d.sedentaryMinutes, '分')}${tile('運動の記録', (d.exercise || []).length, '回')}</div></div>
    <div class="card"><div class="sec-head"><h3>最近14日</h3><span class="sub">行を押すとその日へ</span></div>
      <div class="b-table-wrap"><table class="b-table"><thead><tr><th>日付</th><th>平均心拍</th><th>安静時心拍</th><th>HRV</th><th>歩数</th></tr></thead><tbody>${recent}</tbody></table></div></div>`;
}
document.addEventListener('click', (ev) => {
  const nav = ev.target.closest('[data-bodynav]');
  if (nav && bodyData) { const days = Object.keys(bodyData).sort(); const i = days.indexOf(bodyDay) + Number(nav.dataset.bodynav); if (days[i]) { bodyDay = days[i]; renderBody(); } return; }
  if (ev.target.closest('[data-bodyreload]')) { loadBody(true); return; }
  const row = ev.target.closest('[data-bodyday]');
  if (row) { bodyDay = row.dataset.bodyday; renderBody(); }
});

function switchTab(name) {
  page = name;
  if (name === 'body') loadBody();
  document.querySelectorAll('.tab').forEach((s) => { s.hidden = s.dataset.tab !== name; });
  if (state) render();
  window.scrollTo({ top: 0 });
}

async function submitLog(text) {
  if (!text.trim()) return;
  const btn = $('#logForm button[type=submit]');
  btn.disabled = true;
  try {
    const r = await api('/api/log', { method: 'POST', body: { text, date: viewDate } });
    $('#logText').value = ''; $('#preview').innerHTML = ''; sheetCat = null;
    closeSheet();
    if (r.messages?.length) toast(r.messages.join('・'), '記');
    apply(r, true);
  } catch (e) { toast(e.message, '！'); } finally { btn.disabled = false; }
}

document.addEventListener('click', async (ev) => {
  const img = ev.target.closest('img[data-view]');
  if (img) return openViewer(viewDate, img.dataset.view);
  const qrow = ev.target.closest('[data-quest]');
  if (qrow && !ev.target.closest('button')) { const id = qrow.dataset.quest; if (id === 'checkin') return openSheet(state.hasScale && state.day.metrics.weight == null ? 'body' : 'sleep'); return openSheet(QUEST_CAT[id]); }
  const card = ev.target.closest('article[data-recipe]');
  if (card && !ev.target.closest('button')) return openRecipe(card.dataset.recipe);
  const t = ev.target.closest('button, [data-date]');
  if (!t) return;
  const act = t.dataset.act;
  try {
    if (act === 'moment-ok') return nextMoment();
    if (act === 'setup-save') { const tok = $('#ghToken').value.trim(); if (!tok) return; backend.settings.save(tok, $('#ghRepo').value); $('#helpLayer').hidden = true; delete $('#helpLayer').dataset.setup; await backend.kick(); return load(); }
    if (act === 'sheet') return openSheet();
    if (act === 'quick') return openQuick();
    if (act === 'search') return openSearch();
    if (act === 'ov-close') { $('#overlay').hidden = true; return; }
    if (t.dataset.qa) { $('#overlay').hidden = true; return QA[Number(t.dataset.qa)][2](); }
    if (act === 'newtask') return newTaskForm(t.dataset.status || 'todo');
    if (t.dataset.cooked) { $('#overlay').hidden = true; closeSheet(); const r = await api('/api/cooked', { method: 'POST', body: { id: t.dataset.cooked, meal: t.dataset.meal || '', date: viewDate } }); toast(r.messages?.[0] || '記録しました', '厨'); return apply(r, true); }
    if (act === 'recipe-new') return recipeForm();
    if (t.dataset.recipeEdit) return recipeForm(t.dataset.recipeEdit);
    if (t.dataset.recipeFav) return apply(await api('/api/recipe', { method: 'POST', body: { id: t.dataset.recipeFav, fav: !!t.dataset.on, onlyFav: true, date: viewDate } }), false), openRecipe(t.dataset.recipeFav);
    if (t.dataset.recipeDel) { if (!confirm('このレシピを消しますか？（つくった記録は残ります）')) return; $('#overlay').hidden = true; return apply(await api('/api/recipe', { method: 'DELETE', body: { id: t.dataset.recipeDel, date: viewDate } }), false); }
    if (act === 'recipe-save') {
      const name = $('#rfName').value.trim(); if (!name) { $('#rfName').focus(); return; }
      const body = { id: t.dataset.id || undefined, name, tags: $('#rfTags').value, serves: $('#rfServes').value, ingredients: $('#rfIng').value, steps: $('#rfSteps').value, tips: $('#rfTips').value, date: viewDate };
      const r = await api('/api/recipe', { method: 'POST', body });
      $('#overlay').hidden = true; toast(t.dataset.id ? 'レシピを直しました' : 'レシピ帳に入れました', '厨'); apply(r, false);
      if (t.dataset.id) openRecipe(t.dataset.id);
      return;
    }
    if (t.dataset.rtag !== undefined) { recipeTag = t.dataset.rtag; return renderRecipes(); }
    if (t.dataset.recipe) { $('#overlay').hidden = true; if (page !== 'recipes') switchTab('recipes'); return openRecipe(t.dataset.recipe); }
    if (act === 'nt-save') { const title = $('#ntTitle').value.trim(); if (!title) return; $('#overlay').hidden = true; toast('タスクを作成しました', '✓'); return apply(await api('/api/task', { method: 'POST', body: { title, due: $('#ntDue').value || null, priority: $('#ntPrio').value, tag: $('#ntTag').value.trim(), status: t.dataset.status || 'todo', date: viewDate } }), false); }
    if (t.dataset.taskDone) { toast('タスク完了', '✓'); note(3); return apply(await api('/api/task', { method: 'POST', body: { id: t.dataset.taskDone, patch: { status: 'done' }, date: viewDate } }), false); }
    if (t.dataset.taskMove) { if (t.dataset.to === 'done') { toast('タスク完了', '✓'); note(3); } return apply(await api('/api/task', { method: 'POST', body: { id: t.dataset.taskMove, patch: { status: t.dataset.to }, date: viewDate } }), false); }
    if (t.dataset.taskDel) { if (!confirm('このタスクを消しますか？')) return; return apply(await api('/api/task', { method: 'DELETE', body: { id: t.dataset.taskDel, date: viewDate } }), false); }
    if (t.dataset.tview) { taskView = t.dataset.tview; return renderTasks(); }
    if (t.dataset.memoToggle) return apply(await api('/api/memo', { method: 'POST', body: { action: 'toggle', id: t.dataset.memoToggle, date: viewDate } }), false);
    if (t.dataset.memoDel) return apply(await api('/api/memo', { method: 'POST', body: { action: 'del', id: t.dataset.memoDel, date: viewDate } }), false);
    if (t.dataset.rsub) { remindSub = t.dataset.rsub; return renderRemind(); }
    if (t.dataset.dsub) { syncDraft(); dailySub = t.dataset.dsub; renderTop(); return renderDaily(); }
    if (t.dataset.dailyDate) { $('#overlay').hidden = true; switchTab('daily'); dailySub = 'input'; draft = null; return load(t.dataset.dailyDate); }
    if (t.dataset.value) { syncDraft(); const dr = reportDraft(); dr.values = dr.values.includes(t.dataset.value) ? dr.values.filter((v) => v !== t.dataset.value) : [...dr.values, t.dataset.value]; return renderDaily(); }
    if (act === 'rp-save') return saveReport(false);
    if (act === 'rp-submit') return saveReport(true);
    if (act === 'rp-rest') { const rest = !state.day.review?.rest; return apply(await api('/api/report', { method: 'POST', body: { date: viewDate, rest, submit: rest, hitokoto: '', values: [], text: '', tomorrow: '' } }), false); }
    if (act === 'wk-save') { toast('週の振り返りを保存しました', '日'); return apply(await api('/api/weekly', { method: 'POST', body: { week: t.dataset.week, good: $('#wkGood').value, bad: $('#wkBad').value, next: $('#wkNext').value, date: viewDate } }), false); }
    if (act === 'gr-save') { toast('成長レポートを保存しました', '日'); return apply(await api('/api/growth', { method: 'POST', body: { month: t.dataset.month, grew: $('#grGrew').value, stuck: $('#grStuck').value, next: $('#grNext').value, goal: $('#grGoal').value, date: viewDate } }), false); }
    if (act === 'google-connect') { const t = prompt('Google Health の鍵（ブォが渡した文字）を貼ってください'); if (!t) return; if (!backend.settings.saveGoogle(t)) { toast('鍵の形が違います'); return; } toast('Google とつなぎました'); return loadBody(true); }
    if (act === 'keylink') { try { await navigator.clipboard.writeText(backend.settings.link()); toast('鍵つきリンクをコピーしました。ブックマークに入れてください'); } catch { prompt('このリンクをブックマークしてください', backend.settings.link()); } return; }
    if (act === 'sound') { sound = !sound; localStorage.setItem('lq-sound', sound ? 'on' : 'off'); sfx('xp'); return openHelp(); }
    if (act === 'advice') { toast('今日の記録と予定を読んで、提案を考えています', '案'); return apply(await api('/api/advice', { method: 'POST', body: {} }), true); }
    if (t.dataset.catOpen) { openSheet(t.dataset.catOpen); if (t.dataset.fillOpen) { const ta = $('#logText'); ta.value = t.dataset.fillOpen; ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); updatePreview(); } return; }
    if (act === 'help') return openHelp();
    if (act === 'help-close') { $('#helpLayer').hidden = true; return; }
    if (act === 'ob-hide') { localStorage.setItem('lq-ob-hide', '1'); return renderOnboard(); }
    if (t.dataset.pick) return pickCat(t.dataset.pick);
    if (t.dataset.next) {
      const a = t.dataset.next;
      if (a === 'chest') return openChest();
      if (a === 'photo') return $('#photoInput').click();
      if (a === 'go-book') return switchTab('book');
      return openSheet(t.dataset.cat);
    }
    if (t.dataset.ob) {
      const it = onboardItems()[Number(t.dataset.ob)];
      if (it.act === 'cat') return openSheet(it.cat);
      if (it.act === 'photo') return $('#photoInput').click();
      return switchTab(it.go);
    }
    if (t.dataset.cat) return openSheet(t.dataset.cat);
    if (t.dataset.go) { if ($('#logForm').classList.contains('open')) closeSheet(); return switchTab(t.dataset.go); }
    if (t.dataset.fill !== undefined) {
      if (t.dataset.send) return submitLog(t.dataset.fill);
      const ta = $('#logText'); ta.value = (ta.value ? `${ta.value}\n` : '') + t.dataset.fill; ta.focus();
      return;
    }
    if (t.dataset.del) {
      if (!confirm('この記録を消しますか？（経験値も計算し直します）')) return;
      return apply(await api('/api/entry', { method: 'DELETE', body: { id: t.dataset.del, date: viewDate } }), false);
    }
    if (act === 'mq-set') {
      const title = $('#mqInput').value.trim();
      if (!title) return;
      return apply(await api('/api/main', { method: 'POST', body: { date: viewDate, title, stat: $('#mqStat').value } }), true);
    }
    if (act === 'mq-toggle') return apply(await api('/api/main', { method: 'POST', body: { date: viewDate, toggle: true } }), true);
    if (act === 'mq-clear') return apply(await api('/api/main', { method: 'POST', body: { date: viewDate, clear: true } }), false);
    if (act === 'mq-carry') return apply(await api('/api/main', { method: 'POST', body: { date: viewDate, title: state.carryMain.title, stat: state.carryMain.stat } }), true);
    if (act === 'photo') { $('#photoInput').click(); return; }
    if (act === 'chest') return openChest();
    if (act === 'chest-open') return openChestNow();
    if (act === 'chest-close') return closeChest();
    if (act === 'game') { pendingGame && closeGame(); $('#gameLayer').hidden = false; return openGame(); }
    if (act === 'game-quit') return closeGame();
    if (act === 'viewer-close') return closeViewer();
    if (act === 'cap-save') { const r = await api('/api/photo', { method: 'PATCH', body: { date: viewDate, id: t.dataset.id, caption: $('#capInput').value } }); closeViewer(); toast('思い出を残しました', '写'); return apply(r, true); }
    if (act === 'photo-del') { if (!confirm('この写真を消しますか？（写真はMacのゴミ箱フォルダに移します）')) return; const r = await api('/api/photo', { method: 'DELETE', body: { date: viewDate, id: t.dataset.id } }); closeViewer(); return apply(r, false); }
    if (act === 'viewer-go') { closeViewer(); switchTab('book'); return load(t.dataset.date); }
    if (t.dataset.album) return openViewer(t.dataset.album, t.dataset.id);
    if (t.dataset.goto) return load(t.dataset.goto);
    if (act === 'morning') { toast('今日の作戦を立てています', '朝'); return apply(await api('/api/morning', { method: 'POST', body: { date: viewDate } }), true); }
    if (act === 'review-save' || act === 'review-coach') {
      const r = await api('/api/review', { method: 'POST', body: { date: viewDate, text: $('#reviewText').value, coach: act === 'review-coach' } });
      toast(act === 'review-coach' ? 'コーチが読んでいます' : '保存しました', '書');
      return apply(r, true);
    }
    if (t.dataset.date) { switchTab('daily'); dailySub = 'input'; draft = null; return load(t.dataset.date); }
  } catch (e) { toast(e.message, '！'); }
});

$('#sheetBackdrop').addEventListener('click', closeSheet);
$('#photoInput').addEventListener('change', (e) => { const f = e.target.files?.[0]; e.target.value = ''; if (f) { closeSheet(); uploadPhoto(f); } });
$('#logForm').addEventListener('submit', (e) => { e.preventDefault(); submitLog($('#logText').value); });
$('#logText').addEventListener('input', updatePreview);
document.addEventListener('keydown', async (e) => {
  if (e.target.id === 'memoIn' && e.key === 'Enter' && e.target.value.trim()) { e.preventDefault(); const text = e.target.value; e.target.value = ''; return apply(await api('/api/memo', { method: 'POST', body: { action: 'add', text, date: viewDate } }), false); }
  if (e.target.id === 'ntTitle' && e.key === 'Enter') { e.preventDefault(); document.querySelector('[data-act="nt-save"]')?.click(); return; }
  if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && page === 'daily' && dailySub === 'input') { e.preventDefault(); return saveReport(true); }
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); return openSearch(); }
  if (e.key === 'Escape' && !$('#overlay').hidden) { $('#overlay').hidden = true; return; }
  const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || '');
  if (!typing && !game.on && !$('#overlay').hidden && $('#overlay').dataset.mode === 'quick' && /^[1-9]$/.test(e.key)) { $('#overlay').hidden = true; return QA[Number(e.key) - 1][2](); }
  if (!typing && !game.on && e.key.toLowerCase() === 'c' && !e.metaKey && !e.ctrlKey) { e.preventDefault(); return openQuick(); }
});
document.addEventListener('input', (e) => { if (e.target.id === 'recipeQ') { recipeQ = e.target.value; renderRecipes(); } if (e.target.id === 'sq') runSearch(e.target.value); if (['rpHito', 'rpText', 'rpTomorrow'].includes(e.target.id)) syncDraft(); });
document.addEventListener('change', (e) => { if (e.target.id === 'rpToTasks') syncDraft(); });
addEventListener('keydown', (e) => { if (e.key.toLowerCase() === 'n' && !e.metaKey && !e.ctrlKey && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || '') && !game.on) { e.preventDefault(); openSheet(); } });
$('#logText').addEventListener('keydown', (e) => { if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) { e.preventDefault(); submitLog(e.target.value); } if (e.key === 'Escape') closeSheet(); });
$('#prevDay').addEventListener('click', () => load(shiftDate(viewDate, -1)));
$('#nextDay').addEventListener('click', () => load(shiftDate(viewDate, 1)));
$('#dateLabel').addEventListener('click', () => load());
addEventListener('scroll', () => $('.topbar').classList.toggle('scrolled', scrollY > 8), { passive: true });
document.addEventListener('visibilitychange', () => { if (!document.hidden && state) load(viewDate, true); });

if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
if (!GH) refreshOutbox().then(() => flushOutbox());
load().catch((e) => {
  if (GH && !backend?.settings.token && !backend?.settings.demo) return; document.body.insertAdjacentHTML('afterbegin', `<div class="card" style="margin:24px">読み込めませんでした：${esc(e.message)}</div>`); });
