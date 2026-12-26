# 画面の試験用。VM に入れるものと同じ版の code-server と拡張機能に、画面のないブラウザーを足す。ビルドの元は infra/.staging
FROM node:24-slim
RUN npm install --prefix /opt/test --no-fund --no-audit playwright-core@1.66.1 \
 && PLAYWRIGHT_BROWSERS_PATH=/opt/browsers node /opt/test/node_modules/playwright-core/cli.js install --with-deps --only-shell chromium \
 && apt-get install -y -qq --no-install-recommends openssl && rm -rf /var/lib/apt/lists/*
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/browsers NODE_PATH=/opt/test/node_modules EXTENSIONS_GALLERY='{"serviceUrl":""}'
ADD --chown=node:node code-server.tar.gz /opt/
COPY claude-code.vsix codex.vsix /tmp/
RUN mv /opt/code-server-* /opt/code-server \
 && for x in claude-code codex; do /opt/code-server/bin/code-server --extensions-dir /opt/ext --install-extension /tmp/$x.vsix --force || exit 1; done \
 && rm /tmp/*.vsix && chown -R node:node /opt/ext \
 && openssl req -x509 -newkey rsa:2048 -nodes -days 3650 -subj /CN=evil.test -keyout /opt/test/key.pem -out /opt/test/cert.pem 2>/dev/null && chmod 644 /opt/test/key.pem
USER node
