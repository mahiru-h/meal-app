// 設定
import { h, mount, header, toast, shareFile } from '../ui.js';
import { state, saveSettings, saveItems } from '../store.js';
import { MODES, dailyTargets } from '../logic/nutrition.js';
import { EXCLUDE_OPTIONS } from '../logic/exclude.js';
import { entriesToCSV, parseFoodsCSV, FOOD_TEMPLATE } from '../logic/csv.js';
import { itemFromImport, isProvisional, findCurated, curatedItems } from '../logic/model.js';
import { toKey } from '../logic/dates.js';
import { sync, mensaStatus } from '../sync.js';
import { APP_VERSION } from '../version.js';
import { getKey, setKey, getModels, connect, estimateProducts, getStats } from '../ai.js';
import { AI_TESTS, withinTolerance } from '../logic/ai.js';

export async function render(root) {
  const s = state.settings;
  const t = dailyTargets(s);
  const status = await mensaStatus();
  const aiKey = await getKey();
  const aiModel = (await getModels()).join(' → ');
  const aiStats = await getStats();

  const num = (key, label, unit, step = 1) => {
    const el = h('input', {
      type: 'number', inputmode: 'decimal', step, value: s[key],
      onchange: async () => { const v = Number(el.value); if (v > 0) { await saveSettings({ [key]: v }); toast('保存しました'); render(root); } },
    });
    return h('label', { class: 'field inline' }, h('span', null, label), el, h('span', { class: 'muted' }, unit));
  };

  const fileInput = h('input', {
    type: 'file', accept: '.csv,text/csv', hidden: true,
    onchange: async () => {
      const f = fileInput.files[0];
      if (!f) return;
      const { items, errors } = parseFoodsCSV(await f.text());
      const converted = items.map((r) => itemFromImport(r, state.dishes));
      if (converted.length) await saveItems(converted);
      toast(`${converted.length} 件を取り込みました${errors.length ? `（${errors.length} 件エラー）` : ''}`);
      if (errors.length) importLog.textContent = errors.join('\n');
      fileInput.value = '';
    },
  });
  const importLog = h('pre', { class: 'small muted' });

  mount(root, 
    header('設定'),
    h('section', { class: 'card' },
      h('h2', null, '栄養バランスのモード'),
      h('div', { class: 'list' }, Object.entries(MODES).map(([id, m]) => h('button', {
        class: `row-toggle radio${s.mode === id ? ' on' : ''}`,
        onclick: async () => { await saveSettings({ mode: id }); toast(`${m.label}にしました`); render(root); },
      }, h('span', { class: 'check' }), h('span', { class: 'grow' }, m.label)))),
      h('p', { class: 'small muted' }, 'テスト期間モード: 朝食 €3 以内（調理は週 2 回・10 分以内まで）、昼食・夕食は €5 以内・30 分以内の簡素な組み合わせを優先します。')),
    h('section', { class: 'card' },
      h('h2', null, '1 日の目標'),
      num('kcal', 'エネルギー', 'kcal', 10),
      num('weight', '体重', 'kg', 0.1),
      h('p', { class: 'small muted' },
        `現在のモードでの目標: ${t.kcal} kcal、たんぱく質 ${t.protein[0]}〜${t.protein[1]} g、脂質 ${t.fat[0]}〜${t.fat[1]} g、炭水化物 ${t.carbs[0]}〜${t.carbs[1]} g、食物繊維 ${t.fiber[0]} g 以上、野菜 ${t.veg[0]} g 以上、塩分 ${t.salt[1]} g 未満`)),
    h('section', { class: 'card' },
      h('h2', null, '入力候補'),
      num('suggestDays', '候補の集計期間（直前 n 日）', '日'),
      num('listSize', '履歴・よく食べる の行数', '行')),
    excludeSection(s, () => render(root)),
    h('section', { class: 'card' },
      h('h2', null, 'Mensa のメニュー'),
      h('p', { class: 'small muted' }, status
        ? `サーバー側の最終取得: ${status.lastChecked ? new Date(status.lastChecked).toLocaleString('ja-JP') : '—'}／この端末での最終同期: ${new Date(status.syncedAt).toLocaleString('ja-JP')}`
        : 'まだ同期していません'),
      h('button', {
        class: 'btn',
        onclick: async () => {
          if (!navigator.onLine) return toast('オフラインです');
          const r = await sync();
          toast(`同期しました（${r.fetched} 週分を更新、${r.resolved} 件を自動照合）`);
          render(root);
        },
      }, '今すぐ同期')),
    h('section', { class: 'card' },
      h('h2', null, 'データ'),
      h('div', { class: 'stack' },
        h('button', { class: 'btn', onclick: () => shareFile(`meals-${toKey(new Date())}.csv`, entriesToCSV(state.entries)) }, `記録を CSV で書き出す（${state.entries.length} 件）`),
        h('button', { class: 'btn', onclick: () => fileInput.click() }, '普段よく食べるものを CSV から取り込む'),
        h('button', { class: 'btn ghost', onclick: () => shareFile('foods-template.csv', FOOD_TEMPLATE) }, '取り込み用テンプレート CSV'),
        fileInput, importLog)),
    pendingSection(),
    aiSection(aiKey, aiModel, () => render(root), aiStats),
    h('section', { class: 'card' },
      h('h2', null, `アプリのバージョン ${APP_VERSION}`),
      h('p', { class: 'small muted' }, '新しい機能が表示されないときに押してください。記録は消えません（オンライン時のみ）。'),
      h('button', {
        class: 'btn',
        onclick: async () => {
          if (!navigator.onLine) return toast('オフラインです');
          for (const r of (await navigator.serviceWorker?.getRegistrations?.()) || []) await r.unregister();
          for (const k of await caches.keys()) await caches.delete(k);
          location.reload();
        },
      }, '最新版に更新')),
    h('p', { class: 'pad small muted' },
      window.matchMedia('(display-mode: standalone)').matches || navigator.standalone ? '' : 'Safari の共有ボタン →「ホーム画面に追加」でアプリとして使えます'),
  );
}

/* ---------- AI 検索（Gemini）の設定と精度テスト ---------- */

function aiSection(key, model, rerender, stats = []) {
  const input = h('input', { type: 'password', placeholder: 'Gemini API キーを貼り付け', autocomplete: 'off', value: '' });
  const log = h('div', { class: 'small' });
  const testBtn = h('button', {
    class: 'btn',
    disabled: !key,
    onclick: async () => {
      testBtn.disabled = true;
      let returned = 0;
      let within = 0;
      let unitOk = 0;
      let fastCount = 0;
      const head = h('p', { class: 'muted' }, `精度テスト中…（${AI_TESTS.length} 件、各 5 秒まで）`);
      const table = h('div', { class: 'list' });
      log.replaceChildren(head, table);
      for (const t of AI_TESTS) {
        const t0 = performance.now();
        const status = h('span', { class: 'entry-sub' }, '問い合わせ中…');
        const line = h('div', { class: 'entry' }, h('span', { class: 'entry-main' }, h('span', { class: 'entry-name' }, t.name), status));
        table.append(line);
        try {
          const { model: used, results, ms } = await estimateProducts(t.name, t.seller, { fast: true, budgetMs: 5000 });
          const top = results[0];
          if (!top) throw new Error('候補なし');
          returned++;
          fastCount++;
          const kcal = top.raw.kcal;
          const ok = withinTolerance(kcal, t.kcal);
          const uok = (top.raw.servingUnit || '') === t.unit;
          if (ok) within++;
          if (uok) unitOk++;
          line.classList.toggle('warn', !ok || !uok);
          line.firstChild.firstChild.textContent = `${ok ? '値 合格' : '値 不合格'}・${uok ? '単位 合格' : '単位 不合格'}：${t.name}`;
          status.textContent = `AI: ${top.item.name}・${Math.round(kcal)} kcal/100g（確認済み ${t.kcal}、差 ${Math.round(((kcal - t.kcal) / t.kcal) * 100)}%）・量 ${top.item.options.map((o) => o.label).slice(0, 2).join(' / ')}${top.item.warning ? `・注意: ${top.item.warning}` : ''}・${used}・${(ms / 1000).toFixed(1)} 秒`;
        } catch (e) {
          line.classList.add('warn');
          line.firstChild.firstChild.textContent = `エラー：${t.name}`;
          status.textContent = e.message;
        }
        await new Promise((r) => setTimeout(r, 1500)); // 無料枠の 1 分あたり上限に配慮
      }
      const pass = fastCount === AI_TESTS.length && within >= AI_TESTS.length - 1 && unitOk >= AI_TESTS.length - 1;
      head.textContent = `受け入れ確認: ${pass ? '合格' : '不合格'}（5 秒以内に結果が出た ${fastCount}/${AI_TESTS.length}・値が ±20% 以内 ${within}/${AI_TESTS.length}・単位が正しい ${unitOk}/${AI_TESTS.length}）`;
      testBtn.disabled = false;
    },
  }, '精度テスト');

  return h('section', { class: 'card' },
    h('h2', null, 'AI 検索（Gemini）'),
    h('p', { class: 'small muted' }, key ? `API キー: 登録済み${model ? `／使用モデル: ${model}` : ''}` : 'API キーが未登録です。Google AI Studio で作成したキーを貼り付けてください。キーはこの iPhone の中にだけ保存されます。'),
    h('div', { class: 'row gap' }, input, h('button', {
      class: 'btn primary',
      onclick: async () => {
        const k = input.value.trim();
        if (!k) return toast('キーを貼り付けてください');
        await setKey(k);
        log.textContent = '接続を確認しています…';
        try {
          const ms = await connect(k);
          toast('接続できました');
          log.textContent = `接続できました（使用モデル: ${ms.join(' → ')}）`;
          rerender();
        } catch (e) {
          log.textContent = `接続できませんでした: ${e.message}`;
        }
      },
    }, '保存して接続テスト')),
    h('div', { class: 'row gap', style: { marginTop: '8px' } },
      testBtn,
      key ? h('button', { class: 'btn ghost', onclick: async () => { await connect(key).then(() => rerender()).catch((e) => toast(e.message)); } }, 'モデルを再確認') : null,
      key ? h('button', { class: 'btn ghost', onclick: async () => { await setKey(''); toast('キーを削除しました'); rerender(); } }, 'キーを削除') : null),
    stats.length ? h('p', { class: 'small muted' }, `入力中の AI 候補の実績（直近 ${stats.length} 回）: 5 秒以内に出た ${stats.filter((x) => x.ok).length} 回・中央値 ${(median(stats.filter((x) => x.ok).map((x) => x.ms)) / 1000).toFixed(1)} 秒`) : null,
    h('p', { class: 'small muted' }, 'AI の値は仮の値です。正しい値は、商品ページの URL をチャットで送って登録します。送信するのは商品名と販売者名だけです。無料枠では送信内容が Google の製品改善に使われることがあります。'),
    log);
}

function median(xs) {
  if (!xs.length) return 0;
  const a = [...xs].sort((x, y) => x - y);
  return a[Math.floor(a.length / 2)];
}

/* ---------- 正しい値の登録待ち（仮の値で記録した商品） ---------- */

function pendingSection() {
  const curated = curatedItems(state.products);
  const provisionalKeys = new Set(state.savedItems.filter(isProvisional).map((it) => it.key));
  const map = new Map();
  for (const e of state.entries) {
    if (e.type !== 'product') continue;
    const provisional = e.status === 'nutrition-missing' || e.itemSource === 'ai' || provisionalKeys.has(e.itemKey);
    if (!provisional || findCurated(curated, e.product)) continue;
    const k = `${e.product}|${e.seller || ''}`;
    const cur = map.get(k) || { name: e.product, seller: e.seller || '', count: 0, last: '' };
    cur.count++;
    if (e.date > cur.last) cur.last = e.date;
    map.set(k, cur);
  }
  const list = [...map.values()].sort((a, b) => b.count - a.count || b.last.localeCompare(a.last));
  const text = list.map((x) => `- ${x.name}${x.seller ? `（${x.seller}）` : ''}：URL `).join('\n');
  return h('section', { class: 'card' },
    h('h2', null, `正しい値の登録待ち（${list.length} 件）`),
    list.length
      ? [
        h('p', { class: 'small muted' }, 'AI の仮の値や、栄養なしで記録した商品です。この一覧をコピーし、各商品のページの URL を書き添えてチャットで送ってください。確認した栄養値と 1 回分の量をアプリに登録し、過去の記録も自動で置き換わります。'),
        h('div', { class: 'entries' }, list.map((x) => h('div', { class: 'entry' }, h('span', { class: 'entry-main' }, h('span', { class: 'entry-name' }, x.name), h('span', { class: 'entry-sub' }, [x.seller, `${x.count} 回記録`, `最終 ${x.last}`].filter(Boolean).join('・')))))),
        h('button', {
          class: 'btn wide',
          style: { marginTop: '8px' },
          onclick: async () => {
            try { await navigator.clipboard.writeText(text); toast('コピーしました'); } catch { toast('コピーできませんでした'); }
          },
        }, '一覧をコピー'),
      ]
      : h('p', { class: 'small muted' }, '登録待ちの商品はありません。'));
}

/* ---------- おすすめから常に除外する食材 ---------- */

function excludeSection(s, rerender) {
  const input = h('input', { type: 'text', placeholder: '食材を追加（例: セロリ、パクチー）', enterkeyhint: 'done' });
  const add = async () => {
    const w = input.value.trim();
    if (!w) return;
    await saveSettings({ excludeWords: [...new Set([...(s.excludeWords || []), w])] });
    toast(`「${w}」を除外に追加しました`);
    rerender();
  };
  input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); add(); } });
  return h('section', { class: 'card' },
    h('h2', null, 'おすすめから常に除外する食材'),
    h('p', { class: 'small muted' }, 'レシピ名と材料に含まれる言葉で判定します（「玉ねぎなし」のような表記は除外の対象になりません）。その日だけ外したいものは、おすすめ画面で選べます。'),
    h('div', { class: 'chips' }, EXCLUDE_OPTIONS.map((x) => h('button', {
      class: `chip${(s.excluded || []).includes(x.id) ? ' on' : ''}`,
      onclick: async () => {
        const set = new Set(s.excluded || []);
        if (set.has(x.id)) set.delete(x.id); else set.add(x.id);
        await saveSettings({ excluded: [...set] });
        rerender();
      },
    }, x.label))),
    (s.excludeWords || []).length ? h('div', { class: 'chips' }, s.excludeWords.map((w) => h('button', {
      class: 'chip on',
      onclick: async () => { await saveSettings({ excludeWords: s.excludeWords.filter((x) => x !== w) }); rerender(); },
    }, `${w} ×`))) : null,
    h('div', { class: 'row gap' }, input, h('button', { class: 'btn small', onclick: add }, '追加')));
}
