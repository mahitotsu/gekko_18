#!/bin/bash
# 個人の設定と AI の会話を、本人の EFS（~/.efs/home）に残す。bootstrap.sh が、VM の起動時に開発者の権限で動かす。
# 残すものは一覧で選ぶ。フォルダーごと残すと、認証情報、管理者が選んでいない web 拡張機能の登録、
# EFS に向かない SQLite も残ってしまう。
set -euo pipefail
umask 027
cd ~/.efs

[ -e work ] || mkdir work

# keep <~ からのパス> <dir か、初めの中身>。元の場所から EFS へリンクを張る。
# リンク先は必ず作る。先がないリンクには、書けないソフトがある。1 つが失敗しても、エディターは始められるので続ける
keep() {
  local kept=~/.efs/home/$1
  mkdir -p "$(dirname "$kept")" ~/"$(dirname "$1")" &&
    if [ "$2" = dir ]; then mkdir -p "$kept"
    elif [ ! -e "$kept" ]; then printf '%s' "$2" > "$kept"; fi &&
    rm -rf ~/"$1" && ln -s "$kept" ~/"$1" || echo "WARN: $1 を残せない"
}
bashrc=$(cat /etc/skel/.bashrc; echo .)
keep .bashrc "${bashrc%.}"
keep .gitconfig ''
editor=.local/share/code-server/User
keep $editor/settings.json $'{}\n'
keep $editor/keybindings.json $'[]\n'
keep $editor/snippets dir
keep .claude/settings.json $'{}\n'
keep .claude/CLAUDE.md ''
keep .claude/skills dir
keep .claude/projects dir      # 会話
keep .codex/config.toml ''
keep .codex/AGENTS.md ''
keep .codex/sessions dir       # 会話
