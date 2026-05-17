import { chromium } from 'playwright';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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
import { buildMarkdown } from './extract.js';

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

// 拡張子なしの basename を返す。呼び出し側で .html / .md を付与する。
function makeBasename(url, title) {
  const safe = (title || 'untitled')
    .replace(/[\\/:*?"<>|\r\n\t]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 100) || 'untitled';
  // 同タイトルの衝突回避 + URL からの逆引き用に SHA-1 を付与
  const hash = crypto.createHash('sha1').update(url).digest('hex').slice(0, 8);
  return `${safe} (${hash})`;
}

async function writeHtml(saveDir, basename, html) {
  await fs.mkdir(saveDir, { recursive: true });
  const filepath = path.join(saveDir, `${basename}.html`);
  await fs.writeFile(filepath, html, 'utf8');
  return filepath;
}

async function clipOne(context, url, cfg, state, logger) {
  const page = await context.newPage();
  try {
    await gotoEnsureAuth(page, url, cfg, logger);
    const title = await page.title();
    const html = await page.content();
    const basename = makeBasename(url, title);
    const filepath = await writeHtml(cfg.htmlSaveDir, basename, html);
    addClipped(state, url, cfg);
    await saveState(state, cfg.stateFile);
    logger.info(`saved: ${filepath}`);

    // .md は .html の派生物。生成に失敗しても html 保存と state 記録は成功扱い。
    try {
      const md = await buildMarkdown(page, url);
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

      const targets = [];
      for (const u of urls) {
        if (isClipped(state, u)) continue;
        if (shouldSkip(state, u, cfg)) {
          skipped++;
          logger.debug(`skip (failure count): ${u}`);
          continue;
        }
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

main().catch((e) => {
  console.error(e.stack || e.message);
  process.exit(1);
});
