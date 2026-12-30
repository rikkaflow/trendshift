#!/usr/bin/env node
/* 在无网络的 Node 里执行真实 sw.js，模拟 Cache Storage 和 SW 事件。 */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const origin = 'https://example.test';
const href = key => new URL(key.url || key, origin).href;
const handlers = {};
const entries = new Map();
const deleted = [];
let fetchResponse;
let failPut = false;

const cache = {
  async addAll(requests) {
    for (const req of requests) {
      assert.equal(req.cache, 'no-cache');
      entries.set(req.url, new Response('installed'));
    }
  },
  async put(key, res) {
    if (failPut) throw new Error('quota');
    entries.delete(href(key));
    entries.set(href(key), res);
  },
  async keys() { return [...entries.keys()].map(url => new Request(url)); },
  async delete(req) { return entries.delete(req.url); },
};
const caches = {
  async open(name) {
    assert.equal(name, 'trendshift-v8'); // 升级沿用现有数据
    return cache;
  },
  async match(key, options) {
    assert.equal(options.cacheName, 'trendshift-v8');
    return entries.get(href(key))?.clone();
  },
  async keys() { return ['trendshift-v7', 'trendshift-v8', 'other-app', 'trendshift-photos']; },
  async delete(name) { deleted.push(name); },
};
vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../sw.js'), 'utf8'), {
  self: {
    addEventListener(type, callback) { handlers[type] = callback; },
    skipWaiting() {},
    clients: { claim() {} },
  },
  location: { origin }, caches, URL, Response, Headers, setTimeout, clearTimeout,
  Request: class extends Request {
    constructor(key, options) { super(href(key), options); }
  },
  async fetch() {
    if (!fetchResponse) throw new Error('offline');
    return fetchResponse;
  },
});

async function dispatch(type, request, response) {
  fetchResponse = response;
  const work = [];
  let pending;
  handlers[type]({
    request,
    waitUntil(promise) { work.push(promise); },
    respondWith(promise) { pending = promise; },
  });
  const res = await pending;
  await Promise.all(work);
  return { res, writes: work.length };
}
const get = (url, response) => dispatch('fetch', new Request(href(url)), response);
const json = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });
const failure = status => new Response('error', { status });

(async () => {
  const weekly = '/api/list?tf=weekly';
  const daily = '/api/list?tf=daily';
  await cache.put(weekly, json('existing'));
  await dispatch('install');
  await dispatch('activate');
  assert.deepEqual(deleted, ['trendshift-v7']);
  assert.equal(await (await get(weekly)).res.json(), 'existing');
  assert.equal((await get('/icon-512-maskable.png')).res.status, 200);
  assert.equal(await (await get('/?from=share')).res.text(), 'installed');

  await get('/', new Response('new page'));
  assert.equal(await (await get('/index.html', failure(503))).res.text(), 'new page');
  assert.equal((await get('/health')).res, undefined);
  assert.equal((await get('https://cdn.test/api/list')).res, undefined);
  assert.equal((await dispatch('fetch', new Request(href('/api/tr'), { method: 'POST' }))).res, undefined);
  assert.equal((await get('/api/tr?text=test', json('hello'))).writes, 0);
  assert.equal((await get('/api/tr?text=test')).res.status, 503);

  assert.equal((await get(weekly, json('fresh'))).writes, 1);
  assert.equal((await get(weekly, failure(400))).res.status, 400);
  assert.equal((await get(daily, failure(502))).res.status, 502);
  assert.equal((await get(daily)).res.status, 503);
  assert.equal((await get(weekly, new Response('<html>'))).writes, 0);
  for (const status of [undefined, 502, 503]) {
    const { res } = await get(weekly, status && failure(status));
    assert.equal(res.headers.get('x-trendshift-cache'), 'fallback');
    assert.equal(await res.json(), 'fresh');
  }
  failPut = true;
  assert.equal(await (await get(weekly, json('online'))).res.json(), 'online');
  failPut = false;
  assert.equal(await (await get(weekly)).res.json(), 'fresh');

  await get('/tr.json', json('translations'));
  for (let i = 0; i < 100; i++) await get('/api/repo?n=' + i, json(i));
  assert.equal([...entries.keys()].filter(key => key.includes('/api/')).length, 96);
  assert.equal((await get(weekly)).res.status, 503);
  assert.equal(await (await get('/api/repo?n=99')).res.json(), 99);
  assert.equal(await (await get('/tr.json')).res.json(), 'translations');
  assert.equal(await (await get('/')).res.text(), 'new page');
  console.log('✓ SW 升级、离线启动、API 回退、配额限制与缓存淘汰');
})().catch(err => { console.error(err); process.exitCode = 1; });
