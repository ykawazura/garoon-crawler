// 保存済み Garoon 通知ページ (Playwright で開いた page) から
// frontmatter + 本文 + コメントの整形 Markdown を組み立てる。
//
// HTML→Markdown 変換はブラウザ内で実行する。実 DOM がそのまま使えるため
// jsdom が不要で、turndown のブラウザ UMD ビルドを page.addScriptTag で注入する。

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promises as fs } from 'node:fs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TURNDOWN_PATH = path.join(
  __dirname,
  'node_modules/turndown/lib/turndown.browser.umd.js'
);

// 種別ごとの本文・コメントセレクタ。schedule の本文は別途特別扱いする。
const SELECTORS = {
  message: {
    body: '.bodytext_base_grn',
    comment: '.comment_main_grn.js_comment',
    commentBody: 'pre.format_contents',
  },
  bulletin: {
    body: '.bodytext_base_grn',
    comment: '.comment_main_grn.js_comment',
    commentBody: 'pre.format_contents',
  },
  discussion: {
    body: '.discussion_richtext_grn',
    comment: '.comment_main_grn.space-thread-follow-grn.js_comment',
    commentBody: '.js_thread_comment_body pre.format_contents',
  },
  schedule: {
    body: 'pre.format_contents',
    comment: '.viewTableCommentArea-grn .comment_main_grn.js_comment',
    commentBody: 'pre.format_contents',
  },
};

// 本文ノード内にあれば変換前に除去する UI ノイズ。
const NOISE_SELECTORS = [
  '.mention_comment_base_grn',
  '.mention_body_base_grn',
  'ul[aria-label="宛先"]',
  '.thread_comment_footer_grn',
  '.space-thread-comment-footer-grn',
  '.mention_textarea_base_grn',
  '.download_all_grn', // 「添付ファイルの一括ダウンロード」ウィジェット
  '.bodytext_footer_grn', // 本文末尾のアクションボタン列
];

function detectType(url) {
  if (url.includes('/message/view.csp')) return 'message';
  if (url.includes('/bulletin/view.csp')) return 'bulletin';
  if (url.includes('/schedule/view.csp')) return 'schedule';
  if (url.includes('/discussion/index.csp')) return 'discussion';
  return null;
}

function todayString() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

// ブラウザ内で本文・コメントを抽出する。turndown はグローバル注入済み前提。
function extractInPage({ type, sel, noiseSelectors }) {
  const td = new TurndownService({
    headingStyle: 'atx',
    bulletListMarker: '-',
    codeBlockStyle: 'fenced',
  });

  // clone してノイズ除去 → innerHTML を turndown に渡す。
  // pre 要素をそのまま渡すと turndown がコードブロック化するため innerHTML を使う。
  const toMd = (node) => {
    if (!node) return '';
    const clone = node.cloneNode(true);
    for (const ns of noiseSelectors) {
      clone.querySelectorAll(ns).forEach((n) => n.remove());
    }
    // 子孫の pre.format_contents はそのまま渡すと turndown がコードブロック化する。
    // pre ラッパーを外し、中身（<br> 等のフロー内容）を昇格させる。
    clone.querySelectorAll('pre.format_contents').forEach((pre) => {
      pre.replaceWith(...pre.childNodes);
    });
    return td.turndown(clone.innerHTML).trim();
  };

  let bodyNode = null;
  if (type === 'schedule') {
    // 予定のメモ欄: コメント領域に属さない最初の pre.format_contents
    bodyNode =
      Array.from(document.querySelectorAll('pre.format_contents')).find(
        (p) => !p.closest('.comment_main_grn')
      ) || null;
  } else {
    bodyNode = document.querySelector(sel.body);
  }
  let body = toMd(bodyNode);

  const comments = [];
  document.querySelectorAll(sel.comment).forEach((c) => {
    const text = (s) => {
      const el = c.querySelector(s);
      return el ? el.textContent.trim() : '';
    };
    comments.push({
      num: text('.commentNum-grn'),
      user: text('.username_grn'),
      date: text('.commentDate-grn'),
      md: toMd(c.querySelector(sel.commentBody)),
    });
  });

  // 本文が取れない（未知種別 / DOM 変化）場合はコメント領域外の
  // pre.format_contents を連結する（コメント本文の二重取り込みを避ける）
  if (!body) {
    body = Array.from(document.querySelectorAll('pre.format_contents'))
      .filter((p) => !p.closest('.comment_main_grn'))
      .map((p) => p.innerText.trim())
      .filter(Boolean)
      .join('\n\n');
  }

  // 最終更新者: コメントがあれば最新コメント（DOM 先頭＝新→旧順）の投稿者、
  // 無ければ差出人。schedule は viewTableSubInfo-grn の「更新者」（末尾の
  // ユーザーリンク）、message/bulletin/discussion は宛先・コメント・メンション
  // 内のユーザーリンクを除いた最初のユーザーリンク。
  // 改行等の空白は畳むが、Garoon の氏名は姓名間が全角空白(U+3000)のため保持する。
  const cleanName = (el) =>
    el ? el.textContent.replace(/[^\S　]+/g, ' ').trim() : '';
  let lastUpdater = '';
  if (comments.length > 0) {
    lastUpdater = comments[0].user.replace(/[^\S　]+/g, ' ').trim();
  } else if (type === 'schedule') {
    const sub = document.querySelector('.viewTableSubInfo-grn');
    const links = sub
      ? Array.from(sub.querySelectorAll('a.js_open_user_profile_dialog'))
      : [];
    lastUpdater = cleanName(links[links.length - 1]);
  } else {
    const sender = Array.from(
      document.querySelectorAll('a.js_open_user_profile_dialog')
    ).find(
      (x) =>
        !x.closest('.comment_main_grn') &&
        !x.closest('.user_grn') &&
        !x.closest('.schedule_member_base_grn') &&
        !x.closest('[class*="mention"]')
    );
    lastUpdater = cleanName(sender);
  }

  return { body, comments, lastUpdater };
}

function assemble(
  url,
  body,
  comments,
  updated,
  attachments,
  title,
  updatedBy,
  htmlFile
) {
  const fm = ['---', `title: "${title}"`, `source: "${url}"`];
  // html は同フォルダの保存 html ファイルへの Obsidian wiki link。
  // 値が [ で始まるため YAML では二重引用符で囲む必要がある。
  if (htmlFile) fm.push(`html: "[[${htmlFile}]]"`);
  fm.push(
    `updated: ${updated}`,
    `updated_by: "${updatedBy || ''}"`,
    'tags:',
    '  - "garoon"',
    '---'
  );

  const lines = [...fm, '## 本文', '', body.trim(), ''];

  if (attachments && attachments.length > 0) {
    lines.push('## 添付ファイル', '');
    for (const a of attachments) {
      // ファイル名内の [ ] はリンクテキストを壊すためエスケープする。
      // パスは <> で囲み、スペース・日本語・() をそのまま解決させる。
      const label = a.name.replace(/[[\]]/g, '\\$&');
      lines.push(`- [${label}](<${a.relPath}>)`);
    }
    lines.push('');
  }

  // コメントは各投稿を `## 番号投稿者日時` 見出し付きで新→旧順に並べ、
  // 投稿間は --- で区切る。投稿が無ければコメント領域は出力しない。
  comments.forEach((c, i) => {
    if (i === 0) lines.push('---', '');
    // num は Garoon 側で末尾コロン付き（例 "57:"）。schedule は num 無し。
    lines.push(`## ${c.num}${c.user}${c.date}`, '', c.md.trim(), '');
    if (i < comments.length - 1) lines.push('---', '');
  });

  return lines.join('\n') + '\n';
}

// 通知ページの「最終更新日時」を 'YYYY-MM-DD HH:MM' 形式で返す。
// ページ内の日時表記（コメントの投稿/編集日時・本文の登録/送信日時）のうち
// 最も新しいものを採用する。コメントがあれば最新コメントの日時、無ければ本文の
// 登録/送信日時が最大値になる。本文テキストや schedule のイベント日時（未来日付）は
// 投稿日時ではないため走査対象から除外する。日時が見つからなければ null。
export async function extractLastUpdated(page) {
  return page.evaluate(() => {
    const RE = /(\d{4})年(\d{1,2})月(\d{1,2})日[^0-9]{0,8}(\d{1,2}):(\d{2})/g;
    const pad = (n) => String(n).padStart(2, '0');
    // 本文テキスト等、投稿日時でない日付を含みうる領域は走査対象から除外する
    const EXCLUDE =
      'pre.format_contents, .discussion_richtext_grn, .schedule_text_noticeable_grn';
    const inExcluded = (node) => {
      for (let el = node.parentElement; el; el = el.parentElement) {
        if (el.matches && el.matches(EXCLUDE)) return true;
      }
      return false;
    };
    // 未来日付（予定のイベント日時など）は最終更新日時ではないため除外する
    const limit = Date.now() + 60 * 60 * 1000;
    if (!document.body) return null;
    const walker = document.createTreeWalker(
      document.body,
      NodeFilter.SHOW_TEXT
    );
    let best = null;
    let bestTs = -1;
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      if (inExcluded(n)) continue;
      for (const m of n.textContent.matchAll(RE)) {
        const ts = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]).getTime();
        if (Number.isNaN(ts) || ts > limit || ts <= bestTs) continue;
        bestTs = ts;
        best = `${m[1]}-${pad(m[2])}-${pad(m[3])} ${pad(m[4])}:${m[5]}`;
      }
    }
    return best;
  });
}

// 通知ページの添付ファイル一覧を [{ name, url, fid }] で返す。
// name はアンカーのテキスト（= ファイル名）、url はダウンロード用の絶対 URL、
// fid は Garoon の内部ファイル ID（重複排除・ダウンロード済み判定のキー）。
// 「添付ファイルの一括ダウンロード」ウィジェット内のリンクは除外する。
export async function extractAttachments(page) {
  return page.evaluate(() => {
    const anchors = Array.from(
      document.querySelectorAll('a[href*="file_download.csp"]')
    );
    const seen = new Set();
    const out = [];
    for (const a of anchors) {
      if (a.closest('.download_all_grn')) continue;
      const href = a.getAttribute('href') || '';
      if (!href) continue;
      // Garoon の内部ファイル ID。重複排除キー兼ダウンロード済み判定キー。
      const fidMatch = href.match(/[?&]fid=(\d+)/);
      const fid = fidMatch ? fidMatch[1] : null;
      const key = fid || a.href;
      if (seen.has(key)) continue;
      seen.add(key);
      let name = (a.textContent || '').replace(/\s+/g, ' ').trim();
      if (!name) {
        // アイコンのみでテキストが無い場合は URL パスからファイル名を復元
        try {
          name = decodeURIComponent((href.split('/-/')[1] || '').split('?')[0]);
        } catch {
          name = '';
        }
      }
      out.push({ name: name || 'attachment', url: a.href, fid });
    }
    return out;
  });
}

// page から整形 Markdown 文字列を生成する。本文・コメント・添付がすべて
// 空なら null を返す。lastUpdated（'YYYY-MM-DD HH:MM'）は frontmatter の
// updated に入れる。null の場合はクリップ日にフォールバックする。
// attachments は [{ name, relPath }]（ダウンロード済み添付）。
// title は frontmatter の title（ファイル名の日時・hash を除いたタイトル）。
// htmlFile は同フォルダの保存 html ファイル名。frontmatter の html に
// Obsidian wiki link として出力する（省略時は html 行を出さない）。
// frontmatter の updated_by（最終更新者）はページ DOM から抽出する。
export async function buildMarkdown(
  page,
  url,
  lastUpdated,
  attachments = [],
  title = '',
  htmlFile = ''
) {
  try {
    await fs.access(TURNDOWN_PATH);
  } catch {
    throw new Error(
      `turndown が見つかりません (${TURNDOWN_PATH})。npm install を実行してください`
    );
  }
  await page.addScriptTag({ path: TURNDOWN_PATH });

  const type = detectType(url);
  const sel = SELECTORS[type] || SELECTORS.message;
  const { body, comments, lastUpdater } = await page.evaluate(extractInPage, {
    type,
    sel,
    noiseSelectors: NOISE_SELECTORS,
  });

  // 本文・コメント・添付がすべて空なら Markdown 化しない
  if (
    (!body || !body.trim()) &&
    comments.length === 0 &&
    attachments.length === 0
  ) {
    return null;
  }
  return assemble(
    url,
    body,
    comments,
    lastUpdated || todayString(),
    attachments,
    title,
    lastUpdater,
    htmlFile
  );
}
