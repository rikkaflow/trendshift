/* 雷达（2026-12-12）新增判据的门：
   ① 期次日期解析与独立参考实现对拍
   ② 新鲜度必须真的改变排序（用「排名位移」量，不用「换人量」量）
   ③ 新鲜度按「每个榜自己的节奏」计，不用全局最新日
   ④ 数据新鲜度必须出现在响应里（as_of / sources / missing）
   ⑤ 回到前台：只在数据过期且不在阅读详情时重取（隔夜回来是新的，浏览中不乱跳）
   ⑥ 本机浏览历史：不删除候选；都看过时按「最久没看」轮换，不会固定在榜首
   ⑦ 平板/宽屏：期次分组真的变多列，手机保持单列
运行：node tests/test_radar_live.js
      TS_HTML=/tmp/mutant.html node tests/test_radar_live.js   ← 变异负控用 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const SRC = path.resolve(__dirname, '..');
const TPL_PATH = process.env.TS_TPL || path.join(SRC, 'worker.template.js');
const tpl = fs.readFileSync(TPL_PATH, 'utf8');
const HTML_PATH = process.env.TS_HTML || path.join(SRC, 'index.html');
const html = fs.readFileSync(HTML_PATH, 'utf8');

let fails = 0;
const check = (n, c, e) => {
  console.log((c ? '  PASS  ' : '  FAIL  ') + n + (!c && e ? '  ' + e : ''));
  if (!c) fails++;
};

/* ---------- 从生产代码原样切出纯函数 ---------- */
function cutBlock(startText, endText) {
  const i = tpl.indexOf(startText);
  if (i < 0) throw new Error('找不到 ' + startText);
  const j = tpl.indexOf(endText, i);
  if (j < 0) throw new Error('找不到结束标记 ' + endText);
  return tpl.slice(i, j + endText.length).replace(/^ {4}/gm, '');
}
function cutFn(name, src) {
  const text = src || html;
  const i = text.indexOf('function ' + name + '(');
  if (i < 0) throw new Error('index.html 里找不到 ' + name);
  /* 花括号配对取整函数；跳过字符串/正则太冒险，这些函数体里没有花括号字面量 */
  let depth = 0, j = i;
  for (; j < text.length; j++) {
    const c = text[j];
    if (c === '{') depth++;
    else if (c === '}') { depth--; if (!depth) break; }
  }
  return text.slice(i, j + 1);
}
function cutConst(name) {
  const m = new RegExp('^const ' + name + ' = [^\\n]+', 'm').exec(html);
  if (!m) throw new Error('index.html 里找不到常量 ' + name);
  return m[0];
}

const sandbox = { Math, Set, Map, Object, Number, Date, Infinity, JSON };
vm.createContext(sandbox);
vm.runInContext(cutBlock('const periodDate = (tf, key) => {', '\n    };') + '\nthis.__pd = periodDate;', sandbox);
const periodDate = sandbox.__pd;

/* ★ 独立参考：ISO 周 = 1 月 4 日所在周的周一 + (w-1)*7 */
function ref(tf, key) {
  const s = String(key || '');
  let m;
  if (tf === 'daily' && (m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s))) {
    const t = Date.UTC(+m[1], +m[2] - 1, +m[3]);
    return new Date(t).toISOString().slice(0, 10) === s ? t : 0;
  }
  if (tf === 'weekly' && (m = /^(\d{4})-W(\d{2})$/.exec(s)) && +m[2] >= 1 && +m[2] <= 53) {
    const jan4 = new Date(Date.UTC(+m[1], 0, 4));
    return jan4.getTime() - ((jan4.getUTCDay() + 6) % 7) * 864e5 + (+m[2] - 1) * 7 * 864e5;
  }
  if (tf === 'monthly' && (m = /^(\d{4})-M(\d{2})$/.exec(s)) && +m[2] >= 1 && +m[2] <= 12) return Date.UTC(+m[1], +m[2] - 1, 1);
  if (tf === 'yearly' && /^\d{4}$/.test(s)) return Date.UTC(+s, 0, 1);
  return 0;
}

console.log('[1] 期次 → 开始日（生产实现 vs 独立参考）');
{
  let bad = 0, n = 0;
  for (let y = 2019; y <= 2026; y++) {
    for (let w = 1; w <= 53; w++) { n++; if (periodDate('weekly', y + '-W' + String(w).padStart(2, '0')) !== ref('weekly', y + '-W' + String(w).padStart(2, '0'))) bad++; }
  }
  check(`ISO 周 ${n} 个取值与参考一致`, bad === 0, 'bad=' + bad);
  for (const [tf, k] of [['daily', '2026-12-12'], ['daily', '2026-02-30'], ['weekly', '2026-W50'],
    ['weekly', '2026-W00'], ['monthly', '2026-M12'], ['monthly', '2026-M13'], ['yearly', '2026'], ['weekly', '']]) {
    check(`${tf} ${k || '(空)'} 与参考一致`, periodDate(tf, k) === ref(tf, k), periodDate(tf, k) + ' vs ' + ref(tf, k));
  }
  check('非法日期（2 月 30 日）判为无效', periodDate('daily', '2026-02-30') === 0);
}

/* ---------- 真实候选池：用 tests/fixtures 的四个榜 ---------- */
const TFS = ['daily', 'weekly', 'monthly', 'yearly'];
const up = {};
for (const tf of TFS) up[tf] = JSON.parse(fs.readFileSync(path.join(SRC, 'tests/fixtures/trend-' + tf + '.json'), 'utf8'));

function poolOf(useGlobalAnchor) {
  const pool = new Map();
  const latest = {};
  let global = 0;
  for (const tf of TFS) {
    const keys = [...new Set(up[tf].map(x => x.period_key))].sort().reverse();
    latest[tf] = periodDate(tf, keys[0]);
    global = Math.max(global, latest[tf]);
  }
  for (const tf of TFS) for (const e of up[tf]) {
    const at = periodDate(tf, e.period_key);
    const k = e.full_name.toLowerCase();
    let cur = pool.get(k);
    if (!cur) { cur = { n: e.full_name, d: '', l: '', s: 0, t: [], best: e.rank, periods: 0, seen: new Set(), at: 0, tf: '' }; pool.set(k, cur); }
    if (at > cur.at) Object.assign(cur, { d: e.description || '', l: e.language || '', s: e.stars_total || 0, t: e.tags || [], at, tf });
    cur.best = Math.min(cur.best, e.rank);
    const id = tf + ':' + e.period_key;
    if (!cur.seen.has(id)) { cur.seen.add(id); cur.periods++; }
  }
  for (const v of pool.values()) {
    /* ★ 一定要在赋值前算：写成 `latest[v.tf] - v.at` 时 v.lag 还没定义，
       表达式里的 0.5 之类「看起来对」的 NaN 会被滤掉，掩盖真实差异。 */
    v.lag = useGlobalAnchor ? (global - v.at) / 864e5 : (latest[v.tf] - v.at) / 864e5;
  }
  return { pool, latest, byName: pool, global };
}

/* 生产里的三轴（与 worker 默认兴趣画像一致） */
const LANGS = new Set('Kotlin,Dart,Java,Swift'.split(','));
const WORDS = ('android,ios,proxy,vpn,clash,v2ray,sing-box,vless,vmess,trojan,agent,llm,gemini,codex,claude,chatgpt,ai,cloudflare,telegram,manga,comic,music,video,player,reader,download,skills,automation,hermes,rikka,mihon,obsidian').split(',');
const relOf = e => {
  let s = LANGS.has(e.l) ? 0.5 : 0;
  const txt = ((e.d || '') + ' ' + (e.t || []).join(' ')).toLowerCase();
  let h = 0; for (const w of WORDS) if (txt.includes(w)) h++;
  return Math.min(s + Math.min(h, 3) * 0.17, 1);
};
const surOf = stars => Math.max(0, Math.min(1, 1 - (Math.log10(Math.max(stars || 1, 1)) - 3) / 2));
const valOf = e => {
  if (!(e.periods > 0)) return 0;
  let s = 0, d = (e.d || '').length;
  s += d > 80 ? 0.3 : d > 40 ? 0.18 : 0;
  s += Math.min(e.periods, 8) / 8 * 0.4;
  s += (e.best || 999) <= 10 ? 0.3 : (e.best || 999) <= 25 ? 0.15 : 0;
  return Math.min(s, 1);
};

function ranked(useGlobalAnchor, halfLife) {
  const { pool } = poolOf(useGlobalAnchor);
  return [...pool.values()].map(e => {
    const base = relOf(e) * surOf(e.s) * valOf(e);
    const fresh = Math.pow(0.5, Math.max(0, e.lag) / halfLife);
    return { n: e.n, lag: e.lag, base, score: base * (0.2 + 0.8 * fresh) };
  }).sort((a, b) => b.score - a.score);
}

console.log('\n[2] 新鲜度必须真的改变排序');
{
  const rows = ranked(false, 30);
  const oldTop = [...rows].sort((a, b) => b.base - a.base).map(x => x.n);
  const newTop = rows.map(x => x.n);
  const rankOld = new Map(oldTop.map((n, i) => [n, i]));
  const lagOf = new Map(rows.map(x => [x.n, x.lag]));
  const lifted = newTop.slice(0, 40).filter(n => lagOf.get(n) <= 14 && rankOld.get(n) - newTop.indexOf(n) >= 4);
  check(`≤14 天新上榜的项目挤进前 40：${lifted.length} 个（要求 ≥4）`, lifted.length >= 4,
    lifted.map(n => n + '(' + Math.round(lagOf.get(n)) + 'd)').join(','));
  const overlap = newTop.slice(0, 40).filter(n => rankOld.get(n) < 40).length;
  console.log(`  NOTE   新/旧 top40 重合 ${overlap}/40（记录性事实：候选池只有 ~2200 个且持续有分的约一百个，时效只在其中重排）`);
  /* 变异：半衰期无限长 → 新鲜度恒为 1 → 与旧公式完全一致 → lifted 必须归零 */
  const mutRows = ranked(false, 1e9);
  const mutTop = mutRows.map(x => x.n);
  const lagM = new Map(mutRows.map(x => [x.n, x.lag]));
  const mutLifted = mutTop.slice(0, 40).filter(n => lagM.get(n) <= 14 && rankOld.get(n) - mutTop.indexOf(n) >= 4);
  check('变异（半衰期→∞）→ 排序退化成旧公式，没有「被抬起的近期项」', mutLifted.length === 0, 'got=' + mutLifted.length);

  /* ★ 生产代码里「零点取哪个日子」必须从模板切出来验：测试自己复写一遍，
     就永远验不到生产是否用了全局最新日（变异成全局基准会静默全绿）。 */
  const anchor0 = tpl.indexOf('const age = e.at ?');
  const anchorLine = tpl.slice(anchor0, tpl.indexOf(';', anchor0) + 1);
  check('生产的零点取「该榜自己最新一期」latest[e.tf]，不是全局最新日',
    /latest\[e\.tf\]/.test(anchorLine) && !/Math\.max\(\.\.\.Object\.values/.test(anchorLine),
    anchorLine.replace(/\s+/g, ' ').slice(0, 120));

  /* ★ 光看「排序变了」抓不住魔数被改：生产里的生产函数必须真的产出 30 天半衰期。
     从 worker 模板原样切出 freshnessOf，与这里写死的期望值对拍（期望值是字面量）。 */
  const i = tpl.indexOf('const freshnessOf = ');
  if (i < 0) { check('worker 里有 freshnessOf 纯函数', false); }
  else {
    /* 单行箭头函数：取到行尾分号即可（不能按 `\n    };` 找——那只适用于块体） */
    const lineEnd = tpl.indexOf(';', i);
    const freshnessOf = new Function(
      tpl.slice(i, lineEnd + 1).replace(/^ {4}/gm, '') + '\nreturn freshnessOf;')();
    const near = (a, b) => Math.abs(a - b) < 1e-9;
    check('freshnessOf(0) = 1', near(freshnessOf(0), 1), String(freshnessOf(0)));
    check('freshnessOf(30) = 0.5（半衰期就是 30 天，不是别的数）', near(freshnessOf(30), 0.5), String(freshnessOf(30)));
    check('freshnessOf(60) = 0.25', near(freshnessOf(60), 0.25), String(freshnessOf(60)));
    check('freshnessOf(365) < 0.01（旧项目几乎拿不到新鲜度）', freshnessOf(365) < 0.01, String(freshnessOf(365)));
  }
}

console.log('\n[3] 时段按每个榜自己的节奏计（变异：改用全局最新日必须被抓到）');
{
  const per = poolOf(false), glob = poolOf(true);
  const perPool = per.pool, globPool = glob.pool;
  /* ★ 记录里只有一条 tf（最后一次上榜的榜），所以逐榜基准同样按这一条算。
     这正是生产语义：用「它最后一次上的那个榜」的最新期次作零点。 */
  const diff = [...perPool.values()].filter(a => (() => {
    const g = globPool.get(a.n);
    /* ★ 大小写不能直接查：池键是全小写，而 a.n 是显示名；早期大小写不同的重复条目
       只有一方带进去，直接 get 会得到 undefined 并抛错。 */
    return g && Math.abs(a.lag - g.lag) > 0.5;
  })());
  check(`逐榜基准与全局基准在 ${diff.length} 个仓库上给出不同的「过期天数」（证明两者不是同一件事）`, diff.length > 0);
  const w = [...perPool.values()].find(a => a.tf === 'weekly');
  /* 分榜看差异条数：只有「不是全局最新那个榜」的榜才可能多背天数。
     变异成全局基准时，daily 的差异会归零（它本身就是全局最新），weekly/monthly/yearly 全变。 */
  const byTf = {};
  for (const a of diff) byTf[a.tf] = (byTf[a.tf] || 0) + 1;
  check('逐榜基准的差异覆盖 weekly（全局基准下它会凭空多背天数）', (byTf.weekly || 0) > 0, JSON.stringify(byTf));
  check('逐榜基准下 daily 不该有差异（它就是全局最新），差异全部来自别的榜',
    !byTf.daily && (byTf.weekly || 0) + (byTf.monthly || 0) + (byTf.yearly || 0) > 0, JSON.stringify(byTf));
  const wg = w && globPool.get(w.n);
  check('同一个 weekly 仓库：逐榜基准下不会凭空多背几天', w && wg && w.lag < (wg.lag - 3),
    w && wg ? `per=${w.lag.toFixed(1)}d global=${wg.lag.toFixed(1)}d` : 'no weekly repo');
}

console.log('\n[4] 响应必须带数据新鲜度（不是「打开了就叫新」）');
{
  check('worker 返回 as_of', /as_of:/.test(tpl));
  check('worker 返回四个榜的最新期次 sources', /sources, missing, generated_at/.test(tpl));
  check('某个榜抓不到时列进 missing 而不是静默丢掉', /missing\.push\(src\)/.test(tpl));
  check('四个榜全挂才报错（单榜失败仍可出雷达）', /if \(missing\.length === 4\) throw/.test(tpl));
  check('底层 allData 默认仍保留原榜单六小时 TTL',
    /const CACHE_TTL = 6 \* 3600/.test(tpl) &&
    /async function allData\(tf, ctx, options = \{\}\)/.test(tpl) &&
    /Number\(options\.ttl\) \|\| CACHE_TTL/.test(tpl));
  const radarCall = tpl.match(/allData\(src, ctx, \{ ttl: (\d+), scope: 'radar' \}\)/);
  check('雷达源数据自身缓存真实设为 300 秒', !!radarCall && radarCall[1] === '300', radarCall && radarCall[0]);
  check('雷达源缓存使用独立 scope，不污染榜单六小时缓存',
    /const key = \(scope \? scope \+ ':' : ''\) \+ tf/.test(tpl) &&
    /const cacheKey = 'https:\/\/ts\.internal\/up\/' \+ \(scope \? scope \+ '\/' : ''\) \+ tf/.test(tpl));
  check('雷达 API 自身缓存上限 300 秒', /generated_at: new Date\(now\)\.toISOString\(\) \}, 300\)/.test(tpl));
}

console.log('\n[5] 回到前台 → 只在数据过期且不在阅读时重取');
{
  check('存在 visibilitychange 监听', /addEventListener\('visibilitychange'/.test(html));
  const i = html.indexOf("addEventListener('visibilitychange'");
  /* 括号配对取整个 handler，不用固定字符窗口：窗口一截断，判据就会「看起来通过/失败」。 */
  let depth = 0, k = html.indexOf('{', i);
  for (; k < html.length; k++) { if (html[k] === '{') depth++; else if (html[k] === '}') { depth--; if (!depth) break; } }
  const body = html.slice(i, k + 1);
  check('恢复时只在雷达栏目刷新', /st\.tf !== 'radar'\)\s*return|st\.tf === 'radar'/.test(body), body.slice(0, 120));
  check('恢复时不重复请求（进行中标志 st.fetching 挡住重入）', /st\.fetching/.test(body));
  check('恢复时在详情页不动（不把人从读的地方拽走）', /classList\.contains\('detail'\)/.test(body));
  check('恢复时必须先判过期（未过期不重取，避免浏览中乱跳）',
    /API_MEM_TTL/.test(body) && /_clientCachedAt/.test(body), body.replace(/\s+/g, ' ').slice(0, 200));
  check('列表缓存按栏目隔离（st.data.radar 只写雷达）', /st\.data = \{ radar:/.test(html));
  /* 客户端内存缓存必须与服务端 300 秒同尺度，否则「刷新」只是又读了一遍本机旧响应 */
  check('雷达客户端缓存 TTL 对齐 Worker 的 300 秒并写入缓存时间',
    /API_MEM_TTL\s*=\s*5\s*\*\s*60\s*\*\s*1000/.test(html) &&
    /path === 'api\/radar' && Date\.now\(\) - \(hit\._clientCachedAt \|\| 0\) >= API_MEM_TTL/.test(html) &&
    /Object\.defineProperty\(j, '_clientCachedAt', \{ value: Date\.now\(\)/.test(html));
}

console.log('\n[6] 本机浏览历史：不删除、按最久没看轮换');
{
  const src = cutFn('radarRotate');
  const sb = { Math, Map, Set, JSON, Object, Number, Array, Infinity };
  vm.createContext(sb);
  vm.runInContext(src + ';this.__rot=radarRotate;', sb);
  const rot = sb.__rot;
  const items = Array.from({ length: 60 }, (_, i) => ({ n: 'r' + i, score: 1 - i * 0.01 }));
  const seen = ['r0', 'r1', 'r2', 'r3', 'r4', 'r5', 'r6', 'r7'];
  const out = rot(items, seen);
  check('已呈现过的条目被挪到后面', out.slice(0, 4).every(x => !seen.includes(x.n)), out.slice(0, 4).map(x => x.n).join(','));
  check('总条数不变（降权不删除）', out.length === items.length);
  const allSeen = rot(items, items.map(x => x.n));
  check('全都看过时仍返回完整列表（不会因为去重变空）', allSeen.length === items.length);
  check('没有记忆时顺序不变', JSON.stringify(rot(items, []).map(x => x.n)) === JSON.stringify(items.map(x => x.n)));
  /* ★ 饱和形态：全看过时不能又固定回原始榜首，必须按「最久没看」翻上来。
     历史按最久→最近保存，所以最早记录的那批应该排在最前面。 */
  const history = items.map(x => x.n);
  /* 饱和形态：全看过时不能又固定回原始榜首，必须按「最久没看」翻上来。
     历史按最久→最近保存。这里刻意把顺序旋转过（r30 最久没看），
     否则「不排序」与「按最久没看」在原始顺序上恰好一致，变异抓不出来。 */
  const rotatedHistory = items.map(x => x.n).slice(30).concat(items.map(x => x.n).slice(0, 30));
  const sat = rot(items, rotatedHistory);
  check('全都看过时按最久没看轮换（不是又回到原榜首）',
    sat[0].n === 'r30' && sat[1].n === 'r31' && sat[sat.length - 1].n === 'r29',
    sat.slice(0, 3).map(x => x.n).join(',') + ' … ' + sat[sat.length - 1].n);
  const rotated = rot(items, ['r10', 'r11']);
  check('只有少数看过时，它们沉到末尾', rotated.slice(-2).map(x => x.n).join(',') === 'r10,r11',
    rotated.slice(-2).map(x => x.n).join(','));
  check('实现是 fresh.concat(rest)（全部保留），不是只返回 fresh', /fresh\.concat\(rest\)/.test(src));
  check('降权不是过滤（源码里没有 filter 掉已看条目）', !/items\.filter\([^)]*!seen/.test(src));

  /* 浏览历史写入：新看到的追加到末尾，旧记录前移，上限内不丢最近的 */
  const seenSrc = cutFn('radarSeenGet') + '\n' + cutFn('radarSeenSet');
  const store = {};
  const sb2 = {
    Math, Map, Set, JSON, Object, Number, Array, String,
    RADAR_SEEN_MAX: 240,
    read: k => (store[k] === undefined ? null : JSON.parse(store[k])),
    save: (k, v) => { store[k] = JSON.stringify(v); },
  };
  vm.createContext(sb2);
  vm.runInContext(seenSrc + ';this.get=radarSeenGet;this.set=radarSeenSet;', sb2);
  sb2.set(['a', 'b']);
  sb2.set(['c']);
  check('新呈现的追加在后面，旧记录保留', JSON.stringify(sb2.get()) === '["a","b","c"]', JSON.stringify(sb2.get()));
  sb2.set(['b']);
  check('重复呈现只刷新位置，不产生重复项', JSON.stringify(sb2.get()) === '["a","c","b"]', JSON.stringify(sb2.get()));
  const many = Array.from({ length: 260 }, (_, i) => 'x' + i);
  sb2.set(many);
  check('浏览历史上限 240，保留最近的一批', sb2.get().length === 240 && sb2.get().slice(-1)[0] === 'x259',
    sb2.get().length + ' / ' + sb2.get().slice(-1)[0]);
  check('非字符串脏数据被丢弃（localStorage 可能被手改）',
    (() => { store['ts:radar:seen'] = JSON.stringify(['a', 1, null, 'b']); return JSON.stringify(sb2.get()) === '["a","b"]'; })());
}

console.log('\n[7] 雷达分批探索：固定顺序 + 明确的继续探索入口');
{
  check('进入雷达重新取 120 条候选（不是只拿一屏 40）', /api\('api\/radar', \{ n: 120 \}\)/.test(html));
  check('同一响应只排一次（翻译/筛选/返回不改序）', /const radarViews = new WeakMap\(\)/.test(html) &&
    /if \(!view && d\) \{/.test(html));
  check('首屏只渲染 20 条，后续按需扩展', /limit: 20/.test(html) && /slice\(0, view \? view\.limit : 20\)/.test(html));
  check('继续探索按钮存在且扩展当前候选', /继续探索（再看 20 个）/.test(html) &&
    /view\.limit = Math\.min\(view\.limit \+ 20, view\.ordered\.length\)/.test(html));
  check('只登记实际渲染的卡片（筛选不误标已看）', /const newlyShown = items\.filter\(e => !view\.recorded\.has\(e\.n\)\)/.test(html));
  check('迟到的旧响应不会覆盖新栏目', /if \(token !== st\.refreshToken\) return;/.test(html));
  check('详情卡点击交由父容器 #list 统一委托',
    /\$\('#list'\)\.addEventListener\('click', ev => \{[\s\S]{0,500}ev\.target\.closest\('\.card'\)/.test(html));
}

console.log('\n[8] 平板/宽屏布局');
{
  check('列表容器带网格类（由 JS 根据栏目切换）',
    /list\.classList\.add\('grid'\)/.test(html) && /classList\.remove\('grid'\)/.test(html));
  /* 网格类必须成对出现：只 add 不 remove = 雷达/热议也被切成网格 */
  check('网格类是 add/remove 成对的（雷达等栏目会摘掉）',
    /if \(!\(d && \(d\.radar \|\| \(d\.items && !d\.search/.test(html));
  check('宽屏断点 ≥700px 存在', /@media\s*\(min-width:\s*700px\)/.test(html));
  check('平板两列', /main\.grid\{display:grid;grid-template-columns:repeat\(2,minmax\(0,1fr\)\)/.test(html));
  check('横屏三列', /@media \(min-width:1040px\)\{\s*main\.grid,main\.grid \.pgroup\{grid-template-columns:repeat\(3,minmax\(0,1fr\)\)\}/.test(html));
  check('期次分组真的变网格（不是内层卡片被外层 grid 压成一列）',
    /main\.grid \.pgroup\{display:grid;grid-template-columns:repeat\(2,minmax\(0,1fr\)\);grid-column:1 \/ -1/.test(html));
  check('期次标题跨整行', /main\.grid \.pgroup-h\{display:block;grid-column:1 \/ -1\}/.test(html));
  check('普通浏览器也有最大宽度（不是只给 standalone 模式）', /--sheet:min\(1[0-9]{3}px, 100%\)/.test(html));
  check('继续探索按钮跨列', /\.radar-more\{grid-column:1 \/ -1\}/.test(html));
  /* ★ 断点必须真的是 700px：把所有 (min-width: <n>px) 里的 n 取出来，最小值不能小于 640
     （小屏手机 390–430px；平板竖屏 768px）。变异成 (min-width:1px) 会立刻被抓到。 */
  const minWidths = [...html.matchAll(/\(min-width:\s*(\d+)px\)/g)].map(m => +m[1]);
  check('最小断点 ≥ 640px（窄屏不上双列）', minWidths.length > 0 && Math.min(...minWidths) >= 640, JSON.stringify(minWidths));
  /* 手机必须还是单列：1fr 的默认规则在断点之外 */
  check('窄屏期次分组仍是单列', /\.pgroup\{display:block\}/.test(html));
}

console.log('');
if (fails) { console.log('✗ ' + fails + ' 项失败'); process.exit(1); }
console.log('✓ 全部通过');
