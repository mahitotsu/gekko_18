export default defineEventHandler(async (event) => {
  const deny = (reason: string) => {
    console.log(JSON.stringify({ denied: reason }))
    setResponseStatus(event, 403)
    setHeader(event, 'content-type', 'text/html; charset=utf-8')
    return '<!DOCTYPE html><html lang="ja"><meta charset="utf-8"><title>入れません</title><p>サインインを確かめられないか、あなたの環境がありません。</p><p><a href="/signout">サインアウトしてやり直す</a></p></html>'
  }
  const signin = await signinSession(event)
  const { state, nonce, verifier } = signin.data
  await signin.clear()
  if (!state || !nonce || !verifier) return deny('no signin in progress')
  let claims
  try {
    claims = await finishSignin(getRequestURL(event).search, { state, nonce, verifier })
  }
  catch (e) {
    return deny(`signin: ${(e as Error).message}`)
  }
  const user = await ownerOf(claims)
  if (!user) return deny(`${String(claims['cognito:username'])} has no environment`)
  await (await userSession(event)).update({ user })
  console.log(JSON.stringify({ action: 'signin', user }))
  return sendRedirect(event, '/')
})
