import * as client from 'openid-client'
import { param } from './aws.ts'
import { config } from './config.ts'

interface SiteConfig { client_id: string, cognito_domain: string, user_pool_id: string, region: string }

let cache: Promise<{ site: SiteConfig, oidc: client.Configuration }> | undefined
async function load() {
  const site = JSON.parse(await param(`${config().paramPrefix}/_landing/config`) ?? 'null') as SiteConfig | null
  if (!site) throw new Error('Web サイトのサインインの設定がない')
  const issuer = new URL(`https://cognito-idp.${site.region}.amazonaws.com/${site.user_pool_id}`)
  // 公開クライアント（秘密を持たない）。認可コードの交換は PKCE で守る
  return { site, oidc: await client.discovery(issuer, site.client_id, undefined, client.None()) }
}
const loaded = () => (cache ??= load().catch((e) => { cache = undefined; throw e }))

const callbackUrl = () => `${config().origin}/callback`

export async function startSignin() {
  const { oidc } = await loaded()
  const verifier = client.randomPKCECodeVerifier()
  const state = client.randomState()
  const nonce = client.randomNonce()
  const url = client.buildAuthorizationUrl(oidc, {
    redirect_uri: callbackUrl(), scope: 'openid', state, nonce,
    code_challenge: await client.calculatePKCECodeChallenge(verifier), code_challenge_method: 'S256',
  })
  return { url: url.href, state, nonce, verifier }
}

/** 認可コードを替え、署名、iss、aud、期限、nonce を確かめた ID トークンの中身を返す。トークンは持ち続けない。 */
export async function finishSignin(search: string, saved: { state: string, nonce: string, verifier: string }) {
  const { oidc } = await loaded()
  const tokens = await client.authorizationCodeGrant(oidc, new URL(callbackUrl() + search), {
    expectedState: saved.state, expectedNonce: saved.nonce, pkceCodeVerifier: saved.verifier, idTokenExpected: true,
  })
  return tokens.claims()!
}

export async function signoutUrl(): Promise<string> {
  const { site } = await loaded()
  return `${site.cognito_domain}/logout?${new URLSearchParams({ client_id: site.client_id, logout_uri: `${config().origin}/` })}`
}
