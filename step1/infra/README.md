# PoC 環境の IaC（infra）

**この文書の読み手:** AWS CDK と AWS CLI を使える開発者で、[段階 1 の検証計画](../docs/poc-plan.md) のケースを試すために、東京リージョンに PoC 環境を作り、消す人。構成の理由は [段階 1 の設計書](../docs/blueprint.md) にあり、ここには手順と、PoC で設計書から外した点だけを書く。

## 要旨
- **作るもの:** 7 種類のスタックで、VPC、共通の入口、Cognito、2 つの AgentCore Gateway、開発者ごとの VM を作る（[1. 構成](#1-スタックは-7-種類でdevenv-は開発者ごとに-1-つできる)）。
- **作り方:** Network と Identity を先に作り、利用者を作ってから、ソフトを上げて残りを作る。VM は、利用者を作るときに記録した `sub` を待つ（[2. 作る](#2-利用者を先に作り所有者の-sub-を記録してから-vm-を作る)）。
- **費用:** 時間で課金される資源は、1 時間あたり約 0.05 ドル（推定）。使わない日はスタックを消す（[4. 費用](#4-時間で課金されるのは-vm中継vm-の公開-ipebs-だけ)）。
- **設計書との違い:** 検証を安く速く回すため、MFA を省き、モデルを Haiku にし、VM の起動を CDK で行う（[5. 設計書から外した点](#5-設計書から外した点)）。

## 1. スタックは 7 種類で、DevEnv は開発者ごとに 1 つできる
デプロイの順は、表の上から下である（Front は Network の後、DevEnv より前ならよい）。入口のドメインは `cdk.json` の `gekko:domain` と `gekko:hostedZone` で、開発者の URL は `https://<利用者>.<domain>` になる。利用者の一覧は `cdk.json` の `gekko:users`（デフォルトは `dev-a,dev-b`）で、DevEnv は利用者ごとに 1 つできる。

| スタック | 主な中身 |
|---|---|
| Gekko18Network | VPC（1 AZ、パブリックサブネット、S3 のゲートウェイ型の VPC エンドポイント）、VPC Flow Logs と DNS のクエリログ、中継のセキュリティグループ、DNS Firewall、ソフト置き場の S3、EFS と利用者ごとのアクセスポイント、VM のロール |
| Gekko18Cert | 入口の証明書（`*.gekko18.mahitotsu.com`）。CloudFront の証明書は us-east-1 に置くので、このスタックだけ us-east-1 |
| Gekko18Front | 全員に共通の入口。CloudFront 1 つ（代替ドメイン `*.<domain>`）、VPC オリジンにした中継の nginx（t4g.nano、公開 IP なし）、公開ゾーンのワイルドカードのレコード、Cloud Map の名前空間、VM を Cloud Map に登録する Lambda |
| Gekko18Identity | Cognito のユーザープール、Managed Login のドメイン、リソースサーバー、トークン交換用と M2M 用のクライアント、終了時の失効（EventBridge と Lambda） |
| Gekko18Tools | whoami（MCP サーバー）と、リクエストインターセプターの Lambda |
| Gekko18Gateway | 推論用と MCP 用の Gateway、ターゲット（whoami、AWS MCP Server、GitHub）、フォールバックのルール、レート制限、Cedar のポリシー、リソースポリシー（自分の Cognito が発行し、scope `gateway/invoke` を持つトークンだけを受ける）、credential provider、Consent portal（GitHub を使うときだけ） |
| Gekko18Dev-dev-a、Gekko18Dev-dev-b | VM（起動時に公開 IP を自動で割り当てる）、利用者の web クライアント、VM が読む設定（SSM パラメーター）。VM を作り直しても、入口（Front）は変わらない |

VM の中のファイルは `vm/` にあり、Network のデプロイで S3 の `vm/` に上がる。VM は起動時に `vm/bootstrap.sh` を動かし、S3 の `artifacts/` からソフトを入れる。

## 2. 利用者を先に作り、所有者の `sub` を記録してから VM を作る
前提は次のとおり。
- Node.js 22 以上と npm、AWS CLI v2、Linux x86_64 の手元（Claude Code を、VM と同じ種類のバイナリで取るため）。
- 東京リージョンへの管理者相当の認証情報。
- Bedrock で、`cdk.json` の `gekko:primaryModel` と `gekko:fallbackModel` が呼べること（[7. つまずきやすい点](#7-つまずきやすい点)）。
- GitHub（3LO）を使うなら、credential provider を先に作る（[6. ケースを試すときの設定](#6-ケースを試すときの設定)）。`cdk.json` の `gekko:githubProvider` は `gekko18-github` を指すので、provider がないまま `--all` でデプロイすると失敗する（推定）。使わないなら、`synth`、`deploy`、`destroy` に `-c gekko:githubProvider=` を付けて空にする。

```sh
cd step1/infra
npm ci
npx cdk bootstrap                        # そのアカウントとリージョンで初めて使うときだけ
npm run build && npm run synth           # 型の検査と合成（cdk-nag の検査も走る）
npx cdk deploy Gekko18Network Gekko18Identity
scripts/create-test-users.sh --set-password   # dev-a と dev-b を作り、パスワードを入力し、sub を SSM に書く
scripts/stage-artifacts.sh               # ソフトを取り、S3 の artifacts/ に上げる
npx cdk deploy --all
```

利用者を先に作るのは、VM の所有者の照合と終了時の失効が、利用者の `sub` を使うからである（設計書 4-2、5 章）。`sub` は利用者を作るまで決まらないので、`create-test-users.sh` が SSM の `/gekko18/<利用者>/owner-sub` に書く。VM は起動時に、この値を最長 45 分待つ。

期待する結果は次のとおり。
- `create-test-users.sh` が、利用者ごとに「作った」「パスワードを設定した」「sub を書いた」と出す。パスワードは Cognito だけが持ち、ほかには保存しない。`--set-password` は入力を求めるので、検証の担当者が自分の端末で実行する。パスワードを変えるときも、同じように実行する。
- `cdk deploy --all` の出力に、利用者ごとの `SiteUrl`（`https://<利用者>.<domain>`）と、Gateway の `InferenceGatewayUrl` と `McpGatewayUrl` が出る。DevEnv のデプロイは CloudFront を作らないので、数分で終わる。
- VM が起動すると、Front の Lambda が Cloud Map の `<利用者>.vm.gekko18.internal` に登録し、中継がその VM に渡せるようになる。VM の起動処理は、デプロイの後に 10 分ほどかかる。ログは VM の `/var/log/gekko-bootstrap.log` にあり、最後の行が `gekko bootstrap done` になる。

## 3. 動いていることを、ケースの前に確かめる
VM には SSM のセッションで入る。鍵と SSH は使わない。

```sh
aws ssm start-session --target <InstanceId>
sudo -u dev sudo -n true                       # 失敗する（dev に sudo はない）
sudo -u dev cat /etc/tokenproxy/client.json    # 失敗する（root と tokenproxy だけが読める）
sudo -u dev curl -s -o /dev/null -w '%{http_code}\n' -X POST localhost:4259/v1/messages   # サインインの前は 503
```

ブラウザでは、次を確かめる。
1. A の `SiteUrl` を開き、dev-a でサインインすると、code-server が開く。
2. 同じブラウザで B の `SiteUrl` を開くと、「この VM の所有者ではありません。」と出る（C19）。
3. code-server の端末で `claude` を実行すると、Claude Code が起動し、質問に 1 回答える（C2）。
4. Claude Code の `/mcp` で、`gekko` のツールに `whoami-obo___whoami` と `aws___aws___list_regions` などが出る。`whoami-obo___whoami` を呼ぶと、応答の `claims.sub` に dev-a の `sub` が入る（C12）。

推論用 Gateway が受け付けるモデル ID は、VM の上で `curl -s localhost:4259/v1/models` を実行して確かめる。トークンプロキシが、Gateway の `/inference/v1/models` に中継する。一覧が返らないときは、ルールの `gekko:primaryModel` が使われる。

## 4. 時間で課金されるのは VM、中継、VM の公開 IP、EBS だけ
次の表は推定である。EC2 と EBS は、2026-12-16 に Pricing API とスポット価格の履歴で引いた東京の単価から出した。中継の t4g.nano と Cloud Map は、2026-12-17 に Pricing API で引いた。VM の公開 IP は、パブリック IPv4 の公開単価（1 個 1 時間 0.005 ドル）から出した。VM を終了すると、公開 IP の料金もなくなる。使った分だけ課金される資源は含めない（Gateway の呼び出し、Bedrock、CloudFront、EFS、Lambda、DNS Firewall の問い合わせ）。VPC Flow Logs、DNS のクエリログ、CloudWatch のメトリクスも含めない。

| 資源 | 数 | 1 時間あたり（推定） |
|---|---|---|
| EC2 t3a.small（スポット） | 2 | 0.019 ドル（変動する） |
| VM の公開 IP（パブリック IPv4） | 2 | 0.010 ドル |
| EBS gp3 30 GB | 2 | 0.008 ドル |
| 中継の EC2 t4g.nano（オンデマンド）と EBS 8 GB | 1 | 0.007 ドル |
| 合計 | | 約 0.05 ドル（1 日約 1.1 ドル） |

ほかに、AgentCore Identity が、credential provider ごとのシークレットを Secrets Manager に作る（4 個）。単価どおりなら 1 個あたり月 0.40 ドルだが、課金されるかは確かめていない。Cloud Map は、名前空間のホストゾーンが月 0.50 ドル、登録した VM が 1 台あたり月 0.10 ドルかかる。VM は 1 回限りのスポットなので、止められない。費用を止めるには、スタックを消す。

消すときは、次を実行する。S3、EFS、Cognito と、CDK が作ったロググループは、スタックと一緒に中身ごと消える。CloudFormation の管理外のものは、手で消す。
- Cloud Map のサービス: 登録の Lambda が利用者ごとに作る。残っていると名前空間を消せないので、VM を消した後、Front を消す前に消す。
- SSM のパラメーター: `create-test-users.sh` が書いた `owner-sub`。
- GitHub の credential provider: `gekko18-github`。消すと、Client secret も消える。GitHub の OAuth アプリも、使わないなら GitHub で消す。
- Lambda のロググループ: CDK の補助の Lambda などが自動で作る `/aws/lambda/Gekko18*`。保存期間がないので、消すまで残る。

```sh
npx cdk destroy Gekko18Dev-dev-a Gekko18Dev-dev-b
NS=$(aws cloudformation describe-stacks --region ap-northeast-1 --stack-name Gekko18Front \
  --query "Stacks[0].Outputs[?OutputKey=='VmNamespaceId'].OutputValue" --output text)
for s in $(aws servicediscovery list-services --region ap-northeast-1 \
    --filters Name=NAMESPACE_ID,Values=$NS,Condition=EQ --query 'Services[].Id' --output text); do
  for i in $(aws servicediscovery list-instances --region ap-northeast-1 --service-id $s --query 'Instances[].Id' --output text); do
    aws servicediscovery deregister-instance --region ap-northeast-1 --service-id $s --instance-id $i
  done
  sleep 30   # 登録の削除は非同期
  aws servicediscovery delete-service --region ap-northeast-1 --id $s
done
npx cdk destroy --all
for u in dev-a dev-b; do
  aws ssm delete-parameter --region ap-northeast-1 --name /gekko18/$u/owner-sub
done
aws bedrock-agentcore-control delete-oauth2-credential-provider --region ap-northeast-1 --name gekko18-github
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
| VM の起動 | CDK のスタックで作って消す | 起動の Lambda が、サインインで起動する（4-3） |
| VM の上限時間 | なし。無操作と code-server の停止だけで終了する | EventBridge Scheduler で終了する（4-3） |
| VM のイメージ | 最新の Amazon Linux 2023。起動のたびにソフトを入れるので、使えるまで約 10 分かかる | 固定の AMI（4-3） |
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

- **C47（VM の外から呼ぶ）:** 利用者の web クライアントの戻り先に `http://localhost:8765/callback` を一時的に足す。検証の担当者が、自分の端末で `scripts/call-gateway-from-outside.py <利用者>` を実行し、表示された URL でサインインする。スクリプトは、トークンを表示せずに両方の Gateway を呼び、状態コードだけを出す。終わったら、戻り先を外す。
- **GitHub（3LO）を使うとき:** GitHub の OAuth アプリを作る。AgentCore Identity のコンソールの Outbound Auth で、GitHub の OAuth client（credential provider）を作る。Client ID と Client secret は、そこで入れる。表示される callback URL を、OAuth アプリのコールバック URL に登録する。provider の名前を `gekko:githubProvider` に入れてデプロイすると、GitHub のターゲットと Consent portal ができる。CDK は provider を作らないので、Client secret はテンプレートにもデプロイにも出てこない。開発者は、出力 `ConsentPortalUrl` で前もって同意する（C14）。
  - 組織がサードパーティのアクセスを制限しているか確かめる。制限しているときは、組織の Settings → Third-party Access → OAuth app policy で、OAuth アプリを承認する。承認がないと、組織のリポジトリへの操作は 403 になる。
  - PR の作成には、スコープ `repo` が要る（`gateway-stack.ts` で指定済み）。`repo` は非公開のリポジトリにも及ぶ。
  - 書き込むツールを許すリポジトリは、`gekko:githubRepos` に `owner/repo` で並べる。大文字と小文字も区別する（C52）。空なら、書き込むツールは使えない。
  - 使う GitHub のツールは `gekko:githubTools` で選ぶ。ツールを足すときは、`gateway-stack.ts` の `githubSchemas` に引数を書く。
  - 開発者は、git push 用の fine-grained PAT（対象のリポジトリだけ、Contents の読み書きだけ。Administration は与えない）を、端末で `~/.git-credentials` に置く。AI の会話に PAT を渡さない（C25）。
- **利用の可視化（C48）:** VM の CloudWatch agent が、Claude Code のメトリクスを `127.0.0.1:4318` で受けて送る。CloudWatch のコンソールの GenAI Observability → Coding Agent Insights で見る。届かないときは、VM の `/opt/aws/amazon-cloudwatch-agent/logs/amazon-cloudwatch-agent.log` を見る。起動のときに出る `ec2:DescribeTags` の拒否は、権限を絞っているためで、害はない。
- **記録から異常を拾う（C33）:** `scripts/find-anomalies.py <開始> <終了>` を実行する。拒否の多発、DNS Firewall が止めた名前、名前を引いていない宛先が出る。Flow Logs は届くまで 10 分ほどかかる。

## 7. つまずきやすい点
- **AWS MCP Server の署名:** Gateway は実行ロールで SigV4 署名する。署名のサービス名は `aws-mcp` で通った（C39）。文書には書かれていない。ターゲットの作成やツールの同期が署名の誤りで失敗したら、`-c gekko:awsMcpService=<名前>` で変えてデプロイし直す。
- **Consent portal の callback:** ポータルの URL は、ポータルを作るまで決まらない。そこで、ポータル用の Cognito のアプリクライアントへの callback の登録は、カスタムリソース（`gateway-stack.ts` の `PortalCallback2`）が後から行う。このクライアントを CloudFormation で変えると、callback が仮の値に戻る。そのときは、カスタムリソースの ID を変えてデプロイし、作り直す。
- **モデルを呼べない:** `AccessDenied` が出るときは、Bedrock のモデルアクセスと、アカウントで使えるモデルを確かめる。Claude Haiku 5.5 は、このアカウントでは使えなかった（2026-12-16）。
- **VM の起動処理が止まる:** `owner-sub` か `artifacts/` のソフトがないと、`bootstrap.sh` は待ったあとで失敗する。`create-test-users.sh` か `stage-artifacts.sh` を実行してから、VM の中で `sudo bash /var/lib/cloud/instance/scripts/part-001` を実行し、起動処理をやり直す。
- **`cdk deploy --all` で中継が作り直される:** Amazon Linux の新しい AMI が出ると、中継の作り直しと CloudFront の更新が差分に入る。VM だけを作り直すときは、`npx cdk deploy Gekko18Dev-<利用者> --exclusively` で、ほかのスタックを除く。
- **トークンプロキシを再起動した:** トークンはメモリーにだけあるので、消える。開発者がブラウザでサインインし直すまで、Claude Code は 503 を受ける（C45）。
- **ブラウザを閉じた:** code-server への接続がなくなってから 30 分（`gekko:idleTimeoutMinutes`）で、code-server が終了し、VM も終了する。数え始めは code-server の起動時からなので、デプロイの後もこの時間内に `SiteUrl` を開く。タブを開いている間は終了しないので、AI に長い作業を任せるときはタブを閉じない。
- **code-server が止まった:** VM は自分で終了する。端末の Claude Code も一緒に止まるので、残す理由がないためである。VM の中で再起動（`reboot`）しても終了する。調べるために残したいときは、先に `sudo touch /etc/gekko/keep-vm` を実行する。作り直しは、次の項目の手順と同じである。
- **スポットの VM が回収された:** VM は終了し、作業領域の EFS は残る。終了のイベントで、その利用者のリフレッシュトークンは失効する（C37）。その利用者の DevEnv スタックを `npx cdk destroy Gekko18Dev-<利用者>` で消し、`npx cdk deploy Gekko18Dev-<利用者>` で作り直す。URL は変わらず、新しい VM は起動すると Cloud Map に登録される（C46）。オンデマンドにするときは `-c gekko:spot=false` を付ける。
- **中継を調べる:** 中継は公開 IP を持たず、SSM で入れない。起動処理の出力は、EC2 のコンソール出力で見る（最後に `gekko relay ready`）。開いても 502 なら、その利用者の VM が Cloud Map に登録されているか（`aws servicediscovery discover-instances --namespace-name vm.gekko18.internal --service-name <利用者>`）と、VM の起動処理が終わったかを見る。
- **`cdk.context.json`:** 合成のときにプレフィックスリストを引くため、認証情報が要る。結果は `cdk.context.json` に入り、アカウント ID を含むので Git に入れない。
