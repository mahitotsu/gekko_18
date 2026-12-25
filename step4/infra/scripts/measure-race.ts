// 終了と次の起動を重ねる時機を変えて、使えるようになるまでを測る（E4 のコンソール相当、E5、E6）。
// 待機画面と同じ処理（web/server/utils/env.ts）を、管理者の認証情報で 3 秒ごとに呼ぶ。サインインは通さない。
// 使い方: AWS_REGION=ap-northeast-1 node scripts/measure-race.ts [ケース ...]   ケースを省くと、すべてを順に測る
// 測る前に、VM が 0 台で proxy が止まっていることを確かめる。自分で起動した VM は、最後に終了する。
import { readFileSync } from 'node:fs'
import { awsCloud } from '../../web/server/utils/aws.ts'
import { openEnv, PARKED_IP } from '../../web/server/utils/env.ts'

const out = JSON.parse(readFileSync(new URL('../.outputs.json', import.meta.url), 'utf8')).Gekko18Front
const DOMAIN = out.SiteUrl.slice('https://'.length)
const cloud = awsCloud({ project: 'gekko18-poc', paramPrefix: '/gekko18', proxyId: out.ProxyId, proxyName: out.ProxyName, zoneId: out.ZoneId })
const [A, B] = ['dev-a', 'dev-b']
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 21), ...a)
console.info = log
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
async function until(what: string, f: () => Promise<boolean>, step = 500, limit = 300_000) {
  const t = Date.now()
  while (!await f()) {
    if (Date.now() - t > limit) throw new Error(`timeout: ${what}`)
    await sleep(step)
  }
  log(`  ${what} (+${((Date.now() - t) / 1000).toFixed(1)}s)`)
}
const health = async (user: string) => {
  try { return String((await fetch(`https://${user}.${DOMAIN}/_vm/health`, { cache: 'no-store', signal: AbortSignal.timeout(8000) })).status) }
  catch (e) { return (e as Error).name }
}
async function open(user: string) {
  const t0 = Date.now()
  const at = () => `+${((Date.now() - t0) / 1000).toFixed(0)}s`
  let last = ''
  while (Date.now() - t0 < 480_000) {
    const s = await openEnv(cloud, user)
    const h = s.vm === 'running' && s.proxy === 'running' ? await health(user) : '-'
    const now = `vm=${s.vm} proxy=${s.proxy} health=${h}`
    if (now !== last) { log(`  ${at()} ${user} ${now}`); last = now }
    if (h === '200') { log(`READY ${user} ${at()}`); return }
    await sleep(3000)
  }
  throw new Error(`${user} did not become ready`)
}
const gone = async () => !(await cloud.vms(A)).length && !(await cloud.vms(B)).length
const idle = async () => await gone() && (await cloud.proxy()).state === 'stopped' && await cloud.proxyRecord() === PARKED_IP
async function end(user: string) {
  const ids = (await cloud.vms(user)).filter(v => v.state !== 'shutting-down').map(v => v.id)
  if (ids.length) await cloud.terminate(ids)
  log(`terminate ${user} ${ids}`)
}
// 前の VM（A）が動いている状態から、A を終了し、when の時機に user が開く
const race = (user: string, when: (() => Promise<void>) | null) => async () => {
  if (!(await cloud.vms(A)).some(v => v.state === 'running')) await open(A)
  await end(A)
  if (when) await when()
  await open(user)
  await end(user)
  await until('idle: no VM, proxy stopped, record parked', idle)
}
const proxyIs = (s: string) => () => until(`proxy ${s}`, async () => (await cloud.proxy()).state === s, 300)
const cases: Record<string, () => Promise<void>> = {
  'cold': async () => { await open(A); await end(A); await until('idle: no VM, proxy stopped, record parked', idle) },
  // 終了を頼んだ直後は、AWS がまだ running と答えることがある。終了の途中に見えてから開き、すれ違いを確実に作る
  'A-while-ending': race(A, () => until('VM ending', async () => (await cloud.vms(A)).every(v => v.state === 'shutting-down'), 300)),
  'A-when-gone': race(A, () => until('VM gone', gone, 300)),
  'A-when-proxy-stopping': race(A, proxyIs('stopping')),
  'B-when-proxy-stopping': race(B, proxyIs('stopping')),
}
if (!await idle()) throw new Error('not idle; stop')
try {
  for (const name of process.argv.length > 2 ? process.argv.slice(2) : Object.keys(cases)) {
    log(`== ${name}`)
    await cases[name]!()
  }
}
finally {
  for (const u of [A, B]) await end(u)
}
