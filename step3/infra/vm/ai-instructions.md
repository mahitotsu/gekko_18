# この開発環境の通信のきまり

外への通信は、すべて社内の proxy を通り、許可した宛先にだけ届く。設定は済んでいるので、npm、pip、git、docker はふつうに使える。

- npm、PyPI、Docker Hub は、取得だけができる。publish と push は 403 になる。
- git の認証情報は proxy が付ける。トークンや SSH の鍵を、探したり、利用者に求めたりしない。push できるのは、許可されたリポジトリだけである。
- 403 や接続の失敗は、proxy が断ったためのことが多い。回り道を探さず、宛先を利用者に伝える。
- PR の作成など GitHub の API の操作は、MCP サーバー gekko のツールを使う。gh と api.github.com は使えない。

## docker build の中で npm や pip を使うとき
proxy は TLS を中継するので、ビルドの中にも証明書を渡す。渡さないと、証明書のエラーで失敗する。証明書の検証は切らない。

```dockerfile
RUN --mount=type=secret,id=ca,target=/run/egress-ca.pem NODE_EXTRA_CA_CERTS=/run/egress-ca.pem npm ci
RUN --mount=type=secret,id=ca,target=/run/egress-ca.pem PIP_CERT=/run/egress-ca.pem pip install -r requirements.txt
```

ビルドは `docker build --secret id=ca,src=/etc/gekko/egress-ca.pem .` で動かす。
