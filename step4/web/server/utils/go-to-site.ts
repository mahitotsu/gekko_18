import { setHeader, type H3Event } from 'h3'
import { config } from './config.ts'

// 開発者のサブドメインで、VM か proxy がないときに CloudFront が返す画面。Web サイトへ移すだけで、何も起動しない。
// CloudFront は元の URL のままこの画面を返す（リダイレクトは返せない）ので、ブラウザの側で移る
export function goToSite(event: H3Event): string {
  setHeader(event, 'content-type', 'text/html; charset=utf-8')
  const site = `${config().origin}/`
  return `<!DOCTYPE html>
<html lang="ja"><head><meta charset="utf-8"><title>開発環境は動いていません</title>
<meta name="viewport" content="width=device-width,initial-scale=1"><meta http-equiv="refresh" content="1;url=${site}"></head>
<body style="font-family:system-ui,sans-serif;margin:4rem auto;max-width:32rem;padding:0 1rem">
<p>開発環境は動いていません。Web サイトに移ります。<a href="${site}">進まないときはこちら</a></p></body></html>`
}
