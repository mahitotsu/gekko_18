<script setup lang="ts">
const labels = { none: 'VM はありません。', starting: 'VM を起動しています。', running: 'VM は起動しました。中で準備をしています。', ready: '開発環境を使えます。', ending: 'VM を終了しています。' }
type Vm = 'none' | 'starting' | 'running' | 'ending'
const env = ref<{ user: string, vm: Vm, consentUrl: string | null }>()
// EC2 が動き出しても、中の準備が済むまでは使えない。エディターまで届いて初めて「使えます」と出す
const ready = ref(false)
const state = computed(() => env.value && (env.value.vm === 'running' && ready.value ? 'ready' : env.value.vm))
const stopping = ref(false)
const runtimes = ref(true)
const error = ref('')

async function refresh() {
  try {
    const now = await $fetch<{ user: string, vm: Vm, consentUrl: string | null }>('/api/env')
    if (now.vm !== 'running') ready.value = false
    env.value = now
    error.value = ''
    if (now.vm === 'running' && !ready.value) ready.value = await reachable(`https://${now.user}.${location.host}/`)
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
let timer: ReturnType<typeof setTimeout> | undefined
let left = false
// 使えるようになるのを待つ間は、短い間隔で見る
async function watchEnv() {
  await refresh()
  const waiting = state.value === 'starting' || state.value === 'running' || state.value === 'ending'
  if (!left) timer = setTimeout(watchEnv, waiting ? 3000 : 10000)
}
onMounted(() => { runtimes.value = installRuntimes(); watchEnv() })
onUnmounted(() => { left = true; clearTimeout(timer) })
</script>

<template>
  <div>
    <header><h1>gekko18 開発環境</h1><a href="/signout" class="muted">サインアウト</a></header>
    <section>
      <h2>自分の環境</h2>
      <p id="state">{{ env ? `${env.user}: ${labels[state!]}` : '状態を確かめています。' }}</p>
      <p v-if="error" role="alert">{{ error }}</p>
      <div class="actions">
        <a id="open" class="button primary" href="/open" target="_blank" rel="noopener">開く</a>
        <button id="stop" type="button" :disabled="stopping || !(env?.vm === 'running' || env?.vm === 'starting')" @click="stop">終了する</button>
      </div>
      <label class="option"><input id="runtimes" v-model="runtimes" type="checkbox" @change="setInstallRuntimes(runtimes)"> 起動時に、clone 済みのリポジトリのランタイムを入れる</label>
      <p class="muted">Node.js や Python の、<code>mise.toml</code> に書かれた版を裏で入れます。そのとき、<code>mise.toml</code> に書かれたコマンドも動きます。信頼できないリポジトリを clone してあるときは、外してください。VM を新しく起動するときに効きます。</p>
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
        <li>機密のコードと、本物の認証情報（本番のキー、個人のトークン）を置かない。外への通信は、許可した宛先に絞っていますが、持ち出しを完全には防げません。</li>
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
