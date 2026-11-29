// 仮の値で記録した商品を、アプリ内で正しい値に確認する処理の、通信以外の部分（純粋関数のみ）
import { normalize } from './suggest.js';
import { isProvisional, findCurated, GRAM_OPTIONS } from './model.js';

export const verifyKey = (name, seller) => `${normalize(name)}|${normalize(seller)}`;

/** 正しい値の登録待ち: 仮の値（AI 推定・栄養なし）で記録し、まだ確認済みデータがない商品 */
export function pendingProducts(entries, savedItems, curated) {
  const provisionalKeys = new Set((savedItems || []).filter(isProvisional).map((it) => it.key));
  const map = new Map();
  for (const e of entries || []) {
    if (e.type !== 'product' || e.itemSource === 'curated') continue;
    const provisional = e.status === 'nutrition-missing' || e.itemSource === 'ai' || e.itemSource === 'reverify' || provisionalKeys.has(e.itemKey);
    if (!provisional || findCurated(curated, e.product)) continue;
    const k = verifyKey(e.product, e.seller);
    const cur = map.get(k) || { key: k, name: e.product, seller: e.seller || '', count: 0, last: '' };
    cur.count++;
    if (e.date > cur.last) cur.last = e.date;
    map.set(k, cur);
  }
  return [...map.values()].sort((a, b) => b.count - a.count || b.last.localeCompare(a.last));
}

export function buildVerifyPrompt(name, seller, url) {
  return [
    'あなたは食品の栄養成分表示を確認するアシスタントです。' + (url ? '指定の商品ページを読み、' : 'Google 検索と URL の読み取りを使い、') + '次の市販品のパッケージ表示の値を確認してください。',
    '利用者はドイツ・ドルトムント在住で、主に Rewe、GoAsia（アジア食材店）、Lidl で買い物をします。',
    `商品名: ${name}`,
    `販売者名: ${seller || '（なし）'}`,
    url ? `商品ページ: ${url}（このページの表示を最優先にしてください）` : '',
    '規則:',
    '1. 値は、メーカー公式・小売店の商品ページ・Open Food Facts など、栄養成分表示が書かれたページで実際に確認したものだけを書く。記憶や一般的な値で埋めない。確認できなければ found を false にする。',
    '2. 栄養成分表示の値は、ページに書かれている単位のまま書く（換算しない）。100 g（100 ml）あたりの表示なら basis を "100g"、1 食・1 枚などあたりの表示なら basis を "serving" にし、basisGrams にその 1 食の重さ g を書く（例: 「1食（80g）当たり」→ basis "serving"、basisGrams 80）。',
    '3. state は、栄養成分表示の値がどの状態のものか: 乾麺・乾燥品など調理前なら "dry"、ゆでた後・調理後なら "cooked"、そのまま食べる商品なら "as_sold"。',
    '4. servingUnit は 1 回に食べる・飲むときの数え方（食, 人前, 枚, 袋, 個, 本, カップ, パック, 缶, 切れ, 玉, 杯）。servingGrams はその 1 つの重さ g（飲み物は ml）で、パッケージ全体ではない。ページに「1食（80g）」「1枚 = 50g」「3人分」などの表示があれば必ずそれを使い、servingSource を "label" にする。表示がない場合だけ一般的な重さを入れて "estimate" にする。',
    '5. servingState は servingGrams の状態（dry / cooked / as_sold）。栄養成分表示と同じ状態の重さにする（乾麺の値なら乾麺の重さ。ゆで上がりの重さにしない）。',
    '6. packageGrams はパッケージ全体の内容量 g（ml）。商品名やページに「150g」などとあれば必ず入れる（不明なら 0）。',
    '7. sourceUrl には値を確認したページの URL を書く。',
    '出力は次の形の JSON だけにしてください（説明文・コードブロックは不要）:',
    '{"found":true,"name":"パッケージの商品名","maker":"メーカー","state":"dry","basis":"serving","basisGrams":80,"kcal":0,"protein":0,"fat":0,"carbs":0,"fiber":0,"salt":0,"servingUnit":"食","servingGrams":80,"servingSource":"label","servingState":"dry","packageGrams":240,"sourceUrl":"https://..."}',
  ].filter(Boolean).join('\n');
}

/** 商品名に含まれる内容量（「… 150g」「4 x 25 g」「1,5 l」など）。なければ 0 */
export function packFromName(name) {
  const t = String(name || '').replace(/(\d),(\d)/g, '$1.$2');
  let m = t.match(/(\d+)\s*[x×]\s*(\d+(?:\.\d+)?)\s*(g|ml)\b/i);
  if (m) return Math.round(Number(m[1]) * Number(m[2]));
  m = t.match(/(\d+(?:\.\d+)?)\s*(kg|g|ml|l)\b(?!\s*(?:あたり|当たり))/i);
  if (!m) return 0;
  const n = Number(m[1]);
  return Math.round(/^(kg|l)$/i.test(m[2]) ? n * 1000 : n);
}

const STATES = { dry: '調理前', cooked: '調理後', as_sold: 'そのまま' };
export const stateLabel = (s) => STATES[s] || '';

/**
 * AI の応答を、100 g あたりの値と 1 回分の量にそろえる（換算はアプリ側で行う）。
 * 栄養成分表示が 1 食あたりなら、その 1 食を 1 回分の量にする。
 */
export function normalizeVerify(ai) {
  if (!ai || ai.found === false || num(ai.kcal) == null) return ai;
  const out = { ...ai, printed: null };
  if (!(num(ai.packageGrams) > 0)) out.packageGrams = packFromName(ai.name);
  const bg = num(ai.basisGrams) || 0;
  if (ai.basis === 'serving') {
    if (!(bg > 0)) return { ...out, basisError: true };
    const f = 100 / bg;
    out.printed = { grams: bg, kcal: num(ai.kcal), unit: ai.servingUnit || '食' };
    for (const k of ['kcal', 'protein', 'fat', 'carbs', 'fiber', 'salt']) if (num(ai[k]) != null) out[k] = Math.round(num(ai[k]) * f * 100) / 100;
    if (ai.servingSource !== 'label' || !(num(ai.servingGrams) > 0) || ai.servingState !== ai.state) {
      Object.assign(out, { servingGrams: bg, servingUnit: ai.servingUnit && ai.servingUnit !== 'g' ? ai.servingUnit : '食', servingSource: 'label', servingState: ai.state });
    }
  }
  return out;
}

/** 1 回分の量の問題点（自動登録しない理由） */
export function servingProblems(v) {
  const out = [];
  if (!v) return out;
  if (v.basisError) out.push('栄養成分表示の基準の重さが分かりません');
  if (v.servingSource !== 'label' && !(num(v.packageGrams) > 0)) out.push('1 回分の量も内容量もページで確認できませんでした');
  if (v.state && v.servingState && v.state !== v.servingState) out.push(`栄養は${stateLabel(v.state)}、1 回分の量は${stateLabel(v.servingState)}の状態で書かれています`);
  if (num(v.packageGrams) > 0 && num(v.servingGrams) > num(v.packageGrams)) out.push('1 回分の量がパッケージ全体より多くなっています');
  return out;
}

/** 応答の文章から JSON を取り出す（検索ツールと JSON 出力の指定は併用できないため） */
export function parseVerify(text) {
  const s = String(text || '');
  const a = s.indexOf('{');
  const b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  try {
    const o = JSON.parse(s.slice(a, b + 1));
    return o && typeof o === 'object' ? o : null;
  } catch {
    return null;
  }
}

const num = (v) => (v == null || v === '' || Number.isNaN(Number(v)) ? null : Number(v));

/** Open Food Facts の商品 → 100 g あたりの値 */
export function offValues(p) {
  const n = p?.nutriments || {};
  let kcal = num(n['energy-kcal_100g']);
  if (kcal == null && num(n.energy_100g) != null) kcal = num(n.energy_100g) / 4.184;
  if (kcal == null) return null;
  const salt = num(n.salt_100g) ?? (num(n.sodium_100g) != null ? num(n.sodium_100g) * 2.5 : null);
  return {
    kcal, protein: num(n.proteins_100g), fat: num(n.fat_100g), carbs: num(n.carbohydrates_100g),
    fiber: num(n.fiber_100g) ?? 0, salt: salt ?? 0,
    name: p.product_name_de || p.product_name || p.product_name_en || p.product_name_ja || '',
    maker: p.brands || '', servingGrams: num(p.serving_quantity) || 0, packageGrams: num(p.product_quantity) || 0,
    url: p.code ? `https://world.openfoodfacts.org/product/${p.code}` : '',
  };
}

const isAlcohol = (name) => /bier|beer|pils|export|wein|wine|sekt|sake|ビール|酒|ワイン|ハイボール/i.test(name || '');

/** 値として成り立つか。問題点の配列（空なら問題なし） */
export function checkValues(v, name = '') {
  const out = [];
  if (!v || num(v.kcal) == null) return ['エネルギーの値がありません'];
  const [k, p, f, c] = [v.kcal, v.protein, v.fat, v.carbs].map((x) => num(x) ?? -1);
  if (p < 0 || f < 0 || c < 0) out.push('たんぱく質・脂質・炭水化物のいずれかがありません');
  if (k < 0 || k > 900) out.push('エネルギーが 100 g あたりとして不自然です');
  if (p + f + c + (num(v.fiber) || 0) + (num(v.salt) || 0) > 105) out.push('成分の合計が 100 g を超えています');
  const calc = 4 * Math.max(p, 0) + 9 * Math.max(f, 0) + 4 * Math.max(c, 0) + 2 * (num(v.fiber) || 0);
  if (!isAlcohol(name || v.name) && k > 20 && Math.abs(calc - k) / Math.max(k, calc) > 0.15) out.push('エネルギーとたんぱく質・脂質・炭水化物の値が食い違っています');
  return out;
}

/** 2 つの出典の値が一致するか（エネルギー ±5% または ±5 kcal、PFC ±10% または ±1 g） */
export function agree(a, b) {
  if (!a || !b) return false;
  const near = (x, y, rel, abs) => Math.abs(x - y) <= Math.max(abs, rel * Math.max(x, y));
  return near(a.kcal, b.kcal, 0.05, 5) && ['protein', 'fat', 'carbs'].every((k) => near(num(a[k]) || 0, num(b[k]) || 0, 0.1, 1));
}

/**
 * 判定
 * - auto: 自動で登録（Web で確認した値と Open Food Facts の値が一致、または本人が貼った商品ページを読めた）
 * - review: 本人の確認が必要（出典が 1 つだけ、値が食い違う、など）
 * - notfound: 確認できる出典がない
 */
export function judge({ ai, off, userUrl = '', urlRead = false, name = '' }) {
  const aiOk = ai && ai.found !== false && num(ai.kcal) != null;
  const aiProblems = aiOk ? [...checkValues(ai, name), ...servingProblems(ai)] : [];
  const offProblems = off ? checkValues(off, name) : [];
  if (!aiOk && !off) return { verdict: 'notfound', reasons: ['Web 上で栄養成分表示を確認できませんでした'] };
  if (aiOk && !aiProblems.length && userUrl && urlRead) return { verdict: 'auto', reasons: ['貼り付けた商品ページの表示を読み取りました'] };
  if (aiOk && off && !aiProblems.length && !offProblems.length && agree(ai, off)) return { verdict: 'auto', reasons: ['Web の表示と Open Food Facts の値が一致しました'] };
  const reasons = [];
  if (!aiOk) reasons.push('Web では確認できず、Open Food Facts の値だけです');
  else if (!off) reasons.push('確認できた出典が 1 つだけです');
  else if (!agree(ai, off)) reasons.push('Web の値と Open Food Facts の値が食い違っています');
  if (userUrl && !urlRead) reasons.push('貼り付けたページを読み取れませんでした');
  reasons.push(...aiProblems, ...offProblems.map((x) => `Open Food Facts: ${x}`));
  return { verdict: 'review', reasons: [...new Set(reasons)] };
}

const MULTIPLES = { 食: [1, 2, 3], 人前: [0.5, 1, 2], 袋: [0.5, 1, 2], 枚: [1, 2, 3], 個: [1, 2, 3], 本: [1, 2, 3], カップ: [1, 2], パック: [0.5, 1], 缶: [0.5, 1], 切れ: [1, 2], 玉: [1, 2], 杯: [1, 2] };
const fmt = (n) => (n === 0.5 ? '1/2' : String(n));
const g1 = (x) => Math.round(x * 10) / 10;

const PACK_UNITS = ['袋', 'パック', '箱', '缶', '本', '瓶', 'カップ', '枚'];

/**
 * 量の選択肢。
 * - 1 回分がページに書かれている: その単位の個数（例: 1食（80g）、2食）
 * - 書かれていないが内容量が分かる: 内容量の割合（例: 1/4袋（37.5g）〜 1袋（150g））。推定の 1 回分は「約」を付けて足す
 * - どちらも分からない: g
 */
export function servingOptions({ servingUnit, servingGrams, servingSource, packageGrams }) {
  const g = num(servingGrams) > 0 ? num(servingGrams) : 0;
  const unit = servingUnit && servingUnit !== 'g' ? servingUnit : '';
  const pack = num(packageGrams) > 0 ? num(packageGrams) : 0;
  const counts = (approx) => (MULTIPLES[unit] || [1, 2]).map((n) => ({ label: `${fmt(n)}${unit}（${approx}${g1(g * n)}g）`, f: g1(g * n) / 100 }));
  let options;
  if (g && unit && servingSource === 'label') options = counts('');
  else if (pack) {
    // 1 回分の単位がパッケージそのもの（1 袋 = 内容量）ならその単位、1 回分が小分けの袋なら「パッケージ」
    const pu = PACK_UNITS.includes(unit) && (!g || g >= pack * 0.9) ? unit : unit === '袋' ? 'パッケージ' : '袋';
    options = [[0.25, '1/4'], [1 / 3, '1/3'], [0.5, '1/2'], [1, '1']].map(([r, t]) => ({ label: `${t}${pu}（${g1(pack * r)}g）`, f: g1(pack * r) / 100 }));
    if (g && unit && g < pack * 0.4) options = [...counts('約'), ...options];
    return options;
  } else if (g && unit) options = counts('約');
  else options = GRAM_OPTIONS.map((o) => ({ ...o }));
  if (pack && (!g || pack >= g * 2.5) && !options.some((o) => Math.abs(o.f * 100 - pack) < 0.5)) options.push({ label: `パッケージ全部（${g1(pack)}g）`, f: g1(pack) / 100 });
  return options;
}

const r1 = (x) => Math.round((num(x) || 0) * 10) / 10;

/** 確認結果 → 確認済みデータ（data/products.json と同じ形式）。名前は記録に使った名前にする */
export function productFrom({ name, seller }, values, serving, meta) {
  const official = (values.name || '').trim();
  return {
    name, seller: seller || '',
    alt: official && normalize(official) !== normalize(name) ? [official] : [],
    per100: [Math.round(values.kcal), r1(values.protein), r1(values.fat), r1(values.carbs), r1(values.fiber), 0, r1(values.salt)],
    options: servingOptions({ ...(serving || {}), packageGrams: num(serving?.packageGrams) || num(values.packageGrams) || packFromName(values.name) || packFromName(name) }),
    url: meta.url || '', checked: meta.checked, verifiedBy: meta.verifiedBy, source: meta.source,
    state: values.state || '', schema: 2,
  };
}

/** リポジトリの確認済みデータと、アプリ内で確認したデータを合わせる（同じ名前ならリポジトリを優先） */
export function mergeProducts(remote, local) {
  const items = [...(remote?.items || [])];
  const named = items.map((f) => ({ name: f.name, alt: f.alt || [] }));
  for (const f of local || []) if (!findCurated(named, f.name)) items.push(f);
  return { ...(remote || {}), items };
}

/** 次に確認する商品（待機中、または再試行の時刻を過ぎたもの） */
export function nextToVerify(pending, records, now = Date.now()) {
  return pending.find((p) => {
    const r = records[p.key];
    if (!r) return true;
    if (r.state === 'waiting') return true;
    return r.state === 'retry' && (r.nextAt || 0) <= now;
  }) || null;
}

/** 再試行待ちのうち、いちばん早い再試行の時刻（なければ null） */
export function nextRetryAt(pending, records) {
  const times = pending.map((p) => records[p.key]).filter((r) => r && r.state === 'retry').map((r) => r.nextAt || 0);
  return times.length ? Math.min(...times) : null;
}

/** 再試行までの待ち時間（混雑・時間切れのとき）。3 回目以降は見つからない扱いにする */
export const retryDelay = (tries) => (tries >= 3 ? null : [2, 15, 60][tries] * 60 * 1000);

export const DAILY_LIMIT = 30;

/** 長いエラー文（API の応答そのまま）を、画面に出す短い説明にする */
export function shortError(msg) {
  const s = String(msg || '');
  const model = (s.match(/model: ([\w.-]+)/) || [])[1];
  if (/limit: 0\b|無料枠では使えません/.test(s)) return `このモデルは無料枠では使えません${model ? `（${model}）` : ''}`;
  if (/quota|exceeded|無料枠の上限/i.test(s)) return `無料枠の上限に達しました${model ? `（${model}）` : ''}`;
  const head = s.replace(/（.*$/s, '');
  return head.length > 60 ? `${head.slice(0, 60)}…` : head;
}

/** 以前の判定（v1.4.4 まで）で自動登録し、1 回分の量が推定（「約」）のもの → 確認し直す */
export const needsReverify = (f) => f.schema !== 2 && (f.options || []).some((o) => /約/.test(o.label));

/** 以前の判定で「1 回分が推定」として要確認にしたもの → 新しい判定で確認し直す */
export const needsRejudge = (r) => r && r.state === 'review' && (r.reasons || []).some((x) => /推定です/.test(x));
