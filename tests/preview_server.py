#!/usr/bin/env python3
"""本地预览：用真实样本喂 /api/mentions 与 /api/list，验证过滤器在浏览器里的实际表现。
不联网、不改线上。用法：python3 tests/preview_server.py [port]
"""
import json
import pathlib
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

ROOT = pathlib.Path(__file__).resolve().parent.parent
FIX = pathlib.Path(__file__).resolve().parent / 'fixtures'
# 部署前的旧版对照：拷自 /var/minis/shared/trendshift-lite/src/index.html（v6.9，已上线那版）
FIX_OLD = FIX / 'old-index-v6.9.html'

MENTIONS = json.loads((FIX / 'mentions-2026-11-26.json').read_text(encoding='utf-8'))
DAILY = json.loads((FIX / 'daily-all-2026-11-26.json').read_text(encoding='utf-8'))

def slim(e):
    return {
        'r': e['rank'], 'n': e['full_name'], 'u': e['github_url'], 'd': e.get('description') or '',
        'l': e.get('language') or '', 's': e['stars_total'], 'g': e['stars_gained'],
        'f': e['forks_total'], 'fg': e.get('forks_gained') or 0, 'c': e.get('created_at') or '',
        't': e.get('tags') or [], 'm': e.get('social_mention_platforms') or [], 'sc': e.get('score'),
    }

PERIODS = sorted({e['period_key'] for e in DAILY}, reverse=True)

# ---------- 雷达（工作树版）：与 worker.template.js 同一套算法，数据用 tests/fixtures 里的四榜夹具 ----------
TRENDS = {}
for tf in ('daily', 'weekly', 'monthly', 'yearly'):
    TRENDS[tf] = json.loads((FIX / ('trend-' + tf + '.json')).read_text(encoding='utf-8'))

def period_date(tf, key):
    import re, datetime
    m = re.match(r'^(\d{4})-(\d{2})-(\d{2})$', key or '') if tf == 'daily' else None
    if m:
        try:
            return int(datetime.datetime(int(m.group(1)), int(m.group(2)), int(m.group(3)),
                                         tzinfo=datetime.timezone.utc).timestamp() * 1000)
        except ValueError:
            return 0
    m = re.match(r'^(\d{4})-W(\d{2})$', key or '') if tf == 'weekly' else None
    if m and 1 <= int(m.group(2)) <= 53:
        d = datetime.datetime(int(m.group(1)), 1, 4, tzinfo=datetime.timezone.utc)
        return int((d - datetime.timedelta(days=d.weekday()) + datetime.timedelta(weeks=int(m.group(2)) - 1)).timestamp() * 1000)
    m = re.match(r'^(\d{4})-M(\d{2})$', key or '') if tf == 'monthly' else None
    if m and 1 <= int(m.group(2)) <= 12:
        return int(datetime.datetime(int(m.group(1)), int(m.group(2)), 1, tzinfo=datetime.timezone.utc).timestamp() * 1000)
    if tf == 'yearly' and re.match(r'^\d{4}$', key or ''):
        return int(datetime.datetime(int(key), 1, 1, tzinfo=datetime.timezone.utc).timestamp() * 1000)
    return 0

LANGS = {'Kotlin', 'Dart', 'Java', 'Swift'}
WORDS = ('android,ios,proxy,vpn,clash,v2ray,sing-box,vless,vmess,trojan,agent,llm,gemini,codex,claude,chatgpt,ai,cloudflare,telegram,manga,comic,music,video,player,reader,download,skills,automation,hermes,rikka,mihon,obsidian').split(',')

def radar_payload(n=40):
    import math
    pool, sources, latest = {}, {}, {}
    for tf in ('daily', 'weekly', 'monthly', 'yearly'):
        rows = TRENDS[tf]
        keys = sorted({x['period_key'] for x in rows}, reverse=True)
        sources[tf] = keys[0] if keys else ''
        latest[tf] = period_date(tf, sources[tf])
        for e in rows:
            at = period_date(tf, e['period_key'])
            cur = pool.get(e['full_name'].lower())
            if not cur:
                cur = {'n': e['full_name'], 'd': '', 'l': '', 's': 0, 't': [], 'best': e['rank'], 'periods': 0, 'seen': set(), 'at': 0, 'tf': '', 'period': ''}
                pool[e['full_name'].lower()] = cur
            if at > cur['at'] or not cur['period']:
                cur.update({'d': e.get('description') or '', 'l': e.get('language') or '', 's': e.get('stars_total') or 0,
                            't': e.get('tags') or [], 'at': at, 'tf': tf, 'period': e['period_key']})
            cur['best'] = min(cur['best'], e['rank'])
            key = tf + ':' + e['period_key']
            if key not in cur['seen']:
                cur['seen'].add(key); cur['periods'] += 1
    out = []
    for e in pool.values():
        rel = (0.5 if e['l'] in LANGS else 0)
        txt = ((e['d'] or '') + ' ' + ' '.join(e['t'])).lower()
        rel = min(rel + min(sum(1 for w in WORDS if w in txt), 3) * 0.17, 1)
        sur = max(0, min(1, 1 - (math.log10(max(e['s'] or 1, 1)) - 3) / 2))
        if not e['periods']:
            val = 0
        else:
            d = len(e['d'] or '')
            val = (0.3 if d > 80 else 0.18 if d > 40 else 0) + min(e['periods'], 8) / 8 * 0.4 + (0.3 if e['best'] <= 10 else 0.15 if e['best'] <= 25 else 0)
            val = min(val, 1)
        base = rel * sur * val
        if base <= 0.01:
            continue
        age = max(0, (latest[e['tf']] - e['at']) / 86400000)
        fresh = 0.5 ** (age / 30)
        out.append({'n': e['n'], 'd': e['d'], 'l': e['l'], 's': e['s'], 'c': '', 't': e['t'],
                    'best': e['best'], 'periods': e['periods'], 'last_seen': '', 'last_tf': e['tf'],
                    'last_period': e['period'], 'recent': age <= 7, 'age': round(age),
                    'rel': round(rel, 2), 'sur': round(sur, 2), 'val': round(val, 2), 'fresh': round(fresh, 2),
                    'score': round(base * (0.2 + 0.8 * fresh), 4)})
    out.sort(key=lambda x: (-x['score'], x['n']))
    return {'n': len(out), 'items': out[:n], 'pool': len(pool),
            'as_of': __import__('datetime').datetime.fromtimestamp(max(latest.values()) / 1000, __import__('datetime').timezone.utc).strftime('%Y-%m-%d'),
            'sources': sources, 'missing': []}
BY_PERIOD = {}
for e in DAILY:
    BY_PERIOD.setdefault(e['period_key'], []).append(e)


class H(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def _json(self, obj, status=200):
        b = json.dumps(obj, ensure_ascii=False).encode()
        self.send_response(status)
        self.send_header('content-type', 'application/json; charset=utf-8')
        self.send_header('content-length', str(len(b)))
        self.send_header('access-control-allow-origin', '*')
        self.end_headers()
        self.wfile.write(b)

    def do_GET(self):
        u = urlparse(self.path)
        q = parse_qs(u.query)
        p = u.path

        if p in ('/', '/index.html', '/old.html'):
            target = FIX_OLD if p == '/old.html' else (ROOT / 'index.html')
            if not target.exists():
                return self._json({'error': 'missing ' + str(target)}, 404)
            b = target.read_bytes()
            self.send_response(200)
            self.send_header('content-type', 'text/html; charset=utf-8')
            self.send_header('content-length', str(len(b)))
            self.end_headers()
            self.wfile.write(b)
            return
        if p == '/api/radar':
            try:
                n = max(1, min(120, int((q.get('n') or ['40'])[0])))
            except ValueError:
                n = 40
            return self._json(radar_payload(n))
        if p == '/api/mentions':
            items = [{
                'id': x['id'], 'plat': x['platform'], 'repo': x['repository_full_name'],
                'title': x.get('title') or '', 'text': (x.get('content') or '')[:2000],
                'author': x.get('author_handle') or '', 'link': x.get('link'), 'at': x.get('posted_at'),
            } for x in MENTIONS]
            return self._json({'items': items})
        if p == '/api/list':
            period = (q.get('period') or [PERIODS[0]])[0]
            items = [slim(e) for e in sorted(BY_PERIOD.get(period, []), key=lambda x: x['rank'])]
            idx = PERIODS.index(period) if period in PERIODS else 0
            prevp = PERIODS[idx + 1] if idx + 1 < len(PERIODS) else None
            prev = {e['full_name']: e['rank'] for e in BY_PERIOD.get(prevp, [])} if prevp else {}
            return self._json({
                'tf': 'daily', 'lang': 'all', 'period': period, 'sort': 'rank',
                'periods': PERIODS, 'total': len(items), 'items': items, 'prev': prev,
            })
        if p == '/api/langs':
            langs = sorted({(e.get('language') or 'Unknown') for e in DAILY})
            return self._json({'tf': 'daily', 'langs': [{'name': l, 'count': 1} for l in langs], 'periods': len(PERIODS)})
        if p == '/api/periods':
            return self._json({'tf': 'daily', 'periods': PERIODS, 'count': len(DAILY)})
        if p == '/tr.json':
            return self._json({})
        if p == '/api/tr':
            return self._json({'zh': []})
        self._json({'error': 'mock: not implemented ' + p}, 404)


if __name__ == '__main__':
    port = int(sys.argv[1]) if len(sys.argv) > 1 else 8099
    srv = ThreadingHTTPServer(('127.0.0.1', port), H)
    print('preview on http://127.0.0.1:%d/' % port, flush=True)
    srv.serve_forever()
