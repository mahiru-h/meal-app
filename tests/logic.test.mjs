import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

import { isoWeek, germanToKey, addDays, monthGrid } from '../js/logic/dates.js';
import { cleanLine, groupByDate, mergeDays } from '../scripts/mensa-lib.mjs';
import { mainsForDay, matchPrice, shouldOfferSides } from '../js/logic/mensa.js';
import { normalize, matchScore, rankCandidates, countBy, entryKey, timingRanking, previousSame, recentUnique } from '../js/logic/suggest.js';
import { dailyTargets, estimateMensaMain, sumEntries } from '../js/logic/nutrition.js';
import { recommend, deficits, mealIdeal } from '../js/logic/recommend.js';
import { parseCSV, parseFoodsCSV, parseOptions, FOOD_TEMPLATE, entriesToCSV } from '../js/logic/csv.js';
import { buildCatalog, entryFromItem, newDishItem, itemFromImport, mensaEntries } from '../js/logic/model.js';

const raw = JSON.parse(await readFile(new URL('./fixtures/mensa-raw.json', import.meta.url)));
const dishes = JSON.parse(await readFile(new URL('../data/dishes.json', import.meta.url)));
const foods = JSON.parse(await readFile(new URL('../data/foods.json', import.meta.url)));
const { recipes } = JSON.parse(await readFile(new URL('../data/recipes.json', import.meta.url)));

test('dates', () => {
  assert.equal(isoWeek('2026-11-25'), '2026-W48');
  assert.equal(isoWeek('2027-01-01'), '2026-W53');
  assert.equal(isoWeek('2026-01-01'), '2026-W01');
  assert.equal(germanToKey('01.12.2026'), '2026-12-01');
  assert.equal(addDays('2026-11-30', 1), '2026-12-01');
  const g = monthGrid(2026, 10); // 2026 年 11 月: 1 日は日曜 → 月曜始まりで 6 マス空く
  assert.equal(g.indexOf('2026-11-01'), 6);
  assert.equal(g.length % 7, 0);
});

test('Mensa 正規化', () => {
  assert.equal(cleanLine('spätzle pan (20a,22,26)'), 'spätzle pan');
  const days = groupByDate(raw);
  const d = days['2026-11-25'];
  assert.equal(d.sides.length, 5); // 付け合わせ 1 レコード → 5 品に展開
  assert.equal(d.sides[0].price, 0.8);
  const gyros = d.mains.find((m) => m.name === 'vegan gyros');
  assert.ok(gyros.salad);
  assert.deepEqual(gyros.tags, ['N']);
  const stew = d.mains.find((m) => m.id === '2908479');
  assert.equal(stew.salad, false);
  assert.equal(stew.price, 1.9);
});

test('Mensa 週ファイルの統合で過去データを保持', () => {
  const files = { '2026-W47': { week: '2026-W47', days: { '2026-11-20': { mains: [{ id: 'x' }], sides: [] } } } };
  const changed = mergeDays(files, groupByDate(raw));
  assert.deepEqual(changed, ['2026-W48', '2026-W49']);
  assert.ok(files['2026-W47'].days['2026-11-20']);
  assert.deepEqual(Object.keys(files['2026-W48'].days), ['2026-11-25', '2026-11-26']);
  assert.deepEqual(mergeDays(files, groupByDate(raw)), []); // 同じ内容なら変更なし
});

test('Mensa 表示と価格照合', () => {
  const days = groupByDate(raw);
  const d = days['2026-11-25'];
  const mains = mainsForDay(d);
  assert.ok(mains.every((m) => m.price >= 1.9));
  assert.deepEqual(mains.map((m) => m.price), [...mains.map((m) => m.price)].sort((a, b) => a - b));
  assert.equal(mainsForDay(days['2026-11-30']).length, 0); // €0 の Tipp は除外

  assert.equal(matchPrice(d, 3.8).length, 2); // 同価格の主菜 2 品
  assert.equal(matchPrice(d, 5.55).length, 2); // 3.80 + ジュース 1.75
  const stewSide = matchPrice(d, 2.7);
  assert.equal(stewSide.length, 1);
  assert.equal(stewSide[0].sides, 1);
  assert.equal(matchPrice(d, 1.75)[0].juice, true);
  assert.equal(matchPrice(d, 99).length, 0);

  const salad = mains.filter((m) => m.salad);
  const noSalad = mains.filter((m) => !m.salad);
  assert.equal(shouldOfferSides([]), false);
  assert.equal(shouldOfferSides(salad.slice(0, 1)), false);
  assert.equal(shouldOfferSides(noSalad.slice(0, 1)), true);
});

const E = (date, timing, extra) => ({ id: Math.random().toString(), date, timing, group: 'home', type: 'dish', dishType: 'パスタ', menuName: '和風ツナパスタ', createdAt: 1, ...extra });

test('候補の順位付け', () => {
  assert.equal(normalize('ラーメン'), normalize('らーめん'));
  assert.equal(normalize('ＡＢＣ'), 'abc');
  assert.ok(matchScore('ツナ', '和風ツナパスタ') > 0.5);
  assert.ok(matchScore('wfu', 'wafu') > 0);
  assert.equal(matchScore('xyz', 'パスタ'), 0);

  const entries = [
    E('2026-11-24', 'dinner'),
    E('2026-11-23', 'dinner'),
    E('2026-11-22', 'dinner', { menuName: 'ミートソース' }),
    E('2026-10-01', 'dinner', { menuName: '古い献立' }),
    E('2026-11-24', 'lunch', { menuName: 'ペペロンチーノ' }),
  ];
  const freq = countBy(entries, entryKey, { today: '2026-11-25', days: 14 });
  assert.equal(freq.total, 4);
  const cands = ['和風ツナパスタ', 'ミートソース', 'ペペロンチーノ', '古い献立'].map((n) => ({ key: entryKey({ type: 'dish', dishType: 'パスタ', menuName: n }), text: n }));
  const empty = rankCandidates('', cands, freq);
  assert.equal(empty[0].text, '和風ツナパスタ');
  const typed = rankCandidates('ミート', cands, freq);
  assert.equal(typed[0].text, 'ミートソース');

  const rank = timingRanking(entries, { today: '2026-11-25', timing: 'dinner' });
  assert.equal(rank[0].entry.menuName, '和風ツナパスタ');
  assert.ok(Math.abs(rank[0].share - 2 / 3) < 1e-9);
  assert.equal(rank.length, 2); // 30 日より前は除外

  assert.equal(recentUnique(entries, { limit: 10 }).length, 4);
  const prev = previousSame(entries, '2026-11-25', 'dinner');
  assert.equal(prev.length, 1);
  assert.equal(prev[0].date, '2026-11-24');
});

test('目標値（1,950 kcal）', () => {
  const t = dailyTargets({ kcal: 1950, weight: 50, mode: 'healthy' });
  assert.equal(t.kcal, 1950);
  assert.deepEqual(t.protein, [63, 98]);
  assert.deepEqual(t.fat, [43, 65]);
  assert.deepEqual(t.carbs, [244, 317]);
  assert.deepEqual(t.salt, [0, 6.5]);
});

test('Mensa 概算と記録', () => {
  const d = groupByDate(raw)['2026-11-25'];
  for (const m of d.mains) {
    const n = estimateMensaMain(m);
    assert.ok(n.kcal > 200 && Object.values(n).every((v) => v >= 0));
  }
  const es = mensaEntries({ date: '2026-11-25', mains: [d.mains[0]], sides: [d.sides[0]], juice: true });
  assert.equal(es.length, 3);
  assert.ok(sumEntries(es).kcal > 0);
});

test('おすすめ', () => {
  const targets = dailyTargets({ kcal: 1950 });
  const avg = { kcal: 1800, protein: 50, fat: 70, carbs: 230, fiber: 10, veg: 100, salt: 8 };
  const def = deficits(avg, targets);
  assert.ok(def.veg > 0 && def.salt > 0);
  const base = {
    recipes, prefs: { area: 'de', cuisines: ['jp'], likes: ['ramen', 'wafu_pasta'], wants: ['pasta', 'nabe'] },
    mode: 'healthy', exclude: { ids: ['onion'], words: [] }, moods: [], def, recentNames: new Set(), cookedBreakfasts: 0,
  };
  const dinner = recommend({ ...base, timing: 'dinner', ideal: mealIdeal('dinner', targets, { kcal: 900 }, new Set(['breakfast', 'lunch'])) });
  assert.equal(dinner.length, 3);
  assert.equal(new Set(dinner.map((r) => r.recipe.id)).size, 3);

  const noodle = recommend({ ...base, timing: 'dinner', moods: ['noodle'], ideal: { kcal: 650, protein: 25, veg: 120, fiber: 6 } });
  assert.ok(noodle.every((r) => r.recipe.tags.includes('noodle')));

  // テスト期間: 朝食の調理は週 2 回まで
  const bf = recommend({ ...base, mode: 'test', timing: 'breakfast', cookedBreakfasts: 2, ideal: { kcal: 450, protein: 15, veg: 50, fiber: 4 } });
  assert.ok(bf.length > 0 && bf.every((r) => r.recipe.cook === 'none' || r.recipe.time <= 3));
  assert.ok(bf.every((r) => r.cost <= 3));

  // 昼食は Mensa も候補になる
  const d = groupByDate(raw)['2026-11-25'];
  const lunch = recommend({ ...base, timing: 'lunch', mensaDay: d, ideal: { kcal: 700, protein: 25, veg: 120, fiber: 6 } }, 20);
  assert.ok(lunch.some((r) => r.recipe.cuisine === 'mensa'));

  // 一度出した候補は除外
  const again = recommend({ ...base, timing: 'dinner', shown: new Set(dinner.map((r) => r.recipe.id)), ideal: { kcal: 650, protein: 25, veg: 120, fiber: 6 } });
  assert.ok(again.every((r) => !dinner.some((x) => x.recipe.id === r.recipe.id)));
});

test('CSV', () => {
  assert.deepEqual(parseCSV('a,"b,c","d""e"\r\n1,2,3'), [['a', 'b,c', 'd"e'], ['1', '2', '3']]);
  assert.deepEqual(parseOptions('100g|150g|200g', '100g').map((o) => o.f), [1, 1.5, 2]);
  assert.deepEqual(parseOptions('1袋|2袋', '1袋').map((o) => o.f), [1, 2]);
  const { items, errors } = parseFoodsCSV(FOOD_TEMPLATE);
  assert.deepEqual(errors, []);
  assert.equal(items.length, 4);
  assert.equal(items[2].kind, 'dish');
  assert.equal(items[2].nutArray, null);
  const imported = itemFromImport(items[2], dishes);
  assert.equal(imported.dishType, 'パスタ');
  assert.ok(imported.nut.kcal > 0);
  const csv = entriesToCSV([E('2026-11-24', 'dinner', { nut: { kcal: 600 } })]);
  assert.ok(csv.split('\r\n')[1].startsWith('2026-11-24,夕食,in Home'));
});

test('カタログと記録', () => {
  const cat = buildCatalog(dishes, foods, []);
  const item = [...cat.values()].find((i) => i.menuName === '和風ツナパスタ');
  const e = entryFromItem({ date: '2026-11-25', timing: 'dinner', group: 'home', item, option: item.options[1] });
  assert.equal(e.amountLabel, '150g');
  assert.equal(e.nut.kcal, Math.round(620 * 1.45));
  assert.equal(entryKey(e), item.key);
  const nd = newDishItem(dishes, 'ラーメン', '味噌ラーメン');
  assert.ok(nd.options.some((o) => o.label === '1袋'));
  const other = newDishItem(dishes, '', '謎の料理');
  assert.equal(other.dishType, 'その他');
});

import { noodleKind, parsePackGrams, optionsFor, itemFromOFF, GRAM_OPTIONS } from '../js/logic/model.js';

test('麺類は個数で量を選ぶ', () => {
  assert.equal(parsePackGrams('5 x 120 g'), 120);
  assert.equal(parsePackGrams('65g'), 65);
  assert.equal(parsePackGrams('', 600), null); // 複数入りの総量は使わない
  assert.equal(noodleKind({ name: 'Shin Ramyun', brands: 'Nongshim' }), 'bag');
  assert.equal(noodleKind({ name: 'Cup Noodles Chicken', brands: 'Nissin' }), 'cup');
  assert.equal(noodleKind({ name: 'Spaghetti', brands: 'Barilla' }), null);
  assert.equal(noodleKind({ name: 'ラーメン' }), 'bag');

  const off = itemFromOFF({ code: '1', product_name: 'Shin Ramyun', brands: 'Nongshim', quantity: '5 x 120 g', product_quantity: 600, nutriments: { 'energy-kcal_100g': 420 } }, 'GoAsia');
  const o = optionsFor(off);
  assert.deepEqual(o.main.map((x) => x.label), ['1/2袋（60g）', '1袋（120g）', '2袋（240g）']);
  assert.equal(o.main[1].f, 1.2);
  assert.ok(o.more.length > 0);

  // 内容量が不明（以前に保存した品目や手入力）なら袋・カップの大きさから選ぶ
  const unknown = optionsFor({ kind: 'product', name: 'ラーメン', options: GRAM_OPTIONS, source: 'user' });
  assert.equal(unknown.main[0].label, '袋麺 1袋（約100g）');
  // 麺類以外・シードはそのまま
  assert.equal(optionsFor({ kind: 'product', name: 'Skyr', options: GRAM_OPTIONS, source: 'off' }).main, GRAM_OPTIONS);
  const cat = buildCatalog(dishes, foods, []);
  const bag = [...cat.values()].find((i) => i.name.startsWith('袋麺'));
  assert.deepEqual(optionsFor(bag).main.map((x) => x.label), ['1/2袋', '1袋', '2袋']);
  assert.ok(bag.alt.includes('ラーメン'));
});

import { queryVariants } from '../js/off.js';

test('日本語の商品検索', () => {
  assert.deepEqual(queryVariants('さとうのごはん'), ['さとうのごはん', 'サトウのごはん', 'サトウノゴハン']);
  assert.deepEqual(queryVariants('サトウのごはん'), ['サトウのごはん', 'さとうのごはん', 'サトウノゴハン']);
  assert.deepEqual(queryVariants('Shin Ramyun'), ['Shin Ramyun']);
  // ローマ字でも内蔵の「サトウのごはん」が候補に出る
  const cat = buildCatalog(dishes, foods, []);
  const cands = [...cat.values()].filter((i) => i.kind === 'product').map((p) => ({ key: p.key, text: p.name, alt: [p.seller, ...(p.alt || [])], item: p }));
  const empty = { counts: new Map(), total: 0 };
  assert.equal(rankCandidates('sato no gohan', cands, empty)[0].text, 'サトウのごはん');
  assert.equal(rankCandidates('さとうのごはん', cands, empty)[0].text, 'サトウのごはん');
});

import { japaneseQuery } from '../js/off.js';

test('日本語の検索式', () => {
  const q = japaneseQuery('さとうのごはん');
  assert.ok(q.includes('"サトウのごはん"') && q.includes('brands:"サトウ食品"'));
});

import { normalizeHit } from '../js/off.js';

test('新しい検索 API の形式をそろえる', () => {
  const p = normalizeHit({ brands: ['xx:knorr', 'xx:Unilever'], stores: undefined });
  assert.equal(p.brands, 'knorr, Unilever');
  assert.equal(p.stores, '');
  assert.equal(normalizeHit({ brands: 'Nongshim' }).brands, 'Nongshim');
});

import { resolveDish, findCategory } from '../js/logic/model.js';

test('卵料理は卵の個数で選ぶ・料理名の欄の献立名も判定する', () => {
  const cat = buildCatalog(dishes, foods, []);
  const items = [...cat.values()].filter((i) => i.kind === 'dish');
  // 料理名の欄に「ゆで卵」
  const boiled = resolveDish(dishes, items, 'ゆで卵', '');
  assert.equal(boiled.menuName, 'ゆで卵');
  assert.equal(boiled.dishType, '卵料理');
  assert.deepEqual(boiled.options.map((o) => o.label), ['卵1個', '卵2個', '卵3個', '卵4個']);
  assert.ok(boiled.nut.kcal < 100);
  // 料理名「卵料理」だけでも卵 1 個あたり
  const egg = resolveDish(dishes, items, '卵料理', '');
  assert.equal(egg.options[0].label, '卵1個');
  assert.ok(egg.nut.kcal <= 100);
  // カテゴリ名ではない料理名は献立名として扱い、別名でカテゴリを判定
  const fried = resolveDish(dishes, items, 'スクランブルエッグ', '');
  assert.equal(fried.dishType, '卵料理');
  assert.equal(fried.menuName, 'スクランブルエッグ');
  assert.equal(findCategory(dishes, '鮭の塩焼き').name, '魚料理');
  assert.equal(findCategory(dishes, 'よくわからない').name, 'その他');
  // 既存の献立・料理名のみ
  assert.equal(resolveDish(dishes, items, 'パスタ', '和風ツナパスタ').nut.kcal, 620);
  assert.equal(resolveDish(dishes, items, 'パスタ', '').dishType, 'パスタ');
});

test('個数単位の内蔵食品とご飯の既定', () => {
  const cat = buildCatalog(dishes, foods, []);
  const all = [...cat.values()];
  const products = all.filter((i) => i.kind === 'product');
  const cands = products.map((p) => ({ key: p.key, text: p.name, alt: [p.seller, ...(p.alt || [])], item: p, seed: true, boost: p.boost }));
  const empty = { counts: new Map(), total: 0 };
  // 「ごはん」でサトウのごはんが先頭、電子レンジ炊飯が次
  const rice = rankCandidates('ごはん', cands, empty);
  assert.equal(rice[0].text, 'サトウのごはん');
  assert.equal(rice[1].text, 'ご飯（電子レンジ炊飯）');
  const micro = products.find((p) => p.name === 'ご飯（電子レンジ炊飯）');
  assert.equal(Math.round(micro.nut.kcal * micro.options[0].f), 257); // 1 人前 = 0.5 合分
  assert.equal(Math.round(micro.nut.kcal * micro.options[1].f), 515);
  // 豆腐 450g: 半量で 1 人前
  const tofu = products.find((p) => p.name.startsWith('豆腐'));
  assert.equal(Math.round(tofu.nut.kcal * tofu.options[1].f), Math.round(73 * 4.5));
  // ヨーグルト 1/4・1/3・1/2・1
  const yog = products.find((p) => p.name.startsWith('ja! Joghurt'));
  assert.deepEqual(yog.options.map((o) => o.label.split('（')[0]), ['1/4', '1/3', '1/2', '1個']);
  // ソーセージは本数
  assert.ok(products.find((p) => p.name === 'ja! Mini Wiener Würstchen').options[0].label.startsWith('1本'));
  assert.equal(rankCandidates('ソーセージ', cands, empty).length >= 2, true);
  // 料理名「ご飯」でも電子レンジ炊飯のご飯（0.5 合 = 1 人前）
  const items = all.filter((i) => i.kind === 'dish');
  const r = resolveDish(dishes, items, 'ご飯', '');
  assert.equal(r.menuName, 'ご飯（電子レンジ炊飯）');
  assert.equal(r.options[0].label, '1人前（0.5合分・約165g）');
  // 全品目に量の選択肢と栄養がある
  for (const p of products) assert.ok(p.options.length && p.nut.kcal >= 0, p.name);
});

import { cafeSections, splitName } from '../js/logic/cafe.js';
import { estimateCafe } from '../js/logic/nutrition.js';
import { cafeEntries } from '../js/logic/model.js';
import { GROUPS } from '../js/logic/prefs.js';
import { SOURCES } from '../scripts/mensa-lib.mjs';

test('TU cafe（food fakultät）', async () => {
  const cafeRaw = JSON.parse(await readFile(new URL('./fixtures/cafe-raw.json', import.meta.url)));
  const src = SOURCES.find((s) => s.dir === 'cafe');
  const day = groupByDate(cafeRaw, { categories: src.categories })['2026-11-26'];
  // ピザ・パスタのみ、€0 のソースは除外
  assert.equal(day.mains.length, 6);
  // 英語名に料理名が抜けている場合はドイツ語
  assert.ok(day.mains.some((m) => m.name === 'Aktions Pizza Kürbis Hirtenkäse'));
  const { pizza, pasta } = cafeSections(day);
  assert.deepEqual(pizza.slice(0, 2).map((m) => splitName(m).title), ['Pizza Caprese', 'Pizza Margherita']);
  assert.equal(pizza.length, 4);
  assert.equal(pasta.length, 2);
  assert.deepEqual(splitName(pasta[0]), { title: 'Pasta Arrabiata', detail: 'Fruity tomato sauce | chili' });
  const n = estimateCafe(pizza[0]);
  assert.ok(n.kcal > 600 && n.veg > 0);
  const es = cafeEntries({ date: '2026-11-26', timing: 'dinner', items: [{ ...pizza[0], ...splitName(pizza[0]) }] });
  assert.equal(es[0].group, 'cafe');
  assert.equal(es[0].name, 'Pizza Caprese');
  // グループは昼食・夕食で表示、Mensa は昼食のみ
  const show = (t) => GROUPS.filter((g) => !g.only || g.only.includes(t)).map((g) => g.id);
  assert.deepEqual(show('lunch'), ['mensa', 'cafe', 'home', 'others']);
  assert.deepEqual(show('dinner'), ['cafe', 'home', 'others']);
  assert.deepEqual(show('breakfast'), ['home', 'others']);
});

test('入力のほうが長い場合の一致（お茶づけ海苔 → お茶づけ）', () => {
  assert.ok(matchScore('お茶づけ海苔', 'お茶づけ') > matchScore('お茶づけ海苔', '永谷園のさけ茶づけ'));
  assert.ok(matchScore('お茶づけ海苔', 'お茶づけ') > matchScore('お茶づけ海苔', 'クリーミーカレー茶づけ'));
  const item = itemFromOFF({ code: '4902388005201', product_name: 'お茶づけ', brands: '永谷園', serving_size: '6.5 g', nutriments: { 'energy-kcal_100g': 246.15, proteins_100g: 21.5, fat_100g: 3.1, carbohydrates_100g: 35.4, salt_100g: 36.3 } }, '永谷園');
  assert.equal(item.options[0].label, '1食分（6.5g）');
  assert.equal(Math.round(item.nut.kcal * item.options[0].f), 16);
  const cat = buildCatalog(dishes, foods, []);
  const cands = [...cat.values()].filter((i) => i.kind === 'product').map((p) => ({ key: p.key, text: p.name, alt: [p.seller, ...(p.alt || [])], item: p, boost: p.boost }));
  assert.equal(rankCandidates('お茶づけ', cands, { counts: new Map(), total: 0 })[0].text, 'お茶づけ海苔（永谷園）');
});

import { pickModels, itemFromAI, consistency, buildPrompt } from '../js/logic/ai.js';

test('AI: モデルの優先順と候補の変換', () => {
  const models = [
    { name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-3.8-flash-lite', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-3.9-flash-preview', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/gemini-3.8-flash-image', supportedGenerationMethods: ['generateContent'] },
    { name: 'models/text-embedding-004', supportedGenerationMethods: ['embedContent'] },
  ];
  assert.deepEqual(pickModels(models), ['gemini-3.8-flash', 'gemini-3.8-flash-lite', 'gemini-3.9-flash-preview']);
  assert.deepEqual(pickModels([]), []);

  // パンは「枚」、パッケージ全体は別の選択肢
  const bread = itemFromAI({ name: 'Harry 1688 Steinofenbrot', maker: 'Harry', servingUnit: '枚', servingGrams: 56, packageGrams: 500, kcal: 221, protein: 7.1, fat: 1.5, carbs: 42, salt: 0.9 }, 'Rewe');
  assert.deepEqual(bread.options.map((o) => o.label), ['1枚（56g）', '2枚（112g）', '3枚（168g）', '1パック全部（500g）']);
  assert.equal(bread.seller, 'Rewe');
  assert.equal(bread.warning, '');
  assert.equal(optionsFor(bread).main, bread.options); // AI の単位をそのまま使う
  assert.ok(optionsFor(bread).more.length > 0);

  const c = { name: 'お茶づけ海苔', nameJa: 'お茶づけ海苔', maker: '永谷園', servingUnit: '袋', servingGrams: 6.5, packageGrams: 19.5, kcal: 246, protein: 21.5, fat: 3.1, carbs: 35.4, salt: 36.3 };
  const item = itemFromAI(c, '');
  assert.equal(item.name, 'お茶づけ海苔');
  assert.equal(item.seller, '永谷園');
  assert.equal(item.options[1].label, '1袋（6.5g）');
  assert.equal(Math.round(item.nut.kcal * item.options[1].f), 16);
  assert.ok(consistency(c) < 0.25);
  // PFC と kcal が食い違う候補には注意を出す。ただしビール（アルコール）は対象外
  assert.ok(itemFromAI({ ...c, kcal: 900 }, '').warning);
  assert.equal(itemFromAI({ name: 'Kronen Export', maker: 'Kronen', servingUnit: '本', servingGrams: 500, packageGrams: 500, kcal: 42, protein: 0.6, fat: 0, carbs: 2.4, salt: 0 }, '').warning, '');
  assert.ok(buildPrompt('茶づけ', '永谷園').includes('1 回に食べる単位'));
});


import { curatedItems, findCurated, remapOption, curateEntries } from '../js/logic/model.js';

test('URL から登録した確認済みデータが仮の値より優先され、過去の記録も置き換わる', () => {
  const products = { items: [{ name: 'Harry 1688 Steinofenbrot', seller: 'Rewe', alt: ['Steinofenbrot', 'シュタインオーフェンブロート'], per100: [220, 7.1, 1.5, 42, 5.2, 0, 0.9], options: [{ label: '1枚（56g）', f: 0.56 }, { label: '2枚（112g）', f: 1.12 }], url: 'https://example.com/harry', checked: '2026-11-29' }] };
  const curated = curatedItems(products);
  assert.equal(findCurated(curated, 'steinofenbrot').name, 'Harry 1688 Steinofenbrot');
  assert.equal(findCurated(curated, 'Brot'), null);

  // AI の仮登録（1枚 50g）はカタログから外れ、確認済み（1枚 56g）になる
  const aiItem = { key: 'p:steinofenbrot|rewe', kind: 'product', name: 'Steinofenbrot', seller: 'Rewe', nut: { kcal: 240 }, options: [{ label: '1枚（50g）', f: 0.5 }], source: 'ai' };
  const cat = buildCatalog(dishes, foods, [aiItem], products);
  assert.ok(!cat.has(aiItem.key));
  assert.equal([...cat.values()].find((i) => i.source === 'curated').options[0].label, '1枚（56g）');

  // 量は「同じ個数・単位」で対応させる
  assert.equal(remapOption('2枚（100g）', 1.0, curated[0].options).label, '2枚（112g）');
  assert.deepEqual(remapOption('150g', 1.5, curated[0].options), { label: '150g', f: 1.5 });

  const entries = [
    { id: 'a', date: '2026-11-28', timing: 'breakfast', group: 'home', type: 'product', product: 'Steinofenbrot', seller: 'Rewe', itemKey: aiItem.key, amountLabel: '1枚（50g）', factor: 0.5, nut: { kcal: 120 }, status: 'ok', itemSource: 'ai', createdAt: 1 },
    { id: 'b', date: '2026-11-28', timing: 'breakfast', group: 'home', type: 'product', product: 'Steinofenbrot', seller: '', itemKey: 'p:steinofenbrot|', amountLabel: '100g', factor: 1, nut: null, status: 'nutrition-missing', createdAt: 2 },
    { id: 'c', date: '2026-11-28', timing: 'breakfast', group: 'home', type: 'product', product: 'Skyr', seller: '', itemKey: 'p:skyr|', amountLabel: '150g', factor: 1.5, nut: { kcal: 95 }, status: 'ok', itemSource: 'seed', createdAt: 3 },
  ];
  const updated = curateEntries(entries, curated, new Set());
  assert.deepEqual(updated.map((e) => e.id), ['a', 'b']);
  assert.equal(updated[0].amountLabel, '1枚（56g）');
  assert.equal(updated[0].nut.kcal, Math.round(220 * 0.56));
  assert.equal(updated[0].itemSource, 'curated');
  assert.equal(updated[1].status, 'ok');
  // 2 回目は変更なし
  assert.equal(curateEntries(entries.map((e) => updated.find((u) => u.id === e.id) || e), curated, new Set()).length, 0);
});

import { exclusionHit, stripNegations, DEFAULT_EXCLUDED, mergeExclusions, recipeText } from '../js/logic/exclude.js';

test('除外は材料の文字で判定し、その日だけの除外も効く', () => {
  // 否定表現は除外の対象にしない
  const fried = recipes.find((r) => r.id === 'cnjp-fried-rice');
  assert.equal(exclusionHit(fried, { ids: ['negi'] }), null);
  const oyako = recipes.find((r) => r.id === 'jp-oyako');
  assert.equal(exclusionHit(oyako, { ids: ['onion'] }), null);
  assert.equal(exclusionHit(oyako, { ids: ['chicken'] }), '鶏肉');
  assert.ok(!/ねぎ/.test(stripNegations('回鍋肉（キャベツ・ピーマン、ねぎなし）')));
  // 内蔵レシピは既定の除外（苦手・キムチ）に当たらない
  for (const r of recipes) assert.equal(exclusionHit(r, { ids: DEFAULT_EXCLUDED }), null, r.name);
  assert.ok(!recipes.some((r) => /キムチ|Schweineschnitzel|細切り/.test(recipeText(r))));
  // 今日だけ鶏肉を除外 → 鶏肉のレシピは出ない。自由入力の語（セロリ）も効く
  const ex = mergeExclusions({ excluded: DEFAULT_EXCLUDED, excludeWords: ['セロリ'] }, { date: '2026-11-29', ids: ['chicken'], words: [] }, '2026-11-29');
  const targets = dailyTargets({ kcal: 1950 });
  const res = recommend({ recipes, timing: 'dinner', prefs: { area: 'de', cuisines: ['jp'], likes: [], wants: ['nabe'] }, mode: 'healthy', exclude: ex, moods: [], def: deficits({ kcal: 1800, protein: 50, fat: 60, carbs: 240, fiber: 12, veg: 120, salt: 7 }, targets), ideal: { kcal: 650, protein: 25, veg: 150, fiber: 6 } }, 40);
  assert.ok(res.length > 0);
  assert.ok(res.every((r) => !/鶏|セロリ|キムチ/.test(recipeText(r.recipe))));
  // 翌日には今日の除外は消える
  assert.deepEqual(mergeExclusions({ excluded: [], excludeWords: [] }, { date: '2026-11-29', ids: ['chicken'], words: ['x'] }, '2026-11-30'), { ids: [], words: [] });
  // Mensa の料理（英語名）も判定できる
  assert.equal(exclusionHit({ name: 'Mensa: potato stew', mensa: { name: 'potato stew', with: ['breadroll', 'sausage'] } }, { ids: ['pork'] }), '豚肉');
});

import { pendingProducts, parseVerify, offValues, checkValues, agree, judge, productFrom, mergeProducts, nextToVerify, retryDelay, servingOptions, verifyKey } from '../js/logic/verify.js';
import { groundingOrder } from '../js/ai.js';


test('アプリ内の確認: 判定・登録・置き換え', () => {
  // 登録待ちの抽出（AI の仮の値と栄養なしの記録。確認済みのものは除く）
  const entries = [
    { id: 'a', type: 'product', product: 'お茶づけ海苔', seller: '永谷園', itemSource: 'ai', date: '2026-11-20', amountLabel: '1袋（6.5g）', factor: 0.065, timing: 'lunch', group: 'home' },
    { id: 'b', type: 'product', product: 'お茶づけ海苔', seller: '永谷園', itemSource: 'ai', date: '2026-11-25', amountLabel: '1袋（6.5g）', factor: 0.065, timing: 'dinner', group: 'home' },
    { id: 'c', type: 'product', product: 'Foo', seller: '', status: 'nutrition-missing', date: '2026-11-21' },
    { id: 'd', type: 'product', product: 'Bar', seller: '', itemSource: 'curated', date: '2026-11-21' },
  ];
  const pend = pendingProducts(entries, [], []);
  assert.deepEqual(pend.map((p) => [p.name, p.count]), [['お茶づけ海苔', 2], ['Foo', 1]]);

  // 応答の JSON 取り出し（前後に文章があっても読める）
  const ai = parseVerify('確認しました。\n```json\n{"found":true,"name":"お茶づけ海苔","kcal":246,"protein":11.3,"fat":1.6,"carbs":46.6,"fiber":2,"salt":32.5,"servingUnit":"袋","servingGrams":6,"servingSource":"label","packageGrams":48,"sourceUrl":"https://www.nagatanien.co.jp/x"}\n```');
  assert.equal(ai.kcal, 246);
  assert.equal(parseVerify('見つかりませんでした'), null);

  // Open Food Facts の値（エネルギーが kJ だけでも換算、ナトリウム → 食塩相当量）
  const off = offValues({ code: '49', product_name: 'お茶づけ海苔', nutriments: { energy_100g: 1029, proteins_100g: 11, fat_100g: 1.5, carbohydrates_100g: 47, sodium_100g: 13 } });
  assert.equal(Math.round(off.kcal), 246);
  assert.equal(off.salt, 32.5);
  assert.ok(off.url.endsWith('/product/49'));

  // 整合チェック
  assert.deepEqual(checkValues({ kcal: 246, protein: 11.3, fat: 1.6, carbs: 46.6, fiber: 2, salt: 30 }), []);
  assert.ok(checkValues({ kcal: 500, protein: 5, fat: 2, carbs: 20 }).some((x) => /食い違/.test(x)));
  assert.deepEqual(checkValues({ kcal: 42, protein: 0.4, fat: 0, carbs: 3.1 }, 'Dortmunder Kronen Export'), []); // アルコールは対象外

  // 2 つの出典が一致 → 自動登録、食い違い → 要確認、出典なし → 見つからない
  assert.ok(agree(ai, off));
  assert.equal(judge({ ai, off }).verdict, 'auto');
  assert.equal(judge({ ai, off: { ...off, kcal: 300 } }).verdict, 'review');
  assert.equal(judge({ ai, off: null }).verdict, 'review');
  assert.equal(judge({ ai, off: null, userUrl: 'https://x', urlRead: true }).verdict, 'auto');
  assert.equal(judge({ ai, off: null, userUrl: 'https://x', urlRead: false }).verdict, 'review');
  assert.equal(judge({ ai: { found: false }, off: null }).verdict, 'notfound');
  assert.equal(judge({ ai: { ...ai, kcal: 600 }, off: { ...off, kcal: 600 } }).verdict, 'review'); // 一致していても値が不自然なら自動にしない

  // 量の選択肢（表示にない重さは「約」）
  assert.equal(servingOptions(ai)[1].label, '1袋（6g）');
  assert.equal(servingOptions({ ...ai, servingSource: 'estimate' })[1].label, '1袋（約6g）');
  assert.ok(servingOptions({ servingUnit: '', servingGrams: 0 }).some((o) => /100g/.test(o.label)));

  // 登録 → 過去の仮の記録が同じ個数のまま置き換わる
  const item = productFrom(pend[0], ai, ai, { url: ai.sourceUrl, checked: '2026-11-29', verifiedBy: 'auto-web', source: 'Web' });
  const merged = mergeProducts({ items: [] }, [item]);
  const updated = curateEntries(entries, curatedItems(merged));
  assert.equal(updated.length, 2);
  assert.equal(updated[0].amountLabel, '1袋（6g）');
  assert.equal(Math.round(updated[0].nut.kcal), Math.round(246 * 0.06));
  assert.equal(pendingProducts(entries, [], curatedItems(merged)).length, 1);
  // リポジトリの確認済みデータが同じ名前なら優先
  assert.equal(mergeProducts({ items: [{ name: 'お茶づけ海苔', per100: [1, 0, 0, 0, 0, 0, 0] }] }, [item]).items.length, 1);

  // 次に確認する商品・再試行
  const recs = { [verifyKey('お茶づけ海苔', '永谷園')]: { state: 'retry', nextAt: 2000 } };
  assert.equal(nextToVerify(pend, recs, 1000).name, 'Foo');
  assert.equal(nextToVerify(pend, recs, 3000).name, 'お茶づけ海苔');
  assert.equal(nextToVerify(pend, { ...recs, [pend[1].key]: { state: 'review' } }, 1000), null);
  assert.equal(retryDelay(3), null);

  // 無料枠で検索が使えるモデルを先に試す
  assert.deepEqual(groundingOrder(['models/gemini-3.5-flash', 'models/gemini-2.5-flash-lite', 'models/gemini-2.5-flash'], ['gemini-3.5-flash']).slice(0, 3), ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-3.5-flash']);
});

test('ねぎの判定は玉ねぎを含めない（後読みを使わない）', () => {
  assert.equal(exclusionHit({ name: '玉ねぎ炒め' }, { ids: ['negi'] }), null);
  assert.equal(exclusionHit({ name: 'ねぎ塩豚' }, { ids: ['negi'] }), 'ねぎ');
  assert.equal(exclusionHit({ name: '玉ねぎとねぎの味噌汁' }, { ids: ['negi'] }), 'ねぎ');
  assert.equal(exclusionHit({ name: '玉ねぎ炒め' }, { ids: ['onion'] }), '玉ねぎ');
});

import { shortError } from '../js/logic/verify.js';
test('確認のエラー表示は短くし、検索には画像・音声用のモデルを使わない', () => {
  const long = '無料枠の上限、または混雑（You exceeded your current quota ... * Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_input_token_count, limit: 0, model: gemini-2.5-flash-preview-image, description ... Please retry in 15h45m7.2s.）';
  assert.equal(shortError(long), 'このモデルは無料枠では使えません（gemini-2.5-flash-preview-image）');
  assert.equal(shortError('無料枠の上限、または混雑（Resource exhausted. model: gemini-2.5-flash）'), '無料枠の上限に達しました（gemini-2.5-flash）');
  assert.ok(shortError('x'.repeat(200)).length <= 61);
  const order = groundingOrder(['models/gemini-2.5-flash-preview-image', 'models/gemini-2.5-flash-preview-tts', 'models/gemini-3.5-flash', 'models/gemini-2.5-flash-lite'], ['gemini-3.5-flash']);
  assert.deepEqual(order, ['gemini-2.5-flash-lite', 'gemini-3.5-flash']);
});

import { nextRetryAt } from '../js/logic/verify.js';
test('次の再試行の時刻', () => {
  const pend = [{ key: 'a' }, { key: 'b' }, { key: 'c' }];
  assert.equal(nextRetryAt(pend, { a: { state: 'retry', nextAt: 5000 }, b: { state: 'retry', nextAt: 3000 }, c: { state: 'review' } }), 3000);
  assert.equal(nextRetryAt(pend, { c: { state: 'review' } }), null);
});

import { normalizeVerify, servingProblems, needsReverify } from '../js/logic/verify.js';
test('1 食あたりの表示は 100 g あたりに換算し、1 回分はその 1 食にする（葛うどん）', () => {
  // ページの表示: 1食（80g）当たり 278 kcal、P 6.2、F 0.6、C 61.8、食塩 0.8 g、内容量 240 g（3人分）、乾麺
  const raw = { found: true, name: '葛うどん', state: 'dry', basis: 'serving', basisGrams: 80, kcal: 278, protein: 6.2, fat: 0.6, carbs: 61.8, fiber: 0, salt: 0.8, servingUnit: '食', servingGrams: 80, servingSource: 'label', servingState: 'dry', packageGrams: 240 };
  const v = normalizeVerify(raw);
  assert.equal(Math.round(v.kcal * 10) / 10, 347.5);
  assert.equal(v.salt, 1);
  assert.deepEqual(servingProblems(v), []);
  assert.equal(judge({ ai: v, off: null, userUrl: 'https://kudzu.jp/x', urlRead: true }).verdict, 'auto');
  const item = productFrom({ name: '葛うどん', seller: '天極堂' }, v, v, { checked: '2026-11-29', verifiedBy: 'auto-web' });
  assert.deepEqual(item.options.map((o) => o.label), ['1食（80g）', '2食（160g）', '3食（240g）']);
  assert.equal(Math.round(item.options[0].f * item.per100[0]), 278);
  // AI が 1 回分をゆで上がりの推定（1 玉 200 g）にしても、表示の 1 食に直す
  const v2 = normalizeVerify({ ...raw, servingUnit: '玉', servingGrams: 200, servingSource: 'estimate', servingState: 'cooked' });
  assert.equal(v2.servingGrams, 80);
  assert.equal(v2.servingUnit, '玉');
  // 100 g あたりの表示で、1 回分が推定・状態が違う → 自動登録しない
  const v3 = normalizeVerify({ ...raw, basis: '100g', kcal: 348, protein: 8, fat: 1, carbs: 77, salt: 1, servingUnit: '玉', servingGrams: 200, servingSource: 'estimate', servingState: 'cooked' });
  assert.equal(judge({ ai: v3, off: null, userUrl: 'https://kudzu.jp/x', urlRead: true }).verdict, 'review');
  assert.ok(servingProblems(v3).some((x) => /調理前/.test(x)));
  // 以前の判定で「約」のまま登録したものは確認し直す
  assert.ok(needsReverify({ options: [{ label: '1玉（約200g）', f: 2 }] }));
  assert.ok(!needsReverify(item));
  // 確認し直し中の記録は、新しい登録で置き換わる（同じ単位がなければ同じ重さを g で）
  const e = { id: 'k', type: 'product', product: '葛うどん', seller: '天極堂', itemSource: 'reverify', amountLabel: '1玉（約200g）', factor: 2, date: '2026-11-29', timing: 'dinner', group: 'home' };
  const up = curateEntries([e], curatedItems({ items: [item] }));
  assert.equal(up[0].amountLabel, '200g');
  assert.equal(pendingProducts([e], [], []).length, 1);
});

import { packFromName, needsRejudge } from '../js/logic/verify.js';
test('内容量が商品名にあれば、1 回分が書かれていなくても内容量の割合で選べる（ポテトチップス）', () => {
  assert.equal(packFromName('REWE Beste Wahl Kesselchips Salt & Vinegar 150g'), 150);
  assert.equal(packFromName('Coca-Cola 1,5 l'), 1500);
  assert.equal(packFromName('Müsliriegel 4 x 25 g'), 100);
  assert.equal(packFromName('葛うどん'), 0);
  const v = normalizeVerify({ found: true, name: 'REWE Beste Wahl Kesselchips Salt & Vinegar 150g', state: 'as_sold', basis: '100g', kcal: 488, protein: 6, fat: 25.7, carbs: 55.9, fiber: 4, salt: 1.47, servingUnit: 'g', servingGrams: 30, servingSource: 'estimate', servingState: 'as_sold', packageGrams: 0 });
  assert.equal(v.packageGrams, 150);
  assert.deepEqual(servingProblems(v), []);
  const item = productFrom({ name: 'REWE Beste Wahl Kesselchips Salt & Vinegar', seller: 'Rewe' }, v, v, { checked: '2026-11-29', verifiedBy: 'user-web' });
  assert.deepEqual(item.options.map((o) => o.label), ['1/4袋（37.5g）', '1/3袋（50g）', '1/2袋（75g）', '1袋（150g）']);
  // 小分けの袋（お茶づけ 1 袋 6 g、箱 48 g）は、袋とパッケージを分ける
  const o2 = servingOptions({ servingUnit: '袋', servingGrams: 6, servingSource: 'estimate', packageGrams: 48 }).map((o) => o.label);
  assert.ok(o2.includes('1袋（約6g）') && o2.includes('1パッケージ（48g）'));
  // 以前の「推定です」の要確認は確認し直す
  assert.ok(needsRejudge({ state: 'review', reasons: ['確認できた出典が 1 つだけです', '1 回分の量がページに書かれていないため推定です'] }));
});

import { productKey as pKey } from '../js/logic/model.js';
test('確認済みの品目の古い写しは、確認し直し中に表示されない', async () => {
  const dishes = JSON.parse(await readFile(new URL('../data/dishes.json', import.meta.url)));
  const foods = { items: [] };
  const key = pKey('葛うどん', '天極堂');
  const oldCopy = { key, kind: 'product', name: '葛うどん', seller: '天極堂', nut: { kcal: 348 }, options: [{ label: '1玉（約200g）', f: 2 }], source: 'curated', lastOption: '150g' };
  // 確認し直し中（確認済みデータなし）: 古い写しは使わない
  assert.equal(buildCatalog(dishes, foods, [oldCopy], { items: [] }).get(key), undefined);
  // 新しい確認済みデータがあれば、それを前回の量つきで使う
  const fresh = { name: '葛うどん', seller: '天極堂', per100: [348, 7.8, 0.8, 77.3, 0, 0, 1], options: [{ label: '1食（80g）', f: 0.8 }] };
  const it = buildCatalog(dishes, foods, [oldCopy], { items: [fresh] }).get(key);
  assert.equal(it.options[0].label, '1食（80g）');
  assert.equal(it.lastOption, '150g');
});

import { optionsFor as optFor } from '../js/logic/model.js';
test('確認済みの品目は、麺の名前による目安（1玉 約200g）で量を上書きしない', () => {
  const curated = curatedItems({ items: [{ name: '葛うどん', seller: '天極堂', per100: [348, 7.8, 0.8, 77.3, 0, 0, 1], options: [{ label: '1食（80g）', f: 0.8 }, { label: '2食（160g）', f: 1.6 }, { label: '3食（240g）', f: 2.4 }] }] })[0];
  assert.deepEqual(optFor(curated).main.map((o) => o.label), ['1食（80g）', '2食（160g）', '3食（240g）']);
  assert.ok(!optFor(curated).main.some((o) => /玉/.test(o.label)));
  // 確認し直し中は g で選ぶ
  assert.ok(optFor({ kind: 'product', name: '葛うどん', source: 'user', reverify: true }).main.every((o) => /^\d+g$/.test(o.label)));
  // データベースの値など（確認済みでない）うどんは、従来どおり玉の目安
  assert.ok(optFor({ kind: 'product', name: '冷凍うどん', source: 'off' }).main.some((o) => /玉/.test(o.label)));
});
