// Service Worker: アプリ本体は端末にキャッシュしてオフラインでも起動できるようにする
// アプリを更新したら VERSION を変える（js/version.js も合わせる）
const VERSION = 'v1.4.5';
const CACHE = `meal-app-${VERSION}`;
const SHELL = [
  './',
  'index.html',
  'manifest.webmanifest',
  'css/app.css',
  'js/app.js',
  'js/db.js',
  'js/store.js',
  'js/sync.js',
  'js/off.js',
  'js/ai.js',
  'js/ui.js',
  'js/version.js',
  'js/logic/dates.js',
  'js/logic/nutrition.js',
  'js/logic/mensa.js',
  'js/logic/cafe.js',
  'js/logic/suggest.js',
  'js/logic/recommend.js',
  'js/logic/prefs.js',
  'js/logic/exclude.js',
  'js/logic/verify.js',
  'js/verify.js',
  'js/logic/csv.js',
  'js/logic/model.js',
  'js/logic/ai.js',
  'js/views/calendar.js',
  'js/views/day.js',
  'js/views/group.js',
  'js/views/mensa.js',
  'js/views/cafe.js',
  'js/views/entry.js',
  'js/views/amount.js',
  'js/views/edit.js',
  'js/views/recommend.js',
  'js/views/prefs.js',
  'js/views/settings.js',
  'data/dishes.json',
  'data/foods.json',
  'data/recipes.json',
  'data/products.json',
  'icons/icon-192.png',
  'icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  // cache: 'reload' でブラウザの HTTP キャッシュ（GitHub Pages は 10 分）を通さずに最新を取る。
  // これがないと、更新直後に古いファイルを新しい版として保存してしまうことがある
  // さらに、公開直後は配信サーバー（CDN）が数分間古いファイルを返すことがあり、新旧のファイルが混ざると起動できなくなる。
  // そのため版ごとに異なる ?v= を付けて取得し（CDN の古い控えを使わせない）、付けない名前で保存する
  event.waitUntil((async () => {
    const c = await caches.open(CACHE);
    await Promise.all(SHELL.map(async (u) => {
      const res = await fetch(new Request(`${u}${u.includes('?') ? '&' : '?'}v=${VERSION}`, { cache: 'reload' }));
      if (!res.ok) throw new Error(`${u}: ${res.status}`);
      await c.put(new Request(u), res);
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const key of await caches.keys()) if (key !== CACHE) await caches.delete(key);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  if (req.method !== 'GET' || url.origin !== location.origin) return; // Open Food Facts などはそのまま

  // Mensa のメニューはアプリ側で IndexedDB に保存するので、ここではネットワークのみ
  if (url.pathname.includes('/data/mensa/') || url.pathname.includes('/data/cafe/')) return;

  // 画面遷移は index.html を返す
  if (req.mode === 'navigate') {
    event.respondWith(caches.match('index.html').then((r) => r || fetch(req)));
    return;
  }

  // それ以外はキャッシュ優先
  event.respondWith(
    caches.match(req, { ignoreSearch: true }).then((hit) => hit || fetch(req).then((res) => {
      if (res.ok) {
        const copy = res.clone();
        caches.open(CACHE).then((c) => c.put(req, copy));
      }
      return res;
    })),
  );
});
