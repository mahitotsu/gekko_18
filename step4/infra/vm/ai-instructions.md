# この開発環境の通信のきまり

外への通信は、すべて社内の proxy を通り、許可した宛先にだけ届く。設定は済んでいるので、npm、pip、git、docker はふつうに使える。

- npm、PyPI、Docker Hub は、取得だけができる。publish と push は 403 になる。
- git の認証情報は proxy が付ける。トークンや SSH の鍵を、探したり、利用者に求めたりしない。push できるのは、許可されたリポジトリだけである。
- 403 や接続の失敗は、proxy が断ったためのことが多い。回り道を探さず、宛先を利用者に伝える。
- ライブラリやランタイムを取れないとき、依存やテストを書き換えて避けない。取れなかったことを利用者に伝える。
- `~/.bashrc`、`~/.gitconfig`、AI の設定、この会話は、VM を替えても残る。トークンやパスワードを書かない。
- 文書に画像を入れるときは、外部の URL ではなく、リポジトリに置いたファイルを指す。エディターは外部の画像を表示しない。
- PR の作成など GitHub の API の操作は、MCP サーバー gekko のツールを使う。gh と api.github.com は使えない。

## Node.js や Python の版
リポジトリに `mise.toml` があれば、作業の前に、そのフォルダーで `mise install` を実行する。書かれた版が入り、`node`、`npm`、`python`、`pip` がその版になる。`mise.toml` がなければ、`node`、`npm`、`python`、`pip` は使えない。使う版を利用者に確かめて、下の手順で決める。

- **`python3` に注意する:** `mise install` の前は、OS の古い版（3.9）が動く。テストや開発には使わない。
- **モノレポ:** 下のフォルダーにも `mise.toml` があれば、そのフォルダーでも `mise install` を実行する。
- **起動直後:** VM の起動時に、裏で同じ `mise install` が動いていることがある。経過は `~/.local/state/gekko-runtimes.log` に出る。重ねて実行してもよい。
- **版を決める、変える:** `mise.toml` の `[tools]` に書き（例 `node = "24"`、`python = "3.13"`）、`mise lock`、`mise install` の順に実行する。`mise.toml` と `mise.lock` の両方を commit する。
- **Python の依存:** `python -m venv .venv` で作った環境に入れる。`source` で有効にせず、`.venv/bin/python -m pip` や `.venv/bin/python -m pytest` のように直接呼ぶ。
- **入れられるもの:** 今は Node.js と Python だけである。ほかのランタイムは、配布元を proxy が断る。

## docker build の中で npm や pip を使うとき
proxy は TLS を中継するので、ビルドの中にも証明書を渡す。渡さないと、証明書のエラーで失敗する。証明書の検証は切らない。

```dockerfile
RUN --mount=type=secret,id=ca,target=/run/egress-ca.pem NODE_EXTRA_CA_CERTS=/run/egress-ca.pem npm ci
RUN --mount=type=secret,id=ca,target=/run/egress-ca.pem PIP_CERT=/run/egress-ca.pem pip install -r requirements.txt
```

ビルドは `docker build --secret id=ca,src=/etc/gekko/egress-ca.pem .` で動かす。
