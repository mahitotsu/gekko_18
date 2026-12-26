// サインインの Cookie が code-server に届かないか（F24）と、別のサイトがエディターを枠に埋め込めないか（F23）を見る
const http = require('node:http'), { chromium } = require('playwright-core')
const got = {}
http.createServer((q, r) => { r.setHeader('content-type', 'text/html'); r.end('<iframe src="http://localhost/?folder=/check/ws" width=900 height=600></iframe>') }).listen(3100, '127.0.0.1')
http.createServer((q, r) => { got.app = q.headers.cookie || '(なし)'; r.end('ok') }).listen(3200, '127.0.0.1')
http.createServer((q, r) => { got.auth = q.headers.cookie || '(なし)'; r.end('') }).listen(9100, '127.0.0.1')
;(async () => {
  await fetch('http://127.0.0.1:81/', { headers: { cookie: 'gekko_sid=TEST' } })
  console.log('F24 Cookie: 認証の確認へ', got.auth, '/ code-server へ', got.app)
  const b = await chromium.launch({ args: ['--no-sandbox'] })
  const p = await b.newPage()
  await p.goto('http://127.0.0.1:3100/')
  await p.waitForTimeout(12000)
  const f = p.frames()[1]
  console.log('F23 埋め込み:', await f.locator('.monaco-workbench').count().catch(() => 0) ? 'エディターが出た' : '拒まれた', f.url())
  await b.close()
  process.exit(0)
})().catch(e => { console.log('FATAL', e.message); process.exit(1) })
