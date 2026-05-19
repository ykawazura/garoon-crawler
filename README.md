# Garoon Clipper

Garoon の既読通知一覧を定期的に巡回し、各通知ページを Obsidian vault に保存する CLI ツール。

- Playwright の `launchPersistentContext` で Chromium を非ヘッドレスで起動
- 通知一覧から各通知へのリンクを抽出し、未保存分を順次開く
- 各通知ページを `<最終更新日時>-<タイトル> (hash).html` として丸ごと保存し、同名の `.md`（frontmatter + `## 本文` + `## 添付ファイル` + 各コメントを `## 番号投稿者日時` 見出しで並べた整形 Markdown）も書き出す。`.md` は後から LLM で内容を整理しやすくするための派生物。frontmatter には `title` / `source`（通知 URL）/ `html`（保存 html への wiki link）/ `updated` / `updated_by`（最終更新者）を出力する
- ファイル名先頭の最終更新日時（`YYYY-MM-DD HHmm` 形式）は通知内の最新コメント日時。コメントが無ければ本文の登録/送信日時を使う
- 通知ページの添付ファイルを認証済みセッションでダウンロードし `Attachments/<同名 basename>/` に保存。`.md` の `## 添付ファイル` セクションからローカルファイルへリンクする（添付が無ければセクション自体を省略）
- 同じファイル（Garoon 内部の `fid`）が過去のクロールでダウンロード済みなら再取得せず、既存ファイルへのリンクを張る。`state.json` の `attachments` に `fid → 保存先相対パス` を記録。スレッド型（discussion/space）で同一添付が複数通知に現れても重複ダウンロードしない
- 保存済み URL は `state.json` で永続化、同じ通知の重複保存を防止

## 必要環境

- macOS (Apple Silicon)
- Node.js 18+ (ESM 対応版)

## 初回セットアップ

### 1. インストール

```sh
npm install
npx playwright install chromium
```

`npm install` で Playwright と turndown（HTML→Markdown 変換）が入ります。

### 2. ブラウザ起動（セットアップモード）

```sh
node clip.js --setup
```

起動した Chromium で以下を実施してください。

1. **Garoon にログイン**
   - Garoon の URL にアクセスし、「ログイン状態を保持」をオンにしてログイン
   - ログインセッションは `profile/` に永続化され、以降の通常実行で再利用される
   - 既読通知一覧ページを開いて URL をメモする（`config.js` の `notificationListUrl` に設定）

2. **Ctrl+C でブラウザを閉じる**

### 3. config.js を作成

設定ファイルはテンプレート `config.example.js` をコピーして作成します（`config.js` は実 URL・実パスを含むため git 管理外）。

```sh
cp config.example.js config.js
```

`config.js` を開き、最低限以下を自社環境に合わせて編集します。

- `notificationListUrl` — 既読通知一覧ページの URL
- `notificationLinkSelector` — 通知リンクを抽出する CSS セレクタ
- `htmlSaveDir` — HTML / Markdown の保存先（Obsidian vault 内のフォルダなど）

`notificationLinkSelector` の調べ方:

1. 通知一覧ページを開く
2. DevTools (Cmd+Opt+I) → Elements
3. 通知リンクの要素を右クリック → Copy → Copy selector
4. 必要に応じて class 単位の汎用セレクタに整理

`loginUrlPattern` も自社 Garoon のログインページ URL に合わせて調整してください（デフォルトは `/login` の部分一致）。

### 4. 認証情報を渡す

cybozu Garoon の Remember me が組織側で無効化されていることがあり、その場合セッションが切れるたびにログインが必要になります。本ツールはログインリダイレクトを検出すると自動で再ログインする機構を持っています。

認証情報は `clip.js` が環境変数 `GAROON_USERNAME` / `GAROON_PASSWORD` から読み取ります。

- **`GAROON_USERNAME`** — シェルの設定ファイル（`~/.zshrc.local` など）に `export` で定義しておきます。
- **`GAROON_PASSWORD`** — 平文ファイルに置かず macOS Keychain に保存し、起動ラッパー `run.sh` が取り出して環境変数化します。

```sh
# 1. ユーザー名を環境変数に登録（例: ~/.zshrc.local に追記）
export GAROON_USERNAME='your_garoon_username'

# 2. パスワードを Keychain に保存（初回のみ）
security add-generic-password -a "$USER" -s 'garoon-clipper' -w 'your_password'

# 3. 手動で一度実行し、Keychain アクセス許可ダイアログで「常に許可」を押す
#    （これで以降 launchd から無人実行できる）
./run.sh
```

`run.sh` は Keychain からパスワードを取り出して `GAROON_PASSWORD` に設定し、`clip.js` を起動します（`GAROON_USERNAME` はシェル環境から引き継がれます）。`--dry-run` などの引数はそのまま透過されます（`./run.sh --dry-run`）。

ログインフォームは `<input type="password">` を起点に自動検出するため、cybozu 標準フォームならセレクタ設定は不要です。SSO 経由など別フローが必要な場合は本機能では対応できません。

## 使い方

### 動作確認 (URL 抽出のみ)

```sh
node clip.js --dry-run
```

通知一覧から抽出した URL がリスト表示されます。`state.json` は更新されません。

### 通常実行

```sh
node clip.js
```

未クリップの通知を最大 `maxClipsPerRun` 件（デフォルト 20）まで順次クリップします。

実行後:
- `config.js` の `htmlSaveDir` 配下に `<最終更新日時>-<タイトル> (hash).html` と同名の `.md` が保存される
- 通知に添付ファイルがあれば `htmlSaveDir/Attachments/<同名 basename>/` にダウンロードされ、`.md` の `## 添付ファイル` からリンクされる
- `state.json` に処理済み URL が追記される
- `logs/clip-YYYYMMDD-HHmmss.log` に実行ログが保存される
- 標準出力に取得 / 新規 / 成功 / 失敗 / スキップの件数サマリ

`.html` を正本とし、`.md` と添付ファイルはその派生物です。`.md` 生成や添付ダウンロードに失敗しても（DOM 変化で本文が抽出できない、添付がサーバから取得できない等）`.html` 保存と `state.json` 記録は成功扱いで続行し、ログに `md スキップ` / `md 生成失敗` / `添付 1 件失敗` が残ります。ダウンロードに成功した添付だけが `.md` の `## 添付ファイル` にリンクされます。

### 失敗時の挙動

- 個別通知のクリップ失敗 → 次の URL に進む（`state.json` の `failures` に記録）
- 同じ URL が `maxFailureCount` 回（デフォルト 3）失敗 → 以降スキップ
- 通知一覧ページ取得失敗 / ログインリダイレクト → 終了コード 1 で終了

## 定期実行 (launchd)

macOS なので `~/Library/LaunchAgents/` 配下に plist を置きます。LaunchDaemons ではなく **LaunchAgents** を使うこと（Aqua セッション内で動作する必要があるため。非ヘッドレス要件）。

### plist の例

`~/Library/LaunchAgents/com.user.garoon-clipper.plist`:

```xml
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN"
  "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>com.user.garoon-clipper</string>

  <key>ProgramArguments</key>
  <array>
    <string>/path/to/garoon-clipper/run.sh</string>
  </array>

  <key>WorkingDirectory</key>
  <string>/path/to/garoon-clipper</string>

  <key>StartCalendarInterval</key>
  <dict>
    <key>Minute</key>
    <integer>0</integer>
  </dict>

  <key>RunAtLoad</key>
  <false/>

  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/usr/bin:/bin</string>
    <key>GAROON_USERNAME</key>
    <string>your_garoon_username</string>
  </dict>

  <key>StandardOutPath</key>
  <string>/path/to/garoon-clipper/logs/launchd.out.log</string>

  <key>StandardErrorPath</key>
  <string>/path/to/garoon-clipper/logs/launchd.err.log</string>
</dict>
</plist>
```

`run.sh` 内の node パス (`/opt/homebrew/bin/node`) は `which node` の結果に合わせてください。

launchd は `.zshrc.local` などのシェル設定を読み込まないため、`GAROON_USERNAME` は上記のように plist の `EnvironmentVariables` に明示する必要があります。

### 登録 / 解除

```sh
# 登録
launchctl load ~/Library/LaunchAgents/com.user.garoon-clipper.plist

# 解除
launchctl unload ~/Library/LaunchAgents/com.user.garoon-clipper.plist

# 即時実行（テスト）
launchctl start com.user.garoon-clipper
```

## トラブルシューティング

### profile ディレクトリがロックされる

別の Chromium プロセスが `profile/` を使用中です。すでに `--setup` 起動中だったり、前回の実行が残っていないか確認してください。

```sh
ps aux | grep -i chromium
```

### 通知リンクが取得できない

`config.notificationLinkSelector` の調整が必要です。

```sh
node clip.js --dry-run
```

で 0 件と出る場合、DevTools の Elements パネルで通知リンク要素を確認し、セレクタを書き直してください。Garoon のバージョンやテンプレ設定で class 名が変わります。

### 同じ通知が重複クリップされる

`state.json` の `clipped` 配列を確認してください。URL にセッション ID やクエリパラメータの揺らぎがある場合は、`config.js` で URL 正規化処理を追加するか、`notificationLinkSelector` を URL が安定する要素に変更してください。

### ログインセッションが切れた

`failed: ... ログインページにリダイレクトされました` がログに出ます。`node clip.js --setup` で再ログインしてください。

## ディレクトリ構成

```
Garoonクローラ/
├── package.json
├── clip.js              # CLI エントリ + メインフロー
├── extract.js           # 保存ページから整形 Markdown を生成
├── config.example.js    # 設定テンプレート（コピーして config.js を作成）
├── config.js            # ユーザー設定（git 管理外、各自で作成）
├── state.js             # state.json の atomic read/write
├── logger.js            # file + console ロガー
├── state.json           # クリップ済み URL・ダウンロード済み添付の記録（自動生成）
├── profile/             # Chromium 専用プロファイル（--setup で生成、git 管理外）
├── logs/                # 実行ログ
├── .gitignore
└── README.md
```

## 注意事項

- `profile/` には Cookie とログインセッションが含まれるため、必ず `.gitignore` 対象のままにしてください（同梱済み）
- `config.js` は自社 Garoon の URL や保存先パスを含むため `.gitignore` 対象です。コミットされるのはプレースホルダ入りの `config.example.js` のみ
- `channel: 'chrome'` は使わず、Playwright 同梱の Chromium を使用しています
- Chromium を非ヘッドレスで起動するため、必ず GUI セッション（ログイン中のデスクトップ）内で実行してください。SSH 越しやヘッドレス環境では動作しません
