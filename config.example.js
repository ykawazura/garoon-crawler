// 設定テンプレート。`cp config.example.js config.js` でコピーし、
// notificationListUrl / notificationLinkSelector / htmlSaveDir を自社環境に
// 合わせて編集する。config.js は git 管理外（実 URL・実パスを含むため）。

export default {
  // Chromium 専用プロファイルのパス
  userDataDir: './profile',

  // 既読通知一覧ページの URL
  notificationListUrl:
    'https://your-garoon.example.com/g/notification/index.csp?is_to_me=&read=1&module_id=&sp=0&sort=&reverse=',

  // 通知リンクを抽出する CSS セレクタ
  notificationLinkSelector: 'a.js_detail_url',

  // HTML 保存先ディレクトリ (Obsidian vault 内の Garoon フォルダなど)
  // 絶対パス、または config.js からの相対パス
  htmlSaveDir: '/path/to/ObsidianVault/Garoon',

  // 1 回の実行で処理する最大件数
  maxClipsPerRun: 20,

  // 処理済み URL 記録ファイル
  stateFile: './state.json',

  // ページロード後の待ち時間（ミリ秒）
  pageLoadWait: 3000,

  // 同じ URL が連続失敗したらスキップする閾値
  maxFailureCount: 3,

  // state.json の clipped 配列の最大保持件数
  maxClippedHistory: 1000,

  // ログインページへリダイレクトされたことを検知するための URL 部分一致パターン
  loginUrlPattern: '/login',

  // ログレベル: 'debug' | 'info' | 'error'
  logLevel: 'info',

  // ログファイル出力先
  logDir: './logs',
};
