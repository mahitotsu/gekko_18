// 本人の環境を使える状態に進める。何度呼んでもよい。利用者名も VM の ID も受け取らない。
// 受け取るのは、ランタイムを起動時に入れるかだけ。VM を新しく起動するときに効く
export default defineEventHandler(async (event) => {
  requireOwnOrigin(event)
  const user = await requireUser(event)
  const body = await readBody<{ runtimes?: unknown } | undefined>(event)
  try {
    return { ...await openEnv(cloud(), user, body?.runtimes !== false), url: `https://${user}.${config().domain}/` }
  }
  catch (e) {
    console.error(JSON.stringify({ error: 'open failed', user, name: (e as Error).name, reason: (e as Error).message }))
    throw createError({ statusCode: 500, statusMessage: 'open failed' })
  }
})
