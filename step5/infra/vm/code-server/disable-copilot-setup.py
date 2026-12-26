"""code-server の画面から、GitHub Copilot のセットアップ（サインイン画面）を外す。AMI を作るときに 1 回動かす。

拡張機能を消しても、本体のコマンド「Use AI Features with Copilot for free...」がサインイン画面を出し、
chat.disableAIFeatures も元に戻す。画面のほかの入口も、すべてこのコマンドを呼ぶ。そこで、一覧から外し、呼ばれても何もしないようにする。
code-server の版を上げて形が変わったときは、黙って通さずに失敗する。
"""
import re
import sys

path = sys.argv[1]
src = open(path, encoding="utf8").read()
pattern = re.compile(
    r"(title:\w+\.CHAT_SETUP_ACTION_LABEL,category:\w+,f1:)!0(,precondition:[\w$.,()]+\}\)\}async run\([\w$,]+\)\{)")
src, count = pattern.subn(r"\1!1\2return!1;", src)
if count != 1:
    sys.exit(f"Copilot のセットアップのコマンドが見つからない（{count} 件）: {path}")
open(path, "w", encoding="utf8").write(src)
print("Copilot のセットアップを外した")
