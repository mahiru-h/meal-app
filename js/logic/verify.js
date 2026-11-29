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
    const provisional = e.status === 'nutrition-missing' || e.itemSource === 'ai' || provisionalKeys.has(e.itemKey);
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
    'あなたは食品の栄養成分表示を確認するアシスタントです。Google 検索と URL の読み取りを使い、次の市販品のパッケージ表示の値を確認してください。',
    '利用者はドイツ・ドルトムント在住で、主に Rewe、GoAsia（アジア食材店）、Lidl で買い物をします。',
    `商品名: ${name}`,
    `販売者名: ${seller || '（なし）'}`,
    url ? `商品ページ: ${url}（このページの表示を最優先にしてください）` : '',
    '規則:',
    '1. 値は、メーカー公式・小売店の商品ページ・Open Food Facts など、栄養成分表示が書かれたページで実際に確認したものだけを書く。記憶や一般的な値で埋めない。確認できなければ found を false にする。',
    '2. 栄養は 100 g（飲み物は 100 ml）あたり。インスタント麺・お茶漬けの素など調理前の状態で表示される商品は、調理前の値。',
    '3. servingUnit は 1 回に食べる・飲むときの数え方（枚, 袋, 個, 本, カップ, パック, 缶, 切れ, 玉, 杯。量り売りなら g）。servingGrams はその 1 つの重さ g（飲み物は ml）で、パッケージ全体ではない。ページに書かれていれば servingSource を "label"、書かれていなければその商品の一般的な重さを入れて "estimate" にする。',
    '4. packageGrams はパッケージ全体の内容量（不明なら 0）。',
    '5. sourceUrl には値を確認したページの URL を書く。',
    '出力は次の形の JSON だけにしてください（説明文・コードブロックは不要）:',
    '{"found":true,"name":"パッケージの商品名","maker":"メーカー","basis":"100g","kcal":0,"protein":0,"fat":0,"carbs":0,"fiber":0,"salt":0,"servingUnit":"枚","servingGrams":0,"servingSource":"label","packageGrams":0,"sourceUrl":"https://..."}',
  ].filter(Boolean).join('\n');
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
  const aiProblems = aiOk ? checkValues(ai, name) : [];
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

const MULTIPLES = { 袋: [0.5, 1, 2], 枚: [1, 2, 3], 個: [1, 2, 3], 本: [1, 2, 3], カップ: [1, 2], パック: [0.5, 1], 缶: [0.5, 1], 切れ: [1, 2], 玉: [1, 2], 杯: [1, 2] };
const fmt = (n) => (n === 0.5 ? '1/2' : String(n));
const g1 = (x) => Math.round(x * 10) / 10;

/** 量の選択肢（1 回分の単位の個数。重さが一般的な値のときは「約」を付ける） */
export function servingOptions({ servingUnit, servingGrams, servingSource, packageGrams }) {
  const g = num(servingGrams) > 0 ? num(servingGrams) : 0;
  const unit = servingUnit && servingUnit !== 'g' ? servingUnit : '';
  const pack = num(packageGrams) > 0 ? num(packageGrams) : 0;
  const approx = servingSource === 'label' ? '' : '約';
  const options = g && unit
    ? (MULTIPLES[unit] || [1, 2]).map((n) => ({ label: `${fmt(n)}${unit}（${approx}${g1(g * n)}g）`, f: g1(g * n) / 100 }))
    : GRAM_OPTIONS.map((o) => ({ ...o }));
  if (pack && (!g || pack >= g * 2.5)) options.push({ label: `1パック全部（${g1(pack)}g）`, f: g1(pack) / 100 });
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
    options: servingOptions(serving || {}),
    url: meta.url || '', checked: meta.checked, verifiedBy: meta.verifiedBy, source: meta.source,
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
