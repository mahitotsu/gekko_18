// Web function は待ち受け先を AWS_LAMBDA_HTTP_ENDPOINT（host:port）で渡す。Nuxt（Nitro）の標準の環境変数に写す
const [host, port] = process.env.AWS_LAMBDA_HTTP_ENDPOINT.split(':')
process.env.NITRO_HOST = host
process.env.NITRO_PORT = port
await import('./server/index.mjs')
