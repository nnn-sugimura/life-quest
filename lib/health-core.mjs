// 体のデータ（Google Health API・Fitbit Edge）の取り方と要約の仕方。
// GitHub Actions（worker/health-sync.mjs）と画面（ブラウザが直接取りに行く）の両方がこれを使う。
// Node でもブラウザでも動くよう、fetch 以外の道具は使わない。
const API = 'https://health.googleapis.com/v4/users/me/dataTypes';

// 取りに行くデータの種類と、日付の絞り込み方。filter の種類名は「_」区切り（heart_rate など）でないと 400 になる（2026-12-12 実測）
//   kind: interval = 区間（歩数など） / sample = 時点の測定（心拍など） / daily = 1日のまとめ / session = 運動・睡眠
export const TYPES = [
  ['heart-rate', 'heart_rate', 'sample'],
  ['heart-rate-variability', 'heart_rate_variability', 'sample'],
  ['oxygen-saturation', 'oxygen_saturation', 'sample'],
  ['respiratory-rate-sleep-summary', 'respiratory_rate_sleep_summary', 'sample'],
  ['vo2-max', 'vo2_max', 'sample'],
  ['daily-resting-heart-rate', 'daily_resting_heart_rate', 'daily'],
  ['daily-heart-rate-variability', 'daily_heart_rate_variability', 'daily'],
  ['daily-oxygen-saturation', 'daily_oxygen_saturation', 'daily'],
  ['daily-respiratory-rate', 'daily_respiratory_rate', 'daily'],
  ['daily-sleep-temperature-derivations', 'daily_sleep_temperature_derivations', 'daily'],
  ['daily-vo2-max', 'daily_vo2_max', 'daily'],
  ['steps', 'steps', 'interval'],
  ['distance', 'distance', 'interval'],
  ['active-minutes', 'active_minutes', 'interval'],
  ['active-zone-minutes', 'active_zone_minutes', 'interval'],
  ['sedentary-period', 'sedentary_period', 'interval'],
  ['exercise', 'exercise', 'session'],
  ['sleep', 'sleep', 'session'],
];
// 一覧（list）で取れない種類: floors・total-calories は集計（rollup）のみ。skin-temperature-sensors は今の API で ID が通らない（2026-12-12 確認）


// 鍵（client_id・client_secret・refresh_token）から、1時間使える通行証をもらう
export async function accessToken(c) {
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ client_id: c.id, client_secret: c.secret, refresh_token: c.refresh, grant_type: 'refresh_token' }),
  });
  const j = await r.json();
  if (!r.ok || !j.access_token) throw new Error(`鍵の更新に失敗: ${r.status} ${j.error || ''} ${j.error_description || ''}`);
  return { token: j.access_token, expiresAt: Date.now() + (j.expires_in || 3600) * 1000 };
}

export const nextDay = (d) => { const t = new Date(`${d}T00:00:00Z`); t.setUTCDate(t.getUTCDate() + 1); return t.toISOString().slice(0, 10); };
export function jstDate(offsetDays = 0) {
  const t = new Date(Date.now() + 9 * 3600e3 + offsetDays * 86400e3);
  return t.toISOString().slice(0, 10);
}

function filterFor(name, kind, day) {
  const to = nextDay(day);
  if (kind === 'daily') return `${name}.date >= "${day}" AND ${name}.date < "${to}"`;
  if (kind === 'sample') return `${name}.sample_time.civil_time >= "${day}" AND ${name}.sample_time.civil_time < "${to}"`;
  if (name === 'sleep') return `sleep.interval.civil_end_time >= "${day}" AND sleep.interval.civil_end_time < "${to}"`;
  return `${name}.interval.civil_start_time >= "${day}" AND ${name}.interval.civil_start_time < "${to}"`;
}

async function fetchType(token, path, name, kind, day) {
  const points = [];
  let pageToken = '';
  const pageSize = kind === 'session' ? 25 : 10000;
  for (let i = 0; i < 200; i++) {
    const q = new URLSearchParams({ pageSize: String(pageSize), filter: filterFor(name, kind, day) });
    if (pageToken) q.set('pageToken', pageToken);
    const r = await fetch(`${API}/${path}/dataPoints?${q}`, { headers: { Authorization: `Bearer ${token}` } });
    const text = await r.text();
    if (!r.ok) return { error: `${r.status} ${text.slice(0, 300)}` };
    const j = text ? JSON.parse(text) : {};
    points.push(...(j.dataPoints || []));
    pageToken = j.nextPageToken || '';
    if (!pageToken) break;
  }
  return { points };
}

// 心拍（Edge は2秒ごと・1日約4万件、2026-12-12 実測）や1分ごとの歩数は件数が多いので、
// 200件を超える種類は [開始時刻(UTC), 値] の短い形にする。元の形も1件だけ見本で残す
const payloadOf = (p) => p[Object.keys(p).find((k) => k !== 'dataSource' && k !== 'name')] || {};
function shortRow(p) {
  const v = payloadOf(p);
  const time = v.sampleTime?.physicalTime ?? v.interval?.startTime ?? null;
  const rest = Object.fromEntries(Object.entries(v).filter(([k]) => k !== 'sampleTime' && k !== 'interval'));
  const keys = Object.keys(rest);
  const val = keys.length === 1 && typeof rest[keys[0]] !== 'object' ? Number(rest[keys[0]]) : rest;
  return v.interval?.endTime ? [time, val, v.interval.endTime] : [time, val];
}
const hrRow = (p) => [p.heartRate?.sampleTime?.physicalTime ?? null, Number(p.heartRate?.beatsPerMinute)];
function compact(path, points) {
  if (points.length < 200) return { points };
  return { format: '[開始時刻(UTC), 値, 終了時刻(区間のとき)]', sample: points[0], rows: points.map(shortRow) };
}

// 画面（LIFE QUEST の「体」）が読む日ごとの要約。スマホでも軽いよう、1日数KBに収める
const rowsOf = (d) => d?.rows || (d?.points || []).map(shortRow);
const num = (v) => (typeof v === 'number' ? v : Number(v));
function sumRows(d) {
  let t = 0;
  for (const r of rowsOf(d)) { const v = typeof r[1] === 'object' ? firstNum(r[1]) : r[1]; if (Number.isFinite(v)) t += v; }
  return t;
}
function firstNum(o) {
  if (o == null) return NaN;
  if (typeof o !== 'object') return num(o);
  for (const k of Object.keys(o)) { const v = firstNum(o[k]); if (Number.isFinite(v)) return v; }
  return NaN;
}
const minutesOf = (d) => rowsOf(d).reduce((t, r) => t + (r[2] ? (Date.parse(r[2]) - Date.parse(r[0])) / 60000 : 0), 0);
// 1日のまとめ（安静時心拍・HRV・血中酸素など）と睡眠は、時刻などを除いた中身をそのまま残す
const plain = (d) => (d?.points || []).map((p) => payloadOf(p));

export function summarize(day, data) {
  const hr = rowsOf(data['heart-rate']).map((r) => [Date.parse(r[0]), num(r[1])]).filter((r) => Number.isFinite(r[0]) && r[1] > 0);
  const bpm = hr.map((r) => r[1]);
  // 5分ごとの平均（日本時間の0:00〜24:00、288区切り）。グラフ用
  const start = Date.parse(`${day}T00:00:00+09:00`);
  const buckets = Array.from({ length: 288 }, () => [0, 0]);
  for (const [t, v] of hr) { const i = Math.floor((t - start) / 300000); if (i >= 0 && i < 288) { buckets[i][0] += v; buckets[i][1] += 1; } }
  const count = (k) => (data[k]?.rows || data[k]?.points || []).length;
  return {
    date: day,
    heartRate: bpm.length ? { count: bpm.length, min: Math.min(...bpm), max: Math.max(...bpm), avg: Math.round(bpm.reduce((a, c) => a + c, 0) / bpm.length) } : null,
    hr5: buckets.map(([s, n]) => (n ? Math.round(s / n) : null)),
    steps: Math.round(sumRows(data.steps)),
    distanceKm: Math.round(sumRows(data.distance) / 1e4) / 100,
    activeMinutes: count('active-minutes'),
    activeZoneMinutes: count('active-zone-minutes'),
    sedentaryMinutes: Math.round(minutesOf(data['sedentary-period'])),
    daily: Object.fromEntries(TYPES.filter(([, , k]) => k === 'daily').map(([p]) => [p, plain(data[p])]).filter(([, v]) => v.length)),
    samples: Object.fromEntries(['heart-rate-variability', 'oxygen-saturation', 'respiratory-rate-sleep-summary', 'vo2-max'].map((p) => [p, plain(data[p]).slice(0, 300)]).filter(([, v]) => v.length)),
    sleep: plain(data.sleep),
    exercise: plain(data.exercise).map((e) => ({ ...e, samples: undefined })),
    counts: Object.fromEntries(TYPES.map(([p]) => [p, data[p]?.error ? 'error' : count(p)])),
    fetchedAt: new Date().toISOString(),
  };
}


// 1日分を全種類取りに行く。data（生データ）と summary（画面用の要約）を返す
export async function fetchDay(token, day, only = null) {
  const data = {};
  await Promise.all(TYPES.filter(([p]) => !only || only.includes(p)).map(async ([path, name, kind]) => {
    const r = await fetchType(token, path, name, kind, day);
    data[path] = r.error ? { error: r.error } : compact(path, r.points);
  }));
  return { data, summary: summarize(day, data) };
}
