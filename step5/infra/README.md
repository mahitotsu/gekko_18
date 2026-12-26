# PoC 環境の IaC（infra）

**この文書の読み手:** AWS CDK と AWS CLI を使える管理者で、東京リージョンの PoC 環境を更新し、開発者を足し、調べ、消す人。構成の理由は、入口、出口、git が [段階 3 の設計書](../../step3/docs/blueprint.md) に、ランタイムと AI のサンドボックスが [段階 4 の設計書](../../step4/docs/blueprint.md) に、開発の進め方と GitHub のツールが [段階 5 の設計書](../docs/blueprint.md) にある。確かめるケースは、それぞれの検証計画にある。ここには手順と、PoC で設計書から外した点だけを書く。

## 要旨
- **作るもの:** 7 つのスタックで、全員に共通のものを作る。開発者ごとのものは、登録のコマンドが作る（1 章）。
- **開発者を増やす:** `scripts/user.sh add <利用者>` を実行する。デプロイは要らない（3 章）。
- **費用:** VM と proxy の EC2 は、使う間だけ動く。使わない間は、スタックを残して 0 台で待つ（5 章）。
- **消す:** 段階を終えるときだけ消す。`scripts/cleanup.sh` は、引数なしでは一覧を出すだけで、何も変えない（5 章）。

## 1. スタックは 7 つで、どれも全員に共通である
デプロイの順は CDK が決める。入口のドメインは、`cdk.json` の `gekko:domain` と `gekko:hostedZone` である。

| スタック | 主な中身 |
|---|---|
| Gekko18Network | VPC（1 AZ。proxy と EFS のサブネットと、VM だけのサブネット）、Flow Logs と DNS のクエリログ、DNS Firewall、S3 のエンドポイント、ソフトの置き場の S3、EFS |
| Gekko18Image | VM の AMI を作る Image Builder。できた AMI の ID を SSM の `/imagebuilder/gekko18/vm-ami` に書く |
| Gekko18Cert | CloudFront の証明書 2 枚。このスタックだけ us-east-1 |
| Gekko18Front | CloudFront 2 つ、Web function、proxy の EC2、Squid の記録、公開ゾーンのレコード |
| Gekko18Identity | Cognito のユーザープール、Web サイトのクライアント、終了時の Lambda（失効と、proxy の停止） |
| Gekko18Gateway | 推論用と MCP 用の Gateway、ターゲット、ルール、Cedar のポリシー、Consent portal |
| Gekko18Users | VM の起動テンプレート、SG、VM のロールに付けるポリシー、共通の設定、VM の名前のプライベートゾーン、登録用の Lambda |

| 変えるもの | 置き場所 | デプロイするスタック |
|---|---|---|
| Web サイト | `../web/`（先に `npm run build`） | Gekko18Front |
| proxy の nginx と Squid の設定 | `proxy/` | Gekko18Network。次に proxy が起動したときから効く |
| VM から出てよい宛先 | `lib/egress.ts`（6-2） | Gekko18Network。DNS Firewall はすぐ、Squid は次に proxy が起動したときから効く |
| 開発者に渡す AI への指示と skill | `vm/ai-instructions.md`、`vm/skills/`（6-5） | Gekko18Network。次に起動した VM から効く |
| VM の中の設定と起動処理 | `vm/` | Gekko18Network。次に起動した VM から効く |
| VM に焼くソフトの版 | `scripts/stage-artifacts.sh` | なし。上げてから、AMI を作り直す |

## 2. 何もない状態からは、共通のものを作り、AMI を焼いてから、開発者を足す
**この順では、まだ試していない。** 今の環境は、段階 2 のスタックを更新して作った。通しで試すのは、配布できる形にする段階である（[ロードマップ](../../docs/roadmap.md) の段階 9）。前提は次のとおり。
- Node.js 24 以上と npm、AWS CLI v2、uv か Docker、Linux x86_64 の手元。
- 東京リージョンへの管理者相当の認証情報。
- Bedrock で、`cdk.json` の `gekko:primaryModel` と `gekko:fallbackModel` が呼べること。
- GitHub の credential provider `gekko18-github`（6-1）。GitHub を使わないときは、`gekko:githubProvider` を空にする。

```sh
cd step5/web && npm ci && npm test && npm run build      # Web サイトを dist/ に作る
cd ../infra && npm ci
npx cdk bootstrap                                        # 初めて使うアカウントとリージョンだけ。us-east-1 も要る
npm run build && npm run synth                           # 型の検査と合成（cdk-nag の検査も走る）
python3 -m unittest discover -s tests
npx cdk deploy --all --outputs-file .outputs.json        # 出力は、測定のスクリプトが読む
scripts/stage-artifacts.sh                               # ソフトを取り、S3 の artifacts/ に上げる
aws imagebuilder start-image-pipeline-execution --region ap-northeast-1 \
  --image-pipeline-arn <Gekko18Image の出力 PipelineArn>   # AMI を作る（20〜30 分）
scripts/user.sh add dev-a
```

デプロイでは VM は起動しない。proxy の EC2 は、作ったときに 1 度だけ動き、nginx を入れて自分で止まる。Squid と CloudWatch agent は、次に起動したときに入る。

## 3. 開発者は `user.sh` で足し、外す
```sh
scripts/user.sh add dev-c                     # 登録し、パスワードが未設定なら、端末で入力して設定する
scripts/user.sh add dev-c --idle-minutes 2    # その人だけ、無操作で終わるまでの時間を変える
scripts/user.sh password dev-c                # パスワードを設定し直す
scripts/user.sh remove dev-c                  # VM を終了し、使えなくする
scripts/user.sh list
```

- **利用者名:** 小文字の英字で始め、英小文字、数字、ハイフンで 2〜31 文字にする。そのまま URL `https://<利用者>.<domain>` と、VM の OS ユーザーの名前になる。`root` や `nginx` など、OS で使用済みの名前は断られる。
- **失敗したら:** 同じコマンドをもう一度実行する。足りないものだけを作る。
- **`--idle-minutes`:** 次に起動した VM から効く。付けずに `add` をもう一度実行すると、共通の値に戻る。
- **`remove` で残るもの:** EFS の作業ファイルと個人の設定、AI の会話、Cognito の利用者（無効になる）、SSM の `owner-sub`。同じ人を `add` で戻すと、ファイルもそのまま使える。
- **`remove` の前に:** VM が動いていれば終了するので、本人に確かめる。

開発者は `https://<domain>` でサインインし、「開く」を押す。その下のチェックボックスで、clone 済みのリポジトリのランタイムを起動時に入れるかを選ぶ（既定は入れる）。GitHub を使うときは、「承認のページを開く」から前もって同意する。

## 4. 動いていることを確かめる
VM と proxy の EC2 には、SSM のセッションで入る。鍵と SSH は使わない。

```sh
aws ec2 describe-instances --region ap-northeast-1 --filters Name=tag:Owner,Values=dev-a Name=instance-state-name,Values=running \
  --query 'Reservations[].Instances[].InstanceId' --output text
aws ssm start-session --region ap-northeast-1 --target <InstanceId>
sudo -u dev-a sudo -n true                       # 失敗する（開発者に sudo はない）
sudo -u dev-a cat /etc/tokenproxy/client.json    # 失敗する（root と tokenproxy だけが読める）
tail -1 /var/log/gekko-bootstrap.log           # gekko bootstrap done（root で見る）
```

ブラウザでは、次を確かめる。
1. dev-a でサインインして「開く」を押すと、code-server が開く。タブの題名は `dev-a` で始まり、端末のプロンプトは `[dev-a@dev-a work]$` になる。
2. 端末で `claude` と `codex` を実行し、それぞれ質問に 1 回答える。
3. 同じブラウザで dev-b の URL を開くと、「この VM の所有者ではありません。」か、Web サイトに移る画面が出る。前者は dev-b の VM が動いているときである。
4. 「終了する」を押すと、VM が消える。ほかに VM がなければ、proxy の EC2 も止まる。

### 4-1. 測定と守りの確認は、スクリプトで行う
手元で `AWS_REGION=ap-northeast-1` を付けて動かす。詳しい使い方と合格の条件は、各ファイルの先頭にある。

| スクリプト | すること | VM |
|---|---|---|
| `scripts/vm.ts` | VM を起動し、中でスクリプトを動かし、終了して、0 台を確かめる | 起動、終了する |
| `scripts/checks/credentials/check.sh` | AI のサンドボックスとコンテナから、トークンが読めないかを調べる | 動いている VM を使う |
| `scripts/checks/editor/run.sh` | 細工した文書をエディターで開き、外へ要求が出ないかを調べる | 使わない |

```sh
node scripts/vm.ts open dev-a                    # エディターに届くまで待つ
C=scripts/checks/credentials
node scripts/vm.ts run dev-a $C/check.sh $C/probe.py $C/memory.py $C/claude-stub.py
node scripts/vm.ts stop dev-a                    # 使っている人がいないかを、先に確かめる
node scripts/vm.ts state                         # 動いている EC2 は 0 台
```

終了と起動の重なりは `scripts/measure-race.ts`、登録からの時間は `scripts/measure-register.ts` で測る。**どちらも本物の VM を起動する。** `measure-race.ts` は dev-a と dev-b の VM を終了するので、2 人が使っていないときに動かす。使い方は、ファイルの先頭にある。

## 5. 費用は使う間だけかかり、消すのは段階を終えるときだけにする
次の表は、2 人が使っている間の推定である。単価は東京のもので、proxy の行は 2026-12-23 に、VM と EBS は 2026-12-16 に調べた。使った分だけ課金されるもの（Gateway、Bedrock、CloudFront、Lambda、EFS、ログなど）は含めない。

| 資源 | 数 | 1 時間あたり（推定） |
|---|---|---|
| VM の EC2 t3a.small（スポット） | 2 | 0.019 ドル（変動する） |
| VM の EBS gp3 30 GB | 2 | 0.008 ドル |
| proxy の EC2 t4g.micro と公開 IP | 1 | 0.016 ドル |
| 合計 | | 約 0.04 ドル |

使わない間も、proxy の EBS（月 約 0.8 ドル）とプライベートゾーン（月 0.50 ドル）はかかる。AMI、S3、EFS、ログ、credential provider のシークレットの分も残る。合わせて月数ドルの見込みである（推定）。

### 5-1. 消すときは、先に開発者を全員外す
**取り消せない操作なので、関係者に確かめてから行う。** スタックを消すと、EFS の作業ファイル、個人の設定、AI の会話と、Cognito の利用者も消える。

```sh
scripts/cleanup.sh                    # 消すものの一覧を出すだけ
scripts/cleanup.sh --yes              # 開発者を外し、VM と proxy が止まるのを待ち、SSM の記録を消す
scripts/cleanup.sh --yes --with-ami   # あわせて、VM の AMI とスナップショットも消す
npx cdk destroy --all
```

- **試したのは、一覧を出すところまで:** `--yes` から先と `cdk destroy` は、段階 3 から後の構成では、まだ実行していない。
- **先に外す理由:** 登録用の Lambda が作ったロールや DNS のレコードは、CloudFormation の外にある。残っていると、スタックの削除が止まる見込みである（推定）。
- **残るもの:** CDK の補助の Lambda のロググループ（`/aws/lambda/Gekko18*`）は、保存期間がないので手で消す。
- **消さないもの:** GitHub の OAuth アプリと credential provider `gekko18-github` は、この後の検証でも使う。

## 6. 設計書から外した点と、ケースを試すときの設定
PoC では、費用と試行の手間を減らした。本番の前に、設計書の形に戻す。節の番号は [段階 1 の設計書](../../step1/docs/blueprint.md) のものである。

| 点 | PoC | 設計書 |
|---|---|---|
| Cognito の MFA | なし | 本番で必須（4-1） |
| 推論のモデル | Claude Haiku 4.5 | 用途で選ぶ |
| VM の購入方法 | スポット | 定めていない |
| AZ | 1 つ | 複数 |
| Cedar のモード | 初めから `ENFORCE` | 新しいポリシーは `LOG_ONLY` で始める（4-7） |

設定を切り替えるケースでは、`-c` で値を渡してデプロイする。終わったら、`-c` なしでデプロイして戻す。

| ケース | 渡す値 | スタック |
|---|---|---|
| C6（トークンの期限） | `gekko:accessTokenMinutes=5`。クライアントを作るときに決まるので、`remove` と `add` もやり直す | Gekko18Users |
| C7（予備のモデル） | `gekko:primaryFirstByteTimeoutMs=50` | Gekko18Gateway |
| C10（利用者を止める） | `gekko:blockedSub=<sub>` | Gekko18Gateway |
| C42（ツールを止める） | `gekko:forbidAwsRunScript=true` | Gekko18Gateway |
| E4（無操作の終了） | なし。`user.sh add <利用者> --idle-minutes 2` | なし |

- **C47（VM の外から呼ぶ）:** 利用者のクライアント `gekko18-vm-<利用者>` の戻り先に、`http://localhost:8765/callback` を一時的に足す。自分の端末で `scripts/call-gateway-from-outside.py <利用者>` を実行する。終わったら、戻り先を外す。
- **GitHub のツール:** 使うツールは `gekko:githubTools` で、書き込みを許すリポジトリは `gekko:githubRepos` に `owner/repo` で書く。大文字と小文字も区別する。`issue_write` は作成だけ、`issue_read` は本文だけに絞ってある（`lib/gateway-stack.ts` の `methods`）。ほかの操作を持つツールを足すときも、`methods` で絞る。その引数の定義に `enum` を付けると、Cedar の規則を作れずにデプロイが失敗する。
- **git push:** VM に認証情報は要らない。Squid が付ける。管理者が、先に [6-3](#6-3-git-用の-github-app-は管理者が-1-度だけ作る) の GitHub App を登録しておく。
- **利用の可視化（C48）:** CloudWatch のコンソールの GenAI Observability → Coding Agent Insights で見る。
- **記録から異常を拾う（C33、E14）:** `scripts/find-anomalies.py <開始> <終了>` を実行する。Squid と DNS Firewall が止めたものと、push の一覧を、開発者ごとに出す。`npm install` が自動で送る `npm audit` も、止めたものとして出る。

### 6-1. GitHub の OAuth アプリは 1 度だけ作り、検証の間ずっと使う
OAuth アプリと credential provider は、スタックの外に置く。`cdk destroy` でも `cleanup.sh` でも消えないので、スタックを作り直しても同じものを使う。

| 項目 | 値 |
|---|---|
| 持ち主 | 組織 `gekko-18-org`（個人の持ち物にしない） |
| Application name | `gekko18-dev-env` |
| Homepage URL | `https://gekko18.mahitotsu.com` |
| Authorization callback URL | 初めは `https://gekko18.mahitotsu.com/`。手順 3 で置き換える |
| Enable Device Flow | オフ |
| Expire user access tokens | オン（既定のまま） |

1. **OAuth アプリを作る:** 組織の Settings → Developer settings → OAuth Apps → New OAuth App で、表の値を入れて登録する。続けて Generate a new client secret を押す。secret は、このときしか表示されない。
2. **credential provider を作る:** 東京リージョンの AgentCore のコンソールを開く。Identity の Outbound Auth に、GitHub の OAuth client を足す。名前は `gekko18-github` にし、Client ID と Client secret を入れる。
3. **callback URL を置き換える:** 手順 2 で表示された `https://bedrock-agentcore.ap-northeast-1.amazonaws.com/identities/oauth2/callback/…` を、OAuth アプリの Authorization callback URL に入れて保存する。

- **スコープ:** OAuth アプリには登録しない。`gateway-stack.ts` が `read:user` と `repo` を求め、開発者が同意の画面で認める。
- **組織の承認:** 組織が持つアプリは、アクセスの制限を初めて有効にしたときに自動で許される。操作が 403 になるときは、組織の Settings → Third-party Access → OAuth app policy で承認する。
- **トークンの期限:** 2027-01-05 から、新しく作る OAuth アプリは期限つきのトークンだけになる。今からオンにしておく。8 時間の期限を過ぎても、承認し直さずに使えた（[段階 2 の結果](../../step2/docs/poc-results.md) 5 章）。使えなくなったときは、ポータルで接続し直す。
- **provider を作り直したとき:** callback URL は provider ごとに変わる。新しい URL を OAuth アプリに登録し直し、開発者はポータルで接続し直す。
- **secret を替えるとき:** GitHub で新しい secret を作り、provider を更新してから、古い secret を消す。

### 6-2. VM から出てよい宛先は `lib/egress.ts` に足す
1. **止まった宛先を調べる:** 動いている VM の時間帯を渡して、`scripts/find-anomalies.py` を実行する。CloudWatch Logs の `gekko18-egress` で、`TCP_DENIED` か `bump=terminate` を探してもよい。行の末尾の `port=` が、使った入口である。
2. **足すかを決める:** 足した宛先からは、AI も取得できる。誰でも自分の置き場所を作れて、受けた要求を見られる宛先なら、取得だけでも持ち出しに使える。ワイルドカードは、持ち主が 1 つのドメインにだけ使う。
3. **足してデプロイする:** AI と開発者が取得する宛先は `read` に、root のプログラムだけが使う宛先は `admin` に書き、Gekko18Network をデプロイする。書き込みも許すときは、`proxy/squid.conf` に、メソッドとパスを絞った規則を足す。
4. **反映する:** VM がすべて終了すると proxy も止まり、次の起動で読み直す。すぐ反映するときは、proxy の EC2 で `systemctl restart gekko-proxy` を実行する。全員の接続が一度切れる。

VM の中では、`HTTPS_PROXY` などの環境変数が Squid の 3128 番を指す。3130 番は root とトークンプロキシだけが使える。環境変数を読まないソフトは、Squid の場所を自分の設定で教えるまで、外へ出られない。

### 6-3. git 用の GitHub App は、管理者が 1 度だけ作る
Squid は、この App のトークンで、許可したリポジトリに push する。6-1 の OAuth アプリは MCP 用で、別のものである。

組織 `gekko-18-org` の Settings → Developer settings → GitHub Apps → New GitHub App を開き、次の値を入れる。

| 項目 | 値 |
|---|---|
| GitHub App name | `gekko18-git-proxy`（使われていれば別名） |
| Homepage URL | `https://gekko18.mahitotsu.com` |
| Callback URL と、利用者の認可の項目 | 空、オフのまま |
| Webhook の Active | オフ |
| Repository permissions | Contents を Read and write にする。ほかは No access のまま（Metadata の Read-only は自動で付く） |
| Where can this GitHub App be installed? | Only on this account |

1. **Client ID を控える:** 作成後の画面に出る。
2. **秘密鍵を作る:** 同じ画面の Generate a private key を押すと、`.pem` がダウンロードされる。AI の会話に中身を貼らない。
3. **リポジトリに入れる:** 左の Install App で `gekko-18-org` を選び、Only select repositories で、`gekko:githubRepos` に書いたリポジトリだけを選ぶ。
4. **登録する:** `step5/infra` で `scripts/github-app.sh <Client ID> <.pem のパス>` を実行する。GitHub で使えるかを確かめてから、SSM に置く。
5. **手元の `.pem` を消す。**

- **main の保護:** ルールセットの bypass list に、この App を入れない。
- **リポジトリを足すとき:** App の設定でリポジトリを足し、`gekko:githubRepos` にも書いて、Gekko18Network と Gekko18Gateway をデプロイする。反映の仕方は 6-2 の手順 4 と同じである。
- **鍵を替えるとき:** 新しい鍵を作って手順 4 を実行し、push できることを確かめてから、GitHub で古い鍵を消す。proxy は 30 分以内に新しい鍵を読む。
- **push できないとき:** proxy の EC2 で `journalctl -u gekko-git-token` を見る。

### 6-4. 版を固定したソフトは、月 1 回と、重大な勧告が出たときに上げる
OS のパッケージは、週 1 回の AMI の作り直しで新しくなる。`scripts/stage-artifacts.sh` に版を書いたもの（code-server、Claude Code、Codex、mise、Docker など）は、自動では上がらない。

1. **勧告を見る:** それぞれの配布元で、今の版より新しい版と、セキュリティの勧告を確かめる。
2. **版を替える:** 7 章の「ソフトの版を上げる」の手順で、AMI を作り直す。
3. **確かめる:** VM を起動し、両方の AI に、clone からテストまでを頼む。code-server を上げたときは、外部の画像を入れた Markdown をプレビューし、画像が出ないことも見る。

拡張機能は、Claude Code と Codex の 2 つから増やさない（[設計書](../../step4/docs/blueprint.md) の 1 章）。

### 6-5. 開発者に渡す指示は `vm/ai-instructions.md` に、skill は `vm/skills/` に置く
起動処理が、同じものを Claude Code（`/etc/claude-code/.claude/skills/`）と Codex（`/etc/codex/skills/`）の管理者の場所に写す。開発者は変えられない。

| skill | すること |
|---|---|
| `setup-checks` | リポジトリに、AI への指示、期待する動きの例、CI の検査の初期値を入れる。例のファイルは `templates/` にある |
| `try-to-break` | 作った AI とは別の会話で、変更を動かして壊れ方を探す |

- **指示か skill を変えたとき:** Gekko18Network をデプロイし、VM を起動し直す。VM の `/etc/claude-code/CLAUDE.md` と `/etc/codex/managed_config.toml` に届いたかを見る。AI が従うとは限らないので、小さな依頼を 1 つ通して確かめる。
- **このリポジトリの `.claude/skills/` には置かない:** ここで作業する AI が、自分への指示として読む。例のファイルの名前も、`CLAUDE.md` や `AGENTS.md` にしない。
- **CI の定義の例を変えたとき:** Action の版は commit の SHA で固定する。配る前に `actionlint` を通し、合格する PR と失敗する PR の両方で、結果の表を見る。
- **すでに展開したリポジトリ:** 例のファイルを変えても変わらない。人が GitHub の画面で置き直す。

## 7. つまずきやすい点
**git**
- **push が 403 で断られる:** 許可したリポジトリではない。要るなら 6-3 の手順で足す。
- **clone で `terminal prompts disabled` と出る:** 非公開のリポジトリか、名前の誤りか、App の登録がない。proxy の EC2 で `journalctl -u gekko-git-token` を見る。
- **コンテナの中の git が証明書のエラーになる:** `docker run -v /etc/gekko/egress-ca.pem:/run/egress-ca.pem:ro -e GIT_SSL_CAINFO=/run/egress-ca.pem` で証明書を渡す。
- **`gh`、リリースの取得、Git LFS が使えない:** VM からは GitHub に直接つながらない。PR などの操作は、MCP を使う。

**出口**
- **`self-signed certificate in certificate chain` と出る:** ソフトが Squid の CA を知らない。証明書は VM の `/etc/gekko/egress-ca.pem` にある。証明書の検証は切らない。
- **`docker build` の中の npm や pip が証明書のエラーになる:** `docker build --secret id=ca,src=/etc/gekko/egress-ca.pem .` で渡す。Dockerfile の書き方は `vm/ai-instructions.md` にある。
- **npm の publish や `docker push` が 403 になる:** 公開レジストリからは取得だけができる。`npm audit` も `POST` を使うので断られる。
- **proxy の EC2 を作り直した:** CA が替わる。動いている VM は外へ出られなくなるので、終了して開き直す。
- **`blocked-by-gekko18-egress` という証明書のエラーが出る:** 許可リストにない宛先である。要るなら 6-2 の手順で足す。
- **接続が時間切れになる:** ソフトが Squid を通っていない。`HTTPS_PROXY` を読むか、ソフトの proxy の設定を確かめる。
- **VM が 10 分ほどで消える:** Squid が応えなかった。VM のコンソールの出力に `Squid (…) did not answer` が残る。proxy の EC2 のコンソールの出力と、`journalctl -u gekko-proxy -u squid` を見る。
- **Squid の設定を変えた:** 配る前に、Amazon Linux 2023 のコンテナで `squid -k parse` を通す。誤りがあると、全員が外へ出られず、VM も起動しない。

**入口と登録**
- **「登録が行き渡るのを待っています。」が続く:** 登録の直後は、作ったロールが EC2 に届くまで数秒かかる。5 分以上続くときは、`user.sh add <利用者>` をもう一度実行する。
- **「起動できませんでした。」と出る:** Web function のログに理由が残る。`NotRegistered` は登録がないか外した開発者で、`user.sh add` で登録する。
- **「VM の中で準備をしています。」から進まない:** 起動処理が止まっている。VM の `/var/log/gekko-bootstrap.log` を見る。`artifacts/` のソフトがないと、待ったあとで失敗する。止まった VM は、起動処理の始まりから 30 分後に自分で終了する。もっと調べたいときは `sudo touch /etc/gekko/keep-vm` で残し、終わったら Web サイトの「終了する」で消す。段の順番は [設計書](../../step4/docs/blueprint.md) の 5 章にある。
- **proxy の EC2 を調べる:** VM がある間に SSM で入り、`journalctl -u gekko-proxy -u nginx` を見る。用意ができると `gekko proxy ready` が残る。
- **nginx の設定を変えた:** 配る前に、置き換えた後の設定を `nginx -t` で確かめる。誤りがあると、全員が入れなくなる。
- **パッケージを足した:** 新しい OS ユーザーができると、同じ名前の開発者の VM は起動処理で止まる。`lambda/users/index.py` の `RESERVED` に、その名前を足す。
- **登録したものをコンソールで変えない:** ロールのタグや SSM の設定がずれると、VM が自分の設定を読めなくなる。`user.sh` でやり直す。

**VM**
- **ブラウザを閉じた:** 接続がなくなってから 30 分（`gekko:idleTimeoutMinutes`）で、VM が終了する。AI に長い作業を任せるときは、タブを閉じない。
- **code-server が止まった:** VM は自分で終了する。調べるために残すときは、先に `sudo touch /etc/gekko/keep-vm` を実行する。
- **スポットの VM が回収された:** VM は終了し、作業領域、個人の設定、AI の会話は残る。Web サイトで「開く」を押すと、新しい VM が起動する。オンデマンドにするときは `-c gekko:spot=false` を付ける。
- **起動テンプレートや設定を変えた:** 動いている VM は古いままで、次に起動したものから効く。
- **トークンプロキシを再起動した:** トークンはメモリーにだけあるので、消える。サインインし直すまで、Claude Code は 503 を受ける（C45）。

**エディターの画面**
- **文書の画像が出ない:** 外部の画像は、漏れを防ぐために読み込まない（設計書の 3-3）。画像をリポジトリに置く。中身を見たいときは、URL におかしな文字列がないかを確かめてから、別のタブで開く。
- **プレビューに「Some content has been disabled」と出る:** VS Code が、文書の一部を止めた知らせである。設定を緩める必要はない。
- **PDF が白い画面になる:** code-server 4.150.0 の配布物に、要るファイルが入っていない。
- **`/proxy/<ポート>/` が 403 になる:** 使わないので切ってある。Web アプリは、AI が VM の中で試す。

**個人の設定と AI の会話**
- **残るもの:** `vm/persist-home.sh` の一覧にあるものだけが、次の VM に残る。実物は `~/.efs/home` にある。足すときは一覧に書き、認証情報や SQLite のファイルが混ざらないかを見る。
- **設定を壊した:** VM を替えても直らない。エディターのターミナルが開かないときは、エディターで `~/.bashrc` を開いて直す。初めの形に戻すには、`~/.efs/home` の中のそのファイルを消し、VM を替える。
- **会話を消す:** `~/.efs/home/.claude/projects` と `~/.efs/home/.codex/sessions` の中の、要らないファイルを消す。会話にトークンが入ったときは、消す前に、まずそのトークンを失効させる。
- **起動処理が `[ ! -L /home/dev/.efs/work ]` で止まる:** 作業領域のフォルダーが、リンクに替わっている。誰が替えたかを確かめ、管理者が SSM で入り、開発者の権限でリンクを消して元のフォルダーに戻す。

**ランタイム（Node.js、Python）**
- **`node` や `python` が見つからない:** AMI には入れていない。リポジトリのフォルダーで `mise install` を実行する。`mise.toml` がなければ、版を決めて書く（書き方は `vm/ai-instructions.md`）。
- **起動時に入らなかった:** 開発者は `~/.local/state/gekko-runtimes.log` を、管理者は `systemctl status gekko-runtimes` を見る。ログがなければ、チェックを外して起動している。VM の `gekko-runtimes` タグで確かめられる。
- **「not in the lockfile」と出る:** `mise.toml` だけを直した状態である。`mise lock` を実行してから入れる。
- **ほかのランタイムを足す:** 配布元を `proxy/squid.conf` か `lib/egress.ts` に足し、`vm/ai-instructions.md` を直してデプロイする。proxy と VM は、次の起動から変わる。

**AI のサンドボックス**
- **承認が急に増えた:** Claude Code や Codex の版を上げた後なら、サンドボックスの設定が効いているかを見る。Claude Code は `/sandbox` で確かめる。`socat` か `bubblewrap` がないと、サンドボックスは始まらない。
- **書き込みが「Read-only file system」で止まる:** 作業領域の外に書こうとしている。広げるときは、`vm/codex/requirements.toml` と `vm/claude/managed-settings.json` をそろえて直す。
- **Claude Code が「Could not resolve proxy」で止まる:** サンドボックスの proxy の環境変数が、シェルの設定で上書きされている。`/etc/profile.d/` や `~/.bashrc` で `HTTPS_PROXY` を無条件に設定していないかを見る。
- **試し方:** `sudo` から始めたシェルだけで確かめない。拡張機能とは `SHLVL` が違い、読まれる設定が変わる。`gekko-code-server` のプロセスの環境変数でも試す。

**AMI とモデル**
- **VM の AMI がない:** `/imagebuilder/gekko18/vm-ami` がないと、起動テンプレートが AMI を決められない。パイプラインを動かすか、`-c gekko:vmImage=plain` で Amazon Linux 2023 のまま起動する（起動処理が `bake.sh` も動かすので遅い）。ソフトの版を上げたときも、パイプラインを動かす。
- **ソフトの版を上げる:** `scripts/stage-artifacts.sh` の版（Codex は SHA-256 も）を替えて実行し、パイプラインを動かす。AMI の作成が「Copilot のセットアップのコマンドが見つからない」で失敗したら、`vm/code-server/disable-copilot-setup.py` の型を新しい版に合わせる。Codex を上げたら、`python3 -m unittest discover -s tests` のほかに、D20 と D22 を試す。
- **Codex のモデルを替える:** `cdk.json` の `gekko:codexModel` と `gekko:codexConnector`、`vm/codex/` の `models.json` と `managed_config.toml` をそろえて替える。トークンプロキシの書き換え（`_adapt_responses`）が要るかも確かめる。`gekko:codexModel` を空にすると、Gateway に Codex の経路を作らない。
- **モデルを呼べない:** `AccessDenied` が出るときは、Bedrock のモデルアクセスと、アカウントで使えるモデルを確かめる。Claude Haiku 5.5 は、このアカウントでは使えなかった（2026-12-16）。
- **GPT-6 などの新しいモデルを呼べない:** 契約（`create-foundation-model-agreement`）が成立していても、「not available for this account」と返ることがある。アカウント単位の制限で、IAM では外せない。AWS Sales か AWS Support に申請する。GPT-6 Luna は、2026-12-23 に契約したが、この制限で呼べなかった。

**Gateway と CDK**
- **AWS MCP Server の署名:** Gateway は実行ロールで SigV4 署名する。署名のサービス名は `aws-mcp` で通った（C39）。文書には書かれていない。ターゲットの作成やツールの同期が署名の誤りで失敗したら、`-c gekko:awsMcpService=<名前>` で変えてデプロイし直す。
- **Consent portal の callback:** ポータルの URL は、ポータルを作るまで決まらない。そこで、ポータル用の Cognito のアプリクライアントへの callback の登録は、カスタムリソース（`gateway-stack.ts` の `PortalCallback2`）が後から行う。このクライアントを CloudFormation で変えると、callback が仮の値に戻る。そのときは、カスタムリソースの ID を変えてデプロイし、作り直す。
- **`cdk.context.json`:** 合成のときにプレフィックスリスト、ホストゾーン、proxy の AMI を引くため、認証情報が要る。結果は `cdk.context.json` に入り、アカウント ID を含むので Git に入れない。
