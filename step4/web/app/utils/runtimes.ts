// 「ランタイムを起動時に入れる」の選択。このブラウザーに覚え、待機画面が読む。
// URL では渡さない。人から渡されたリンクで、選択が変わらないようにするため。覚えられないブラウザーでは、いつも入れる
const KEY = 'gekko-runtimes'
export function installRuntimes(): boolean {
  try {
    return localStorage.getItem(KEY) !== 'off'
  }
  catch {
    return true
  }
}
export function setInstallRuntimes(on: boolean): void {
  localStorage.setItem(KEY, on ? 'on' : 'off')
}
