#!/usr/bin/env python3
"""云端增量翻译任务：抓上游 → 找新增 → 调 Gemini 翻译 → 合并 → 写 KV。

跑在 GitHub Actions（.github/workflows/translate.yml），本地完全不需要开机。
数据来源是上游静态镜像的整份 JSON（一次请求拿到全部期次），
不需要逐期抓 200 次请求。

流程：
  1. 下载 weekly/daily/monthly 三个 JSON（并发，3 个请求）
  2. 抽出所有英文 description，去重
  3. 读 KV 里现有译表，算出新增
  4. 用 Gemini lite 多 key 并发翻译新增条目
  5. 合并写回 KV（只写一份 tr.json）

环境变量：
  CF_ACCOUNT_ID / CF_API_TOKEN / TR_KV_ID / GEMINI_KEYS
"""
import json
import os
import queue
import re
import subprocess
import sys
import threading
import time
from concurrent.futures import ThreadPoolExecutor

UP = 'https://quantavil.github.io/trendshift/data/'
UA = 'Mozilla/5.0 (compatible; TrendshiftBot/1.0)'

CF_ACC = os.environ.get('CF_ACCOUNT_ID', '')
CF_TOK = os.environ.get('CF_API_TOKEN', '')
KV_ID = os.environ.get('TR_KV_ID', '6a486ed588b24fb889fbd459668a5341')
GEMINI_KEYS = [k.strip() for k in re.split(r'[\s,;]+', os.environ.get('GEMINI_KEYS', '')) if k.strip()]

MODELS = ['gemini-3.5-flash-lite', 'gemini-flash-lite-latest']
BATCH_CHARS = 9000          # 单次请求的字符预算
BATCH_ITEMS = 80
SPLIT = '<|SPLIT|>'
MAXLEN = 600                # 超长简介不翻（前端也会跳过）
MIN_ZH_RATIO = 0.30         # 原文有汉字时，译文汉字占比不得低于这个比例（防「检索式」砍短）
MAX_RATE_RETRY = 5          # 同一批最多被限流的重试次数（20s × 5 = 100s 上限）

KANA = re.compile(r'[\u3040-\u30ff]')
HANGUL = re.compile(r'[\uac00-\ud7af]')
HAN = re.compile(r'[\u4e00-\u9fa5]')
LAT = re.compile(r'[A-Za-z]')
# 模型偶尔会把条目编号一起回吐（「1. 译文」）。必须剥掉，否则会被当成译文写进 KV。
# 「.」和「)」后必须跟空白，避免把「3.5 倍提升」切成「5 倍提升」。
INDEX_PREFIX = re.compile(r'^(?:\d{1,2}[.)]\s+|\d{1,2}、\s*)')
ORDINARY_WORD = re.compile(r'^[a-z]{3,}$')
# 「整句英文」判据用到的字符集：成对引号包住的名称不算回吐。
_OPEN_QUOTES = '（(《“"【['
_CLOSE_QUOTES = '）)》”"】]'
# 停用词 = 只有自然语言里才会以裸小写出现，repo 名 / 版本号 / API 名不会。
STOPWORD = re.compile(
    r'(?<![A-Za-z])(?:the|of|and|or|for|with|from|this|that|these|those|'
    r'is|are|was|were|be|been|your|you|we|our|their|they)(?![A-Za-z])',
    re.IGNORECASE)


def has_echo_sentence(value):
    """译文里是否夹着「一整句英文」（模型当检索用、没真翻译）。

    触发过的事故：某条简介被模型原样吐回英文（`LIST OF ALL MY JAILBREAKS`、
    `The only downloader you need.`），写进 KV 后「看中文」视图显示英文，
    而且下一轮它不再是「新增」，永远修不好。

    判据刻意保守：要求 ≥2 个停用词，成对引号里的名称不算，`for` 单独不算。
    在真实译表 2037 条上命中 3 条、全是误报（正常译文夹了英文游戏名），
    所以调用方还必须叠加「整条零汉字」才允许删 —— 见 main() 里的第三类清理。
    这是启发式，不是证明。
    """
    if not isinstance(value, str):
        return False
    hits = 0
    for m in STOPWORD.finditer(value):
        start, end = m.span()
        # 被成对引号包住的名称不算：「…（The Super Game Agent）」
        # 「论文《Code Generation with Flow Engineering》的官方实现」
        opened = any(k in value[:start] for k in _OPEN_QUOTES)
        closed = any(k in value[end:] for k in _CLOSE_QUOTES)
        if opened and closed:
            continue
        # `for` 出现在名称里的概率远高于出现在句子里的（MCP Toolbox **for** Databases）
        if m.group(0).lower() == 'for':
            continue
        hits += 1
        if hits >= 2:
            return True
    return False


def log(*a):
    print(*a, flush=True)

def is_zh(t):
    """已经是中文（或中英混排、纯专有名词）就不必翻译。

    判据：含汉字即视为中文；有效英文单词 <= 4 视为纯专有名词。
    前端 index.html 的 isChinese() 用同一套判据——两处不一致会导致
    后台跳过的条目在前端每次都被送去实时翻译，既耗额度又慢。
    """
    if not t:
        return False
    if KANA.search(t) or HANGUL.search(t):
        return False
    # 只要有汉字就认为作者已经在用中文表达；混排里的英文基本都是
    # repo 名 / 产品名 / 版本号，翻它只会把专有名词也译坏。
    if len(HAN.findall(t)) > 0:
        return True
    # 纯专有名词也不必翻：「Visual Studio Code」「Nano vLLM」「SAM 3D Objects」。
    # 判据必须比「单词数 <= 4」更严：那个阈值把「A hive mind communication
    # platform」「Self-hosted deployment platform」这类正常短句也当成专有名词跳过了，
    # 于是它们永远进不了云端译表，前端每次刷到都要走实时翻译。
    # 真正的专有名词没有普通小写单词（camelCase / 首字母大写 / 带数字）。
    words = re.findall(r'[A-Za-z][A-Za-z\-\.]{1,}', t)
    if len(words) > 4:
        return False
    return not any(ORDINARY_WORD.match(w) for w in words)

def strip_index(x):
    m = INDEX_PREFIX.match(x)
    return x[m.end():] if m else x

def http(method, url, data=None, headers=None, timeout=120, stdin_text=None, body_text=None):
    """发送 HTTP 请求，返回 (http_status, body)。网络层失败时 http_status = 0。

    ★ stdin_text 走 --data-binary @-（不落临时文件）。
      早先所有线程共写 /tmp/_gem.json，并发时会读到别的批次的请求体：
      轻则 JSON 截断报 400，重则把 B 批的译文写进 A 批的键下，永久污染 KV。
      现在请求体只走管道，不再有共享路径。

    ★★ 返回值第一个元素必须是 **HTTP 状态码**，不是 curl 的 returncode。
      旧实现 `return r.returncode, r.stdout` 且没加 -f/-w，等于永远返回 0：
      401/403/429/502 全都「看起来成功」，调用方只能靠 body 是不是 JSON 猜。
      实测代价：KV 读失败返回 {"success":false,...} 被当成译表写回，
      1865 条译文会在下一轮被覆盖清空（详见 kv_get 的注释）。
    """
    cmd = ['curl', '-s', '--noproxy', '*', '-m', str(timeout),
           '-w', '\n%{http_code}', '-X', method, url]
    for k, v in (headers or {}).items():
        cmd += ['-H', '%s: %s' % (k, v)]
    if body_text is not None:
        # 小请求体直接放 argv（不经过管道）。保留给需要显式 body 的调用方；
        # 大请求体仍然走 stdin，避免 argv 长度上限和 ps 泄漏。
        cmd += ['--data-binary', body_text]
    elif stdin_text is not None:
        cmd += ['--data-binary', '@-']
    elif data is not None:
        cmd += ['--data-binary', '@' + data]
    r = subprocess.run(cmd, capture_output=True, text=True, encoding='utf-8', input=stdin_text)
    out = r.stdout or ''
    if r.returncode != 0:
        return 0, out
    # curl -w 把状态码追加在最后一行；body 本身可能含换行，必须 rsplit 一次
    head, sep, tail = out.rstrip('\n').rpartition('\n')
    if not sep:
        return 0, out
    try:
        return int(tail.strip()), head
    except ValueError:
        return 0, out

class KvUnavailable(RuntimeError):
    """KV 读失败（非 404）。绝不能让调用方把它当成「译表是空的」。"""


def kv_get(key):
    """读 KV。返回 dict；key 不存在返回 None；其它任何异常抛 KvUnavailable。

    ★★ 这是整个项目最危险的一处：main() 里写的是 `table = kv_get('tr.json') or {}`。
      只要 kv_get 在「读不到」时返回 None，table 就变成 {}，
      随后本轮翻译出的几十条会作为**整份译表**写回 KV —— 1865 条历史译文一次清空。

      旧实现的三种失败路径全部踩这个坑：
        ① curl 网络失败（旧 http() 返回 returncode，永远 0，看不出失败）
        ② HTTP 502/500 返回 HTML → json.loads 抛异常 → None
        ③ HTTP 401/403/429 返回 {"success":false,"errors":[...]} → json.loads 成功、
           字典 truthy → 直接当译表用，错误字段混进 tr.json 写回线上
      实测：无效 token 时 API 返回 401 + 上述 JSON 形态，旧代码会把它当表。

      现在：404（key 真的不存在，首次运行）才返回 None；其余一律抛异常让任务失败。
      失败是可见的，清空是不可见的 —— 宁可当天不翻译，也不能丢掉已有的表。
    """
    code, out = http('GET',
                     'https://api.cloudflare.com/client/v4/accounts/%s/storage/kv/namespaces/%s/values/%s'
                     % (CF_ACC, KV_ID, key),
                     headers={'Authorization': 'Bearer ' + CF_TOK})
    if code == 404:
        return None
    if code != 200:
        raise KvUnavailable('KV GET %s 失败：HTTP %s %s' % (key, code, out[:200]))
    try:
        obj = json.loads(out)
    except Exception as e:
        raise KvUnavailable('KV GET %s 返回非 JSON（HTTP %s）：%s' % (key, code, out[:200]))
    # 结构自检：译表必须是「字符串 → 字符串」的扁平字典。
    # 任何别的形态（API 错误体、数组、嵌套对象）都说明拿到的不是译表。
    if not isinstance(obj, dict):
        raise KvUnavailable('KV GET %s 返回的不是字典：%r' % (key, type(obj).__name__))
    if any(not isinstance(k, str) or not isinstance(v, str) for k, v in obj.items()):
        raise KvUnavailable('KV GET %s 不是「字符串 → 字符串」译表' % key)
    if 'success' in obj and obj.get('success') is False:
        raise KvUnavailable('KV GET %s 返回 API 错误体：%s'
                            % (key, json.dumps(obj.get('errors'), ensure_ascii=False)[:200]))
    return obj


def kv_put(key, obj):
    code, out = http('PUT',
                     'https://api.cloudflare.com/client/v4/accounts/%s/storage/kv/namespaces/%s/values/%s'
                     % (CF_ACC, KV_ID, key),
                     headers={'Authorization': 'Bearer ' + CF_TOK,
                              'Content-Type': 'application/json'},
                     stdin_text=json.dumps(obj, ensure_ascii=False, separators=(',', ':')))
    if code != 200:
        return False
    try:
        result = json.loads(out)
        return result.get('success') is True
    except Exception:
        return False

def fetch_up(tf):
    code, out = http('GET', UP + tf + '/' + tf + '-all.json',
                     headers={'user-agent': UA}, timeout=180)
    if code != 200 or not out.strip():
        raise RuntimeError('%s 下载失败 HTTP=%s' % (tf, code))
    return json.loads(out)

def collect():
    """从三个上游 JSON 抽出所有待译文本。"""
    texts = set()
    with ThreadPoolExecutor(max_workers=3) as ex:
        datas = list(ex.map(fetch_up, ('weekly', 'daily', 'monthly')))
    for rows in datas:
        for e in rows:
            d = (e.get('description') or '').strip()
            if d and not is_zh(d) and len(d) <= MAXLEN:
                texts.add(d)
    return sorted(texts)

def _prompt(batch):
    return (
        'Translate each numbered item into natural Simplified Chinese. '
        'Keep repo names, product names, code identifiers, version numbers and URLs unchanged. '
        'Output exactly the same number of items separated by ' + SPLIT +
        ' on its own line. No numbering, no explanations.\n\n' +
        # ★ 分隔符必须插在条目之间：「'\n' + SPLIT + '\n'.join(...)」因运算符
        #   优先级只会在最前面放一个 SPLIT，条目之间全是裸换行。
        ('\n' + SPLIT + '\n').join('%d. %s' % (i + 1, t) for i, t in enumerate(batch))
    )


def _strict_prompt(text):
    return (
        'Translate the following single text into natural Simplified Chinese. '
        'Keep repo names, product names, code identifiers, version numbers and URLs unchanged. '
        'Translate every sentence completely - do not summarise and do not copy the original English. '
        'Output only the translation, nothing else.\n\n' + text
    )


def gemini_translate(batch, key, strict=False):
    """单 key 翻译一批。返回 list / 'RATE' / 失败原因字符串。

    strict=True 按「单条、只要译文」的提示词重试。用途见 worker 的单条兜底：
    批量提示词下模型偶尔把某条当成检索、原样吐回英文，换个说法通常就好了。

    免费档 lite 模型经常 503（high demand），必须退避重试；
    多个模型之间也要轮流试，单一模型被限流时还能救回来。
    """
    body = {
        'contents': [{'parts': [{'text': _strict_prompt(batch[0]) if strict else _prompt(batch)}]}],
        'generationConfig': {'temperature': 0, 'maxOutputTokens': 8192},
    }
    payload = json.dumps(body, ensure_ascii=False)

    saw_rate = False
    last_reason = 'unknown'
    for attempt in range(4):
        for model in MODELS:
            # ★ key 走请求头，不进 URL：`?key=` 会出现在 curl 命令行、错误日志
            #   和 `curl -w` 拼出来的输出里，一旦某处把 URL 打出来就泄露凭据。
            #   （注意：这不是状态码解析的修复 —— 实测旧写法 200/400 都能正确解析。）
            code, out = http('POST',
                             'https://generativelanguage.googleapis.com/v1beta/models/%s:generateContent' % model,
                             headers={'Content-Type': 'application/json', 'x-goog-api-key': key},
                             timeout=180, stdin_text=payload)
            if code != 200 or not out.strip():
                # 429/5xx 也要看清：旧实现 `code != 0` 恒假，靠 body 里找 "429" 猜
                last_reason = 'HTTP %s' % code
                if code == 429:
                    saw_rate = True
                    break
                continue
            try:
                d = json.loads(out)
            except Exception:
                last_reason = '响应不是 JSON'
                continue
            if 'error' in d:
                msg = json.dumps(d['error'], ensure_ascii=False)
                last_reason = msg[:120]
                if '429' in msg or 'RESOURCE_EXHAUSTED' in msg:
                    saw_rate = True
                    break            # 换 key 才有意义，别在这把模型都试一遍
                continue             # 503 / 500 / 模型不可用 → 试下一个模型
            try:
                cand = d['candidates'][0]
                parts_all = cand['content']['parts']
                # 推理模型会额外返回 thought 块（带 thought:true）；拼进去会污染译文。
                txt = ''.join(p.get('text', '') for p in parts_all if not p.get('thought'))
            except Exception:
                last_reason = '响应缺 candidates/content'
                continue
            finish = cand.get('finishReason')
            if finish not in (None, 'STOP'):
                # MAX_TOKENS：输出被 8192 上限切断，条目数可能刚好对得上，
                # 但每条都被砍了尾巴。这种「形状对、内容残缺」的结果必须当失败，
                # 不能写进 KV —— 写进去的残缺译文会让该条永远不再重翻。
                last_reason = 'finishReason=%s' % finish
                continue
            parts = [strip_index(x.strip()).strip() for x in txt.split(SPLIT)]
            if len(parts) == len(batch):
                short = [i for i, (src, zh) in enumerate(zip(batch, parts))
                         if zh and len(HAN.findall(src)) >= 5
                         and len(HAN.findall(zh)) < MIN_ZH_RATIO * len(HAN.findall(src))]
                if short:
                    # 单条时条数恒为 1，finishReason 也是 STOP —— 唯一能看出
                    # 「被砍短」的信号就是「原文大半是汉字，译文却几乎没几个汉字」。
                    # 真机长简介（tmux..、日志半截）就是这样漏进来的。
                    parts = None
            if parts is None or len(parts) != len(batch):
                # 被截断或合并：多半是批次太大，交给上层拆小重试
                last_reason = ('译文被砍短（汉字占比不足 %d%%）' % (MIN_ZH_RATIO * 100)
                               if parts is None else
                               '输出条数 %d != 请求 %d' % (len(parts), len(batch)))
                continue
            return parts
        if saw_rate:
            return 'RATE'
        time.sleep(3 * (attempt + 1))    # 503 退避：3s / 6s / 9s
    return last_reason

def main():
    if not (CF_ACC and CF_TOK):
        log('缺少 CF_ACCOUNT_ID / CF_API_TOKEN')
        return 1
    if not GEMINI_KEYS:
        log('缺少 GEMINI_KEYS')
        return 1

    t0 = time.time()
    log('1/5 下载上游数据')
    texts = collect()
    log('    待译语料 %d 条 / %d 字符' % (len(texts), sum(len(t) for t in texts)))

    log('2/5 读取现有译表')
    try:
        table = kv_get('tr.json')
    except KvUnavailable as e:
        # 读不到就立刻失败：绝不能当成空表继续，否则本轮写回会清空历史译文
        log('✗ %s' % e)
        log('✗ 中止：读不到现有译表时写回会覆盖掉全部历史译文')
        return 1
    if table is None:
        log('    KV 里还没有 tr.json（首次运行），从空表开始')
        table = {}
    before = len(table)
    log('    已有 %d 条' % before)

    # 清理历史脏数据：早期版本没剥序号前缀，会把「1. 原文」当成译文写进 KV。
    # 这些条目的值剥掉序号后与原文一致，等于没翻，删掉让它们下一轮重翻。
    dirty = [k for k, v in table.items()
             if isinstance(v, str) and v.strip() != k.strip() and strip_index(v).strip() == k.strip()]
    # 第二类：值带序号前缀，但原文本身就是中文（is_zh 为真 → 永远进不了 todo，
    # 只会一直留在表里当错误译文，前端「看中文」显示「3. 基于 Selkies…」）。
    dirty += [k for k, v in table.items()
              if k not in dirty and isinstance(v, str) and INDEX_PREFIX.match(v) and is_zh(k)]
    # 第三类：整条译文里一个汉字都没有，且是英文句子 —— 模型「检索」而不是翻译，
    # 把原文整句塞回来了，这条在「看中文」视图下等于没翻。
    #
    # ★ 判据必须收到「零汉字」，不能只靠「夹着英文句子」：
    #   实测真实译表 2037 条里，has_echo_sentence 命中 3 条，全是误报 ——
    #   「Realm of the Mad God Exalt 的 C# Windows 伴侣应用…」这类正常译文只是
    #   夹了英文游戏名/书名。删掉它们会被重新翻译、又同样命中，天天白烧额度。
    #   零汉字 + 英文句 = 确定的伪译文，没有歧义。
    dirty += [k for k, v in table.items()
              if k not in dirty and isinstance(v, str)
              and not HAN.search(v) and has_echo_sentence(v)]
    for k in dirty:
        del table[k]
    if dirty:
        log('    清理无效译文 %d 条（序号前缀 / 原文已是中文 / 混进英文整句）' % len(dirty))

    todo = [t for t in texts if t not in table]
    log('3/5 新增 %d 条' % len(todo))
    if not todo and not dirty:
        # 走到这里说明「没有待译条目」⇒ 本轮一条都没尝试 ⇒ 失败数必为 0。
        # 注意不要在这里引用 fails：上面的翻译段还没定义它。
        log('无新增，结束（%.1fs）' % (time.time() - t0))
        return 0
    if not todo:
        # 只有脏数据要清：直接写回，不要因为「没有新文本」把清理结果丢掉
        log('5/5 写回清理后的译表')
        if not kv_put('tr.json', table):
            log('    写入失败')
            return 1
        log('完成：清理 %d 条，总 %d 条，用时 %.0fs' % (len(dirty), len(table), time.time() - t0))
        return 0

    # 打包
    batches, cur, cc = [], [], 0
    for t in todo:
        if cur and (len(cur) >= BATCH_ITEMS or cc + len(t) > BATCH_CHARS):
            batches.append(cur)
            cur, cc = [], 0
        cur.append(t)
        cc += len(t)
    if cur:
        batches.append(cur)
    log('    共 %d 批' % len(batches))

    log('4/5 翻译')
    q = queue.Queue()
    for b in batches:
        q.put(b)
    added = [0]
    fails = [0]
    lock = threading.Lock()
    stop = threading.Event()
    # ★ pending = 尚未处理完的批次数（排队中 + 正在跑）。
    #   旧实现用 q.get_nowait()，队列一空线程就 return；而「对不齐 → 对半拆开
    #   重新入队」发生在别的线程已经退出之后，于是拆分出来的两半只能靠最后一个
    #   线程串行善后，若它再撞 5 次限流，剩余批次直接丢弃且不报错。
    pending = [len(batches)]

    def worker(idx):
        k = GEMINI_KEYS[idx]
        while not stop.is_set():
            with lock:
                if pending[0] <= 0:
                    return
            try:
                batch = q.get(timeout=1)
            except queue.Empty:
                continue
            try:
                rate = 0
                while True:
                    res = gemini_translate(batch, k)
                    if res == 'RATE':
                        rate += 1
                        if rate > MAX_RATE_RETRY:
                            with lock:
                                fails[0] += 1
                            log('    key#%d 连续限流 %d 次，放弃该批（%d 条）'
                                % (idx + 1, rate, len(batch)))
                            break
                        wait = min(20 * rate, 90)
                        log('    key#%d 限流，退避 %ds（第 %d 次）' % (idx + 1, wait, rate))
                        time.sleep(wait)
                        continue
                    if not isinstance(res, (list, tuple)) or len(res) != len(batch):
                        # 对不齐或返回形状异常时对半拆分；不能 zip 后静默丢掉尾项。
                        if len(batch) > 1:
                            mid = len(batch) // 2
                            with lock:
                                pending[0] += 2
                            q.put(batch[:mid])
                            q.put(batch[mid:])
                            log('    key#%d 对不齐，拆成 %d+%d 重试'
                                % (idx + 1, mid, len(batch) - mid))
                        else:
                            # ★ 单条兜底：模型把这一条当检索、原样吐回英文时，
                            #   批量提示词下它每天都会同样失败（12-07 真机就是这样
                            #   连挂两次）。换「只翻这一条」的说法重试一次；
                            #   仍然不合格才算失败 —— 不放松校验，只多给一次机会。
                            res2 = gemini_translate(batch, k, strict=True)
                            ok2 = (isinstance(res2, (list, tuple)) and len(res2) == 1
                                   and isinstance(res2[0], str) and res2[0].strip()
                                   and res2[0].strip() != batch[0].strip() and is_zh(res2[0]))
                            if ok2:
                                with lock:
                                    table[batch[0]] = res2[0].strip()
                                    added[0] += 1
                                log('    key#%d 单条严格重试成功 +1（首次原因：%s）'
                                    % (idx + 1, res))
                            else:
                                with lock:
                                    fails[0] += 1
                                log('    key#%d 单条失败，跳过（原因：%s / 严格重试：%s）'
                                    % (idx + 1, res, res2))
                        break
                    new = 0
                    bad = []
                    with lock:
                        for src, zh in zip(batch, res):
                            zh = zh.strip() if isinstance(zh, str) else ''
                            if zh and zh != src and is_zh(zh):
                                table[src] = zh
                                new += 1
                            else:
                                bad.append(src)
                        added[0] += new
                    # ★ 单条兜底：模型偶尔把某条当成检索、原样吐回英文（zh == src），
                    #   批量提示词下它每天都会同样失败 —— 12-07 真机就是连挂两次，
                    #   而 Actions 只在最后一条失败时变红，前面几天静默失败。
                    #   换「只翻这一条」的说法重试一次；仍然不合格才算失败，
                    #   校验一条都不放松，只是多给一次机会。
                    for src in bad:
                        res2 = gemini_translate([src], k, strict=True)
                        ok2 = (isinstance(res2, (list, tuple)) and len(res2) == 1
                               and isinstance(res2[0], str) and res2[0].strip()
                               and res2[0].strip() != src.strip() and is_zh(res2[0]))
                        if ok2:
                            with lock:
                                table[src] = res2[0].strip()
                                added[0] += 1
                                new += 1
                            log('    key#%d 单条严格重试成功 +1（首次不合格：%s）'
                                % (idx + 1, src[:40]))
                        else:
                            log('    key#%d 单条严格重试仍失败，跳过（%s）'
                                % (idx + 1, res2 if not isinstance(res2, list) else '仍不合格'))
                    with lock:
                        fails[0] += len(batch) - new
                    log('    key#%d 完成一批 +%d / 失败 %d，累计新增 %d'
                        % (idx + 1, new, len(batch) - new, added[0]))
                    break
            finally:
                with lock:
                    pending[0] -= 1

    with ThreadPoolExecutor(max_workers=len(GEMINI_KEYS)) as ex:
        list(ex.map(worker, range(len(GEMINI_KEYS))))

    log('5/5 写回 KV')
    if added[0] == 0 and not dirty:
        log('    没有新译文，跳过写入')
        return 1 if fails[0] else 0
    if kv_put('tr.json', table):
        log('    写入成功，译表共 %d 条' % len(table))
    else:
        log('    写入失败')
        return 1

    log('完成：新增 %d 条，总 %d 条，用时 %.0fs（失败条目 %d）'
        % (added[0], len(table), time.time() - t0, fails[0]))
    return 1 if fails[0] else 0

if __name__ == '__main__':
    sys.exit(main())