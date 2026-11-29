// アプリ全体の状態（記録はメモリに全件保持。1 年分でも数千件なので軽い）
import { db } from './db.js';
import { buildCatalog, curatedItems, curateEntries, isProvisional } from './logic/model.js';
import { mergeProducts } from './logic/verify.js';
import { DEFAULT_TEMPLATE } from './logic/prefs.js';
import { DEFAULT_EXCLUDED } from './logic/exclude.js';
import { toKey } from './logic/dates.js';

export const DEFAULT_SETTINGS = {
  mode: 'healthy',
  kcal: 1950,
  weight: 50,
  height: 152,
  age: 26,
  suggestDays: 14,
  listSize: 10,
  excluded: [...DEFAULT_EXCLUDED],
  excludeWords: [],
  excludeVersion: 2,
};

export const state = {
  entries: [],
  catalog: new Map(),
  savedItems: [],
  settings: { ...DEFAULT_SETTINGS },
  dishes: null,
  foods: null,
  recipes: [],
  products: { items: [] },
  remoteProducts: { items: [] },
  localProducts: [],
  online: navigator.onLine,
};

async function loadJson(path) {
  const res = await fetch(path);
  if (!res.ok) throw new Error(`${path}: ${res.status}`);
  return res.json();
}

export async function init() {
  const [dishes, foods, recipes, products, entries, items, settings, localProducts] = await Promise.all([
    loadJson('data/dishes.json'),
    loadJson('data/foods.json'),
    loadJson('data/recipes.json'),
    loadJson('data/products.json').catch(() => ({ items: [] })),
    db.all('entries'),
    db.all('items'),
    db.kvGet('settings', null),
    db.kvGet('localProducts', []),
  ]);
  state.dishes = dishes;
  state.foods = foods;
  state.recipes = recipes.recipes;
  state.entries = entries;
  state.savedItems = items;
  state.settings = { ...DEFAULT_SETTINGS, ...(settings || {}) };
  // 旧版の設定にはキムチがないので一度だけ追加する
  if ((state.settings.excludeVersion || 1) < 2) {
    state.settings.excluded = [...new Set([...(state.settings.excluded || []), 'kimchi'])];
    state.settings.excludeWords ||= [];
    state.settings.excludeVersion = 2;
    await db.kvSet('settings', state.settings);
  }
  state.remoteProducts = products;
  state.localProducts = localProducts || [];
  state.products = mergeProducts(products, state.localProducts);
  rebuildCatalog();
  state.curatedApplied = await applyCurated();
}

/** 確認済みの商品が増えていたら、仮の値で記録したものを置き換える（起動時） */
async function applyCurated() {
  const provisionalKeys = new Set(state.savedItems.filter(isProvisional).map((it) => it.key));
  const updated = curateEntries(state.entries, curatedItems(state.products), provisionalKeys);
  if (!updated.length) return 0;
  await db.putMany('entries', updated);
  const byId = new Map(updated.map((e) => [e.id, e]));
  state.entries = state.entries.map((e) => byId.get(e.id) || e);
  return updated.length;
}

/** アプリ内で確認した商品を追加し、仮の値の記録を置き換える。置き換えた記録の件数を返す */
export async function addLocalProduct(item) {
  state.localProducts = [...state.localProducts.filter((f) => !(f.name === item.name && (f.seller || '') === (item.seller || ''))), item];
  await db.kvSet('localProducts', state.localProducts);
  state.products = mergeProducts(state.remoteProducts, state.localProducts);
  rebuildCatalog();
  return applyCurated();
}

/** アプリ内で確認した商品を外す（確認し直すとき） */
export async function removeLocalProduct(name, seller) {
  state.localProducts = state.localProducts.filter((f) => !(f.name === name && (f.seller || '') === (seller || '')));
  await db.kvSet('localProducts', state.localProducts);
  state.products = mergeProducts(state.remoteProducts, state.localProducts);
  rebuildCatalog();
}

export function rebuildCatalog() {
  state.catalog = buildCatalog(state.dishes, state.foods, state.savedItems, state.products);
}

/* ---------- 記録 ---------- */

export const entriesOn = (date) => state.entries.filter((e) => e.date === date);

export async function addEntries(list) {
  await db.putMany('entries', list);
  state.entries.push(...list);
}

export async function updateEntry(e) {
  await db.put('entries', e);
  const i = state.entries.findIndex((x) => x.id === e.id);
  if (i >= 0) state.entries[i] = e;
  else state.entries.push(e);
}

export async function deleteEntries(ids) {
  await db.delMany('entries', ids);
  const set = new Set(ids);
  state.entries = state.entries.filter((e) => !set.has(e.id));
}

/* ---------- 品目 ---------- */

export async function saveItem(item) {
  const toSave = { ...item, updatedAt: Date.now() };
  await db.put('items', toSave);
  const i = state.savedItems.findIndex((x) => x.key === item.key);
  if (i >= 0) state.savedItems[i] = toSave;
  else state.savedItems.push(toSave);
  state.catalog.set(item.key, toSave);
}

export async function saveItems(items) {
  const list = items.map((it) => ({ ...it, updatedAt: Date.now() }));
  await db.putMany('items', list);
  const map = new Map(state.savedItems.map((x) => [x.key, x]));
  for (const it of list) map.set(it.key, it);
  state.savedItems = [...map.values()];
  rebuildCatalog();
}

/* ---------- 設定・好み ---------- */

export async function saveSettings(patch) {
  state.settings = { ...state.settings, ...patch };
  await db.kvSet('settings', state.settings);
}

export async function getTemplate() {
  return (await db.kvGet('template', null)) || structuredClone(DEFAULT_TEMPLATE);
}

export async function saveTemplate(t) {
  await db.kvSet('template', t);
}

/** 今日の好み（今日変更していなければテンプレート） */
export async function getActivePrefs() {
  const template = await getTemplate();
  const today = await db.kvGet('todayPrefs', null);
  if (today && today.date === toKey(new Date())) {
    return { prefs: today.prefs, fromTemplate: JSON.stringify(today.prefs) === JSON.stringify(template), template };
  }
  return { prefs: structuredClone(template), fromTemplate: true, template };
}

export async function setTodayPrefs(prefs) {
  await db.kvSet('todayPrefs', { date: toKey(new Date()), prefs });
}
