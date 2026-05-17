import { promises as fs, createWriteStream } from 'node:fs';
import path from 'node:path';

const LEVELS = { debug: 10, info: 20, error: 30 };

function timestampFilename(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  const y = now.getFullYear();
  const m = pad(now.getMonth() + 1);
  const d = pad(now.getDate());
  const hh = pad(now.getHours());
  const mm = pad(now.getMinutes());
  const ss = pad(now.getSeconds());
  return `clip-${y}${m}${d}-${hh}${mm}${ss}.log`;
}

export async function createLogger({ logDir, level = 'info' } = {}) {
  await fs.mkdir(logDir, { recursive: true });
  const filePath = path.join(logDir, timestampFilename());
  const stream = createWriteStream(filePath, { flags: 'a' });
  const threshold = LEVELS[level] ?? LEVELS.info;

  const write = (lvl, args) => {
    if (LEVELS[lvl] < threshold) return;
    const line = `[${new Date().toISOString()}] [${lvl.toUpperCase()}] ${args
      .map((a) => (typeof a === 'string' ? a : JSON.stringify(a)))
      .join(' ')}`;
    stream.write(line + '\n');
    const sink = lvl === 'error' ? console.error : console.log;
    sink(line);
  };

  return {
    debug: (...a) => write('debug', a),
    info: (...a) => write('info', a),
    error: (...a) => write('error', a),
    filePath,
    close: () =>
      new Promise((resolve) => {
        stream.end(resolve);
      }),
  };
}
