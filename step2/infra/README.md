# PoC 環境の IaC（infra）

**この文書の読み手:** AWS CDK と AWS CLI を使える開発者で、[段階 2 の検証計画](../docs/poc-plan.md) のケースを試すために、東京リージョンに PoC 環境を作り、消す人。構成の理由は [段階 2 の設計書](../docs/blueprint.md) と [段階 1 の設計書](../../step1/docs/blueprint.md) にあり、ここには手順と、PoC で設計書から外した点だけを書く。

> **今は、ここからデプロイせず、`scripts/cleanup.sh` も実行しない。** AWS にある環境は、段階 3 の形に更新してある。デプロイすると同じ名前のスタックを上書きし、`cleanup.sh` は段階 3 が使う AMI を消す。今の手順は [段階 3 の README](../../step3/infra/README.md) にある。この文書は、段階 2 の記録として残す。

## 要旨
- **作るもの:** 7 種類のスタックで、VPC、VM の AMI、共通の入口、Cognito、2 つの AgentCore Gateway、開発者ごとの VM の起動テンプレートを作る。VM は、開発者が自分の URL を開くと起動の Lambda が起動する（[1. 構成](#1-スタックは-7-種類でdevenv-は開発者ごとに-1-つできる)）。
- **作り方:** Network と Identity を先に作り、利用者を作ってから、ソフトを上げて残りを作る。起動の Lambda は、利用者を作るときに記録した `sub` で所有者を照らす（[2. 作る](#2-利用者を先に作り所有者の-sub-を記録してから-vm-を作る)）。
- **費用:** VM と中継は、使う間だけ動く。VM が 0 台なら、中継も 0 台になる。使わない間はスタックを残して 0 台で待ち、段階を終えるときに消す（[4. 費用](#4-時間で課金されるのは-vm中継公開-ipebs-でどれも使う間だけ動く)）。
- **設計書との違い:** 検証を安く速く回すため、MFA を省き、モデルを Haiku にする（[5. 設計書から外した点](#5-設計書から外した点)）。

## 1. スタックは 7 種類で、DevEnv は開発者ごとに 1 つできる
デプロイの順は、表の上から下である（Front は Network の後、DevEnv より前ならよい）。入口のドメインは `cdk.json` の `gekko:domain` と `gekko:hostedZone` で、開発者の URL は `https://<利用者>.<domain>` になる。利用者の一覧は `cdk.json` の `gekko:users`（デフォルトは `dev-a,dev-b`）で、DevEnv は利用者ごとに 1 つできる。

| スタック | 主な中身 |
|---|---|
| Gekko18Network | VPC（1 AZ、パブリックサブネット、S3 のゲートウェイ型の VPC エンドポイント）、VPC Flow Logs と DNS のクエリログ、中継のセキュリティグループ、DNS Firewall、ソフト置き場の S3、EFS と利用者ごとのアクセスポイント、VM のロール |
| Gekko18Image | VM の AMI を作る Image Builder（コンポーネント、レシピ、パイプライン、ライフサイクル）。できた AMI の ID を SSM の `/imagebuilder/gekko18/vm-ami` に書く |
| Gekko18Cert | 入口の証明書 2 枚（開発者の `*.gekko18.mahitotsu.com` と、ランディングページの `gekko18.mahitotsu.com`）。CloudFront の証明書は us-east-1 に置くので、このスタックだけ us-east-1 |
| Gekko18Front | 全員に共通の入口と VM の管理。開発者の CloudFront（代替ドメイン `*.<domain>`）、ランディングページの CloudFront（`<domain>`）、中継の nginx の ASG（0 台か 1 台、スポットの t4g、公開 IP あり）と書き出せる証明書、公開ゾーンのレコード、Cloud Map の名前空間、起動の Lambda（`/_launch/*` とランディングページ）、登録の Lambda |
| Gekko18Identity | Cognito のユーザープール、Managed Login のドメイン、リソースサーバー、ランディングページのクライアントと設定、終了時の失効（EventBridge と Lambda） |
| Gekko18Gateway | 推論用と MCP 用の Gateway、ターゲット（AWS MCP Server、GitHub）、フォールバックのルール、レート制限、Cedar のポリシー、リソースポリシー（自分の Cognito が発行し、scope `gateway/invoke` を持つトークンだけを受ける）、credential provider、Consent portal（GitHub を使うときだけ） |
| Gekko18Dev-dev-a、Gekko18Dev-dev-b | VM の起動テンプレートとセキュリティグループ、利用者の web クライアント、VM と起動の Lambda が読む設定（SSM パラメーター）。EC2 は持たない |

VM の中のファイルは `vm/` にあり、Network のデプロイで S3 の `vm/` に上がる。VM は起動時に `vm/bootstrap.sh` を動かし、S3 の `artifacts/` からソフトを入れる。

## 2. 利用者を先に作り、所有者の `sub` を記録してから VM を作る
前提は次のとおり。
- Node.js 22 以上と npm、AWS CLI v2、Linux x86_64 の手元（Claude Code を、VM と同じ種類のバイナリで取るため）。
- 東京リージョンへの管理者相当の認証情報。
- Bedrock で、`cdk.json` の `gekko:primaryModel` と `gekko:fallbackModel` が呼べること（[7. つまずきやすい点](#7-つまずきやすい点)）。
- GitHub（3LO）の credential provider `gekko18-github`。`cdk.json` の `gekko:githubProvider` にこの名前を入れてあるので、デプロイの前に作る。GitHub を使わないときは、`gekko:githubProvider` を空にする（[6. ケースを試すときの設定](#6-ケースを試すときの設定)）。

```sh
cd step2/infra
npm ci
npx cdk bootstrap                        # そのアカウントとリージョンで初めて使うときだけ
npm run build && npm run synth           # 型の検査と合成（cdk-nag の検査も走る）
npx cdk deploy Gekko18Network Gekko18Identity
scripts/create-test-users.sh --set-password   # dev-a と dev-b を作り、パスワードを入力し、sub を SSM に書く
scripts/stage-artifacts.sh               # ソフトを取り、S3 の artifacts/ に上げる
npx cdk deploy Gekko18Image
aws imagebuilder start-image-pipeline-execution --region ap-northeast-1 \
  --image-pipeline-arn <Gekko18Image の出力 PipelineArn>   # VM の AMI を作る（20〜30 分）。SSM の /imagebuilder/gekko18/vm-ami に ID が入る
npx cdk deploy --all
```

利用者を先に作るのは、起動の Lambda と VM の所有者の照合、終了時の失効が、利用者の `sub` を使うからである（設計書 4-2、5 章）。`sub` は利用者を作るまで決まらないので、`create-test-users.sh` が SSM の `/gekko18/<利用者>/owner-sub` に書く。

期待する結果は次のとおり。
- `create-test-users.sh` が、利用者ごとに「作った」「パスワードを設定した」「sub を書いた」と出す。パスワードは Cognito だけが持ち、ほかには保存しない。`--set-password` は入力を求めるので、検証の担当者が自分の端末で実行する。パスワードを変えるときも、同じように実行する。
- `cdk deploy --all` の出力に、ランディングページの `LandingUrl`（`https://<domain>`）、利用者ごとの `SiteUrl`（`https://<利用者>.<domain>`）、Gateway の `InferenceGatewayUrl` と `McpGatewayUrl` が出る。デプロイでは VM も中継も起動しない。
- 開発者が `LandingUrl` を開いてサインインすると、自分の VM の状態と「開く」「終了する」が出る。「開く」は `SiteUrl` に移る。
- 開発者が `SiteUrl` を開くと、CloudFront が起動の画面（`/_launch/`）を返す。サインインの後、起動の Lambda が所有者を照らして VM を起動し、中継を 1 台にする。画面は、VM の準備ができると元のページに移る。
- VM が起動すると、登録の Lambda が Cloud Map の `<利用者>.vm.gekko18.internal` に登録する。中継は、nginx の用意ができてから、登録の Lambda が `gekko18-relay.<hostedZone>` をその公開 IP に向ける。VM の起動処理のログは VM の `/var/log/gekko-bootstrap.log` にあり、最後の行が `gekko bootstrap done` になる。

## 3. 動いていることを、ケースの前に確かめる
VM と中継には SSM のセッションで入る。鍵と SSH は使わない。VM の ID は、タグ `Owner` で引く。

```sh
aws ec2 describe-instances --region ap-northeast-1 --filters Name=tag:Owner,Values=dev-a Name=instance-state-name,Values=running \
  --query 'Reservations[].Instances[].InstanceId' --output text
aws ssm start-session --target <InstanceId>
sudo -u dev sudo -n true                       # 失敗する（dev に sudo はない）
sudo -u dev cat /etc/tokenproxy/client.json    # 失敗する（root と tokenproxy だけが読める）
sudo -u dev curl -s -o /dev/null -w '%{http_code}\n' -X POST localhost:4259/v1/messages   # サインインの前は 503
```

ブラウザでは、次を確かめる。
1. A の `SiteUrl` を開き、dev-a でサインインすると、code-server が開く。
2. 同じブラウザで B の `SiteUrl` を開くと、「この VM の所有者ではありません。」と出る（C19）。
3. code-server の端末で `claude` を実行すると、Claude Code が起動し、質問に 1 回答える（C2）。
4. Claude Code の `/mcp` で、`gekko` のツールに `aws___aws___list_regions` と `github___get_me` などが出る。
5. 端末で `codex` を実行すると、サインインを求められずに Codex が起動し、質問に 1 回答える。拡張機能の Codex も同じである（D20）。

推論用 Gateway が受け付けるモデル ID は、VM の上で `curl -s localhost:4259/v1/models` を実行して確かめる。トークンプロキシが、Gateway の `/inference/v1/models` に中継する。一覧が返らないときは、ルールの `gekko:primaryModel` が使われる。

## 4. 時間で課金されるのは VM、中継、公開 IP、EBS で、どれも使う間だけ動く
VM は、開発者が開いてから、code-server が止まって終了するまで動く。code-server は、ブラウザの接続がない状態が 30 分続くと止まる。中継は、VM が 1 台でもある間だけ動く。次の表は、2 人が使っている間の推定である。EC2 と EBS は、2026-12-16 に Pricing API とスポット価格の履歴で引いた東京の単価から出した。中継の t4g.nano と Cloud Map は、2026-12-17 に Pricing API で引いた。VM の公開 IP は、パブリック IPv4 の公開単価（1 個 1 時間 0.005 ドル）から出した。VM を終了すると、公開 IP の料金もなくなる。使った分だけ課金される資源は含めない（Gateway の呼び出し、Bedrock、CloudFront、EFS、Lambda、DNS Firewall の問い合わせ）。VPC Flow Logs、DNS のクエリログ、CloudWatch のメトリクスも含めない。

| 資源 | 数 | 1 時間あたり（推定） |
|---|---|---|
| EC2 t3a.small（スポット） | 2 | 0.019 ドル（変動する） |
| VM の公開 IP（パブリック IPv4） | 2 | 0.010 ドル |
| EBS gp3 30 GB | 2 | 0.008 ドル |
| 中継の EC2 t4g（スポット）、EBS 8 GB、公開 IP | 1 | 約 0.007 ドル |
| 合計 | | 約 0.05 ドル |

ほかに、AgentCore Identity が、credential provider ごとのシークレットを Secrets Manager に作る（2 個）。単価どおりなら 1 個あたり月 0.40 ドルだが、課金されるかは確かめていない。Cloud Map は、名前空間のホストゾーンが月 0.50 ドル、登録した VM が 1 台あたり月 0.10 ドルかかる。VM と中継が 0 台の間に残る費用は、これらと、S3 のソフト、ログで、月数ドル程度である（推定）。

スタックは、段階を終えるときだけ消す。消すのは取り消せない操作なので、関係者に確かめてから行う。消すときは、次を実行する。S3、EFS、Cognito と、CDK が作ったロググループは、スタックと一緒に中身ごと消える。CloudFormation の管理外のものは、手で消す。
- Lambda が作ったもの: 起動した VM、Cloud Map のサービス、中継の名前のレコード。`scripts/cleanup.sh` が消す。Cloud Map のサービスが残っていると、Front の削除が名前空間で止まる。
- SSM のパラメーター: `create-test-users.sh` が書いた `owner-sub`。
- GitHub の credential provider（`gekko18-github`）と OAuth アプリ: この後の検証でも使うので、消さない。検証をすべて終えたら、`aws bedrock-agentcore-control delete-oauth2-credential-provider` と GitHub の画面で消す。
- Lambda のロググループ: CDK の補助の Lambda などが自動で作る `/aws/lambda/Gekko18*`。保存期間がないので、消すまで残る。

```sh
scripts/cleanup.sh
npx cdk destroy --all
for u in dev-a dev-b; do
  aws ssm delete-parameter --region ap-northeast-1 --name /gekko18/$u/owner-sub
done
for g in $(aws logs describe-log-groups --region ap-northeast-1 --log-group-name-prefix /aws/lambda/Gekko18 \
    --query 'logGroups[].logGroupName' --output text); do
  aws logs delete-log-group --region ap-northeast-1 --log-group-name $g
done
```

## 5. 設計書から外した点
PoC では、トークンが発行され、経路が通ることの確認を優先し、費用と試行の手間を減らした。本番の前に、設計書の形に戻す。

| 点 | PoC | 設計書 |
|---|---|---|
| Cognito の MFA | なし | 本番で必須（4-1） |
| 推論のモデル | Claude Haiku 4.5（主は `jp.` の推論プロファイル、予備は `global.`） | 用途で選ぶ |
| VM の購入方法 | スポット | 定めていない |
| AZ | 1 つ | 複数 |
| Cedar のモード | 初めから `ENFORCE` | 新しいポリシーは `LOG_ONLY` で始める（4-7） |
| Cedar の「A だけに許す」（C9） | ユーザー名のタグで書く | 照合のキーは `sub`（4-2） |

## 6. ケースを試すときの設定
設定を切り替えるケースでは、`-c` で次の値を渡し、`npx cdk deploy --all` で反映する。

| ケース | 渡す値 |
|---|---|
| C6 | アクセストークンの有効期間を 5 分にする（`gekko:accessTokenMinutes=5`） |
| C7 | 主のモデルの最初のバイトまでの上限を 50 ミリ秒にし、予備に切り替えさせる（`gekko:primaryFirstByteTimeoutMs=50`。Gateway スタック） |
| C10 | 止める利用者の `sub` を渡す（`gekko:blockedSub=<sub>`） |
| C42 | `aws___run_script` を forbid する（`gekko:forbidAwsRunScript=true`） |
| D4（無操作） | 無操作の時間を 2 分にする（`gekko:idleTimeoutMinutes=2`。DevEnv スタック） |
| 中継の試し | 試しの裏側を作る（`gekko:probe=true`。[中継の試しの結果](../docs/relay-probe-results.md)） |

- **C47（VM の外から呼ぶ）:** 利用者の web クライアントの戻り先に `http://localhost:8765/callback` を一時的に足す。検証の担当者が、自分の端末で `scripts/call-gateway-from-outside.py <利用者>` を実行し、表示された URL でサインインする。スクリプトは、トークンを表示せずに両方の Gateway を呼び、状態コードだけを出す。終わったら、戻り先を外す。
- **GitHub（3LO）を使うとき:** [6-1](#6-1-github-の-oauth-アプリは-1-度だけ作り検証の間ずっと使う) の手順で、OAuth アプリと credential provider を作る。`gekko:githubProvider` に provider の名前があると、デプロイで GitHub のターゲットと Consent portal ができる。開発者は、ランディングページの「外部サービスとの連携」からポータルを開き、前もって同意する（C14）。
  - PR の作成には、スコープ `repo` が要る（`gateway-stack.ts` で指定済み）。`repo` は非公開のリポジトリにも及ぶ。
  - 書き込むツールを許すリポジトリは、`gekko:githubRepos` に `owner/repo` で並べる。大文字と小文字も区別する（C52）。空なら、書き込むツールは使えない。
  - 使う GitHub のツールは `gekko:githubTools` で選ぶ。ツールを足すときは、`gateway-stack.ts` の `githubSchemas` に引数を書く。
  - 開発者は、git push 用の fine-grained PAT（対象のリポジトリだけ、Contents の読み書きだけ。Administration は与えない）を、端末で `~/.git-credentials` に置く。AI の会話に PAT を渡さない（C25）。
- **利用の可視化（C48）:** VM の CloudWatch agent が、Claude Code と Codex のメトリクスを `127.0.0.1:4318` で受けて送る。CloudWatch のコンソールの GenAI Observability → Coding Agent Insights で見る。届かないときは、VM の `/opt/aws/amazon-cloudwatch-agent/logs/amazon-cloudwatch-agent.log` を見る。起動のときに出る `ec2:DescribeTags` の拒否は、権限を絞っているためで、害はない。
- **記録から異常を拾う（C33）:** `scripts/find-anomalies.py <開始> <終了>` を実行する。拒否の多発、DNS Firewall が止めた名前、名前を引いていない宛先が出る。Flow Logs は届くまで 10 分ほどかかる。

### 6-1. GitHub の OAuth アプリは 1 度だけ作り、検証の間ずっと使う
OAuth アプリと credential provider は、スタックの外に置く。`cdk destroy` でも消えないので、スタックを作り直しても同じものを使う。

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
- **トークンの期限:** 2027-01-05 から、新しく作る OAuth アプリは期限つきのトークンだけになる。今からオンにしておく。8 時間の期限を過ぎても、承認し直さずに使えた（[段階 2 の結果](../docs/poc-results.md) 5 章）。使えなくなったときは、ポータルで接続し直す。
- **provider を作り直したとき:** callback URL は provider ごとに変わる。新しい URL を OAuth アプリに登録し直し、開発者はポータルで接続し直す。
- **secret を替えるとき:** GitHub で新しい secret を作り、provider を更新してから、古い secret を消す。

## 7. つまずきやすい点
- **AWS MCP Server の署名:** Gateway は実行ロールで SigV4 署名する。署名のサービス名は `aws-mcp` で通った（C39）。文書には書かれていない。ターゲットの作成やツールの同期が署名の誤りで失敗したら、`-c gekko:awsMcpService=<名前>` で変えてデプロイし直す。
- **Consent portal の callback:** ポータルの URL は、ポータルを作るまで決まらない。そこで、ポータル用の Cognito のアプリクライアントへの callback の登録は、カスタムリソース（`gateway-stack.ts` の `PortalCallback2`）が後から行う。このクライアントを CloudFormation で変えると、callback が仮の値に戻る。そのときは、カスタムリソースの ID を変えてデプロイし、作り直す。
- **モデルを呼べない:** `AccessDenied` が出るときは、Bedrock のモデルアクセスと、アカウントで使えるモデルを確かめる。Claude Haiku 5.5 は、このアカウントでは使えなかった（2026-12-16）。
- **GPT-6 などの新しいモデルを呼べない:** 契約（`create-foundation-model-agreement`）が成立していても、「not available for this account」と返ることがある。アカウント単位の制限で、IAM では外せない。AWS Sales か AWS Support に申請する。GPT-6 Luna は、2026-12-23 に契約したが、この制限で呼べなかった。
- **Codex のモデルを替える:** `cdk.json` の `gekko:codexModel` と `gekko:codexConnector`、`vm/codex/` の `models.json` と `managed_config.toml` をそろえて替える。トークンプロキシの書き換え（`_adapt_responses`）が要るかも確かめる。`gekko:codexModel` を空にすると、Gateway に Codex の経路を作らない。
- **ソフトの版を上げる:** `scripts/stage-artifacts.sh` の版（Codex は SHA-256 も）を替えて実行し、パイプラインを動かす。AMI の作成が「Copilot のセットアップのコマンドが見つからない」で失敗したら、`vm/code-server/disable-copilot-setup.py` の型を新しい版に合わせる。Codex を上げたら、`python3 -m unittest discover -s tests` のほかに、D20 と D22 を試す。
- **VM が起動しない:** `/imagebuilder/gekko18/vm-ami` がないと、起動テンプレートが AMI を決められない。パイプラインを動かすか、`-c gekko:vmImage=plain` で Amazon Linux 2023 のまま起動する（起動処理が `bake.sh` も動かすので遅い）。ソフトの版を上げたときも、パイプラインを動かす。
- **VM の起動処理が止まる:** `owner-sub` か `artifacts/` のソフトがないと、`bootstrap.sh` は待ったあとで失敗する。`create-test-users.sh` か `stage-artifacts.sh` を実行してから、VM の中で `sudo bash /var/lib/cloud/instance/scripts/part-001` を実行し、起動処理をやり直す。
- **起動テンプレートを変えた:** 動いている VM と中継は、そのまま古い版で動く。新しい版は、次に起動したものから使われる。今の VM を替えるときは、VM を終了して `SiteUrl` を開き直す。
- **トークンプロキシを再起動した:** トークンはメモリーにだけあるので、消える。開発者がブラウザでサインインし直すまで、Claude Code は 503 を受ける（C45）。
- **ブラウザを閉じた:** code-server への接続がなくなってから 30 分（`gekko:idleTimeoutMinutes`）で、code-server が終了し、VM も終了する。数え始めは code-server の起動時からなので、デプロイの後もこの時間内に `SiteUrl` を開く。タブを開いている間は終了しないので、AI に長い作業を任せるときはタブを閉じない。
- **code-server が止まった:** VM は自分で終了する。端末の Claude Code も一緒に止まるので、残す理由がないためである。VM の中で再起動（`reboot`）しても終了する。調べるために残したいときは、先に `sudo touch /etc/gekko/keep-vm` を実行する。
- **スポットの VM が回収された:** VM は終了し、作業領域の EFS は残る。終了のイベントで、その利用者のリフレッシュトークンは失効する（C37）。開発者が `SiteUrl` を開き直すと、新しい VM が起動する。オンデマンドにするときは `-c gekko:spot=false` を付ける。
- **中継を調べる:** 中継には SSM で入れる。ASG の名前は `gekko18-relay` である。起動処理の出力は、EC2 のコンソール出力でも見られる（最後に `gekko relay ready`）。nginx の用意ができずに 10 分たつと、ASG が中継を終了して替える。起動の画面から進まないときは、その利用者の VM が Cloud Map に登録されているか（`aws servicediscovery discover-instances --namespace-name vm.gekko18.internal --service-name <利用者>`）と、VM の起動処理が終わったかを見る。
- **`cdk.context.json`:** 合成のときにプレフィックスリストを引くため、認証情報が要る。結果は `cdk.context.json` に入り、アカウント ID を含むので Git に入れない。
