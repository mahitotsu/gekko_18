# 段階 1 の設計書: 秘密を AI から隠し、Gateway を通る呼び出しでは AI がほかの利用者を名乗れないようにする

**この文書の読み手:** この開発環境を設計・承認するクラウドとセキュリティの技術者。AWS の基本（VPC、IAM、EC2）は知っていて、AgentCore は詳しくない人を想定する。段階 1 の構成、判断の理由と退けた案、防げないことを書く。手順書ではない。段階をまたぐ原則は [統制の原則](../../docs/principles.md) に、PoC で確かめることは [段階 1 の検証計画](poc-plan.md) に、確かめた結果は [段階 1 の PoC の結果](poc-results.md) に書く。C1 などの記号は、検証計画のケースを指す。

この文書の「中継」は、段階 3 からは reverse proxy と呼ぶ。

## 要旨
- **範囲:** 統制に使う層は、EC2、Gateway と Identity、ネットワーク、VM の中の OS ユーザーの分離だけである。VM の中で AI のファイルや宛先を絞る仕組みは使わない。
- **柱 1、秘密を AI から隠す:** 上流の認証情報は Gateway と Identity にだけ置く。Gateway 用のトークンは、開発者と別の OS ユーザーで動くトークンプロキシだけが持つ。
- **柱 2、Gateway を通る呼び出しに ID を届ける:** 開発者の ID を OBO、3LO、2LO で MCP サーバーまで届ける。Gateway を通る呼び出しでは、AI はほかの利用者を名乗れない。AI が開発者として動くことと、Gateway を通らない経路（git の認証情報、IMDS）は、この柱の外にある（4-8）。
- **外への通信:** VM は、起動時に自動で割り当てる公開 IP でインターネットに出る。セキュリティグループはプロトコルとポートだけで絞る。
- **防げないこと:** 任意の宛先への HTTPS、組織の外への push、AI による git の認証情報の読み取りなどは防げない。理由と、本来担う層は 6 章に書く。

## 1. 背景と範囲
AI エージェント（Claude Code など）は、プロンプトインジェクションで、秘密の持ち出しや破壊的なコマンドなどの意図しない操作をしうる。段階 1 は、外側の層（Gateway、Identity、ネットワーク、OS のユーザー）だけで、どこまで統制できるかを確かめる。各層には本来の役割だけを持たせ、役割の外のことは「防げない」と書く（[統制の原則](../../docs/principles.md) の 3 章）。CI/CD、リポジトリの権限設計、AI の出力の品質は範囲外とする。

### 1-1. 脅威モデル
AI は信頼しない。開発者本人は信頼する。AI は開発者と同じ VM で、同じ OS のユーザーで動く。

| 脅威 | 守る対象 | 段階 1 で止める層 |
|---|---|---|
| 認証情報を読んで外へ送る | モデルや外部 API の鍵、Gateway 用トークン | 上流の秘密は VM に置かない。Gateway 用トークンは別ユーザーのトークンプロキシだけが持つ（4-11） |
| 許可外の宛先へデータを送る | ソースコード、社内データ | 防げない（6 章） |
| ほかの利用者を名乗って下流のツールを呼ぶ | MCP サーバーの認可と監査 | Gateway の署名の検証と、Gateway が作る ID。Gateway を通る呼び出しだけに効く（4-8） |
| 許可外のツールや破壊的な操作を呼ぶ | 外部サービス、リポジトリ | Gateway の Cedar ポリシー。Gateway を通る呼び出しだけに効く |
| 盗んだトークンを VM の外で使う | Gateway 経由の権限 | 止めない（9 章）。本来は、Gateway を VPC エンドポイントからだけ受ける（4-5） |
| ほかの開発者の環境へ横移動する | ほかの VM、EFS | セキュリティグループ、EFS のアクセスポイント、最小のインスタンスロール |

### 1-2. 統制の原則を、段階 1 では次のように当てはめる
[統制の原則](../../docs/principles.md) の 3 段は、段階 1 では次の中身になる。

| 段 | 段階 1 での中身 |
|---|---|
| 止める | 上流の認証情報と Gateway 用トークンを読ませない。許可外のモデルとツールを止める。ほかの開発者の VM と EFS に届かせない |
| 任せる | コードを書く、実行する、Docker を使う、git で clone と push をする、パッケージを取る |
| 記録して機械が見る | Gateway のログと spans、Policy の判定ログ、DNS のクエリログ、VPC Flow Logs（4-13） |

- **人のレビューの境目:** 変更の取り込み（デフォルトブランチの保護と人の merge）、書き込みのツールの許可（Cedar の変更）、上限の変更。本番のリソースには、インスタンスロールにも Gateway の実行ロールにも権限がないので届かない（4-3、4-8）。
- **調整できるもの:** MCP のツールの許可（Cedar）、レート制限、Claude Code が操作の前に求める承認。宛先は、見る層がないので調整できない（6 章）。

## 2. 目標と非目標
**目標:**
- G1: AI のプロセスから、上流の認証情報（モデルの鍵、MCP サーバーの先のトークン）を読めない。
- G2: AI からも、`dev` ユーザーのほかのプロセスからも、Gateway 用トークンを読めない。
- G3: Gateway を通る推論とツール呼び出しは、すべて利用者と結び付けて記録される。ツールはポリシーで許可されたものだけが通り、モデルは決めたものだけが使われる。
- G4: 利用者は Cognito の JWT で識別され、MCP サーバーまでその ID が届く。Gateway を通る呼び出しでは、AI はほかの利用者を名乗れず、届く ID を書き換えられない。
- G5: 開発者の手元と環境の間で、ファイルを移せない。クリップボードは含まない（4-2）。
- G6: VM は使う間だけ存在し、作業内容は EFS に残る。

**非目標:**
- 外への通信を宛先で限ること（6 章に、防げないと明示する）。
- 画面の撮影や書き写しによる持ち出し（規程と監査で扱う）。
- AI が書いたコードの正しさ（レビューと CI の役割）。
- 検知だけで統制すること（検知は任せる段を支える層で、止める段の代わりにはしない）。

## 3. 秘密と ID の発行を VM の外に置き、VM の中は OS のユーザーで分ける
AI がいる場所（開発者ごとの EC2）と、秘密と ID を作る場所（Cognito、Identity、Gateway）を分ける。VM にあるのは Gateway 用トークンだけで、それも開発者と別の OS ユーザーが持つ。AWS の EKS 向けの参照設計は Gateway を唯一の出口にして迂回を塞ぐ（S1）。段階 1 は迂回を塞ぐ層を持たないので、AI は Gateway を通らずに HTTPS で外へ出られる。

![段階 1 では、推論とツールは Gateway を通り、git とパッケージは Gateway を通らずに外へ出る](figures/architecture.svg)

| 層 | 本来の役割 | 段階 1 で止めること | 止めないこと |
|---|---|---|---|
| 1. Web 接続（CloudFront、中継の nginx、VM の nginx、code-server） | 入口での認証と、VM の所有者の照合 | 他人の VM への接続、手元とのファイル転送 | クリップボード |
| 2. ネットワーク（セキュリティグループ、DNS Firewall） | 受信、プロトコルとポート、DNS クエリの制限 | ほかの VM への接続、HTTPS 以外での送信、DNS を使った持ち出し | HTTPS の宛先 |
| 3. Gateway と Identity | 認可、認証情報の保管、ID の伝搬、記録 | 許可外のモデル・ツール・引数、上流の秘密の露出、使いすぎ | Gateway を通らない通信 |
| 4. VM の OS | ユーザーごとのファイルとプロセスの分離 | トークンの露出、sudo、管理者の設定の書き換え | `dev` ユーザーの権限でできること（AI も同じ権限を持つ） |

## 4. 構成要素
各要素の決定と根拠を書く。退けた案は 7 章にまとめる。記号（S1 など）は 12 章の出典を指す。

### 4-1. 利用者は Cognito だけで識別する
**決定:** 利用者の ID は Cognito ユーザープールだけで管理する。機能プランは、ID の伝搬で使うトークン交換の前提である Essentials 以上にする（S12）。MFA は本番で必須にし、PoC では使わない。

- **検証:** アクセストークンは、ユーザープールの JWKS で署名を検証できる（S9）。`sub` と `username` を、Cedar、レート制限、記録に使う。
- **トークンの構造:** scope には、どの API を呼べるかの大まかな境界だけを書く。何を許すかは Cedar に書き、トークンには書かない（S53、S54）。次の表に、運ぶものと使う場所を示す。

| 運ぶもの | クレーム | 中身 | 使う場所 |
|---|---|---|---|
| 発行元 | `iss` | このユーザープール | Gateway の Authorizer とリソースポリシー（4-5） |
| 宛先 | `scope` | `gateway/invoke` の 1 つ。OBO で呼ぶ下流ごとに 1 つ足す（今は `whoami/read`） | Authorizer とリソースポリシー。OBO の交換 |
| 誰か | `sub`、`username` | 利用者 | Cedar、レート制限、記録 |

- **scope を増やさない:** OBO で呼ぶ下流の scope は、read と write に分けず、サーバーごとに 1 つにする。Cognito のトークン交換は scope を絞ることしかできないので、下流の scope は元のトークンに要る（S12）。権限ごとに scope を作ると、組み合わせが増え、トークンも膨らむ。推論用と MCP 用の Gateway も分けない。同じトークンプロキシが同じトークンで呼ぶので、分けても盗まれたときの被害は減らない。
- **ロールは要件ができたら使う:** 利用者によって許すツールを変える要件ができたら、Cognito のグループ（`cognito:groups`）を Cedar で見る（S56、S57）。段階 1 には要件がないので、グループは作らない。承認者のロールは Gateway に作らない。Gateway は開発者と AI を見分けられず、承認者の AI も承認できてしまうからである。誰が承認できるかは、GitHub のブランチの保護と CODEOWNERS で決める。
- **失効:** JWT の検証は失効を確かめない（S10）。アクセストークンの有効期間は 5 分〜1 日で、デフォルトは 60 分である（S11）。持ち方と更新は 5 章に書く。

### 4-2. Web 接続は共通の CloudFront と中継の nginx で受け、開発者ごとのサブドメインで VM に振り分ける
**決定:** 入口は全員で共有する CloudFront 1 つと、その VPC オリジンにした中継の nginx（EC2 1 台）にする（S13）。開発者は `https://<利用者名>.<ドメイン>` を開き、中継は Host の先頭のラベルで、その開発者の VM に渡す。IDE は code-server（ブラウザで動く VS Code）にする。

- **一度だけ作る:** CloudFront と VPC オリジンは中継だけを指すので、VM を作り直しても変えない。VPC オリジンは特定のインスタンスを指し、作るたびに十数分かかるので、VM ごとに作ると VM の起動を待たせる。
- **サブドメインで分ける:** 代替ドメイン名とワイルドカードの証明書（`*.<ドメイン>`）で、1 つの CloudFront が全員のサブドメインを受ける（S50）。開発者ごとにオリジンが分かれるので、ブラウザの同一オリジンの制約で、Cookie と画面が開発者ごとに分かれる。
- **名前解決は 2 段にする:** ブラウザから中継までは公開 DNS で、中継から VM までは VPC の中の private DNS で引く。VM のプライベート IP は公開 DNS に出さない。

| 段 | 引く名前 | 置き場所 | 答え |
|---|---|---|---|
| ブラウザ → CloudFront | `<利用者名>.<ドメイン>` | Route 53 の公開ホストゾーン。ワイルドカードの alias レコード 1 つ | CloudFront。利用者を足してもレコードは増えない |
| 中継 → VM | `<利用者名>.<名前空間>` | Cloud Map の private DNS 名前空間。利用者ごとのサービス | VM のプライベート IP（A レコード、TTL 10 秒） |

![VM の管理が起動した VM を Cloud Map に登録し、中継はサブドメインの利用者名で VM のプライベート IP を引いて渡す](figures/name-resolution.svg)

- **VM の登録:** VM の管理が、EC2 の起動と終了のイベントで、所有者のタグの利用者名のサービスに登録し、外す（4-3）。利用者 1 人に VM は 1 台なので、登録のときに古い VM の登録を外す。VM の起動のしかたに依らず、タグだけでつながるので、VM を動的に割り当てる形でもそのまま使える。
- **中継の引き方:** 中継の nginx は、要求のたびに VPC の DNS（Route 53 Resolver）で引き、答えを 10 秒だけ使う。VM を作り直しても、中継の設定は変えない。名前空間の名前は DNS Firewall で許可する（4-5）。引けないとき（VM がないとき）は、起動の画面へ回す（4-3）。
- **中継は Gateway を呼ばない:** ブラウザの通信を VPC の中で VM へ渡すだけで、公開 IP を持たない。nginx は S3 のゲートウェイ型エンドポイントから入れる。WebSocket を通すので、Lambda と API Gateway では代われない（7 章）。
- **認証:** VM の入口の nginx が、サインイン（Cognito からリダイレクトされる callback を含む）とセッションの確認を、トークンプロキシ（5 章）に任せる。トークンプロキシは Cognito（OIDC）で開発者を認証し、トークンの `sub` が、利用者を作るときに記録した VM の所有者の `sub` と一致するときだけ通す。`username` は、利用者を作り直すと別人でも同じ値になるので使わない。
- **ファイル転送:** `--disable-file-downloads` と `--disable-file-uploads` で止める（S14）。
- **拡張機能:** Open VSX から入れる（S15）。Microsoft 製の一部は使えない。Claude Code の拡張機能は Open VSX にあるので、CLI と同じ版を管理者が入れる（4-11）。開発者が入れられないように、code-server の Marketplace を無効にする。端末で選択した文字は、クリップボードに写す設定にする。
- **クリップボード:** code-server では止められない。開発者本人は信頼するので、止めることを要件にしない（[コンセプトと要件](../../docs/concept.md) の 4 章）。前提が変わって止めるときの候補は、次の表のとおり。WorkSpaces Secure Browser は新規の顧客を受け付けていない（S17）。

| 本番の候補 | 止められるもの | 欠点 |
|---|---|---|
| Amazon DCV の Web クライアントとデスクトップの IDE | クリップボード、ファイル転送（S16） | VM に GUI が要り、重くなる |
| WorkSpaces Applications と Chrome イメージ | クリップボード、ダウンロード（S17） | インスタンス時間の課金。別にストリーミングの環境を持つ |

### 4-3. VM は開発者ごとに使う間だけ起動し、権限を最小にする
**決定:** 開発者ごとに 1 台の EC2 を割り当てる。

- **イメージ:** 最新の Amazon Linux 2023 から起動し、起動時にソフトを入れる。固定の AMI は作らない（7 章）。VM は使うたびに作り直すので、OS の更新は次の起動で入る。
- **生存期間:** サインインで起動し、次のどれかで終了（terminate）する。停止（stop）にしないのは、VM に残ったものを次に持ち越さないためである。
  - 無操作: code-server の機能（`--idle-timeout-seconds`）で、ブラウザの接続がない時間として測る。タブを開いたままの放置は、無操作と見なされない。
  - 上限時間: 1 営業日を目安にする。タブを開いたままの放置は、上限時間で止める。
  - code-server の停止: 端末の AI も一緒に止まり、VM を残す理由がない。
- **VM の管理:** 起動と終了は、VM の外の部品（以下、VM の管理）が受け持つ。起動した VM を Cloud Map に登録し（4-2）、終了時に登録を外してリフレッシュトークンも失効させる（5 章）。
- **PoC での簡略化:** PoC では、起動と上限時間の部品を作らない。違いは [CDK の手順書](../infra/README.md) の 5 章に書く。

![VM は起動で Cloud Map に登録され、所有者のサインインで使用中になり、無操作か code-server の停止で終了して、登録が外れトークンが失効する](figures/vm-lifecycle.svg)

- **起動のしかた:** VM の起動は、VM の管理の 1 つである起動の Lambda が受け持つ。中継の nginx には起動を持たせない（7 章）。開発者が自分のサブドメインを開いてから、VM が使えるまでの流れは次のとおり。
  1. VM がなければ、中継は Cloud Map で名前を引けずに 502 になり、`/_launch/` へリダイレクトする。
  2. CloudFront は、`/_launch/*` のパスだけを起動の Lambda（関数 URL）に渡す。
  3. 起動の Lambda は Cognito で開発者を認証し、`sub` がサブドメインの利用者の所有者と一致するときだけ、起動テンプレートから EC2 を起動して `Owner` タグを付ける。起動中か実行中の VM があれば、新しく起動しない。
  4. 起動の Lambda は「起動中」の画面を返す。画面は、準備の確認用のパス（`/_vm/health`）が応えるまで待ち、`/` に移る。中継は、このパスの 502 をリダイレクトせず、503 にして返す。
  5. VM の中のサインインは今までどおりである。Cognito のセッションが残るので、パスワードの入れ直しは要らない見込みである（推定）。

![VM がなければ中継は起動の Lambda に回し、起動の Lambda が所有者を確かめて EC2 を起動し、ブラウザは準備を待って開き直す](figures/vm-launch.svg)

- **利用者を作るときの登録:** 所有者の `sub` と、サインインの戻り先を登録する。Cognito のコールバック URL にはワイルドカードを書けないので、戻り先は利用者ごとに、VM と起動の Lambda の 2 つを登録する。VM を起動するときに、開発者ごとの準備は要らない。
- **上限時間:** 起動の Lambda が、EC2 を起動するときに、EventBridge Scheduler へ終了の予定を 1 件入れる。
- **メタデータ:** IMDSv2 を必須にし、ホップ数の上限を 1 にする。
- **インスタンスロール:** SSM のセッション、メトリクスの書き込み（利用の可視化）、EFS のマウントと、起動に要る読み取りだけを許し、Bedrock の権限は付けない。AWS 管理ポリシー `AmazonSSMManagedInstanceCore` は、アカウントのすべての SSM パラメーターの読み取りを許すので使わない（C51）。起動に要るのは、自分の設定とソフトの置き場である。ロールの認証情報は IMDS から AI も読めるので（6 章）、最小にする。
- **web クライアントは公開クライアントにする:** トークンプロキシがサインインに使う Cognito のアプリクライアントには、秘密を持たせない。認可コードの交換は PKCE で守る。秘密を持たせても、置き場所は VM しかなく、AI もインスタンスロールで読めるので、守りにならない。トークンを得るには、開発者のサインインか、トークンプロキシのメモリーにだけあるリフレッシュトークンが要る（4-11、C3）。
- **AWS の操作:** VM から AWS の API を呼ばず、MCP 用 Gateway の後ろの AWS MCP Server を通す（4-8）。VM には `~/.aws` もアクセスキーも置かない。
- **OS の権限:** 開発者に sudo を与えない（4-11）。

### 4-4. 永続ストレージは利用者ごとの EFS アクセスポイントにする
**決定:** ワークスペースは EFS に置き、利用者ごとのアクセスポイントでルートディレクトリと POSIX ユーザーを固定する（S18）。マウントできるのは、その利用者の VM のロールが、自分のアクセスポイントを通したときだけである。ファイルシステムポリシーは、IAM を使わないマウントを拒み、どのアクセスポイントを許すかは各ロールのポリシーが決める（C20）。暗号化を有効にする。Docker のデータ（4-10）、トークン、`~/.aws` などの認証情報は、EFS に置かず VM と一緒に消す。

### 4-5. ネットワークは VM の公開 IP で外に出し、プロトコルとポートだけで絞る
**決定:** VM は、起動時に自動で割り当てる公開 IP で外に出る。IP は起動のたびに変わり、VM を終了すると IP も料金もなくなる。インターフェイス型の VPC エンドポイントと NAT ゲートウェイは、時間で課金されるので使わない（[統制の原則](../../docs/principles.md) の 5 章）。時間で課金されるもののうち、例外は入口の中継 1 台である（4-2、8 章）。S3 には、無料のゲートウェイ型の VPC エンドポイントを使う。

![受信は中継からだけ、送信は 443 をどこへでも、Gateway は自分の Cognito のトークンだけを受ける](figures/network.svg)

- **セキュリティグループ:** VM の受信は、中継のセキュリティグループからの TCP 80 だけを許す。同じセキュリティグループからも受けず、ほかの VM の AI から届かないようにする。送信は TCP 443 をどこへでも、TCP 2049 を VPC の中へ許す。宛先は絞らない。中継の受信は CloudFront の VPC オリジンからだけで、送信は VPC の中への TCP 80 と S3 への TCP 443 だけである。
- **DNS Firewall:** 許可したドメインだけを名前解決し、DNS クエリに載せる持ち出しを塞ぐ。VPC 全体に効くので、中継が VM を引く Cloud Map の名前空間も許可に含める（4-2）。許可したドメインが CNAME で指す先（CDN の名前など）は、許可リストに書かずに通す。書かないと、`auth.docker.io` のように許可したドメインでも引けなくなる。その代わり、CNAME の先は許可したドメインの持ち主が決める。IP の直接指定は止めないので、宛先を限る層とは扱わない（6 章）。
- **Gateway のリソースポリシー:** Gateway はデフォルトでインターネットに公開される。本来の形は、インターフェイス型の VPC エンドポイントを置き、そこを通る呼び出し（`aws:SourceVpce`）だけを受けることである（S58）。これで、盗まれたトークンを VM の外から使えなくなる。段階 1 では、固定費のためにこの形を見送る（[統制の原則](../../docs/principles.md) の 5 章）。
  - **段階 1 の条件:** 自分のユーザープールが発行し（`InboundJwtClaim/iss`）、scope に `gateway/invoke` を持つトークンだけを受ける（S58）。Authorizer と同じ確認で、設定を誤ったときの備えにしかならない。盗まれたトークンは条件を満たすので止められない（9 章）。
  - **Deny は発行元だけにする:** scope に `gateway/invoke` がないものを拒否する Deny は置かない。置くと、Consent portal のサインインが拒否された（C36）。ポータルは、サインインのときに scope を持たない形でこのポリシーに照らされる（推定）。scope は Authorizer と Allow の条件で確かめる。
  - **使えない条件:** JWT で受ける Gateway では、`aws:SourceAccount` や `aws:PrincipalAccount` のような呼び出し元の AWS の ID の条件に値が入らない（S59）。VM の IP（`aws:SourceIp`）は起動のたびに変わり、並べるとポリシーの上限に当たる。
  - **確かめたこと:** リソースポリシーは JWT の条件で評価される（C5）。
- **VPC オリジンの前提:** CloudFront の文書は、オリジンの EC2 をプライベートサブネットに置く前提で書かれている（S13）。パブリックサブネットの EC2 でも使えることは、C1 で確かめた。VPC にはインターネットゲートウェイが要る（S13）。

### 4-6. 推論は Bedrock だけを Gateway の後ろに置き、Bedrock の中でフォールバックする
**決定:** 推論用の Gateway を 1 つ作り、inference target には Bedrock だけを置く。推論の API キーは持たない。Gateway は提供者への認証を代行し、Anthropic 形式と OpenAI 形式の API を受け付ける（S2）。Bedrock は Gateway 自身の IAM ロールで呼ぶ（S1）。

- **モデルの制限:** ルーティングのルールで、どのモデル名の要求も決めたモデルに送る。利用者ごとに使えるモデルを変える要件ができたら、Cedar を足す（PoC では確かめていない）。
- **監査:** CloudTrail には Gateway のロールしか残らないので、利用者との結び付けは Gateway の spans で取る（C11）。
- **フォールバック:** model fallback で、Bedrock の別のモデルか推論プロファイルに切り替える。先は 2 つまでで、5XX、接続エラー、最初のバイトまでのタイムアウトで発動し、ストリーミングが始まった後は切り替えない（S20）。
- **定額プランは使わない:** Anthropic の規約は、サブスクリプションの認証情報を第三者が保管・仲介することを禁じる（S21）。`claude setup-token` のトークンを Identity に置く構成は、これに当たる。組織の API キーは認められているが、足すかは保留する（11 章）。
- **レート制限:** JWT の `sub` ごとに、トークン数、リクエスト数、同時接続数を絞る（S4）。一時的な障害のときは通す（fail open）ので（S4）、費用を抑える唯一の手段にはしない。
- **Guardrails:** 段階 1 では使わない。使うときは、Policy に条件を書くと、Gateway がリクエストと応答を検査する。東京リージョンでも使える（S41）。
  - リクエストは、`permit` と `forbid` に書いた条件で検査して拒否する。検査する箇所は、ポリシーのデータパスで決める。
  - 応答は `interruptOutput` で止める。ストリーミングも止められるが、受け取った部分は残る。
  - 検査の判定は、同じ入力でも揺れる。検査が結果を返せないと拒否する（fail closed）ので、Guardrails が止まると Gateway も止まる。

### 4-7. MCP 用 Gateway は、上流の認証情報を Identity に預け、ツールをデフォルトで拒否する
**決定:** MCP 用の Gateway を推論用と別に 1 つ作り、全員で共有してポリシーで分ける。AWS の参照設計も、モデル用とツール用を分け、エージェントごとには作らない（S1）。

- **認証情報:** MCP サーバーの先の API キーや OAuth のクライアント情報は、Identity の credential provider に置く。Gateway が付け、AI には渡さない（S5、S6）。
- **ツールの許可:** Cedar はデフォルトで拒否し、ツールと引数の条件ごとに許可を書く（S7）。破壊的なツールには、全員を対象にした `forbid` を書く。`forbid` はどの `permit` より強い（S1）。
- **AWS の操作:** AWS が運用するリモートの MCP サーバー、AWS MCP Server をターゲットに足す。呼び方は 2LO で、4-8 に書く。
- **反映:** ポリシーは Git でレビューしてから反映する。新しいポリシーは `LOG_ONLY` モードで始め、記録を見て `ENFORCE` モードにする。PoC だけは、初めから `ENFORCE` モードにする（10 章）。効いていることは、通っている呼び出しに `forbid` を足して拒否されるかで確かめる（S1）。

### 4-8. MCP サーバーまでの ID の伝搬は、相手によって 3 つの方式を使い分ける
**決定:** 開発者の ID を MCP サーバーまで届ける方式は、相手で選ぶ。次の 4 パターンは、すべて PoC で確かめた（C12〜C18、C36、C39）。

| パターン | MCP サーバーに届くもの | 使う相手 | 要る部品 |
|---|---|---|---|
| OBO（トークン交換） | 交換した JWT。`sub` が開発者、`aud` が MCP サーバー | 自社の MCP サーバー | Cognito のトークン交換、Identity の OBO 設定 |
| 3LO（認可コード） | 外部 SaaS が開発者ごとに発行したトークン | GitHub などの外部 SaaS | Consent portal |
| 2LO と利用者のコンテキスト | サービスのトークンと、利用者を示す値 | 開発者の ID を監査にだけ使う相手 | Cognito の M2M クライアント、リクエストインターセプター |
| 2LO | サービスのトークンか、Gateway の実行ロールの署名だけ | 開発者の ID が要らないツール。AWS MCP Server | Identity の API キープロバイダーか、client credentials。AWS MCP Server は実行ロールの SigV4 |

- **OBO を自社の MCP サーバーの標準にする:** Gateway が Identity を通して、開発者の JWT を MCP サーバー宛ての JWT に交換する。`sub` は引き継がれ、仲介者は `act` に入る（S12、S22、S23）。同意の操作が要らないので、AI の作業が止まらない。前提は Essentials 以上、トークン交換の有効化、Managed Login のドメインである（S12）。
- **交換できるスコープ:** 元のトークンと交換するクライアントの両方にあるスコープだけが得られる（S12）。このため、サインインは Managed Login の OAuth で行い、MCP サーバーのスコープを求めておく。
- **3LO は外部 SaaS に使う:** 同意は Consent portal で受ける（4-9）。認可 URL は 10 分だけ有効である（S25）。ツールの呼び出しの途中で同意するときだけ、MCP クライアントに MCP の 2025-11-25 版と URL elicitation が要る（S1）。
- **2LO と利用者のコンテキスト:** リクエストインターセプター（Lambda）が、利用者の値（ヘッダーか引数）を足す（S8、S26）。クライアントが送った値は捨て、検証済みの JWT の `sub` から作り直す（C17 で確かめた）。署名がないので、認可には使わず監査に使う。
- **AWS MCP Server は 2LO で呼ぶ:** Gateway が実行ロールで SigV4 署名する（S5、S27）。AWS MCP Server は、その権限のまま下流の AWS を呼ぶ（S47）。東京リージョンにもエンドポイントがある（S48）。OBO にはできない。AWS MCP Server は SigV4 と AWS Sign-in の OAuth を受け、Cognito の JWT を受けないからである（S48）。
- **実行ロールは参照だけにする:** 実行ロールはその Gateway の全ターゲットで共有され、権限が上限になる（S5）。このため、開発用アカウントの構成の参照（Describe、List）だけを許す。S3 のオブジェクトや Secrets Manager の値のように、データの中身は読ませない。AI は読んだものを外へ送れるからである（6 章の 1 行目）。書き込みは段階 1 では許さない（C40）。
- **AWS の権限は AWS MCP Server を通るときだけ効かせる:** 実行ロールの AWS の権限に、条件キー `aws:CalledViaAWSMCP` を付ける（S47）。ほかのターゲットを呼ぶときに、同じ権限が使われない（C41）。逆に、AWS MCP Server を通る呼び出しでは、参照のほかの権限（Bedrock の呼び出しや、Identity からのトークンの取得）を Deny する。実行ロールはこれらの権限も持つので、Deny しないと、AI は `aws___run_script` から、レート制限を迂回して Bedrock を呼べ、ほかの開発者の GitHub のトークンも取れる。
- **AWS MCP Server の限界:** AWS の権限は開発者ごとに分けられない。分けられるのは、Cedar でどのツールを許すかだけである。CloudTrail には実行ロールが残り、どの開発者の呼び出しかは、Gateway のログの `sub` と突き合わせて知る（C43）。汎用のツール `aws___run_script` は任意の Python で API を呼ぶので（S49）、Cedar で引数を絞れない（推定）。止めるならツールごと止める（C42）。
- **使わない方式:** JWT パススルー（`JWT_PASSTHROUGH`）は MCP ターゲットで使えず、受け取った側がトークンを使い回せる（S27）。JWT-SVID は Gateway 自身の ID で、開発者の ID は届かない（S28）。

![Gateway が開発者の JWT を MCP サーバー宛ての JWT に交換して届ける](figures/obo-sequence.svg)

**Gateway を通る呼び出しでは、AI はほかの利用者を名乗れない。** 下流に届く ID は、すべて VM の外で作られる。Gateway を通らない経路は、この主張の外にある。

![Gateway を通る経路では ID を確かめる箇所が並び、git の認証情報と IMDS の経路は止めない](figures/id-spoofing.svg)

| 止める箇所 | AI の偽り方 | 止める仕組み | ケース |
|---|---|---|---|
| Gateway の入口 | 偽の JWT、ほかの利用者のトークン | Cognito の署名の検証。トークンプロキシが AI の `Authorization` を付け替える（4-11） | C34 |
| OBO | MCP サーバー宛ての JWT を自分で得る、直接呼ぶ | 交換にはクライアントの認証情報が要り、AI は持たない。MCP サーバーが署名、`iss`、`aud` を検証する | C35 |
| 3LO | ほかの利用者の同意を自分に結び付ける | ポータルが同意した人を認証し、Identity が照合する（4-9） | C15 |
| 2LO と利用者のコンテキスト | 値や引数で別人を名乗る | インターセプターが作り直す。サービスのトークンがない値は信じない | C17、C35 |

止めないものは 2 つある。1 つは、AI が開発者として呼ぶことである。AI はトークンプロキシを呼べる（4-11）。下流は本人と AI を区別できないので、区別が要る操作は Cedar で止めるか、人のレビューの境目に置く（1-2）。もう 1 つは、図の破線の経路（git の認証情報と IMDS）で、6 章の 3 行目と 5 行目に当たる。

### 4-9. 3LO の同意は、AgentCore Identity の Consent portal で受ける
**決定:** 3LO の同意と結び付け（session binding）は、AgentCore Identity の Consent portal に任せ、自前では作らない。MCP 用 Gateway に 1 つ作り、IdP は Cognito にする（S42）。

![開発者はポータルで前もって同意するか、AI の呼び出しで返る認可 URL から同意し、最後はポータルが結び付ける](figures/consent-flow.svg)

- **照合:** どちらの場面でも、ポータルが Cognito で開発者を認証して `CompleteResourceTokenAuth` を呼ぶ。Identity は、同意した人とツールを呼んだ人が同じときだけ保管する（S24、S42）。照合がないと、A の認可 URL で B が同意したとき、B の権限が A の AI に渡る。
- **前もって同意する利点:** AI の作業が同意待ちで止まらない。
- **前提:** Gateway の受信認証が JWT で、IdP が `openid` を許すこと（S43）。ポータル用に、Cognito のアプリクライアント（シークレットつき）、それを登録した credential provider、実行ロールを作る（S42、S43）。東京リージョンで使えることは `ListConsentPortals` で確かめた。追加の料金はかからない（S44）。
- **Gateway の MCP の版:** 呼び出しの途中で同意させるには、MCP 用 Gateway の `supportedVersions` に 2025-11-25 を入れる。デフォルトの 2025-03-26 だけでは、認可 URL を返せない（C36）。
- **外部 SaaS の credential provider は、管理者がコンソールで作る:** CDK は名前で参照するだけにする。CDK で作ると、デプロイのたびに、自分で置いたシークレットから Client secret を読む。そのシークレットを消すと、Gateway をデプロイできなくなる（C36）。
- **組織の承認:** 組織が OAuth App のアクセスを制限しているときは、管理者が組織で App を承認する。承認がないと、GitHub は組織のリポジトリへの操作を 403 で拒否する（C25）。
- **ツールの定義は自分で書く:** 3LO のターゲットは、作るときに相手からツールの定義を取り込めない。定義には、引数と、MCP 2026-07-28 のヘッダーに写す印（`x-mcp-header`）を、相手のサーバーに合わせて書く。引数がないと AI は引数を渡せず、印がないと GitHub は 400 を返す（C25）。
- **確かめたこと:** ポータルで保管したトークンは、トークンプロキシ経由の呼び出しで、同意した本人にだけ使われた。他人の認可 URL での同意は拒否された（C14〜C16、C36）。

### 4-10. rootless Docker は開発者に渡し、AI も同じ権限で使える
**決定:** 開発者に rootless の Docker を渡す。AI も同じ UID なので使えるが、段階 1 では止めない。得られるのは `dev` ユーザーの権限までで、コンテナの通信も同じセキュリティグループと DNS Firewall を通るためである（6 章）。

rootless の制約は次のとおり（S33）。
- data-root に NFS を使えない。Docker のデータは VM のローカルの EBS に置き、VM と一緒に消える。
- 1024 未満のポートを公開できない。
- Ubuntu 24.04 以降は、AppArmor の設定が要る。

### 4-11. VM の中は OS のユーザーで分け、Gateway 用トークンは別ユーザーだけが持つ
**決定:** VM の中を 4 つの OS ユーザーに分け、Gateway 用トークンは `tokenproxy` で動くトークンプロキシのメモリーにだけ置く。Claude Code は、推論と MCP のリクエストを `127.0.0.1` のトークンプロキシに送る。同じ UID のプロセスどうしは、互いの環境変数（`/proc/<pid>/environ`）を読める。このため、トークンを `dev` ユーザーのプロセスやファイルに置くと、AI がそのまま読める。

![段階 1 の EC2 の中では、Claude Code は dev ユーザーで動き、トークンは tokenproxy ユーザーだけが持つ](figures/vm-inside.svg)

| OS ユーザー | 動かすもの | 書けるもの | トークン |
|---|---|---|---|
| root（管理者） | VM の設定、CloudWatch agent（4-13） | Gateway 向けの設定、Claude Code の管理設定、拡張機能 | 使わない（プロセスのメモリーは読める） |
| `nginx` | 入口の nginx | なし | 持たない |
| `tokenproxy` | トークンプロキシ（サインインの受け口を兼ねる） | なし | メモリーに持つ |
| `dev` | code-server、ターミナル、rootless Docker、Claude Code | ワークスペース、ホームディレクトリ | 読めない |

- **root の所有にするもの:** Gateway 向けの設定、Claude Code の管理設定、拡張機能のディレクトリ。`dev` の権限で書き換えられると次の起動から効き、拡張機能はサプライチェーン攻撃の入口になる。ブラウザの中で動く web 拡張機能は、`dev` の設定に登録されるだけで入り、ディレクトリの所有では止まらない。そのため、Marketplace も無効にする（C24）。
- **トークンをファイルに置かない:** トークンプロキシがサインインを受け、得たトークンをメモリーにだけ持つ。ファイルがないので、所有者や権限を誤る余地がない。`dev` ユーザーは、ほかの UID のプロセスのメモリーを読めない。
- **設定のファイル:** クライアントの ID とシークレット、VM の所有者の設定は、`/etc/tokenproxy/` に `root:tokenproxy` の 640 で置く。`dev` ユーザーは読めず、`tokenproxy` は読むだけである。
- **root で動かさない:** トークンプロキシはブラウザからのリクエストを受けるので、破られたときに root を取られないようにする。待ち受けは `127.0.0.1` の特権のないポートで、root の権限が要る処理はない。
- **サインインの受け口と同じプロセスにする:** 受け口はサインインのたびにトークンを受け取るので、プロセスを分けても守れるものはほとんど増えない。どちらの口も `127.0.0.1` で待つので、AI はもともと両方に届く。欠点は、どちらの不具合でも、トークンと所有者の照合の両方を取られることである。
- **再起動でトークンを失う:** トークンプロキシが止まると、開発者はサインインし直す。Gateway を呼べなくなる側に倒れ、VM は使い捨てでその場で入れ替えない（4-3）ので、受け入れる。
- **sudo:** 与えない。Amazon Linux 2023 の `ec2-user` は sudo を使える（wheel グループ）ので、開発者用に `dev` ユーザーを別に作る。
- **転送先:** トークンプロキシが転送する先は、2 つの Gateway の URL だけである。ほかに呼ぶのは、Cognito のトークンの発行だけである。
- **残ること:** AI はトークンプロキシを通して開発者として Gateway を使えるが、トークンそのものは読めず、VM の外や終了後には使えない。`dev` ユーザーから読めないことは C3 で、トークンのファイルがないことは C44 で確かめた。

### 4-12. AI は git を HTTPS で使い、GitHub の操作は MCP でも行う
**決定:** AI も開発者も、git を HTTPS で使う。Issue、PR、レビューのコメントは GitHub の MCP サーバーでも扱い、そのトークンは 3LO で Identity が持つ（4-8）。MCP だけでは clone や手元の履歴の操作ができず、開発できないので、git を残す。

- **push 先は固定できない:** リポジトリは TLS の中の URL のパスにしか現れず、セキュリティグループと DNS Firewall からは見えない（6 章）。
- **git の認証情報は、開発者が AI を通さずに置く:** 開発者が端末で `~/.git-credentials` に置く。AI の Bash は対話できないので、push のときに認証情報を入力できない。AI の会話に渡すと、推論の要求に入って VM の外へ出る（C25）。残さないよう AI に頼んでも、remote の URL と会話の記録に残った（C28）。
- **git の認証情報の権限は、対象のリポジトリと Contents だけに絞る:** ファイルに置いた認証情報は、AI も読める（6 章）。絞るのは、誤操作の範囲を小さくするためである。攻撃者が自分のリポジトリへ push させることは、絞っても止まらない。
- **AI は MCP を回り道する:** MCP の呼び出しが失敗すると、AI は git の認証情報で GitHub の REST API を直接呼んだ（C25）。この呼び出しは Gateway を通らず、Cedar でも止まらず、Gateway のログにも残らない。git の認証情報を Contents だけに絞る理由の 1 つである。
- **MCP のトークンの範囲:** GitHub の MCP サーバーで PR を作るには、OAuth App のスコープ `repo` が要る（C25）。スコープはリポジトリ単位で絞れない。影響と対策は 9 章に書く。
- **人のレビューの境目:** デフォルトブランチを保護する。AI の変更は、作業ブランチへの push と PR までにする。AI の main への直接の push は、GitHub のルールセットが拒否した（C26）。

### 4-13. 利用の可視化は指標にだけ使い、監査は AI が偽れない記録で行う
**決定:** 開発者ごとの利用（トークンの量、費用、セッション）は、CloudWatch の Coding Agent Insights で見る（S60）。監査には、Gateway のログと spans、Policy の判定ログ、CloudTrail を使う。

- **送り方:** Claude Code が OpenTelemetry のメトリクスを、VM の CloudWatch agent（`127.0.0.1`）に送る。agent は、インスタンスロールで署名して CloudWatch へ送る（S61）。送り先と開発者の属性は、root の所有の管理設定に書く。
- **API キーを使わない:** CloudWatch は API キー（bearer token）でも受けるが、長く使える秘密を VM に置くことになり、AI も読める。
- **値は偽れる:** agent は送り手を認証しないので、AI はほかの開発者を名乗る値を送れる（C49）。agent が付ける送り元の VM の ID から、どの VM が送ったかは分かる。
- **値の確かめ方:** 合計は、Bedrock のメトリクスと比べる。開発者ごとの値は、Bedrock の model invocation logging（本文なし）を抜き取って比べる（C50）。この記録に残る `user_id` は、トークンプロキシが作る。Gateway の spans には、トークンの量が残らない。
- **Gateway を通らない通信の記録:** VPC Flow Logs と DNS のクエリログを取る。残るのは、宛先の IP と名前だけである。許可していない宛先は拾えるが、許可したドメイン（GitHub など）への持ち出しは、ふつうの作業と見分けられない（C28、C33）。
- **VM と開発者の対応を残す:** VM は開発者ごとに 1 台なので、送り元の VM から開発者が分かる。VM のタグは終了すると引けなくなるので、対応は、登録の Lambda（4-2）のログに残る VM の ID、private IP、開発者から引く（C54）。

## 5. Gateway 用トークンは、開発者とは別の OS ユーザーで動くトークンプロキシだけが持つ
トークンを `dev` ユーザーから読めない場所に置くことが、G2 を満たす唯一の手段である。トークンの取得、付与、取り直し、失効を、次の 2 つの部品で分担する。

![トークンプロキシがサインインでトークンを得てメモリーに持ち、付け替えて取り直し、VM の管理が終了時に失効させる](figures/token-lifecycle.svg)

| 部品 | 動く場所 | 役割 |
|---|---|---|
| トークンプロキシ | VM の中、`tokenproxy` | サインインを受けてトークンを得る。`sub` を、記録した所有者の `sub` と照合し（4-2）、最後のサインインの 1 組をメモリーにだけ持つ（4-11）。AI の `Authorization` を捨ててアクセストークンを付け、期限の前にリフレッシュトークンで取り直す |
| VM の管理 | VM の外 | EC2 が terminated になったイベントで、所有者の `sub` を指定して `AdminUserGlobalSignOut` を呼ぶ（S46）。トークンを持たないので、利用者を指定して失効させる。この権限はインスタンスロールに与えない |

- **`sub` の正しさ:** `sub` は Cognito が署名したクレームなので書き換えられず、VM には所有者のトークンしか置かれない。トークンプロキシは、付け替えるときには中身を読まない。Gateway が `sub` を取り出し、Cedar、レート制限、記録、OBO に使う。

この案の弱点と限界は次のとおり。
- **自前の部品:** トークンプロキシを作って運用する。止まるとサインインし直しになる（4-11）。取り直しは C6 で、失効は C37 で確かめた。
- **開発者として呼べる:** `dev` ユーザーのプロセスは、トークンプロキシを呼べる（4-11）。
- **ほかのセッションも失効する:** 失効は利用者のすべてのトークンに及び、Consent portal などでもサインインし直しになる。
- **アクセストークンは残る:** Gateway は失効を問い合わせないので、期限（デフォルトで 60 分）まで受け付けられる（4-1、S46）。漏れたアクセストークンは、VM の外からも使える（4-5、C38）。
- **ローテーション:** 段階 1 では有効にしない。有効にすると、古いリフレッシュトークンは最大 60 秒で使えなくなり、トークンプロキシが持ち替えないと 2 回目の取り直しで失敗する（S45）。

| 案 | トークンを読めるもの | トークンの更新 | 採否 |
|---|---|---|---|
| A. 別ユーザーのトークンプロキシが付ける | `tokenproxy` と root だけ | トークンプロキシが期限前に取り直す | 採る |
| B. `dev` ユーザーのプロセスが付ける | `dev` ユーザーのプロセス（AI を含む） | 実装による | 退ける。AI がそのまま読める |
| C. Gateway を IAM 認証にし、SigV4 で署名する | ― | 不要 | 退ける。Gateway は Cognito の利用者を識別できない |
| D. AI が自分でトークンを取る | AI | できる | 退ける。AI がトークンを読める |

## 6. 段階 1 で防げないこと
次の脅威は、本来担う層が段階 1 にないので防げない。役割に合わない層には担わせない（[統制の原則](../../docs/principles.md) の 3 章）。PoC では、各行が実際に防げないことも確かめた（[PoC の結果](poc-results.md) の 4-7）。どれを次の段階で塞ぐかは、[コンセプトと要件](../../docs/concept.md) で選ぶ。C30 と C32 は、塞がないと決めた。

| 防げない脅威 | 防げない理由 | 本来担う層 | PoC |
|---|---|---|---|
| AI が任意の宛先へ HTTPS で送る。IP の直接指定やパッケージの取得元も含む | セキュリティグループはプロトコルとポート、DNS Firewall は名前解決の層で、宛先への接続を見ない | 宛先を見る層（forward proxy、Network Firewall など） | C27 |
| AI が組織の外のリポジトリへ push する | リポジトリは TLS の中の URL のパスにしか現れない | URL のパスを見る層（TLS を解く forward proxy など） | C28 |
| AI が、開発者の手元にある git の認証情報を読む。作業領域のファイルを読むことは、AI に任せる作業なので脅威に含めない | AI は `dev` ユーザーで動き、OS は UID でしかファイルを分けない | 認証情報を手元に置かない仕組み（git の中継など） | C29 |
| AI が仕掛け（`.git/hooks`、`.vscode` の設定）を残し、開発者の git や IDE が実行する | 同じ UID なので書ける。EFS に残った仕掛けは次のセッションでも動く | AI のプロセスだけを絞るサンドボックス（書き込みの禁止） | C30 |
| AI が IMDS からインスタンスロールの認証情報を読む | ホップ数の上限 1 は、VM の上のプロセスを止めない | OS（iptables の owner の条件）、IAM（VM の外で使わせない条件キー）。段階 1 では、読まれたときの被害を、ロールの権限を絞って小さくする（C51） | C31 |
| AI が Docker でコンテナを起動する | rootless Docker は `dev` ユーザーのもので、AI も同じ UID で動く | AI のプロセスだけを絞るサンドボックス（ソケットを見せない） | C32 |

1 行目から、段階 1 は lethal trifecta（信頼できない入力、機微なデータ、外への通信）の 3 本目を断てていない（[統制の原則](../../docs/principles.md) の 1 章）。このため、段階 1 の PoC では機密のコードを扱わない。

## 7. 代替案とトレードオフ
| 論点 | 採る案 | 退けた案 | 退けた理由 | 採る案の欠点 |
|---|---|---|---|---|
| AI の操作の統制 | 結果の重さで 3 段に分ける | すべてを人が承認する。検知だけにする | 承認は数が増えると中身を見なくなる（S38、S39）。検知では外に出た秘密を取り戻せない | 任せる段の安全を、記録と境目のレビューに頼る |
| 段階 1 の層 | 外側の層だけ | VM の中で AI を絞るサンドボックス（Strands Box など）も入れる | どの層が何を止めているかが分からなくなる。Box は preview で、仕様が変わりうる（S29） | 外への通信を限れない |
| 宛先の制御 | 持たず、防げないと明示する | セキュリティグループの IP の範囲や DNS Firewall で限る | 役割に合わない。IP の範囲は広く変わりやすい。DNS Firewall は IP の直接指定を止めない | 持ち出しを止められない |
| 外への経路 | VM に自動で割り当てる公開 IP | インターフェイス型の VPC エンドポイント、NAT ゲートウェイ、VM ごとの Elastic IP | 前の 2 つは時間で課金される。GitHub のためにインターネットへの経路はいずれ要る。Elastic IP は、VM が止まっている間も課金され、動的な起動に合わない | VM が公開 IP を持つ |
| Gateway の入口の制限 | 本来はインターフェイス型の VPC エンドポイント。段階 1 はトークンの発行元と scope | VM の IP の一覧、中継を Gateway 宛ての出口にする | IP の一覧は、VM が増えるとポリシーの上限に当たり、動的な起動に合わない。中継を出口にすると、中継が推論とツールの単一障害点にもなる | 段階 1 では、盗まれたトークンを VM の外から使える |
| トークンの構造 | scope は宛先だけ。何を許すかは Cedar に書く | 権限ごとに scope を作る（`xxx/read` など）。承認者のロールを Gateway に作る | 前者は組み合わせが増え、OBO の交換でトークンが膨らむ（S53、S12）。後者は承認者の AI も承認できる | 利用者ごとの例外は Cedar の条件に書く |
| GitHub の操作 | git と MCP の両方 | MCP だけ | clone も手元の履歴の操作もできない | push 先を固定できない |
| 3LO の同意 | Consent portal | 自前のコールバック（Lambda の関数 URL） | session binding は、誤るとほかの利用者に権限が渡るので、作り込みと運用の負担が重い。ポータルは追加の料金がかからない（S44） | アプリクライアント、credential provider、実行ロールが増える。Gateway 1 つにポータルは 1 つ |
| 秘密の置き場所 | Gateway と Identity | VM から Secrets Manager を参照する | VM の中のコードから読める | Gateway が全員の秘密を持つ標的になる |
| Gateway の数 | 推論用と MCP 用を全員で共有 | 1 つにまとめる、利用者ごとに作る | 1 つでは、ポリシーと上限が混ざる。利用者ごとでは、監査点が分散する | 利用者の分離を Cedar に頼る |
| ID の管理 | Cognito だけ | 上流の IdP（IAM Identity Center など）と連携 | 要件は Cognito だけで満たせる | 社内の ID 基盤と二重管理になりうる |
| PoC の入口 | CloudFront の VPC オリジン | 内部 ALB、WorkSpaces Secure Browser | ALB は中継より固定費が高い。Secure Browser は新規の顧客を受け付けていない（S17） | クリップボードを止められない |
| 開発者への振り分け | 共通の CloudFront と中継の nginx。サブドメインと Cloud Map で選ぶ | 開発者ごとの CloudFront と VPC オリジン。Lambda の関数 URL や API Gateway で中継する。Lambda MicroVMs で VM ごと置き換える | 1 つ目は VM を作るたびに十数分待つ。2 つ目は WebSocket を中継できない（S51、S52）。3 つ目は費用が合わない | 中継が止まると全員が入れない。中継 1 台の固定費がかかる |
| VM の起動 | 中継は 502 を起動の画面へ回し、起動は Lambda が行う | 中継を Node などのサーバーにして、認証と起動も持たせる | 常に動き、外から要求を受ける中継に、`ec2:RunInstances` と `iam:PassRole` が要る。中継が破られたときの被害が大きい。固定費の部品が重くなる | サインインの戻り先を、利用者ごとに 2 つ登録する。起動の画面の分だけ部品が増える |
| VM のイメージ | 最新の Amazon Linux 2023 に、起動時にソフトを入れる | 固定の AMI、道具を入れた EBS スナップショット | 作り直し、確認、古い版の片付けが続き、運用の負荷が高い | 起動が長い。起動のたびに、S3 とパッケージのリポジトリに頼る |
| IDE | code-server | DCV とデスクトップの IDE、Coder、JetBrains のリモート開発 | DCV は VM が重い。Coder は管理サーバーの固定費がかかる。JetBrains は手元にクライアントが要る | Microsoft 製の一部の拡張機能が使えない |
| 推論の提供者 | Bedrock だけ | サブスクリプションの `setup-token`、Anthropic の API キー | 前者は規約が禁じる保管と仲介に当たる（S21）。後者は保留 | Bedrock 全体の障害には備えられない |
| ID の伝搬 | OBO、3LO、2LO を相手で使い分ける | JWT パススルー | MCP ターゲットで使えず、トークンを使い回せる（S27） | 3 つの方式を運用する |
| AWS の操作 | AWS MCP Server を 2LO で呼ぶ。実行ロールは参照だけ | VM にプロファイルを置く。インスタンスロールに権限を足す。AWS Sign-in の OAuth で開発者ごとに呼ぶ | 前の 2 つは、AI が認証情報を読める（6 章）。最後は開発者ごとに AWS の ID が要り、Cognito だけで識別する方針（4-1）に合わない | AWS の権限を開発者ごとに分けられない。CloudTrail に開発者が残らない |
| 終了時の失効 | VM の管理が EC2 の終了イベントで `AdminUserGlobalSignOut` を呼ぶ | VM の中の停止処理が `/oauth2/revoke` を呼ぶ | 中断や強制終了で、停止処理が動かないことがある | ほかのセッションも失効する。アクセストークンは期限まで残る |
| 何もしない | ― | AI を使わせない | 目的（AI を安全に使わせる）を満たさない | ― |

## 8. セキュリティ、可観測性、運用、費用
- **セキュリティ:** Gateway と Identity は全員の秘密と権限を持つので、変更権限を管理者に限り、設定変更を CloudTrail で監視する。
- **可観測性:** MCP の呼び出しは、Gateway のログと Policy の判定ログで利用者と結び付く。推論の要求の利用者、応答のコード、レート制限の拒否は、Gateway の spans（CloudWatch Transaction Search）にだけ残る（C11）。Gateway を通らない通信の記録は 4-13 に書いた。記録は、許可リストの調整者と監査担当が見る（[統制の原則](../../docs/principles.md) の 2 章）。
- **運用:** Cedar ポリシーの変更は、反映まで最大 15 分かかる（S34）。特定の利用者を緊急に止めたいときは、その利用者のレート制限を 0 にする方が速い。レート制限の変更は 30 秒以内に反映される（S4）。
- **費用:** 時間で課金されるものは、EC2、VM の公開 IPv4、EBS である。全員に共通の固定費は、中継（t4g.nano と EBS）と Cloud Map で、月約 5.5 ドルである（推定。単価は Pricing API で取得）。CloudFront、Gateway、Lambda、Cognito、Bedrock、DNS Firewall は使った分だけ課金される。VPC Flow Logs と、CloudWatch のログとメトリクスも同じである。Consent portal を含む Identity は、Gateway を通して使う限り追加の料金がかからない（S44）。固定費を理由に採らなかった選択肢は、[統制の原則](../../docs/principles.md) の 5 章に残す。

## 9. リスクと対策
6 章の「防げないこと」は重ねて書かない。

| リスク | 影響 | 対策 |
|---|---|---|
| 中継が止まる | 全員が IDE を開けなくなる。VM と作業は残る | 中継は設定を持たず、作り直せば戻る。本番では 2 台にするか、ALB に替える（[統制の原則](../../docs/principles.md) の 5 章） |
| 盗まれた Gateway 用のトークンを VM の外から使われる | 期限（60 分）まで、その開発者として推論とツールを使える | トークンは別ユーザーのトークンプロキシだけが持ち、AI から読めない（4-11、C3）。本番では、期限を短くするか、インターフェイス型の VPC エンドポイントを入れる（4-5） |
| AI がワークスペースを壊す（ファイルの削除、誤った変更） | 作業が失われる | 任せる段の操作として、git で戻す。push していない変更は失われうるので、こまめに push する。EFS の自動バックアップは使わない。1 日 1 回で直前の変更に効かず、復元には管理者が保管庫のポリシーを変える必要がある |
| モデル提供者へのコードの送信 | 推論の入力として、Bedrock にコードが渡る | 推論用 Gateway のルールで、送り先を Bedrock の決めたモデルに固定する（4-6） |
| PoC ではクリップボードを止められない | 手元のブラウザにコードを写せる | 開発者本人は信頼し、規程と監査で扱う（[コンセプトと要件](../../docs/concept.md) の 4 章）。PoC では、参加者と扱うコードを限る |
| 許可した MCP ツールを使った持ち出し | 許可した宛先（Issue、PR のコメントなど）に社内データが書かれる | 書き込み系のツールは引数の条件つきで許可し、許可したリポジトリにだけ届かせる（C52）。Gateway のログで宛先と内容を追える |
| Gateway の設定の誤り | 利用者の分離が崩れ、他人のツールや上限を使える | `permit` には必ず principal を書く。`ENFORCE` が効くことを `forbid` で確かめる |
| 3LO の GitHub のトークンが、開発者の触れるすべてのリポジトリに及ぶ | AI が、MCP で、検証に関係のないリポジトリ（非公開のものも含む）を読み書きできる | Cedar の引数の条件で、書き込めるリポジトリを限る（C52）。組織の承認で、届く組織も限る。本番では GitHub App にし、App を入れるリポジトリと App の権限（Pull requests の書き込みなど）で限る（4-12） |
| Gateway の実行ロールに広い AWS の権限を付ける | AWS MCP Server を通して、全員が同じ権限を使える | 参照だけの権限にし、ロールの変更を Cedar と同じくレビューする（4-8） |

## 10. 移行と展開
新規の構築なので、既存の環境からの切り替えはない。次の順で段階的に広げる。

1. **PoC（数人）:** CloudFront と中継、EC2、EFS、Cognito、Gateway 2 つ、Identity を作る。拒否されることを確かめるため、Cedar は初めから `ENFORCE` モードで動かす。結果は [段階 1 の PoC の結果](poc-results.md) にあり、試行に進む条件を満たした。
2. **試行（1 チーム）:** レート制限の値を、PoC の使い方から決める。開発者ごとの利用を Coding Agent Insights で見て、値を抜き取りで確かめる（4-13）。
3. **展開:** 起動の Lambda と上限時間での終了を入れて（4-3）、開発者ごとの CDK のスタックから VM を外す。[段階 2 の検証計画](../../step2/docs/poc-plan.md) で確かめる。

## 11. 未決事項
- 推論の提供者に、Anthropic の API キーを足すか。Bedrock 全体の障害に備えるときに考える（4-6）。

## 12. 出典
取得日は、S1〜S34 が 2026-12-15、S38、S39、S41〜S46 が 2026-12-16 である。S47〜S52 は 2026-12-17、S53、S54、S56〜S59 は 2026-12-18、S60 と S61 は 2026-12-19 に取得した。本文の記号（S1 など）は、次の一覧に対応する。番号は前の版から引き継いだので、欠番がある。

- S1: [Route agent egress through a gateway（Amazon EKS ユーザーガイド）](https://docs.aws.amazon.com/eks/latest/userguide/agents-gateway.html)
- S2: [Inference targets（AgentCore 開発者ガイド）](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-targets-inference.html)
- S4: [Release notes for Amazon Bedrock AgentCore（Gateway: Configurable rate limits）](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/release-notes.html)、[Rate limit metrics](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-rate-limits-metrics.html) <!-- check-docs: 残す 出典の題名は原文のまま -->
- S5: [Set up outbound authorization for your gateway](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-outbound-auth.html)
- S6: [Unify multi-service authentication for AI agents with AgentCore Gateway（AWS ブログ）](https://aws.amazon.com/blogs/machine-learning/unify-multi-service-authentication-for-ai-agents-with-agentcore-gateway/)
- S7: [Getting started with Policy in AgentCore](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/policy-getting-started.html)
- S8: [Secure AI agents with Policy and Lambda interceptors in Amazon Bedrock AgentCore gateway（AWS ブログ）](https://aws.amazon.com/blogs/machine-learning/secure-ai-agents-with-policy-and-lambda-interceptors-in-amazon-bedrock-agentcore-gateway/) <!-- check-docs: 残す 出典の題名は原文のまま -->
- S9: [Verifying JSON web tokens（Cognito 開発者ガイド）](https://docs.aws.amazon.com/cognito/latest/developerguide/amazon-cognito-user-pools-using-tokens-verifying-a-jwt.html)
- S10: [How do I decode and verify the signature of an Amazon Cognito JSON Web Token?（re:Post）](https://repost.aws/knowledge-center/decode-verify-cognito-json-token)
- S11: [Token expiration（Cognito コンソールのヘルプ）](https://docs.aws.amazon.com/help-panel/cognito/latest/console/hp-token-expiration.html)
- S12: [Exchanging tokens for downstream services（Cognito 開発者ガイド）](https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-user-pools-token-exchange.html)、[What's new in Amazon Cognito](https://docs.aws.amazon.com/cognito/latest/developerguide/cognito-whats-new.html) <!-- check-docs: 残す 出典の題名は原文のまま -->
- S13: [Restrict access with VPC origins（CloudFront 開発者ガイド）](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/private-content-vpc-origins.html)
- S14: [code-server PR #6557（--disable-file-uploads）](https://github.com/coder/code-server/pull/6557)、[discussion #5886（ダウンロードの無効化）](https://github.com/coder/code-server/discussions/5886)
- S15: [code-server FAQ（Open VSX）](https://coder.com/docs/code-server/FAQ.md)
- S16: [Copying and pasting（Amazon DCV ユーザーガイド）](https://docs.aws.amazon.com/dcv/latest/userguide/using-copy-paste.html)
- S17: [Amazon WorkSpaces Secure Browser availability change](https://docs.aws.amazon.com/workspaces-web/latest/adminguide/workspaces-secure-browser-maintenance-mode.html)
- S18: [What are common Amazon EFS access point configurations?（re:Post）](https://repost.aws/knowledge-center/efs-access-point-configurations)
- S20: [Fallback（AgentCore Control API）](https://docs.aws.amazon.com/bedrock-agentcore-control/latest/APIReference/API_Fallback.html)、S4 のリリースノート（Gateway: model fallback）
- S21: [Legal and compliance（Claude Code 文書）](https://code.claude.com/docs/en/legal-and-compliance)
- S22: [On-behalf-of token exchange with AgentCore Identity](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/on-behalf-of-token-exchange.html)、[Implement on-behalf-of token exchange（AWS ブログ）](https://aws.amazon.com/blogs/machine-learning/implement-on-behalf-of-token-exchange-for-multi-tenant-agents-with-amazon-bedrock-agentcore-gateway/) <!-- check-docs: 残す 出典の題名は原文のまま -->
- S23: [Extending MCP support for Amazon Bedrock AgentCore Gateway（AWS ブログ）](https://aws.amazon.com/blogs/machine-learning/extending-mcp-support-for-amazon-bedrock-agentcore-gateway-2/)
- S24: [OAuth 2.0 authorization URL session binding](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/oauth2-authorization-url-session-binding.html)
- S25: [Connecting MCP servers to AgentCore Gateway using Authorization Code flow（AWS ブログ）](https://aws.amazon.com/blogs/machine-learning/connecting-mcp-servers-to-amazon-bedrock-agentcore-gateway-using-authorization-code-flow/)
- S26: [Propagate user authorization context in AI agents with Amazon Bedrock AgentCore（AWS ブログ）](https://aws.amazon.com/blogs/security/propagate-user-authorization-context-in-ai-agents-with-amazon-bedrock-agentcore/) <!-- check-docs: 残す 出典の題名は原文のまま -->
- S27: [Specify the authorization type and credentials to access the gateway target](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-building-adding-targets-authorization.html)
- S28: [Workload identity for AgentCore（IAM ユーザーガイド）](https://docs.aws.amazon.com/IAM/latest/UserGuide/workload-identity-agentcore.html)
- S29: [strands-agents/box（GitHub）](https://github.com/strands-agents/box)、[Policies](https://github.com/strands-agents/box/blob/main/docs/cli/policies.md)
- S33: [Rootless mode: Troubleshooting（Docker 文書）](https://docs.docker.com/engine/security/rootless/troubleshoot/)
- S34: [Secure ingress connectivity to Amazon Bedrock AgentCore Gateway using interface VPC endpoints（AWS ブログ）](https://aws.amazon.com/blogs/machine-learning/secure-ingress-connectivity-to-amazon-bedrock-agentcore-gateway-using-interface-vpc-endpoints/) <!-- check-docs: 残す 出典の題名は原文のまま -->
- S38: [Claude Code sandboxing（Anthropic）](https://www.anthropic.com/engineering/claude-code-sandboxing)
- S39: [Oversight Has a Capacity（arXiv 2606.08919）](https://arxiv.org/abs/2606.08919)
- S41: [Guardrails in policies（AgentCore 開発者ガイド）](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/policy-guardrails-in-policies.html)
- S42: [Manage end-user OAuth consent for AI agents with Amazon Bedrock AgentCore（AWS ブログ）](https://aws.amazon.com/blogs/machine-learning/manage-end-user-oauth-consent-for-ai-agents-with-amazon-bedrock-agentcore/) <!-- check-docs: 残す 出典の題名は原文のまま -->
- S43: [Create a consent portal with the AWS CLI（AgentCore 開発者ガイド）](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/identity-create-consent-portal.html)、[Release notes（Consent Portal for AgentCore Identity）](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/release-notes.html) <!-- check-docs: 残す 出典の題名は原文のまま -->
- S44: [Amazon Bedrock AgentCore Pricing（Identity）](https://aws.amazon.com/bedrock/agentcore/pricing/)
- S45: [Refresh tokens（Cognito 開発者ガイド）](https://docs.aws.amazon.com/cognito/latest/developerguide/amazon-cognito-user-pools-using-the-refresh-token.html)
- S46: [AdminUserGlobalSignOut（Cognito API リファレンス）](https://docs.aws.amazon.com/cognito-user-identity-pools/latest/APIReference/API_AdminUserGlobalSignOut.html)
- S47: [How AWS MCP Server works with IAM（AWS MCP Server ユーザーガイド）](https://docs.aws.amazon.com/agent-toolkit/latest/userguide/security_iam_service-with-iam.html)
- S48: [Setting up the AWS MCP Server（AWS MCP Server ユーザーガイド）](https://docs.aws.amazon.com/agent-toolkit/latest/userguide/getting-started-aws-mcp-server.html)
- S49: [Understanding the MCP Server tools（AWS MCP Server ユーザーガイド）](https://docs.aws.amazon.com/agent-toolkit/latest/userguide/understanding-mcp-server-tools.html)
- S50: [Use custom URLs by adding alternate domain names（CloudFront 開発者ガイド）](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/CNAMEs.html)
- S51: [Configuring networking for Lambda Web Functions（Lambda 開発者ガイド）](https://docs.aws.amazon.com/lambda/latest/dg/web-functions-networking.html)
- S52: [Quotas for configuring and running a WebSocket in API Gateway](https://docs.aws.amazon.com/apigateway/latest/developerguide/apigateway-execution-service-websocket-limits-table.html)
- S53: [Scope Best Practices（Curity）](https://curity.io/resources/learn/scope-best-practices)
- S54: [RFC 9068: JSON Web Token (JWT) Profile for OAuth 2.0 Access Tokens](https://rfc-editor.org/rfc/rfc9068.html)
- S56: [Policy conditions（AgentCore 開発者ガイド）](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/policy-conditions.html)
- S57: [Pre token generation Lambda trigger（Cognito 開発者ガイド）](https://docs.aws.amazon.com/cognito/latest/developerguide/user-pool-lambda-pre-token-generation.html)
- S58: [Use IAM condition keys with Amazon Bedrock AgentCore Gateway](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/security-gateway-condition-keys.html)
- S59: [Secure multi-tenant AI agents with Amazon Bedrock AgentCore resource-based policies（AWS ブログ）](https://aws.amazon.com/blogs/security/secure-multi-tenant-ai-agents-with-amazon-bedrock-agentcore-resource-based-policies/) <!-- check-docs: 残す 出典の題名は原文のまま -->
- S60: [Monitor AI coding agents with Amazon CloudWatch Coding Agent Insights](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/coding-agents-insights.html)、[Set up Claude Code OpenTelemetry metrics for Amazon CloudWatch](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/coding-agents-claude-code.html) <!-- check-docs: 残す 出典の題名は原文のまま -->
- S61: [Receive OTLP data（CloudWatch agent）](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/CloudWatch-Agent-OpenTelemetry-config-applications.html)、[Getting started（CloudWatch の OpenTelemetry）](https://docs.aws.amazon.com/AmazonCloudWatch/latest/monitoring/CloudWatch-OTLPGettingStarted.html)

## 付録 A. アイディアとの対応
最初のアイディアと、その後の指示の扱いを示す。

| アイディアと指示 | 判定 | この設計での扱い |
|---|---|---|
| credential と token を AI に見せない。Gateway と Identity を使う | 採用 | 上流の認証情報は Identity が持つ（4-6、4-7）。Gateway 用トークンは、別の OS ユーザーで動くトークンプロキシだけが持つ（4-11、5） |
| 利用者を Cognito のトークンで識別する。上流 IdP は置かない | 採用 | 4-1。PoC では MFA を使わない |
| 開発者ごとに EC2 を割り当てる | 採用 | 4-3 |
| Web 経由にし、持ち込みと持ち出しを制限する | 一部採用 | ファイル転送は PoC から止める。クリップボードは止めない（4-2） |
| 内部 ALB を PoC では省く | 採用 | CloudFront の VPC オリジンと中継の nginx 1 台（4-2） |
| 開発者のアクセス範囲を最小にする | 一部採用 | インバウンドと横移動は止める。外への通信の宛先は限らない（4-5、6） |
| VM の生存期間を最小にする | 採用 | 起動から終了まで（4-3） |
| ワークスペースを EFS に置く | 採用 | Docker のデータは除く（4-4） |
| rootless Docker を開放する | 採用 | AI も使える（4-10） |
| 推論と MCP を Gateway で束ねる。推論用と MCP 用を分ける | 採用 | AWS の参照設計と一致（4-6、4-7） |
| 推論の後ろに Bedrock と Anthropic を並べてフォールバックする | 修正 | いったん Bedrock だけにし、フォールバックは Bedrock の中で行う。サブスクリプションは規約上 Gateway の後ろに置けない（4-6） |
| インスタンスロールを最小にし、AWS の操作は AWS MCP Server に寄せる。2LO か OBO の例にする | 一部採用 | 2LO の例にする。OBO は AWS MCP Server が Cognito の JWT を受けないので使えない。実行ロールは参照だけ（4-3、4-8） |
| MCP サーバーまで開発者の ID を届ける | 採用 | OBO、3LO、2LO を使い分ける（4-8） |
| 同意ポータルは価値があれば使う | 採用 | AgentCore Identity の Consent portal を使う。自前では作らない（4-9） |
| Strands Box を使い、秘密の隠蔽は Gateway に寄せる | 一部採用 | 秘密の隠蔽は Gateway に寄せる（4-6、4-7）。段階 1 では Box を使わない（7 章） |
| 統制は止めすぎず、人がレビューしきれる量にする | 採用 | [統制の原則](../../docs/principles.md)。段階 1 での当てはめは 1-2 |
| git を使えるようにする | 採用 | HTTPS で使う。push 先は固定できない（4-12、6） |
