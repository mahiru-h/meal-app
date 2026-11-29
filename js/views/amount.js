// 量の選択 → 記録
import { h, mount, go, header, fmtDate, nav, toast } from '../ui.js';
import { state, addEntries, saveItem, updateEntry } from '../store.js';
import { timingLabel } from '../logic/prefs.js';
import { entryFromItem } from '../logic/model.js';
import { NUTRIENTS } from '../logic/nutrition.js';
import { searchProducts, fetchProduct, BusyError } from '../off.js';
import { getKey, estimateProducts } from '../ai.js';
import { itemFromOFF, productKey, GRAM_OPTIONS, optionsFor } from '../logic/model.js';

export function render(root, { date, timing, group }) {
  const item = nav.state.item;
  if (!item) return go(`#/entry/${date}/${timing}/${group}`);
  const editing = nav.state.editEntry || null; // 既存の記録の量を変更する場合

  const save = async (option) => {
    if (editing) {
      const fresh = entryFromItem({ date: editing.date, timing: editing.timing, group: editing.group, item, option });
      await updateEntry({ ...editing, ...fresh, id: editing.id, createdAt: editing.createdAt });
      if (item.source !== 'seed') await saveItem({ ...item, lastOption: option.label });
      nav.state.editEntry = null;
      nav.state.item = null;
      toast('更新しました');
      return go(`#/day/${editing.date}`);
    }
    const e = entryFromItem({ date, timing, group, item, option });
    await addEntries([e]);
    // 使った品目を保存（次回から候補に出る）。シードは量の記憶だけ
    await saveItem({ ...item, lastOption: option.label });
    nav.state.item = null;
    nav.state.draft = null;
    toast(`${e.name}（${option.label}）を記録しました`);
    go('#/');
  };

  const per = item.nut
    ? NUTRIENTS.filter((n) => ['kcal', 'protein', 'fat', 'carbs', 'salt'].includes(n.key)).map((n) => `${n.label} ${item.nut[n.key].toFixed(n.digits)}${n.unit}`).join(' / ')
    : '栄養はまだ取得していません（オンライン時に商品を選び直せます）';

  const opts = optionsFor(item);
  const optionButton = (o) => h('button', {
    class: `btn option${o.label === item.lastOption ? ' last' : ''}`,
    onclick: () => save(o),
  }, o.label, item.nut ? h('small', null, `${Math.round(item.nut.kcal * o.f)} kcal`) : null);

  mount(root, 
    header(editing ? '量を変更' : `${fmtDate(date)} ${timingLabel(timing)}`, { back: editing ? `#/edit/${editing.id}` : `#/entry/${date}/${timing}/${group}` }),
    h('section', { class: 'card' },
      h('div', { class: 'entry-name big' }, item.kind === 'dish' ? item.menuName || item.dishType : item.name),
      h('div', { class: 'muted' }, item.kind === 'dish' ? `料理名: ${item.dishType}` : item.seller ? `販売者名: ${item.seller}` : ''),
      h('p', { class: 'small muted' }, `${item.base || ''} あたり: ${per}`),
      item.estimated ? h('p', { class: 'small muted' }, '栄養は料理名の既定値による概算です') : null,
      item.source === 'ai' ? h('p', { class: 'small muted' }, '栄養と量は AI による仮の値です。アプリを開いている間に Web で確認し、正しい値に自動で置き換えます（設定画面の「商品データの確認」）。') : null,
      item.source === 'curated' ? h('p', { class: 'small muted' }, `確認済みのデータ${item.checked ? `（${item.checked} 確認）` : ''}`) : null,
      item.reverify ? h('p', { class: 'small muted' }, '正しい値を確認し直しています（設定画面の「商品データの確認」）。終わると、この記録も自動で置き換わります。') : null,
      item.warning ? h('p', { class: 'small', style: { color: 'var(--warn)' } }, `注意: ${item.warning}`) : null),
    h('h2', { class: 'pad' }, '量を選ぶ'),
    h('div', { class: 'options' }, opts.main.map(optionButton)),
    opts.more.length
      ? h('details', { class: 'pad more-options' },
        h('summary', null, 'グラムで選ぶ'),
        h('div', { class: 'options' }, opts.more.map(optionButton)))
      : null,
  );
}

/** 初めての商品を判定する: AI（キー登録時）と Open Food Facts を同時に検索し、届いた順に表示する */
export async function renderOFF(root, { date, timing, group }) {
  const q = nav.state.offQuery || { name: '', seller: '' };
  const replaceEntry = nav.state.offReplace || null; // 栄養未取得の記録を補完する場合
  const back = replaceEntry ? `#/edit/${replaceEntry.id}` : `#/entry/${date}/${timing}/${group}`;
  const hasKey = !!(await getKey());

  const nameInput = h('input', { type: 'text', value: q.name, placeholder: '商品名' });
  const sellerInput = h('input', { type: 'text', value: q.seller, placeholder: '販売者名（任意）' });
  const aiBox = h('div', { class: 'list' });
  const dbBox = h('div', { class: 'list' });

  const pick = async (item) => {
    if (replaceEntry) {
      const option = { label: replaceEntry.amountLabel, f: replaceEntry.factor || 1 };
      await saveItem(item);
      const fresh = entryFromItem({ date: replaceEntry.date, timing: replaceEntry.timing, group: replaceEntry.group, item, option });
      await updateEntry({ ...replaceEntry, ...fresh, id: replaceEntry.id, createdAt: replaceEntry.createdAt });
      nav.state.offReplace = null;
      toast('栄養を設定しました');
      return go(`#/day/${replaceEntry.date}`);
    }
    nav.state.item = item;
    go(`#/amount/${date}/${timing}/${group}`);
  };

  const card = (title, sub, right, onclick, tag) => h('button', { class: 'row-toggle', onclick },
    h('span', { class: 'grow' }, h('span', { class: 'entry-name' }, title, tag ? h('span', { class: 'tag' }, tag) : null), sub ? h('span', { class: 'entry-sub' }, sub) : null),
    h('span', { class: 'price' }, right));

  let runId = 0;
  const run = async () => {
    const id = ++runId;
    q.name = nameInput.value.trim();
    q.seller = sellerInput.value.trim();
    if (!q.name) return;

    // AI（5 秒以内に出た場合だけ表示。待たせない）
    if (hasKey) {
      mount(aiBox, h('p', { class: 'muted pad small' }, 'AI 候補を確認中（5 秒まで）…'));
      estimateProducts(q.name, q.seller, { fast: true, budgetMs: 5000 })
        .then(({ results, ms }) => {
          if (id !== runId) return;
          mount(aiBox, results.length
            ? results.map(({ item }) => card(
              item.name,
              [item.maker, item.options.slice(0, 2).map((o) => o.label).join(' / '), item.warning].filter(Boolean).join('・'),
              `${Math.round(item.nut.kcal)} kcal/100g`,
              () => pick(item),
              'AI 推定（仮）'))
            : h('p', { class: 'muted pad small' }, `AI は候補を挙げませんでした（${(ms / 1000).toFixed(1)} 秒）。`));
        })
        .catch((e) => { if (id === runId) mount(aiBox, h('p', { class: 'muted pad small' }, `AI 候補なし（${e.message}）`)); });
    }

    // データベース（Open Food Facts）
    mount(dbBox, h('p', { class: 'muted pad' }, 'データベースを検索しています…'));
    try {
      const list = (await searchProducts(q.name, q.seller)).slice(0, 8);
      if (id !== runId) return;
      mount(dbBox, list.length
        ? list.map(({ p, title, kcal }) => card(
          title,
          [p.brands, p.quantity].filter(Boolean).join('・'),
          kcal != null ? `${Math.round(kcal)} kcal/100g` : '栄養は選択時に取得',
          async (ev) => {
            let prod = p;
            if (kcal == null) {
              ev.currentTarget.classList.add('on');
              prod = (await fetchProduct(p.code)) || p; // 検索結果に栄養がなければ詳細を取得
            }
            pick(itemFromOFF(prod, q.seller));
          },
          '登録値'))
        : h('p', { class: 'muted pad' }, '該当する登録はありませんでした。'));
    } catch (e) {
      if (id === runId) mount(dbBox, h('p', { class: 'muted pad' }, e instanceof BusyError ? e.message : `検索できませんでした（${e.message}）。`));
    }
  };

  const fallback = replaceEntry ? null : h('button', {
    class: 'btn ghost wide',
    onclick: () => pick({ key: productKey(nameInput.value.trim(), sellerInput.value.trim()), kind: 'product', name: nameInput.value.trim(), seller: sellerInput.value.trim(), nut: null, options: GRAM_OPTIONS, base: '100g', source: 'user' }),
  }, '見つからないので仮の値で記録（後でアプリが Web で確認して置き換えます）');

  mount(root,
    header('商品を判定', { back }),
    h('section', { class: 'card' },
      h('div', { class: 'grid2' }, nameInput, sellerInput),
      h('button', { class: 'btn primary wide', onclick: run }, '再検索')),
    hasKey ? h('h2', { class: 'pad' }, 'AI の候補（仮の値）') : null,
    hasKey ? aiBox : null,
    h('h2', { class: 'pad' }, 'データベース（Open Food Facts）の登録値'),
    dbBox,
    h('div', { class: 'pad' }, fallback),
  );
  run();
}
