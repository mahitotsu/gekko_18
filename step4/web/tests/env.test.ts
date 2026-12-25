import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openEnv, stopEnv, vmState, type Cloud, type Proxy, type Vm } from '../server/utils/env.ts'

const err = (name: string) => Object.assign(new Error(name), { name })
function fake(init: { vms?: Vm[], proxy?: Proxy, record?: string, launchError?: Error, startError?: Error, lag?: number } = {}) {
  const calls: string[] = []
  const s = { vms: init.vms ?? [], proxy: init.proxy ?? { state: 'stopped' }, record: init.record ?? '192.0.2.1', lag: undefined as number | undefined }
  const cloud: Cloud = {
    // 終了を頼んだ後も、lag 回までは前の状態を返す
    vms: async () => (s.lag === undefined || s.lag-- > 0 ? s.vms : s.vms.map(v => ({ ...v, state: 'shutting-down' }))),
    launch: async (u, runtimes) => { calls.push(`launch ${u}${runtimes ? '' : ' without runtimes'}`); if (init.launchError) throw init.launchError; s.vms = [{ id: 'i-new', state: 'pending' }]; return 'i-new' },
    terminate: async (ids) => { calls.push(`terminate ${ids}`); s.lag = init.lag ?? 0 },
    proxy: async () => s.proxy,
    startProxy: async () => { calls.push('start'); if (init.startError) throw init.startError },
    proxyRecord: async () => s.record,
    setProxyRecord: async (ip) => { calls.push(`record ${ip}`); s.record = ip },
  }
  return { cloud, calls }
}
const vm = (state: string) => [{ id: 'i-1', state }]

test('0 台からは、VM と proxy を起動する', async () => {
  const f = fake()
  assert.deepEqual(await openEnv(f.cloud, 'dev-a'), { vm: 'starting', proxy: 'starting' })
  assert.deepEqual(f.calls, ['launch dev-a', 'start'])
})
test('ランタイムを入れない選択を、起動に渡す', async () => {
  const f = fake()
  await openEnv(f.cloud, 'dev-a', false)
  assert.deepEqual(f.calls, ['launch dev-a without runtimes', 'start'])
})
test('VM があれば起動しない', async () => {
  for (const [state, want] of [['pending', 'starting'], ['running', 'running']] as const) {
    const f = fake({ vms: vm(state), proxy: { state: 'running', ip: '1.1.1.1' }, record: '1.1.1.1' })
    assert.deepEqual(await openEnv(f.cloud, 'dev-a'), { vm: want, proxy: 'running' })
    assert.deepEqual(f.calls, [])
  }
})
test('前の VM の終了の途中は、起動も proxy の操作もせずに待つ', async () => {
  const f = fake({ vms: vm('shutting-down') })
  assert.deepEqual(await openEnv(f.cloud, 'dev-a'), { vm: 'ending', proxy: 'idle' })
  assert.deepEqual(f.calls, [])
})
test('IP が使用中なら、待ちとして返し、proxy に触らない', async () => {
  const f = fake({ launchError: err('InvalidIPAddress.InUse') })
  assert.deepEqual(await openEnv(f.cloud, 'dev-a'), { vm: 'ending', proxy: 'idle' })
  assert.deepEqual(f.calls, ['launch dev-a'])
})
test('登録の直後でロールがまだ届いていなければ、待ちとして返し、proxy に触らない', async () => {
  const invalid = (message: string) => Object.assign(new Error(message), { name: 'InvalidParameterValue' })
  const f = fake({ launchError: invalid('Value (x) for parameter iamInstanceProfile.name is invalid. Invalid IAM Instance Profile name') })
  assert.deepEqual(await openEnv(f.cloud, 'dev-c'), { vm: 'registering', proxy: 'idle' })
  assert.deepEqual(f.calls, ['launch dev-c'])
  await assert.rejects(openEnv(fake({ launchError: invalid('subnet') }).cloud, 'dev-c'), { name: 'InvalidParameterValue' })
})
test('ほかの起動の失敗は知らせ、proxy を起動しない', async () => {
  const f = fake({ launchError: err('InsufficientInstanceCapacity') })
  await assert.rejects(openEnv(f.cloud, 'dev-a'), { name: 'InsufficientInstanceCapacity' })
  assert.deepEqual(f.calls, ['launch dev-a'])
})
test('proxy の停止の途中は待つ', async () => {
  const seen = fake({ vms: vm('running'), proxy: { state: 'stopping', ip: '1.1.1.1' } })
  assert.equal((await openEnv(seen.cloud, 'dev-a')).proxy, 'stopping')
  assert.deepEqual(seen.calls, [])
  const raced = fake({ vms: vm('running'), startError: err('IncorrectInstanceState') })
  assert.equal((await openEnv(raced.cloud, 'dev-a')).proxy, 'stopping')
})
test('名前が古ければ、今の IP に書き換える。IP が決まるまでは書かない', async () => {
  const f = fake({ vms: vm('pending'), proxy: { state: 'pending', ip: '2.2.2.2' }, record: '1.1.1.1' })
  assert.equal((await openEnv(f.cloud, 'dev-a')).proxy, 'starting')
  assert.deepEqual(f.calls, ['record 2.2.2.2'])
  const none = fake({ vms: vm('pending'), proxy: { state: 'pending' } })
  assert.equal((await openEnv(none.cloud, 'dev-a')).proxy, 'starting')
  assert.deepEqual(none.calls, [])
})
test('終了の途中の VM と新しい VM が並ぶときは、新しい方の状態を返す', async () => {
  const f = fake({ vms: [...vm('shutting-down'), { id: 'i-2', state: 'pending' }] })
  assert.equal(await vmState(f.cloud, 'dev-a'), 'starting')
  assert.deepEqual(await stopEnv(f.cloud, 'dev-a'), ['i-2'])
})
test('終了は、AWS が終了の途中と答えるまで待つ。いつまでも変わらなければ諦める', async () => {
  let waits = 0
  const f = fake({ vms: vm('running'), lag: 2 })
  assert.deepEqual(await stopEnv(f.cloud, 'dev-a', async () => { waits++ }), ['i-1'])
  assert.equal(waits, 2)
  assert.equal(await vmState(f.cloud, 'dev-a'), 'ending')
  waits = 0
  await stopEnv(fake({ vms: vm('running'), lag: 99 }).cloud, 'dev-a', async () => { waits++ })
  assert.equal(waits, 10)
})
test('VM がなければ、終了は何もしない', async () => {
  const f = fake()
  assert.deepEqual(await stopEnv(f.cloud, 'dev-a'), [])
  assert.deepEqual(f.calls, [])
})
