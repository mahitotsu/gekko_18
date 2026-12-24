import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { H3Event } from 'h3'

Object.assign(process.env, { DOMAIN: 'site.example.com', PROJECT_TAG: 'p', PARAM_PREFIX: '/x', PROXY_ID: 'i-p', PROXY_NAME: 'proxy.example.com', ZONE_ID: 'Z', AWS_REGION: 'ap-northeast-1' })
const { ownerOf, requireOwnOrigin } = await import('../server/utils/session.ts')

const event = (origin?: string) => ({ path: '/api/env/stop', node: { req: { headers: origin ? { origin } : {} } } }) as unknown as H3Event

test('Web サイト自身の Origin だけを受ける', () => {
  requireOwnOrigin(event('https://site.example.com'))
  for (const bad of [undefined, 'null', 'https://dev-a.site.example.com', 'http://site.example.com', 'https://site.example.com.evil.test'])
    assert.throws(() => requireOwnOrigin(event(bad)), { statusCode: 403 })
})
test('記録した sub と一致する利用者だけが所有者になる', async () => {
  const read = async (n: string) => (n === '/x/users/dev-a/owner-sub' ? 'sub-a' : undefined)
  assert.equal(await ownerOf({ 'cognito:username': 'dev-a', 'sub': 'sub-a' }, read), 'dev-a')
  assert.equal(await ownerOf({ 'cognito:username': 'dev-a', 'sub': 'sub-b' }, read), undefined)
  assert.equal(await ownerOf({ 'cognito:username': 'dev-c', 'sub': 'sub-a' }, read), undefined)
  assert.equal(await ownerOf({ 'cognito:username': '../dev-a', 'sub': 'sub-a' }, read), undefined)
  assert.equal(await ownerOf({ sub: 'sub-a' }, read), undefined)
})
