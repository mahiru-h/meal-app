// おすすめから除外する食材（レシピ名と材料の文字で判定する。純粋関数のみ）
import { normalize } from './suggest.js';

// 日本語・ドイツ語・英語（Mensa の英語名）の表記で判定する
export const EXCLUDE_OPTIONS = [
  { id: 'kimchi', label: 'キムチ', re: /キムチ|kimchi/i },
  { id: 'onion', label: '玉ねぎ', re: /玉ねぎ|たまねぎ|タマネギ|オニオン|zwiebel|onion/i },
  // 玉ねぎを除いてから判定する（後読みの正規表現は古い Safari で構文エラーになるため使わない）
  { id: 'negi', label: 'ねぎ', re: /ねぎ|ネギ|lauch|frühlingszwiebel|spring onion|leek/i, pre: (t) => t.replace(/玉ねぎ|たまねぎ|タマネギ/g, '') },
  { id: 'eggplant', label: '茄子', re: /茄子|ナス|aubergine|eggplant/i },
  { id: 'mushroom', label: 'きのこ', re: /きのこ|キノコ|しめじ|しいたけ|椎茸|えのき|まいたけ|マッシュルーム|pilz|champignon|mushroom|funghi/i },
  { id: 'raw_fish', label: '生魚', re: /刺身|生魚|寿司|ポキ|sashimi|sushi|poke/i },
  { id: 'soft_egg', label: '半熟卵・生卵', re: /半熟|温泉卵|生卵|卵かけ|カルボナーラ|carbonara/i },
  { id: 'bone_meat', label: '骨付き肉', re: /骨付き|手羽|スペアリブ|mit knochen|spare ?ribs?/i },
  { id: 'fatty_meat', label: '脂の多い肉', re: /豚バラ|バラ肉|schweinebauch|bauchfleisch|eisbein|pork belly/i },
  { id: 'pork', label: '豚肉', re: /豚|ポーク|ベーコン|ハム|schwein|schinken|speck|pork|bacon|\bham\b|sausage|wurst|salami/i },
  { id: 'chicken', label: '鶏肉', re: /鶏|チキン|親子|hähnchen|huhn|geflügel|chicken|pollo/i },
  { id: 'beef', label: '牛肉', re: /牛(?!乳)|ビーフ|rind|beef/i },
  { id: 'fish', label: '魚介', re: /魚|鮭|サーモン|ツナ|しらす|lachs|thunfisch|fisch|fish|salmon|tuna|shrimp|garnelen|gamberetti/i },
  { id: 'egg', label: '卵', re: /卵|たまご|玉子|\begg|\beier?\b/i },
  { id: 'tofu', label: '豆腐', re: /豆腐|tofu/i },
  { id: 'dairy', label: '乳製品', re: /牛乳|チーズ|ヨーグルト|クリーム|バター|スキール|クワルク|milch|käse|joghurt|sahne|butter|quark|skyr|cheese|cream|yog(h)?urt|mozzarella/i },
  { id: 'spicy', label: '辛いもの', re: /辛|豆板醤|ラー油|花椒|唐辛子|チリ|キムチ|chili|scharf|spicy|arrabiata/i },
  { id: 'noodle', label: '麺類', re: /麺|うどん|そば|ラーメン|パスタ|スパゲッティ|noodle|nudel|pasta|spaghetti|spätzle/i },
  { id: 'rice', label: 'ご飯もの', re: /ご飯|ごはん|丼|炒飯|おにぎり|\brice\b|reis/i },
  { id: 'bread', label: 'パン', re: /パン|トースト|サンド|brot|brötchen|bread|toast/i },
];

/** 既定で常に除外するもの（これまでに伺った苦手・食べられないもの） */
export const DEFAULT_EXCLUDED = ['kimchi', 'onion', 'negi', 'eggplant', 'mushroom', 'raw_fish', 'soft_egg', 'bone_meat', 'fatty_meat'];

/** 「玉ねぎなし」「玉ねぎの代わりにキャベツ」のような否定表現は判定から外す */
export function stripNegations(text) {
  return String(text || '')
    .replace(/[^、・，,（）()\s]*?(なし|抜き|不使用)/g, ' ')
    .replace(/[^、・，,（）()\s]*?の代わりに/g, ' ')
    .replace(/\bohne\s+\S+/gi, ' ');
}

/** レシピ（または Mensa の料理）の判定用テキスト */
export function recipeText(r) {
  const parts = [r.name, r.sub, ...(r.ingredients || []).map((i) => i.n)];
  if (r.mensa) parts.push(r.mensa.name, ...(r.mensa.with || []), ...(r.mensa.de || []));
  return stripNegations(parts.filter(Boolean).join(' / '));
}

/**
 * 除外に当たるか。当たった理由（ラベルまたは語）を返し、当たらなければ null
 * @param {{ids?: string[], words?: string[]}} ex
 */
export function exclusionHit(r, ex) {
  const text = recipeText(r);
  for (const id of ex?.ids || []) {
    const o = EXCLUDE_OPTIONS.find((x) => x.id === id);
    if (o && o.re.test(o.pre ? o.pre(text) : text)) return o.label;
  }
  const norm = normalize(text);
  for (const w of ex?.words || []) {
    const nw = normalize(w);
    if (nw && norm.includes(nw)) return w;
  }
  // 旧形式の目印（contains）
  if ((r.contains || []).some((c) => (ex?.ids || []).includes(c))) return r.contains.join(',');
  return null;
}

/** 常に除外（設定）と、今日だけ除外を合わせる */
export function mergeExclusions(settings, today, todayKey) {
  const t = today && today.date === todayKey ? today : { ids: [], words: [] };
  return {
    ids: [...new Set([...(settings?.excluded || []), ...(t.ids || [])])],
    words: [...new Set([...(settings?.excludeWords || []), ...(t.words || [])].filter(Boolean))],
  };
}
