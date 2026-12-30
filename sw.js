/* 兼容已有 API 和译表缓存。更新 SW 时，addAll 原子替换整组外壳。 */
const CACHE = 'trendshift-v8';
const MAX_API_ENTRIES = 96;

/* 弱网/假连接时 fetch 可能长时间不返回，用户会被卡在骨架屏 */
function withTimeout(promise, ms){
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('sw timeout')), ms);
    promise.then(v => { clearTimeout(t); resolve(v); },
                 e => { clearTimeout(t); reject(e); });
  });
}
const SHELL = ['./', './index.html', './manifest.webmanifest',
  './icon.svg', './icon-192.png', './icon-512.png', './icon-512-maskable.png'];

self.addEventListener('install', e => {
  /* cache: 'no-cache' 强制回源校验：默认缓存模式下，5 分钟内连续部署
     会把旧版 index.html 装进新 SW 的预缓存里。 */
  e.waitUntil(caches.open(CACHE)
    .then(c => c.addAll(SHELL.map(u => new Request(u, { cache: 'no-cache' }))))
    .then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(ks => Promise.all(ks.filter(k => /^trendshift-v\d+$/.test(k) && k !== CACHE)
        .map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

/* 分页、搜索和仓库详情会不断产生新 URL。按写入顺序淘汰旧 API，
   即使浏览大量历史期次也保留外壳和译表。 */
async function trimApi(cache) {
  const requests = (await cache.keys()).filter(req => new URL(req.url).pathname.startsWith('/api/'));
  if (requests.length > MAX_API_ENTRIES) {
    await Promise.all(requests.slice(0, -MAX_API_ENTRIES).map(req => cache.delete(req)));
  }
}

async function networkFirst(e, key, ms, isApi) {
  let res;
  try {
    res = await withTimeout(fetch(e.request), ms);
  } catch (_) { /* 断网或超时，尝试离线缓存 */ }

  if (res && res.status < 500) {
    // 参数错误原样返回。避免把上游临时返回的 HTML 写入 JSON 缓存。
    const expectsJson = isApi || new URL(e.request.url).pathname === '/tr.json';
    if (res.status === 200 && (!expectsJson || /^application\/json\b/i.test(res.headers.get('content-type')))) {
      const copy = res.clone();
      // 生命周期覆盖整个写入，配额不足时仍让页面正常使用网络响应。
      e.waitUntil(caches.open(CACHE).then(async cache => {
        await cache.put(key, copy);
        if (isApi) await trimApi(cache);
      }).catch(() => {}));
    }
    return res;
  }

  // HTTP 5xx 不会让 fetch 抛错，同样尝试上一次成功的内容。
  const hit = await caches.match(key, { cacheName: CACHE }).catch(() => null);
  if (hit) {
    if (!isApi) return hit;
    const headers = new Headers(hit.headers);
    headers.set('X-Trendshift-Cache', 'fallback');
    return new Response(hit.body, { headers });
  }
  return res || new Response(isApi ? '{"error":"offline"}' : '离线', {
    status: 503,
    headers: { 'content-type': (isApi ? 'application/json' : 'text/plain') + '; charset=utf-8' },
  });
}

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== location.origin || url.pathname === '/health') return;

  // 实时翻译的文本组合近乎无限，前端已在本地存储译文。
  if (url.pathname === '/api/tr') {
    e.respondWith(withTimeout(fetch(req), 20000).catch(() =>
      new Response('{"error":"timeout","zh":[]}', {
        status: 503, headers: { 'content-type': 'application/json; charset=utf-8' },
      })));
    return;
  }
  if (url.pathname.startsWith('/api/')) {
    e.respondWith(networkFirst(e, req, 15000, true));
    return;
  }

  // 译表大且持续增长，首次下载要留足时间，避免退化成逐条实时翻译。
  const isTr = url.pathname === '/tr.json';
  const budget = isTr ? 18000 : 4000;
  // 浏览器入口和主屏幕入口共用最新外壳，忽略分享链接里的查询参数。
  const isPage = url.pathname === '/' || url.pathname === '/index.html';
  e.respondWith(networkFirst(e, isPage ? './index.html' : req, budget, false));
});
