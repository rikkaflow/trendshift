#!/usr/bin/env node
/* 触屏交互负控：破坏切栏接线、拖动接线或重加旧箭头，测试必须各自精确翻红。 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const root = path.resolve(__dirname, '..');
const original = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ts-touch-mut-'));
const test = path.join(__dirname, 'test_touch_navigation.js');
function run(html) {
  const file = path.join(tmp, 'index.html');
  fs.writeFileSync(file, html);
  try {
    execFileSync(process.execPath, [test], { env: Object.assign({}, process.env, { TS_HTML: file }), stdio: 'pipe' });
    return [];
  } catch (e) {
    const out = String(e.stdout || '') + String(e.stderr || '');
    return out.match(/^  FAIL  .*$/gm) || [];
  }
}
const arms = [
  ['横扫不再切栏目', 'if (next) switchTab(next);', 'if (next) return;', '标签点击与横扫复用 switchTab'],
  ['长按手柄要求被删除', "const row = ev.target.closest('.orow');", "const handle = ev.target.closest('[data-grip]'); const row = handle && handle.closest('.orow');", '长按拖动从栏目行启动，不需额外手柄'],
  ['拖动结果不再应用到列表 DOM', "orderDraft.forEach(id => list.appendChild(body.querySelector('[data-order-id=\"' + id + '\"]')));", 'orderDraft.forEach(id => id);', '拖动时按指针位置更新列表 DOM 顺序'],
  ['旧上下箭头重新混入面板', "'<button class=\"oic\" data-eye=\"' + id + '\" aria-label=\"'", "'<button class=\"oic\" data-up=\"' + i + '\">↑</button><button class=\"oic\" data-down=\"' + i + '\">↓</button>' + '<button class=\"oic\" data-eye=\"' + id + '\" aria-label=\"'", '移除了上下箭头排序按钮和事件分支'],
];
let bad = 0;
for (const [name, oldText, newText, expected] of arms) {
  if (!original.includes(oldText)) { console.log('  BLIND  无法施加：' + name); bad++; continue; }
  const fails = run(original.replace(oldText, newText));
  const hit = fails.some(x => x.includes(expected));
  const extra = fails.filter(x => !x.includes(expected));
  const precise = hit && extra.length === 0;
  console.log((precise ? '  RED-PRECISE  ' : '  RED-COUPLED  ') + name + (precise ? '' : ' → ' + fails.join(' | ')));
  if (!precise) bad++;
}
fs.rmSync(tmp, { recursive: true, force: true });
if (bad) { console.log('✗ ' + bad + ' 条负控未精确翻红'); process.exit(1); }
console.log('✓ 全部 3 条负控精确翻红');
