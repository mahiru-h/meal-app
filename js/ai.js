// Gemini API の呼び出し（API キーは端末内 IndexedDB にのみ保存）
import { db } from './db.js';
import { pickModels, RESPONSE_SCHEMA, buildPrompt, itemFromAI } from './logic/ai.js';

const BASE = 'https://generativelanguage.googleapis.com/v1beta';

export const getKey = () => db.kvGet('geminiKey', '');
export const setKey = (k) => db.kvSet('geminiKey', String(k || '').trim());
export async function getModels() {
  const list = await db.kvGet('geminiModels', null);
  if (list && list.length) return list;
  const one = await db.kvGet('geminiModel', '');
  return one ? [one] : [];
}
export const getModel = async () => (await getModels())[0] || '';

export class AIError extends Error {
  constructor(message, { retry = false, auth = false, config = false, paused = false, tool = false } = {}) {
    super(message);
    this.paused = paused; // アプリが裏に回ったため中断した
    this.tool = tool; // このモデルでは検索・URL 読み取りが使えない
    this.retry = retry; // 混雑・時間切れなど、待てば成功しうるもの
    this.auth = auth;
    this.config = config; // モデルが設定（思考の制御）に対応していない
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(path, key, body, ms = 30000, outer = null) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
  const onOuter = () => ctrl.abort();
  outer?.addEventListener('abort', onOuter);
  try {
    const res = await fetch(`${BASE}/${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'x-goog-api-key': key, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: ctrl.signal,
    });
    const j = await res.json().catch(() => null);
    if (!res.ok) {
      const msg = j?.error?.message || `HTTP ${res.status}`;
      if (res.status === 429 && /limit: 0\b/.test(msg)) throw new AIError(`このモデルは無料枠では使えません（${msg}）`, { tool: true });
      if (res.status === 429) throw new AIError(`無料枠の上限、または混雑（${msg}）`, { retry: true });
      if (res.status >= 500) throw new AIError(`AI が混雑しています（${msg}）`, { retry: true });
      if (res.status === 400 && /thinking/i.test(msg)) throw new AIError(msg, { config: true });
      if ([400, 403, 429].includes(res.status) && /search|ground|url.?context|tool/i.test(msg)) throw new AIError(msg, { tool: true });
      if ([400, 401, 403].includes(res.status)) throw new AIError(`API キーを確認してください（${msg}）`, { auth: true });
      throw new AIError(msg);
    }
    return j;
  } catch (e) {
    if (e instanceof AIError) throw e;
    if (e.name === 'AbortError') {
      if (outer?.aborted) throw new AIError('中断しました', { retry: true, paused: true });
      throw new AIError('応答がありませんでした（時間切れ）', { retry: true });
    }
    throw new AIError(`通信できませんでした（${e.message}）`, { retry: true });
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener('abort', onOuter);
  }
}

/** 接続テスト: 使えるモデルを一覧し、優先順（通常版 → 軽い版）を保存する */
export async function connect(key) {
  const j = await call('models?pageSize=200', key);
  const models = pickModels(j.models);
  if (!models.length) throw new AIError('使える Flash 系のモデルが見つかりませんでした');
  await db.kvSet('geminiModels', models);
  await db.kvSet('geminiModel', models[0]);
  return models;
}

const parse = (j) => {
  const text = j?.candidates?.[0]?.content?.parts?.filter((p) => !p.thought).map((p) => p.text || '').join('') || '';
  try { return JSON.parse(text); } catch { throw new AIError('AI の応答を読み取れませんでした', { retry: true }); }
};

/** 応答時間の記録（直近 30 回）。設定画面で 5 秒以内に出た割合を見る */
async function logTiming(ms, ok) {
  const list = (await db.kvGet('aiStats', [])).slice(-29);
  list.push({ at: Date.now(), ms: Math.round(ms), ok });
  await db.kvSet('aiStats', list);
}
export const getStats = () => db.kvGet('aiStats', []);

/**
 * 大まかな商品名 → 候補（品目）の配列。
 * fast: 入力中に使う。軽いモデルを 1 回だけ呼び、budgetMs（既定 5 秒）で打ち切る。思考（推論）は最小にする。
 * 既定（fast でない）: 背景処理用。混雑・時間切れは再試行し、次のモデルに切り替える。
 */
export async function estimateProducts(name, seller, { onStatus, fast = false, budgetMs = 5000 } = {}) {
  const key = await getKey();
  if (!key) throw new AIError('設定画面で API キーを登録してください', { auth: true });
  // 旧版で保存したモデル（1 つだけ）の場合は、切り替え先を含む一覧を取り直す
  let models = await db.kvGet('geminiModels', null);
  if (!models || !models.length) models = await connect(key);
  const lite = models.find((m) => /lite/i.test(m));
  const order = fast ? [lite || models[0]] : models;
  const noThinkCfg = await db.kvGet('aiNoThinkingConfig', false);
  const makeBody = (withThinking) => ({
    contents: [{ role: 'user', parts: [{ text: buildPrompt(name, seller) }] }],
    generationConfig: {
      temperature: 0.2, responseMimeType: 'application/json', responseSchema: RESPONSE_SCHEMA,
      ...(withThinking ? { thinkingConfig: { thinkingBudget: 0 } } : {}),
    },
  });
  const t0 = performance.now();
  let last;
  for (const [i, model] of order.entries()) {
    const attempts = fast ? 1 : 2;
    for (let attempt = 0; attempt < attempts; attempt++) {
      const left = fast ? budgetMs - (performance.now() - t0) : 30000;
      if (left <= 0) break;
      try {
        if (i > 0 && attempt === 0) onStatus?.(`混雑のため ${model} に切り替えています…`);
        let j;
        try {
          j = await call(`models/${model}:generateContent`, key, makeBody(!noThinkCfg), left);
        } catch (e) {
          if (!(e instanceof AIError) || !e.config) throw e;
          await db.kvSet('aiNoThinkingConfig', true); // 思考の制御に非対応のモデル: 以後は付けない
          j = await call(`models/${model}:generateContent`, key, makeBody(false), Math.max(500, budgetMs - (performance.now() - t0)));
        }
        const parsed = parse(j);
        const list = (parsed.candidates || []).filter((c) => c && c.name && Number(c.kcal) >= 0);
        const ms = performance.now() - t0;
        if (fast) await logTiming(ms, true);
        return { model, ms, results: list.map((c) => ({ raw: c, item: itemFromAI(c, seller) })) };
      } catch (e) {
        last = e;
        if (!(e instanceof AIError) || !e.retry) { if (fast) await logTiming(performance.now() - t0, false); throw e; }
        if (!fast && attempt === 0) { onStatus?.('混雑のため再試行しています…'); await sleep(2500); }
      }
    }
  }
  if (fast) {
    await logTiming(performance.now() - t0, false);
    throw new AIError(`${Math.round(budgetMs / 1000)} 秒以内に候補を出せませんでした`, { retry: true });
  }
  throw last;
}

/* ---------- 正しい値の確認（Google 検索・URL 読み取りつき） ---------- */

/**
 * 検索・URL 読み取りに使うモデルの順番。
 * 無料枠で Google 検索が使えるのは Gemini 2.5 Flash / Flash-Lite（1 日 500 回まで、両者で共有）なので先に試す。
 */
export function groundingOrder(allNames, saved = []) {
  const names = allNames.map((n) => n.replace(/^models\//, '')).filter((n) => !/image|tts|audio|live|embed|vision|exp/i.test(n));
  const pick = (re) => names.filter((n) => re.test(n));
  return [...new Set([...pick(/^gemini-2\.5-flash$/), ...pick(/^gemini-2\.5-flash-lite$/), ...saved, ...pick(/^gemini-2\.5-flash/)])];
}

/**
 * プロンプトを、Google 検索と URL 読み取りを有効にして送る。
 * @returns {{ model, ms, text, web: {uri,title}[], urls: {url, ok}[] }}
 */
export async function groundedLookup(prompt, { signal, urlOnly = false } = {}) {
  const key = await getKey();
  if (!key) throw new AIError('設定画面で API キーを登録してください', { auth: true });
  let order = urlOnly ? await getModels() : await db.kvGet('groundModels2', null);
  if (!order || !order.length) {
    const j = await call('models?pageSize=200', key, null, 20000, signal);
    const all = (j.models || []).filter((m) => (m.supportedGenerationMethods || []).includes('generateContent')).map((m) => m.name);
    order = groundingOrder(all, await getModels());
    await db.kvSet('groundModels2', order);
  }
  const body = {
    contents: [{ role: 'user', parts: [{ text: prompt }] }],
    tools: urlOnly ? [{ url_context: {} }] : [{ google_search: {} }, { url_context: {} }],
    generationConfig: { temperature: 0 },
  };
  const t0 = performance.now();
  let last;
  let toolFails = 0;
  for (const model of order) {
    try {
      const j = await call(`models/${model}:generateContent`, key, body, 60000, signal);
      const cand = j?.candidates?.[0] || {};
      const text = (cand.content?.parts || []).filter((p) => !p.thought).map((p) => p.text || '').join('');
      const web = (cand.groundingMetadata?.groundingChunks || []).map((c) => c.web).filter(Boolean).map((w) => ({ uri: w.uri || '', title: w.title || '' }));
      const urls = (cand.urlContextMetadata?.urlMetadata || cand.url_context_metadata?.url_metadata || []).map((u) => ({
        url: u.retrievedUrl || u.retrieved_url || '',
        ok: /SUCCESS/i.test(u.urlRetrievalStatus || u.url_retrieval_status || ''),
      }));
      if (!urlOnly && order[0] !== model) await db.kvSet('groundModels2', [model, ...order.filter((m) => m !== model)]);
      return { model, ms: performance.now() - t0, text, web, urls };
    } catch (e) {
      last = e;
      if (!(e instanceof AIError) || e.auth || e.paused) throw e;
      if (e.tool) toolFails++;
      // 検索が使えないモデル・混雑は次のモデルへ
    }
  }
  if (toolFails === order.length) {
    throw new AIError(urlOnly ? 'このキーでは URL の読み取りが使えません' : 'このキーの無料枠では Web 検索が使えません', { tool: true, noSearch: !urlOnly });
  }
  throw last || new AIError('検索に使えるモデルがありません');
}
