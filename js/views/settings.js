// 設定
import { h, mount, header, toast, shareFile } from '../ui.js';
import { state, saveSettings, saveItems } from '../store.js';
import { MODES, dailyTargets } from '../logic/nutrition.js';
import { EXCLUDE_OPTIONS } from '../logic/exclude.js';
import { entriesToCSV, parseFoodsCSV, FOOD_TEMPLATE } from '../logic/csv.js';
import { itemFromImport } from '../logic/model.js';
import { verifyStatus, onVerifyChange, acceptManual, reject, retryWithUrl, retryNow, retryAllNow, reverify } from '../verify.js';
import { shortError, stateLabel } from '../logic/verify.js';
import { toKey } from '../logic/dates.js';
import { sync, mensaStatus } from '../sync.js';
import { APP_VERSION } from '../version.js';
import { getKey, setKey, getModels, connect, estimateProducts, getStats } from '../ai.js';
import { AI_TESTS, withinTolerance } from '../logic/ai.js';

let unsubscribe = null;
let redraw = null;

export async function render(root) {
  unsubscribe?.();
  // 確認の状況が変わったら描き直す（続けて変わったときは 1 回にまとめる。入力中は描き直さない）
  unsubscribe = onVerifyChange(() => {
    if (!location.hash.startsWith('#/settings')) return unsubscribe?.();
    clearTimeout(redraw);
    redraw = setTimeout(() => {
      if (!location.hash.startsWith('#/settings')) return;
      if (root.contains(document.activeElement) && document.activeElement.tagName === 'INPUT') return;
      render(root);
    }, 150);
  });
  const s = state.settings;
  const t = dailyTargets(s);
  const status = await mensaStatus();
  const aiKey = await getKey();
  const aiModel = (await getModels()).join(' → ');
  const aiStats = await getStats();
  const vs = await verifyStatus();
  tickUntil();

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
    verifySection(vs, () => render(root)),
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
    h('p', { class: 'small muted' }, 'AI の値は仮の値です。正しい値は、上の「商品データの確認」でアプリが Web で確認して登録します。送信するのは商品名と販売者名だけです。無料枠では送信内容が Google の製品改善に使われることがあります。'),
    log);
}

function median(xs) {
  if (!xs.length) return 0;
  const a = [...xs].sort((x, y) => x - y);
  return a[Math.floor(a.length / 2)];
}

/* ---------- 正しい値の確認（アプリ内で自動） ---------- */

const STATE_LABEL = { waiting: '確認待ち', retry: '混雑のため後で再試行', review: '要確認', notfound: '見つからない', rejected: '登録しない', done: '登録済み' };
const fmtVals = (v) => `${Math.round(v.kcal)} kcal・P ${v.protein ?? '—'}・F ${v.fat ?? '—'}・C ${v.carbs ?? '—'}・塩分 ${v.salt ?? '—'} g（100 g あたり）`;
const servingText = (v) => [
  v?.printed ? `表示は 1${v.printed.unit}（${v.printed.grams}g）あたり ${v.printed.kcal} kcal` : '',
  v?.servingGrams && v?.servingUnit && v.servingUnit !== 'g' ? `1${v.servingUnit} = ${v.servingSource === 'label' ? '' : '約'}${v.servingGrams} g${v.servingState ? `（${stateLabel(v.servingState)}）` : ''}` : '',
  Number(v?.packageGrams) > 0 ? `内容量 ${v.packageGrams} g` : '',
].filter(Boolean).join('／');
const clock = (t) => { const d = new Date(t || Date.now()); return `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`; };
const untilText = (t) => { const m = Math.ceil(((t || 0) - Date.now()) / 60000); return m <= 0 ? 'まもなく' : m < 60 ? `あと ${m} 分` : `あと ${Math.floor(m / 60)} 時間 ${m % 60} 分`; };
/** 「あと N 分」は 30 秒ごとに書き換える（設定画面を開いている間だけ） */
const untilEl = (t) => h('span', { class: 'until', 'data-at': String(t || 0) }, untilText(t));
let untilTimer = null;
function tickUntil() {
  clearInterval(untilTimer);
  untilTimer = setInterval(() => {
    if (!location.hash.startsWith('#/settings')) { clearInterval(untilTimer); return; }
    document.querySelectorAll('.until').forEach((el) => { el.textContent = untilText(Number(el.dataset.at)); });
  }, 30000);
}
const link = (url, text) => (url ? h('a', { href: url, target: '_blank', rel: 'noopener' }, text) : null);

function verifySection(vs, rerender) {
  const rows = vs.pending.map((p) => ({ p, r: vs.records[p.key] || { state: 'waiting' } }));
  const running = vs.current;
  const counts = {};
  for (const { r } of rows) counts[r.state] = (counts[r.state] || 0) + 1;

  const urlBox = (p) => {
    const input = h('input', { type: 'url', placeholder: '商品ページの URL を貼り付け', enterkeyhint: 'go' });
    const go = async () => {
      const u = input.value.trim();
      if (!/^https?:\/\//.test(u)) return toast('http から始まる URL を貼り付けてください');
      await retryWithUrl(p.key, u);
      toast('この URL で確認します');
    };
    input.addEventListener('keydown', (ev) => { if (ev.key === 'Enter') { ev.preventDefault(); go(); } });
    return h('div', { class: 'row gap', style: { marginTop: '6px' } }, input, h('button', { class: 'btn small', onclick: go }, '確認'));
  };

  const card = ({ p, r }) => {
    const isRunning = running && running.key === p.key;
    const st = isRunning ? '確認中…' : STATE_LABEL[r.state] || '確認待ち';
    const web = r.result?.web;
    const off = r.result?.off;
    const head = h('span', { class: 'entry-main' },
      h('span', { class: 'entry-name' }, p.name),
      h('span', { class: 'entry-sub' }, [p.seller, `${p.count} 回記録`, st].filter(Boolean).join('・')));
    if (r.state === 'review' && !isRunning) {
      return h('div', { class: 'entry warn verify-item' },
        head,
        h('p', { class: 'small' }, (r.reasons || []).join('。')),
        web ? h('div', { class: 'small' }, h('strong', null, 'Web: '), `${web.name || ''}${web.state ? `（${stateLabel(web.state)}）` : ''} ${fmtVals(web)}`, servingText(web) ? `／${servingText(web)}` : '', ' ', link(web.url, web.site || '出典')) : null,
        off ? h('div', { class: 'small' }, h('strong', null, 'Open Food Facts: '), `${off.name || ''} ${fmtVals(off)} `, link(off.url, '出典')) : null,
        h('div', { class: 'row gap', style: { marginTop: '6px' } },
          web ? h('button', { class: 'btn small', onclick: async () => { const n = await acceptManual(p.key, 'web'); toast(`登録しました（${n} 件の記録を置き換え）`); } }, 'Web の値で登録') : null,
          off ? h('button', { class: 'btn small', onclick: async () => { const n = await acceptManual(p.key, 'off'); toast(`登録しました（${n} 件の記録を置き換え）`); } }, 'Open Food Facts の値で登録') : null,
          h('button', { class: 'btn small ghost', onclick: () => reject(p.key) }, '登録しない')),
        urlBox(p));
    }
    if ((r.state === 'notfound' || r.state === 'rejected') && !isRunning) {
      return h('div', { class: 'entry verify-item' },
        head,
        h('p', { class: 'small muted' }, r.state === 'notfound' ? `${(r.reasons || []).join('。')}${r.error ? `（${shortError(r.error)}）` : ''}。商品ページの URL を貼ると、そのページを読んで確認します。` : '仮の値のまま使います。URL を貼ると確認し直します。'),
        urlBox(p),
        r.state === 'notfound' ? h('button', { class: 'btn small ghost', style: { marginTop: '4px' }, onclick: () => retryNow(p.key) }, 'もう一度検索') : null);
    }
    return h('div', { class: 'entry verify-item' }, head,
      r.state === 'retry' && r.error ? h('span', { class: 'entry-sub' }, `前回: ${shortError(r.error)}`) : null,
      r.state === 'retry' && !isRunning ? h('div', { class: 'row gap' },
        h('span', { class: 'entry-sub', style: { flex: 1 } }, `次の確認: ${clock(r.nextAt)}（`, untilEl(r.nextAt), '）'),
        h('button', { class: 'btn small', onclick: () => retryNow(p.key) }, '今すぐ確認')) : null);
  };

  const hasWaiting = rows.some(({ r }) => r.state === 'waiting');
  const summary = !vs.hasKey
    ? 'AI 検索の API キーを登録すると、自動で確認を始めます。'
    : running
      ? `「${running.name}」を確認しています…`
      : vs.usedToday >= vs.limit && (hasWaiting || vs.nextRetry != null)
        ? `今日の確認回数の上限（${vs.limit} 回）に達しました。明日続きから確認します。`
        : hasWaiting
          ? '数秒以内に次の商品を確認します。'
          : vs.nextRetry != null
            ? [`次の確認は ${clock(vs.nextRetry)}（`, untilEl(vs.nextRetry), '）です。']
            : rows.length ? '自動で確認できる商品はすべて確認しました。' : '';
  const retryAll = vs.hasKey && !running && vs.nextRetry != null && vs.usedToday < vs.limit
    ? h('button', { class: 'btn small', style: { marginBottom: '6px' }, onclick: () => retryAllNow() }, '再試行待ちを今すぐ確認')
    : null;

  const done = [...vs.done].reverse().slice(0, 10);
  return h('section', { class: 'card' },
    h('h2', null, `商品データの確認（登録待ち ${rows.length} 件）`),
    h('p', { class: 'small muted' }, '仮の値（AI 推定・栄養なし）で記録した商品を、アプリを開いている間に 1 件ずつ Web で確認し、正しい値に置き換えます。Web の表示と Open Food Facts の値が一致したもの、または貼り付けた商品ページを読み取れたものは自動で登録し、それ以外は「要確認」として下に表示します。'),
    h('p', { class: 'small muted' }, 'iPhone では、このアプリが画面に表示されている間だけ進みます（別のアプリに切り替える・画面を消すと止まり、戻ると続きから再開します）。どの画面を開いていても進みます。'),
    summary ? h('p', { class: 'small' }, h('strong', null, summary)) : null,
    retryAll,
    vs.hasKey ? h('p', { class: 'small muted' }, `今日の確認回数 ${vs.usedToday} / ${vs.limit}${counts.review ? `・要確認 ${counts.review} 件` : ''}`) : null,
    rows.length ? h('div', { class: 'entries verify-list' }, rows.map(card)) : h('p', { class: 'small muted' }, '登録待ちの商品はありません。'),
    done.length ? h('details', { style: { marginTop: '8px' } },
      h('summary', { class: 'small' }, `アプリ内で確認して登録した商品（${vs.done.length} 件）`),
      h('div', { class: 'entries verify-list' }, done.map((f) => h('div', { class: 'entry verify-item' }, h('span', { class: 'entry-main' },
        h('span', { class: 'entry-name' }, f.name),
        h('span', { class: 'entry-sub' }, [f.seller, `${f.per100[0]} kcal / 100 g${f.state ? `（${stateLabel(f.state)}）` : ''}`, `量: ${(f.options || []).slice(0, 2).map((o) => o.label).join('、')}`, f.checked, f.verifiedBy === 'auto-web' ? '自動' : '手動'].filter(Boolean).join('・'), ' ', link(f.url, f.source || '出典'))),
        h('button', { class: 'btn small ghost', onclick: async () => { await reverify(f.name, f.seller || ''); toast(`「${f.name}」を確認し直します`); } }, '確認し直す'))))) : null);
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
