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

  return { body, comments };
}

function assemble(url, body, comments) {
  const lines = [
    '---',
    `source: "${url}"`,
    `created: ${todayString()}`,
    'tags:',
    '  - "garoon"',
    '---',
    '## 本文',
    '',
    body.trim(),
    '',
    '---',
    '',
    '## コメント',
    '',
    '> [!info]- 投稿者一覧（新→旧順）',
  ];

  if (comments.length === 0) {
    lines.push('> ');
  } else {
    // num は Garoon 側で末尾コロン付き（例 "57:"）。schedule は num 無し。
    for (const c of comments) {
      lines.push(`> ${c.num}${c.user}${c.date}`);
    }
  }
  lines.push('');

  comments.forEach((c, i) => {
    lines.push(c.md.trim());
    lines.push('');
    if (i < comments.length - 1) {
      lines.push('---', '');
    }
  });

  return lines.join('\n') + '\n';
}

// page から整形 Markdown 文字列を生成する。本文が空なら null を返す。
export async function buildMarkdown(page, url) {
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
  const { body, comments } = await page.evaluate(extractInPage, {
    type,
    sel,
    noiseSelectors: NOISE_SELECTORS,
  });

  // 本文・コメントとも空なら Markdown 化しない
  if ((!body || !body.trim()) && comments.length === 0) return null;
  return assemble(url, body, comments);
}
