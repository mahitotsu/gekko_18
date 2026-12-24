import { randomBytes, timingSafeEqual } from 'node:crypto'
import { createError, getCookie, getHeader, useSession, type H3Event } from 'h3'
import { param, secretParam } from './aws.ts'
import { config } from './config.ts'

// Cookie はすべて __Host- を付ける。開発者のサブドメイン（AI が書いたコードが動く）から上書きされないようにするため。
// 中身は h3 の useSession が、鍵で暗号化して封じる。サーバーには何も持たない
const SESSION = '__Host-gekko_session'
const SIGNIN = '__Host-gekko_signin'
const USER_RE = /^[a-z0-9-]{1,40}$/

let keyCache: Promise<string> | undefined
function key(): Promise<string> {
  keyCache ??= secretParam(`${config().paramPrefix}/_landing/session-key`, () => randomBytes(48).toString('base64url'))
    .catch((e) => { keyCache = undefined; throw e })
  return keyCache
}

const open = async <T extends Record<string, unknown>>(event: H3Event, name: string, maxAge: number) => useSession<T>(event, {
  name, maxAge, password: await key(), sessionHeader: false,
  cookie: { path: '/', secure: true, httpOnly: true, sameSite: 'lax' },
})

export const userSession = (event: H3Event) => open<{ user?: string }>(event, SESSION, 8 * 3600)
/** サインインの途中だけ持つ値（state、nonce、PKCE）。 */
export const signinSession = (event: H3Event) => open<{ state?: string, nonce?: string, verifier?: string }>(event, SIGNIN, 600)

/** サインイン済みの利用者名。なければ undefined。Cookie がないときは、空のセッションを作らない。 */
export async function currentUser(event: H3Event): Promise<string | undefined> {
  if (!getCookie(event, SESSION)) return undefined
  return (await userSession(event)).data.user
}

export async function requireUser(event: H3Event): Promise<string> {
  const user = await currentUser(event)
  if (!user) throw createError({ statusCode: 401, statusMessage: 'signin required' })
  return user
}

/** 状態を変える要求は、Web サイト自身から来たものだけを受ける。親子のドメインは同じサイトなので、SameSite では防げない。 */
export function requireOwnOrigin(event: H3Event): void {
  const origin = getHeader(event, 'origin')
  if (origin === config().origin) return
  console.log(JSON.stringify({ denied: 'origin', path: event.path, origin }))
  throw createError({ statusCode: 403, statusMessage: 'bad origin' })
}

/** ID トークンの利用者が、環境の所有者として記録した sub と一致すれば、利用者名を返す。 */
export async function ownerOf(claims: Record<string, unknown>, readParam: (name: string) => Promise<string | undefined> = param): Promise<string | undefined> {
  const user = claims['cognito:username']
  if (typeof user !== 'string' || !USER_RE.test(user) || typeof claims.sub !== 'string') return undefined
  const owner = await readParam(`${config().paramPrefix}/users/${user}/owner-sub`)
  if (!owner) return undefined
  const [a, b] = [Buffer.from(claims.sub), Buffer.from(owner)]
  return a.length === b.length && timingSafeEqual(a, b) ? user : undefined
}
