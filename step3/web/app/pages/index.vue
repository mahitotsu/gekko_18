<script setup lang="ts">
const labels = { none: 'VM はありません。', starting: 'VM を起動しています。', running: 'VM が動いています。', ending: 'VM を終了しています。' }
const env = ref<{ user: string, vm: keyof typeof labels, consentUrl: string | null }>()
const stopping = ref(false)
const error = ref('')

async function refresh() {
  try {
    env.value = await $fetch('/api/env')
    error.value = ''
  }
  catch (e) {
    if ((e as { statusCode?: number }).statusCode === 401) location.replace('/signin')
    else error.value = '状態を確かめられませんでした。しばらくして、もう一度確かめます。'
  }
}
async function stop() {
  if (!confirm('VM を終了します。保存していない編集は失われます。よろしいですか。')) return
  stopping.value = true
  try {
    const channel = new BroadcastChannel(STOP_CHANNEL)
    channel.postMessage('stop')
    channel.close()
    await $fetch('/api/env/stop', { method: 'POST' })
    await refresh()
  }
  catch {
    error.value = '終了できませんでした。もう一度押してください。'
  }
  stopping.value = false
}
let timer: ReturnType<typeof setInterval> | undefined
onMounted(() => { refresh(); timer = setInterval(refresh, 10000) })
onUnmounted(() => clearInterval(timer))
</script>

<template>
  <div>
    <header><h1>gekko18 開発環境</h1><a href="/signout" class="muted">サインアウト</a></header>
    <section>
      <h2>自分の環境</h2>
      <p id="state">{{ env ? `${env.user}: ${labels[env.vm]}` : '状態を確かめています。' }}</p>
      <p v-if="error" role="alert">{{ error }}</p>
      <div class="actions">
        <a id="open" class="button primary" href="/open" target="_blank" rel="noopener">開く</a>
        <button id="stop" type="button" :disabled="stopping || !(env?.vm === 'running' || env?.vm === 'starting')" @click="stop">終了する</button>
      </div>
      <p class="muted">「開く」を押すと、新しいタブで開きます。VM がなければ起動し、1〜2 分かかります。使い終わったら「終了する」を押すか、開発環境のタブを閉じてください。閉じると、30 分後に自動で終了します。</p>
    </section>
    <section>
      <h2>外部サービスとの連携</h2>
      <p>AI があなたの権限で GitHub を使うには、先に承認が要ります。承認のページで接続すると、VM の Claude Code から GitHub のツールを使えます。</p>
      <div v-if="env?.consentUrl" class="actions"><a class="button" :href="env.consentUrl" target="_blank" rel="noopener">承認のページを開く</a></div>
      <p v-else class="muted">準備中です。</p>
      <p class="muted">承認のページは新しいタブで開きます。接続の状態も、そのページで確かめられます。</p>
    </section>
    <section>
      <h2>この環境のルール</h2>
      <ul>
        <li>機密のコードと、本物の認証情報（本番のキー、個人のトークン）を置かない。外への通信はまだ制限していません。</li>
        <li>AI に渡してよいのは、この環境の中のコードと文書だけです。</li>
        <li>困ったことや気づいたことは、チームの連絡先に知らせてください。</li>
      </ul>
    </section>
    <section>
      <h2>チーム</h2>
      <p class="muted">お知らせと連絡先は、ここに載せます（準備中）。</p>
    </section>
  </div>
</template>
