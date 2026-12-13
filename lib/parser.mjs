// 入力欄の文章を「記録」に振り分ける。決まった書き方はここで即時に処理し、
// 読めなかったもの（辞書にない食品・自由な文章）は ai.mjs が後から補う。

const num = (s) => Number(String(s).normalize('NFKC').replace(/,/g, ''));

const MEALS = { 朝: '朝食', 朝食: '朝食', 朝ごはん: '朝食', 昼: '昼食', 昼食: '昼食', ランチ: '昼食', 昼ごはん: '昼食', 夜: '夕食', 夕食: '夕食', 晩: '夕食', 晩ごはん: '夕食', 夜ごはん: '夕食', ディナー: '夕食', 間食: '間食', おやつ: '間食', 補食: '間食' };
const MEAL_RE = new RegExp(`^(${Object.keys(MEALS).sort((a, b) => b.length - a.length).join('|')})[\\s:：、]*`);
const UNIT_RE = '(g|ｇ|グラム|個|本|杯|枚|パック|貫|玉|皿|缶|丁|切れ|人前|袋|スクープ|かけ|大さじ|小さじ|さじ|ml)';
const CHORES = ['掃除', '片付け', '片づけ', '洗濯', '作り置き', '買い出し', '皿洗い', '整理'];

// strict: 品名がほぼそのまま一致するときだけ当てる（「ポケモンパン」を「パン」にしない）
function findByName(list, text, strict = false) {
  let best = null;
  for (const item of list) {
    for (const n of [item.name, ...(item.aliases || [])]) {
      const ok = strict ? (text === n || (n.length >= 2 && text.includes(n) && text.length <= n.length + 2)) : text.includes(n);
      if (ok && (!best || n.length > best.len)) best = { item, len: n.length, name: n };
    }
  }
  return best;
}

function nutrition(food, grams) {
  const r = grams / 100;
  const round = (v) => Math.round(v * r * 10) / 10;
  return { kcal: Math.round(food.kcal * r), p: round(food.p), f: round(food.f), c: round(food.c) };
}

// 「鶏むね100g」「卵2個」「バナナ」を1品にする
export function parseFoodItem(raw, dict) {
  const s = raw.trim();
  if (!s) return null;
  const m = s.match(new RegExp(`^(.+?)\\s*([0-9０-９.,．]+)\\s*${UNIT_RE}?$`));
  const label = m ? m[1].trim() : s;
  const qty = m ? num(m[2]) : 1;
  const unit = m ? (m[3] || 'g') : '単位';
  const hit = findByName(dict.foods, label, true);
  if (!hit) return { label, qty, unit, grams: null, known: false };
  const food = hit.item;
  const isGram = /^(g|ｇ|グラム|ml)$/.test(unit);
  const grams = isGram ? qty : qty * (food.unit || 100);
  return { label, food: food.name, qty, unit, grams: Math.round(grams), known: true, ...nutrition(food, grams) };
}

function splitItems(s) {
  return s.split(/[、,，\s]+|と(?=[^\d])/).map((x) => x.trim()).filter(Boolean);
}

function hm(h, m) { return num(h) + (m ? num(m) / 60 : 0); }

// 1行 → 記録（または命令）
export function parseLine(line, dict) {
  const s = line.normalize('NFKC').trim().replace(/\s+/g, ' ');
  if (!s) return null;
  let m;

  if ((m = s.match(/^登録\s*(.+?)\s*[=＝]\s*(.+)$/))) return { cmd: 'preset', name: m[1], text: m[2] };
  if ((m = s.match(/^メイン(?:クエスト)?\s*(体|知|暮|生活)?\s*[:：]\s*(.+)$/))) {
    const stat = { 体: 'body', 知: 'mind', 暮: 'life', 生活: 'life' }[m[1]] || 'life';
    return { cmd: 'main', title: m[2], stat };
  }
  if (/^(メイン)?\s*(完了|クリア|達成)$/.test(s)) return { cmd: 'mainDone' };

  if (dict.presets[s]) return { cmd: 'expand', text: dict.presets[s] };

  if (/^(振り返り|日記|学び|気づき|メモ|反省|感謝|気持ち)\s*[:：]/.test(s)) {
    const [kind, ...rest] = s.split(/[:：]/);
    return { kind: 'reflection', stat: 'mind', data: { tag: kind.trim(), text: rest.join(':').trim() } };
  }

  const out = [];
  if ((m = s.match(/体重\s*([0-9０-９.．]+)/))) {
    const d = { weight: num(m[1]) };
    const bf = s.match(/体脂肪(?:率)?\s*([0-9０-９.．]+)/);
    if (bf) d.bodyFat = num(bf[1]);
    out.push({ kind: 'weight', stat: 'body', data: d });
  }
  if ((m = s.match(/(?:就寝|寝た)\s*(\d{1,2})(?:[:：時](\d{1,2})?)?.*?(?:起床|起きた)\s*(\d{1,2})(?:[:：時](\d{1,2})?)?/))) {
    let h = hm(m[3], m[4]) - hm(m[1], m[2]);
    if (h <= 0) h += 24;
    const asleep = s.match(/睡眠\s*([0-9０-９.．]+)\s*時間/); if (asleep) h = num(asleep[1]);
    out.push({ kind: 'sleep', stat: 'body', data: { hours: Math.round(h * 10) / 10, bed: `${m[1]}:${(m[2] || '0').padStart(2, '0')}`, wake: `${m[3]}:${(m[4] || '0').padStart(2, '0')}` } });
  } else if ((m = s.match(/(?:睡眠|寝た)\s*([0-9０-９.．]+)\s*(?:時間|h|H)/))) {
    out.push({ kind: 'sleep', stat: 'body', data: { hours: num(m[1]) } });
  }
  if ((m = s.match(/(?:気分|エネルギー|体感)\s*([1-5１-５])/))) out.push({ kind: 'mood', stat: 'body', data: { mood: num(m[1]) } });
  if ((m = s.match(/歩数\s*([0-9０-９,，]+)|([0-9０-９,，]{3,})\s*歩/))) out.push({ kind: 'steps', stat: 'body', data: { steps: num(m[1] || m[2]) } });
  if (out.length) return out;

  // ── TWC の習慣 ──
  if ((m = s.match(/(?:断食|ファスティング)\s*(?:(\d+(?:\.\d+)?)\s*時間)?/)) && !/タンパク質|たんぱく質|プロテイン/.test(s)) {
    return { kind: 'fast', stat: 'mind', data: { hours: m[1] ? num(m[1]) : 24, label: s } };
  }
  if (/タンパク質ファスティング|たんぱく質ファスティング|プロテインファスティング/.test(s)) return { kind: 'fast', stat: 'body', data: { hours: 0, protein: true, label: s } };
  if (/^(白湯|塩水|塩\s*[0-9]|塩ひとつまみ|エレクトロライト)/.test(s) || /^(水|お湯|湯)(に|と|\s)*塩/.test(s) || (/塩\s*[0-9.]+\s*g/.test(s) && !MEAL_RE.test(s))) {
    const g = s.match(/([0-9.]+)\s*g/);
    const times = s.match(/(\d+)\s*回/);
    const n = times ? num(times[1]) : 1;
    return { kind: 'salt', stat: 'body', data: { g: g ? num(g[1]) : 3 * n, times: n, label: s } };
  }
  if (/冷水シャワー|コールドシャワー|朝散歩|朝の散歩|朝ウォーク|朝の億劫|億劫なこと|朝イチ/.test(s)) return { kind: 'morning', stat: 'body', data: { label: s } };
  if ((m = s.match(/^(瞑想|坐禅|座禅|呼吸法|呼吸ワーク|呼吸数|4-7-8|478)/))) {
    const mins = s.match(/(\d+)\s*分/);
    const rate = s.match(/呼吸数\s*(\d+(?:\.\d+)?)|(\d+(?:\.\d+)?)\s*回\s*\/?\s*分/);
    const type = /瞑想|坐禅|座禅/.test(m[1]) ? 'meditate' : 'breath';
    return { kind: 'breath', stat: 'mind', data: { type, minutes: mins ? num(mins[1]) : (rate ? 1 : 5), rate: rate ? num(rate[1] || rate[2]) : null, label: s } };
  }
  if (/照明を落と|ろうそく|ロウソク|スマホを(離|遠ざけ|別室|玄関)|デジタルデトックス|スクリーンタイム|夜の引き算/.test(s)) {
    const h = s.match(/スクリーンタイム\s*([0-9.]+)\s*時間/); const mm = s.match(/スクリーンタイム.*?(\d+)\s*分/);
    return { kind: 'night', stat: 'life', data: { label: s, screenMin: h ? Math.round(num(h[1]) * 60) : (mm ? num(mm[1]) : null) } };
  }
  if (/美術館|芸術|アート|展示|ギャラリー|鑑賞/.test(s)) return { kind: 'art', stat: 'mind', data: { label: s } };

  if (/^支出なし|^お金使ってない|^出費なし/.test(s)) return { kind: 'expense', stat: 'life', data: { label: '支出なし', yen: 0 } };
  if ((m = s.match(/^(?:支出|買い物|出費)?\s*(.*?)\s*([0-9０-９,，]+)\s*円/))) {
    return { kind: 'expense', stat: 'life', data: { label: m[1].trim() || '支出', yen: num(m[2]) } };
  }

  if (/^(読書|本|読んだ)/.test(s)) {
    const pages = s.match(/(\d+)\s*(?:ページ|p|P|頁)/);
    const mins = s.match(/(\d+)\s*分/);
    const title = s.match(/[『「](.+?)[』」]/);
    return { kind: 'reading', stat: 'mind', data: { pages: pages ? num(pages[1]) : 0, minutes: mins ? num(mins[1]) : 0, title: title ? title[1] : '' } };
  }

  const chore = CHORES.find((c) => s.includes(c));
  if (chore && !MEAL_RE.test(s)) return { kind: 'chore', stat: 'life', data: { label: s } };

  const isMeal = MEAL_RE.test(s) || /自炊/.test(s);
  const ex = isMeal ? null : findByName(dict.exercises, s);
  if (ex) {
    const e = ex.item;
    const kg = s.match(/([0-9.]+)\s*kg/i);
    const reps = s.match(/(\d+)\s*回/);
    const sets = s.match(/[×xX＊*]\s*(\d+)|(\d+)\s*セット/);
    const mins = s.match(/(\d+)\s*分/);
    const km = s.match(/([0-9.]+)\s*km/i);
    const d = { name: e.name, part: e.part, tag: e.tag || null, kg: kg ? num(kg[1]) : null, reps: reps ? num(reps[1]) : null, sets: sets ? num(sets[1] || sets[2]) : (reps ? 1 : null), minutes: mins ? num(mins[1]) : null, km: km ? num(km[1]) : null };
    return { kind: 'workout', stat: 'body', data: d };
  }

  const cooked = /自炊/.test(s);
  // 「自炊（圧力）」のように、調理法をかっこで添えられる
  const how = (s.match(/自炊[（(]([^）)]{1,12})[）)]/) || [])[1] || '';
  const cookLabel = how ? `自炊（${how}）` : '自炊';
  const s2 = s.replace(/自炊[（(][^）)]{1,12}[）)]/g, ' ').replace(/自炊(した)?/g, ' ').trim();
  const meal = s2.match(MEAL_RE);
  const body = (meal ? s2.slice(meal[0].length) : s2).trim();
  if (cooked && !body) return { kind: 'cooking', stat: 'life', data: { label: cookLabel, ...(how ? { how } : {}) } };
  const items = splitItems(body).map((x) => parseFoodItem(x, dict)).filter(Boolean);
  const anyKnown = items.some((i) => i.known);
  // 「朝からYouTube…」のような文は食事にしない（助詞・動詞を含む長い文で、知っている食品が無い）
  const sentence = /(から|まで|ので|けど|して|した|する|です|ます|ながら|で目|を見|が |に行)/.test(body) || (body.length > 14 && !/\d/.test(body));
  if (!anyKnown && sentence) return { kind: 'note', stat: 'mind', data: { text: s }, needsAi: true };
  if (meal || anyKnown) {
    const res = [{ kind: 'food', stat: 'body', data: { meal: meal ? MEALS[meal[1]] : mealByTime(), items, cooked, ...(how ? { how } : {}) } }];
    if (cooked) res.push({ kind: 'cooking', stat: 'life', data: { label: cookLabel, ...(how ? { how } : {}) } });
    return res;
  }

  return { kind: 'note', stat: 'mind', data: { text: s }, needsAi: true };
}

function mealByTime() {
  const h = Number(new Date().toLocaleString('en-US', { hour: 'numeric', hour12: false, timeZone: 'Asia/Tokyo' }));
  if (h < 10) return '朝食';
  if (h < 15) return '昼食';
  if (h < 18) return '間食';
  return '夕食';
}

export function parseText(text, dict, depth = 0) {
  const results = [];
  for (const line of String(text).split(/\n|。|／/)) {
    const r = parseLine(line, dict);
    if (!r) continue;
    if (r.cmd === 'expand' && depth < 2) results.push(...parseText(r.text, dict, depth + 1).map((x) => ({ ...x, raw: x.raw || line.trim() })));
    else for (const x of [].concat(r)) results.push({ ...x, raw: line.trim() });
  }
  return results;
}

export { nutrition, findByName };
