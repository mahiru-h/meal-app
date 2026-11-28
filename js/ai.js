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
  constructor(message, { retry = false, auth = false } = {}) {
    super(message);
    this.retry = retry; // 混雑・時間切れなど、待てば成功しうるもの
    this.auth = auth;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function call(path, key, body, ms = 30000) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), ms);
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
      if (res.status === 429) throw new AIError(`無料枠の上限、または混雑（${msg}）`, { retry: true });
      if (res.status >= 500) throw new AIError(`AI が混雑しています（${msg}）`, { retry: true });
      if ([400, 401, 403].includes(res.status)) throw new AIError(`API キーを確認してください（${msg}）`, { auth: true });
      throw new AIError(msg);
    }
    return j;
  } catch (e) {
    if (e instanceof AIError) throw e;
    if (e.name === 'AbortError') throw new AIError('応答がありませんでした（時間切れ）', { retry: true });
    throw new AIError(`通信できませんでした（${e.message}）`, { retry: true });
  } finally {
    clearTimeout(timer);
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

/**
 * 大まかな商品名 → 候補（品目）の配列。
 * 混雑・時間切れは同じモデルで 1 回再試行し、それでも失敗したら次のモデル（軽い版）に切り替える。
 * @param {{onStatus?: (msg: string) => void}} opt
 */
export async function estimateProducts(name, seller, { onStatus } = {}) {
  const key = await getKey();
  if (!key) throw new AIError('設定画面で API キーを登録してください', { auth: true });
  // 旧版で保存したモデル（1 つだけ）の場合は、切り替え先を含む一覧を取り直す
  let models = await db.kvGet('geminiModels', null);
  if (!models || !models.length) models = await connect(key);
  const body = {
    contents: [{ role: 'user', parts: [{ text: buildPrompt(name, seller) }] }],
    generationConfig: { temperature: 0.2, responseMimeType: 'application/json', responseSchema: RESPONSE_SCHEMA },
  };
  let last;
  for (const [i, model] of models.entries()) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        if (i > 0 && attempt === 0) onStatus?.(`混雑のため軽いモデル（${model}）に切り替えています…`);
        const j = await call(`models/${model}:generateContent`, key, body);
        const text = j?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
        let parsed;
        try { parsed = JSON.parse(text); } catch { throw new AIError('AI の応答を読み取れませんでした', { retry: true }); }
        const list = (parsed.candidates || []).filter((c) => c && c.name && Number(c.kcal) >= 0);
        return { model, results: list.map((c) => ({ raw: c, item: itemFromAI(c, seller) })) };
      } catch (e) {
        last = e;
        if (!(e instanceof AIError) || !e.retry) throw e;
        if (attempt === 0) { onStatus?.('混雑のため再試行しています…'); await sleep(2500); }
      }
    }
  }
  throw last;
}
