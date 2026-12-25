import { awsCloud } from './aws.ts'
import type { Cloud } from './env.ts'

const need = (name: string): string => {
  const v = process.env[name]
  if (!v) throw new Error(`環境変数 ${name} がない`)
  return v
}

let cached: ReturnType<typeof read> | undefined
function read() {
  const domain = need('DOMAIN')
  return {
    domain,
    origin: `https://${domain}`,
    project: need('PROJECT_TAG'),
    paramPrefix: need('PARAM_PREFIX'),
    proxyId: need('PROXY_ID'),
    proxyName: need('PROXY_NAME'),
    zoneId: need('ZONE_ID'),
  }
}
export const config = () => (cached ??= read())

let cloudCache: Cloud | undefined
export const cloud = () => (cloudCache ??= awsCloud(config()))
