#!/bin/zsh
# Garoon Clipper 起動ラッパー
#
# パスワードを macOS Keychain から取り出して環境変数化し clip.js を起動する。
# launchd の plist からは node ではなくこのスクリプトを呼ぶこと。
#
# 初回セットアップ:
#   1. パスワードを Keychain に保存
#        security add-generic-password -a "$USER" -s 'garoon-clipper' -w 'パスワード'
#   2. Garoonのユーザ名を環境変数に登録
#        export GAROON_USERNAME='Garoonのユーザ名'
#   3. 手動で一度 ./run.sh を実行し、Keychain アクセス許可ダイアログで
#      「常に許可」を押す（これで以降 launchd から無人実行できる）

set -e

SCRIPT_DIR="${0:A:h}"

# export VAR="$(cmd)" は export の終了コードを返すため security の失敗を握りつぶす。
# 代入と export を分け、取得失敗時はここで明示的に abort する。
GAROON_PASSWORD="$(security find-generic-password -a "$USER" -s 'garoon-clipper' -w 2>/dev/null)" || {
  echo "run.sh: Keychain から garoon-clipper のパスワードを取得できませんでした。" >&2
  echo "  先に実行してください: security add-generic-password -a \"\$USER\" -s 'garoon-clipper' -w 'パスワード'" >&2
  exit 1
}
export GAROON_PASSWORD

exec /opt/homebrew/bin/node "$SCRIPT_DIR/clip.js" "$@"
