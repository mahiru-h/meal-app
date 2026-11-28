// AI（Gemini）による商品推定の、通信以外の部分（純粋関数のみ）
import { fromArray, round } from './nutrition.js';
import { productKey, GRAM_OPTIONS } from './model.js';

const ver = (n) => Number((String(n).match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || 0);

/**
 * 使うモデルの優先順。generateContent 対応の Flash 系のみ。
 * 1 番目: 正式版の最新 Flash、2 番目: Flash-Lite（混雑時の切り替え先）、以降: その他
 */
export function pickModels(models) {
  const ok = (models || []).filter((m) =>
    (m.supportedGenerationMethods || []).includes('generateContent') &&
    /flash/i.test(m.name) && !/image|tts|audio|live|embed|thinking|exp/i.test(m.name));
  const score = (m) => ver(m.name) * 10 - (/preview/i.test(m.name) ? 50 : 0) - (/lite/i.test(m.name) ? 3 : 0) - (/latest/i.test(m.name) ? 1 : 0);
  ok.sort((a, b) => score(b) - score(a));
  const names = ok.map((m) => m.name.replace(/^models\//, ''));
  const main = names.find((n) => !/lite/i.test(n)) || names[0];
  const lite = names.find((n) => /lite/i.test(n) && n !== main);
  return [...new Set([main, lite, ...names].filter(Boolean))].slice(0, 3);
}
export const pickModel = (models) => pickModels(models)[0] || null;

export const RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    candidates: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          name: { type: 'STRING', description: 'パッケージに書かれている商品名（元の言語）' },
          nameJa: { type: 'STRING', description: '日本語での商品名' },
          maker: { type: 'STRING', description: 'メーカーまたはブランド' },
          servingUnit: { type: 'STRING', description: '1 回に食べる・飲むときの数え方: 枚, 袋, 個, 本, カップ, パック, 缶, 切れ, 玉, 杯。量り売りなら g' },
          servingGrams: { type: 'NUMBER', description: 'servingUnit 1 つあたりの重さ g（飲み物は ml）。パンなら 1 枚、麺なら 1 袋、チョコなら 1 枚（板）' },
          packageGrams: { type: 'NUMBER', description: 'パッケージ全体の内容量 g（ml）。不明なら 0' },
          kcal: { type: 'NUMBER', description: '100 g（100 ml）あたりのエネルギー kcal' },
          protein: { type: 'NUMBER' },
          fat: { type: 'NUMBER' },
          carbs: { type: 'NUMBER' },
          fiber: { type: 'NUMBER' },
          salt: { type: 'NUMBER', description: '食塩相当量 g' },
          vegPer100: { type: 'NUMBER', description: '100 g あたりの野菜の重さ g（野菜でなければ 0）' },
        },
        required: ['name', 'maker', 'servingUnit', 'servingGrams', 'packageGrams', 'kcal', 'protein', 'fat', 'carbs', 'salt'],
      },
    },
  },
  required: ['candidates'],
};

export function buildPrompt(name, seller) {
  return [
    'あなたは食品の栄養成分表示に詳しいアシスタントです。',
    '利用者はドイツ・ドルトムント在住の日本人で、主に Rewe、GoAsia（アジア食材店）、Lidl で買い物をします。',
    '次の入力は大まかな商品名で、日本語・ドイツ語・英語・ローマ字が混ざることがあります。販売者名は小売店名またはメーカー名です。',
    `商品名: ${name}`,
    `販売者名: ${seller || '（なし）'}`,
    '該当しそうな市販品を確からしい順に最大 3 件挙げ、パッケージの栄養成分表示の値（100 g または 100 ml あたり）を答えてください。',
    'servingUnit と servingGrams は「1 回に食べる単位」です。パッケージ全体ではありません（例: 食パン・ライ麦パンは 1 枚の重さ、袋麺は 1 袋、板チョコは 1 枚、ソーセージは 1 本、瓶・缶の飲み物は 1 本）。パッケージ全体の重さは packageGrams に入れてください。',
    'インスタント麺やお茶漬けの素など調理前の状態で表示される商品は、調理前（乾燥状態）の値と重さにしてください。',
    '正確な値を知らない場合は、その種類の商品の一般的な値を入れてください。値を空にしないでください。',
  ].join('\n');
}

/** エネルギーと PFC の食い違い（4P + 9F + 4C と kcal の差の割合） */
export function consistency(c) {
  const calc = 4 * (c.protein || 0) + 9 * (c.fat || 0) + 4 * (c.carbs || 0);
  if (!c.kcal || !calc) return 0;
  return Math.abs(calc - c.kcal) / Math.max(c.kcal, calc);
}

// アルコールはエネルギーがあるのに PFC に入らないため、飲み物は整合チェックの対象外にする
const isDrink = (c) => /本|缶|杯/.test(c.servingUnit || '') && (c.carbs || 0) < 12 && (c.protein || 0) < 2 && (c.fat || 0) < 2;

const MULTIPLES = { 袋: [0.5, 1, 2], 枚: [1, 2, 3], 個: [1, 2, 3], 本: [1, 2, 3], カップ: [1, 2], パック: [0.5, 1], 缶: [0.5, 1], 切れ: [1, 2], 玉: [1, 2], 杯: [1, 2] };
const fmt = (n) => (n === 0.5 ? '1/2' : String(n));
const g1 = (x) => Math.round(x * 10) / 10;

/** AI の候補 → 品目（栄養は 100 g あたり、量は「1 回に食べる単位」の個数） */
export function itemFromAI(c, sellerInput) {
  const name = (c.nameJa && c.nameJa !== c.name ? `${c.name}（${c.nameJa}）` : c.name || c.nameJa || '').trim();
  const seller = (sellerInput || c.maker || '').trim();
  const nut = round(fromArray([c.kcal, c.protein, c.fat, c.carbs, c.fiber || 0, c.vegPer100 || 0, c.salt]));
  const g = Number(c.servingGrams) > 0 ? Number(c.servingGrams) : 0;
  const unit = c.servingUnit && c.servingUnit !== 'g' ? c.servingUnit : '';
  const pack = Number(c.packageGrams) > 0 ? Number(c.packageGrams) : 0;
  const options = g && unit
    ? (MULTIPLES[unit] || [1, 2]).map((n) => ({ label: `${fmt(n)}${unit}（${g1(g * n)}g）`, f: g1(g * n) / 100 }))
    : [...GRAM_OPTIONS];
  if (pack && (!g || pack >= g * 2.5)) options.push({ label: `1パック全部（${g1(pack)}g）`, f: g1(pack) / 100 });
  return {
    key: productKey(name, seller), kind: 'product', name, seller, maker: c.maker || '', nut, options,
    more: g && unit ? GRAM_OPTIONS : [], base: '100g', source: 'ai',
    warning: !isDrink(c) && consistency(c) > 0.25 ? 'エネルギーとたんぱく質・脂質・炭水化物の値が食い違っています' : '',
  };
}

/** 精度テスト用: これまでに出た商品と、確認済みの値（kcal / 100 g・100 ml）と、期待する単位 */
export const AI_TESTS = [
  { name: 'お茶づけ海苔', seller: '永谷園', kcal: 246, unit: '袋', ref: 'Open Food Facts' },
  { name: 'サトウのごはん', seller: 'サトウ食品', kcal: 147, unit: 'パック', ref: 'Open Food Facts' },
  { name: 'Shin Ramyun', seller: 'GoAsia', kcal: 425, unit: '袋', ref: 'Open Food Facts（419〜430）' },
  { name: 'Harry 1688 Steinofenbrot', seller: 'Rewe', kcal: 220, unit: '枚', ref: 'Open Food Facts' },
  { name: 'Milka Zartherb', seller: '', kcal: 545, unit: '枚', ref: '栄養データサイト' },
  { name: 'ja! Delikatess-Rostbratwurst', seller: 'Rewe', kcal: 276, unit: '本', ref: 'REWE 公式' },
  { name: 'Dortmunder Kronen Export', seller: '', kcal: 42, unit: '本', ref: 'REWE 公式（100 ml）' },
];

export const withinTolerance = (ai, ref, tol = 0.2) => Math.abs(ai - ref) / ref <= tol;
