// 開発者の VM を起動し、中でスクリプトを動かし、終了して、止まったことを確かめる。測定の前後に使う。
// 使い方（step4/infra で。AWS_REGION=ap-northeast-1 を付ける）:
//   node scripts/vm.ts open <利用者> [--no-runtimes] [--restart]   エディターに届くまで待ち、VM の ID を出す
//   node scripts/vm.ts run <利用者> <スクリプト> [送るファイル...]    root で動かす。ファイルは VM の /run/check/ に置き、終わったら消す
//   node scripts/vm.ts stop <利用者>                              VM を終了する。使っている人がいないかを先に確かめる
//   node scripts/vm.ts state                                      動いている EC2 がなくなるまで、最大 3 分待つ
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename } from 'node:path'
import { awsCloud } from '../../web/server/utils/aws.ts'
import { openEnv, stopEnv } from '../../web/server/utils/env.ts'

// AWS SDK は、Web サイトの依存に入っているものを使う
const sdk = createRequire(new URL('../../web/package.json', import.meta.url))
const { SSMClient, SendCommandCommand, GetCommandInvocationCommand, DescribeInstanceInformationCommand } = sdk('@aws-sdk/client-ssm') as typeof import('../../web/node_modules/@aws-sdk/client-ssm/dist-types/index.js')
const { EC2Client, DescribeInstancesCommand } = sdk('@aws-sdk/client-ec2') as typeof import('../../web/node_modules/@aws-sdk/client-ec2/dist-types/index.js')

const out = JSON.parse(readFileSync(new URL('../.outputs.json', import.meta.url), 'utf8')).Gekko18Front
const DOMAIN = out.SiteUrl.slice('https://'.length)
const cloud = awsCloud({ project: 'gekko18-poc', paramPrefix: '/gekko18', proxyId: out.ProxyId, proxyName: out.ProxyName, zoneId: out.ZoneId })
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms))
const running = async (user: string) => (await cloud.vms(user)).find(v => v.state === 'running')?.id

async function open(user: string, runtimes: boolean, restart: boolean) {
  if (restart) await stopEnv(cloud, user)
  const t = Date.now()
  while (Date.now() - t < 280_000) {
    const s = await openEnv(cloud, user, runtimes)
    if (s.vm === 'running' && s.proxy === 'running') {
      const ok = await fetch(`https://${user}.${DOMAIN}/_vm/health`, { cache: 'no-store', signal: AbortSignal.timeout(8000) }).then(r => r.status === 200, () => false)
      if (ok) return console.log(`READY ${user} +${Math.round((Date.now() - t) / 1000)}s ${await running(user)}`)
    }
    await sleep(3000)
  }
  throw new Error(`${user} の VM が使えるようにならなかった`)
}

async function run(user: string, script: string, files: string[]) {
  const id = await running(user)
  if (!id) throw new Error(`${user} の VM が動いていない。先に open する`)
  const ssm = new SSMClient()
  for (let i = 0; ; i++) {
    const r = await ssm.send(new DescribeInstanceInformationCommand({ Filters: [{ Key: 'InstanceIds', Values: [id] }] }))
    if (r.InstanceInformationList?.length) break
    if (i === 20) throw new Error('SSM に VM が現れない')
    await sleep(2000)
  }
  const put = [...files, script].map(f => `echo ${readFileSync(f).toString('base64')} | base64 -d > /run/check/${basename(f)}`)
  const commands = ['install -d -m 755 /run/check', 'trap "rm -rf /run/check" EXIT', ...put, 'chmod 644 /run/check/*', `cd /run/check && bash ./${basename(script)}`]
  const sent = await ssm.send(new SendCommandCommand({ InstanceIds: [id], DocumentName: 'AWS-RunShellScript', Parameters: { commands, executionTimeout: ['900'] } }))
  const CommandId = sent.Command!.CommandId!
  for (;;) {
    await sleep(2000)
    const r = await ssm.send(new GetCommandInvocationCommand({ CommandId, InstanceId: id })).catch((e: Error) => {
      if (e.name === 'InvocationDoesNotExist') return undefined
      throw e
    })
    if (!r || ['Pending', 'InProgress', 'Delayed'].includes(r.Status!)) continue
    console.log(r.StandardOutputContent)
    if (r.StandardErrorContent) console.error(r.StandardErrorContent.slice(-1500))
    console.log(`===== ${script} ${r.Status}`)
    if (r.Status !== 'Success') process.exitCode = 1
    return
  }
}

async function state() {
  const ec2 = new EC2Client()
  for (let i = 0; ; i++) {
    const r = await ec2.send(new DescribeInstancesCommand({ Filters: [{ Name: 'tag:project', Values: ['gekko18-poc'] }] }))
    const all = (r.Reservations ?? []).flatMap(x => x.Instances ?? []).map(x => `${x.Tags?.find(t => t.Key === 'Name')?.Value ?? '-'}: ${x.State!.Name}`)
    const alive = all.filter(s => !/: (stopped|terminated)$/.test(s))
    if (!alive.length || i === 30) {
      console.log(all.join('\n') || 'EC2 はない')
      console.log(alive.length ? `まだ動いている: ${alive.length} 台` : '動いている EC2 は 0 台')
      if (alive.length) process.exitCode = 1
      return
    }
    await sleep(6000)
  }
}

const [action, user, ...rest] = process.argv.slice(2)
const flags = rest.filter(a => a.startsWith('--')), args = rest.filter(a => !a.startsWith('--'))
if (action === 'state') await state()
else if (action === 'open' && user) await open(user, !flags.includes('--no-runtimes'), flags.includes('--restart'))
else if (action === 'stop' && user) await stopEnv(cloud, user)
else if (action === 'run' && user && args[0]) await run(user, args[0], args.slice(1))
else {
  console.error('使い方: node scripts/vm.ts open|run|stop <利用者> ... / state（ファイルの先頭を見る）')
  process.exitCode = 2
}
