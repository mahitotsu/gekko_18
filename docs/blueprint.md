# AI の出口を Gateway に一本化し、秘密を VM の外に置く隔離開発環境（設計書）

**この文書の読み手:** この開発環境を設計・承認するクラウドとセキュリティの技術者。AWS の基本（VPC、IAM、EC2）は知っていて、AgentCore と Strands Box は詳しくない人を想定する。構成の方式と、各判断の理由・退けた案・残るリスクを書く。実装の手順書ではない。PoC で何をどう確かめるかは [PoC の検証計画](poc-plan.md) に書く。

## 要旨
- **解くこと:** 開発者ごとに隔離した環境を Web で渡し、環境内で動く AI の危険な行動を、後から検知するのではなく、その場で止める。止められない部分は被害の範囲を小さくする。
- **採る方式:** 上流（モデルと MCP の先）の資格情報は AgentCore Gateway と AgentCore Identity にだけ置く。AI の出口は、VPC endpoint を通る 2 つの Gateway（推論用と MCP 用）に絞る。Strands Box は VM の中の 2 層目の防御にする。Box は preview なので、Box がなくても秘密と出口が守られる構成にする。利用者は Cognito だけで識別する。
- **主体の伝搬:** 開発者の主体を MCP サーバーまで届ける。自社の MCP サーバーには OBO（Cognito のトークン交換）、外部 SaaS には 3LO、主体が要らないツールには 2LO を使う。
- **推論と入口:** 推論用 Gateway の後ろには、いったん Bedrock だけを置く。失敗時は、Gateway の model fallback で Bedrock の別のモデルか推論プロファイルに切り替える。PoC の入口は ALB を置かず、CloudFront から EC2 の code-server に直接つなぐ。
- **トークン:** Gateway 用のトークンは、開発者と別の OS ユーザーで動く「トークンの代理」だけが持つ。AI も、開発者の権限で動くコードも、トークンを読めない。

## 1. 背景と範囲
開発環境の中で AI エージェント（Claude Code、Kiro CLI など）がコードを書き、コマンドを実行するようになった。AI はプロンプトインジェクションで、意図しない操作（秘密の持ち出し、破壊的なコマンド、外部への送信）をしうる。この設計は、AWS 上に開発者ごとの隔離環境を作り、AI の行動を実行の時点で制限する方式を決める。

範囲は、認証、Web での接続、VM、永続領域、ネットワーク、推論と MCP の Gateway、主体の伝搬、VM 内の AI の制御、rootless Docker である。CI/CD、ソースコードの管理、AI の出力の品質は範囲外とする。

### 1-1. 脅威モデル
この設計は、AI を信頼しない。開発者本人は原則として信頼するが、意図的な持ち出しは難しくする。AI は、開発者と同じ VM で、開発者の権限の一部を持って動く。止めたい行動と、守る対象は次のとおり。

| 脅威 | 守る対象 | 主に止める層 |
|---|---|---|
| 認証情報を読んで外へ送る | モデルや外部 API の鍵、トークン | 上流の秘密は VM に置かない（Gateway と Identity）。Gateway 用トークンは別ユーザーのトークンの代理だけが持つ（4-12） |
| 許可外の宛先へデータを送る | ソースコード、社内データ | ネットワークと Box |
| 許可外のツールや破壊的な操作を呼ぶ | 外部サービス、リポジトリ | Gateway の Cedar ポリシー |
| 盗んだトークンを VPC の外で使う | Gateway 経由の権限 | Gateway のリソースポリシー（VPC endpoint 限定） |
| 他の開発者の環境や AWS へ横移動する | 他の VM、AWS アカウント | VM の分離、最小のインスタンスロール |

## 2. 目標と非目標
**目標:**
- G1: AI のプロセスから、Gateway の上流の資格情報（モデルの鍵、MCP 先のトークン）を読めない。
- G2: AI の外向きの通信は、2 つの Gateway と、許可したパッケージ取得先にしか届かない。
- G3: Gateway を通る推論とツール呼び出しは、すべて利用者と結び付けて記録され、ポリシーで許可されたものだけが通る。
- G4: 利用者は、第三者が検証できるトークン（Cognito の JWT）で識別され、必要な MCP サーバーまでその主体が届く。
- G5: 開発者の手元と環境の間で、ファイルを移せない。クリップボードは本番の前に判断する（4-2）。
- G6: VM は使う間だけ存在し、作業内容は EFS に残る。

**非目標:**
- 画面の撮影や書き写しによる持ち出しは防がない。Web 接続の方式では技術的に止められないため、規程と監査で扱う。
- AI が書いたコードの正しさは保証しない。レビューと CI の役割とする。
- 検知（GuardDuty、ログ分析）は主役にしない。止める統制の補完として置く。

## 3. 方式の概要
この方式は、「AI がいる場所」と「秘密と出口がある場所」を分ける。AI は、開発者ごとの EC2 で、Strands Box の中に入れて動かす。EC2 のサブネットには NAT もなく、インターネットへの経路もない。AI が外部と通信できる経路は、VPC endpoint を通るものだけである。行き先は 2 つの AgentCore Gateway と、パッケージ取得用の CodeArtifact と ECR である。上流の資格情報は、Gateway と AgentCore Identity の側にある。

この構成は、AWS が公開する EKS 向けの参照設計と同じ考え方である。参照設計は、ゲートウェイを「エージェントの唯一の出口」にし、ネットワークポリシーで迂回を塞ぐ。理由として「モデルが生成したコードは、その場所にあるものを何でも読めるので、その環境に置かれていない認証情報は盗まれない」と述べている（S1）。

![VM の AI は 2 つの Gateway にしか出られず、上流の資格情報は Gateway の側にある](figures/architecture.svg)

止める統制は、次の 4 層に分かれる。外側の層ほど、AI から設定を変えにくい。層 1 の認証プロキシは VM 上にあるが、VM の管理者の権限で動かし、Box の中の AI からは触れられないようにする。

| 層 | 置き場所 | 止めること |
|---|---|---|
| 1. Web 接続 | CloudFront、VM 上の認証プロキシ、code-server | 他人の VM への接続、手元とのファイル転送 |
| 2. ネットワーク | VPC endpoint、DNS Firewall | Gateway とパッケージ取得先以外への通信 |
| 3. Gateway | AgentCore Gateway、Policy、Identity | 許可外のモデル・ツール・引数、秘密の露出、使いすぎ |
| 4. VM 内 | Strands Box、OS の権限 | 許可外のファイル・コマンド・宛先、トークンの露出 |

## 4. 構成要素
各要素について、決定と根拠を書く。根拠の記号（S1 など）は [11. 出典](#11-出典) に対応する。

### 4-1. 利用者は Cognito だけで識別する
**決定:** Cognito ユーザープールを利用者 ID の正本にし、MFA を必須にする。機能プランは Essentials 以上にする。MCP サーバーへの主体の伝搬で使うトークン交換が、Essentials 以上で使えるためである（S12）。

**第三者による検証:** Cognito のアクセストークンは、ユーザープールが公開する JWKS で署名を検証できる。AWS は検証に `aws-jwt-verify` を勧めている（S9）。トークンには `sub`、`username`、`client_id`、`scope`、グループを入れ、Gateway の Cedar ポリシーとレート制限で利用者を判定する材料にする。JWT の検証ライブラリは失効を確かめない（S10）。失効を即時に効かせたい処理は、有効期間を短くするか、サーバー側で確かめる。

アクセストークンの有効期間は 5 分から 1 日の間で設定でき、既定は 60 分である（S11）。トークンの持ち方と更新は [5. Gateway 用トークンの扱い](#5-gateway-用トークンは開発者とは別の-os-ユーザーで動くトークンの代理だけが持つ) に書く。

### 4-2. Web 接続は CloudFront から EC2 に直接つなぎ、IDE は code-server にする
**決定:** PoC の入口は、CloudFront の VPC origin にする。VPC origin は、プライベートサブネットの EC2 を直接 origin にできる（S13）。ALB の固定費がかからず、CloudFront は使った分だけ課金される。

- **認証:** VM 上の認証プロキシが、Cognito（OIDC）で開発者を認証する。認証した利用者と、VM の所有者タグが一致するときだけ通す。CloudFront の認証だけでは、他人の VM の URL を開けば届いてしまうためである。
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
- **生存期間:** サインインで起動し、セッション終了、一定時間の無操作、上限時間のどれかで終了（terminate）する。停止（stop）ではなく終了にすると、VM に残ったものが次に持ち越されない。上限時間は 1 営業日を目安に、PoC で決める。
- **メタデータ:** IMDSv2 を必須にし、応答のホップ数を 1 にする。コンテナから IMDS に届かなくなる。
- **インスタンスロール:** SSM、ログ送信、EFS のマウントだけを許す。Bedrock の呼び出し権限は付けない。
- **OS の権限:** 開発者に sudo を与えない。VM の中の OS ユーザーの分け方は [4-12](#4-12-box-の外もos-ユーザーを分けて権限を最小にする) に書く。

インスタンスロールの資格情報は、IMDS を通して VM の中のどのプロセスからも読める。AI からも読める前提で、ロールを最小にする。加えて、Box のポリシーで IMDS のアドレス（169.254.169.254）への接続を禁じる。

### 4-4. 永続領域は利用者ごとの EFS アクセスポイントにする
**決定:** 作業領域は EFS に置く。利用者ごとにアクセスポイントを作り、ルートディレクトリと POSIX ユーザーを固定する（S18）。EFS のファイルシステムポリシーで、その利用者の VM のロールからだけマウントを許す。保存時と転送時の暗号化、バックアップを有効にする。

EFS に置かないものを決めておく。Docker のデータ（[4-10](#4-10-rootless-docker-は開発者に渡して-ai-には渡さない)）、トークン、`~/.aws` などの資格情報、Box の実行時ファイル（`~/.strands/box/r/` など）は、VM のローカルに置き、VM と一緒に消す。

### 4-5. ネットワークは NAT を置かず、出口を VPC endpoint に限る
**決定:** 開発用のサブネットには、NAT ゲートウェイを置かず、インターネットへの経路も作らない。外への通信は、次の VPC endpoint だけを通る。

VPC にはインターネットゲートウェイを付ける。CloudFront の VPC origin が、VPC に付いていることを求めるためである（S13）。このゲートウェイは origin への経路に使われず、ルート表を変える必要もない（S13）。開発用のサブネットのルート表には、インターネットゲートウェイへのルートを足さない。

| 用途 | 通り道 |
|---|---|
| 推論とツールの呼び出し | AgentCore の interface endpoint（Gateway 用） |
| パッケージの取得 | CodeArtifact（npm、PyPI などの公開リポジトリへの外部接続を持つ）（S19） |
| コンテナイメージの取得 | ECR（公開レジストリのプルスルーキャッシュ） |
| 運用 | SSM、CloudWatch Logs、EFS、S3（ゲートウェイ型） |

Bedrock の endpoint は、開発用のサブネットに置かない。置くと、AI が Gateway を迂回して Bedrock を直接呼ぶ道ができる。Route 53 Resolver DNS Firewall で、許可したドメイン以外の名前解決を止め、DNS を使った持ち出しを塞ぐ。GitHub などの外部サービスに直接つなぐかは、本番の前に決める（10 章）。許す場合は、インターネットへの経路と Network Firewall のドメイン許可リストを足し、G2 を改める。

**VM どうしの通信を禁じる:** VM のセキュリティグループは、受信を CloudFront の VPC origin からだけ許す。同じセキュリティグループからの受信は許さない。開発者 A の VM の AI が、B の VM の code-server や開発用のサーバーに届かないようにするためである。

**Gateway 側の制限:** AgentCore Gateway のエンドポイントは、既定ではインターネットに公開される。トークンを盗まれると、失効するまでどこからでも使える。Gateway にリソースポリシーを付け、指定した VPC endpoint（`aws:SourceVpce`）を通らない呼び出しを拒否する（S1）。組織全体で強制するなら、リソースコントロールポリシー（RCP）で同じ条件をかけられる（S3）。

### 4-6. 推論は Bedrock だけを Gateway の後ろに置き、Bedrock の中でフォールバックする
**決定:** 推論用の Gateway を 1 つ作り、inference target には Bedrock だけを置く。推論のための API キーは持たない。

**Gateway 経由の推論:** inference target では、クライアントは Gateway に対して認証し、モデル提供者への認証は Gateway が代行する。Bedrock、OpenAI、Anthropic などの提供者を 1 つの入口で束ね、Anthropic 形式と OpenAI 形式の API を受け付ける（S2）。Gateway は、Bedrock を Gateway 自身の IAM ロールで呼ぶ（S1）。このため、次の 2 点が IAM の外に移る。

- **モデルの制限:** 利用者ごとに使えるモデルと提供者は、IAM ではなく Cedar ポリシーで書く。
- **監査:** CloudTrail には Gateway のロールが残り、利用者は残らない。利用者との結び付けは、Gateway のログと Policy の判定ログで取る。

**フォールバック:** Gateway の model fallback で、Bedrock のモデルが失敗したら、Bedrock の別のモデルか、別の推論プロファイルに切り替える。フォールバック先は 2 つまで指定でき、既定では 5XX、接続エラー、最初のバイトのタイムアウトで発動する（S20）。切り替えは最初のバイトを返す前だけで、ストリーミングの応答が始まった後は切り替えない（S20）。

**Claude のサブスクリプション（Pro、Max などの定額プラン）は使わない:** Anthropic の規約は、サブスクリプションの認証（OAuth）の用途を限る。Anthropic 製アプリの通常の利用に限られる（S21）。第三者がサブスクリプションの認証情報を通して要求を流すこと、Claude.ai の資格情報やセッショントークンを収集・保管・仲介することを禁じている（S21）。`claude setup-token` のトークンを Identity に保管して Gateway が付ける構成は、この保管と仲介に当たる。組織が自分の Anthropic の API キーを、自分の利用者のために設定することは認めている（S21）。API キーを Gateway の後ろに足すかは、いったん保留する（10 章）。

**使いすぎの制限:** Gateway のレート制限を、JWT の `sub`（利用者）ごとにかける。推論では毎分の入出力トークン数を、全ターゲットでは要求数と同時接続数を制限できる（S4）。レート制限は、一時的な障害のときには要求を通す（fail open）と公式に書かれている（S4）。このため、レート制限を費用を抑える唯一の手段にはしない。

**プロンプト攻撃の検査:** AgentCore Policy から Bedrock Guardrails の検査を推論に適用できる。EKS の参照設計の説明では、新しく加わったメッセージ（利用者の入力とツールの結果）を検査し、ストリーミングの応答は検査しない（S1）。

### 4-7. MCP 用 Gateway は、上流の資格情報を Identity に預け、ツールを既定で拒否する
**決定:** MCP 用の Gateway を推論用とは別に 1 つ作る。AWS の参照設計も、ポリシー・予算・認証情報が違うことを理由に、モデル用とツール用のエンドポイントを分けている（S1）。同じ参照設計は「エージェントごとに Gateway を作らない」とも書く。監査点が分散するためである。この設計でも、利用者ごとに Gateway を作らず、2 つの Gateway を全員で共有し、ポリシーで分ける。

- **資格情報の置き場所:** MCP 先の API キーや OAuth のクライアント情報は、AgentCore Identity の credential provider に登録する。Gateway はターゲットを呼ぶときに資格情報を付け、AI には渡さない（S5、S6）。
- **ツールの許可:** AgentCore Policy（Cedar）を Gateway に付ける。Cedar は既定で拒否し、ツールごと、引数の条件ごとに許可を書ける（S7）。破壊的なツール（リポジトリの削除、強制 push など）は、全員に `forbid` を書く。`forbid` はどの `permit` より強い（S1）。

ポリシーは Git で管理し、レビューを通してから反映する。最初は判定を記録するだけのモード（`LOG_ONLY`）で動かし、記録を見てから強制モード（`ENFORCE`）に切り替える。強制が効いているかは、成功している呼び出しを対象に `forbid` を追加し、その呼び出しが拒否されることで確かめる（S1）。

### 4-8. MCP サーバーまでの主体の伝搬は、相手によって 3 つの方式を使い分ける
**決定:** 開発者の主体を MCP サーバーまで届ける方式は、相手で選ぶ。方式は OBO、3LO、2LO の 3 つで、2LO は利用者の文脈を足すかどうかで 2 通りに分かれる。この 4 パターンをすべて PoC で確かめる（[PoC の検証計画](poc-plan.md)）。

| パターン | MCP サーバーに届くもの | 使う相手 | 要る部品 |
|---|---|---|---|
| OBO（トークン交換） | 交換した JWT。`sub` が開発者、`aud` が MCP サーバー | 自社の MCP サーバー | Cognito のトークン交換、Identity の OBO 設定 |
| 3LO（認可コード） | 外部 SaaS が開発者ごとに発行したトークン | GitHub などの外部 SaaS | 同意の戻り先 |
| 2LO と利用者の文脈 | サービスのトークンと、利用者を示すクレームかヘッダー | 主体は監査にだけ使う相手 | Cognito の M2M クライアント、要求インターセプター |
| 2LO | サービスのトークンだけ | 主体が要らないツール | Identity の API キー provider か、OAuth2 の client credentials |

**OBO を自社の MCP サーバーの標準にする:** Gateway は、開発者の JWT を MCP サーバー宛ての JWT に交換する。交換は Identity を通して行う（S22、S23）。交換したトークンでも、開発者の `sub` は引き継がれる（S23）。Cognito は 2026-11-12 から RFC 8693 のトークン交換に対応し、仲介者を `act` クレームで示せる（S12）。利用者の同意の操作が要らないので、AI の作業が同意待ちで止まらない。前提は、Essentials 以上の機能プランと、アカウントでのトークン交換の有効化である（S12）。トークンエンドポイントで交換するときは、Managed Login のドメインも要る（S12）。このアカウントでトークン交換が有効なことは、PoC の事前確認で確かめた（[PoC の結果](poc-results.md)）。

**交換できるスコープ:** 交換で得られるスコープは、元のトークンと、交換するアプリクライアントの両方にあるものだけである（S12）。ユーザー名とパスワードで直接得たトークン（Managed Login を通さないもの）は、`aws.cognito.signin.user.admin` のスコープしか持たない。このため、開発者のサインインは Managed Login の OAuth で行い、MCP サーバーのスコープを求めておく。

![Gateway が開発者の JWT を MCP サーバー宛ての JWT に交換して届ける](figures/obo-sequence.svg)

**3LO は外部 SaaS に使う:** 外部 SaaS は、開発者ごとの同意で発行したトークンで判定する。Identity が認可 URL を返し、開発者がブラウザで同意する（S24）。同意の後、利用者側が用意した HTTPS のエンドポイントが `CompleteResourceTokenAuth` を呼び、同意した人と要求した人が同じかを確かめて結び付ける（S24）。認可 URL は 10 分だけ有効である（S25）。MCP クライアントは、MCP の 2025-11-25 版と URL elicitation に対応している必要がある（S1）。

**2LO に利用者の文脈を足す:** サービスとして認証するトークンに、利用者を示すクレームを入れる。または、要求インターセプター（Lambda）が利用者のヘッダーを足す（S8、S26）。MCP サーバー側では、ヘッダーの値を Gateway が付けたものとして信頼する必要がある。主体での認可には使わず、監査の記録に使う。

**使わない方式:**
- **JWT のそのままの転送（JWT_PASSTHROUGH）:** HTTP ターゲットでしか使えず、MCP ターゲットには使えない（S27）。開発者の JWT を下流にそのまま渡すと、受け取った側がそのトークンで別のサービスを呼べてしまう。
- **JWT-SVID:** Gateway 自身の主体を示すトークンで、開発者の主体は届かない（S28）。

### 4-9. 同意の戻り先は 3LO のときだけ、最小の作りにする
**決定:** 汎用の「同意ポータル」は作らない。3LO で必須になる「同意の戻り先」だけを作る。

同意の戻り先は、外部 SaaS で同意した開発者のブラウザが、最後に戻ってくる HTTPS のエンドポイントである。3LO の流れは次のとおり（S24）。

1. AI が GitHub などのツールを初めて呼ぶと、Identity が認可 URL を返す。
2. 開発者が認可 URL をブラウザで開き、GitHub で同意する。
3. ブラウザが同意の戻り先に来る。戻り先は Cognito で開発者を認証し、`CompleteResourceTokenAuth` を呼ぶ。
4. Identity は、同意した人と、ツールを呼んだ人が同じときだけ、GitHub のトークンをその開発者のものとして保管する。

この照合がないと、開発者 A の認可 URL を B が開いて同意したとき、B の GitHub の権限が A の AI に渡る。Lambda の関数 URL のような従量課金の部品で足りる。OBO と 2LO では同意の操作がないので、同意の戻り先は要らない。

### 4-10. rootless Docker は開発者に渡して AI には渡さない
**決定:** 開発者には rootless の Docker を使わせる。AI（Box の中）には Docker のソケットを見せない。

Docker のソケットに触れられるプロセスは、任意のコンテナを起動できる。Box の中の AI にソケットを渡すと、Box のファイルとネットワークの制限の外でコマンドを実行できる。Box の文書には、Box の中から Docker を使う方法の記載がない（S32）。

Docker の公式文書は、rootless の制約として次を挙げる（S33）。
- データの置き場所（data-root）に NFS を使えない。EFS は NFS なので、Docker のデータは VM のローカルの EBS に置く。VM を終了すると消え、イメージは ECR のキャッシュから取り直す。
- 1024 未満のポートを公開できない。
- Ubuntu 24.04 以降は、AppArmor の設定が要る。

### 4-11. Strands Box は VM の中の 2 層目にし、AI の宛先とファイルを限る
**決定:** AI エージェントは、Strands Box の中で動かす。Box の役割は、AI が読み書きできるファイル、実行できるコマンド、接続できる宛先を、Dogwood ポリシー（既定拒否）で限ることである（S29）。上流の資格情報の管理と出口の統制の主役は、Gateway とネットワークにする。

VM の中で Box に入れて動かすのは、Claude Code だけである。認証プロキシ、code-server、rootless Docker、Box の出口プロキシ、トークンの代理は、Box の外で動く。Box の出口プロキシは、Box の中からの通信を Box の外で受け、宛先のポリシーを当てる Box の部品である。

![Box の中の Claude Code は、トークンの代理を通して Gateway を呼ぶ。トークンはトークンの代理のユーザーだけが持つ](figures/vm-inside.svg)

**Gateway への経路:** Box の中から Gateway を直接は呼ばせない。Claude Code の推論と MCP の接続先を、`host.box.internal` の決まったポートに向ける。Box は、この名前への要求を VM の `127.0.0.1` に届ける（S30）。そこで待ち受ける「トークンの代理」がトークンを付け、Gateway に HTTPS で送る（4-12、5 章）。Box のポリシーでは、このポートへの接続だけを許す。

Box にも、外向きの要求にトークンを付ける機能（秘密注入）がある（S30）。この設計では使わない。秘密注入では、トークンは `box run` を起動した開発者のプロセスに入り、開発者の UID のコードから読めるためである（5 章）。

Box の Linux 版は、ユーザー・マウント・プロセス・ネットワークなどの名前空間、権限（capability）の削除、`no_new_privs`、seccomp で隔離する（S31）。Claude Code、Codex、Kiro CLI 向けの設定（pack）がある（S29）。

**Box の中から見えなくするもの:**
- rootless Docker のソケット（[4-10](#4-10-rootless-docker-は開発者に渡して-ai-には渡さない)）
- IMDS（169.254.169.254）
- `~/.aws`、`~/.ssh`、トークンを置いたファイル

**Box の制約:** 公式文書が挙げる制約のうち、この設計に効くものは次のとおり（S32）。
- Box は preview である。2026-12-15 時点の最新版は v0.4.1。
- Box の中のプログラムは、ポートで待ち受けられない。AI が開発用サーバーを起動して試す使い方はできない。
- AI がプロジェクトに書いたファイル（`.git/hooks`、`package.json`、`Makefile`、エージェントの設定ファイルなど）は、後で Box の外で、開発者の権限で実行されうる。
- 公式の Linux の試験記録は、EKS 上の Amazon Linux 2023 などで、素の EC2 の記録はない。素の EC2 で起動することは、PoC の事前確認で確かめた（[PoC の結果](poc-results.md)）。
- インストーラーは利用状況を外部に送る。`box telemetry off` で止める。

Box が破られても、Gateway の上流の資格情報は VM になく（4-6、4-7）、VM にある Gateway 用トークンは VPC の外では使えない（4-5）。Box は、被害をさらに小さくする層として位置づける。

### 4-12. Box の外も、OS ユーザーを分けて権限を最小にする
**決定:** VM の中を 3 つの OS ユーザーに分ける。Gateway 用トークンは、開発者とは別のユーザーで動くトークンの代理だけが持つ。

トークンを開発者の UID のプロセスに置くと、Box の外で動く同じ UID のほかのプロセスから読める。Linux では、同じ UID のプロセスは、ほかのプロセスの環境変数を `/proc/<pid>/environ` から読める。読めるのは、code-server の端末で実行したコマンド、拡張機能、rootless Docker のコンテナ、開発者が実行したスクリプトである。AI がプロジェクトに書いたコードを開発者が Box の外で実行すると（`npm test`、`make` など）、そのコードもトークンを読める。

| OS ユーザー | 動かすもの | 書けるもの | トークン |
|---|---|---|---|
| root（管理者） | 認証プロキシ、VM の設定 | Box のポリシー、Gateway 向けの設定、Git フックの置き場所、拡張機能 | 持たない |
| トークンの代理のユーザー（`tokenproxy`） | トークンの代理 | なし | 持つ |
| 開発者 | code-server、端末、rootless Docker、Box の出口プロキシ、Box の中の Claude Code | 作業領域、ホームディレクトリ | 読めない |

- **管理者の持ち物:** Box のポリシーと Gateway 向けの設定は、root の持ち物にし、開発者からは読み取り専用にする。開発者の権限で動くコードにこれらを書き換えられると、次に Box を起動したときにその内容が効いてしまうためである。Git の `core.hooksPath` の先も同じにする。
- **sudo:** 開発者に与えない。sudo があると、認証プロキシ、Box のポリシー、DNS の設定を変えられ、層 1 と層 4 を開発者の手で外せる。Amazon Linux 2023 の `ec2-user` は既定で sudo を使える（wheel グループ）。AMI に、sudo のない開発者用のユーザーを別に作る。
- **拡張機能:** code-server の拡張機能は、管理者が AMI に入れたものだけにする。拡張機能の置き場所を root の持ち物にし、開発者が入れられないようにする。拡張機能は開発者の権限で何でもでき、サプライチェーン攻撃の入口になるためである。
- **トークンの代理:** `127.0.0.1` だけで待ち受け、推論用と MCP 用の Gateway の URL にだけ転送する。トークンのファイルは、root の持ち物にし、トークンの代理のユーザーだけが読めるようにする。
- **Box の外の通信:** Box の外のプロセスも、ネットワークの層では Box と同じ宛先（Gateway、CodeArtifact、ECR）に届く。トークンを読めないので、Gateway を直接は呼べない。

**残ること:** 開発者の UID で動くプロセスは、トークンの代理を呼べる。AI が書いたコードを開発者が Box の外で実行すると、そのコードも開発者として Gateway を使える。ただし、トークンそのものは読めないので、VM の外や VM の終了後には使えない（8 章）。

この分け方で、開発者の UID の端末からトークンが見えないことは、PoC の事前確認で確かめた（[PoC の結果](poc-results.md)）。コンテナの中と本物の Gateway での確認は PoC の C19 で、拡張機能を入れられないことは C21 で確かめる（[PoC の検証計画](poc-plan.md)）。

## 5. Gateway 用トークンは、開発者とは別の OS ユーザーで動くトークンの代理だけが持つ
Gateway に提示するトークンの扱いは、この設計で最も重い判断である。AI は Gateway を呼ぶためにトークンを使うが、トークンを読めると持ち出せる。

**採る案:** 開発者がサインインしたとき、認証プロキシが Cognito のアクセストークンとリフレッシュトークンを得る。認証プロキシは、2 つのトークンを、トークンの代理だけが読めるファイルに置く（4-12）。トークンの代理は、Gateway への要求にアクセストークンを付ける。有効期限の前には、リフレッシュトークンで取り直し、取り直したトークンは代理のメモリーにだけ持つ。VM を終了したら、リフレッシュトークンを失効させる。

**この案の弱点:** トークンの代理は、自前で作って運用する部品になる。開発者の UID のプロセスは代理を呼べるので、開発者として Gateway を使うことは防げない（4-12）。代理が取り直せることは、PoC の C17 で確かめる。PoC で代理の方式が成り立たなければ案 B に戻し、残るリスクを承認者が判断する（計画の基準 (g)）。

| 案 | トークンを読めるもの | トークンの更新 | 採否 |
|---|---|---|---|
| A. 別ユーザーのトークンの代理が付ける | トークンの代理のユーザーと root だけ | 代理が期限前に取り直す | 採る |
| B. Box の秘密注入（`env://`）で付ける | 開発者の UID のプロセス（`/proc/<pid>/environ` から） | Box は値を起動時に 1 回だけ読む。切れたら Box を起動し直す（S30） | 退ける。AI が書いたコードを Box の外で実行すると読まれる |
| C. Gateway を IAM 認証にし、SigV4 で署名する | ― | 要求ごとに署名するので不要 | 退ける。Gateway は Cognito の利用者を識別できない |
| D. AI が自分でトークンを取る | AI | できる | 退ける。AI がトークンを読める |

どの案でも、トークンが VPC の外に出たときの備えは Gateway のリソースポリシーである。VPC endpoint を通らない呼び出しは拒否される（4-5）。

## 6. 代替案とトレードオフ
| 論点 | 採る案 | 退けた案 | 退けた理由 | 採る案の欠点 |
|---|---|---|---|---|
| AI を止める主な層 | VM の外（ネットワークと Gateway） | VM の中（Box や OS の設定）だけで止める | VM の中の制御は、AI と同じ場所にあり、破られると全部失う | 構成要素が増える |
| 秘密の置き場所 | Gateway と Identity | VM の Secrets Manager 参照、Box の秘密注入だけ | VM にある秘密は、VM の中のコードから読める | Gateway が全員の秘密を持つ、最も価値の高い標的になる |
| Gateway の数 | 推論用と MCP 用の 2 つを全員で共有 | 1 つにまとめる、利用者ごとに作る | 1 つではポリシーと上限が混ざる。利用者ごとでは監査点が分散する | 利用者の分離を Cedar に頼る |
| ID の正本 | Cognito だけ | IAM Identity Center などの上流 IdP と連携 | この設計の要件は Cognito だけで満たせ、連携の部品を増やす理由がない | 社内の ID 基盤と二重管理になりうる |
| PoC の入口 | CloudFront の VPC origin | 内部 ALB、WorkSpaces Secure Browser | ALB は固定費がかかる。Secure Browser は新規の顧客を受け付けていない（S17） | クリップボードを止められない |
| IDE | code-server | DCV とデスクトップの IDE、Coder、JetBrains のリモート開発 | DCV は VM が重い。Coder は管理サーバーの固定費がかかる。JetBrains は手元にクライアントが要る | Microsoft 製の一部の拡張機能が使えない |
| 推論の提供者 | Bedrock だけ | サブスクリプションの `setup-token` を Gateway の後ろに置く。開発者がサブスクリプションで直接使う。Anthropic の API キーを足す | 1 つ目は規約が禁じる保管と仲介に当たる（S21）。2 つ目は Gateway の統制の外になり、NAT が要る。3 つ目は保留 | Bedrock 全体の障害には備えられない |
| MCP までの主体の伝搬 | OBO、3LO、2LO を相手で使い分ける | JWT のそのままの転送 | MCP ターゲットで使えず、受け取った側がトークンを使い回せる（S27） | 3 つの方式を運用する |
| Gateway 用トークンの持ち主 | 別の OS ユーザーのトークンの代理 | Box の秘密注入（開発者のシェルの環境変数） | 同じ UID のプロセスから読め、AI が書いたコードを Box の外で実行すると読まれる | 代理を自前で作る。開発者の UID から代理を呼べる |
| VM 内の AI の制御 | Strands Box | Box を使わない、コンテナの中で AI を動かす | Box を使わないと、AI が VM のファイルを全部読める。コンテナでは、ファイル・コマンド・宛先のポリシーを自前で作る必要がある | preview で、仕様が変わりうる |
| 何もしない（AI を禁止する） | ― | 開発環境で AI を使わせない | 目的（AI を安全に使わせる）を満たさない | ― |

## 7. 横断的な関心事
- **セキュリティ:** 4 層の統制は [3](#3-方式の概要) の表のとおり。Gateway と Identity は全員の秘密と権限を持つため、変更権限を管理者に限り、設定変更を CloudTrail で監視する。
- **可観測性:** 利用者ごとの記録は、Gateway のログと Policy の判定ログで取る。VPC Flow Logs、DNS Firewall のログ、GuardDuty を、止める統制が効いているかの確認に使う。
- **運用:** Cedar ポリシーの変更は、反映まで最大 15 分かかる（S34）。特定の利用者を緊急に止めたいときは、その利用者のレート制限を 0 にする方が速い。レート制限の変更は 30 秒以内に反映される（S4）。
- **費用:** PoC でも時間で課金されるものは、interface 型の VPC endpoint である。CloudFront、Gateway、Lambda、Cognito、Bedrock は使った分だけ課金される。EC2 は使う間だけ起動する。金額は PoC で実測し、記録に書く。

## 8. リスクと対策
| リスク | 影響 | 対策 |
|---|---|---|
| Box が素の EC2 で動かない、または preview の変更で壊れる | VM 内の 2 層目がなくなり、AI が VM のファイルを全部読める | 上流の資格情報を VM に置かない構成で、Box なしでも G1 を保つ。PoC で動作を確かめる |
| モデル提供者へのコードの送信 | 推論の入力として、Bedrock にコードが渡る | 推論用 Gateway の Cedar で、使えるモデルを限る |
| PoC ではクリップボードを止められない | 手元のブラウザにコードを写せる | PoC の参加者と扱うコードを限る。本番の前に画面転送の方式を選ぶ |
| AI が `.git/hooks` などに悪意のあるコードを仕込み、後で Box の外で実行される | 開発者の権限でコードが動く | Git の `core.hooksPath` を管理者が置いた読み取り専用の場所に固定する。トークンは別の OS ユーザーが持つ（4-12） |
| AI が書いたコードを開発者が Box の外で実行し、トークンの代理を呼ぶ | そのコードが、開発者として Gateway を使える | 代理は Gateway の URL にだけ転送する。Gateway の Cedar とレート制限は開発者の権限の範囲で効く。トークンは読めないので、VM の外では使えない |
| 開発者のトークンに MCP サーバーのスコープがない | OBO の交換が失敗する | サインインのときに、MCP サーバーのスコープを求める（4-8） |
| 許可した MCP ツールを使った持ち出し | 許可した宛先（Issue、PR のコメントなど）に社内データが書かれる | 書き込み系のツールは引数の条件つきで許可する。Gateway のログで宛先と内容を追える |
| Gateway の設定の誤り | 利用者の分離が崩れ、他人のツールや上限を使える | `permit` には必ず principal を書く。強制が効くことを `forbid` で確かめる |

## 9. 移行と展開
新規の構築なので、既存の環境からの切り替えはない。次の順で段階的に広げる。

1. **PoC（数人）:** CloudFront、EC2、EFS、Cognito、Gateway 2 つ、Identity を作る。Cedar は `LOG_ONLY` で始め、強制の確認（PoC の C12 と C25）の前に `ENFORCE` に切り替える。確かめることと合格の基準は [PoC の検証計画](poc-plan.md) に書く。
2. **試行（1 チーム）:** レート制限をかける。クリップボードを止める方式を選んで加える。
3. **展開:** VM の起動と終了を自動にし、AMI の更新を定期にする。

## 10. 未決事項
**本番の前に決めること:**
- クリップボードまで止める必要があるか。必要なら、DCV と WorkSpaces Applications のどちらにするか（4-2）。
- 開発で外部サービス（GitHub など）への直接接続を許すか。許すなら、Network Firewall の許可リストを持つ（4-5）。
- 推論の提供者に、Anthropic の API キーを足すか。Bedrock 全体の障害に備えるときに考える（4-6）。

**PoC で確かめること:** [PoC の検証計画](poc-plan.md) に書く。

**この設計の範囲外:**
- CI/CD とリポジトリの権限設計。
- AI の出力のレビューの規程。

### 東京リージョンでは、inference target を作れるかだけが残る
東京リージョン（ap-northeast-1）での提供状況は、[PoC の結果](poc-results.md) のとおり。inference target を作れるかは、PoC の C1 で確かめる。

## 11. 出典
取得日はすべて 2026-12-15。本文の記号（S1 など）は、次の一覧に対応する。

- S1: [Route agent egress through a gateway（Amazon EKS ユーザーガイド）](https://docs.aws.amazon.com/eks/latest/userguide/agents-gateway.html)
- S2: [Inference targets（AgentCore 開発者ガイド）](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/gateway-targets-inference.html)
- S3: [Resource control policies for Amazon Bedrock AgentCore](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/resource-control-policies.html)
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
- S19: [Connect a CodeArtifact repository to a public repository](https://docs.aws.amazon.com/codeartifact/latest/ug/external-connection.html)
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
- S30: [Egress](https://github.com/strands-agents/box/blob/main/docs/user/egress.md)、[Credentials](https://github.com/strands-agents/box/blob/main/docs/cli/credentials.md)（strands-agents/box）
- S31: [Linux requirements（strands-agents/box）](https://github.com/strands-agents/box/blob/main/docs/user/linux-requirements.md)
- S32: [Limitations（strands-agents/box）](https://github.com/strands-agents/box/blob/main/docs/cli/limitations.md)、[Releases](https://github.com/strands-agents/box/releases)
- S33: [Rootless mode: Troubleshooting（Docker 文書）](https://docs.docker.com/engine/security/rootless/troubleshoot/)
- S34: [Secure ingress connectivity to Amazon Bedrock AgentCore Gateway using interface VPC endpoints（AWS ブログ）](https://aws.amazon.com/blogs/machine-learning/secure-ingress-connectivity-to-amazon-bedrock-agentcore-gateway-using-interface-vpc-endpoints/) <!-- check-docs: 残す 出典の題名は原文のまま -->

## 付録 A. アイディアとの対応
最初のアイディアと、その後の指示の扱いを示す。

| アイディアと指示 | 判定 | この設計での扱い |
|---|---|---|
| credential と token を AI に見せない。Gateway と Identity を使う | 採用 | 上流の資格情報は Identity が持つ（4-6、4-7）。Gateway 用トークンは、開発者と別の OS ユーザーで動くトークンの代理だけが持つ（4-12、5） |
| 利用者を Cognito のトークンで識別する。上流 IdP は置かない | 採用 | 4-1 |
| 開発者ごとに EC2 を割り当てる | 採用 | 4-3 |
| Web 経由にし、持ち込みと持ち出しを制限する | 一部保留 | ファイル転送は PoC から止める。クリップボードは本番の前に判断（4-2） |
| 内部 ALB を PoC では省く | 採用 | CloudFront の VPC origin（4-2） |
| 開発者のアクセス範囲を最小にする | 採用 | NAT なし、VPC endpoint（4-5） |
| VM の生存期間を最小にする | 採用 | 起動から終了まで（4-3） |
| 作業領域を EFS に置く | 採用 | Docker のデータは除く（4-4） |
| rootless Docker を開放する | 採用 | AI にはソケットを渡さない（4-10） |
| 推論と MCP を Gateway で束ねる。推論用と MCP 用を分ける | 採用 | AWS の参照設計と一致（4-6、4-7） |
| 推論の裏に Bedrock と Anthropic を並べてフォールバックする | 修正 | いったん Bedrock だけにし、フォールバックは Bedrock の中で行う。サブスクリプションは規約上 Gateway の後ろに置けない（4-6） |
| MCP サーバーまで開発者の主体を届ける | 採用 | OBO、3LO、2LO を使い分け、4 パターンを PoC で確かめる（4-8） |
| 同意ポータルは価値があれば使う | 修正 | 3LO の同意の戻り先だけを作る（4-9） |
| Strands Box を使い、秘密の隠蔽は Gateway に寄せる | 採用 | Box は 2 層目（4-11） |
