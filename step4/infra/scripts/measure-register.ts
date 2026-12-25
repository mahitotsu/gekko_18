// 動いている proxy に触らずに、新しい開発者を登録して使えるようになるまでを測る（E22）。
// 使い方: AWS_REGION=ap-northeast-1 node scripts/measure-register.ts [新しい利用者]   （既定は dev-c）
// dev-a の VM と、新しい利用者の VM を 1 台ずつ起動する。続けて中を調べられるように、どちらも終了しない。
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { awsCloud } from '../../web/server/utils/aws.ts'
import { openEnv } from '../../web/server/utils/env.ts'

const out = JSON.parse(readFileSync(new URL('../.outputs.json', import.meta.url), 'utf8')).Gekko18Front
const DOMAIN = out.SiteUrl.slice('https://'.length)
const cloud = awsCloud({ project: 'gekko18-poc', paramPrefix: '/gekko18', proxyId: out.ProxyId, proxyName: out.ProxyName, zoneId: out.ZoneId })
const NEW = process.argv[2] ?? 'dev-c'
const log = (...a: unknown[]) => console.log(new Date().toISOString().slice(11, 21), ...a)
const health = async (user: string) => {
  try { return String((await fetch(`https://${user}.${DOMAIN}/_vm/health`, { cache: 'no-store', signal: AbortSignal.timeout(8000) })).status) }
  catch (e) { return (e as Error).name }
}
async function open(user: string) {
  const t = Date.now()
  let last = ''
  while (Date.now() - t < 240_000) {
    const s = await openEnv(cloud, user)
    const now = `vm=${s.vm} proxy=${s.proxy} health=${s.vm === 'running' && s.proxy === 'running' ? await health(user) : '-'}`
    if (now !== last) { log(`  ${user} ${now}`); last = now }
    if (now.endsWith('health=200')) return log(`READY ${user} +${((Date.now() - t) / 1000).toFixed(0)}s`)
    await new Promise(r => setTimeout(r, 3000))
  }
  throw new Error(`${user} did not become ready`)
}
await open('dev-a')
log(`登録の前の ${NEW}: health=${await health(NEW)}`)
const t = Date.now()
execFileSync(new URL('./user.sh', import.meta.url).pathname, ['add', NEW], { stdio: ['ignore', 'inherit', 'inherit'] })
log(`registered ${NEW} +${((Date.now() - t) / 1000).toFixed(1)}s`)
await open(NEW)
log(`登録の開始から使えるまで ${((Date.now() - t) / 1000).toFixed(0)}s`)
