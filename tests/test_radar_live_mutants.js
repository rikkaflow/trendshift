/* 雷达行为门的变异负控：真实改坏生产代码，再跑真实测试断言。
   页面改动从 index.html 抽取；Worker 缓存改动从 worker.template.js 抽取。
   运行：node tests/test_radar_live_mutants.js */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const SRC = path.resolve(__dirname, '..');
const HTML = fs.readFileSync(path.join(SRC, 'index.html'), 'utf8');
const WORKER = fs.readFileSync(path.join(SRC, 'worker.template.js'), 'utf8');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-mut-'));
function run(html, worker) {
  const hp = path.join(tmp, 'index.html'), wp = path.join(tmp, 'worker.template.js');
  fs.writeFileSync(hp, html); fs.writeFileSync(wp, worker);
  try {
    execFileSync(process.execPath, [path.join(SRC, 'tests/test_radar_live.js')], {
      env: Object.assign({}, process.env, { TS_HTML: hp, TS_TPL: wp }), stdio: 'pipe',
    });
    return { ok: true, fails: [] };
  } catch (e) {
    const out = String(e.stdout || '') + String(e.stderr || '');
    return { ok: false, fails: (out.match(/^ {2}FAIL {2}.*$/gm) || []).map(x => x.trim()) };
  }
}
const htmlArms = [
  ['雷达客户端缓存永不过期', /if \(path === 'api\/radar' && Date\.now\(\) - \(hit\._clientCachedAt \|\| 0\) >= API_MEM_TTL\) cache\.delete\(key\);/, '/* mutant */', '雷达客户端缓存 TTL'],
  ['响应不再记录雷达缓存时间', /if \(path === 'api\/radar'\) Object\.defineProperty\(j, '_clientCachedAt', \{ value: Date\.now\(\), configurable: true \}\);/, '/* mutant */', '雷达客户端缓存 TTL'],
  ['前台刷新不再检查过期，浏览中会乱跳', /if \(Date\.now\(\) - \(st\.data\.radar\._clientCachedAt \|\| 0\) < API_MEM_TTL\) return;/, '/* mutant */', '恢复时必须先判过期'],
  ['期次分组失去平板网格', /main\.grid \.pgroup\{display:grid;grid-template-columns:repeat\(2,minmax\(0,1fr\)\);grid-column:1 \/ -1;gap:10px\}/, 'main.grid .pgroup{display:block}', '期次分组真的变网格'],
  ['桌面三列被删除', /@media \(min-width:1040px\)\{\s*main\.grid,main\.grid \.pgroup\{grid-template-columns:repeat\(3,minmax\(0,1fr\)\)\}\s*\}/, '@media (min-width:1040px){}', '横屏三列'],
  ['继续探索入口被删', /继续探索（再看 20 个）/, '/* mutant */', '继续探索按钮存在'],
  ['点击继续探索不扩展卡片批次', /view\.limit = Math\.min\(view\.limit \+ 20, view\.ordered\.length\);/, 'view.limit = view.limit;', '继续探索按钮存在'],
  ['已看条目变为永久过滤', /\(known\.has\(e\.n\) \? rest : fresh\)/, '(known.has(e.n) ? fresh : fresh)', '已呈现过的条目被挪到后面', ['全都看过时按最久没看轮换', '只有少数看过时']],
  ['已全部浏览后不再按最久没看轮换', /rest\.sort\(\(a, b\) => recency\.get\(a\.n\) - recency\.get\(b\.n\)\);/, '/* mutant */', '全都看过时按最久没看轮换'],
  ['本机已看记录被覆盖而不是追加', /const history = radarSeenGet\(\)\.filter\(name => !shown\.has\(name\)\)\.concat\(\[\.\.\.shown\]\);/, 'const history = [...shown];', '新呈现的追加在后面', ['重复呈现只刷新位置']],
  ['雷达只取 40 条，而不是 120 条候选', /api\('api\/radar', \{ n: 120 \}\)/, "api('api/radar', { n: 40 })", '进入雷达重新取 120 条候选'],
  ['筛选时把未渲染候选记作已看', /const newlyShown = items\.filter\(e => !view\.recorded\.has\(e\.n\)\)\.map\(e => e\.n\);/, 'const newlyShown = view.ordered.map(e => e.n);', '只登记实际渲染的卡片'],
  ['同一响应反复排序导致翻译/返回时换序', /if \(!view && d\) \{/, 'if (true) {', '同一响应只排一次'],
  ['手机窄屏也触发双列', /\.pgroup\{display:block\}/, '.pgroup{display:grid;grid-template-columns:repeat(2,minmax(0,1fr))}', '窄屏期次分组仍是单列'],
];
const workerArms = [
  ['雷达上游 TTL override 删除，源缓存退回六小时', /allData\(src, ctx, \{ ttl: 300, scope: 'radar' \}\)/, 'allData(src, ctx)', '雷达源数据自身缓存真实设为 300 秒'],
  ['雷达专用解析缓存 scope 删除，污染榜单缓存', /const key = \(scope \? scope \+ ':' : ''\) \+ tf;/, 'const key = tf;', '雷达源缓存使用独立 scope'],
];
let bad = 0;
for (const [name, re, rep, expect, allow = []] of htmlArms) {
  if (!re.test(HTML)) { console.log('  BLIND  无法施加：' + name); bad++; continue; }
  const r = run(HTML.replace(re, rep), WORKER);
  const hit = r.fails.some(x => x.includes(expect));
  const extra = r.fails.filter(x => !x.includes(expect) && !allow.some(a => x.includes(a)));
  const precise = !r.ok && hit && !extra.length;
  console.log((precise ? '  RED-PRECISE  ' : '  RED-COUPLED  ') + name + (precise ? '' : ' → ' + r.fails.join(' | ')));
  if (!precise) bad++;
}
for (const [name, re, rep, expect] of workerArms) {
  if (!re.test(WORKER)) { console.log('  BLIND  无法施加：' + name); bad++; continue; }
  const r = run(HTML, WORKER.replace(re, rep));
  const hit = r.fails.some(x => x.includes(expect));
  const extra = r.fails.filter(x => !x.includes(expect));
  const precise = !r.ok && hit && !extra.length;
  console.log((precise ? '  RED-PRECISE  ' : '  RED-COUPLED  ') + name + (precise ? '' : ' → ' + r.fails.join(' | ')));
  if (!precise) bad++;
}
fs.rmSync(tmp, { recursive: true, force: true });
if (bad) { console.log('✗ ' + bad + ' 条变异未精确翻红'); process.exit(1); }
console.log('✓ 全部 ' + (htmlArms.length + workerArms.length) + ' 条变异精确翻红');
