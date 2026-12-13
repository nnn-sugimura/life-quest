// GitHub だけで動かすときの裏方（iPhone の中で動く）。
// 記録は非公開リポジトリ（既定 nnn-sugimura/life-quest-data）の log/YYYY-MM.json と meta.json に置く。
// 書き込みは「操作（op）」として iPhone に貯め、GitHub の最新に重ねてから送る（オフラインでも記録できる）。
import { parseText } from './lib/parser.mjs';
import { buildState, todayLocal, addDays as addDaysLocal, mergeConfig, mergeByName, emptyDay, previewLines, rollReward } from './lib/state.mjs';

const LS_TOKEN = 'lq-gh-token';
const LS_REPO = 'lq-gh-repo';
const LS_SNAP = 'lq-gh-snap';
const LS_OPS = 'lq-gh-ops';
const LS_GOOGLE = 'lq-google'; // Google Health の鍵（client_id・secret・refresh_token）。体のデータを画面から直接取りに行く
const API = 'https://api.github.com';

let seed = null;
let snap = { files: {} }; // path -> { sha, data }
let ops = [];
let lastPull = 0;
let syncing = null;
let lastError = null;
export const status = { online: true, pendingOps: 0, pendingPhotos: 0 };

export const settings = {
  get token() { return localStorage.getItem(LS_TOKEN) || ''; },
  get repo() { return localStorage.getItem(LS_REPO) || 'nnn-sugimura/life-quest-data'; },
  // お試しモード：GitHubに送らず、この端末の中だけで動く（画面の確認用。URLに ?demo=1）
  get demo() { return localStorage.getItem('lq-demo') === '1' || new URLSearchParams(location.search).has('demo'); },
  save(token, repo) { localStorage.setItem(LS_TOKEN, token.trim()); if (repo) localStorage.setItem(LS_REPO, repo.trim()); },
  clear() { localStorage.removeItem(LS_TOKEN); },
  // 鍵つきリンク（#k=...）。ブックマークしておけば、ブラウザがデータを消しても開くだけで戻る
  link() { const g = localStorage.getItem(LS_GOOGLE); return `${location.origin}${location.pathname}#k=${encodeURIComponent(this.token)}${g ? `&g=${encodeURIComponent(btoa(g))}` : ''}`; },
  get google() { try { return JSON.parse(localStorage.getItem(LS_GOOGLE) || 'null'); } catch { return null; } },
  // 貼られた文字（JSON そのまま、または base64）を受け取る
  saveGoogle(text) {
    const t = String(text || '').trim();
    let o = null;
    try { o = JSON.parse(t); } catch { try { o = JSON.parse(atob(t)); } catch { o = null; } }
    if (!o?.id || !o?.secret || !o?.refresh) return false;
    localStorage.setItem(LS_GOOGLE, JSON.stringify({ id: o.id, secret: o.secret, refresh: o.refresh }));
    return true;
  },
};

// 鍵つきリンクで開いたら鍵を保存し、アドレス欄からは消す
(() => {
  const m = location.hash.match(/[#&]k=([^&]+)/);
  if (m) {
    localStorage.setItem(LS_TOKEN, decodeURIComponent(m[1]).trim());
    const g = location.hash.match(/[#&]g=([^&]+)/);
    if (g) { try { settings.saveGoogle(atob(decodeURIComponent(g[1]))); } catch { /* 壊れたリンクは無視 */ } }
    history.replaceState(null, '', location.pathname + location.search);
  }
  navigator.storage?.persist?.().catch(() => {});
})();

// ── base64（日本語を壊さない）──
const enc = (str) => { const b = new TextEncoder().encode(str); let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); };
const dec = (b64) => { const s = atob(b64.replace(/\n/g, '')); const b = new Uint8Array(s.length); for (let i = 0; i < s.length; i += 1) b[i] = s.charCodeAt(i); return new TextDecoder().decode(b); };
const clone = (x) => JSON.parse(JSON.stringify(x));
const newId = () => [...crypto.getRandomValues(new Uint8Array(5))].map((b) => b.toString(16).padStart(2, '0')).join('');

async function gh(path, opts = {}) {
  const res = await fetch(`${API}/repos/${settings.repo}/${path}`, {
    ...opts,
    headers: { Authorization: `Bearer ${settings.token}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', ...(opts.headers || {}) },
  });
  return res;
}

// ── 写真の控え（送る前の写真と、見た写真）──
const idb = (() => {
  let p = null;
  const open = () => (p ||= new Promise((res, rej) => { const r = indexedDB.open('lifequest-gh', 1); r.onupgradeneeded = () => r.result.createObjectStore('photos', { keyPath: 'key' }); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); }));
  const run = async (mode, fn) => { const db = await open(); return new Promise((res, rej) => { const t = db.transaction('photos', mode); const req = fn(t.objectStore('photos')); t.oncomplete = () => res(req?.result); t.onerror = () => rej(t.error); }); };
  return { get: (k) => run('readonly', (s) => s.get(k)), put: (v) => run('readwrite', (s) => s.put(v)), del: (k) => run('readwrite', (s) => s.delete(k)), all: () => run('readonly', (s) => s.getAll()) };
})();

// ── 読み込み ──
function loadLocal() {
  try { snap = JSON.parse(localStorage.getItem(LS_SNAP) || '{"files":{}}'); } catch { snap = { files: {} }; }
  try { ops = JSON.parse(localStorage.getItem(LS_OPS) || '[]'); } catch { ops = []; }
  status.pendingOps = ops.length;
}
function saveLocal() {
  try { localStorage.setItem(LS_SNAP, JSON.stringify(snap)); } catch { /* 容量 */ }
  localStorage.setItem(LS_OPS, JSON.stringify(ops));
  status.pendingOps = ops.length;
}

export async function init() {
  const base = new URL('.', import.meta.url);
  const [config, foods, exercises] = await Promise.all(['config', 'foods', 'exercises'].map((n) => fetch(new URL(`seed/${n}.json`, base)).then((r) => r.json())));
  seed = { config, foods: foods.foods, exercises: exercises.exercises };
  loadLocal();
  status.pendingPhotos = (await idb.all().catch(() => [])).filter((x) => x.pending).length;
}

const monthPath = (date) => `log/${date.slice(0, 7)}.json`;

// 「GitHubの最新」＋「まだ送っていない操作」= いま見えている姿
function current() {
  const files = clone(snap.files);
  for (const op of ops) applyOp(files, op);
  return files;
}
function allDays(files) {
  const days = [];
  for (const [p, f] of Object.entries(files)) if (p.startsWith('log/')) for (const d of Object.values(f.data.days || {})) days.push(d);
  return days.sort((a, b) => a.date.localeCompare(b.date));
}
const metaOf = (files) => files['meta.json']?.data || { foods: [], presets: {}, config: {}, jobs: {} };

function ensureDay(files, date) {
  const p = monthPath(date);
  files[p] ||= { sha: null, data: { days: {} } };
  files[p].data.days[date] ||= emptyDay(date);
  return files[p].data.days[date];
}
function ensureMeta(files) {
  files['meta.json'] ||= { sha: null, data: { foods: [], presets: {}, config: {}, jobs: {} } };
  const m = files['meta.json'].data;
  m.foods ||= []; m.presets ||= {}; m.config ||= {}; m.jobs ||= {};
  return m;
}

// 操作を記録ファイルに当てる（GitHubの最新に何度当てても同じ結果になるように書く）
function applyOp(files, op) {
  const day = op.date ? ensureDay(files, op.date) : null;
  switch (op.t) {
    case 'log':
      for (const e of op.entries) if (!day.entries.some((x) => x.id === e.id)) day.entries.push(e);
      if (op.main) day.main = op.main;
      if (op.mainDone && day.main) day.main.done = true;
      for (const p of op.presets || []) ensureMeta(files).presets[p.name] = p.text;
      break;
    case 'del': day.entries = day.entries.filter((e) => e.id !== op.id); break;
    case 'main':
      if (op.clear) day.main = null;
      else if (op.title) day.main = { title: op.title, stat: op.stat || 'life', done: false };
      else if (op.toggle && day.main) day.main.done = op.done;
      break;
    case 'review':
      day.review = { ...(day.review || {}), text: op.text, at: op.at, requested: !!op.coach, coach: op.coach ? null : (day.review?.coach || null) };
      if (op.coach) ensureMeta(files).jobs.night = { date: op.date, state: 'running', at: op.at };
      break;
    case 'photo': day.photos ||= []; if (!day.photos.some((p) => p.id === op.photo.id)) day.photos.push(op.photo); break;
    case 'photoCap': day.photos = (day.photos || []).map((p) => (p.id === op.id ? { ...p, caption: op.caption } : p)); break;
    case 'photoDel': day.photos = (day.photos || []).filter((p) => p.id !== op.id); break;
    case 'login': if (!day.login) day.login = op.login; break;
    case 'game': { const g = day.games?.issen || { best: 0, plays: 0 }; day.games = { ...(day.games || {}), issen: { best: Math.max(g.best, op.score), plays: g.plays + 1, last: op.score } }; break; }
    case 'task': {
      const m = ensureMeta(files); m.tasks ||= [];
      if (op.action === 'add') { if (!m.tasks.some((t) => t.id === op.task.id)) m.tasks.push(op.task); }
      else if (op.action === 'update') m.tasks = m.tasks.map((t) => (t.id === op.task.id ? { ...t, ...op.task } : t));
      else if (op.action === 'del') m.tasks = m.tasks.filter((t) => t.id !== op.task.id);
      break;
    }
    case 'metta': { const m = ensureMeta(files); m.metta ||= {}; const cur = m.metta[op.date] || {}; m.metta[op.date] = { ...cur, talk: op.talk, feels: op.feels, at: op.at }; break; }
    case 'ask': { const m = ensureMeta(files); m.chat ||= []; if (!m.chat.some((c) => c.id === op.id)) m.chat.push({ id: op.id, q: op.q, at: op.at }); m.chat = m.chat.slice(-30); break; }
    case 'memo': {
      const m = ensureMeta(files); m.memos ||= [];
      if (op.action === 'add') { if (!m.memos.some((x) => x.id === op.memo.id)) m.memos.push(op.memo); }
      else if (op.action === 'toggle') m.memos = m.memos.map((x) => (x.id === op.memo.id ? { ...x, done: !x.done } : x));
      else if (op.action === 'del') m.memos = m.memos.filter((x) => x.id !== op.memo.id);
      break;
    }
    case 'report': {
      const r = day.review || {};
      day.review = { ...r, hitokoto: op.hitokoto, values: op.values, text: op.text, tomorrow: op.tomorrow, rest: op.rest, at: op.at,
        ...(op.submit ? { submittedAt: op.at } : {}), ...(op.coach ? { requested: true, coach: null } : {}) };
      if (op.coach) ensureMeta(files).jobs.night = { date: op.date, state: 'running', at: op.at };
      const m = ensureMeta(files); m.tasks ||= [];
      for (const t of op.newTasks || []) if (!m.tasks.some((x) => x.id === t.id)) m.tasks.push(t);
      break;
    }
    case 'recipe': {
      const m = ensureMeta(files); m.recipes ||= [];
      if (op.action === 'add') { if (!m.recipes.some((r) => r.id === op.recipe.id)) m.recipes.push(op.recipe); }
      else if (op.action === 'update') m.recipes = m.recipes.map((r) => (r.id === op.recipe.id ? { ...r, ...op.recipe } : r));
      else if (op.action === 'del') m.recipes = m.recipes.filter((r) => r.id !== op.recipe.id);
      break;
    }
    case 'weekly': { const m = ensureMeta(files); m.weekly ||= {}; m.weekly[op.week] = { good: op.good, bad: op.bad, next: op.next, at: op.at }; break; }
    case 'growth': { const m = ensureMeta(files); m.growth ||= {}; m.growth[op.month] = { grew: op.grew, stuck: op.stuck, next: op.next, goal: op.goal, at: op.at }; break; }
    case 'req':
      day.requests = { ...(day.requests || {}), [op.kind]: op.at };
      if (op.kind === 'morning') delete day.morning;
      ensureMeta(files).jobs[op.kind] = { date: op.date, state: 'running', at: op.at };
      break;
    default: break;
  }
}

function context(files) {
  const meta = metaOf(files);
  const cfg = mergeConfig(seed.config, meta.config);
  const dict = { foods: mergeByName(seed.foods, meta.foods), exercises: mergeByName(seed.exercises, meta.exercises), presets: meta.presets || {} };
  return { meta, cfg, dict };
}

function stateFor(view) {
  const files = current();
  const { meta, cfg, dict } = context(files);
  const days = allDays(files);
  const pending = days.filter((d) => d.date >= todayLocal(cfg.dayStartHour).slice(0, 8)).reduce((a, d) => a + d.entries.filter((e) => e.pending).length, 0);
  const st = buildState({ days, cfg, view, presets: Object.keys(dict.presets), jobs: meta.jobs || {}, ai: { enabled: true, pending, lastError: meta.jobs?.lastError || lastError } });
  st.tasks = (meta.tasks || []).slice().sort((a, b) => (a.due || '9999').localeCompare(b.due || '9999'));
  st.memos = meta.memos || [];
  st.weekly = meta.weekly || {};
  st.reports = meta.reports || {};
  st.chat = meta.chat || [];
  st.metta = meta.metta || {};
  st.growth = meta.growth || {};
  st.recipes = recipeStats(meta.recipes || [], days);
  // 未提出の日報（記録のある日のうち、直近14日で提出していない日。今日は含めない）
  const first = days.find((d) => d.entries?.length)?.date;
  st.unsubmitted = days.filter((d) => first && d.date >= first && d.date < st.today && d.date >= addDaysLocal(st.today, -14) && !d.review?.submittedAt && !d.review?.rest).map((d) => d.date);
  st.sync = { pendingOps: ops.length, pendingPhotos: status.pendingPhotos, online: status.online, hasToken: !!settings.token, repo: settings.repo };
  return st;
}

// レシピごとに「何回つくったか・最後にいつ」を記録から数える（レシピの紐づけか、料理名が書いてある自炊）
function recipeStats(recipes, days) {
  return recipes.map((r) => {
    const dates = [];
    for (const d of days) {
      const hit = d.entries.some((e) => e.kind === 'cooking' && (e.data?.recipeId === r.id || (!e.data?.recipeId && r.name && String(e.raw || '').includes(r.name))));
      if (hit) dates.push(d.date);
    }
    return { ...r, cooked: dates.length, last: dates[dates.length - 1] || null };
  }).sort((a, b) => (b.fav ? 1 : 0) - (a.fav ? 1 : 0) || (b.last || '').localeCompare(a.last || '') || a.name.localeCompare(b.name, 'ja'));
}

function push(op) { ops.push(op); saveLocal(); kick(); }

// ── GitHubとの同期 ──
async function pull(force = false) {
  if (!settings.token) return;
  if (!force && Date.now() - lastPull < 15000) return;
  lastPull = Date.now();
  const list = await gh('contents/log');
  if (list.status === 401 || list.status === 403) throw new Error('鍵（トークン）が使えません。設定し直してください');
  const entries = list.ok ? await list.json() : [];
  const want = [...entries.filter((x) => x.name.endsWith('.json')).map((x) => ({ path: `log/${x.name}`, sha: x.sha }))];
  const metaRes = await gh('contents/meta.json');
  if (metaRes.ok) { const j = await metaRes.json(); if (snap.files['meta.json']?.sha !== j.sha) snap.files['meta.json'] = { sha: j.sha, data: JSON.parse(dec(j.content)) }; }
  for (const w of want) {
    if (snap.files[w.path]?.sha === w.sha) continue;
    const r = await gh(`contents/${w.path}`);
    if (r.ok) { const j = await r.json(); snap.files[w.path] = { sha: j.sha, data: JSON.parse(dec(j.content)) }; }
  }
  saveLocal();
}

async function putFile(path, data, sha, message) {
  const body = { message, content: enc(JSON.stringify(data, null, 1)), ...(sha ? { sha } : {}) };
  const r = await gh(`contents/${path}`, { method: 'PUT', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
  if (r.status === 409 || r.status === 422) return { conflict: true };
  if (!r.ok) throw new Error(`保存に失敗しました（${r.status}）`);
  const j = await r.json();
  return { sha: j.content.sha };
}

async function flushOps() {
  for (let attempt = 0; attempt < 4 && ops.length; attempt += 1) {
    await pull(true);
    const sending = ops.slice();
    const files = clone(snap.files);
    const before = JSON.stringify(files);
    for (const op of sending) applyOp(files, op);
    const changed = Object.keys(files).filter((p) => JSON.stringify(files[p].data) !== JSON.stringify(JSON.parse(before)[p]?.data));
    let conflict = false;
    for (const p of changed) {
      const r = await putFile(p, files[p].data, snap.files[p]?.sha, `LIFE QUEST: ${sending.map((o) => o.t).join(',')}`.slice(0, 70));
      if (r.conflict) { conflict = true; break; }
      snap.files[p] = { sha: r.sha, data: files[p].data };
    }
    if (conflict) { lastPull = 0; continue; }
    ops = ops.slice(sending.length);
    saveLocal();
  }
}

async function flushPhotos() {
  const all = await idb.all().catch(() => []);
  for (const p of all.filter((x) => x.pending)) {
    const body = { message: `写真 ${p.key}`, content: p.b64 };
    const r = await gh(`contents/photos/${p.key}.jpg`, { method: 'PUT', body: JSON.stringify(body), headers: { 'Content-Type': 'application/json' } });
    if (r.ok || r.status === 422) await idb.put({ ...p, pending: false });
    else if (r.status >= 500 || r.status === 0) break;
  }
  status.pendingPhotos = (await idb.all().catch(() => [])).filter((x) => x.pending).length;
}

export function kick() {
  if (!settings.token) return Promise.resolve();
  if (syncing) return syncing;
  syncing = (async () => {
    try {
      await flushPhotos();
      if (ops.length) await flushOps(); else await pull();
      status.online = true; lastError = null;
    } catch (e) {
      status.online = !(e instanceof TypeError); // TypeError = 通信できない
      if (!(e instanceof TypeError)) lastError = String(e.message || e);
    } finally { syncing = null; }
  })();
  return syncing;
}
setInterval(() => { if (ops.length || status.pendingPhotos) kick(); }, 20000);
addEventListener('online', () => kick());

// ── 写真を出す ──
const urlCache = new Map();
export async function photoObjectUrl(date, id) {
  const key = `${date}/${id}`;
  if (urlCache.has(key)) return urlCache.get(key);
  let blob = null;
  const local = await idb.get(key).catch(() => null);
  if (local?.b64) blob = await (await fetch(`data:image/jpeg;base64,${local.b64}`)).blob();
  if (!blob && settings.token) {
    const r = await gh(`contents/photos/${key}.jpg`, { headers: { Accept: 'application/vnd.github.raw' } });
    if (r.ok) {
      blob = await r.blob();
      const b64 = await new Promise((res) => { const fr = new FileReader(); fr.onload = () => res(String(fr.result).split(',')[1]); fr.readAsDataURL(blob); });
      await idb.put({ key, b64, pending: false }).catch(() => {});
    }
  }
  if (!blob) return '';
  const url = URL.createObjectURL(blob);
  urlCache.set(key, url);
  return url;
}

// ── 体のデータ（Fitbit Edge）──
// 1) GitHub Actions が1日4回書く health/summary.json（過去の日）
// 2) Google Health の鍵があれば、今日と昨日はこの端末から Google に直接取りに行く（開くたびに最新）
let healthCache = { at: 0, data: null };
let liveCache = { at: 0, days: {} };
let gAccess = null;
export const health = { live: false, liveAt: null, liveError: null };
async function liveDays(force) {
  const c = settings.google;
  if (!c) return {};
  if (!force && Date.now() - liveCache.at < 50000) return liveCache.days;
  const core = await import('./lib/health-core.mjs');
  if (!gAccess || gAccess.expiresAt - Date.now() < 60000) gAccess = await core.accessToken(c);
  const today = core.jstDate(0), yday = core.jstDate(-1);
  const days = { ...liveCache.days };
  // 今日は毎回。昨日は10分に1回で足りる（1分ごとの取り直しを軽くする）
  if (!days[yday] || Date.now() - (liveCache.ydayAt || 0) > 600000) { days[yday] = (await core.fetchDay(gAccess.token, yday)).summary; liveCache.ydayAt = Date.now(); }
  days[today] = (await core.fetchDay(gAccess.token, today)).summary;
  for (const k of Object.keys(days)) if (k !== today && k !== yday) delete days[k];
  liveCache = { ...liveCache, at: Date.now(), days };
  return days;
}
// 歩数と運動だけを軽く取る（開くたびの自動記録用。心拍などの重いデータは取らない）
let fitCache = { at: 0, day: null };
export async function fitToday() {
  if (settings.demo) { const r = await fetch(new URL('health-demo.json', import.meta.url)).catch(() => null); const d = r?.ok ? await r.json() : null; return d ? d[Object.keys(d).sort().pop()] : null; }
  const core = await import('./lib/health-core.mjs'); const today = core.jstDate(0);
  if (settings.google) {
    if (Date.now() - fitCache.at < 240000 && fitCache.day) return fitCache.day;
    if (!gAccess || gAccess.expiresAt - Date.now() < 60000) gAccess = await core.accessToken(settings.google);
    const s = (await core.fetchDay(gAccess.token, today, ['steps', 'exercise', 'sleep'])).summary;
    fitCache = { at: Date.now(), day: { steps: s.steps, exercise: s.exercise, sleep: s.sleep } };
    return fitCache.day;
  }
  if (!settings.token) return null;
  const r = await gh('contents/health/summary.json', { headers: { Accept: 'application/vnd.github.raw' } }).catch(() => null);
  return r?.ok ? (await r.json())[today] || null : null;
}
export async function healthSummary(force = false) {
  // お試しモードでは、手元に置いた見本（health-demo.json）があればそれを使う（公開側には置かない）
  if (settings.demo) { const r = await fetch(new URL('health-demo.json', import.meta.url)).catch(() => null); return r?.ok ? r.json() : null; }
  let base = healthCache.data;
  if (settings.token && (force || !base || Date.now() - healthCache.at >= 120000)) {
    const r = await gh('contents/health/summary.json', { headers: { Accept: 'application/vnd.github.raw' } }).catch(() => null);
    if (r?.ok) { healthCache = { at: Date.now(), data: await r.json() }; base = healthCache.data; }
  }
  let live = {};
  try { live = await liveDays(force); health.live = !!settings.google; health.liveAt = liveCache.at ? new Date(liveCache.at) : null; health.liveError = null; }
  catch (e) { health.liveError = e.message; }
  const out = { ...(base || {}), ...live };
  return Object.keys(out).length ? out : null;
}

// ── お金（家計簿）──
// money/ledger.json は Mac の import/money-export.py が書く明細。money/fix.json は画面で直した費目（明細の書き直しで消えないよう別に持つ）
let moneyCache = { at: 0, data: null, fixSha: null };
export async function moneyLedger(force = false) {
  if (settings.demo) { const r = await fetch(new URL('money-demo.json', import.meta.url)).catch(() => null); const d = r?.ok ? await r.json() : null; if (d) d.fix = JSON.parse(localStorage.getItem('lq-money-fix') || '{}'); return d; }
  if (!settings.token) return null;
  if (!force && moneyCache.data && Date.now() - moneyCache.at < 300000) return moneyCache.data;
  const r = await gh('contents/money/ledger.json', { headers: { Accept: 'application/vnd.github.raw' } }).catch(() => null);
  if (!r?.ok) return moneyCache.data;
  const data = await r.json(); data.fix = {}; data.inbox = 0;
  const ad = await gh('contents/money/added.json', { headers: { Accept: 'application/vnd.github.raw' } }).catch(() => null);
  if (ad?.ok) { const j = await ad.json(); data.rows = [...data.rows, ...(j.rows || [])].sort((x, y) => x[0].localeCompare(y[0])); }
  const ib = await gh('contents/money/inbox').catch(() => null);
  if (ib?.ok) { const l = await ib.json(); data.inbox = Array.isArray(l) ? l.filter((x) => /\.(jpe?g|png)$/i.test(x.name)).length : 0; }
  const f = await gh('contents/money/fix.json').catch(() => null);
  if (f?.ok) { const j = await f.json(); moneyCache.fixSha = j.sha; data.fix = JSON.parse(dec(j.content)); }
  moneyCache = { ...moneyCache, at: Date.now(), data };
  return data;
}
// 取引履歴のスクリーンショットを money/inbox/ に置く。置くと GitHub Actions のお金の係が読み取る
export async function moneyUpload(dataUrl, i = 0) {
  if (settings.demo) return;
  const m = String(dataUrl).match(/^data:image\/jpeg;base64,(.+)$/); if (!m) throw new Error('画像を読み込めませんでした');
  const r = await gh(`contents/money/inbox/${Date.now()}-${i}.jpg`, { method: 'PUT', body: JSON.stringify({ message: 'お金: スクリーンショット', content: m[1] }), headers: { 'Content-Type': 'application/json' } });
  if (!r.ok) throw new Error(`送れませんでした（${r.status}）`);
  moneyCache.at = 0;
}
export async function moneyFix(key, himoku) {
  if (settings.demo) { const f = JSON.parse(localStorage.getItem('lq-money-fix') || '{}'); f[key] = himoku; localStorage.setItem('lq-money-fix', JSON.stringify(f)); return; }
  const fix = { ...(moneyCache.data?.fix || {}), [key]: himoku };
  const r = await putFile('money/fix.json', fix, moneyCache.fixSha, '費目を直す');
  if (r.conflict) { moneyCache.at = 0; await moneyLedger(true); return moneyFix(key, himoku); }
  moneyCache.fixSha = r.sha; if (moneyCache.data) moneyCache.data.fix = fix;
}

// ── 画面からの呼び出し（Macのサーバーと同じ形で返す）──
export async function handle(path, method = 'GET', body = {}) {
  const u = new URL(path, 'https://x');
  const files = current();
  const { cfg, dict } = context(files);
  const today = todayLocal(cfg.dayStartHour);
  const dateOf = (d) => (/^\d{4}-\d{2}-\d{2}$/.test(d || '') ? d : today);
  const now = () => new Date().toISOString();

  if (u.pathname === '/api/state') {
    kick();
    return stateFor(u.searchParams.get('date'));
  }
  if (u.pathname === '/api/preview') return { lines: previewLines(parseText(String(body.text || ''), dict)) };
  if (u.pathname === '/api/log') {
    const date = dateOf(body.date);
    const parsed = parseText(String(body.text || ''), dict);
    const op = { t: 'log', date, entries: [], presets: [], at: now() };
    const messages = [];
    for (const p of parsed) {
      if (p.cmd === 'preset') { op.presets.push({ name: p.name, text: p.text }); messages.push(`「${p.name}」を登録しました`); continue; }
      if (p.cmd === 'main') { op.main = { title: p.title, stat: p.stat, done: false }; messages.push('メインクエストを受けました'); continue; }
      if (p.cmd === 'mainDone') { op.mainDone = true; messages.push('メインクエスト達成'); continue; }
      if (p.cmd === 'expand') continue;
      const e = { id: newId(), ts: body.ts || now(), raw: p.raw, kind: p.kind, stat: p.stat, data: p.data, source: 'input' };
      if ((p.kind === 'food' && p.data.items.some((i) => !i.known)) || p.kind === 'note') e.pending = true;
      op.entries.push(e);
    }
    push(op);
    return { ...stateFor(date), messages };
  }
  if (u.pathname === '/api/entry' && method === 'DELETE') { push({ t: 'del', date: dateOf(body.date), id: body.id }); return stateFor(body.date); }
  if (u.pathname === '/api/main') {
    const date = dateOf(body.date);
    const cur = ensureDay(clone(files), date).main;
    push({ t: 'main', date, title: body.title, stat: body.stat, toggle: !!body.toggle, done: cur ? !cur.done : false, clear: !!body.clear });
    return stateFor(date);
  }
  if (u.pathname === '/api/review') { push({ t: 'review', date: dateOf(body.date), text: String(body.text || '').trim(), coach: !!body.coach, at: now() }); return stateFor(body.date); }
  if (u.pathname === '/api/photo' && method === 'POST') {
    const date = dateOf(body.date);
    const m = String(body.data || '').match(/^data:image\/jpeg;base64,(.+)$/);
    if (!m) throw new Error('写真を読み込めませんでした');
    const id = newId();
    await idb.put({ key: `${date}/${id}`, b64: m[1], pending: true });
    status.pendingPhotos += 1;
    push({ t: 'photo', date, photo: { id, caption: String(body.caption || '').slice(0, 200), ts: body.ts || now(), w: body.w || null, h: body.h || null } });
    return stateFor(date);
  }
  if (u.pathname === '/api/photo' && method === 'PATCH') { push({ t: 'photoCap', date: dateOf(body.date), id: body.id, caption: String(body.caption || '').slice(0, 200) }); return stateFor(body.date); }
  if (u.pathname === '/api/photo' && method === 'DELETE') { push({ t: 'photoDel', date: dateOf(body.date), id: body.id }); return stateFor(body.date); }
  if (u.pathname === '/api/login') {
    const st = stateFor(today);
    if (!st.todayLogin) {
      const streak = (st.character.loginStreak || 0) + 1;
      const streakDay = ((streak - 1) % 7) + 1;
      push({ t: 'login', date: today, login: { at: now(), streakDay, reward: rollReward(st.stats, streakDay === 7) } });
    }
    return stateFor(today);
  }
  if (u.pathname === '/api/game') { push({ t: 'game', date: today, score: Math.max(0, Math.min(999, Math.floor(Number(body.score) || 0))) }); return stateFor(today); }
  if (u.pathname === '/api/task') {
    if (method === 'DELETE') { push({ t: 'task', action: 'del', task: { id: body.id } }); return stateFor(body.date); }
    if (body.id) { push({ t: 'task', action: 'update', task: { ...body.patch, id: body.id, ...(body.patch?.status === 'done' ? { doneAt: now() } : {}) } }); return stateFor(body.date); }
    const title = String(body.title || '').trim();
    if (!title) throw new Error('タスク名を入れてください');
    push({ t: 'task', action: 'add', task: { id: newId(), title, status: body.status || 'todo', due: body.due || null, tag: body.tag || '', priority: body.priority || 'mid', createdAt: now() } });
    return stateFor(body.date);
  }
  if (u.pathname === '/api/metta') { const talk = (Array.isArray(body.talk) ? body.talk : []).slice(0, 12).map((x) => ({ read: String(x.read || '').slice(0, 400), ask: String(x.ask || '').slice(0, 200), said: String(x.said || '').slice(0, 600), reply: String(x.reply || '').slice(0, 400) })); push({ t: 'metta', date: dateOf(body.date), talk, feels: (body.feels || []).slice(0, 12).map(String), at: now() }); return stateFor(body.date); }
  if (u.pathname === '/api/ask') { const q = String(body.text || '').trim().slice(0, 400); if (q) push({ t: 'ask', id: newId(), q, at: now() }); return stateFor(body.date); }
  if (u.pathname === '/api/memo') {
    if (body.action === 'add') { const text = String(body.text || '').trim(); if (text) push({ t: 'memo', action: 'add', memo: { id: newId(), text, done: false, at: now() } }); }
    else push({ t: 'memo', action: body.action, memo: { id: body.id } });
    return stateFor(body.date);
  }
  if (u.pathname === '/api/report') {
    const date = dateOf(body.date);
    const tomorrow = String(body.tomorrow || '').split('\n').map((x) => x.trim()).filter(Boolean);
    const newTasks = body.submit && body.toTasks ? tomorrow.map((t) => ({ id: newId(), title: t, status: 'todo', due: addDaysLocal(date, 1), tag: '日報から', priority: 'mid', createdAt: now() })) : [];
    push({ t: 'report', date, hitokoto: String(body.hitokoto || ''), values: body.values || [], text: String(body.text || ''), tomorrow, rest: !!body.rest, submit: !!body.submit, coach: !!body.coach, newTasks, at: now() });
    return stateFor(date);
  }
  if (u.pathname === '/api/recipe') {
    if (method === 'DELETE') { push({ t: 'recipe', action: 'del', recipe: { id: body.id } }); return stateFor(body.date); }
    const lines = (v) => (Array.isArray(v) ? v : String(v || '').split('\n')).map((x) => String(x).trim()).filter(Boolean);
    const r = { name: String(body.name || '').trim(), tags: lines(body.tags).flatMap((x) => x.split(/[、,\s]+/)).filter(Boolean), serves: String(body.serves || '').trim(),
      ingredients: lines(body.ingredients), steps: lines(body.steps).map((x) => x.replace(/^\d+[.．)）]\s*/, '')), tips: lines(body.tips), source: String(body.source || '').trim(), updatedAt: now() };
    if (body.fav !== undefined) r.fav = !!body.fav;
    const exists = body.id && (metaOf(files).recipes || []).some((x) => x.id === body.id);
    if (exists) {
      const patch = body.onlyFav ? { id: body.id, fav: !!body.fav } : { ...r, id: body.id };
      push({ t: 'recipe', action: 'update', recipe: patch });
      return stateFor(body.date);
    }
    if (!r.name) throw new Error('料理名を入れてください');
    push({ t: 'recipe', action: 'add', recipe: { ...r, id: body.id || newId(), createdAt: now() } });
    return stateFor(body.date);
  }
  if (u.pathname === '/api/cooked') {
    const date = dateOf(body.date);
    const rec = (metaOf(files).recipes || []).find((r) => r.id === body.id);
    if (!rec) throw new Error('レシピが見つかりません');
    const meal = ['朝', '昼', '夜', '間食'].includes(body.meal) ? body.meal : '';
    const parsed = parseText(`自炊 ${meal} ${rec.name}`, dict);
    const entries = parsed.filter((p) => p.kind).map((p) => {
      const e = { id: newId(), ts: body.ts || now(), raw: `自炊 ${meal ? `${meal} ` : ''}${rec.name}`, kind: p.kind, stat: p.stat, data: p.data, source: 'recipe' };
      if (p.kind === 'cooking') e.data = { ...p.data, label: rec.name, recipeId: rec.id };
      if (p.kind === 'food' && p.data.items.some((i) => !i.known)) { e.pending = true; e.data = { ...p.data, recipeId: rec.id, ingredients: rec.ingredients }; }
      return e;
    });
    if (!entries.some((e) => e.kind === 'cooking')) entries.push({ id: newId(), ts: now(), raw: `自炊 ${rec.name}`, kind: 'cooking', stat: 'life', data: { label: rec.name, recipeId: rec.id }, source: 'recipe' });
    push({ t: 'log', date, entries, presets: [], at: now() });
    return { ...stateFor(date), messages: [`「${rec.name}」をつくった記録をしました`] };
  }
  if (u.pathname === '/api/weekly') { push({ t: 'weekly', week: body.week, good: String(body.good || ''), bad: String(body.bad || ''), next: String(body.next || ''), at: now() }); return stateFor(body.date); }
  if (u.pathname === '/api/growth') { push({ t: 'growth', month: body.month, grew: String(body.grew || ''), stuck: String(body.stuck || ''), next: String(body.next || ''), goal: String(body.goal || ''), at: now() }); return stateFor(body.date); }
  if (u.pathname === '/api/advice') { push({ t: 'req', date: today, kind: 'advice', at: now() }); return stateFor(today); }
  if (u.pathname === '/api/morning') { push({ t: 'req', date: dateOf(body.date), kind: 'morning', at: now() }); return stateFor(body.date); }
  throw new Error('この操作はまだ使えません');
}

// ⌘K の検索：これまでの記録の中から探す
// その文で始まる記録がある日の数（「気持ち：」を言葉にした日を数える）
export function daysWith(prefix) {
  return allDays(current()).filter((d) => d.entries.some((e) => String(e.raw).startsWith(prefix))).length;
}
export function searchEntries(q) {
  const out = [];
  for (const d of allDays(current()).reverse()) for (const e of d.entries) if (String(e.raw).includes(q)) out.push({ date: d.date, raw: e.raw });
  for (const r of metaOf(current()).recipes || []) if ([r.name, ...(r.tags || []), ...(r.ingredients || [])].join(' ').includes(q)) out.unshift({ date: '', raw: `レシピ：${r.name}`, recipe: r.id });
  return out.slice(0, 40);
}
