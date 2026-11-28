// AI（Gemini）による商品推定の、通信以外の部分（純粋関数のみ）
import { fromArray, round } from './nutrition.js';
import { productKey, GRAM_OPTIONS } from './model.js';

/** 使うモデルを選ぶ: generateContent 対応の Flash 系で、正式版・新しい版を優先（lite・プレビューは後回し） */
export function pickModel(models) {
  const ok = (models || []).filter((m) =>
    (m.supportedGenerationMethods || []).includes('generateContent') &&
    /flash/i.test(m.name) && !/image|tts|audio|live|embed|thinking|exp/i.test(m.name));
  const ver = (n) => Number((n.match(/gemini-(\d+(?:\.\d+)?)/) || [])[1] || 0);
  const score = (m) => ver(m.name) * 10 - (/preview/i.test(m.name) ? 5 : 0) - (/lite/i.test(m.name) ? 2 : 0) - (/latest/i.test(m.name) ? 1 : 0);
  ok.sort((a, b) => score(b) - score(a));
  return ok[0]?.name?.replace(/^models\//, '') || null;
}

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
          unit: { type: 'STRING', description: '数える単位: 袋, 個, 枚, 本, カップ, パック, 缶, 切れ, 玉。量り売りなら g' },
          unitGrams: { type: 'NUMBER', description: '1 単位あたりの重さ（g、飲み物は ml）。不明なら 0' },
          kcal: { type: 'NUMBER', description: '100 g（100 ml）あたりのエネルギー kcal' },
          protein: { type: 'NUMBER' },
          fat: { type: 'NUMBER' },
          carbs: { type: 'NUMBER' },
          fiber: { type: 'NUMBER' },
          salt: { type: 'NUMBER', description: '食塩相当量 g' },
          vegPer100: { type: 'NUMBER', description: '100 g あたりの野菜の重さ g（野菜でなければ 0）' },
          confidence: { type: 'NUMBER', description: 'この商品・値である確からしさ 0〜1' },
        },
        required: ['name', 'maker', 'unit', 'unitGrams', 'kcal', 'protein', 'fat', 'carbs', 'salt', 'confidence'],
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
    'インスタント麺やお茶漬けの素など調理前の状態で表示される商品は、調理前（乾燥状態）の値と重さにしてください。',
    '正確な値を知らない場合は、その種類の商品の一般的な値を入れ、confidence を低くしてください。値を空にしないでください。',
  ].join('\n');
}

/** エネルギーと PFC の整合（4P + 9F + 4C ≒ kcal）。差が大きいものは信頼度を下げる */
export function consistency(c) {
  const calc = 4 * (c.protein || 0) + 9 * (c.fat || 0) + 4 * (c.carbs || 0);
  if (!c.kcal || !calc) return 0;
  return Math.abs(calc - c.kcal) / Math.max(c.kcal, calc);
}

const UNIT_MULTIPLES = { 袋: [0.5, 1, 2], 個: [1, 2, 3], 枚: [1, 2, 3], 本: [1, 2, 3], カップ: [1, 2], パック: [0.5, 1], 缶: [0.5, 1], 切れ: [1, 2], 玉: [1, 2] };

/** AI の候補 → 品目（栄養は 100 g あたり、量は単位の個数） */
export function itemFromAI(c, sellerInput) {
  const name = (c.nameJa && c.nameJa !== c.name ? `${c.name}（${c.nameJa}）` : c.name || c.nameJa || '').trim();
  const seller = (sellerInput || c.maker || '').trim();
  const nut = round(fromArray([c.kcal, c.protein, c.fat, c.carbs, c.fiber || 0, c.vegPer100 || 0, c.salt]));
  const g = Number(c.unitGrams) > 0 ? Number(c.unitGrams) : 0;
  const unit = c.unit && c.unit !== 'g' ? c.unit : '';
  const fmt = (n) => (n === 0.5 ? '1/2' : String(n));
  const options = g && unit
    ? (UNIT_MULTIPLES[unit] || [1, 2]).map((n) => ({ label: `${fmt(n)}${unit}（${Math.round(g * n * 10) / 10}g）`, f: Math.round(g * n * 10) / 1000 }))
    : GRAM_OPTIONS;
  const conf = Math.max(0, Math.min(1, Number(c.confidence) || 0)) * (consistency(c) > 0.25 ? 0.6 : 1);
  return {
    key: productKey(name, seller), kind: 'product', name, seller, maker: c.maker || '', nut, options,
    more: g && unit ? GRAM_OPTIONS : [], base: '100g', source: 'ai', confidence: Math.round(conf * 100) / 100,
  };
}

/** 精度テスト用: これまでに出た商品と、確認済みの値（kcal / 100 g・100 ml） */
export const AI_TESTS = [
  { name: 'お茶づけ海苔', seller: '永谷園', kcal: 246, ref: 'Open Food Facts' },
  { name: 'サトウのごはん', seller: 'サトウ食品', kcal: 147, ref: 'Open Food Facts' },
  { name: 'Shin Ramyun', seller: 'GoAsia', kcal: 425, ref: 'Open Food Facts（419〜430）' },
  { name: 'Harry 1688 Steinofenbrot', seller: 'Rewe', kcal: 220, ref: 'Open Food Facts' },
  { name: 'Milka Zartherb', seller: '', kcal: 545, ref: '栄養データサイト' },
  { name: 'ja! Delikatess-Rostbratwurst', seller: 'Rewe', kcal: 276, ref: 'REWE 公式' },
  { name: 'Dortmunder Kronen Export', seller: '', kcal: 42, ref: 'REWE 公式（100 ml）' },
];

export const withinTolerance = (ai, ref, tol = 0.2) => Math.abs(ai - ref) / ref <= tol;
