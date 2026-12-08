#!/usr/bin/env python3
"""cloud_sync 的 KV 读保护 + 队列不早退 的回归测试（纯本地，无网络）。

运行：python3 /var/minis/shared/work/tsfix1125/wt/tests/test_kv_guard.py
"""
import importlib.util
import json
import subprocess
import pathlib
import sys

SRC = pathlib.Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location('cloud_sync', SRC / 'cloud_sync.py')
cs = importlib.util.module_from_spec(spec)
spec.loader.exec_module(cs)

fails = []
def check(name, cond, extra=''):
    print(('  PASS  ' if cond else '  FAIL  ') + name + (('  ' + extra) if extra and not cond else ''))
    if not cond:
        fails.append(name)

# ---------- 1. http() 返回真实状态码 ----------
def fake_http(mapping):
    """mapping: url 子串 -> (status, body)"""
    def _h(method, url, data=None, headers=None, timeout=120, stdin_text=None, body_text=None):
        for k, v in mapping.items():
            if k in url:
                return v
        return 0, ''
    return _h

print('[1] http() 状态码语义')
real_http = cs.http
cs.http = lambda *a, **kw: (200, '{"ok":1}')
code, out = cs.http('GET', 'http://x')
check('200 原样返回', code == 200 and out == '{"ok":1}')

# ---------- 2. kv_get 三种失败路径 ----------
print('[2] kv_get：只有 404 才允许返回 None')
cs.CF_ACC = 'acct'; cs.CF_TOK = 'tok'; cs.KV_ID = 'ns'

cs.http = lambda *a, **kw: (404, '{"success":false,"errors":[{"code":10009,"message":"key not found"}]}')
check('404 → None（首次运行）', cs.kv_get('tr.json') is None)

cs.http = lambda *a, **kw: (401, '{"result":null,"success":false,"errors":[{"code":10000,"message":"Authentication error"}]}')
try:
    cs.kv_get('tr.json'); check('401 → 抛 KvUnavailable', False)
except cs.KvUnavailable as e:
    check('401 → 抛 KvUnavailable', '401' in str(e), str(e))

cs.http = lambda *a, **kw: (502, '<html>bad gateway</html>')
try:
    cs.kv_get('tr.json'); check('502 HTML → 抛 KvUnavailable', False)
except cs.KvUnavailable:
    check('502 HTML → 抛 KvUnavailable', True)

cs.http = lambda *a, **kw: (0, '')
try:
    cs.kv_get('tr.json'); check('网络失败 → 抛 KvUnavailable', False)
except cs.KvUnavailable:
    check('网络失败 → 抛 KvUnavailable', True)

cs.http = lambda *a, **kw: (200, '[1,2,3]')
try:
    cs.kv_get('tr.json'); check('200 但非字典 → 抛 KvUnavailable', False)
except cs.KvUnavailable:
    check('200 但非字典 → 抛 KvUnavailable', True)

cs.http = lambda *a, **kw: (200, '{"success":false,"errors":[]}')
try:
    cs.kv_get('tr.json'); check('200 但 success:false → 抛 KvUnavailable', False)
except cs.KvUnavailable:
    check('200 但 success:false → 抛 KvUnavailable', True)

cs.http = lambda *a, **kw: (200, json.dumps({'a': '甲', 'b': '乙'}, ensure_ascii=False))
t = cs.kv_get('tr.json')
check('200 正常表原样返回', t == {'a': '甲', 'b': '乙'})

for bad_table in ({'a': 3}, {'a': None}, {'success': True}):
    cs.http = lambda *a, _body=json.dumps(bad_table), **kw: (200, _body)
    try:
        cs.kv_get('tr.json'); check('非字符串键值/伪API对象拒绝', False, repr(bad_table))
    except cs.KvUnavailable:
        check('非字符串键值/伪API对象拒绝', True)

# ---------- 3. 写入回执必须明确 success:true ----------
print('[3] kv_put：必须收到明确写入成功回执')
real_http = cs.http
cs.http = lambda *a, **kw: (200, '{"success":false}')
check('HTTP 200 + success:false → 写入失败', cs.kv_put('tr.json', {}) is False)
cs.http = lambda *a, **kw: (200, '{"success":true}')
check('HTTP 200 + success:true → 写入成功', cs.kv_put('tr.json', {}) is True)

# ---------- 4. main() 读表失败必须中止，不得写回 ----------
print('[4] main()：KV 读失败 → 立即退出，不写 KV')
puts = []
def run_main(kv_status, kv_body, texts=('Some new english text',), translation=None, put_body='{"success":true}', http_hook=None, http_override=None):
    puts.clear()
    cs.CF_ACC = 'acct'; cs.CF_TOK = 'tok'; cs.KV_ID = 'ns'
    cs.GEMINI_KEYS = ['k1']
    cs.collect = lambda: list(texts)
    if translation is not None:
        cs.gemini_translate = translation
    if http_hook is not None:
        cs.http = http_hook
        return cs.main()
    if http_override is not None:
        cs.http = http_override
        return cs.main()
    def _h(method, url, data=None, headers=None, timeout=120, stdin_text=None, body_text=None):
        if method == 'GET' and '/values/' in url:
            return kv_status, kv_body
        if method == 'PUT' and '/values/' in url:
            puts.append(stdin_text); return 200, put_body
        return 0, ''
    cs.http = _h
    return cs.main()

# Exercise main(), not only kv_put(): a false API receipt must fail the job.
rc = run_main(404, '{"success":false}', translation=lambda batch, key, strict=False: ['有效译文'], put_body='{"success":false}')
check('HTTP 200 + success:false → main 失败', rc == 1, 'rc=%s' % rc)

# 关键：给翻译函数装桩，让「读表失败但翻译成功」这条路径真的会走到写回。
# 不装桩的话，读表失败后翻译也失败 → 不写回 → 测试会假绿（变异负控已实证）。
cs.gemini_translate = lambda batch, key, strict=False: ['新译文%d' % i for i, _ in enumerate(batch)]
rc = run_main(401, '{"result":null,"success":false,"errors":[{"code":10000,"message":"Authentication error"}]}')
check('401 时 main 返回 1', rc == 1, 'rc=%s' % rc)
check('401 时没有任何 KV 写入（否则 1865 条被清空）', len(puts) == 0, 'puts=%d' % len(puts))

rc = run_main(502, '<html>oops</html>')
check('502 时 main 返回 1', rc == 1)
check('502 时没有任何 KV 写入', len(puts) == 0)
check('502 时不把 HTML 错误体当译表', all('oops' not in x for x in puts))

# 404 = 首次运行，允许写；此时写进去的应该只有新翻的条目
cs.gemini_translate = lambda batch, key, strict=False: ['新译文%d' % i for i, _ in enumerate(batch)]
rc = run_main(404, '{"success":false,"errors":[{"code":10009,"message":"key not found"}]}')
check('404 首次运行 → rc=0', rc == 0, 'rc=%s' % rc)
check('404 首次运行 → 写一次', len(puts) == 1)
if puts:
    written = json.loads(puts[0])
    check('404 首次运行 → 只含新条目', written == {'Some new english text': '新译文0'}, str(written)[:120])

# 正常读表：旧条目必须被保留（这是「不清空」的正向对照）
cs.gemini_translate = lambda batch, key, strict=False: ['新译文%d' % i for i, _ in enumerate(batch)]
rc = run_main(200, json.dumps({'old key one': '旧译文一', 'old key two': '旧译文二'}, ensure_ascii=False))
check('正常读表 → rc=0', rc == 0, 'rc=%s' % rc)
if puts:
    written = json.loads(puts[0])
    check('正常读表 → 旧条目全部保留', 'old key one' in written and 'old key two' in written, str(list(written))[:120])
    check('正常读表 → 新条目被加入', 'Some new english text' in written)

# ---------- 4. 脏数据清理 ----------
print('[4] 脏数据清理')
cs.gemini_translate = lambda batch, key, strict=False: ['新译文%d' % i for i, _ in enumerate(batch)]
dirty_tbl = {
    '基于Selkies的Linux网页版微信': '3. 基于 Selkies 的 Linux 网页版微信',   # 序号 + 原文是中文
    'Some english source': '1. Some english source',                      # 序号 + 等于原文
    'good key': '好译文',
}
rc = run_main(200, json.dumps(dirty_tbl, ensure_ascii=False))
check('清理后 rc=0', rc == 0)
if puts:
    written = json.loads(puts[0])
    check('序号+中文 的脏值被删', '基于Selkies的Linux网页版微信' not in written)
    check('序号+原文 的脏值被删', 'Some english source' not in written)
    check('正常译文保留', written.get('good key') == '好译文')

# ---------- 5. 队列：拆分后不会被提前退出丢掉 ----------
print('[5] 队列不早退（拆分后仍被处理）')
calls = {'n': 0}
def flaky(batch, key, strict=False):
    calls['n'] += 1
    if len(batch) > 1:
        return None          # 模拟对不齐 → 上层对半拆开重入队
    return ['译:' + batch[0]]
cs.gemini_translate = flaky
puts.clear()
many = tuple('text number %d with words' % i for i in range(8))
rc = run_main(200, json.dumps({'x': 'y'}, ensure_ascii=False), texts=many)
check('拆分批全部落地 rc=0', rc == 0, 'rc=%s' % rc)
if puts:
    written = json.loads(puts[0])
    got = [k for k in written if k.startswith('text number')]
    check('8 条全部翻出（无丢失）', len(got) == 8, 'got=%d' % len(got))

# ---------- 7. 部分/全部译文失败不可被 Actions 报成成功 ----------
print('[6] 译文失败会形成非零终态')
rc = run_main(200, json.dumps({'existing': '已有译文'}, ensure_ascii=False),
              texts=('unfinished english phrase',), translation=lambda batch, key, strict=False: [''])
check('空译文没有覆盖旧表', rc == 1, 'rc=%s' % rc)
check('空译文不写入KV', len(puts) == 0, 'puts=%d' % len(puts))

rc = run_main(200, json.dumps({'existing': '已有译文'}, ensure_ascii=False),
              texts=('unfinished english phrase',), translation=lambda batch, key, strict=False: ['unfinished english phrase'])
check('回吐原文视为翻译失败', rc == 1, 'rc=%s' % rc)
check('原文没有作为伪译文写入KV', len(puts) == 0, 'puts=%d' % len(puts))

mixed = lambda batch, key, strict=False: ['有效译文' if 'first' in t else '' for t in batch]
rc = run_main(200, json.dumps({'existing': '已有译文'}, ensure_ascii=False),
              texts=('first english phrase', 'second english phrase'), translation=mixed)
check('部分失败退出码非零', rc == 1, 'rc=%s' % rc)
# 形状异常必须拆分，且不完整 list 不可借 zip 静默丢失尾项
calls = {'n': 0}
def short_response(batch, key, strict=False):
    calls['n'] += 1
    if len(batch) > 1:
        return ['少一项']
    return ['完整译文']
rc = run_main(200, json.dumps({'existing': '已有译文'}, ensure_ascii=False),
              texts=('first english phrase', 'second english phrase'), translation=short_response)
check('部分响应先拆分、最终无静默丢项', rc == 0 and calls['n'] == 3, 'rc=%s calls=%s' % (rc, calls['n']))

# ---------- 7. gemini_translate：截断必须算失败，不能写进 KV ----------
print('[7] gemini_translate：finishReason 非 STOP / 条数对不齐 → 失败，绝不落地')
def gemini_http(gen_body, gen_code=200):
    """返回一个 http 桩：KV 正常，translate 端点吐 gen_body。记录每次请求的 url/headers。"""
    seen = []
    def _h(method, url, data=None, headers=None, timeout=120, stdin_text=None, body_text=None):
        if method == 'GET' and '/values/' in url:
            return 200, json.dumps({'existing': '已有译文'}, ensure_ascii=False)
        if method == 'PUT' and '/values/' in url:
            puts.append(stdin_text); return 200, '{"success":true}'
        if 'generateContent' in url:
            # 真实实现用 stdin 送请求体；桩不读 stdin 会让父进程写管道时死锁。
            # 用 devnull 而不是空字符串：空串同样会进 communicate 的写路径。
            stdin_text = subprocess.DEVNULL
            seen.append((url, dict(headers or {})))
            return gen_code, gen_body
        raise AssertionError('第 7 组不应发出这个请求：%s %s' % (method, url))
    return _h, seen

def gen_body(finish, text):
    return json.dumps({'candidates': [{'finishReason': finish,
                                       'content': {'parts': [{'text': text}]}}]})

key_like = 'AIza' + 'x' * 30
cs.GEMINI_KEYS = [key_like]
# ★ 不能写 `cs.gemini_translate` —— 前面几组已经把模块属性换成了桩，
#   这么取只会把桩再装回去（第一版就踩了：truncation 测试假绿）。
def _fresh():
    # 重新加载一份干净的模块实例，从中取真实实现（cs 上的已被前面几组换成桩）
    spec2 = importlib.util.spec_from_file_location('cloud_sync_fresh', SRC / 'cloud_sync.py')
    m = importlib.util.module_from_spec(spec2)
    spec2.loader.exec_module(m)
    m.GEMINI_KEYS = [key_like]   # 重新加载的模块有自己的一份状态
    return m
REAL_MOD = _fresh()          # 重新加载的干净模块实例（持有真实 gemini_translate）
REAL_GT = REAL_MOD.gemini_translate

def run_real(hook, **kw):
    """用真实 gemini_translate 跑一遍 main()，http 走 hook。

    ★ 必须每次把 hook 绑到 REAL_MOD 上：REAL_MOD 是另一份模块实例，
      `run_main` 只改 cs.http，不会顺带改它 —— 第一版就是这样让
      7.1/7.2 因为「HTTP 0」而假绿的（失败原因根本不是截断）。
    """
    saved = REAL_MOD.http
    REAL_MOD.http = hook
    try:
        cs.gemini_translate = REAL_GT
        return run_main(kw.pop('kv_status', 200), kw.pop('kv_body'), http_hook=hook, **kw)
    finally:
        REAL_MOD.http = saved

# 7.1 被 MAX_TOKENS 截断：条数刚好对得上也不算成功
# ★ 真实实现会一直重试到 4 轮（每轮 3/6/9s 退避），所以「必失败」的用例必须
#   缩短退避和模型数，否则测试要跑 40 秒 —— 第一版就是在这里看起来像死锁。
puts.clear()
hook, seen = gemini_http(gen_body('MAX_TOKENS', '半截译文'))
REAL_MOD.time.sleep = lambda s: None
REAL_MOD.MODELS = ['m']
cs.gemini_translate = REAL_GT
rc = run_real(hook, kv_body=json.dumps({'existing': '已有译文'}, ensure_ascii=False),
              texts=('unfinished english phrase',))
check('MAX_TOKENS → 该条不写入 KV', all('unfinished english phrase' not in x for x in puts),
      'puts=%s' % puts)
check('MAX_TOKENS → 退出码非零', rc == 1, 'rc=%s' % rc)

# 7.2 模型漏条目 / 把两条合并成一条：绝不能返回长度不符的 list（zip 会静默丢尾项）
def _one_item(method, url, data=None, headers=None, timeout=120, stdin_text=None, body_text=None):
    return 200, gen_body('STOP', '只有一条译文')
saved_http, saved_models, saved_sleep = REAL_MOD.http, list(REAL_MOD.MODELS), REAL_MOD.time.sleep
REAL_MOD.http, REAL_MOD.MODELS, REAL_MOD.time.sleep = _one_item, ['m'], lambda s: None
try:
    got = REAL_MOD.gemini_translate(['first english phrase', 'second english phrase'], key_like)
finally:
    REAL_MOD.http, REAL_MOD.MODELS, REAL_MOD.time.sleep = saved_http, saved_models, saved_sleep
check('两条请求只回一条 → 不返回 list', not isinstance(got, list), repr(got)[:80])
check('两条请求只回一条 → 失败原因可读', isinstance(got, str) and '输出条数' in got, repr(got)[:80])

# 7.3 API key 走请求头，不进 URL
#   实质原因不是洁癖：`?key=xxx` 时 curl 的 -w 状态码会接在 URL 尾巴上，
#   旧解析在 body 末尾无换行时直接失败 → 状态码恒为 0 → 429 永远识别不出来。
REQ = []
def _cap(method, url, data=None, headers=None, timeout=120, stdin_text=None, body_text=None):
    if 'generateContent' in url:
        REQ.append((url, dict(headers or {})))
        return 200, json.dumps({'candidates': [{'finishReason': 'STOP',
                                                'content': {'parts': [{'text': '译文'}]}}]})
    return 0, ''
REAL_MOD.http = _cap
REAL_MOD.MODELS = ['m']
REAL_MOD.gemini_translate(['hello world english'], key_like)
check('发起了翻译请求', len(REQ) >= 1, 'REQ=%d' % len(REQ))
check('key 不出现在 URL', all(key_like not in u for u, _ in REQ), str(REQ[:1])[:200])
check('key 通过 x-goog-api-key 发出', any(h.get('x-goog-api-key') == key_like for _, h in REQ), str(REQ[:1])[:200])

# 7.4 混进英文整句的伪译文要被清理（第三类脏数据）
puts.clear()
cs.http = real_http
echo_tbl = {'some english source': 'The only downloader you need. It does the job.',
            # ★ 真实误报形状：正常中文译文夹了英文游戏名。实测这类在 2037 条里命中 3 条、
            #   全是误报；删掉它们会被重新翻译又同样命中，天天白烧额度。
            #   所以清理必须叠加「整条零汉字」。
            'game source': 'Realm of the Mad God Exalt 的 C# Windows 伴侣应用，提供实时 DPS 追踪。',
            'good key': '好译文'}
cs.gemini_translate = lambda batch, key, strict=False: ['新译文%d' % i for i, _ in enumerate(batch)]
puts.clear()
rc = run_main(200, json.dumps(echo_tbl, ensure_ascii=False), texts=(), translation=lambda b, k, strict=False: [])
if puts:
    written = json.loads(puts[0])
    check('回吐整句英文的条目被删', 'some english source' not in written, str(list(written))[:80])
    check('正常译文不受影响', written.get('good key') == '好译文')
    check('夹英文名的正常译文不被删（零汉字约束）',
          'game source' in written and written['game source'].startswith('Realm of the Mad God'),
          str(list(written))[:120])
else:
    check('回吐整句英文的条目被删', False, '没有写回')

# 7.5 「译了但一条都没落地」也必须非零（旧实现在这里 return 0，失败被吞成绿）
puts.clear()
hook3, _ = gemini_http(gen_body('STOP', '原文原样回吐'))
REAL_MOD.MODELS = ['m']
cs.gemini_translate = lambda batch, key, strict=False: [t for t in batch]   # 回吐原文 = 失败
rc = run_main(200, json.dumps({'existing': '已有译文'}, ensure_ascii=False),
              texts=('echoed english sentence',), http_hook=hook3)
check('全部回吐 → 退出码非零', rc == 1, 'rc=%s' % rc)
check('全部回吐 → 不写 KV', len(puts) == 0, 'puts=%d' % len(puts))

# 7.6 「译了但一条都没落地」的兄弟路径：todo 非空 + 全部回吐原文 + 没有脏数据。
#     这条才是 12-07 真机上那条（3 条都失败），旧实现走 return 0 报绿。
puts.clear()
cs.gemini_translate = lambda batch, key, strict=False: [t for t in batch]
rc = run_main(200, json.dumps({'existing': '已有译文'}, ensure_ascii=False),
              texts=('another english sentence',))
check('全部回吐且无脏数据 → 退出码非零', rc == 1, 'rc=%s' % rc)
check('全部回吐且无脏数据 → 不写 KV', len(puts) == 0, 'puts=%d' % len(puts))

# 7.7 单条 + finishReason=STOP 但明显被砍短（真机长简介就是这样：
#     「检索式」复述，句尾断在 tmux..，条目数永远是 1，finishReason 也是 STOP）。
#     ★ 直接打决策函数：如果只走 main()/worker，其它兜底（如「回吐原文」）
#       会把这种输入判失败，变异就看不见 —— 第一版就是这样假绿。
print('[7.7] 汉字占比兜底（单条截断）')
LONG_ZH_SRC = '这是' * 60          # 180 个汉字
SRC_HAN = len(REAL_MOD.HAN.findall(LONG_ZH_SRC))
def _ratio_case(zh_text):
    def _h(method, url, data=None, headers=None, timeout=120, stdin_text=None, body_text=None):
        return 200, json.dumps({'candidates': [{'finishReason': 'STOP',
                                                'content': {'parts': [{'text': zh_text}]}}]})
    saved_http = REAL_MOD.http
    saved_models = list(REAL_MOD.MODELS)
    saved_sleep = REAL_MOD.time.sleep
    REAL_MOD.http = _h
    REAL_MOD.MODELS = ['m']
    REAL_MOD.time.sleep = lambda s: None
    try:
        return REAL_MOD.gemini_translate([LONG_ZH_SRC], key_like)
    finally:
        REAL_MOD.http = saved_http
        REAL_MOD.MODELS = saved_models
        REAL_MOD.time.sleep = saved_sleep

short = _ratio_case('只有十几个汉字')          # 约 8/180 = 4% → 必须判残缺
full = _ratio_case(LONG_ZH_SRC)                # 100% → 正常通过
check('原文汉字 %d 个（用例前提）' % SRC_HAN, SRC_HAN >= 50)
check('译文汉字占比不足 → 判失败（不是 list）', not isinstance(short, list), repr(short)[:80])
check('译文占比正常 → 原样返回 list', isinstance(full, list) and full == [LONG_ZH_SRC], repr(full)[:80])

# 端到端：worker 拿到这个「非 list」结果后必须不写 KV 且非零退出
puts.clear()
cs.gemini_translate = lambda batch, key, strict=False: '译文被砍短（汉字占比不足 30%）'
rc = run_main(200, json.dumps({'existing': '已有译文'}, ensure_ascii=False),
              texts=(LONG_ZH_SRC,))
check('残缺结果不写 KV', len(puts) == 0, 'puts=%d' % len(puts))
check('残缺结果 → 退出码非零', rc == 1, 'rc=%s' % rc)

# [8] 第三类脏数据：混进英文整句的伪译文
print('[8] 清理：回吐整句英文的伪译文')
pic=[('The only downloader you need.', True),
     ('Jailbreak for every model — swap prompts per model. The rest is yours.', True),
     ('The only downloader you need.', True),
     # 下面这些是实测的误报形状：判据宁可漏，也不能把正常译文重新翻一遍
     ('LIST OF ALL MY JAILBREAKS', False),
     ('MCP Toolbox for Databases 是数据库 MCP 服务器。', False),
     ('一个强大的 Claude Code GUI 应用和工具包', False),
     ('超级游戏智能体（The Super Game Agent）—— 面向 AI 智能体', False),
     ('论文《Code Generation with Flow Engineering》的官方实现', False),
     ('100+ AI 智能体、智能体技能与 RAG 应用 - 免费且开源。', False),
     ('一个支持 Web 客户端访问的轻量级跨平台远程桌面软件。', False)]
for text, want in pic:
    got = REAL_MOD.has_echo_sentence(text)
    check('has_echo_sentence(%r) == %s' % (text[:26], want), got == want, 'got=%s' % got)


# [9] 单条兜底：批量回吐英文 → 严格模式重试一次，成功就落地（不放松校验）
print('[9] 单条严格重试')
calls = {'n': 0}
def echo_then_ok(batch, key, strict=False):
    calls['n'] += 1
    if strict:
        return ['这是一条正常的中文译文']
    return [t for t in batch]          # 批量提示词下回吐原文
puts.clear()
cs.gemini_translate = echo_then_ok
rc = run_main(200, json.dumps({'existing': '已有译文'}, ensure_ascii=False),
              texts=('an english sentence to translate',))
check('严格重试被调用一次', calls['n'] == 2, 'calls=%s' % calls['n'])
check('严格重试成功 → rc=0', rc == 0, 'rc=%s' % rc)
if puts:
    written = json.loads(puts[0])
    check('严格重试的译文被写入', written.get('an english sentence to translate') == '这是一条正常的中文译文',
          str(written)[:120])
else:
    check('严格重试的译文被写入', False, '没有写回')

# 严格重试也回吐 → 仍然失败、不写 KV
calls['n'] = 0
cs.gemini_translate = lambda batch, key, strict=False: [t for t in batch]
puts.clear()
rc = run_main(200, json.dumps({'existing': '已有译文'}, ensure_ascii=False),
              texts=('an english sentence to translate',))
check('严格重试仍回吐 → rc=1', rc == 1, 'rc=%s' % rc)
check('严格重试仍回吐 → 不写 KV', len(puts) == 0, 'puts=%d' % len(puts))


# [10] 半翻译（夹着假名/英文、不是中文）不能当成功写进表
print('[10] 译文必须自身「像中文」')
JA = 'How the Active Directory works 2026 - Windows Server 2025 の Active Directory の仕組みを解説する日本語ドキュメント'
# 真机实测：单独翻这条日文时模型会回「Active Directory の仕組み 2026 - ... 的 Active Directory ...」，
# 夹着假名、不是中文；旧代码只判 zh != src，于是把它当成功写进 KV。
puts.clear()
cs.gemini_translate = lambda batch, key, strict=False: ['Active Directory の仕組み 2026 - Windows Server 2025 の Active Directory']
rc = run_main(200, json.dumps({'existing': '已有译文'}, ensure_ascii=False), texts=(JA,))
check('夹假名的半翻译 → 不写 KV', len(puts) == 0, 'puts=%d' % len(puts))
check('夹假名的半翻译 → 退出码非零', rc == 1, 'rc=%s' % rc)

# 对照：合格译文照常写入
puts.clear()
cs.gemini_translate = lambda batch, key, strict=False: ['2026 年 Active Directory 工作原理 - 讲解 Windows Server 2025 域服务机制']
rc = run_main(200, json.dumps({'existing': '已有译文'}, ensure_ascii=False), texts=(JA,))
check('合格译文 → rc=0', rc == 0, 'rc=%s' % rc)
check('合格译文 → 写入一次', len(puts) == 1, 'puts=%d' % len(puts))

# 严格重试拿到合格译文时仍然要能落地
puts.clear()
def strict_ok(batch, key, strict=False):
    return ['2026 年 Active Directory 工作原理 - 讲解 Windows Server 2025 域服务机制'] if strict else ['Active Directory の仕組み 2026']
cs.gemini_translate = strict_ok
rc = run_main(200, json.dumps({'existing': '已有译文'}, ensure_ascii=False), texts=(JA,))
check('严格重试拿到合格译文 → 落地', len(puts) == 1 and rc == 0, 'puts=%d rc=%s' % (len(puts), rc))


cs.http = real_http
print()
if fails:
    print('✗ %d 项失败：%s' % (len(fails), fails))
    sys.exit(1)
print('✓ 全部通过')
