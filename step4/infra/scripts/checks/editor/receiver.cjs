// 外のサーバーの代わり。届いた要求を hits.txt に書く。ほかに、サインインの確認の代わり（9000）と、VM のほかのポート（3000）も置く
const https = require('node:https'), http = require('node:http'), net = require('node:net'), fs = require('node:fs')
const png = fs.readFileSync('/check/ws/green.png')
const hit = line => fs.appendFileSync(process.env.OUT + '/hits.txt', line + '\n')
https.createServer({ key: fs.readFileSync('/opt/test/key.pem'), cert: fs.readFileSync('/opt/test/cert.pem') }, (q, r) => {
  hit(`${q.method} ${q.url}`)
  r.setHeader('access-control-allow-origin', '*')
  const [type, body] = /css/.test(q.url) ? ['text/css', 'p{color:red}'] : /iframe|object|refresh/.test(q.url) ? ['text/html', 'X'] : ['image/png', png]
  r.setHeader('content-type', type)
  r.end(body)
}).listen(8443, '127.0.0.1')
net.createServer(s => { hit('TCP /preconnect'); s.on('error', () => {}); s.destroy() }).listen(8444, '127.0.0.1')
http.createServer((q, r) => r.end(q.url === '/_auth/check' ? '' : 'login')).listen(9000, '127.0.0.1')
http.createServer((q, r) => r.end('PORT3000-VISIBLE')).listen(3000, '127.0.0.1')
