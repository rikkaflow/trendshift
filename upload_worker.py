#!/usr/bin/env python3
"""把 /tmp/ts_worker.js 上传到 Cloudflare，附带 TR_KV 绑定。

service-worker 格式脚本要带绑定必须走 multipart/form-data：
  metadata 段 = {"body_part":"script","bindings":[...]}
  script   段 = 脚本正文
单文件 PUT（Content-Type: application/javascript）无法携带 bindings，
所以 deploy.sh 改用本脚本。
"""
import json
import os
import subprocess
import sys
import tempfile
import uuid

SCRIPT = '/tmp/ts_worker.js'
NAME = os.environ.get('WORKER_NAME', 'trendshift-lite')
KV_ID = os.environ.get('TR_KV_ID', '6a486ed588b24fb889fbd459668a5341')


def main():
    acc = os.environ.get('CF_ACCOUNT_ID')
    tok = os.environ.get('CF_API_TOKEN')
    if not acc or not tok:
        print('缺少 CF_ACCOUNT_ID / CF_API_TOKEN')
        return 1

    body_js = open(SCRIPT, 'rb').read()
    metadata = {
        'body_part': 'script',
        'bindings': [
            {'type': 'kv_namespace', 'name': 'TR_KV', 'namespace_id': KV_ID},
        ],
        # ★ 必须显式保留 secret 类绑定：一旦上传时提供了 bindings 列表，
        #   不写 keep_bindings 就会把脚本原有的 secret（GEMINI_KEYS / GROQ_API_KEY）
        #   一并删除——线上 /api/tr 会静默变成 503 {"error":"no key"}，
        #   而旧版 deploy.sh 只验 /health、/api/list、/tr.json，三项全过。
        'keep_bindings': ['secret_text', 'secret_key'],
        'compatibility_date': '2024-11-01',
    }

    boundary = '----ts' + uuid.uuid4().hex
    parts = [
        ('--%s\r\nContent-Disposition: form-data; name="metadata"\r\n'
         'Content-Type: application/json\r\n\r\n%s\r\n'
         % (boundary, json.dumps(metadata))).encode(),
        ('--%s\r\nContent-Disposition: form-data; name="script"; filename="script.js"\r\n'
         'Content-Type: application/javascript\r\n\r\n' % boundary).encode(),
        body_js,
        ('\r\n--%s--\r\n' % boundary).encode(),
    ]
    url = ('https://api.cloudflare.com/client/v4/accounts/%s/workers/scripts/%s'
           % (acc, NAME))
    # 令牌只通过标准输入传给 curl。并发部署各用独立临时文件，退出时自动清理。
    with tempfile.NamedTemporaryFile() as payload:
        payload.writelines(parts)
        payload.flush()
        r = subprocess.run([
            'curl', '-q', '-sS', '--noproxy', '*', '-m', '180', '-X', 'PUT', url,
            '-H', '@-',
            '-H', 'Content-Type: multipart/form-data; boundary=' + boundary,
            '--data-binary', '@' + payload.name,
        ], input='Authorization: Bearer ' + tok + '\n', capture_output=True, text=True,
           env={k: v for k, v in os.environ.items() if k != 'CF_API_TOKEN'})

    # ★ 先看 curl 自己有没有跑成功：网络断/超时/证书问题时 stdout 是空的，
    #   直接 json.loads 只会抛异常，原始错误信息就丢了。
    if r.returncode != 0:
        print('上传请求失败：curl rc=%s %s' % (r.returncode, (r.stderr or '').strip()[:300]))
        return 1

    try:
        d = json.loads(r.stdout)
    except Exception:
        print('上传返回非 JSON：', r.stdout[:300])
        return 1

    if not d.get('success'):
        print('上传失败：', json.dumps(d.get('errors'), ensure_ascii=False)[:400])
        return 1

    res = d.get('result') or {}
    print('上传成功 id=%s modified=%s' % (res.get('id'), res.get('modified_on')))
    return 0


if __name__ == '__main__':
    sys.exit(main())
