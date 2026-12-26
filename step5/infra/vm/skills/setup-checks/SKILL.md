---
name: setup-checks
description: リポジトリに、変更を自動で確かめる仕組みの初期値を入れる。AI への指示（AGENTS.md）、期待する動きの例、GitHub Actions の検査を、プロジェクトに合わせて作る。「CI を入れて」「検査を用意して」「初期値を展開して」と頼まれたときに使う。
---

# 確かめる仕組みの初期値を入れる

目的は、人がコードを読まなくても、動かした結果を見て変更を採用できるようにすること。見本は、この SKILL.md と同じフォルダーの `templates/` にある。見本は出発点である。プロジェクトに合わせて直し、要らない所は削る。

## 1. 調べる
次を調べ、結果を利用者に短く伝える。
- 言語、パッケージの道具、テストと lint の命令。テストが今通るか。
- `mise.toml` と `mise.lock` があるか。
- `AGENTS.md`、`CLAUDE.md`、`.github/` があるか。

**すでにあるファイルは上書きしない。** 足りない内容だけを足す案を見せ、利用者が認めてから直す。

## 2. 期待する動きの例を決める
1. 今ある機能から、「こう操作したら、こうなる」の例を 5〜10 個書き、表で見せる。正しい使い方と、断るべき使い方の両方を入れる。
   - 利用者の言葉で書く。「貸し出し中の備品を借りる → 断る」のようにし、状態コードや項目名は書かない。
   - 見せる前に、1 つずつ実際に動かす。書いた結果と違ったら、表を直す。
2. 動かしても決まらないこと（断るか通すか、消えてよいかなど）は、例に混ぜず、質問として分ける。
3. 利用者が認めた例だけをテストにする。

## 3. ファイルを作る
`origin` の既定のブランチから、新しいブランチを作って行う。

**見本は、先に `cp` で写してから直す。** 記憶や推測で書き起こさない。Action の SHA を自分で書くと、存在しない値になる。リポジトリの一番上のフォルダーで、次を動かす。すでにあるファイルは写されない。

```bash
T=/etc/codex/skills/setup-checks/templates   # Claude Code でも同じ場所を使う
cp -n $T/AGENTS.template.md AGENTS.md
cp -n $T/CLAUDE.template.md CLAUDE.md
cp -n $T/checks.template.yml ../$(basename "$PWD")-checks.yml
```

検査の定義で直してよいのは、「プロジェクトに合わせる所」と書いた 3 か所だけである。job の名前、Action、結果の表の処理は変えない。

| 見本 | 作るファイル | 直す所 |
|---|---|---|
| `templates/AGENTS.template.md` | `AGENTS.md` | `<…>` をすべて埋める |
| `templates/CLAUDE.template.md` | `CLAUDE.md` | なし |
| なし | `tests/acceptance/` のテスト | 認められた例を 1 つずつテストにする。名前を例の文にする |
| `templates/checks.template.yml` | リポジトリの外の `~/work/<リポジトリ名>-checks.yml` | `準備` と `テスト` の命令、例とテストの場所 |

- **例の名前:** 人が結果の表で読む。`操作 → 結果` の形にする。Python の関数名では、矢印の代わりに `__` を使う（例 `test_過去の期限で借りる__断る`）。
- **テストの結果:** JUnit の XML に出す。pytest は `--junitxml=ファイル`、Node.js は `node --test --test-reporter=junit --test-reporter-destination=ファイル` で出せる。
- **検査の権限:** `permissions: contents: read` を広げない。秘密を足さない。Action は commit の SHA で固定する。

直し終えたら `diff $T/checks.template.yml ../$(basename "$PWD")-checks.yml` を動かし、差が 3 か所だけであることを見る。ほかも変わっていたら、写し直す。

手元で例とテストを動かし、通ることを確かめる。次に、例が本当に確かめているかを見る。
- 途中の準備の操作も、成功したことを確かめる。「1 つ貸し出してから」の貸し出しが失敗していると、例は何も確かめないまま合格する。
- 写しのフォルダーで、例ごとに対応する処理を壊し、その例が失敗することを見る。失敗しない例は、書き直す。

## 4. PR にし、検査の定義は人に渡す
1. 検査の定義のほかを commit し、push して PR を作る。
2. **検査の定義（`.github/workflows/`）は push できない。** AI が検査を弱められないように、GitHub が断る。回り道をしない。
3. 利用者に、次の順で頼む。1 つ終わるごとに次を伝える。
   1. PR を取り込む。
   2. `https://github.com/<owner>/<repo>/new/<既定のブランチ>?filename=.github/workflows/checks.yml` を開き、`~/work/<リポジトリ名>-checks.yml` の内容を貼る。「Commit changes」から新しいブランチを作り、PR にする。検査が 2 つとも動いて合格したら、取り込む。
   3. GitHub の Settings → Rules で、既定のブランチのルールに「Require status checks to pass」を足し、`checks` と `changes` を選ぶ。

検査の定義は、何を動かし、何を失敗とするかを利用者の言葉で説明する。置くかどうかは利用者が決める。
