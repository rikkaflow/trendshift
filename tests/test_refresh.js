#!/usr/bin/env node
/* 用可控制响应顺序的 fetch 跑真实前端函数。测试不联网。 */
const assert = require('assert').strict;
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
const source = ['api', 'snapKey', 'refresh', 'resetPaging', 'loadMoreBoard'].map(name => {
  const start = html.search(new RegExp('^(?:async )?function ' + name + '\\(', 'm'));
  assert(start >= 0, '找不到函数 ' + name);
  return html.slice(start, html.indexOf('\n}', start) + 2);
}).join('\n');

function client() {
  const noop = () => {};
  const saved = new Map(), pending = [];
  const app = {
    st: { tf: 'weekly', refreshToken: 0, period: null, sort: 'rank', lang: '', q: '', metric: 'stars' },
    BOARD: new Set(['weekly', 'daily', 'monthly', 'yearly']),
    URL, location: { href: 'https://example.org/' }, cache: new Map(), API_MEM_TTL: 300000,
    $: () => null, document: { body: { classList: { contains: () => false } } },
    render: noop, renderBoard: noop, translateView: noop, skeleton: noop,
    save: (k, v) => saved.set(k, JSON.stringify(v)),
    read: k => saved.has(k) ? JSON.parse(saved.get(k)) : null,
    saved, pending,
    fetch: url => new Promise((resolve, reject) => pending.push({
      url,
      fail: () => reject(new Error('断网')),
      done: (data, offline = false) => resolve({
        ok: true, json: async () => data,
        headers: { get: k => offline && k === 'X-Trendshift-Cache' ? 'fallback' : null },
      }),
    })),
  };
  vm.runInNewContext(source, app);
  return app;
}

const page = (period, sort = 'rank') => ({
  sort, period, periods: ['P3', 'P2', 'P1'], items: [{ n: period }], prev: {},
});

async function run() {
  {
    const { st, pending, saved, refresh } = client();
    const slow = refresh();
    st.tf = 'radar';
    const fast = refresh();
    pending[1].done({ items: [{ n: 'radar' }] });
    await fast;
    pending[0].done(page('P3'), true);
    await slow;
    assert.equal(st.data.radar.items[0].n, 'radar');
    assert.equal(st.period, null);
    assert.equal(st.pages, null);
    assert.equal(st.offline, false);
    assert.equal(saved.size, 1);
  }
  {
    const { st, pending, refresh } = client();
    st.tf = 'stats';
    const first = refresh();
    st.metric = 'forks';
    const second = refresh();
    pending[0].done({ metric: 'stars' });
    await first;
    assert.equal(st.data, null);
    assert.equal(st.fetching, true);
    pending[1].done({ metric: 'forks' });
    await second;
    st.metric = 'stars';
    const offline = refresh(true);
    pending[2].fail();
    await offline;
    assert.equal(st.data, null, '断网时不能用同月 Fork 代替 Star');
    assert.equal(st.err, '断网');
  }
  {
    const { st, pending, saved, cache, refresh } = client();
    st.tf = 'radar';
    const first = refresh();
    pending[0].done({ items: [] }, true);
    await first;
    assert.equal(st.offline, true);
    assert.equal(cache.size, 0);
    assert.equal(saved.size, 0);
    const second = refresh();
    pending[1].done({ items: [] });
    await second;
    assert.equal(st.offline, false);
    assert.equal(cache.size, 1);
    assert.equal(saved.size, 1);
  }
  {
    const { st, pending, refresh } = client();
    const old = refresh();
    const current = refresh(true);
    pending[1].done(page('P3'));
    await current;
    pending[0].done(page('P2'));
    await old;
    st.period = null;
    await refresh();
    assert.equal(st.period, 'P3', '迟到响应不能覆盖同一请求的内存缓存');
  }
  {
    const { st, pending, refresh } = client();
    const latest = refresh();
    pending[0].done(page('P3'));
    await latest;
    st.period = 'P2';
    const older = refresh();
    pending[1].done(page('P2'));
    await older;
    st.sort = 'gain';
    const sorted = refresh();
    pending[2].fail();
    await sorted;
    assert.equal(st.data, null, '按涨星数排序不能回退到排名快照');
    st.sort = 'rank'; st.period = null;
    const offline = refresh(true);
    pending[3].fail();
    await offline;
    assert.equal(st.offline, true);
    assert.equal(st.period, 'P3');
    assert.equal(st.pages[0].period, 'P3');
    assert.equal(st.needManual, true);
    assert.equal(st.periodsLeft[0], 'P2');
  }
  for (const fail of [false, true]) {
    const { st, pending, refresh, loadMoreBoard } = client();
    const first = refresh();
    pending[0].done(page('P3'));
    await first;
    const oldMore = loadMoreBoard();
    st.tf = 'daily'; st.period = null;
    const second = refresh();
    pending[2].done(page('P3'));
    await second;
    const newMore = loadMoreBoard();
    if (fail) pending[1].fail(); else pending[1].done(page('P2'));
    await oldMore;
    assert.equal(st.loading, true, '旧请求不能清除正在翻页的状态');
    assert.equal(st.pages.length, 1);
    assert.equal(st.needManual, false);
    pending[3].fail();
    await newMore;
    assert.equal(st.needManual, true);
    await loadMoreBoard();
    assert.equal(pending.length, 4, '手动加载状态下不能被哨兵重新触发');
  }
  console.log('✓ 前端异步刷新、分页与离线快照验证通过');
}

run().catch(err => { console.error(err); process.exitCode = 1; });
