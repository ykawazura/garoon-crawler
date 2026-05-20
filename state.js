import { promises as fs } from 'node:fs';
import path from 'node:path';

const EMPTY_STATE = () => ({ clipped: [], failures: {}, attachments: {} });

export async function loadState(stateFile) {
  try {
    const raw = await fs.readFile(stateFile, 'utf8');
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed.clipped)) parsed.clipped = [];
    if (!parsed.failures || typeof parsed.failures !== 'object') parsed.failures = {};
    // attachments: ダウンロード済み添付の fid → 保存先相対パス。重複DL防止用。
    if (!parsed.attachments || typeof parsed.attachments !== 'object') {
      parsed.attachments = {};
    }
    return parsed;
  } catch (e) {
    if (e.code === 'ENOENT') return EMPTY_STATE();
    throw new Error(`failed to read state file ${stateFile}: ${e.message}`);
  }
}

export async function saveState(state, stateFile) {
  const dir = path.dirname(path.resolve(stateFile));
  await fs.mkdir(dir, { recursive: true });
  const tmp = `${stateFile}.tmp-${process.pid}`;
  const json = JSON.stringify(state, null, 2);
  await fs.writeFile(tmp, json, 'utf8');
  await fs.rename(tmp, stateFile);
}

export function isClipped(state, url) {
  return state.clipped.some((entry) => entry.url === url);
}

// failure 回数が上限に達した URL はスキップ対象。
// clipped 済みかどうかは呼び出し側で判定する
// （html が消失した clipped 通知の再取得を許すため）。
export function shouldSkip(state, url, config) {
  const f = state.failures[url];
  return Boolean(f && f.count >= config.maxFailureCount);
}

export function addClipped(state, url, config) {
  if (isClipped(state, url)) return;
  state.clipped.push({ url, clippedAt: new Date().toISOString() });
  if (state.clipped.length > config.maxClippedHistory) {
    state.clipped.splice(0, state.clipped.length - config.maxClippedHistory);
  }
  // 成功したら failure 記録はクリア
  if (state.failures[url]) delete state.failures[url];
}

export function recordFailure(state, url, err) {
  const existing = state.failures[url] || { count: 0 };
  state.failures[url] = {
    count: existing.count + 1,
    lastAt: new Date().toISOString(),
    lastError: err && err.message ? err.message : String(err),
  };
}
