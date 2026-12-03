/**
 * agy-purge — 路径发现
 *
 * 不硬编码任何盘符 / 用户名。解析顺序与 Antigravity 自身一致：
 *   gemini 根    : $AGY_PURGE_GEMINI_DIR → $GEMINI_DIR → ~/.gemini
 *   customization: $ANTIGRAVITY_CONFIG_DIR → $GEMINI_CONFIG_DIR → <gemini>/config
 *   插件目录     : <customization>/plugins
 *   插件数据     : $AGY_PURGE_DATA → $PLUGIN_DATA → <gemini>/<product>/plugin_data/agy-purge
 *                  （自动识别 antigravity / antigravity-cli / antigravity-ide）
 *   宿主安装     : $ANTIGRAVITY_INSTALL → Desktop(resources/) 或 CLI(agy)
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLUGIN_ID = 'agy-purge';
export const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PRODUCT_DIRS = ['antigravity', 'antigravity-cli', 'antigravity-ide'];

export function expandHome(p) {
  if (!p) return p;
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

function envDir(name) {
  const value = process.env[name];
  return value && value.trim() ? path.resolve(expandHome(value.trim())) : null;
}

function isExistingDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isExistingFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function isExecutableFile(p) {
  try {
    if (!fs.statSync(p).isFile()) return false;
    if (process.platform !== 'win32') fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function windowsExtRank(file) {
  const ext = path.extname(file).toLowerCase();
  if (ext === '.exe') return 0;
  if (ext === '.cmd') return 1;
  if (ext === '.bat') return 2;
  if (ext === '.com') return 3;
  return 4;
}

function normalizePathKey(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function uniquePaths(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!item) continue;
    const key = normalizePathKey(item);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function whichBinaries(name) {
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which';
    const args = process.platform === 'win32' ? [name] : ['-a', name];
    let res = spawnSync(cmd, args, { encoding: 'utf8', timeout: 4000, windowsHide: true });
    if (process.platform !== 'win32' && res.status !== 0) {
      res = spawnSync('which', [name], { encoding: 'utf8', timeout: 4000 });
    }
    if (res.status !== 0) return [];
    const found = uniquePaths(
      String(res.stdout || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s && isExecutableFile(s)),
    );
    if (process.platform === 'win32') {
      found.sort((a, b) => windowsExtRank(a) - windowsExtRank(b));
    }
    return found;
  } catch {
    return [];
  }
}

function whichBinary(name) {
  return whichBinaries(name)[0] || null;
}

const cliVersionCache = new Map();

function detectCliVersion(binPath) {
  try {
    const stat = fs.statSync(binPath);
    const cacheKey = `${normalizePathKey(binPath)}:${stat.size}:${stat.mtimeMs}`;
    if (cliVersionCache.has(cacheKey)) return cliVersionCache.get(cacheKey);
    let res;
    if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(binPath)) {
      const comspec = process.env.ComSpec || 'cmd.exe';
      const cmdLine = `call "${binPath.replace(/"/g, '\\"')}" "--version"`;
      res = spawnSync(comspec, ['/d', '/s', '/c', `"${cmdLine}"`], {
        encoding: 'utf8',
        timeout: 3000,
        windowsHide: true,
        windowsVerbatimArguments: true,
      });
    } else {
      res = spawnSync(binPath, ['--version'], {
        encoding: 'utf8',
        timeout: 3000,
        windowsHide: true,
      });
    }
    const text = String(res.stdout || '').trim();
    const match = /\d+\.\d+\.\d+(?:[-+][\w.-]+)?/.exec(text);
    const version = res.status === 0 && match ? match[0] : null;
    cliVersionCache.set(cacheKey, version);
    return version;
  } catch {
    return null;
  }
}

export function geminiDir() {
  return envDir('AGY_PURGE_GEMINI_DIR') || envDir('GEMINI_DIR') || path.join(os.homedir(), '.gemini');
}

export function configRoot() {
  return (
    envDir('ANTIGRAVITY_CONFIG_DIR') ||
    envDir('GEMINI_CONFIG_DIR') ||
    path.join(geminiDir(), 'config')
  );
}

export function pluginsDir(root = configRoot()) {
  return path.join(root, 'plugins');
}

export function pluginInstallDir(root = configRoot()) {
  return path.join(pluginsDir(root), PLUGIN_ID);
}

/**
 * 解析产品级 appData 目录名（antigravity / antigravity-cli / antigravity-ide）。
 * 优先复用已有插件数据的产品目录，其次复用已存在的产品根目录。
 */
export function detectProductDir(gDir = geminiDir()) {
  const dataCandidates = PRODUCT_DIRS.map((name) => ({
    name,
    productDir: path.join(gDir, name),
    pluginData: path.join(gDir, name, 'plugin_data', PLUGIN_ID),
  }));

  // 1. 已有 config.json 或 prompt-inject.md 的数据目录优先（保证升级不丢失旧数据）
  for (const c of dataCandidates) {
    if (isExistingFile(path.join(c.pluginData, 'config.json')) || isExistingFile(path.join(c.pluginData, 'prompt-inject.md'))) {
      return c.name;
    }
  }
  // 2. 已存在 plugin_data/agy-purge 目录
  for (const c of dataCandidates) {
    if (isExistingDir(c.pluginData)) return c.name;
  }
  // 3. 已存在的产品根目录（例如 Linux 服务器上只有 ~/.gemini/antigravity-cli）
  for (const c of dataCandidates) {
    if (isExistingDir(c.productDir)) return c.name;
  }
  return 'antigravity';
}

export function dataDir() {
  return (
    envDir('AGY_PURGE_DATA') ||
    envDir('PLUGIN_DATA') ||
    path.join(geminiDir(), detectProductDir(), 'plugin_data', PLUGIN_ID)
  );
}

export function logsDir() {
  return path.join(dataDir(), 'log');
}

export function userDataDir() {
  const forced = envDir('ANTIGRAVITY_USER_DATA');
  if (forced) return forced;
  if (process.platform === 'win32') {
    return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'Antigravity');
  }
  if (process.platform === 'darwin') {
    return path.join(os.homedir(), 'Library', 'Application Support', 'Antigravity');
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  // Linux 下 Antigravity 配置目录常见为小写 antigravity，也兼容首字母大写
  const lower = path.join(xdg, 'antigravity');
  const upper = path.join(xdg, 'Antigravity');
  if (isExistingDir(lower)) return lower;
  if (isExistingDir(upper)) return upper;
  return lower;
}

/** Antigravity Desktop 安装根（含 resources/ 的那一层）。返回全部候选。 */
export function installRoots() {
  const forced = envDir('ANTIGRAVITY_INSTALL');
  if (forced) {
    if (/^antigravity(\.exe)?$/i.test(path.basename(forced)) && isExistingFile(forced)) {
      return uniquePaths([path.dirname(forced), forced]);
    }
    return [forced];
  }

  const candidates = [];
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    candidates.push(
      path.join(local, 'Programs', 'Antigravity'),
      path.join(local, 'Programs', 'antigravity'),
      path.join(local, 'Antigravity'),
      path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Antigravity'),
      path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Antigravity'),
      path.join(os.homedir(), 'scoop', 'apps', 'antigravity', 'current'),
    );
    for (const bin of [...whichBinaries('Antigravity.exe'), ...whichBinaries('antigravity')]) {
      try {
        const real = fs.realpathSync(bin);
        const dir = path.dirname(real);
        candidates.push(dir, path.dirname(dir));
      } catch {
        /* ignore */
      }
    }
  } else if (process.platform === 'darwin') {
    candidates.push('/Applications/Antigravity.app/Contents', path.join(os.homedir(), 'Applications', 'Antigravity.app', 'Contents'));
  } else {
    candidates.push(
      '/opt/Antigravity',
      '/opt/antigravity',
      '/usr/share/antigravity',
      '/usr/lib/antigravity',
      '/usr/local/share/antigravity',
      path.join(os.homedir(), '.local', 'share', 'antigravity'),
      '/snap/antigravity/current',
    );
    for (const bin of whichBinaries('antigravity')) {
      try {
        const real = fs.realpathSync(bin);
        const dir = path.dirname(real);
        candidates.push(dir, path.dirname(dir));
      } catch {
        /* ignore */
      }
    }
  }
  return uniquePaths(candidates);
}

/** Antigravity CLI (`agy`) 可执行文件候选路径。 */
export function cliCandidates() {
  const forced = envDir('ANTIGRAVITY_INSTALL');
  if (forced) {
    if (process.platform === 'win32') {
      return uniquePaths([
        forced,
        path.join(forced, 'agy.exe'),
        path.join(forced, 'agy.cmd'),
        path.join(forced, 'bin', 'agy.exe'),
        path.join(forced, 'bin', 'agy.cmd'),
      ]);
    }
    return uniquePaths([forced, path.join(forced, 'agy'), path.join(forced, 'bin', 'agy')]);
  }

  const candidates = [...whichBinaries('agy')];

  if (process.platform === 'win32') {
    const home = os.homedir();
    const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const roaming = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    const dirs = [
      path.join(home, '.local', 'bin'),
      path.join(local, 'Programs', 'Antigravity', 'bin'),
      path.join(local, 'Antigravity', 'bin'),
      path.join(roaming, 'Antigravity', 'bin'),
      path.join(roaming, 'npm'),
      path.join(home, '.antigravity', 'bin'),
      path.join(geminiDir(), 'antigravity-cli', 'bin'),
      path.join(home, 'scoop', 'shims'),
    ];
    for (const dir of dirs) {
      candidates.push(path.join(dir, 'agy.exe'), path.join(dir, 'agy.cmd'), path.join(dir, 'agy.bat'));
    }
  } else {
    candidates.push(
      path.join(os.homedir(), '.local', 'bin', 'agy'),
      '/usr/local/bin/agy',
      '/usr/bin/agy',
      '/opt/homebrew/bin/agy',
      path.join(os.homedir(), '.antigravity', 'bin', 'agy'),
      path.join(geminiDir(), 'antigravity-cli', 'bin', 'agy'),
    );
  }
  return uniquePaths(candidates);
}

function resolveLanguageServerPath(root) {
  const candidates =
    process.platform === 'win32'
      ? [
          path.join(root, 'resources', 'bin', 'language_server.exe'),
          path.join(root, 'resources', 'bin', 'language_server_windows_x64.exe'),
          path.join(root, 'resources', 'app', 'extensions', 'antigravity', 'bin', 'language_server_windows_x64.exe'),
        ]
      : [
          path.join(root, 'resources', 'bin', 'language_server'),
          path.join(root, 'resources', 'bin', 'language_server_linux_x64'),
          path.join(root, 'resources', 'bin', 'language_server_macos_arm64'),
        ];
  return candidates.find((p) => isExistingFile(p)) || candidates[0];
}

function buildDesktopHost(root) {
  const executable =
    process.platform === 'win32'
      ? path.join(root, 'Antigravity.exe')
      : process.platform === 'darwin'
        ? path.join(root, 'MacOS', 'Antigravity')
        : path.join(root, 'antigravity');
  return {
    kind: 'desktop',
    root,
    display: `Antigravity Desktop · ${root}`,
    resources: path.join(root, 'resources'),
    asar: path.join(root, 'resources', 'app.asar'),
    languageServer: resolveLanguageServerPath(root),
    executable,
    appDataDir: path.join(geminiDir(), 'antigravity'),
    version: null,
  };
}

function buildCliHost(binPath) {
  let resolved = binPath;
  try {
    resolved = fs.realpathSync(binPath);
  } catch {
    /* keep original */
  }
  const version = detectCliVersion(resolved);
  return {
    kind: 'cli',
    root: path.dirname(resolved),
    display: `Antigravity CLI${version ? ` v${version}` : ''} · ${resolved}`,
    resources: null,
    asar: null,
    languageServer: null,
    executable: resolved,
    appDataDir: path.join(geminiDir(), 'antigravity-cli'),
    version,
  };
}

/** 发现本机所有 Antigravity 宿主（Desktop + CLI）。 */
export function findInstalls() {
  const found = [];
  const seen = new Set();

  for (const root of installRoots()) {
    try {
      if (fs.existsSync(path.join(root, 'resources'))) {
        let realRoot = root;
        try {
          realRoot = fs.realpathSync(root);
        } catch {
          /* keep original */
        }
        const key = `desktop:${normalizePathKey(realRoot)}`;
        if (!seen.has(key)) {
          seen.add(key);
          found.push(buildDesktopHost(realRoot));
        }
      }
    } catch {
      /* 继续找下一个候选 */
    }
  }

  for (const candidate of cliCandidates()) {
    try {
      if (isExecutableFile(candidate) && !/^antigravity(\.exe)?$/i.test(path.basename(candidate))) {
        const real = fs.realpathSync(candidate);
        const key = `cli:${normalizePathKey(real)}`;
        if (!seen.has(key)) {
          seen.add(key);
          found.push(buildCliHost(real));
        }
      }
    } catch {
      /* 继续找下一个候选 */
    }
  }

  return found;
}

export function findInstall() {
  const all = findInstalls();
  return all[0] || null;
}

/** 项目级（团队共享）定制根：<cwd>/.agents */
export function projectAgentsDir(cwd = process.cwd()) {
  return path.join(path.resolve(cwd), '.agents');
}

export function projectPluginDir(cwd = process.cwd()) {
  return path.join(projectAgentsDir(cwd), 'plugins', PLUGIN_ID);
}

/**
 * 宿主构建指纹：
 *  - Desktop：app.asar 的尺寸 + sha256
 *  - CLI    ：agy 可执行文件的尺寸 + 哈希（超过 32MB 时采样头/中/尾各 64KB，毫秒级且确定性一致）
 * Antigravity 升级后这个值一定变——用它判断「插件是不是还配着当前这版宿主」。
 */
let fingerprintCache = null;
const FULL_HASH_LIMIT = 32 * 1024 * 1024;
const SAMPLE_CHUNK = 64 * 1024;

function hashFileFast(filePath, size) {
  const hash = crypto.createHash('sha256');
  if (size <= FULL_HASH_LIMIT) {
    hash.update(fs.readFileSync(filePath));
    return hash.digest('hex').slice(0, 16);
  }
  hash.update(`size:${size}:`);
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(SAMPLE_CHUNK);
    const offsets = [0, Math.floor((size - SAMPLE_CHUNK) / 2), Math.max(0, size - SAMPLE_CHUNK)];
    for (const offset of offsets) {
      const read = fs.readSync(fd, buf, 0, SAMPLE_CHUNK, offset);
      hash.update(buf.subarray(0, read));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex').slice(0, 16);
}

export function hostFingerprint(host = findInstall()) {
  if (!host) return null;
  const target = host.asar && isExistingFile(host.asar) ? host.asar : host.executable;
  if (!target) return null;
  try {
    const stat = fs.statSync(target);
    const key = `${target}:${stat.size}:${stat.mtimeMs}`;
    if (fingerprintCache && fingerprintCache.key === key) return fingerprintCache.value;
    const sha = hashFileFast(target, stat.size);
    const value = {
      id: `${stat.size}-${sha}`,
      size: stat.size,
      sha256: sha,
      kind: host.kind || (host.asar ? 'desktop' : 'cli'),
      file: target,
      version: host.version || null,
      at: new Date().toISOString(),
    };
    fingerprintCache = { key, value };
    return value;
  } catch {
    return null;
  }
}

export function resolveContext({ scope = 'user', cwd = process.cwd(), root } = {}) {
  const customizationRoot = root ? path.resolve(root) : configRoot();
  const project = scope === 'project';
  const hosts = findInstalls();
  return {
    scope,
    cwd: path.resolve(cwd),
    geminiDir: geminiDir(),
    configRoot: customizationRoot,
    pluginsDir: pluginsDir(customizationRoot),
    installDir: project ? projectPluginDir(cwd) : pluginInstallDir(customizationRoot),
    dataDir: dataDir(),
    logsDir: logsDir(),
    userDataDir: userDataDir(),
    repoRoot: REPO_ROOT,
    host: hosts[0] || null,
    hosts,
    configFile: path.join(customizationRoot, 'config.json'),
  };
}
