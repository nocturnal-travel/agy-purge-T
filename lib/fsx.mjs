/** agy-purge — 文件底座：原子写、一次性备份、可逆恢复。 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const BACKUP_SUFFIX = '.agypurge.bak';

export function exists(p) {
  try {
    fs.accessSync(p);
    return true;
  } catch {
    return false;
  }
}

export function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

export function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'EMFILE', 'ENFILE']);
let tmpCounter = 0;

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      /* fallback spin */
    }
  }
}

export function stripBom(text) {
  if (typeof text !== 'string') return text;
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

export function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return null;
  }
}

export function readJson(file) {
  const text = readText(file);
  if (text === null) return null;
  try {
    return JSON.parse(stripBom(text));
  } catch {
    return undefined;
  }
}

export function sha256(input) {
  return crypto.createHash('sha256').update(input).digest('hex');
}

/**
 * 先写临时文件再 rename，避免半截文件被宿主读到。
 * Windows 上杀毒软件 / 宿主读句柄可能导致 rename 瞬时 EPERM/EBUSY：
 * 短退避重试后必要时回退覆盖写，并在 finally 里保证不遗留 .tmp。
 */
export function writeAtomic(file, text) {
  ensureDir(path.dirname(file));
  tmpCounter += 1;
  const tmp = `${file}.${process.pid}.${Date.now()}.${tmpCounter}.tmp`;
  let renamed = false;
  try {
    fs.writeFileSync(tmp, text, 'utf8');
    const delays = [15, 30, 60, 120, 200];
    let lastErr = null;
    for (let attempt = 0; attempt <= delays.length; attempt += 1) {
      try {
        fs.renameSync(tmp, file);
        renamed = true;
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (!RETRY_CODES.has(err?.code)) throw err;
        if (attempt < delays.length) sleepSync(delays[attempt]);
      }
    }
    if (lastErr) {
      // Windows 下目标文件若被以共享写方式打开，rename 会持续失败但直接覆写可行
      if (process.platform === 'win32' && RETRY_CODES.has(lastErr.code)) {
        try {
          fs.chmodSync(file, 0o666);
        } catch {
          /* ignore */
        }
        fs.writeFileSync(file, text, 'utf8');
      } else {
        throw lastErr;
      }
    }
  } finally {
    if (!renamed) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* ignore */
      }
    }
  }
  return file;
}

/** 带 Windows 瞬时锁重试与只读属性处理的文件复制。 */
export function copyFileSafe(src, dest) {
  ensureDir(path.dirname(dest));
  const delays = [15, 30, 60, 120];
  for (let attempt = 0; attempt <= delays.length; attempt += 1) {
    try {
      fs.copyFileSync(src, dest);
      return dest;
    } catch (err) {
      if (!RETRY_CODES.has(err?.code) || attempt === delays.length) throw err;
      if (process.platform === 'win32') {
        try {
          fs.chmodSync(dest, 0o666);
        } catch {
          /* ignore */
        }
      }
      sleepSync(delays[attempt]);
    }
  }
  return dest;
}

export function writeJson(file, value) {
  return writeAtomic(file, `${JSON.stringify(value, null, 2)}\n`);
}

/**
 * 首次改动前留一份原件。
 * 已存在备份时**不覆盖**——重复 apply 必须保住最原始的那份。
 */
export function backupOnce(file, suffix = BACKUP_SUFFIX) {
  const backup = `${file}${suffix}`;
  if (!isFile(file) || exists(backup)) return backup;
  copyFileSafe(file, backup);
  return backup;
}

export function hasBackup(file, suffix = BACKUP_SUFFIX) {
  return isFile(`${file}${suffix}`);
}

export function restoreBackup(file, suffix = BACKUP_SUFFIX) {
  const backup = `${file}${suffix}`;
  if (!isFile(backup)) return false;
  ensureDir(path.dirname(file));
  copyFileSafe(backup, file);
  fs.rmSync(backup, { force: true, maxRetries: 5, retryDelay: 50 });
  return true;
}

export function dropBackup(file, suffix = BACKUP_SUFFIX) {
  const backup = `${file}${suffix}`;
  if (!isFile(backup)) return false;
  fs.rmSync(backup, { force: true, maxRetries: 5, retryDelay: 50 });
  return true;
}

export function removeFile(file) {
  if (!exists(file)) return false;
  fs.rmSync(file, { force: true, maxRetries: 5, retryDelay: 50 });
  return true;
}

export function removeTree(dir) {
  if (!exists(dir)) return false;
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  return true;
}

const COPY_SKIP = new Set(['.git', 'node_modules', '.data', 'test', '.github', '.DS_Store']);

export function copyTree(src, dest, { skip = COPY_SKIP } = {}) {
  ensureDir(dest);
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue;
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) copyTree(from, to, { skip });
    else if (entry.isFile()) {
      copyFileSafe(from, to);
    }
  }
  return dest;
}

/** 目录内全部文件（相对路径 + 绝对路径 + sha256 + 字节数），用于 .agy-install.json。 */
export function walkFiles(dir, { skip = COPY_SKIP } = {}) {
  const out = [];
  const walk = (current) => {
    let entries = [];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (skip.has(entry.name)) continue;
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const bytes = fs.readFileSync(full);
        out.push({
          path: path.relative(dir, full).split(path.sep).join('/'),
          absolute: full,
          bytes: bytes.length,
          sha256: sha256(bytes),
        });
      }
    }
  };
  walk(dir);
  out.sort((a, b) => a.path.localeCompare(b.path));
  return out;
}

/** 向上查找最近的已存在祖先目录（用于判断尚未创建的目录将来能否写入）。 */
export function nearestExistingDir(p) {
  let cur = path.resolve(p);
  while (true) {
    if (isDir(cur)) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

/** 只读、无副作用：判断文件或目录是否可写。 */
export function isWritable(p) {
  try {
    fs.accessSync(p, fs.constants.W_OK);
    return true;
  } catch {
    return false;
  }
}
