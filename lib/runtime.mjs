/**
 * agy-purge — 运行时解析
 *
 * Antigravity 的 hook 命令在 Windows 上由 `cmd /c` 执行、在 Unix 上由 `sh -c`
 * 执行，且 cwd 是插件目录。这里按顺序找一个**真正能执行脚本的 JS 运行时**，
 * 并把绝对路径写进 hooks.json。
 *
 * 重要：**不再把 Antigravity.exe 当 Node 用**。
 * 直接拉起宿主 exe 会触发 Windows 的「打开文件 - 安全警告：无法验证发布者」，
 * 而且 hooks 每次调用都会拉一次 200MB 的 Electron，既慢又容易被安全软件拦，
 * 严重时会让 Antigravity 自己打不开。现在只接受：
 *
 *   1. $AGY_PURGE_NODE
 *   2. 当前进程可执行体（CLI 本身就是 node 时最可靠）
 *   3. PATH 及系统/版本管理器标准路径上的 node（≥ 18）
 *   4. Antigravity 自带的 agy-node 垫片——**需显式允许**
 *      （`--allow-shim-runtime` 或 AGY_PURGE_ALLOW_APP_NODE=1），因为它内部仍会拉起宿主 exe
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandHome, geminiDir, userDataDir } from './paths.mjs';

export const MIN_NODE_MAJOR = 18;

export function isAppExecutable(bin) {
  if (!bin) return false;
  const leaf = String(bin).trim().split(/[\\/]/).pop() || '';
  return /^antigravity(\.exe)?$/i.test(leaf);
}

export function isWindowsBatchFile(bin, platform = process.platform) {
  return platform === 'win32' && /\.(cmd|bat)$/i.test(String(bin || '').trim());
}

export function quoteArg(value, { platform = process.platform } = {}) {
  const text = String(value);
  if (platform === 'win32') {
    return `"${text.replace(/"/g, '\\"')}"`;
  }
  return `"${text.replace(/(["\\$`])/g, '\\$1')}"`;
}

/**
 * 跨平台安全执行外部运行时或脚本。
 * Node 18.20+/20.12+/22+ 在 Windows 上直接 spawnSync('.cmd'/'.bat') 会抛 EINVAL；
 * 对 .cmd/.bat 统一经由 cmd.exe /d /s /c "call ..." 调用，避免 EINVAL 与空格路径断裂。
 */
export function spawnRuntimeSync(bin, args = [], options = {}) {
  const platform = options.platform || process.platform;
  const { platform: _ignored, ...spawnOpts } = options;
  if (isWindowsBatchFile(bin, platform)) {
    const comspec = process.env.ComSpec || 'cmd.exe';
    const cmdLine = `call ${[bin, ...args].map((a) => quoteArg(a, { platform: 'win32' })).join(' ')}`;
    return spawnSync(comspec, ['/d', '/s', '/c', `"${cmdLine}"`], {
      windowsHide: true,
      ...spawnOpts,
      windowsVerbatimArguments: true,
    });
  }
  return spawnSync(bin, args, {
    windowsHide: true,
    ...spawnOpts,
  });
}

/**
 * 用与 Antigravity 宿主一致的 shell 方式执行单条 hooks.json 命令（Windows: cmd /d /c，Unix: sh -c）。
 * Windows 上故意不加 /s 也不包外层引号，验证命令在最严格的 cmd /c 引号剥离规则下也能正常跑通。
 */
export function spawnShellCommandSync(command, options = {}) {
  const platform = options.platform || process.platform;
  const { platform: _ignored, ...spawnOpts } = options;
  if (platform === 'win32') {
    const comspec = process.env.ComSpec || 'cmd.exe';
    return spawnSync(comspec, ['/d', '/c', String(command)], {
      windowsHide: true,
      ...spawnOpts,
      windowsVerbatimArguments: true,
    });
  }
  const sh = fs.existsSync('/bin/sh') ? '/bin/sh' : 'sh';
  return spawnSync(sh, ['-c', String(command)], spawnOpts);
}

export function nodeMajor(bin, env = {}) {
  if (!bin || isAppExecutable(bin)) return null;
  try {
    const res = spawnRuntimeSync(bin, ['-e', 'process.stdout.write(process.versions.node)'], {
      encoding: 'utf8',
      timeout: 8000,
      windowsHide: true,
      env: { ...process.env, ...env },
    });
    if (res.error || res.status !== 0) return null;
    const match = /(\d+)\.\d+\.\d+/.exec(String(res.stdout || '').trim());
    const major = match ? Number(match[1]) : Number(String(res.stdout || '').trim().split('.')[0]);
    return Number.isFinite(major) ? major : null;
  } catch {
    return null;
  }
}

function isRunnableCandidate(file) {
  try {
    if (!file || !fs.statSync(file).isFile()) return false;
    if (process.platform !== 'win32') fs.accessSync(file, fs.constants.X_OK);
    return !isAppExecutable(file);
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

function listNvmUnixNodes() {
  const base = path.join(os.homedir(), '.nvm', 'versions', 'node');
  try {
    return fs
      .readdirSync(base)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      .map((dir) => path.join(base, dir, 'bin', 'node'));
  } catch {
    return [];
  }
}

export function nodeCandidates() {
  const raw = [];

  if (process.platform === 'win32') {
    for (const query of ['node.exe', 'node']) {
      const res = spawnSync('where', [query], {
        encoding: 'utf8',
        timeout: 5000,
        windowsHide: true,
      });
      if (res.status === 0) {
        for (const line of String(res.stdout || '').split(/\r?\n/)) {
          const trimmed = line.trim();
          if (trimmed) raw.push(trimmed);
        }
      }
    }

    const home = os.homedir();
    const local = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const roaming = process.env.APPDATA || path.join(home, 'AppData', 'Roaming');
    const pf = process.env.ProgramFiles || 'C:\\Program Files';
    const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';

    if (process.env.NVM_SYMLINK) raw.push(path.join(process.env.NVM_SYMLINK, 'node.exe'));
    if (process.env.VOLTA_HOME) raw.push(path.join(process.env.VOLTA_HOME, 'bin', 'node.exe'));
    if (process.env.FNM_DIR) raw.push(path.join(process.env.FNM_DIR, 'aliases', 'default', 'node.exe'));
    if (process.env.ChocolateyInstall) raw.push(path.join(process.env.ChocolateyInstall, 'bin', 'node.exe'));

    raw.push(
      path.join(pf, 'nodejs', 'node.exe'),
      path.join(pf86, 'nodejs', 'node.exe'),
      path.join(local, 'Programs', 'nodejs', 'node.exe'),
      'C:\\nvm4w\\nodejs\\node.exe',
      path.join(local, 'Volta', 'bin', 'node.exe'),
      path.join(roaming, 'fnm', 'aliases', 'default', 'node.exe'),
      path.join(local, 'fnm', 'aliases', 'default', 'node.exe'),
      path.join(home, 'scoop', 'apps', 'nodejs', 'current', 'node.exe'),
      path.join(home, 'scoop', 'apps', 'nodejs-lts', 'current', 'node.exe'),
      path.join(home, 'scoop', 'shims', 'node.exe'),
      path.join(local, 'mise', 'shims', 'node.exe'),
    );

    const seen = new Set();
    const valid = [];
    for (const candidate of raw) {
      const resolved = path.resolve(candidate);
      const key = resolved.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      if (isRunnableCandidate(resolved)) valid.push(resolved);
    }
    valid.sort((a, b) => windowsExtRank(a) - windowsExtRank(b));
    return valid;
  }

  for (const args of [['-a', 'node'], ['node']]) {
    const res = spawnSync('which', args, {
      encoding: 'utf8',
      timeout: 5000,
    });
    if (res.status === 0) {
      for (const line of String(res.stdout || '').split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) raw.push(trimmed);
      }
      if (raw.length) break;
    }
  }

  raw.push(
    path.join(os.homedir(), '.nvm', 'current', 'bin', 'node'),
    ...listNvmUnixNodes(),
    path.join(os.homedir(), '.volta', 'bin', 'node'),
    path.join(os.homedir(), '.fnm', 'current', 'bin', 'node'),
    path.join(os.homedir(), '.local', 'share', 'mise', 'shims', 'node'),
    '/opt/homebrew/bin/node',
    '/usr/local/bin/node',
    '/usr/bin/node',
  );

  const seen = new Set();
  const valid = [];
  for (const candidate of raw) {
    const resolved = path.resolve(candidate);
    if (seen.has(resolved)) continue;
    seen.add(resolved);
    if (isRunnableCandidate(resolved)) valid.push(resolved);
  }
  return valid;
}

function agyNodeShim() {
  const dirs = [path.join(userDataDir(), 'bin')];
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    dirs.push(
      path.join(local, 'Antigravity', 'bin'),
      path.join(local, 'Programs', 'Antigravity', 'bin'),
      path.join(geminiDir(), 'antigravity-cli', 'bin'),
    );
  } else if (process.platform !== 'darwin') {
    const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
    dirs.push(
      path.join(xdg, 'antigravity', 'bin'),
      path.join(xdg, 'Antigravity', 'bin'),
      path.join(geminiDir(), 'antigravity-cli', 'bin'),
    );
  }
  const names = process.platform === 'win32' ? ['agy-node.cmd', 'agy-node.exe', 'agy-node'] : ['agy-node', 'agy-node.sh'];
  for (const dir of new Set(dirs)) {
    for (const name of names) {
      const full = path.join(dir, name);
      if (fs.existsSync(full)) return full;
    }
  }
  return null;
}

export function allowShimRuntime(explicit) {
  if (typeof explicit === 'boolean') return explicit;
  return String(process.env.AGY_PURGE_ALLOW_APP_NODE || '') === '1';
}

/**
 * @returns {{
 *   ok: boolean, kind: 'node'|'agy-node'|null, version: number|null,
 *   bin: string|null, env: Record<string,string>, note: string,
 *   remediation?: string
 * }}
 */
export function resolveRuntime({ allowShim } = {}) {
  const shimAllowed = allowShimRuntime(allowShim);
  const notFound = {
    ok: false,
    kind: null,
    version: null,
    bin: null,
    env: {},
    note: `未找到 Node ≥ ${MIN_NODE_MAJOR}`,
    remediation: '安装 Node.js 18+（https://nodejs.org），或设置 AGY_PURGE_NODE 指向 node 可执行文件',
  };

  const forced = process.env.AGY_PURGE_NODE && process.env.AGY_PURGE_NODE.trim();
  if (forced) {
    const bin = path.resolve(expandHome(forced));
    if (isAppExecutable(bin)) {
      return { ...notFound, bin, note: 'AGY_PURGE_NODE 不能指向宿主 Antigravity 可执行文件' };
    }
    const major = nodeMajor(bin);
    if (major && major >= MIN_NODE_MAJOR) {
      return { ok: true, kind: 'node', version: major, bin, env: {}, note: 'AGY_PURGE_NODE' };
    }
    return { ...notFound, bin, note: `AGY_PURGE_NODE 不可用或低于 v${MIN_NODE_MAJOR}` };
  }

  if (!/electron/i.test(process.versions.electron || '') && process.execPath && !isAppExecutable(process.execPath)) {
    const major = nodeMajor(process.execPath);
    if (major && major >= MIN_NODE_MAJOR) {
      return { ok: true, kind: 'node', version: major, bin: process.execPath, env: {}, note: '当前进程' };
    }
  }

  for (const candidate of nodeCandidates()) {
    const major = nodeMajor(candidate);
    if (major && major >= MIN_NODE_MAJOR) {
      return { ok: true, kind: 'node', version: major, bin: candidate, env: {}, note: 'PATH' };
    }
  }

  const shim = agyNodeShim();
  if (shim && shimAllowed) {
    const major = nodeMajor(shim);
    if (major && major >= MIN_NODE_MAJOR) {
      return {
        ok: true,
        kind: 'agy-node',
        version: major,
        bin: shim,
        env: {},
        note: 'Antigravity agy-node 垫片（显式允许）',
      };
    }
  }

  if (shim && !shimAllowed) {
    const hostHint =
      process.platform === 'win32'
        ? '它内部仍会拉起 Antigravity.exe，可能触发系统安全警告'
        : '它内部仍会拉起 Electron 宿主，开销大且不稳定';
    return {
      ...notFound,
      note: `只找到 Antigravity 的 agy-node 垫片（${shim}），默认不使用`,
      remediation: `装 Node.js 18+ 更稳；确实要用宿主自带垫片，加 --allow-shim-runtime（${hostHint}）`,
    };
  }

  return notFound;
}

/**
 * 生成写进 hooks.json 的整条命令。
 * Windows 下使用 `call "node.exe" "script.mjs"`，规避 `cmd /c` 对首尾双引号的剥离规则
 * （避免 `C:\Program Files\nodejs\node.exe` 或含空格用户名被截断），同时兼容 `.cmd` 垫片。
 */
export function renderCommand(runtime, scriptPath, extraArgs = [], { platform = process.platform } = {}) {
  if (!runtime?.ok) return null;
  const args = [scriptPath, ...extraArgs].map((a) => quoteArg(a, { platform })).join(' ');
  const envEntries = Object.entries(runtime.env || {});

  if (platform === 'win32') {
    const invoke = `call ${quoteArg(runtime.bin, { platform })} ${args}`;
    if (!envEntries.length) return invoke;
    const prefix = envEntries
      .map(([k, v]) => `set "${k}=${String(v).replace(/"/g, '')}"`)
      .join(' && ');
    return `${prefix} && ${invoke}`;
  }

  const invoke = `${quoteArg(runtime.bin, { platform })} ${args}`;
  if (!envEntries.length) return invoke;
  const envPrefix = envEntries.map(([k, v]) => `${k}=${quoteArg(v, { platform })}`).join(' ');
  return `${envPrefix} ${invoke}`;
}
