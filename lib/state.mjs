// 画面に出す「状態」をまとめる。Macのサーバー・iPhoneの中・GitHub Actions のどこからでも使えるよう、
// ファイルやネットワークに触らない純粋な関数だけを置く。
import { computeAll, weekStart } from './engine.mjs';

export function todayLocal(dayStartHour = 4, now = new Date()) {
  const shifted = new Date(now.getTime() - dayStartHour * 3600 * 1000);
  return shifted.toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });
}

export function addDays(date, n) {
  const d = new Date(`${date}T12:00:00+09:00`);
  d.setDate(d.getDate() + n);
  return d.toLocaleDateString('sv-SE', { timeZone: 'Asia/Tokyo' });
}

export function shiftMonths(date, n) {
  const [y, m, d] = date.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
  t.setUTCDate(Math.min(d, last));
  return t.toISOString().slice(0, 10);
}

export function emptyDay(date) {
  return { date, entries: [], main: null, review: null, photos: [] };
}

export function mergeConfig(base, user = {}) {
  return { ...base, ...user, targets: { ...base.targets, ...(user.targets || {}) } };
}

export function mergeByName(seed, mine = []) {
  const map = new Map();
  for (const x of seed) map.set(x.name, x);
  for (const x of mine) map.set(x.name, { ...map.get(x.name), ...x });
  return [...map.values()];
}

const RUN_LIMIT_MS = 10 * 60 * 1000;
const running = (job, date) => job?.date === date && job?.state === 'running' && Date.now() - Date.parse(job.at) < RUN_LIMIT_MS;

// days: 日付→その日の記録 の Map か配列。jobs は朝・夜・提案の実行記録。
export function buildState({ days, cfg, view: viewIn, presets = [], jobs = {}, ai = { enabled: true, pending: 0, lastError: null } }) {
  const list = Array.isArray(days) ? days : [...days.values()];
  const byDate = new Map(list.map((d) => [d.date, d]));
  const getDay = (d) => byDate.get(d) || emptyDay(d);
  const today = todayLocal(cfg.dayStartHour);
  const view = /^\d{4}-\d{2}-\d{2}$/.test(viewIn || '') ? viewIn : today;
  const all = computeAll(list.filter((d) => d.date <= today || d.entries?.length), cfg, today);
  const r = all.results.get(view) || computeAll([getDay(view)], cfg, view).results.get(view);
  const ws = weekStart(view);
  const week = all.weeks.get(ws) || { weekStart: ws, boss: null, count: 0, defeatedOn: null };
  const month = all.months.get(view.slice(0, 7)) || { month: view.slice(0, 7), count: 0, defeatedOn: null };
  const yesterday = all.results.get(addDays(view, -1));
  const carry = yesterday?.main && !yesterday.main.done && !r.main ? yesterday.main : null;
  const weekDays = [];
  for (let i = 0; i < 7; i += 1) {
    const d = addDays(ws, i);
    const x = all.results.get(d);
    weekDays.push({ date: d, doneCount: x?.doneCount || 0, perfect: !!x?.perfect, hasData: !!x?.entries.length });
  }
  const vd = getDay(view);
  const td = getDay(today);
  const morningRunning = running(jobs.morning, view) && !vd.morning;
  const adviceRunning = running(jobs.advice, view);
  const waiting = r.entries.some((e) => e.pending) || (r.review?.requested && !r.review?.coach) || morningRunning || adviceRunning;
  return {
    today, date: view,
    character: all.character,
    stats: all.stats,
    day: r,
    targets: cfg.targets,
    hasScale: !!cfg.hasScale,
    week: { ...week, days: weekDays },
    program: { week: week.programWeek || 1, theme: week.boss?.theme || '', tip: week.boss?.tip || '' },
    saltTarget: cfg.saltTargetG || 10,
    eggTarget: cfg.eggTarget || 4,
    raid: { ...cfg.raid, ...month },
    achievements: all.achievements,
    timeline: all.timeline.slice(-400),
    carryMain: carry,
    loginClaimed: !!td.login,
    todayLogin: td.login || null,
    morning: vd.morning || null,
    advice: vd.advice || null,
    morningRunning,
    adviceRunning,
    schedule: { morning: cfg.morningTime, night: cfg.nightTime },
    ai: { ...ai, waiting },
    presets,
    album: all.timeline.filter((x) => x.photo).slice(-90).reverse().map((x) => ({ date: x.date, photo: x.photo, count: x.photoCount })),
    onThisDay: [['1週間前', addDays(view, -7)], ['1か月前', shiftMonths(view, -1)], ['3か月前', shiftMonths(view, -3)], ['1年前', shiftMonths(view, -12)]]
      .map(([label, d]) => { const x = all.results.get(d); return x && (x.photos.length || x.review?.text) ? { label, date: d, photo: x.photos[0]?.id || null, text: (x.review?.text || '').slice(0, 120) } : null; })
      .filter(Boolean),
  };
}

// AIコーチに渡す1日のまとめ
export function reviewSummary(state) {
  const d = state.day;
  const m = d.metrics;
  return [
    `日付: ${d.date}`,
    `デイリー達成: ${d.doneCount}/${d.dailies.length}（${d.dailies.filter((q) => q.done).map((q) => q.title).join('、') || 'なし'}）`,
    `未達成: ${d.dailies.filter((q) => !q.done).map((q) => `${q.title}(${q.label})`).join('、') || 'なし'}`,
    `食事: ${m.meals}回 糖質${m.c}g 脂質${m.f}g たんぱく質${m.p}g 卵${m.eggs}個 / 水と塩: 塩${m.saltG}g（目標${state.saltTarget}g）${m.saltTimes}回`,
    `朝の小さな負荷: ${m.mornings ? 'できた' : 'まだ'} / 呼吸・瞑想: ${m.breathMin + m.meditateMin}分${m.breathRate ? ` 呼吸数${m.breathRate}回/分` : ''} / 夜の引き算: ${m.nights ? 'できた' : 'まだ'}${m.screenMin != null ? ` スクリーンタイム${m.screenMin}分` : ''}`,
    `断食: ${m.fasts ? 'した' : 'なし'} / HIIT ${m.hiit}回 / 発汗有酸素 ${m.sweat}回 / ヨガ ${m.yoga}回 / 芸術 ${m.arts}回`,
    `TWCプログラム: 第${state.program.week}週「${state.program.theme}」`,
    `人生の目的: ${state.character.purpose} / 今日のエネルギー: ${d.energy ?? '未計算'}（体感${d.energyParts?.find((p) => p.key === 'feel')?.v ?? '-'}・睡眠${d.energyParts?.find((p) => p.key === 'sleep')?.v ?? '-'}・TWCの実践${d.energyParts?.find((p) => p.key === 'practice')?.v ?? '-'}）`,
    `睡眠: ${m.sleep ?? '未記録'}時間 / 体感エネルギー: ${m.mood ?? '未記録'}/5`,
    `運動: ${m.workouts.map((w) => w.name).join('、') || 'なし'} / 歩数 ${m.steps}（目安 ${d.stepsTarget}）`,
    `読書: ${m.pages}ページ ${m.minutes}分 / 支出: ${m.yen}円 / 自炊: ${m.cooks}回`,
    `メインクエスト: ${d.main ? `${d.main.title}（${d.main.done ? '達成' : '未達成'}）` : 'なし'}`,
    `記録: ${d.entries.map((e) => e.raw).join(' / ')}`,
    `本人の日報: ひとこと「${d.review?.hitokoto || ''}」 / 体現した原則: ${(d.review?.values || []).join('、') || 'なし'} / 内省・学び: ${d.review?.text || '（なし）'} / 明日やること: ${(d.review?.tomorrow || []).join('、') || 'なし'}`,
    `連続パーフェクト: ${state.character.streak}日 / 今週のボス: ${state.week.boss?.name}（${state.week.count}/${state.week.boss?.target}）`,
  ].join('\n');
}

// 朝の参謀に渡す状況。getState(date) は buildState を返す関数
export function morningContext(date, getState) {
  const st = getState(date);
  const y = getState(addDays(date, -1)).day;
  const done = y.dailies.filter((q) => q.done).map((q) => q.title);
  const miss = y.dailies.filter((q) => !q.done).map((q) => `${q.title}(${q.label})`);
  const w = st.week;
  return [
    `今日: ${date}`,
    `キャラクター: Lv${st.character.level} 連続パーフェクト${st.character.streak}日`,
    `ステータス: ${Object.values(st.stats).map((s) => `${s.name}Lv${s.lv}`).join(' / ')}`,
    `人生の目的: ${st.character.purpose}（エネルギー80以上がハイエネルギー）`,
    `今日のエネルギー: ${st.day.energy ?? '未記録（睡眠・体感の記録前）'} / 昨日のエネルギー: ${y.energy ?? '未記録'}（体感${y.energyParts?.find((p) => p.key === 'feel')?.v ?? '-'}・睡眠${y.energyParts?.find((p) => p.key === 'sleep')?.v ?? '-'}・TWCの実践${y.energyParts?.find((p) => p.key === 'practice')?.v ?? '-'}） / ハイエネルギー連続${st.character.energyStreak}日`,
    `昨日の達成: ${done.join('、') || 'なし'}`,
    `昨日の未達成: ${miss.join('、') || 'なし'}`,
    `昨日の食事: ${y.metrics.meals}回 糖質${y.metrics.c}g / 睡眠${y.metrics.sleep ?? '未記録'}時間`,
    `昨日の水と塩: ${y.metrics.saltG}g（目標${st.saltTarget}g） / 卵 ${y.metrics.eggs}個 / 歩数 ${y.metrics.steps}（目安 ${y.stepsTarget}）`,
    `昨日の日報: ${y.review?.text || 'なし'}`,
    `昨日のコーチの「明日の一手」: ${(y.review?.coach || '').split('\n').find((l) => l.startsWith('明日の一手')) || 'なし'}`,
    `持ち越しのメインクエスト: ${st.carryMain?.title || 'なし'}`,
    `TWCプログラム: 第${st.program.week}週「${st.program.theme}」 今週やること: ${st.program.tip}`,
    `今週のボス: ${w.boss?.name}（${w.count}/${w.boss?.target}${w.boss?.unit}、${w.defeatedOn ? '撃破済み' : `あと${w.boss.target - w.count}`}）`,
    `デイリーの一覧: ${st.day.dailies.map((q) => q.title).join('、')}`,
  ].join('\n');
}

// 書かれた内容の読み取り結果（保存しない）
export function previewLines(parsed) {
  const KIND = { food: '食事', workout: '運動', sleep: '睡眠', weight: '体重', mood: '気分', steps: '歩数', reading: '読書', reflection: '日報', expense: 'お金', cooking: '自炊', chore: '暮らし', salt: '水と塩', morning: '朝の負荷', breath: '呼吸・瞑想', night: '夜の引き算', fast: '断食', art: '芸術', note: '読み取れない' };
  return parsed.map((p) => {
    if (p.cmd === 'preset') return { ok: true, kind: '登録', text: `「${p.name}」として登録する` };
    if (p.cmd === 'main') return { ok: true, kind: 'メイン', text: `メインクエスト「${p.title}」を受ける` };
    if (p.cmd === 'mainDone') return { ok: true, kind: 'メイン', text: 'メインクエストを達成にする' };
    const d = p.data || {};
    let t = '';
    switch (p.kind) {
      case 'food': t = `${d.meal}　${d.items.map((i) => (i.known ? `${i.label} ${i.grams}g・${i.kcal}kcal・糖質${i.c}g` : `${i.label}（辞書にない→あとで推定）`)).join(' ／ ')}`; break;
      case 'workout': t = `${d.name}${d.kg ? ` ${d.kg}kg` : ''}${d.reps ? ` ${d.reps}回` : ''}${d.sets ? ` ×${d.sets}セット` : ''}${d.minutes ? ` ${d.minutes}分` : ''}（${d.part}）`; break;
      case 'sleep': t = `${d.hours}時間${d.bed ? `（${d.bed}〜${d.wake}）` : ''}`; break;
      case 'mood': t = `${d.mood} / 5`; break;
      case 'steps': t = `${d.steps.toLocaleString()}歩`; break;
      case 'reading': t = `${d.title ? `『${d.title}』` : ''}${d.pages ? `${d.pages}ページ` : ''}${d.minutes ? ` ${d.minutes}分` : ''}`; break;
      case 'reflection': t = d.text; break;
      case 'expense': t = d.yen ? `${d.label} ${d.yen.toLocaleString()}円` : '支出なし'; break;
      case 'salt': t = `塩 ${d.g}g`; break;
      case 'breath': t = `${d.type === 'meditate' ? '瞑想' : '呼吸法'} ${d.minutes || ''}分${d.rate ? `・呼吸数${d.rate}` : ''}`; break;
      case 'fast': t = d.protein ? 'タンパク質ファスティング' : `断食 ${d.hours}時間`; break;
      case 'cooking': t = d.how ? `自炊した（${d.how}）` : '自炊した'; break;
      case 'morning': case 'night': case 'art': case 'chore': t = d.label; break;
      case 'weight': t = `${d.weight}kg`; break;
      default: t = 'あとで中身を見て振り分けます'; break;
    }
    return { ok: p.kind !== 'note', kind: KIND[p.kind] || p.kind, text: t };
  });
}

// ログインボーナスの抽選。いちばん低いステータスに入りやすい
export function rollReward(stats, guaranteed) {
  const r = Math.random();
  let rarity = r < 0.01 ? 'legend' : r < 0.1 ? 'epic' : r < 0.4 ? 'rare' : 'common';
  if (guaranteed && (rarity === 'common' || rarity === 'rare')) rarity = 'epic';
  const xp = { common: 10, rare: 25, epic: 50, legend: 100 }[rarity];
  const keys = ['body', 'mind', 'life'];
  const weights = keys.map((k) => 1 / (stats[k].total + 50));
  let pick = Math.random() * weights.reduce((a, b) => a + b, 0);
  let stat = keys[0];
  for (let i = 0; i < keys.length; i += 1) { pick -= weights[i]; if (pick <= 0) { stat = keys[i]; break; } }
  return { rarity, xp, stat };
}
