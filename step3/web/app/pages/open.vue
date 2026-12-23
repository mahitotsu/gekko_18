<script setup lang="ts">
// 待機画面。使えるまで「開く」の API を繰り返し呼び、VM まで届くことを確かめてから移る
type State = { vm: string, proxy: string, url: string }
const message = ref('環境を確かめています。')
const seconds = ref(0)
const failed = ref(false)
let stopped = false
let started = 0
let clock: ReturnType<typeof setInterval> | undefined
let channel: BroadcastChannel | undefined

function describe(s: State): string {
  if (s.vm === 'ending') return '前の VM が終わるのを待っています。'
  if (s.vm === 'starting') return 'VM を起動しています。'
  if (s.proxy === 'stopping') return '入口が止まるのを待っています。'
  if (s.proxy === 'starting') return '入口を起動しています。'
  return 'VM の中で準備をしています。'
}
// 開発者が実際に通る経路（CloudFront、proxy、VM）で、code-server が応えるかを確かめる
async function reachable(url: string): Promise<boolean> {
  try {
    return (await fetch(`${url}_vm/health`, { cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(8000) })).ok
  }
  catch {
    return false
  }
}
async function run() {
  failed.value = false
  let errors = 0
  while (!stopped) {
    try {
      const s = await $fetch<State>('/api/env/open', { method: 'POST' })
      errors = 0
      if (stopped) return
      message.value = describe(s)
      if (s.vm === 'running' && s.proxy === 'running' && await reachable(s.url)) {
        if (!stopped) location.replace(s.url)
        return
      }
    }
    catch (e) {
      if ((e as { statusCode?: number }).statusCode === 401) return location.replace('/signin')
      // 一時の失敗は聞き直す。続けて失敗したら、繰り返さずに知らせる
      if (++errors >= 3) {
        message.value = '起動できませんでした。少し待ってから、やり直してください。'
        failed.value = true
        return
      }
    }
    await new Promise(r => setTimeout(r, 3000))
  }
}
onMounted(() => {
  started = Date.now()
  clock = setInterval(() => { seconds.value = Math.round((Date.now() - started) / 1000) }, 1000)
  channel = new BroadcastChannel(STOP_CHANNEL)
  channel.onmessage = () => { stopped = true; clearInterval(clock); message.value = '終了を頼まれたので、起動をやめました。このタブは閉じてください。' }
  run()
})
onUnmounted(() => { stopped = true; clearInterval(clock); channel?.close() })
</script>

<template>
  <div>
    <h1>開発環境を準備しています</h1>
    <p id="message" role="status">{{ message }}</p>
    <p class="muted">経過 {{ seconds }} 秒。この画面は開いたままにしてください。1〜2 分かかります。</p>
    <button v-if="failed" type="button" @click="run">やり直す</button>
  </div>
</template>
