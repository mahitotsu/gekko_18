# 段階 1 の設計書: 秘密を AI から隠し、Gateway を通る呼び出しでは AI がほかの利用者を名乗れない形で ID を届ける

**この文書の読み手:** この開発環境を設計・承認するクラウドとセキュリティの技術者。AWS の基本（VPC、IAM、EC2）は知っていて、AgentCore は詳しくない人を想定する。段階 1 の構成、各判断の理由と退けた案、この構成で防げないことを書く。実装の手順書ではない。段階をまたぐ統制の原則は [統制の原則](../../docs/principles.md) に、PoC で確かめることは [段階 1 の検証計画](poc-plan.md) に書く。

## 要旨
- **範囲:** 段階 1 は、EC2、AgentCore Gateway、AgentCore Identity と、VM の中の OS ユーザーの分離だけで統制する。VM の中で AI のファイルや宛先を絞る仕組みは使わない。
- **柱 1、秘密を AI から隠す:** 上流の認証情報（モデルと MCP サーバーの先）は Gateway と Identity にだけ置き、VM に置かない。Gateway 用のトークンは、開発者と別の OS ユーザーで動くトークンプロキシだけが持つ。
- **柱 2、Gateway を通る呼び出しに ID を届ける:** 開発者の ID は、OBO、3LO、2LO で MCP サーバーまで届ける。Gateway を通る呼び出しでは、AI はほかの利用者を名乗れず、届く ID を書き換えられない。AI が開発者として動くことは止めない。Gateway を通らない経路（git の認証情報、IMDS）も、この柱の外にある（4-8）。
- **外への通信:** VM は Elastic IP でインターネットに出る。セキュリティグループは、プロトコルとポートだけで絞る。AI は git を HTTPS で使える。
- **防げないこと:** 任意の宛先への HTTPS、push 先のリポジトリの固定、AI による開発者のファイルの読み取りなどは、段階 1 では防げない。6 章に、防げない理由と、本来その制御を担う層を書く。

## 1. 背景と範囲
開発環境の中で AI エージェント（Claude Code など）がコードを書き、コマンドを実行するようになった。AI はプロンプトインジェクションで、意図しない操作（秘密の持ち出し、破壊的なコマンド、外部への送信）をしうる。この設計は、AWS 上に開発者ごとの隔離環境を作り、AI を統制する。

段階 1 では、外側の層（Gateway、Identity、ネットワーク、OS のユーザー）だけで、どこまで統制できるかを確かめる。各層には本来の役割だけを持たせ、役割の外のことは「防げない」と書く（[統制の原則](../../docs/principles.md) の 3 章）。

範囲は、認証、Web での接続、VM、永続ストレージ、ネットワークと、推論と MCP の Gateway、ID の伝搬である。VM の中の権限、rootless Docker、git も含む。CI/CD、リポジトリの権限設計、AI の出力の品質は範囲外とする。

### 1-1. 脅威モデル
この設計は、AI を信頼しない。開発者本人は信頼する。AI は、開発者と同じ VM で、開発者と同じ OS のユーザーで動く。止めたい行動と、段階 1 で止める層は次のとおり。

| 脅威 | 守る対象 | 段階 1 で止める層 |
|---|---|---|
| 認証情報を読んで外へ送る | モデルや外部 API の鍵、Gateway 用トークン | 上流の秘密は VM に置かない（Gateway と Identity）。Gateway 用トークンは別ユーザーのトークンプロキシだけが持つ（4-11） |
| 許可外の宛先へデータを送る | ソースコード、社内データ | 段階 1 では防げない（6 章） |
| ほかの利用者を名乗って下流のツールを呼ぶ | MCP サーバーの認可と監査の正しさ | AI はトークンを持たない。Gateway が Cognito の署名を検証し、下流には Gateway が交換・付与した ID だけを届ける。Gateway を通る呼び出しだけに効く（4-8） |
| 許可外のツールや破壊的な操作を呼ぶ | 外部サービス、リポジトリ | Gateway の Cedar ポリシー。Gateway を通る呼び出しだけに効く |
| 盗んだトークンを VM の外で使う | Gateway 経由の権限 | Gateway のリソースポリシー（VM の Elastic IP に限る） |
| 他の開発者の環境へ横移動する | 他の VM、EFS | セキュリティグループ、EFS のアクセスポイント、最小のインスタンスロール |

### 1-2. 統制の原則を、段階 1 では次のように当てはめる
[統制の原則](../../docs/principles.md) は、AI の操作を結果の重さで「止める」「任せる」「記録して機械が見る」の 3 段に分ける。段階 1 での中身は次のとおり。

| 段 | 段階 1 での中身 |
|---|---|
| 止める | 上流の認証情報と Gateway 用トークンを読ませない。Gateway で許可外のモデルとツールを止める。他人の VM と EFS に届かせない |
| 任せる | コードを書く、実行する、Docker を使う、git で clone と push をする、パッケージを取る |
| 記録して機械が見る | Gateway のログ、Policy の判定ログ、DNS Firewall のログ、VPC Flow Logs |

- **人のレビューの境目:** 変更の取り込み、書き込みのツールの許可（Cedar の変更）、上限の変更の 3 つである。変更の取り込みでは、GitHub のデフォルトブランチを保護し、merge は人が行う。本番のリソースには、段階 1 の VM から届かない。インスタンスロールに権限がないためである（4-3）。
- **段階 1 で調整できるもの:** MCP のツールの許可（Cedar）、レート制限、Claude Code の承認の 3 つ。外への通信の宛先は、宛先を見る層がないため調整できない（6 章）。

## 2. 目標と非目標
**目標:**
- G1: AI のプロセスから、Gateway の上流の認証情報（モデルの鍵、MCP サーバーの先のトークン）を読めない。
- G2: AI のプロセスからも、開発者の UID のほかのプロセスからも、Gateway 用トークンを読めない。
- G3: Gateway を通る推論とツール呼び出しは、すべて利用者と結び付けて記録され、ポリシーで許可されたものだけが通る。
- G4: 利用者は、第三者が検証できるトークン（Cognito の JWT）で識別され、必要な MCP サーバーまでその ID が届く。Gateway を通る呼び出しでは、AI はほかの利用者の ID を名乗れず、下流に届く ID を書き換えられない。
- G5: 開発者の手元と環境の間で、ファイルを移せない。
- G6: VM は使う間だけ存在し、作業内容は EFS に残る。

**非目標:**
- 外への通信を宛先で限ること。段階 1 では防げないことを、6 章に明示する。
- 画面の撮影や書き写しによる持ち出し。Web 接続の方式では技術的に止められないため、規程と監査で扱う。
- AI が書いたコードの正しさ。レビューと CI の役割とする。
- 検知だけで AI を統制すること。検知は任せる段を支える層で、止める段の代わりにはしない。

## 3. 秘密と ID の発行を VM の外に置き、VM の中は OS のユーザーで分ける
この方式は、「AI がいる場所」と「秘密がある場所」を分ける。AI は開発者ごとの EC2 で動く。上流の認証情報は、Gateway と Identity の側にある。VM にあるのは Gateway 用トークンだけで、それも開発者と別の OS ユーザーが持つ。

同じ分け方で、Gateway を通る呼び出しでは、AI がほかの利用者を名乗れなくなる。そこで下流に届く ID を作るのは、VM の外の Cognito、Identity、Gateway だけである。AI は、ほかの利用者のトークンも、下流宛てのトークンを作る材料も持たない。ただし、AI はトークンプロキシを通して自分の開発者として呼べる。Gateway を通らない経路では、開発者や VM のロールとして動ける（4-8）。

AWS の EKS 向けの参照設計は、ゲートウェイを「エージェントの唯一の出口」にし、ネットワークポリシーで迂回を塞ぐ（S1）。段階 1 は、秘密を置かない部分だけを取り入れ、迂回を塞ぐ層は持たない。AI は、Gateway を通らずにインターネットへ HTTPS で出られる。

![段階 1 では、推論とツールは Gateway を通り、git とパッケージは Gateway を通らずに外へ出る](figures/architecture.svg)

各層の本来の役割と、段階 1 で止めること・止めないことは次のとおり。

| 層 | 本来の役割 | 段階 1 で止めること | 止めないこと |
|---|---|---|---|
| 1. Web 接続（CloudFront、認証プロキシ、code-server） | 入口での認証と、VM の所有者の照合 | 他人の VM への接続、手元とのファイル転送 | クリップボード |
| 2. ネットワーク（セキュリティグループ、DNS Firewall） | インバウンドの制限、プロトコルとポートの制限、DNS クエリの制限 | 他の VM への接続、HTTPS 以外での送信、DNS を使った持ち出し | HTTPS の宛先 |
| 3. Gateway と Identity | 推論とツールの認可、認証情報の保管、ID の伝搬、記録 | 許可外のモデル・ツール・引数、上流の秘密の露出、使いすぎ | Gateway を通らない通信 |
| 4. VM の OS | ユーザーごとのファイルとプロセスの分離 | トークンの露出、sudo、管理者の設定の書き換え | 開発者の権限でできること（AI も同じ権限を持つ） |

## 4. 構成要素
各要素について、決定と根拠を書く。根拠の記号（S1 など）は 12 章の出典に対応する。

### 4-1. 利用者は Cognito だけで識別する
**決定:** 利用者の ID は Cognito ユーザープールだけで管理する。機能プランは Essentials 以上にする。MCP サーバーへの ID の伝搬で使うトークン交換が、Essentials 以上で使えるためである（S12）。MFA は本番で必須にする。PoC は、トークンが発行され、届くことを確かめるのが目的なので、MFA を使わない。

**第三者による検証:** Cognito のアクセストークンは、ユーザープールが公開する JWKS で署名を検証できる。AWS は検証に `aws-jwt-verify` を勧めている（S9）。トークンには `sub`、`username`、`client_id`、`scope`、グループを入れ、Gateway の Cedar ポリシーとレート制限で利用者を判定する材料にする。JWT の検証ライブラリは失効を確かめない（S10）。失効を即時に効かせたい処理は、有効期間を短くするか、サーバー側で確かめる。

アクセストークンの有効期間は 5 分から 1 日の間で設定でき、デフォルトは 60 分である（S11）。トークンの持ち方と更新は 5 章に書く。

### 4-2. Web 接続は CloudFront から EC2 に直接つなぎ、IDE は code-server にする
**決定:** PoC の入口は、CloudFront の VPC オリジンにする。VPC オリジンは、VPC の中の EC2 を直接オリジンにできる（S13）。ALB の固定費がかからず、CloudFront は使った分だけ課金される。

- **認証:** VM 上の認証プロキシが、Cognito（OIDC）で開発者を認証する。トークンの `sub` と、VM の所有者タグ（所有者の `sub`）が一致するときだけ通す。`username` は照合に使わない。利用者を消して同じ名前で作り直すと、別人でも同じ値になるためである。CloudFront の認証だけでは、他人の VM の URL を開けば届いてしまうためである。
- **IDE:** code-server（ブラウザで動く VS Code）を使う。`--disable-file-downloads` と `--disable-file-uploads` で、手元とのファイル転送を止める（S14）。
- **拡張機能:** code-server は Open VSX から拡張機能を入れる（S15）。Microsoft 製の一部の拡張機能は使えない。Claude Code はターミナルで動くので、影響は小さい。

**PoC で止められないもの:** code-server は手元のブラウザで動くので、クリップボードは止められない。クリップボードまで止める必要があるかを本番の前に判断し、必要なら画面転送の方式に移る。

| 本番の候補 | 止められるもの | 欠点 |
|---|---|---|
| Amazon DCV の Web クライアントとデスクトップの IDE | クリップボード、ファイル転送（S16） | VM に GUI が要り、VM が重くなる |
| WorkSpaces Applications と Chrome イメージ | クリップボード、ダウンロード（S17） | インスタンス時間の課金。VM とは別にストリーミング用の環境を持つ |

**WorkSpaces Secure Browser は使わない:** Secure Browser は、2026-10-29 から新規の顧客を受け付けていない（S17）。既存の顧客でなければ使えない。

### 4-3. VM は開発者ごとに使う間だけ起動し、権限を最小にする
**決定:** 開発者ごとに 1 台の EC2 を割り当てる。

- **イメージ:** EC2 Image Builder で作った固定の AMI から起動する。VM の中で OS を更新せず、AMI を作り直して入れ替える。
- **生存期間:** サインインで起動し、セッション終了、一定時間の無操作、上限時間のどれかで終了（terminate）する。起動と終了は、VM の外の部品（以下、VM の管理）が受け持つ。VM の管理は、終了したときにリフレッシュトークンも失効させる（5 章）。停止（stop）ではなく終了にすると、VM に残ったものが次に持ち越されない。上限時間は 1 営業日を目安に、PoC で決める。PoC では、one-time のスポットインスタンスを使う。
- **メタデータ:** IMDSv2 を必須にし、ホップ数の上限（hop limit）を 1 にする。コンテナから IMDS に届かなくなる。
- **インスタンスロール:** SSM、ログ送信、EFS のマウントだけを許す。Bedrock の呼び出し権限は付けない。AI は、インターネットに出られても Bedrock を直接は呼べない。
- **OS の権限:** 開発者に sudo を与えない。VM の中の OS ユーザーの分け方は 4-11 に書く。

インスタンスロールの認証情報は、IMDS を通して VM の上のどのプロセスからも読める。AI からも読める（6 章）。このため、ロールを最小にする。

### 4-4. 永続ストレージは利用者ごとの EFS アクセスポイントにする
**決定:** ワークスペースは EFS に置く。利用者ごとにアクセスポイントを作り、ルートディレクトリと POSIX ユーザーを固定する（S18）。EFS のファイルシステムポリシーで、その利用者の VM のロールからだけマウントを許す。保存時と転送時の暗号化、バックアップを有効にする。

EFS に置かないものを決めておく。Docker のデータ（4-10）、トークン、`~/.aws` などの認証情報は、VM のローカルに置き、VM と一緒に消す。

### 4-5. ネットワークは Elastic IP で外に出し、プロトコルとポートだけで絞る
**決定:** VM ごとに Elastic IP を付け、インターネットゲートウェイ経由で外に出す。インターフェイス型の VPC エンドポイントと NAT ゲートウェイは使わない。どちらも時間で課金されるためである（[統制の原則](../../docs/principles.md) の 5 章）。S3 には、無料のゲートウェイ型の VPC エンドポイントを使う。

- **セキュリティグループ:** インバウンドは、CloudFront の VPC オリジンからだけ許す。同じセキュリティグループからのインバウンドも許さない。開発者 A の VM の AI が、B の VM の code-server や開発用のサーバーに届かないようにするためである。アウトバウンドは、HTTPS（TCP 443）をどこへでも、EFS（TCP 2049）を VPC の中へ許す。セキュリティグループには、プロトコルとポートだけを持たせ、宛先の制御は持たせない。
- **DNS Firewall:** Route 53 Resolver DNS Firewall で、許可したドメイン以外の名前解決を止める。役割は、DNS クエリに情報を載せる持ち出しを塞ぐことである。IP アドレスを直接指定した接続は止めないので、宛先を限る層とは扱わない（6 章）。
- **Gateway 側の制限:** AgentCore Gateway のエンドポイントは、デフォルトではインターネットに公開される。トークンを盗まれると、失効するまでどこからでも使える。Gateway にリソースポリシーを付け、VM の Elastic IP（`aws:SourceIp`）以外からの呼び出しを拒否する。Gateway は全員で共有するので、許す IP は全開発者の VM の Elastic IP になる。このため、ある開発者のトークンは、ほかの開発者の VM からも使える。Gateway がこの条件を受け付けることは、CDK を直す作業で確かめる。

**VPC オリジンとパブリックサブネット:** CloudFront の文書は、VPC オリジンの EC2 をプライベートサブネットに置く前提で書かれている（S13）。Elastic IP を付けた、パブリックサブネットの EC2 をオリジンにできるかは、文書に書かれていない。PoC の最初に確かめる（検証計画の C1）。できなければ、VM をプライベートサブネットに戻し、外への通信を安価な NAT インスタンスに通す。

VPC には、どちらの場合もインターネットゲートウェイを付ける。CloudFront の VPC オリジンが、VPC に付いていることを求めるためである（S13）。

### 4-6. 推論は Bedrock だけを Gateway の後ろに置き、Bedrock の中でフォールバックする
**決定:** 推論用の Gateway を 1 つ作り、inference target には Bedrock だけを置く。推論のための API キーは持たない。

**Gateway 経由の推論:** inference target では、クライアントは Gateway に対して認証し、モデル提供者への認証は Gateway が代行する。Bedrock、OpenAI、Anthropic などの提供者を 1 つの入口で束ね、Anthropic 形式と OpenAI 形式の API を受け付ける（S2）。Gateway は、Bedrock を Gateway 自身の IAM ロールで呼ぶ（S1）。このため、次の 2 点が IAM の外に移る。

- **モデルの制限:** 利用者ごとに使えるモデルと提供者は、IAM ではなく Cedar ポリシーで書く。
- **監査:** CloudTrail には Gateway のロールが残り、利用者は残らない。利用者との結び付けは、Gateway のログと Policy の判定ログで取る。

**フォールバック:** Gateway の model fallback で、Bedrock のモデルが失敗したら、Bedrock の別のモデルか、別の推論プロファイルに切り替える。フォールバック先は 2 つまで指定でき、デフォルトでは 5XX、接続エラー、最初のバイトまでのタイムアウトで発動する（S20）。切り替えは最初のバイトを返す前だけで、ストリーミングの応答が始まった後は切り替えない（S20）。

**Claude の定額プランは使わない:** 定額プランは Pro、Max などのサブスクリプションを指す。Anthropic の規約は、その認証（OAuth）の用途を、Anthropic 製アプリの通常の利用に限る（S21）。第三者がサブスクリプションの認証情報でリクエストを流すことを禁じている。Claude.ai の認証情報やセッショントークンの収集・保管・仲介も禁じている（S21）。`claude setup-token` のトークンを Identity に保管して Gateway が付ける構成は、この保管と仲介に当たる。組織が自分の Anthropic の API キーを、自分の利用者のために設定することは認めている（S21）。API キーを Gateway の後ろに足すかは、いったん保留する（11 章）。

**レート制限:** Gateway のレート制限を、JWT の `sub`（利用者）ごとにかける。推論では毎分の入出力トークン数を、全ターゲットではリクエスト数と同時接続数を制限できる（S4）。レート制限は、一時的な障害のときにはリクエストを通す（fail open）と公式に書かれている（S4）。このため、レート制限を費用を抑える唯一の手段にはしない。

**プロンプト攻撃の検査:** AgentCore Policy に Bedrock Guardrails の条件を書くと、Gateway が推論とツールのリクエストと応答を検査する。東京リージョンでも使える（S41）。
- **リクエスト:** `permit` と `forbid` の条件に Guardrails を書き、プロンプトインジェクションなどの点数がしきい値を超えたら拒否する。検査する箇所（直近のメッセージだけか、会話のすべてか）は、ポリシーのデータパスで決める（S41）。
- **応答:** `interruptOutput` で応答を途中で止める。ストリーミングの応答も止められるが、すでに受け取った部分は残る（S41）。
- **限界:** 検査は機械学習の点数なので、同じ内容でも結果が揺れる。検査が結果を返せないときは拒否する（fail closed）。このため、Guardrails の可用性とクォータが Gateway に効く（S41）。

### 4-7. MCP 用 Gateway は、上流の認証情報を Identity に預け、ツールをデフォルトで拒否する
**決定:** MCP 用の Gateway を推論用とは別に 1 つ作る。AWS の参照設計も、ポリシー・予算・認証情報が違うことを理由に、モデル用とツール用のエンドポイントを分けている（S1）。同じ参照設計は「エージェントごとに Gateway を作らない」とも書く。監査点が分散するためである。この設計でも、利用者ごとに Gateway を作らず、2 つの Gateway を全員で共有し、ポリシーで分ける。

- **認証情報の置き場所:** MCP サーバーの先の API キーや OAuth のクライアント情報は、Identity の credential provider に登録する。Gateway はターゲットを呼ぶときに認証情報を付け、AI には渡さない（S5、S6）。
- **ツールの許可:** AgentCore Policy（Cedar）を Gateway に付ける。Cedar はデフォルトで拒否し、ツールごと、引数の条件ごとに許可を書ける（S7）。破壊的なツール（リポジトリの削除、強制 push など）は、全員に `forbid` を書く。`forbid` はどの `permit` より強い（S1）。

ポリシーは Git で管理し、レビューを通してから反映する。最初は判定を記録するだけの `LOG_ONLY` モードで動かし、記録を見てから `ENFORCE` モードに切り替える。`ENFORCE` が効いているかは、成功している呼び出しを対象に `forbid` を追加し、その呼び出しが拒否されることで確かめる（S1）。

### 4-8. MCP サーバーまでの ID の伝搬は、相手によって 3 つの方式を使い分ける
**決定:** 開発者の ID を MCP サーバーまで届ける方式は、相手で選ぶ。方式は OBO、3LO、2LO の 3 つで、2LO は利用者のコンテキストを足すかどうかで 2 通りに分かれる。この 4 パターンをすべて PoC で確かめる（[段階 1 の検証計画](poc-plan.md)）。

| パターン | MCP サーバーに届くもの | 使う相手 | 要る部品 |
|---|---|---|---|
| OBO（トークン交換） | 交換した JWT。`sub` が開発者、`aud` が MCP サーバー | 自社の MCP サーバー | Cognito のトークン交換、Identity の OBO 設定 |
| 3LO（認可コード） | 外部 SaaS が開発者ごとに発行したトークン | GitHub などの外部 SaaS | Consent portal |
| 2LO と利用者のコンテキスト | サービスのトークンと、利用者を示すクレームかヘッダー | 開発者の ID を監査にだけ使う相手 | Cognito の M2M クライアント、リクエストインターセプター |
| 2LO | サービスのトークンだけ | 開発者の ID が要らないツール | Identity の API キープロバイダーか、OAuth2 の client credentials |

**OBO を自社の MCP サーバーの標準にする:** Gateway は、開発者の JWT を MCP サーバー宛ての JWT に交換する。交換は Identity を通して行う（S22、S23）。交換したトークンでも、開発者の `sub` は引き継がれる（S23）。Cognito は 2026-11-12 から RFC 8693 のトークン交換に対応し、仲介者を `act` クレームで示せる（S12）。利用者の同意の操作が要らないので、AI の作業が同意待ちで止まらない。前提は、Essentials 以上の機能プランと、アカウントでのトークン交換の有効化である（S12）。トークンエンドポイントで交換するときは、Managed Login のドメインも要る（S12）。このアカウントでトークン交換が有効なことは、事前確認で確かめた（[事前確認の記録](../../archive/docs/poc-results.md)）。

**交換できるスコープ:** 交換で得られるスコープは、元のトークンと、交換するアプリクライアントの両方にあるものだけである（S12）。ユーザー名とパスワードで直接得たトークン（Managed Login を通さないもの）は、`aws.cognito.signin.user.admin` のスコープしか持たない。このため、開発者のサインインは Managed Login の OAuth で行い、MCP サーバーのスコープを求めておく。

![Gateway が開発者の JWT を MCP サーバー宛ての JWT に交換して届ける](figures/obo-sequence.svg)

**3LO は外部 SaaS に使う:** 外部 SaaS は、開発者ごとの同意で発行したトークンで判定する。開発者は、Consent portal で前もって同意するか、ツールの呼び出しの途中で返る認可 URL から同意する（4-9）。認可 URL は 10 分だけ有効である（S25）。途中で同意するときは、MCP クライアントが MCP の 2025-11-25 版と URL elicitation に対応している必要がある（S1）。前もって同意しておけば、この対応は要らない。

**2LO に利用者のコンテキストを足す:** サービスとして認証するトークンに、利用者を示すクレームを入れる。または、リクエストインターセプター（Lambda）が利用者のヘッダーを足す（S8、S26）。インターセプターは、クライアントが送った利用者の値（ヘッダーか引数）を捨て、Gateway が検証した JWT の `sub` から作り直す。クライアントの値を捨てられることは、出典では確かめていない。PoC の C17 で確かめる前提とする。MCP サーバーは、Gateway のサービスのトークンが付いたリクエストで、インターセプターが作り直した値だけを信頼する。この方式は ID を Gateway の主張として届けるだけで、署名はない。このため、開発者の ID での認可には使わず、監査の記録に使う。

**Gateway を通る呼び出しで、AI がほかの利用者を名乗れない理由:** どの方式でも、下流に届く ID は VM の外で作られる。方式ごとの根拠は次のとおり。

| 方式 | AI が偽ろうとしたとき | 止める仕組み |
|---|---|---|
| すべて（Gateway の入口） | 偽の JWT を作る。ほかの利用者のトークンを使う | Gateway が Cognito の署名を検証する。AI はトークンを持たず、トークンプロキシは自分の開発者のトークンしか付けない（4-11、C34） |
| OBO | MCP サーバー宛ての JWT を自分で手に入れる | 交換には、Identity に登録したアプリクライアントの認証情報が要り、AI は持たない。MCP サーバーは署名、`iss`、`aud` を検証するので、Gateway を通らずに直接呼んでも ID として扱われない（C35） |
| 3LO | ほかの利用者の同意を自分に結び付ける | Consent portal が同意した人を Cognito で認証し、Identity が、ツールを呼んだ人と同じかを確かめる（4-9、C15） |
| 2LO と利用者のコンテキスト | 利用者のヘッダーやツールの引数で別人を名乗る | インターセプターが利用者の値を作り直す（C17 で確かめる前提）。MCP サーバーは、Gateway のサービスのトークンがない呼び出しの値を信じない（C35） |

この表が効くのは、Gateway を通る呼び出しだけである。次の 3 つは止めない。

- **開発者として呼ぶ:** AI はトークンプロキシを呼べるので、自分の開発者として下流を呼べる（4-11）。下流からは、開発者本人の操作と AI の操作を区別できない。区別が要る操作は、Cedar で書き込みを止めるか、人のレビューの境目に置く（1-2）。
- **git の認証情報を使う:** AI は開発者のホームにある git の認証情報を読める。盗めば、Gateway を通らずに、VM の外からでも開発者として GitHub を操作できる（6 章の 3 行目）。認証情報の権限を検証用の組織に限り、被害の範囲を小さくする（4-12）。
- **IMDS の認証情報を使う:** AI は IMDS からインスタンスロールの認証情報を読み、VM のロールとして AWS を呼べる（6 章の 5 行目）。ロールの権限を最小にして、被害の範囲を小さくする（4-3）。

**使わない方式:**
- **JWT パススルー（`JWT_PASSTHROUGH`）:** HTTP ターゲットでしか使えず、MCP ターゲットには使えない（S27）。開発者の JWT を下流にそのまま渡すと、受け取った側がそのトークンで別のサービスを呼べてしまう。
- **JWT-SVID:** Gateway 自身の ID を示すトークンで、開発者の ID は届かない（S28）。

### 4-9. 3LO の同意は、AgentCore Identity の Consent portal で受ける
**決定:** 3LO の同意と、同意した人の結び付け（session binding）は、AgentCore Identity の Consent portal に任せる。コールバックを自前では作らない。Consent portal は、Gateway ごとに 1 つ作るマネージドな Web の画面で、利用者は IdP でサインインし、外部 SaaS ごとに同意する（S42）。この設計では、MCP 用 Gateway に 1 つ作り、IdP は Cognito にする。

開発者は、次の 2 つの場面で同意する（S42）。

- **前もって同意する:** 開発者がポータルを開き、Cognito でサインインして、GitHub に接続する。AI がツールを呼ぶ時点でトークンが保管済みなので、AI の作業が同意待ちで止まらない。
- **ツールの呼び出しの途中で同意する:** 未接続のツールを AI が呼ぶと、Identity が認可 URL を返す。開発者が GitHub で同意すると、ブラウザはポータルに戻る。戻り先は、Gateway のターゲットに設定した `<ポータルの URL>/connect/callback` である。

どちらの場面でも、ポータルが Cognito で開発者を認証し、`CompleteResourceTokenAuth` を呼ぶ（S42）。Identity は、同意した人と、ツールを呼んだ人が同じときだけ、GitHub のトークンをその開発者のものとして保管する（S24）。この照合がないと、開発者 A の認可 URL を B が開いて同意したとき、B の GitHub の権限が A の AI に渡る。

**前提:** Gateway の受信認証が JWT であること、IdP が `openid` のスコープを許すこと（S43）。ポータル用に、次の 3 つを作る（S42、S43）。

- Cognito のアプリクライアント（認可コード、クライアントシークレットつき）
- そのクライアントを登録した、Identity の OAuth2 credential provider
- ポータルの実行ロール

東京リージョンで使えることは、`ListConsentPortals` が成功したことで確かめた。Gateway を通して使う Identity には、追加の料金がかからない（S44）。

**PoC で確かめること:** ポータル用のアプリクライアントを、Gateway が許可するクライアントに加える必要があるかは分かっていない。ポータルで保管したトークンが、トークンプロキシを通したツールの呼び出しで、同じ開発者のものとして使われるかも、文書からの推定である。どちらも PoC の C14 で確かめる。OBO と 2LO では同意の操作がないので、ポータルは要らない。

### 4-10. rootless Docker は開発者に渡し、AI も同じ権限で使える
**決定:** 開発者には rootless の Docker を使わせる。AI は開発者と同じ OS のユーザーで動くので、AI も Docker を使える。段階 1 では止めない。Docker で得られるのは開発者の権限の範囲で、コンテナからの通信も VM と同じセキュリティグループと DNS Firewall を通るためである（6 章）。

Docker の公式文書は、rootless の制約として次を挙げる（S33）。
- データの置き場所（data-root）に NFS を使えない。EFS は NFS なので、Docker のデータは VM のローカルの EBS に置く。VM を終了すると消え、イメージは取り直す。
- 1024 未満のポートを公開できない。
- Ubuntu 24.04 以降は、AppArmor の設定が要る。

### 4-11. VM の中は OS のユーザーで分け、Gateway 用トークンは別ユーザーだけが持つ
**決定:** VM の中を 3 つの OS ユーザーに分ける。Gateway 用トークンは、開発者とは別のユーザーで動くトークンプロキシだけが持つ。Claude Code は、推論と MCP のリクエストを、`127.0.0.1` で待つトークンプロキシに送る。

トークンを開発者の UID のプロセスに置くと、同じ UID のほかのプロセスから読める。Linux では、同じ UID のプロセスは、ほかのプロセスの環境変数を `/proc/<pid>/environ` から読める。段階 1 では AI も開発者の UID で動くので、トークンを開発者の UID に置くと、AI がそのまま読める。

![段階 1 の EC2 の中では、Claude Code は開発者のユーザーで動き、トークンは tokenproxy ユーザーだけが持つ](figures/vm-inside.svg)

| OS ユーザー | 動かすもの | 書けるもの | トークン |
|---|---|---|---|
| root（管理者） | 認証プロキシ、VM の設定 | Gateway 向けの設定、Claude Code の管理設定、拡張機能 | 持たない |
| `tokenproxy` | トークンプロキシ | なし | 持つ |
| 開発者 | code-server、ターミナル、rootless Docker、Claude Code | ワークスペース、ホームディレクトリ | 読めない |

- **管理者の設定:** Gateway 向けの設定と Claude Code の管理設定は、所有者を root にし、開発者からは読み取り専用にする。開発者の権限で動くコード（AI を含む）にこれらを書き換えられると、次の起動からその内容が効いてしまうためである。
- **sudo:** 開発者に与えない。sudo があると、認証プロキシ、DNS の設定、トークンのファイルを開発者の手で変えられる。Amazon Linux 2023 の `ec2-user` はデフォルトで sudo を使える（wheel グループ）。AMI に、sudo のない開発者用のユーザーを別に作る。
- **拡張機能:** code-server の拡張機能は、管理者が AMI に入れたものだけにする。拡張機能のディレクトリの所有者を root にし、開発者が入れられないようにする。拡張機能は開発者の権限で何でもでき、サプライチェーン攻撃の入口になるためである。
- **トークンプロキシ:** `127.0.0.1` だけで待ち受け、推論用と MCP 用の Gateway の URL にだけ転送する。トークンのファイルは、所有者を root にし、`tokenproxy` ユーザーだけが読めるようにする。

**残ること:** 開発者の UID で動くプロセスは、AI を含めて、トークンプロキシを呼べる。開発者として Gateway を使えるが、Cedar とレート制限は開発者の権限の範囲で効く。トークンそのものは読めないので、VM の外や VM の終了後には使えない。この分け方で開発者の UID からトークンが見えないことは、事前確認で確かめた（[事前確認の記録](../../archive/docs/poc-results.md)）。本物の Gateway での確認は、PoC の C3 で行う。

### 4-12. AI は git を HTTPS で使い、GitHub の操作は MCP でも行う
**決定:** AI も開発者も、git（clone、commit、push）を HTTPS で使う。Issue、PR、レビューのコメントは、MCP 用 Gateway の GitHub の MCP サーバーでも扱う。MCP のトークンは、3LO で開発者ごとに Identity が持つ（4-8）。

- **push 先は固定できない:** git の通信は HTTPS で、リポジトリは URL のパスにしか現れない。パスは TLS の中にあり、セキュリティグループと DNS Firewall からは見えない。このため、AI が組織の外のリポジトリへ push することは、段階 1 では防げない（6 章）。
- **git の認証情報:** 開発者が git に使う認証情報は、開発者のホームに置く。AI も同じ UID なので読める（6 章）。認証情報の権限は、検証用の組織のリポジトリに限る。限れば、自分たちのリポジトリへの誤操作を小さくできる。攻撃者が自分のトークンで自分のリポジトリへ push させることは、限っても止まらない。
- **人のレビューの境目:** デフォルトブランチを保護し、PR のレビューなしに反映できなくする。AI の変更は、作業ブランチへの push と PR までにする。

**MCP だけにする案は採らない:** GitHub の MCP は GitHub の API を呼ぶ道具で、clone や手元の履歴の操作（diff、log、rebase）はできない。git が使えなければ、開発ができない。

## 5. Gateway 用トークンは、開発者とは別の OS ユーザーで動くトークンプロキシだけが持つ
Gateway に提示するトークンの扱いは、この設計で最も重い判断である。AI は Gateway を呼ぶためにトークンを使うが、トークンを読めると持ち出せる。段階 1 では AI が開発者の UID で動くので、トークンを開発者の UID から読めない場所に置くことが、G2 を満たす唯一の手段になる。

**採る案:** トークンの取得、付与、取り直しを、次の 2 つの部品で分担する（4-11）。

| 部品 | OS ユーザー | 役割 |
|---|---|---|
| 認証プロキシ | root | 開発者のサインインで、Cognito のアクセストークンとリフレッシュトークンを得る。`sub` を照合し、2 つのトークンを、トークンプロキシだけが読めるファイルに置く |
| トークンプロキシ | `tokenproxy` | Gateway へのリクエストにアクセストークンを付ける。アクセストークンの期限の前に、リフレッシュトークンで取り直す。取り直したトークンはメモリーにだけ持ち、ファイルには書かない |

トークンプロキシは、取り直しに、認証プロキシと同じアプリクライアントの ID とシークレットを使う。これらも、`tokenproxy` ユーザーだけが読めるファイルに置く。

**VM の終了時の失効:** VM の管理が、VM が終了したときに、所有者の `sub` を指定して Cognito の `AdminUserGlobalSignOut` を呼ぶ。これで、その利用者のリフレッシュトークンは取り直しに使えなくなる（S46）。次の 2 点から、この形にする。

- **確実に失効させる:** 呼ぶきっかけは、EC2 の状態が終了（terminated）に変わったイベントにする。VM の中の停止処理で失効させる形では、スポットインスタンスの中断や強制終了のときに、処理が動かずに終わることがある。イベントにすれば、終了の仕方によらず失効させられる。
- **トークンを持たずに失効させる:** VM の管理はリフレッシュトークンそのものを持たない。このため、トークンを指定する失効（`/oauth2/revoke`）ではなく、利用者を指定する失効を使う。

この形には、次の 2 つの限界がある。

- **ほかのセッションも失効する:** 失効はその利用者のすべてのトークンに及び、Consent portal など、ほかのセッションでもサインインし直しになる。
- **アクセストークンは残る:** 発行済みのアクセストークンは、期限（デフォルトで 60 分）まで Gateway に受け付けられる。Gateway は JWT を署名で検証し、Cognito に失効を問い合わせないためである（4-1、S46）。その間も、Gateway のリソースポリシーが、VM の Elastic IP 以外からの呼び出しを拒否する。ただし、ほかの開発者の VM の Elastic IP からは使える（4-5、検証計画の C38）。

`AdminUserGlobalSignOut` を呼ぶ権限は VM の管理にだけ与え、インスタンスロールには与えない。

**`sub` の運び方:** 開発者の `sub` は、Cognito が署名したアクセストークンのクレームに入っている。トークンプロキシはトークンの中身を読まない。AI が付けた `Authorization` を捨てて、ファイルのトークンに付け替えるだけである。Gateway が署名を検証して `sub` を取り出し、Cedar、レート制限、記録、OBO の交換に使う。`sub` の正しさを支えるのは、次の 2 つである。

- Cognito の署名があるので、トークンの中の `sub` を書き換えられない。
- 認証プロキシは、トークンの `sub` が VM の所有者タグと一致するときだけ、トークンをファイルに置く（4-2）。このため、VM には所有者のトークンしか置かれない。

トークンのファイルが持つのは、最後のサインインで得た 1 組（アクセストークンとリフレッシュトークン）だけである。サインインし直すと上書きする。

**この案の弱点:**
- **自前の部品:** トークンプロキシは、自前で作って運用する部品になる。トークンプロキシが取り直せることは、PoC の C6 で確かめる。
- **開発者として呼べる:** 開発者の UID のプロセスはトークンプロキシを呼べるので、開発者として Gateway を使うことは防げない（4-11）。
- **リフレッシュトークンのローテーション:** 段階 1 では、Cognito のアプリクライアントでローテーションを有効にしない。有効にすると、取り直すたびに新しいリフレッシュトークンが返り、古いものは最大 60 秒の猶予の後に使えなくなる（S45）。有効にするときは、トークンプロキシが新しいリフレッシュトークンをメモリーに持ち替える必要がある。持ち替えないと、2 回目の取り直しで失敗する。ローテーションしても、最初のサインインから数えたリフレッシュトークンの期限は延びない（S45）。

| 案 | トークンを読めるもの | トークンの更新 | 採否 |
|---|---|---|---|
| A. 別ユーザーのトークンプロキシが付ける | `tokenproxy` ユーザーと root だけ | トークンプロキシが期限前に取り直す | 採る |
| B. 開発者の UID のプロセスが付ける | 開発者の UID のプロセス（AI を含む） | 実装による | 退ける。段階 1 では AI がそのまま読める |
| C. Gateway を IAM 認証にし、SigV4 で署名する | ― | リクエストごとに署名するので不要 | 退ける。Gateway は Cognito の利用者を識別できない |
| D. AI が自分でトークンを取る | AI | できる | 退ける。AI がトークンを読める |

どの案でも、トークンが VM の外に出たときの備えは Gateway のリソースポリシーである。Elastic IP 以外からの呼び出しは拒否される（4-5）。

## 6. 段階 1 で防げないこと
次の脅威は、段階 1 の構成では防げない。理由は、本来その制御を担う層が、段階 1 にないためである。役割に合わない層（セキュリティグループ、DNS Firewall）に担わせることはしない（[統制の原則](../../docs/principles.md) の 3 章）。PoC では、各行が実際に防げないことも確かめ、この表の正しさを保つ。

| 防げない脅威 | 段階 1 で防げない理由 | 本来担う層 | PoC |
|---|---|---|---|
| AI が任意の宛先へ HTTPS で送る。IP アドレスの直接指定も含む。パッケージの取得元も限れない | セキュリティグループはプロトコルとポートの層、DNS Firewall は名前解決の層で、宛先への接続を見ない | 宛先を見る層（forward proxy、Network Firewall など） | C27 |
| AI が組織の外のリポジトリへ push する | リポジトリは URL のパスにしか現れず、パスは TLS の中にある | URL のパスを見る層（TLS を解く forward proxy など） | C28 |
| AI が開発者のファイル（git の認証情報を含む）を読む | AI は開発者の UID で動き、OS は UID でしかファイルを分けない | AI のプロセスだけを絞るサンドボックス | C29 |
| AI が見えない仕掛け（`.git/hooks`、`.vscode` の設定）を残し、開発者の git や IDE がそれを実行する | 同じ UID なので書ける。ただし AI はもともと開発者の権限を持ち、新たに得る権限はない。残るのは、EFS に残った仕掛けが次のセッションでも動くこと | AI のプロセスだけを絞るサンドボックス（書き込みの禁止） | C30 |
| AI が IMDS からインスタンスロールの認証情報を読む | ホップ数の上限 1 は、VM の上のプロセスを止めない | OS（iptables の owner の条件で、root 以外のユーザーを止める）、IAM（インスタンスの認証情報を VM の外で使わせない条件キー） | C31 |
| AI が Docker でコンテナを起動する | rootless Docker は開発者の UID のもので、AI も同じ UID で動く | AI のプロセスだけを絞るサンドボックス（Docker のソケットを見せない） | C32 |

この表の 1 行目から、段階 1 では lethal trifecta（信頼できない入力、機微なデータ、外への通信）の 3 本目を断てていない（[統制の原則](../../docs/principles.md) の 1 章）。このため、段階 1 の PoC では機密のコードを扱わない。

## 7. 代替案とトレードオフ
| 論点 | 採る案 | 退けた案 | 退けた理由 | 採る案の欠点 |
|---|---|---|---|---|
| AI の操作の統制 | 結果の重さで 3 段に分ける | すべてを人が承認する。検知だけにする | 承認は数が増えると中身を見なくなる（S38、S39）。検知だけでは、外に出た秘密を取り戻せない | 任せる段の安全を、記録と境目のレビューに頼る |
| 段階 1 の層 | 外側の層だけで作る | VM の中で AI を絞るサンドボックス（Strands Box など）も入れる | 層が混ざると、どの層が何を止めているかが分からない。Box は preview で、仕様が変わりうる（S29） | 外への通信を限れない |
| 宛先の制御 | 持たず、防げないと明示する | セキュリティグループの IP の範囲や、DNS Firewall で宛先を限る | 役割に合わない。AWS と GitHub の IP の範囲は広く変わりやすい。DNS Firewall は IP の直接指定を止めない | 持ち出しを止められない |
| 外への経路 | VM ごとの Elastic IP | インターフェイス型の VPC エンドポイントで経路をなくす。NAT ゲートウェイ | どちらも時間で課金される。GitHub のためにインターネットへの経路はいずれ要る | VM がパブリック IP を持つ |
| GitHub の操作 | git と MCP の両方 | git を禁じて MCP だけにする | MCP では clone も手元の履歴の操作もできず、開発できない | push 先を固定できない |
| 3LO の同意 | Consent portal | 自前のコールバック（Lambda の関数 URL） | session binding はセキュリティ上重い部品で、自前で作ると作り込みと運用が要る。Consent portal は追加の料金がかからない（S44） | ポータル用のアプリクライアント、credential provider、実行ロールが増える。Gateway 1 つにポータルは 1 つ |
| 秘密の置き場所 | Gateway と Identity | VM から Secrets Manager を参照する | VM にある秘密は、VM の中のコードから読める | Gateway が全員の秘密を持つ、最も価値の高い標的になる |
| Gateway の数 | 推論用と MCP 用の 2 つを全員で共有 | 1 つにまとめる、利用者ごとに作る | 1 つではポリシーと上限が混ざる。利用者ごとでは監査点が分散する | 利用者の分離を Cedar に頼る |
| ID の管理 | Cognito だけ | IAM Identity Center などの上流 IdP と連携 | この設計の要件は Cognito だけで満たせ、連携の部品を増やす理由がない | 社内の ID 基盤と二重管理になりうる |
| PoC の入口 | CloudFront の VPC オリジン | 内部 ALB、WorkSpaces Secure Browser | ALB は固定費がかかる。Secure Browser は新規の顧客を受け付けていない（S17） | クリップボードを止められない |
| IDE | code-server | DCV とデスクトップの IDE、Coder、JetBrains のリモート開発 | DCV は VM が重い。Coder は管理サーバーの固定費がかかる。JetBrains は手元にクライアントが要る | Microsoft 製の一部の拡張機能が使えない |
| 推論の提供者 | Bedrock だけ | サブスクリプションの `setup-token` を Gateway の後ろに置く。Anthropic の API キーを足す | 1 つ目は規約が禁じる保管と仲介に当たる（S21）。2 つ目は保留 | Bedrock 全体の障害には備えられない |
| MCP サーバーまでの ID の伝搬 | OBO、3LO、2LO を相手で使い分ける | JWT パススルー | MCP ターゲットで使えず、受け取った側がトークンを使い回せる（S27） | 3 つの方式を運用する |
| VM の終了時のリフレッシュトークンの失効 | VM の外の VM の管理が、EC2 の終了のイベントで `AdminUserGlobalSignOut` を呼ぶ | VM の中の停止処理が `/oauth2/revoke` を呼ぶ | スポットインスタンスの中断や強制終了では、停止処理が動かずに終わることがある | 利用者のほかのセッションも失効する。発行済みのアクセストークンは期限まで残る |
| Gateway 用トークンの持ち主 | 別の OS ユーザーのトークンプロキシ | 開発者の UID のプロセス | AI が同じ UID で動くので、そのまま読める | トークンプロキシを自前で作る。開発者の UID からトークンプロキシを呼べる |
| 何もしない（AI を禁止する） | ― | 開発環境で AI を使わせない | 目的（AI を安全に使わせる）を満たさない | ― |

## 8. セキュリティ、可観測性、運用、費用
- **セキュリティ:** 4 層の役割は 3 章の表のとおり。Gateway と Identity は全員の秘密と権限を持つため、変更権限を管理者に限り、設定変更を CloudTrail で監視する。
- **可観測性:** 利用者ごとの記録は、Gateway のログと Policy の判定ログで取る。Gateway を通らない通信は、VPC Flow Logs と DNS Firewall のログに、宛先の IP と名前だけが残る。利用者とリポジトリは分からない。記録は、許可リストの調整者と監査担当が見る（[統制の原則](../../docs/principles.md) の 2 章）。
- **運用:** Cedar ポリシーの変更は、反映まで最大 15 分かかる（S34）。特定の利用者を緊急に止めたいときは、その利用者のレート制限を 0 にする方が速い。レート制限の変更は 30 秒以内に反映される（S4）。
- **費用:** 時間で課金されるものは、EC2、Elastic IP、EBS である。CloudFront、Gateway、Lambda、Cognito、Bedrock、DNS Firewall は使った分だけ課金される。Consent portal を含む Identity は、Gateway を通して使う限り追加の料金がかからない（S44）。固定費を理由に採らなかった選択肢は、[統制の原則](../../docs/principles.md) の 5 章に残す。

## 9. リスクと対策
6 章に書いた「防げないこと」は、ここには重ねて書かない。

| リスク | 影響 | 対策 |
|---|---|---|
| パブリックサブネットの EC2 を VPC オリジンにできない | 段階 1 の入口が成り立たない | PoC の C1 で最初に確かめる。できなければ、プライベートサブネットと NAT インスタンスに戻す（4-5） |
| AI がワークスペースを壊す（ファイルの削除、誤った変更） | 作業が失われる | 任せる段の操作として、git と EFS のバックアップで戻す |
| モデル提供者へのコードの送信 | 推論の入力として、Bedrock にコードが渡る | 推論用 Gateway の Cedar で、使えるモデルを限る |
| PoC ではクリップボードを止められない | 手元のブラウザにコードを写せる | PoC の参加者と扱うコードを限る。本番の前に画面転送の方式を選ぶ |
| 開発者の UID のプロセスが、トークンプロキシを通して Gateway を使う | AI が書いたコードも、開発者として Gateway を使える | トークンプロキシは Gateway の URL にだけ転送する。Cedar とレート制限は開発者の権限の範囲で効く。トークンは読めないので、VM の外では使えない |
| 開発者のトークンに MCP サーバーのスコープがない | OBO の交換が失敗する | サインインのときに、MCP サーバーのスコープを求める（4-8） |
| 許可した MCP ツールを使った持ち出し | 許可した宛先（Issue、PR のコメントなど）に社内データが書かれる | 書き込み系のツールは引数の条件つきで許可する。Gateway のログで宛先と内容を追える |
| Gateway の設定の誤り | 利用者の分離が崩れ、他人のツールや上限を使える | `permit` には必ず principal を書く。`ENFORCE` が効くことを `forbid` で確かめる |

## 10. 移行と展開
新規の構築なので、既存の環境からの切り替えはない。次の順で段階的に広げる。

1. **PoC（数人）:** CloudFront、EC2、EFS、Cognito、Gateway 2 つ、Identity を作る。Cedar は `LOG_ONLY` モードで始め、`ENFORCE` の確認の前に `ENFORCE` モードに切り替える。確かめることと合格の基準は [段階 1 の検証計画](poc-plan.md) に書く。
2. **試行（1 チーム）:** レート制限をかける。クリップボードを止める方式を選んで加える。
3. **展開:** VM の起動と終了を自動にし、AMI の更新を定期にする。

## 11. 未決事項
- クリップボードまで止める必要があるか。必要なら、DCV と WorkSpaces Applications のどちらにするか（4-2）。
- 推論の提供者に、Anthropic の API キーを足すか。Bedrock 全体の障害に備えるときに考える（4-6）。

東京リージョン（ap-northeast-1）での提供状況と、inference target を作れたことは、[事前確認の記録](../../archive/docs/poc-results.md) にある。

## 12. 出典
取得日は、S1〜S34 が 2026-12-15、S38、S39、S41〜S46 が 2026-12-16。本文の記号（S1 など）は、次の一覧に対応する。番号は前の版から引き継いだので、欠番がある。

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

## 付録 A. アイディアとの対応
最初のアイディアと、その後の指示の扱いを示す。

| アイディアと指示 | 判定 | この設計での扱い |
|---|---|---|
| credential と token を AI に見せない。Gateway と Identity を使う | 採用 | 上流の認証情報は Identity が持つ（4-6、4-7）。Gateway 用トークンは、別の OS ユーザーで動くトークンプロキシだけが持つ（4-11、5） |
| 利用者を Cognito のトークンで識別する。上流 IdP は置かない | 採用 | 4-1。PoC では MFA を使わない |
| 開発者ごとに EC2 を割り当てる | 採用 | 4-3 |
| Web 経由にし、持ち込みと持ち出しを制限する | 一部保留 | ファイル転送は PoC から止める。クリップボードは本番の前に判断（4-2） |
| 内部 ALB を PoC では省く | 採用 | CloudFront の VPC オリジン（4-2） |
| 開発者のアクセス範囲を最小にする | 一部 | インバウンドと横移動は止める。外への通信の宛先は限らない（4-5、6） |
| VM の生存期間を最小にする | 採用 | 起動から終了まで（4-3） |
| ワークスペースを EFS に置く | 採用 | Docker のデータは除く（4-4） |
| rootless Docker を開放する | 採用 | AI も使える（4-10） |
| 推論と MCP を Gateway で束ねる。推論用と MCP 用を分ける | 採用 | AWS の参照設計と一致（4-6、4-7） |
| 推論の裏に Bedrock と Anthropic を並べてフォールバックする | 修正 | いったん Bedrock だけにし、フォールバックは Bedrock の中で行う。サブスクリプションは規約上 Gateway の後ろに置けない（4-6） |
| MCP サーバーまで開発者の ID を届ける | 採用 | OBO、3LO、2LO を使い分け、4 パターンを PoC で確かめる（4-8） |
| 同意ポータルは価値があれば使う | 採用 | AgentCore Identity の Consent portal を使う。自前では作らない（4-9） |
| Strands Box を使い、秘密の隠蔽は Gateway に寄せる | 一部採用 | 秘密の隠蔽は Gateway に寄せる（4-6、4-7）。段階 1 では Box を使わない（7 章） |
| 統制は止めすぎず、人がレビューしきれる量にする | 採用 | [統制の原則](../../docs/principles.md)。段階 1 での当てはめは 1-2 |
| git を使えるようにする | 採用 | HTTPS で使う。push 先は固定できない（4-12、6） |
