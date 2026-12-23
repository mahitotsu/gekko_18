// 本人の環境を使える状態に進める。何度呼んでもよい。利用者名も VM の ID も受け取らない
export default defineEventHandler(async (event) => {
  requireOwnOrigin(event)
  const user = await requireUser(event)
  try {
    return { ...await openEnv(cloud(), user), url: `https://${user}.${config().domain}/` }
  }
  catch (e) {
    console.error(JSON.stringify({ error: 'open failed', user, name: (e as Error).name, reason: (e as Error).message }))
    throw createError({ statusCode: 500, statusMessage: 'open failed' })
  }
})
