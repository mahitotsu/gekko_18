# PoC 環境の IaC（infra）

**この文書の読み手:** AWS CDK と AWS CLI を使える開発者で、[PoC の検証計画](../docs/poc-plan.md) のケースを試すために、東京リージョンに PoC 環境を作り、消す人。構成の理由は [設計書](../docs/blueprint.md) にあり、ここには手順と、PoC で設計書から外した点だけを書く。

**注意:** このコードと本文は、Box と interface endpoint を使っていた初版（[archive](../../archive/infra/README.md)）を写したものである。段階 1 の設計書に合わせた修正（Box を外す、Elastic IP、セキュリティグループ、Gateway の SourceIp）は、まだしていない。

## 要旨
- **作るもの:** VPC、Cognito、Lambda、2 つの AgentCore Gateway、開発者ごとの VM を、5 種類のスタックで作る（[1. 構成](#1-スタックは-5-種類でdevenv-は開発者ごとに-1-つできる)）。
- **作り方:** Network を先にデプロイし、ソフトを S3 に上げてから、残りをデプロイする。最後に検証用の利用者を作る（[2. 作る](#2-network-を先に作りソフトを上げてから残りを作る)）。
- **費用:** 時間で課金される資源は、1 時間あたり約 0.10 ドル（推定）で、半分以上が interface endpoint。使わない日はスタックを消す（[4. 費用](#4-時間で課金される額の大半は-interface-endpoint)）。
- **設計書との違い:** 検証を安く速く回すため、MFA と一部の endpoint を省き、モデルを Haiku にした（[5. 設計書から外した点](#5-設計書から外した点)）。

## 1. スタックは 5 種類で、DevEnv は開発者ごとに 1 つできる
デプロイの順は、表の上から下である。利用者の一覧は `cdk.json` の `gekko:users`（既定は `dev-a,dev-b`）で、DevEnv は利用者ごとに 1 つできる。

| スタック | 主な中身 |
|---|---|
| Gekko18Network | VPC（1 AZ、分離サブネット）、VPC endpoint、DNS Firewall、ソフト置き場の S3、EFS と利用者ごとのアクセスポイント、VM のロール |
| Gekko18Identity | Cognito のユーザープール、Managed Login のドメイン、リソースサーバー、トークン交換用と M2M 用のクライアント |
| Gekko18Tools | whoami（MCP サーバー）、要求インターセプター、同意の戻り先（GitHub を使うときだけ）の Lambda |
| Gekko18Gateway | 推論用と MCP 用の Gateway、ターゲット、フォールバックのルール、レート制限、Cedar のポリシー、資格情報の provider |
| Gekko18Dev-dev-a、Gekko18Dev-dev-b | VM、CloudFront（VPC origin）、利用者の web クライアント、VM が読む設定（SSM パラメーター） |

VM の中のファイルは `vm/` にあり、Network のデプロイで S3 の `vm/` に上がる。VM は起動時に `vm/bootstrap.sh` を動かし、S3 の `artifacts/` からソフトを入れる。

## 2. Network を先に作り、ソフトを上げてから残りを作る
前提は次のとおり。
- Node.js 22 以上と npm、AWS CLI v2、Linux x86_64 の手元（Box と Claude Code を、VM と同じ種類のバイナリで取るため）。
- 東京リージョンへの管理者相当の資格情報。
- Bedrock で、`cdk.json` の `gekko:primaryModel` と `gekko:fallbackModel` が呼べること（[6. つまずきやすい点](#6-つまずきやすい点)）。

```sh
cd infra
npm ci
npx cdk bootstrap                        # そのアカウントとリージョンで初めて使うときだけ
npm run build && npm run synth           # 型の検査と合成（cdk-nag の検査も走る）
npx cdk deploy Gekko18Network
scripts/stage-artifacts.sh               # ソフトを取り、S3 の artifacts/ に上げる
npx cdk deploy --all
scripts/create-test-users.sh             # dev-a と dev-b を作る
```

期待する結果は次のとおり。
- `cdk deploy --all` の出力に、利用者ごとの `SiteUrl` と、Gateway の `InferenceUrl` と `McpUrl` が出る。
- `create-test-users.sh` が利用者ごとに「作った」と出す。パスワードは Secrets Manager の `gekko18/<利用者>/password` にあり、画面には出ない。
- VM の起動処理は、デプロイの後に 10 分ほどかかる。ログは VM の `/var/log/gekko-bootstrap.log` にあり、最後の行が `gekko bootstrap done` になる。

## 3. 動いていることを、ケースの前に確かめる
VM には SSM のセッションで入る。鍵と SSH は使わない。

```sh
aws ssm start-session --target <InstanceId>
sudo -u dev sudo -n true                 # 失敗する（dev に sudo はない）
sudo -u dev cat /etc/tokenproxy/tokens.json   # 失敗する（トークンは tokenproxy だけが読める）
```

ブラウザでは、次を確かめる。
1. A の `SiteUrl` を開き、dev-a でサインインすると、code-server が開く。
2. 同じブラウザで B の `SiteUrl` を開くと、「この VM の所有者ではありません。」と出る。
3. code-server の端末で `ai` を実行すると、Box の中で Claude Code が起動し、質問に 1 回答える。
4. Claude Code の `/mcp` で、`gekko` のツールに `whoami-obo___whoami` などが出る。`whoami-obo___whoami` を呼ぶと、応答の `claims.sub` に dev-a の `sub` が入る。

推論用 Gateway が受け付けるモデル ID は、VM の上で `curl -s localhost:4259/v1/models` を実行して確かめる。トークンの代理が、Gateway の `/inference/v1/models` に中継する。一覧が返らないときは、ルールの `gekko:primaryModel` が使われる。

## 4. 時間で課金される額の大半は interface endpoint
次の表は、2026-12-16 に Pricing API とスポット価格の履歴で引いた、東京の単価からの推定である。使った分だけ課金される資源は含めない（Gateway の呼び出し、Bedrock、CloudFront、EFS、Lambda、DNS Firewall の問い合わせ）。

| 資源 | 数 | 1 時間あたり（推定） |
|---|---|---|
| EC2 t3a.small（スポット） | 2 | 0.019 ドル（変動する） |
| interface endpoint | 5 | 0.070 ドル |
| EBS gp3 30 GB | 2 | 0.008 ドル |
| 合計 | | 約 0.10 ドル（1 日約 2.3 ドル） |

ほかに、Secrets Manager のシークレット（約 6 個）が、1 個あたり月 0.40 ドルかかる。VM は 1 回限りのスポットなので、止められない。費用を止めるには、スタックを消す。

消すときは、次を実行する。S3 と EFS と Cognito は、スタックと一緒に中身ごと消える。

```sh
npx cdk destroy --all
for u in dev-a dev-b; do
  aws secretsmanager delete-secret --region ap-northeast-1 --secret-id gekko18/$u/password --force-delete-without-recovery
done
```

## 5. 設計書から外した点
PoC では、トークンが発行され、経路が通ることの確認を優先し、費用と試行の手間を減らした。本番の前に、設計書の形に戻す。

| 点 | PoC | 設計書 |
|---|---|---|
| Cognito の MFA | なし | TOTP で必須 |
| 推論のモデル | Claude Haiku 4.5（主は `jp.` の推論プロファイル、予備は `global.`） | 用途で選ぶ |
| パッケージとイメージの取得 | CodeArtifact と ECR の endpoint を置かない。ソフトは S3 から入れ、試験用のイメージは `docker load` で入れる | CodeArtifact と ECR（4-5） |
| CloudWatch Logs の endpoint | 置かない。VM のログは VM の中に残る | 置く（4-5） |
| S3 のゲートウェイ型 endpoint | ポリシーで行き先のバケットを限らない | 限る |
| AZ | 1 つ | 複数 |

## 6. つまずきやすい点
- **ケースのための設定の切り替え:** C6 はアクセストークンの有効期間を 5 分にして確かめる（`-c gekko:accessTokenMinutes=5`）。C10 は、止める利用者の `sub` を `-c gekko:blockedSub=<sub>` で渡す。どちらも `npx cdk deploy --all` で反映する。
- **GitHub（3LO）を使うとき:** GitHub の OAuth アプリを作り、`client_id` と `client_secret` を JSON で持つシークレットを Secrets Manager に置く。その名前を `gekko:githubSecretName` に入れてデプロイし、出力 `GithubCallbackUrl` を OAuth アプリのコールバック URL に登録する。
- **モデルを呼べない:** `AccessDenied` が出るときは、Bedrock のモデルアクセスと、アカウントで使えるモデルを確かめる。Claude Haiku 5.5 は、このアカウントでは使えなかった（2026-12-16）。
- **VM の起動処理が止まる:** `artifacts/` にソフトがないと、`bootstrap.sh` は 10 分待って失敗する。`stage-artifacts.sh` を実行してから、VM の中で `sudo bash /var/lib/cloud/instance/scripts/part-001` を実行し、起動処理をやり直す。
- **スポットの VM が回収された:** VM は終了し、作業領域の EFS は残る。その利用者の DevEnv スタックを `npx cdk destroy Gekko18Dev-<利用者>` で消し、`npx cdk deploy Gekko18Dev-<利用者>` で作り直す。CloudFront の URL は変わる。オンデマンドにするときは `-c gekko:spot=false` を付ける。
- **`cdk.context.json`:** 合成のときにプレフィックスリストを引くため、資格情報が要る。結果は `cdk.context.json` に入り、アカウント ID を含むので Git に入れない。
