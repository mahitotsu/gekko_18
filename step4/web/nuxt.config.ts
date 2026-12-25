export default defineNuxtConfig({
  compatibilityDate: '2026-12-01',
  telemetry: false,
  devtools: { enabled: false },
  nitro: { preset: 'node-server' },
  app: { head: { htmlAttrs: { lang: 'ja' }, title: 'gekko18 開発環境', meta: [{ name: 'viewport', content: 'width=device-width,initial-scale=1' }] } },
  css: ['~/assets/main.css'],
})
