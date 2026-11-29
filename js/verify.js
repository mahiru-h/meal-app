// 正しい値の確認: アプリが画面に表示されている間だけ、登録待ちの商品を 1 件ずつ自動で確認する
// （iPhone のホーム画面アプリは、裏に回ると動けないため。戻ると続きから再開する）
import { db } from './db.js';
import { state, addLocalProduct, removeLocalProduct, updateEntry } from './store.js';
import { getKey, groundedLookup, AIError } from './ai.js';
import { searchProducts } from './off.js';
import { curatedItems } from './logic/model.js';
import { toKey } from './logic/dates.js';
import {
  pendingProducts, buildVerifyPrompt, parseVerify, normalizeVerify, offValues, judge, productFrom, nextToVerify, nextRetryAt, retryDelay, DAILY_LIMIT, shortError, verifyKey, needsReverify, needsRejudge,
} from './logic/verify.js';

const listeners = new Set();
export const onVerifyChange = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
// 通知中に購読の追加・解除があっても、その時点の一覧にだけ通知する
const emit = (msg) => [...listeners].forEach((fn) => { try { fn(msg); } catch (e) { console.warn(e); } });

let records = null; // key → { state, tries, nextAt, url, result, reasons, error, updatedAt }
let current = null; // 確認中の商品
let ctrl = null;
let timer = null;

async function load() {
  records ||= (await db.kvGet('verifyRecords', null)) || {};
  return records;
}
async function save(key, patch) {
  await load();
  records[key] = { ...(records[key] || {}), ...patch, updatedAt: Date.now() };
  await db.kvSet('verifyRecords', records);
  emit();
}

export const pendingList = () => pendingProducts(state.entries, state.savedItems, curatedItems(state.products));

export async function verifyStatus() {
  await load();
  const count = await db.kvGet('verifyCount', null);
  const today = toKey(new Date());
  return {
    pending: pendingList(),
    records,
    current,
    usedToday: count && count.date === today ? count.n : 0,
    limit: DAILY_LIMIT,
    hasKey: !!(await getKey()),
    done: state.localProducts,
    nextRetry: nextRetryAt(pendingList(), records),
  };
}

const canRun = () => document.visibilityState === 'visible' && navigator.onLine;

async function countUse() {
  const today = toKey(new Date());
  const c = await db.kvGet('verifyCount', null);
  const n = c && c.date === today ? c.n : 0;
  if (n >= DAILY_LIMIT) return false;
  await db.kvSet('verifyCount', { date: today, n: n + 1 });
  return true;
}

/** Open Food Facts で名前が十分に近い商品を 1 件 */
async function offLookup(p) {
  try {
    const hits = await searchProducts(p.name, p.seller);
    const top = hits.find((x) => x.score >= 0.5 && x.kcal != null);
    return top ? offValues(top.p) : null;
  } catch {
    return null;
  }
}

/** 1 件を確認し、自動登録・要確認・見つからないのいずれかにする */
async function verifyOne(p) {
  const rec = records[p.key] || {};
  current = p;
  emit();
  ctrl = new AbortController();
  try {
    const off = rec.url ? null : await offLookup(p);
    let ai = null;
    let found = { web: [], urls: [] };
    let aiError = '';
    try {
      // このキーで Web 検索が使えないと分かった日は、検索を試さない（URL を貼ったものは URL の読み取りだけで確認する）
      const today = toKey(new Date());
      if (!rec.url && (await db.kvGet('noSearchDate', '')) === today) throw new AIError('このキーの無料枠では Web 検索が使えません', { tool: true, noSearch: true });
      const r = await groundedLookup(buildVerifyPrompt(p.name, p.seller, rec.url), { signal: ctrl.signal, urlOnly: !!rec.url });
      found = r;
      ai = normalizeVerify(parseVerify(r.text));
      if (!ai) aiError = 'AI の応答を読み取れませんでした';
    } catch (e) {
      if (e?.paused || e?.auth) throw e;
      if (e?.noSearch) await db.kvSet('noSearchDate', toKey(new Date()));
      if (!off) throw e;
      aiError = shortError(e.message);
    }
    const urlRead = !!rec.url && found.urls.some((u) => u.ok);
    const j = judge({ ai, off, userUrl: rec.url || '', urlRead, name: p.name });
    const web = ai && ai.found !== false ? {
      ...ai,
      url: (urlRead && rec.url) || (/^https?:\/\//.test(ai.sourceUrl || '') ? ai.sourceUrl : '') || found.web[0]?.uri || '',
      site: found.web.map((w) => w.title).filter(Boolean).slice(0, 3).join('、'),
    } : null;
    const result = { web, off, model: found.model || '', aiError };
    await save(p.key, { name: p.name, seller: p.seller, state: j.verdict, result, reasons: j.reasons, tries: 0, error: '' });
    if (j.verdict === 'auto') {
      await accept(p, 'web');
      await save(p.key, { auto: true });
    }
  } catch (e) {
    if (e instanceof AIError && e.paused) {
      await save(p.key, { state: 'waiting' });
    } else if (e instanceof AIError && e.auth) {
      await save(p.key, { state: 'waiting', error: e.message });
      throw e;
    } else if (e instanceof AIError && e.tool) {
      // 検索・URL 読み取りが使えない: 再試行しても同じなので、URL の貼り付けを案内する
      await save(p.key, { name: p.name, seller: p.seller, state: 'notfound', error: shortError(e.message), reasons: [e.noSearch ? 'Web 検索が使えないため確認できませんでした' : '確認できませんでした'] });
    } else {
      const tries = (rec.tries || 0) + 1;
      const delay = retryDelay(tries);
      await save(p.key, delay == null
        ? { state: 'notfound', tries, error: shortError(e.message), reasons: ['何度か試しましたが確認できませんでした'] }
        : { state: 'retry', tries, nextAt: Date.now() + delay, error: shortError(e.message) });
    }
  } finally {
    current = null;
    ctrl = null;
    emit();
  }
}

/**
 * 確認した値で登録する。from: 'web' | 'off'
 * @returns 置き換えた記録の件数
 */
export async function accept(p, from = 'web', manual = false) {
  await load();
  const r = records[p.key]?.result || {};
  const values = from === 'off' ? r.off : r.web;
  if (!values) throw new Error('登録できる値がありません');
  // 1 回分の量は Web で確認した値を使う（Open Food Facts の値で登録する場合も、あれば使う）
  const serving = r.web?.servingGrams ? r.web : { servingUnit: '', servingGrams: 0, packageGrams: values.packageGrams };
  const item = productFrom(p, values, serving, {
    url: values.url || '', checked: toKey(new Date()), verifiedBy: `${manual ? 'user' : 'auto'}-${from}`,
    source: from === 'off' ? 'Open Food Facts' : (r.web?.site || 'Web'),
  });
  const n = await addLocalProduct(item);
  await save(p.key, { state: 'done' });
  emit({ applied: p, replaced: n });
  return n;
}

/** 手動で採用（要確認の画面から） */
export async function acceptManual(key, from) {
  await load();
  const p = pendingList().find((x) => x.key === key) || { key, name: records[key]?.name, seller: records[key]?.seller || '' };
  return accept(p, from, true);
}

export const reject = (key) => save(key, { state: 'rejected' });

/** 商品ページの URL を指定して確認し直す */
export async function retryWithUrl(key, url) {
  await save(key, { state: 'waiting', url: url.trim(), tries: 0, nextAt: 0 });
  kick(0);
}

export async function retryNow(key) {
  await save(key, { state: 'waiting', tries: 0, nextAt: 0 });
  kick(0);
}

/** 再試行待ちのものを、待ち時間を飛ばしてすぐに確認する（失敗回数はそのまま） */
export async function retryAllNow() {
  await load();
  for (const p of pendingList()) if (records[p.key]?.state === 'retry') records[p.key] = { ...records[p.key], state: 'waiting', nextAt: 0 };
  await db.kvSet('verifyRecords', records);
  emit();
  kick(0);
}

async function tick() {
  timer = null;
  if (current || !canRun()) return;
  if (!(await getKey())) return;
  await load();
  const pending = pendingList();
  const p = nextToVerify(pending, records);
  if (!p) {
    // 再試行待ちだけのときは、その時刻に起きる（アプリを開いたままでも再試行が始まるように）
    const at = nextRetryAt(pending, records);
    if (at != null) kick(Math.max(1000, at - Date.now() + 500));
    return;
  }
  if (!(await countUse())) return;
  try {
    await verifyOne(p);
  } catch (e) {
    return; // キーの問題: 次に画面に戻ったときに再開
  }
  kick(5000);
}

function kick(ms = 3000) {
  if (timer) clearTimeout(timer);
  timer = setTimeout(tick, ms);
}

/**
 * 登録済みの商品を確認し直す: 登録を外し、その商品の記録を「確認し直し中」にして、もう一度確認する。
 * 以前に貼った URL があればそれを使う
 */
export async function reverify(name, seller = '') {
  await load();
  const key = verifyKey(name, seller);
  const url = records[key]?.url || state.localProducts.find((f) => f.name === name && (f.seller || '') === (seller || ''))?.url || '';
  await removeLocalProduct(name, seller);
  for (const e of state.entries) {
    if (e.type === 'product' && e.product === name && (e.seller || '') === (seller || '') && e.itemSource === 'curated') {
      await updateEntry({ ...e, itemSource: 'reverify' });
    }
  }
  // 以前の判定で URL から確認したものは同じ URL で確認する（Web 検索で見つけた出典は URL として扱わない）
  const userUrl = records[key]?.url || '';
  await save(key, { name, seller, state: 'waiting', tries: 0, nextAt: 0, url: userUrl, result: null, reasons: [], error: '', auto: false });
  emit();
  kick(0);
  return url;
}

/** 以前の判定で、1 回分の量を推定のまま自動登録したものを確認し直す（1 回だけ） */
async function migrate() {
  if (await db.kvGet('verifyMigrated2', false)) return;
  for (const f of [...state.localProducts]) if (needsReverify(f)) await reverify(f.name, f.seller || '');
  await db.kvSet('verifyMigrated2', true);
}

/** 内容量が分かっているのに「1 回分が推定」で要確認になったものを、新しい判定で確認し直す（1 回だけ） */
async function migrate3() {
  if (await db.kvGet('verifyMigrated3', false)) return;
  await load();
  for (const [k, r] of Object.entries(records)) if (needsRejudge(r)) records[k] = { ...r, state: 'waiting', tries: 0, nextAt: 0 };
  await db.kvSet('verifyRecords', records);
  await db.kvSet('verifyMigrated3', true);
  emit();
}

/** 起動時に呼ぶ。画面に表示されている間だけ進め、裏に回ったら中断する */
export function startVerifier() {
  migrate().then(migrate3).catch((e) => console.warn('migrate', e));
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') kick(2000);
    else ctrl?.abort();
  });
  window.addEventListener('online', () => kick(2000));
  kick(4000);
}
