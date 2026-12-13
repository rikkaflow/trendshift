#!/usr/bin/env node
/* Trendshift 触屏交互回归：直接执行生产纯函数，接线判据检查真实 DOM 事件路径。 */
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const html = fs.readFileSync(process.env.TS_HTML || path.join(__dirname, '..', 'index.html'), 'utf8');
let fails = 0;
const check = (name, ok, extra) => {
  console.log((ok ? '  PASS  ' : '  FAIL  ') + name + (!ok && extra ? '  ' + extra : ''));
  if (!ok) fails++;
};
function cutFn(name) {
  const start = html.indexOf('function ' + name + '(');
  if (start < 0) throw new Error('找不到生产函数 ' + name);
  let depth = 0, quote = '', esc = false;
  for (let i = html.indexOf('{', start); i < html.length; i++) {
    const c = html[i];
    if (quote) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || c === "'" || c === '`') { quote = c; continue; }
    if (c === '{') depth++;
    else if (c === '}' && --depth === 0) return html.slice(start, i + 1);
  }
  throw new Error('生产函数括号不闭合：' + name);
}
const sandbox = { Set, Math };
vm.createContext(sandbox);
vm.runInContext(cutFn('adjacentTab') + '\n' + cutFn('moveTabOrder') + '\nthis.api={adjacentTab,moveTabOrder};', sandbox);
const { adjacentTab, moveTabOrder } = sandbox.api;

console.log('[1] 横向手势目标按可见栏目相邻关系计算');
const order = ['radar','weekly','daily','mentions','topics'];
const hidden = new Set(['daily']);
check('向左扫从本周切到热议（跳过隐藏的今日）', adjacentTab(order, hidden, 'weekly', 1) === 'mentions');
check('向右扫从热议回到本周', adjacentTab(order, hidden, 'mentions', -1) === 'weekly');
check('首栏不能向前越界', adjacentTab(order, hidden, 'radar', -1) === null);
check('尾栏不能向后越界', adjacentTab(order, hidden, 'topics', 1) === null);
check('当前栏目隐藏/不存在时不猜目标', adjacentTab(order, hidden, 'daily', 1) === null);
check('零方向不切换', adjacentTab(order, hidden, 'weekly', 0) === null);

console.log('[2] 拖动排序的生产算法');
check('向下移动一项', JSON.stringify(moveTabOrder(order, 1, 3)) === JSON.stringify(['radar','daily','mentions','weekly','topics']));
check('向上移动末项', JSON.stringify(moveTabOrder(order, 4, 0)) === JSON.stringify(['topics','radar','weekly','daily','mentions']));
check('同位置拖动不改顺序', JSON.stringify(moveTabOrder(order, 2, 2)) === JSON.stringify(order));
check('越界索引不破坏顺序', JSON.stringify(moveTabOrder(order, -1, 2)) === JSON.stringify(order));

console.log('[3] 真实 UI 事件接线与旧控件清理');
const switchAt = html.indexOf('function switchTab(');
const switchEnd = html.indexOf('\n}\n', switchAt) + 3;
const switchBody = html.slice(switchAt, switchEnd);
const bindAt = html.indexOf('function bindControls(');
const orderAt = html.indexOf('function renderOrderPanel(');
const orderBody = orderAt < 0 ? '' : cutFn('renderOrderPanel');
check('标签点击与横扫复用 switchTab', /switchTab\(b\.dataset\.tf\)/.test(html) && /if \(next\) switchTab\(next\)/.test(html));
check('栏目切换清理期次、搜索、主题二级页并重置分页', /st\.period = null; st\.q = ''/.test(switchBody) && /st\.topicSlug = null/.test(switchBody) && /resetPaging\(\)/.test(switchBody));
check('横扫仅在列表监听，忽略鼠标与控件', /\$\('#list'\)\.addEventListener\('pointerdown'/.test(html) && /ev\.pointerType === 'mouse'/.test(html) && /closest\('a,button,input,select,textarea/.test(html));
check('横扫要求明显水平位移且避免误开卡片', /Math\.abs\(dx\) < 72/.test(html) && /suppressSwipeClick/.test(html));
check('长按拖动从栏目行启动，不需额外手柄', /const row = ev\.target\.closest\('\.orow'\)/.test(orderBody) && !/data-grip|o-grip/.test(html) && /pressTimer = setTimeout\(\(\) => \{/.test(orderBody) && /\}, 320\)/.test(orderBody));
check('拖动时按指针位置更新列表 DOM 顺序', /elementFromPoint/.test(orderBody) && /list\.appendChild/.test(orderBody) && /orderDraft = moveTabOrder\(orderDraft, from, targetIndex\)/.test(orderBody));
check('隐藏项、恢复默认、完成按钮仍保留', /data-eye/.test(orderBody) && /id="oReset"/.test(orderBody) && /id="oDone"/.test(orderBody));
check('移除了旧排序按钮的禁用和隐藏态样式', !/\.oic\[disabled\]|\.oic\.on/.test(html));
check('最少保留一个栏目', /hiddenDraft\.size < orderDraft\.length - 1/.test(orderBody));
check('移除了上下箭头排序按钮和事件分支', !/data-up|data-down/.test(orderBody) && !/data-up|data-down/.test(html));
check('平板 PWA 不锁定方向，允许横竖屏', /"orientation"\s*:\s*"any"/.test(fs.readFileSync(path.join(__dirname, '..', 'manifest.webmanifest'), 'utf8')));

if (fails) { console.log('✗ ' + fails + ' 项失败'); process.exit(1); }
console.log('✓ 全部通过');
