# claude.ai から頼むだけで、本人の VM を起動できることを確かめた PoC

**この文書の読み手:** AWS CDK を使え、gekko_18 の段階 1 を知っている技術者。claude.ai を開発環境の入口にできるかの結果を読み、同じ PoC を作り、消す。

## 要旨
- **結果:** claude.ai で「環境を準備して」と頼むと、サインインした本人の VM が 1 台だけ起動し、カードに状態が出た。
- **認証:** コネクタには URL だけを入れればよい。claude.ai は Client ID Metadata Document（CIMD）で Cognito につながる。
- **まだつながらないもの:** VM は空の EC2 で、code-server、中継、Gateway にはつながらない。機密のコードは置かない。

## 1. 公開する Lambda には、EC2 の権限を持たせない
1. claude.ai が、Cognito のアクセストークンを付けて MCP の Lambda（Web function）を呼ぶ。
2. MCP の Lambda が、トークンの署名、期限、scope を検証し、利用者の `sub` を取り出す。
3. 起動の Lambda が、`Owner` タグが `sub` と同じ VM を探し、なければ起動する。EC2 の権限は、この Lambda だけが持つ。

| ツール | 呼べる人 | すること |
|---|---|---|
| `prepare_environment` | AI と画面 | 本人の VM がなければ起動する |
| `get_environment_status` | AI と画面 | 状態と、自動終了の予定を返す |
| `terminate_environment` | 画面だけ | 本人の VM を終了する |

どのツールも引数を持たないので、会話の内容で他人の VM を指せない。VM は、受信、送信、インスタンスロールを持たず、起動の 60 分後に自分で終了する。

## 2. リソースサーバーの名前を MCP の URL にしないと、サインインできない
claude.ai は、認可の要求に `resource`（MCP の URL）を付ける。Cognito は、scope がその URL と同じ名前のリソースサーバーに属していないと、`invalid_target` で拒否する。そのため、リソースサーバーの識別子を `https://<ホスト>/mcp` に、scope を `https://<ホスト>/mcp/manage` にした。 <!-- check-docs: 残す ホストは環境ごとに変わる -->

CIMD ポリシーでは、claude.ai の文書（`https://claude.ai/oauth/mcp-oauth-client-metadata`）だけを許す。claude.ai がこの URL を変えると、サインインできなくなる。

## 3. 作り方
前提は、Node.js 24 以上、AWS CLI v2、東京リージョンへの管理者相当の認証情報、CDK の bootstrap、デフォルト VPC である。

```sh
cd entry-poc
npm ci
npm test                  # 一式を作り、手元の試験を行う
npm run deploy
POOL=$(aws cloudformation describe-stacks --region ap-northeast-1 --stack-name Gekko18Entry \
  --query "Stacks[0].Outputs[?OutputKey=='UserPoolId'].OutputValue" --output text)
aws cognito-idp admin-create-user --region ap-northeast-1 --user-pool-id "$POOL" --username dev-a --message-action SUPPRESS
scripts/set-password.sh   # dev-a のパスワードを入力する
```

claude.ai のカスタムコネクタに、出力の `ConnectorUrl` を入れて接続し、`dev-a` でサインインする。クライアント ID は入れない。

## 4. 消し方
VM はスタックの外にあるので、先に終了する。カードのボタンを使うか、自動終了を待つ。VM が残っていると、セキュリティグループを消せず、スタックの削除が失敗する（推定）。

```sh
aws ec2 describe-instances --region ap-northeast-1 --query 'Reservations[].Instances[].InstanceId' \
  --filters Name=tag:project,Values=gekko18-entry Name=instance-state-name,Values=pending,running,shutting-down
npx cdk destroy Gekko18Entry   # 上の結果が空になってから
for g in $(aws logs describe-log-groups --region ap-northeast-1 \
    --query "logGroups[?contains(logGroupName,'Gekko18Entry')].logGroupName" --output text); do
  aws logs delete-log-group --region ap-northeast-1 --log-group-name "$g"
done
```

- **CIMD ポリシーの削除が失敗したとき:** `Only one request to update this CIMD policy can be processed at a time` と出たら、`cdk destroy` をもう一度実行する。試したときは、2 回目で消えた。
- **ロググループ:** スタックを消した後も、空のロググループが残る。最後の繰り返しで消す。

claude.ai のコネクタは、設定の画面から手で外す。

## 5. 確かめた 7 件は、すべて通った
| ID | 確かめたこと | 結果 |
|---|---|---|
| E1 | トークンなし、でたらめなトークンで MCP を呼ぶ | どちらも 401 |
| E2 | 許していない CIMD の URL でサインインする | Cognito が拒否した |
| E3 | コネクタに URL だけを入れて接続する | サインインでき、トークンの `client_id` は claude.ai の文書の URL だった |
| E4 | 「環境を準備して」と頼む | 本人の `sub` のタグが付いた VM が起動し、約 3 秒で実行中になった |
| E5 | もう一度頼む | 2 台目は起動しなかった |
| E6 | カードの終了ボタンを押す | 約 22 秒で VM がなくなった |
| E7 | 別の `sub` で、状態と終了を試す | VM は見えず、消せなかった（架空の `sub` 2 つで、起動の Lambda を直接呼んだ） |

E3〜E6 は、Lambda のログと EC2 の状態でも確かめた。E6 では、終了のツールに画面専用の印が付くことを手元の試験で確かめた。claude.ai が AI に見せるツールの一覧は、直接は見ていない。

## 6. 次に決めること
- **起動の待ち:** 空の VM は数秒で起動するが、段階 1 の VM は使えるまでに約 9 分かかる（[段階 1 の結果](../step1/docs/poc-results.md) の C46）。実際の環境につなぐ前に、道具を入れた固定の AMI が要る。
- **コネクタの再接続:** 段階 1 は、VM の終了時に利用者のトークンをすべて失効させる。同じユーザープールを使うと、claude.ai の接続も切れる見込みである（推定）。失効のしかたを変えるか、再接続を受け入れるかを決める。
- **古いカード:** 会話に古いカードが残り、終了した VM を「動いています」と見せることがある（推定）。ボタンを押しても、本人の今の VM にしか効かない。
