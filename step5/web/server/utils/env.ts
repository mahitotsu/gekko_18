// 開発者の環境（VM と proxy の EC2）を、使える状態に進める処理。AWS とのやりとりは Cloud として外から渡す
// （実物は aws.ts。テストと測定スクリプトからも使う）。
//
// openEnv は、足りないものを 1 つ進めて今の状態を返すだけで、待たない。待機画面が、使えるまで繰り返し呼ぶ。
// 終了と次の起動がすれ違っても、次の回に直る。

export const PARKED_IP = '192.0.2.1'

export interface Vm { id: string, state: string }
export interface Proxy { state: string, ip?: string }
export interface Cloud {
  /** 起動中、実行中、終了の途中の VM。 */
  vms(user: string): Promise<Vm[]>
  /** 決まった private IP で VM を起動する。runtimes は、作業領域のリポジトリのランタイムを起動時に入れるか。 */
  launch(user: string, runtimes: boolean): Promise<string>
  terminate(ids: string[]): Promise<void>
  proxy(): Promise<Proxy>
  startProxy(): Promise<void>
  /** proxy の名前が指している IP。 */
  proxyRecord(): Promise<string | undefined>
  setProxyRecord(ip: string): Promise<void>
}

/** none: ない。starting: 起動中。running: 動いている。ending: 前の VM が終わるのを待っている。registering: 登録した直後で、ロールが EC2 に届くのを待っている。 */
export type VmState = 'none' | 'starting' | 'running' | 'ending' | 'registering'
/** idle: VM がまだないので触らない。starting: 起動中。stopping: 止まりきるのを待っている。running: 動いていて、名前も今の IP を指す。 */
export type ProxyState = 'idle' | 'starting' | 'stopping' | 'running'
export interface EnvState { vm: VmState, proxy: ProxyState }

const VM_STATES: Record<string, VmState> = { 'pending': 'starting', 'running': 'running', 'shutting-down': 'ending' }
const errorName = (e: unknown) => (e as { name?: string })?.name

export async function vmState(cloud: Cloud, user: string): Promise<VmState> {
  const states = (await cloud.vms(user)).map(v => VM_STATES[v.state])
  return (['running', 'starting', 'ending'] as const).find(s => states.includes(s)) ?? 'none'
}

async function openVm(cloud: Cloud, user: string, runtimes: boolean): Promise<VmState> {
  const state = await vmState(cloud, user)
  if (state !== 'none') return state
  try {
    const id = await cloud.launch(user, runtimes)
    console.log(JSON.stringify({ action: 'launch', user, runtimes, instance: id }))
    return 'starting'
  }
  catch (e) {
    // 同じ IP の VM は 2 台作れない。前の VM が IP を手放す前か、もう 1 つのタブが先に起動したとき。次の回に見直す
    if (errorName(e) === 'InvalidIPAddress.InUse') return 'ending'
    // 登録の直後は、作ったロールを EC2 がまだ知らないことがある。次の回に見直す
    if (errorName(e) === 'InvalidParameterValue' && /Invalid IAM Instance Profile/.test((e as Error).message)) return 'registering'
    throw e
  }
}

async function openProxy(cloud: Cloud): Promise<ProxyState> {
  const { state, ip } = await cloud.proxy()
  if (state === 'stopping') return 'stopping'
  if (state === 'stopped') {
    try {
      await cloud.startProxy()
    }
    catch (e) {
      if (errorName(e) === 'IncorrectInstanceState') return 'stopping'
      throw e
    }
    console.log(JSON.stringify({ action: 'start proxy' }))
    return 'starting'
  }
  if (!ip) return 'starting'
  // 名前は、IP が決まったらすぐに書き換える。CloudFront が古い答えを覚えている時間（最大 60 秒）を、起動の待ちに重ねるため
  if (await cloud.proxyRecord() !== ip) {
    await cloud.setProxyRecord(ip)
    console.log(JSON.stringify({ action: 'point proxy record', ip }))
  }
  return state === 'running' ? 'running' : 'starting'
}

export async function openEnv(cloud: Cloud, user: string, runtimes = true): Promise<EnvState> {
  const vm = await openVm(cloud, user, runtimes)
  // proxy は、VM があるときだけ動かす。VM がないのに動かすと、止めるきっかけ（VM の終了）が来ない
  const proxy = vm === 'starting' || vm === 'running' ? await openProxy(cloud) : 'idle'
  return { vm, proxy }
}

export async function stopEnv(cloud: Cloud, user: string, wait = () => new Promise<void>(r => setTimeout(r, 500))): Promise<string[]> {
  const alive = async () => (await cloud.vms(user)).filter(v => v.state !== 'shutting-down').map(v => v.id)
  const ids = await alive()
  if (ids.length) {
    await cloud.terminate(ids)
    // 終了を頼んだ直後は、まだ running と答えることがある。すぐ「開く」と終わりかけの VM を使えると見なすので、見えるまで待つ
    for (let i = 0; i < 10 && (await alive()).some(id => ids.includes(id)); i++) await wait()
  }
  console.log(JSON.stringify({ action: 'stop', user, instances: ids }))
  return ids
}
