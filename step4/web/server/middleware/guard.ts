// 画面と API に共通の守り
export default defineEventHandler(async (event) => {
  const path = event.path.split('?')[0]!
  if (path.startsWith('/_nuxt/')) return
  setHeaders(event, {
    // 同じサイトの VM の画面に埋め込んで「終了」を押させる細工を防ぐ
    'content-security-policy': 'frame-ancestors \'none\'',
    'x-frame-options': 'DENY',
    'referrer-policy': 'same-origin',
    'x-content-type-options': 'nosniff',
    'cache-control': 'no-store',
  })
  if ((path === '/' || path === '/open') && !await currentUser(event)) return sendRedirect(event, '/signin')
})
