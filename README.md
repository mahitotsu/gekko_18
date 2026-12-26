# gekko_18: AI を安全に使わせる隔離開発環境を、AWS 上で段階的に作って確かめる

**この文書の読み手:** このリポジトリを初めて開く技術者。どの段階が何を確かめるか、どの文書から読めばよいかを示す。

## 要旨
- **進め方:** 統制の層を段階ごとに足し、各段階で「守れること」と「防げないこと」を確かめる。防げないことの一覧のうち、求める環境に要るものを選び、次の段階で層を足す。
- **何を実現するか:** [docs/concept.md](docs/concept.md) に、求める環境の要件と、実現しないことを書く。次の段階で何を作るかを選ぶときに読む。
- **どう統制するか:** [docs/principles.md](docs/principles.md) に、AI の操作を「止める」「任せる」「記録する」に分ける原則を書く。設計で個々の操作の扱いを決めるときに読む。
- **どこへ向かうか:** [docs/roadmap.md](docs/roadmap.md) に、別のアカウントに配布できるまでの段階を書く。次に何を作るかを決めるときに読む。
- **今の段階:** 段階 4 の山 1（ランタイム）、山 2（エディターの画面の守り）、山 3（個人の設定）を測り終えた。Node.js と Python は、リポジトリに書いた版が、共通のイメージのまま入る。Claude Code と Codex は、サンドボックスの中でテストまで進める。Codex は、始めに承認を求める回がある。シェルとエディターの設定と AI の会話は、VM を替えても残る。エディターで AI の文書を見ても、外部の画像などは読み込まない。要件の確かめ残しも確かめ、段階 4 を測り終えた。main のルールを開発者が外せないことだけは、操作では未確認である。次は [ロードマップ](docs/roadmap.md) の段階 5 に進む。

## 段階
| 段階 | 範囲 | 状態 | 文書 |
|---|---|---|---|
| step1 | EC2、AgentCore Gateway、AgentCore Identity、OS のユーザー分け | PoC を測り終えた | [設計書](step1/docs/blueprint.md)、[検証計画](step1/docs/poc-plan.md)、[結果](step1/docs/poc-results.md)、[CDK](step1/infra/README.md) |
| step2 | すぐ使い始められる入口。ランディングページ、VM の動的な起動、起動の待ちの短縮、Codex | PoC を測り終えた | [設計書](step2/docs/blueprint.md)、[検証計画](step2/docs/poc-plan.md)、[結果](step2/docs/poc-results.md)、[CDK](step2/infra/README.md) |
| step3 | 外への出口の制限と、git の認証情報の切り離し。その前に、入口の部品を減らし、開発者を動的に登録できるようにする | PoC を測り終えた | [設計書](step3/docs/blueprint.md)、[検証計画](step3/docs/poc-plan.md)、[結果](step3/docs/poc-results.md)、[検討材料](step3/docs/options.md)、[CDK](step3/infra/README.md) |
| step4 | 安全に使える環境を仕上げる。ランタイムの版をリポジトリで決め、AI のコマンドをサンドボックスで動かし、個人の設定と AI の会話を残し、エディターの画面からの漏れを防ぐ | PoC を測り終えた | [設計書](step4/docs/blueprint.md)、[検証計画](step4/docs/poc-plan.md)、[結果](step4/docs/poc-results.md)、[CDK](step4/infra/README.md) |

段階 5 から先は案で、[ロードマップ](docs/roadmap.md) にある。

## フォルダ
- `docs/`: 段階をまたぐ文書。
- `step1/`、`step2/`…: 段階ごとの文書（`docs/`）と CDK（`infra/`）。次の段階は、前の段階を写してから足す。
- `CLAUDE.md`、`.claude/skills/`: AI がこのリポジトリで作業するときの約束と、測定や締めくくりの手順。
- `entry-poc/`: claude.ai を開発環境の入口にする、小さな PoC。段階 2 の入口はランディングページに替えたので、取り込んでいない。[結果と手順](entry-poc/README.md)。
- 初版（Strands Box と インターフェイス型の VPC エンドポイント を前提にした設計、検証計画、事前確認の記録、CDK）は削除した。git の履歴のコミット `2438c02` の `archive/` にある。
