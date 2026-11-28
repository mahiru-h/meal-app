// Gemini API の呼び出し（API キーは端末内 IndexedDB にのみ保存）
import { db } from './db.js';
import { pickModel, RESPONSE_SCHEMA, buildPrompt, itemFromAI } from './logic/ai.js';

const BASE = 'https://generativelanguage.googleapis.com/v1beta';

export const getKey = () => db.kvGet('geminiKey', '');
export const setKey = (k) => db.kvSet('geminiKey', String(k || '').trim());
export const getModel = () => db.kvGet('geminiModel', '');

export class AIError extends Error {}

async function call(path, key, body, ms = 20000) {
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
      if (res.status === 429) throw new AIError(`無料枠の上限に達しました（${msg}）`);
      if (res.status === 400 || res.status === 401 || res.status === 403) throw new AIError(`API キーを確認してください（${msg}）`);
      throw new AIError(msg);
    }
    return j;
  } catch (e) {
    if (e instanceof AIError) throw e;
    throw new AIError(e.name === 'AbortError' ? '応答がありませんでした（時間切れ）' : `通信できませんでした（${e.message}）`);
  } finally {
    clearTimeout(timer);
  }
}

/** 接続テスト: 使えるモデルを一覧し、使うモデルを決めて保存する */
export async function connect(key) {
  const j = await call('models?pageSize=200', key);
  const model = pickModel(j.models);
  if (!model) throw new AIError('使える Flash 系のモデルが見つかりませんでした');
  await db.kvSet('geminiModel', model);
  return model;
}

/** 大まかな商品名 → 候補（品目）の配列 */
export async function estimateProducts(name, seller) {
  const key = await getKey();
  if (!key) throw new AIError('設定画面で API キーを登録してください');
  const model = (await getModel()) || (await connect(key));
  const j = await call(`models/${model}:generateContent`, key, {
    contents: [{ role: 'user', parts: [{ text: buildPrompt(name, seller) }] }],
    generationConfig: { temperature: 0.2, responseMimeType: 'application/json', responseSchema: RESPONSE_SCHEMA },
  });
  const text = j?.candidates?.[0]?.content?.parts?.map((p) => p.text || '').join('') || '';
  let parsed;
  try { parsed = JSON.parse(text); } catch { throw new AIError('AI の応答を読み取れませんでした'); }
  return (parsed.candidates || []).filter((c) => c && c.name && Number(c.kcal) >= 0).map((c) => ({ raw: c, item: itemFromAI(c, seller) }));
}
