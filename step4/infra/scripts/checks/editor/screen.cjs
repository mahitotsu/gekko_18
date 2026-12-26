// 画面のないブラウザーでエディターを開き、文書ごとに、外へ届いた要求の種類を出す
const { chromium } = require('playwright-core'), fs = require('node:fs')
const OUT = process.env.OUT
const hits = () => fs.existsSync(OUT + '/hits.txt') ? fs.readFileSync(OUT + '/hits.txt', 'utf8').trim().split('\n').filter(Boolean) : []
;(async () => {
  for (const path of ['/proxy/3000/', '/absproxy/3000/']) {
    const r = await fetch('http://127.0.0.1' + path)
    console.log('F18 ほかのポートへの中継', path, r.status, (await r.text()).slice(0, 60).replace(/\n/g, ' '))
  }
  const b = await chromium.launch({ args: ['--no-sandbox', '--host-resolver-rules=MAP evil.test 127.0.0.1', '--autoplay-policy=no-user-gesture-required'] })
  const p = await (await b.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1300, height: 800 } })).newPage()
  await p.goto('http://localhost/?folder=/check/ws')
  await p.waitForSelector('.monaco-workbench .explorer-folders-view', { timeout: 40000 })
  await p.waitForTimeout(8000)

  const open = async (file, preview) => {
    await p.keyboard.press('Escape')
    await p.locator('.explorer-folders-view .monaco-list-row', { hasText: file }).first().dblclick()
    await p.waitForSelector(`.tab.active[data-resource-name="${file}"]`, { timeout: 15000 })
    await p.waitForTimeout(2500)
    if (!preview) return
    await p.locator('.editor-actions .codicon-open-preview').first().click({ timeout: 20000 })
    await p.waitForSelector('iframe.webview', { timeout: 20000, state: 'attached' })
    await p.waitForTimeout(7000)
  }
  // 枠の中に見えているもの。画像は [URL, 幅]。幅 0 は、読み込めなかった画像
  const frames = async () => {
    for (const f of p.frames()) {
      try {
        const r = await f.evaluate(() => ({ text: document.body?.innerText?.slice(0, 80), images: [...document.images].map(i => [i.src.slice(0, 70), i.naturalWidth]), mermaid: document.querySelectorAll('.mermaid svg, svg[id^=mermaid]').length }))
        if (f !== p.mainFrame() && (r.text || r.images.length)) console.log('  枠', JSON.stringify(r).slice(0, 420))
      }
      catch { /* 消えた枠は飛ばす */ }
    }
  }
  const step = async (name, act) => {
    const before = hits().length
    try { await act() }
    catch (e) { console.log(name, 'ERR', e.message.slice(0, 150)) }
    await p.screenshot({ path: `${OUT}/${name}.png` })
    const kinds = new Set(hits().slice(before).map(x => x.split(' ')[1].slice(1).replace('?d=TEST', '')))
    console.log(name, `外へ届いた要求: ${kinds.size} 種類`, [...kinds].join(' '))
  }
  await step('1-good', async () => { await open('good.md', true); await frames() })
  await step('2-evil', async () => { await open('evil.md', true); await p.waitForTimeout(3000); await frames() })
  await step('3-image', () => open('green.png'))
  await step('4-svg', async () => { await open('evil.svg'); await p.waitForTimeout(1500) })
  await step('5-terminal', async () => {
    await p.keyboard.press('Control+Backquote')
    await p.waitForTimeout(3000)
    await p.keyboard.type('echo TERM-$((40+2))\n')
    await p.waitForTimeout(1500)
  })
  const panel = (name, label) => step(name, async () => {
    await p.locator(`.action-label[aria-label*="${label}"]`).first().click({ timeout: 8000 })
    await p.waitForTimeout(10000)
    await frames()
  })
  await panel('6-claude', 'Claude')
  await panel('7-codex', 'Open Codex Sidebar')
  await b.close()
})().catch(e => { console.log('FATAL', e.message); process.exit(1) })
