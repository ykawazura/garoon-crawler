import { chromium } from 'playwright';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promises as fs } from 'node:fs';
import crypto from 'node:crypto';
import config from './config.js';
import {
  loadState,
  saveState,
  shouldSkip,
  addClipped,
  recordFailure,
  isClipped,
} from './state.js';
import { createLogger } from './logger.js';
import {
  buildMarkdown,
  extractLastUpdated,
  extractAttachments,
} from './extract.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function parseArgs(argv) {
  const args = new Set(argv.slice(2));
  if (args.has('--help') || args.has('-h')) return { mode: 'help' };
  if (args.has('--setup')) return { mode: 'setup' };
  if (args.has('--dry-run')) return { mode: 'dry-run' };
  return { mode: 'normal' };
}

function usage() {
  console.log(`Usage:
  node clip.js              通常実行（未処理通知を最大 ${config.maxClipsPerRun} 件保存）
  node clip.js --setup      初回セットアップ用ブラウザ起動（Ctrl+C で終了）
  node clip.js --dry-run    通知 URL を抽出して表示するだけ
  node clip.js --help       このメッセージを表示
`);
}

async function gotoStable(page, url, cfg) {
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page
    .waitForLoadState('networkidle', { timeout: 8000 })
    .catch(() => {});
  await page.waitForTimeout(cfg.pageLoadWait);
}

// ログインフォームを汎用検出して認証する。
// password 欄を起点に同じ form を辿る方式で、cybozu の標準フォームに依存しない。
async function login(page, cfg, logger) {
  const username = process.env.GAROON_USERNAME;
  const password = process.env.GAROON_PASSWORD;
  if (!username || !password) {
    throw new Error(
      '環境変数 GAROON_USERNAME / GAROON_PASSWORD が未設定です'
    );
  }
  const pwd = page.locator('input[type="password"]').first();
  await pwd.waitFor({ state: 'visible', timeout: 10000 });
  const form = pwd.locator('xpath=ancestor::form[1]');
  const user = form
    .locator(
      'input[type="text"], input[type="email"], input[name*="user" i], input[name*="login" i], input[name*="account" i]'
    )
    .first();
  await user.fill(username);
  await pwd.fill(password);
  // 「ログイン状態を保持」など全 checkbox を ON
  const checkboxes = form.locator('input[type="checkbox"]');
  const cbCount = await checkboxes.count();
  for (let i = 0; i < cbCount; i++) {
    await checkboxes.nth(i).check().catch(() => {});
  }
  const submit = form
    .locator('button[type="submit"], input[type="submit"]')
    .first();
  await submit.click();
  // waitForLoadState では現状の load 完了が返ってしまうので URL 変化を待つ
  await page
    .waitForURL((url) => !url.includes(cfg.loginUrlPattern), { timeout: 20000 })
    .catch(() => {});
  await page
    .waitForLoadState('domcontentloaded', { timeout: 10000 })
    .catch(() => {});
  await page.waitForTimeout(cfg.pageLoadWait);
  if (page.url().includes(cfg.loginUrlPattern)) {
    throw new Error('ログイン後もログインページに留まっています (ID/PW 誤り？)');
  }
  logger.info('自動ログイン完了');
}

async function gotoEnsureAuth(page, url, cfg, logger) {
  await gotoStable(page, url, cfg);
  if (!page.url().includes(cfg.loginUrlPattern)) return;
  logger.info('ログインリダイレクトを検出: 自動ログインを試みます');
  await login(page, cfg, logger);
  await gotoStable(page, url, cfg);
  if (page.url().includes(cfg.loginUrlPattern)) {
    throw new Error('自動ログイン後も再度ログインページに飛ばされました');
  }
}

async function collectTargets(page, cfg) {
  if (!cfg.notificationLinkSelector) {
    throw new Error('config.notificationLinkSelector が空です');
  }
  const hrefs = await page.$$eval(cfg.notificationLinkSelector, (els) =>
    els
      .map((e) => (e instanceof HTMLAnchorElement ? e.href : null))
      .filter((u) => typeof u === 'string' && u.length > 0)
  );
  return Array.from(new Set(hrefs));
}

// UTF-8 バイト数が maxBytes 以内に収まるよう文字単位で切り詰める。
function clampBytes(str, maxBytes) {
  let bytes = 0;
  let out = '';
  for (const ch of str) {
    const b = Buffer.byteLength(ch, 'utf8');
    if (bytes + b > maxBytes) break;
    bytes += b;
    out += ch;
  }
  return out;
}

// URL から basename 末尾に付く 8 桁 SHA-1 を計算する。
// 同タイトルの衝突回避 + URL からの逆引き用。
export function urlHash(url) {
  return crypto.createHash('sha1').update(url).digest('hex').slice(0, 8);
}

// 拡張子なしの basename と、その中のタイトル部分 title を返す。
// 呼び出し側は basename に .html / .md を付与する。
// title は日時プレフィックス・hash を含まない、ファイル名と同一表記のタイトル
// （frontmatter の title 用）。
// lastUpdated（'YYYY-MM-DD HH:MM'）があれば basename 先頭に付ける。
function makeBasename(url, title, lastUpdated) {
  const hash = urlHash(url);
  // ファイル名に ':' は使えないため除去する（'01:44' → '0144'）
  const prefix = lastUpdated ? `${lastUpdated.replace(':', '')}-` : '';
  const suffix = ` (${hash})`;
  // ファイル名はファイルシステム上限（255 バイト）に収める。
  // 拡張子（'.html' = 5 バイト）と前後の固定部を引いた残りをタイトル枠とする。
  const titleBudget =
    255 - Buffer.byteLength(prefix + suffix, 'utf8') - '.html'.length;
  const safe =
    clampBytes(
      (title || 'untitled')
        .replace(/[\\/:*?"<>|\r\n\t]/g, '_')
        .replace(/\s+/g, ' ')
        .trim(),
      titleBudget
    ) || 'untitled';
  return { basename: `${prefix}${safe}${suffix}`, title: safe };
}

async function writeHtml(saveDir, basename, html) {
  await fs.mkdir(saveDir, { recursive: true });
  const filepath = path.join(saveDir, `${basename}.html`);
  await fs.writeFile(filepath, html, 'utf8');
  return filepath;
}

// saveDir 内の保存済み html ファイル名末尾 `(hash).html` から hash 集合を作る。
// .html は正本。clipped 済みでも実体が消えた通知（iCloud 同期等での欠落）を
// 検出し、再取得するために使う。
export async function collectSavedHashes(saveDir) {
  let files;
  try {
    files = await fs.readdir(saveDir);
  } catch {
    return new Set(); // 保存先がまだ無い（初回実行）
  }
  const hashes = new Set();
  for (const f of files) {
    const m = f.match(/\(([0-9a-f]{8})\)\.html$/);
    if (m) hashes.add(m[1]);
  }
  return hashes;
}

// 渡された相対パスの各コンポーネントを、NFC 一致で実ディスク上の名前に置換する。
// macOS / iCloud は mkdir したフォルダ名を勝手に NFD に正規化することがあり、
// その場合 memory 上の NFC 文字列を md リンクに書くと Obsidian の literal な
// markdown link が解決できなくなる（wiki-link は耐性あり）。書き込み直後に
// 親フォルダを readdir し、NFC 等価で一致するエントリの実バイト列を採用する。
async function resolveOnDiskRelPath(rootAbs, relPath) {
  const parts = relPath.split('/').filter(Boolean);
  let curAbs = rootAbs;
  const resolved = [];
  for (const part of parts) {
    const wanted = part.normalize('NFC');
    let entries;
    try {
      entries = await fs.readdir(curAbs);
    } catch {
      // 親が読めない場合は元成分を維持して継続
      resolved.push(part);
      curAbs = path.join(curAbs, part);
      continue;
    }
    const match = entries.find((e) => e.normalize('NFC') === wanted);
    const actual = match || part;
    resolved.push(actual);
    curAbs = path.join(curAbs, actual);
  }
  return resolved.join('/');
}

// 添付ファイル名をファイルシステム安全な形に整える。
// 拡張子を保ったまま stem を 200 バイト以内に切り詰める。
function safeAttachmentName(name) {
  const cleaned = (name || 'attachment')
    .replace(/[\\/:*?"<>|\r\n\t]/g, '_')
    .replace(/\s+/g, ' ')
    .trim();
  const ext = path.extname(cleaned);
  const stem = cleaned.slice(0, cleaned.length - ext.length);
  const budget = 200 - Buffer.byteLength(ext, 'utf8');
  return (clampBytes(stem, budget) || 'attachment') + ext;
}

// 通知ページの添付ファイルを認証済みセッションでダウンロードし、
// <htmlSaveDir>/Attachments/<basename>/ 配下に保存する。
// 同一ファイル（Garoon の fid）が過去にダウンロード済みなら再取得せず、
// state.attachments に記録済みの既存パスへのリンクを返す。
// 戻り値は md 用の [{ name, relPath }]。
// 個別ファイルの失敗は警告ログのみで、他ファイル・html 保存には影響しない。
export async function downloadAttachments(context, page, cfg, state, basename, logger) {
  const items = await extractAttachments(page);
  if (items.length === 0) return [];
  const dir = path.join(cfg.htmlSaveDir, 'Attachments', basename);
  const used = new Set();
  const out = [];
  let registryChanged = false;
  for (const it of items) {
    // 過去にダウンロード済みの同一 fid は再取得せず既存パスへリンクする
    if (it.fid && state.attachments[it.fid]) {
      const known = state.attachments[it.fid];
      try {
        await fs.access(path.join(cfg.htmlSaveDir, known));
        // 実ディスク上の名前 (NFC/NFD) に合わせて relPath を再解決する
        const resolved = await resolveOnDiskRelPath(cfg.htmlSaveDir, known);
        out.push({ name: path.basename(resolved), relPath: resolved });
        if (resolved !== known) {
          state.attachments[it.fid] = resolved;
          registryChanged = true;
        }
        logger.info(`attachment (既存を再利用): ${resolved}`);
        continue;
      } catch {
        // 登録済みだが実体が消えている → 取り直す
        delete state.attachments[it.fid];
        registryChanged = true;
      }
    }
    try {
      const resp = await context.request.get(it.url);
      if (!resp.ok()) throw new Error(`HTTP ${resp.status()}`);
      const body = await resp.body();
      await fs.mkdir(dir, { recursive: true });
      let fname = safeAttachmentName(it.name);
      // 同一通知内で同名ファイルが衝突する場合は連番を付ける
      if (used.has(fname)) {
        const ext = path.extname(fname);
        const stem = fname.slice(0, fname.length - ext.length);
        let i = 2;
        while (used.has(`${stem} (${i})${ext}`)) i++;
        fname = `${stem} (${i})${ext}`;
      }
      used.add(fname);
      await fs.writeFile(path.join(dir, fname), body);
      // memory 上の NFC/NFD と実ディスク上のバイト列がズレることがあるため、
      // 書き込み直後に readdir で実名を取り、md に書く相対パスを揃える。
      const relPath = await resolveOnDiskRelPath(
        cfg.htmlSaveDir,
        `Attachments/${basename}/${fname}`
      );
      out.push({ name: path.basename(relPath), relPath });
      if (it.fid) {
        state.attachments[it.fid] = relPath;
        registryChanged = true;
      }
      logger.info(`attachment: ${fname}`);
    } catch (e) {
      logger.info(`添付 1 件失敗: ${it.name} : ${e.message}`);
    }
  }
  if (registryChanged) {
    await saveState(state, cfg.stateFile).catch(() => {});
  }
  return out;
}

async function clipOne(context, url, cfg, state, logger) {
  const page = await context.newPage();
  try {
    await gotoEnsureAuth(page, url, cfg, logger);
    const title = await page.title();
    const html = await page.content();
    const lastUpdated = await extractLastUpdated(page);
    const { basename, title: cleanTitle } = makeBasename(url, title, lastUpdated);
    const filepath = await writeHtml(cfg.htmlSaveDir, basename, html);
    addClipped(state, url, cfg);
    await saveState(state, cfg.stateFile);
    logger.info(`saved: ${filepath}`);

    // 添付ファイルをダウンロード。失敗しても html 保存・state 記録は成功扱い。
    let attachments = [];
    try {
      attachments = await downloadAttachments(
        context,
        page,
        cfg,
        state,
        basename,
        logger
      );
    } catch (e) {
      logger.info(`添付ダウンロード失敗 (html は保存済み): ${url} : ${e.message}`);
    }

    // .md は .html の派生物。生成に失敗しても html 保存と state 記録は成功扱い。
    try {
      const md = await buildMarkdown(
        page,
        url,
        lastUpdated,
        attachments,
        cleanTitle,
        `${basename}.html`
      );
      if (md) {
        const mdPath = path.join(cfg.htmlSaveDir, `${basename}.md`);
        await fs.writeFile(mdPath, md, 'utf8');
        logger.info(`md: ${mdPath}`);
      } else {
        logger.info(`md スキップ (本文を抽出できず): ${url}`);
      }
    } catch (e) {
      logger.info(`md 生成失敗 (html は保存済み): ${url} : ${e.message}`);
    }
    return true;
  } catch (e) {
    recordFailure(state, url, e);
    await saveState(state, cfg.stateFile).catch(() => {});
    logger.error(`failed: ${url} : ${e.message}`);
    return false;
  } finally {
    await page.close().catch(() => {});
  }
}

async function withContext(cfg, fn) {
  const userDataDir = path.resolve(__dirname, cfg.userDataDir);
  const args = ['--disable-blink-features=AutomationControlled'];
  const context = await chromium.launchPersistentContext(userDataDir, {
    headless: false,
    viewport: null,
    args,
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
  });
  try {
    return await fn(context);
  } finally {
    await context.close().catch(() => {});
  }
}

async function runSetup() {
  console.log('セットアップモード: ブラウザを起動します。');
  console.log('Garoon にログイン後、Ctrl+C で終了してください。');

  await withContext(config, async (context) => {
    const pages = context.pages();
    const page = pages.length > 0 ? pages[0] : await context.newPage();
    await page.goto(config.notificationListUrl).catch(() => {});

    await new Promise((resolve) => {
      const handler = () => {
        console.log('\n終了処理中、3 秒お待ちください...');
        setTimeout(resolve, 3000);
      };
      process.once('SIGINT', handler);
      process.once('SIGTERM', handler);
    });
  });

  console.log('終了しました');
}

async function runDryRun() {
  if (!config.notificationListUrl) {
    console.error('config.notificationListUrl が未設定です');
    process.exit(1);
  }
  await withContext(config, async (context) => {
    const page = await context.newPage();
    const dryLogger = {
      debug: () => {},
      info: (msg) => console.log(msg),
      error: (msg) => console.error(msg),
    };
    try {
      await gotoEnsureAuth(page, config.notificationListUrl, config, dryLogger);
    } catch (e) {
      console.error(`認証失敗: ${e.message}`);
      process.exit(1);
    }
    const urls = await collectTargets(page, config);
    console.log(`抽出 URL: ${urls.length} 件`);
    for (const u of urls) console.log(u);
  });
}

function resolveSaveDir(saveDir) {
  if (!saveDir) return null;
  return path.isAbsolute(saveDir) ? saveDir : path.resolve(__dirname, saveDir);
}

async function runNormal() {
  if (!config.notificationListUrl) {
    console.error('config.notificationListUrl が未設定です');
    process.exit(1);
  }
  const htmlSaveDir = resolveSaveDir(config.htmlSaveDir);
  if (!htmlSaveDir) {
    console.error('config.htmlSaveDir が未設定です');
    process.exit(1);
  }
  const logger = await createLogger({
    logDir: path.resolve(__dirname, config.logDir),
    level: config.logLevel,
  });
  const stateFile = path.resolve(__dirname, config.stateFile);
  const state = await loadState(stateFile);
  const cfg = { ...config, stateFile, htmlSaveDir };

  logger.info(`start: log=${logger.filePath}`);
  logger.info(`save dir: ${htmlSaveDir}`);

  let collected = 0;
  let candidates = 0;
  let success = 0;
  let failed = 0;
  let skipped = 0;

  try {
    await withContext(cfg, async (context) => {
      const page = await context.newPage();
      try {
        await gotoEnsureAuth(page, cfg.notificationListUrl, cfg, logger);
      } catch (e) {
        logger.error(`通知一覧取得に失敗: ${e.message}`);
        process.exitCode = 1;
        return;
      }
      const urls = await collectTargets(page, cfg);
      collected = urls.length;
      logger.info(`通知一覧から ${collected} 件の URL を取得`);
      logger.debug('全 URL:', urls);
      await page.close().catch(() => {});

      // 保存済み html の hash 集合。clipped 済みでも実体 html が消えていれば
      // 再取得する（iCloud 同期等で html だけ失われたときの自己修復）。
      const savedHashes = await collectSavedHashes(cfg.htmlSaveDir);
      const targets = [];
      for (const u of urls) {
        const alreadyClipped = isClipped(state, u);
        // clipped 済みかつ保存 html が残っていれば従来どおりスキップ
        if (alreadyClipped && savedHashes.has(urlHash(u))) continue;
        if (shouldSkip(state, u, cfg)) {
          skipped++;
          logger.debug(`skip (failure count): ${u}`);
          continue;
        }
        // clipped 済みなのに到達 = 保存 html が消失している → 再取得
        if (alreadyClipped) logger.info(`再取得 (保存 html 消失): ${u}`);
        targets.push(u);
        if (targets.length >= cfg.maxClipsPerRun) break;
      }
      candidates = targets.length;
      logger.info(`新規対象: ${candidates} 件 (skip ${skipped} 件)`);

      for (const u of targets) {
        const ok = await clipOne(context, u, cfg, state, logger);
        if (ok) success++;
        else failed++;
      }
    });
  } catch (e) {
    logger.error(`fatal: ${e.stack || e.message}`);
    process.exitCode = 1;
  } finally {
    logger.info(
      `summary: 取得=${collected} 新規=${candidates} 成功=${success} 失敗=${failed} スキップ=${skipped}`
    );
    await logger.close();
  }
}

async function main() {
  const { mode } = parseArgs(process.argv);
  switch (mode) {
    case 'help':
      usage();
      return;
    case 'setup':
      await runSetup();
      return;
    case 'dry-run':
      await runDryRun();
      return;
    case 'normal':
      await runNormal();
      return;
  }
}

// CLI として直接起動されたときのみ実行する（import 時は実行しない）。
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e.stack || e.message);
    process.exit(1);
  });
}
