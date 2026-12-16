# gekko_18: AI を安全に使わせる隔離開発環境を、AWS 上で段階的に作って確かめる

**この文書の読み手:** このリポジトリを初めて開く技術者。どの段階が何を確かめるか、どの文書から読めばよいかを示す。

## 要旨
- **進め方:** 統制の層を段階ごとに足し、各段階で「守れること」と「防げないこと」を確かめる。防げないことの一覧から、次の段階で足す層を選ぶ。
- **原則:** 段階をまたぐ統制の原則は [docs/principles.md](docs/principles.md) にある。
- **今の段階:** 段階 1（EC2 → AgentCore Gateway → AgentCore Identity）の設計と検証計画を書いた。CDK はまだ段階 1 に合わせて直していない。

## 段階
| 段階 | 範囲 | 状態 | 文書 |
|---|---|---|---|
| step1 | EC2、AgentCore Gateway、AgentCore Identity、OS のユーザー分け | 設計と検証計画を作成。CDK は修正前 | [設計書](step1/docs/blueprint.md)、[検証計画](step1/docs/poc-plan.md)、[CDK](step1/infra/README.md) |
| step2 | step1 で防げないことを減らす層（Strands Box などの候補） | 未着手。候補は step1 の設計書 7 章 | ― |

## フォルダ
- `docs/`: 段階をまたぐ文書。
- `step1/`、`step2/`…: 段階ごとの文書（`docs/`）と CDK（`infra/`）。次の段階は、前の段階を写してから足す。
- `archive/`: Strands Box と interface endpoint を前提にした初版の設計、検証計画、事前確認の記録、CDK。段階 1 の文書から、確認済みの事実の出典として参照する。参照がなくなったら消す。
