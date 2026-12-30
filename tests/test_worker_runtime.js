#!/usr/bin/env node
/* 用 Node 直接跑构建产物里的 Worker 路由，验证雷达、热议和翻译接口。
   不联网：fetch / KV / caches 全部打桩。
   运行：node tests/test_worker_runtime.js */
const fs = require('fs');
const path = require('path');

const SRC = path.resolve(__dirname, '..');
const script = fs.readFileSync('/tmp/ts_worker.js', 'utf8');   // build_worker.py 的产物
const realRows = {};
for (const tf of ['daily', 'weekly', 'monthly', 'yearly']) {
  realRows[tf] = JSON.parse(fs.readFileSync(path.join(SRC, 'tests/fixtures/trend-' + tf + '.json'), 'utf8'));
}

let fails = 0;
const check = (n, c, e) => { console.log((c ? '  PASS  ' : '  FAIL  ') + n + (!c && e ? '  ' + e : '')); if (!c) fails++; };

// ---------- 打桩环境 ----------
const KV = { table: { 'cached english text': '缓存里的中文' } };
let geminiMode = 'ok';       // ok | 429
let geminiCalls = 0;
const sourceCalls = {};

async function makeFetch(rows) {
  return async (url, opts) => {
    const u = String(url);
    if (u.includes('/trendshift/data/')) {
      const tf = u.match(/\/data\/(daily|weekly|monthly|yearly)\/\1-all\.json(?:\?|$)/);
      if (tf) {
        if (!rows || !rows[tf[1]]) return new Response('not found', { status: 404 });
        sourceCalls[tf[1]] = (sourceCalls[tf[1]] || 0) + 1;
        return new Response(JSON.stringify(rows[tf[1]]), {
          status: 200,
          headers: { 'content-type': 'application/json', 'cache-control': 'max-age=300' },
        });
      }
    }
    if (u.includes('generativelanguage.googleapis.com')) {
      geminiCalls++;
      const body = JSON.parse(opts.body);
      const userText = body.contents[0].parts[0].text;
      const items = userText.split('\n\n')[1].split('\n<|SPLIT|>\n').map(s => s.replace(/^\d+\.\s*/, ''));
      if (geminiMode === '429') {
        return new Response(JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED' } }),
          { status: 429, headers: { 'content-type': 'application/json' } });
      }
      const out = items.map((t, i) => '译' + i).join('\n<|SPLIT|>\n');
      return new Response(JSON.stringify({ candidates: [{ content: { parts: [{ text: out }] } }] }),
        { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (u.includes('api.groq.com')) {
      const body = JSON.parse(opts.body);
      const items = body.messages[1].content.split('\n<|SPLIT|>\n').map(s => s.replace(/^\d+\.\s*/, ''));
      const out = items.map((t, i) => '格' + i).join('\n<|SPLIT|>\n');
      return new Response(JSON.stringify({ choices: [{ message: { content: out } }] }),
        { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return new Response('not found', { status: 404 });
  };
}

const fakeCaches = {
  default: {
    async match() { return undefined; },
    async put() {},
  },
};

// 用 Function 在受控作用域里执行 Worker 脚本，暴露 handle()
async function loadWorker(env, rows) {
  const sandbox = {
    addEventListener: (name, fn) => { if (name === 'fetch') sandbox.__handler = fn; },
    caches: fakeCaches,
    fetch: await makeFetch(rows),
    Request, Response, Headers, URL, AbortController, TextEncoder, TextDecoder,
    atob: s => Buffer.from(s, 'base64').toString('binary'),
    setTimeout, clearTimeout, console, Math, JSON, Date, Map, Set, Promise, Array, Object, String, Number, Error,
    __ASSETS__: undefined,
  };
  const vm = require('vm');
  const ctx = vm.createContext(sandbox);
  vm.runInContext(script + '\n;globalThis.__test = { allData, memData };', ctx, { filename: 'worker.js' });
  return { handle: ctx.handle, env, ctx, test: ctx.__test };
}

async function call(w, pathname, { method = 'GET', body, rawBody } = {}) {
  const url = new URL('https://x.workers.dev' + pathname);
  const req = new Request(url, method === 'POST'
    ? { method, body: rawBody === undefined ? JSON.stringify(body) : rawBody,
        headers: { 'content-type': 'application/json' } }
    : { method });
  const event = { waitUntil() {}, respondWith(r) { this.res = r; } };
  const res = await w.handle(req, event, w.env);
  const text = await res.text();
  let parsed = null;
  try { parsed = JSON.parse(text); } catch (e) {}
  return { status: res.status, headers: res.headers, text, json: parsed };
}

(async () => {
  console.log('[0] 部署构建产物：生产 Worker 对真实四榜数据执行完整雷达路由');
  {
    const rows = { ...realRows };
    const w = await loadWorker({ TR_KV: {} }, rows);
    const fetchSource = w.ctx.fetch;
    let running = 0, peak = 0;
    w.ctx.fetch = async (...args) => {
      peak = Math.max(peak, ++running);
      await new Promise(resolve => setImmediate(resolve));
      try { return await fetchSource(...args); } finally { running--; }
    };
    const r = await call(w, '/api/radar?n=120');
    check('四个榜并发抓取，避免四次串行等待', peak === 4, 'peak=' + peak);
    const dates = { daily: '2026-12-12', weekly: '2026-W50', monthly: '2026-M12', yearly: '2026' };
    check('真实 /api/radar 返回 200 和 120 条有分候选', r.status === 200 && r.json && r.json.items.length === 120,
      'status=' + r.status + ' n=' + (r.json && r.json.items && r.json.items.length));
    check('真实路由四源期次来自夹具并显示最新 daily 日期', r.json && r.json.as_of === '2026-12-12' &&
      Object.keys(dates).every(tf => r.json.sources[tf] === dates[tf]), JSON.stringify(r.json && r.json.sources));
    check('真实排序含完整新鲜度解释字段', r.json && r.json.items.every(e => Number.isFinite(e.fresh) && Number.isFinite(e.score) && e.age >= 0));
    const daily = w.test.memData.get('radar:daily');
    const dailyRows = daily.rows;
    let reads = 0;
    Object.defineProperty(daily, 'rows', { get() { reads++; return dailyRows; } });
    const top = await call(w, '/api/radar?n=3');
    check('同一份四榜数据只排名一次，n 改变时保留总数并准确截取', reads === 0 &&
      top.json.n === r.json.n && JSON.stringify(top.json.items) === JSON.stringify(r.json.items.slice(0, 3)));
    const custom = await call(w, '/api/radar?langs=no-such-language&words=no-such-keyword');
    check('自定义兴趣不读默认排名', custom.json.n === 0 && reads > 0);
    const filtered = await call(w, '/api/radar?lang=no-such-language');
    check('单语言筛选不读默认排名', filtered.json.n === 0);
    const beforeDefault = reads;
    const back = await call(w, '/api/radar?n=3');
    check('自定义查询后仍命中原默认排名', reads === beforeDefault && back.json.n === top.json.n &&
      JSON.stringify(back.json.items) === JSON.stringify(top.json.items));
    daily.t -= 301000;
    rows.daily = [{ ...realRows.daily[0], period_key: '2026-12-13' }, ...realRows.daily];
    const updated = await call(w, '/api/radar?n=1');
    check('任一榜刷新即重算，不叠加五分钟有效期', updated.json.sources.daily === '2026-12-13' &&
      updated.json.as_of === '2026-12-13');
    w.test.memData.get('radar:daily').t -= 301000;
    delete rows.daily;
    const degraded = await call(w, '/api/radar?n=1');
    check('单榜中断时不复用旧的完整结果', degraded.status === 200 && degraded.json.missing.includes('daily'));
    rows.daily = realRows.daily;
    const recovered = await call(w, '/api/radar?n=3');
    check('单榜恢复后下一次请求立即恢复完整排名', recovered.status === 200 &&
      recovered.json.missing.length === 0 && recovered.json.sources.daily === dates.daily &&
      JSON.stringify(recovered.json.items) === JSON.stringify(top.json.items));
    const partialRows = Object.assign({}, realRows);
    delete partialRows.yearly;
    const partial = await call(await loadWorker({ TR_KV: {} }, partialRows), '/api/radar?n=40');
    check('缺少单个真实源仍返回雷达并标记 missing', partial.status === 200 &&
      partial.json && partial.json.missing.includes('yearly') && partial.json.items.length > 0,
      'status=' + partial.status + ' missing=' + JSON.stringify(partial.json && partial.json.missing));
    const down = await call(await loadWorker({ TR_KV: {} }, {}), '/api/radar?n=40');
    check('四个源全部不可用时返回非 2xx', down.status === 502, 'status=' + down.status);
    const cacheProbe = await loadWorker({ TR_KV: {} }, realRows);
    const beforeCacheProbe = sourceCalls.daily || 0;
    const ttf = 'daily';
    const ctx = { waitUntil() {} };
    await cacheProbe.test.allData(ttf, ctx, { ttl: 300, scope: 'radar' });
    await cacheProbe.test.allData(ttf, ctx, { ttl: 300, scope: 'radar' });
    check('雷达五分钟未过期缓存避免重复上游请求', sourceCalls[ttf] - beforeCacheProbe === 1,
      'fetch=' + (sourceCalls[ttf] - beforeCacheProbe));
    await cacheProbe.test.allData(ttf, ctx, { ttl: 60, scope: 'radar-expiry-probe' });
    const record = cacheProbe.test.memData.get('radar-expiry-probe:' + ttf);
    record.t -= 61000;
    await cacheProbe.test.allData(ttf, ctx, { ttl: 60, scope: 'radar-expiry-probe' });
    check('缓存超过 TTL 后重新取上游', sourceCalls[ttf] - beforeCacheProbe === 3,
      'fetch=' + (sourceCalls[ttf] - beforeCacheProbe));
    check('雷达与榜单 6 小时解析缓存独立', !cacheProbe.test.memData.has(ttf) &&
      cacheProbe.test.memData.has('radar:' + ttf));
  }

  console.log('[1] 64 条请求：超出契约应在分配数组前拒绝');
  {
    const w = await loadWorker({
      TR_KV: { get: async () => JSON.stringify(KV.table) },
      GEMINI_KEYS: 'k1 k2', GROQ_API_KEY: 'g',
    });
    const texts = Array.from({ length: 64 }, (_, i) => 'probe english text number ' + i);
    const r = await call(w, '/api/tr', { method: 'POST', body: { texts } });
    check('HTTP 413', r.status === 413, 'status=' + r.status + ' body=' + r.text.slice(0, 150));
    check('响应不按输入长度膨胀', r.json && r.json.zh.length === 0, r.json ? 'len=' + r.json.zh.length : 'no json');
    check('超限请求未调用 Gemini', geminiCalls === 0, 'calls=' + geminiCalls);
  }

  console.log('[2] 正常大小批次：长度严格对齐');
  {
    const w = await loadWorker({
      TR_KV: { get: async () => JSON.stringify(KV.table) },
      GEMINI_KEYS: 'k1 k2', GROQ_API_KEY: 'g',
    });
    const texts = Array.from({ length: 40 }, (_, i) => 'probe english text number ' + i);
    const r = await call(w, '/api/tr', { method: 'POST', body: { texts } });
    check('HTTP 200', r.status === 200, 'status=' + r.status + ' body=' + r.text.slice(0, 150));
    check('zh 长度 === 40', r.json && r.json.zh.length === 40, r.json ? 'len=' + r.json.zh.length : 'no json');
    check('全部有译文', r.json && r.json.zh.every(Boolean));
  }

  console.log('[3] 请求形状在调用翻译前校验');
  {
    const before = geminiCalls;
    const w = await loadWorker({ TR_KV: {}, GEMINI_KEYS: 'k1', GROQ_API_KEY: '' });
    const badType = await call(w, '/api/tr', { method: 'POST', body: { texts: ['valid text', 7] } });
    check('非字符串条目返回 400', badType.status === 400);
    check('非字符串条目未调用 Gemini', geminiCalls === before);
    const longOne = await call(w, '/api/tr', { method: 'POST', body: { texts: ['x'.repeat(20001)] } });
    check('超长单条不炸整批（留空槽）', longOne.status === 200 && longOne.json.zh.length === 1 && longOne.json.zh[0] === '',
      'status=' + longOne.status + ' body=' + (longOne.json ? JSON.stringify(longOne.json) : longOne.text.slice(0, 80)));
    check('超长单条未调用 Gemini', geminiCalls === before);
    const wrongMethod = await call(w, '/api/tr', { method: 'PUT' });
    check('不支持的方法返回 405', wrongMethod.status === 405);
  }

  console.log('[4] 请求体在JSON解析前有硬上限');
  {
    const before = geminiCalls;
    const w = await loadWorker({ TR_KV: {}, GEMINI_KEYS: 'k1', GROQ_API_KEY: '' });
    const rawBody = JSON.stringify({ texts: ['x'.repeat(270 * 1024)] });
    const r = await call(w, '/api/tr', { method: 'POST', rawBody });
    check('大于 256 KiB 返回 413', r.status === 413, 'status=' + r.status);
    check('解析前拒绝，不调用 Gemini', geminiCalls === before, 'calls=' + (geminiCalls - before));
  }

  console.log('[5] 缓存命中：不发上游请求');
  {
    const before = geminiCalls;
    const w = await loadWorker({
      TR_KV: { get: async () => JSON.stringify(KV.table) },
      GEMINI_KEYS: 'k1', GROQ_API_KEY: 'g',
    });
    const r = await call(w, '/api/tr', { method: 'POST', body: { texts: ['cached english text'] } });
    check('命中 KV 译表', r.json && r.json.zh[0] === '缓存里的中文', JSON.stringify(r.json));
    check('src=cache', r.json && r.json.src === 'cache');
    check('未调用 Gemini', geminiCalls === before, 'calls=' + (geminiCalls - before));
  }

  console.log('[6] Gemini 429 且无 Groq → 透传 429（不是 502）');
  {
    geminiMode = '429';
    const w = await loadWorker({ TR_KV: { get: async () => '{}' }, GEMINI_KEYS: 'k1', GROQ_API_KEY: '' });
    const r = await call(w, '/api/tr', { method: 'POST', body: { texts: ['fresh english text here'] } });
    check('状态码 429', r.status === 429, 'status=' + r.status + ' body=' + r.text.slice(0, 200));
    check('错误信息含 429 证据', /429/.test(r.text), r.text.slice(0, 200));
    check('zh 仍是请求长度', r.json && Array.isArray(r.json.zh) && r.json.zh.length === 1);
    geminiMode = 'ok';
  }

  console.log('[7] 无任何密钥 → 503 但 zh 长度仍对齐');
  {
    const w = await loadWorker({ TR_KV: { get: async () => '{}' }, GEMINI_KEYS: '', GROQ_API_KEY: '' });
    const r = await call(w, '/api/tr', { method: 'POST', body: { texts: ['a b c', 'd e f'] } });
    check('状态码 503', r.status === 503, 'status=' + r.status);
    check('zh 长度 === 2', r.json && r.json.zh.length === 2, r.json ? 'len=' + r.json.zh.length : 'no json');
  }

  console.log('[8] KV 读失败时不影响翻译（回退到实时通道）');
  {
    const w = await loadWorker({
      TR_KV: { get: async () => { throw new Error('kv down'); } },
      GEMINI_KEYS: 'k1', GROQ_API_KEY: 'g',
    });
    const r = await call(w, '/api/tr', { method: 'POST', body: { texts: ['some new text here'] } });
    check('仍然 200 并给出译文', r.status === 200 && r.json.zh[0], 'status=' + r.status + ' body=' + r.text.slice(0, 150));
  }

  console.log('[9] /health 反映绑定状态');
  {
    const w = await loadWorker({ TR_KV: {}, GEMINI_KEYS: 'k', GROQ_API_KEY: '' });
    const r = await call(w, '/health');
    check('health ok', r.json && r.json.ok === true);
    check('bindings.kv=true', r.json && r.json.bindings.kv === true);
    check('bindings.groq=false', r.json && r.json.bindings.groq === false);
  }

  console.log('[10] 热议使用公开 live-mentions RSC，保留现有卡片字段');
  {
    const w = await loadWorker({});
    const rows = [
      { full_name: 'sample/repo', latest_mention: {
        id: 42, platform: 'hackernews', title: 'Show HN: a new text editor', content: null,
        author_handle: null, link: 'https://news.ycombinator.com/item?id=42', posted_at: '2026-12-30T12:00:00Z',
      } },
      { full_name: 'sample/demo', latest_mention: {
        id: 43, platform: 'x', title: '$undefined', content: 'x'.repeat(2100), author_handle: 'alice',
      } },
      { full_name: 'sample/empty', latest_mention: null },
    ];
    const rsc = data => '56:' + JSON.stringify(['$', '$L5b', null, { initialData: { data } }]) + '\n';
    let calls = 0;
    w.ctx.fetch = async (url, opts) => {
      calls++;
      if (url !== 'https://trendshift.io/live-mentions?_rsc' || opts.headers.RSC !== '1') {
        return new Response('not found', { status: 404 });
      }
      return new Response(rsc(rows));
    };
    const feed = await call(w, '/api/mentions');
    const [hn, x] = feed.json.items || [];
    check('标题型帖子有可读文本、仓库、来源、时间和原帖链接', feed.status === 200 &&
      feed.json.items.length === 2 && hn.id === 42 && hn.plat === 'hackernews' && hn.repo === 'sample/repo' &&
      hn.author === '' && hn.text === rows[0].latest_mention.title && hn.title === hn.text &&
      hn.link === rows[0].latest_mention.link && hn.at === rows[0].latest_mention.posted_at);
    check('正文型帖子保留作者与 2000 字符上限，清理 RSC 缺省值', x && x.author === 'alice' &&
      x.title === '' && x.text === 'x'.repeat(2000));
    await call(w, '/api/mentions');
    check('热议五分钟内复用上游数据', calls === 1 && feed.headers.get('cache-control') === 'public, max-age=300');
    for (const [scenario, bad] of [
      ['维护页', '<html>maintenance</html>'],
      ['缺少数据', '56:{"unrelated":[]}'],
      ['字段变化', rsc([{ full_name: 'x/y' }])],
    ]) {
      const broken = await loadWorker({});
      broken.ctx.fetch = async () => new Response(bad);
      const resp = await call(broken, '/api/mentions');
      broken.ctx.fetch = async () => new Response(rsc(rows));
      const retried = await call(broken, '/api/mentions');
      check('上游' + scenario + '返回 502，恢复后立即可用', resp.status === 502 &&
        retried.status === 200 && retried.json.items.length === 2);
    }
  }

  console.log('');
  if (fails) { console.log('✗ ' + fails + ' 项失败'); process.exit(1); }
  console.log('✓ 全部通过');
})();
