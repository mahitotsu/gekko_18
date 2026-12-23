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
  /** 決まった private IP で VM を起動する。 */
  launch(user: string): Promise<string>
  terminate(ids: string[]): Promise<void>
  proxy(): Promise<Proxy>
  startProxy(): Promise<void>
  /** proxy の名前が指している IP。 */
  proxyRecord(): Promise<string | undefined>
  setProxyRecord(ip: string): Promise<void>
}

/** none: ない。starting: 起動中。running: 動いている。ending: 前の VM が終わるのを待っている。 */
export type VmState = 'none' | 'starting' | 'running' | 'ending'
/** idle: VM がまだないので触らない。starting: 起動中。stopping: 止まりきるのを待っている。running: 動いていて、名前も今の IP を指す。 */
export type ProxyState = 'idle' | 'starting' | 'stopping' | 'running'
export interface EnvState { vm: VmState, proxy: ProxyState }

const VM_STATES: Record<string, VmState> = { 'pending': 'starting', 'running': 'running', 'shutting-down': 'ending' }
const errorName = (e: unknown) => (e as { name?: string })?.name

export async function vmState(cloud: Cloud, user: string): Promise<VmState> {
  const states = (await cloud.vms(user)).map(v => VM_STATES[v.state])
  return (['running', 'starting', 'ending'] as const).find(s => states.includes(s)) ?? 'none'
}

async function openVm(cloud: Cloud, user: string): Promise<VmState> {
  const state = await vmState(cloud, user)
  if (state !== 'none') return state
  try {
    const id = await cloud.launch(user)
    console.log(JSON.stringify({ action: 'launch', user, instance: id }))
    return 'starting'
  }
  catch (e) {
    // 同じ IP の VM は 2 台作れない。前の VM が IP を手放す前か、もう 1 つのタブが先に起動したとき。次の回に見直す
    if (errorName(e) === 'InvalidIPAddress.InUse') return 'ending'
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

export async function openEnv(cloud: Cloud, user: string): Promise<EnvState> {
  const vm = await openVm(cloud, user)
  // proxy は、VM があるときだけ動かす。VM がないのに動かすと、止めるきっかけ（VM の終了）が来ない
  const proxy = vm === 'starting' || vm === 'running' ? await openProxy(cloud) : 'idle'
  return { vm, proxy }
}

export async function stopEnv(cloud: Cloud, user: string): Promise<string[]> {
  const ids = (await cloud.vms(user)).filter(v => v.state !== 'shutting-down').map(v => v.id)
  if (ids.length) await cloud.terminate(ids)
  console.log(JSON.stringify({ action: 'stop', user, instances: ids }))
  return ids
}
