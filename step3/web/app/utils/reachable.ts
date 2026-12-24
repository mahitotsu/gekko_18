// 開発者が実際に通る経路（CloudFront、proxy、VM）で、code-server が応えるかを確かめる。url は開発者の環境の URL（末尾は /）
export async function reachable(url: string): Promise<boolean> {
  try {
    return (await fetch(`${url}_vm/health`, { cache: 'no-store', credentials: 'omit', signal: AbortSignal.timeout(8000) })).ok
  }
  catch {
    return false
  }
}
