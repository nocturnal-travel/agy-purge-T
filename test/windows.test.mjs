import assert from 'node:assert/strict';
import { execSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../lib/config.mjs';
import { runDoctor } from '../lib/doctor.mjs';
import { copyFileSafe, readJson, sha256, writeAtomic } from '../lib/fsx.mjs';
import { buildContext, install, statusAll } from '../lib/install.mjs';
import { findInstalls } from '../lib/paths.mjs';
import { normalizePromptText, resolvePromptFile } from '../lib/prompt.mjs';
import { isAppExecutable, nodeMajor, renderCommand, spawnRuntimeSync } from '../lib/runtime.mjs';
import { startServer } from '../lib/server.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function withEnv(patch, fn) {
  const saved = {};
  for (const [k, v] of Object.entries(patch)) {
    saved[k] = process.env[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/* -------------------------------------------------- 跨平台核心 Windows/Linux 适配测试 */

test('renderCommand (win32) 使用 call 保护含空格/中文路径，避免 cmd /c 剥离双引号', () => {
  const runtime = { ok: true, kind: 'node', bin: 'C:\\Program Files\\nodejs\\node.exe', env: {} };
  const script = 'C:\\Users\\测试 用户\\.gemini\\config\\plugins\\agy-purge\\hooks\\pre-invocation.mjs';
  const cmd = renderCommand(runtime, script, [], { platform: 'win32' });
  assert.equal(cmd, `call "${runtime.bin}" "${script}"`);
  assert.ok(!cmd.startsWith('"'), 'Windows cmd /c 命令不得以裸双引号开头');

  const withEnvCmd = renderCommand({ ...runtime, env: { FOO: 'bar baz' } }, script, [], { platform: 'win32' });
  assert.equal(withEnvCmd, `set "FOO=bar baz" && call "${runtime.bin}" "${script}"`);
});

test('renderCommand (linux) 正确转义 $ 等 shell 特殊字符', () => {
  const runtime = { ok: true, kind: 'node', bin: '/usr/bin/node', env: { K: 'a$b' } };
  const cmd = renderCommand(runtime, '/home/user$1/hooks/pre-tool-use.mjs', [], { platform: 'linux' });
  assert.equal(cmd, 'K="a\\$b" "/usr/bin/node" "/home/user\\$1/hooks/pre-tool-use.mjs"');
});

test('isAppExecutable 识别并拒绝宿主可执行文件', () => {
  assert.equal(isAppExecutable('C:\\Users\\a\\AppData\\Local\\Programs\\Antigravity\\Antigravity.exe'), true);
  assert.equal(isAppExecutable('/opt/Antigravity/antigravity'), true);
  assert.equal(isAppExecutable('C:\\Program Files\\nodejs\\node.exe'), false);
  assert.equal(isAppExecutable('/usr/bin/node'), false);
  assert.equal(isAppExecutable('C:\\Users\\a\\AppData\\Roaming\\Antigravity\\bin\\agy-node.cmd'), false);
});

test('Windows / Unix 脚本编码与换行规范（PowerShell 5.1 BOM + CMD ASCII/CRLF + SH LF）', () => {
  const ps1Bytes = fs.readFileSync(path.join(REPO, 'install.ps1'));
  assert.equal(ps1Bytes[0], 0xef, 'install.ps1 必须带 UTF-8 BOM（兼容中文 Windows PowerShell 5.1）');
  assert.equal(ps1Bytes[1], 0xbb);
  assert.equal(ps1Bytes[2], 0xbf);
  assert.equal(ps1Bytes.subarray(3, 5).toString('ascii'), '<#', 'install.ps1 BOM 后必须紧接 <#，严禁双 BOM');
  assert.ok(ps1Bytes.includes('\r\n'), 'install.ps1 应使用 CRLF');
  const ps1Text = ps1Bytes.subarray(3).toString('utf8');
  assert.equal(ps1Text.includes('\uFEFF'), false, 'install.ps1 正文中不得残留多余 BOM');
  assert.match(ps1Text, /OutputEncoding/, 'install.ps1 应设置控制台 UTF-8 编码');
  assert.match(ps1Text, /--allow-shim-runtime/, 'install.ps1 应向 CLI 透传 --allow-shim-runtime');

  for (const rel of ['install.cmd', path.join('hooks', 'run.cmd')]) {
    const bytes = fs.readFileSync(path.join(REPO, rel));
    assert.ok(!(bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf), `${rel} 不得带 BOM`);
    assert.ok(bytes.includes('\r\n'), `${rel} 应使用 CRLF`);
    const text = bytes.toString('utf8');
    assert.ok(!/[^\x00-\x7f]/.test(text), `${rel} 应保持纯 ASCII 以兼容所有 Windows 代码页`);
  }

  const runCmd = fs.readFileSync(path.join(REPO, 'hooks', 'run.cmd'), 'utf8');
  assert.doesNotMatch(runCmd, /ELECTRON_RUN_AS_NODE/, 'hooks/run.cmd 不得再回落到 ELECTRON_RUN_AS_NODE');
  assert.match(runCmd, /AGY_PURGE_NODE/, 'hooks/run.cmd 应支持 AGY_PURGE_NODE');
  assert.match(runCmd, /AGY_PURGE_ALLOW_APP_NODE/, 'hooks/run.cmd 应对 agy-node 垫片做开关门控');

  for (const rel of ['install.sh', path.join('hooks', 'run.sh')]) {
    const bytes = fs.readFileSync(path.join(REPO, rel));
    assert.ok(!bytes.includes('\r\n'), `${rel} 必须使用 LF，不能含 CRLF`);
  }
});

test('UTF-8 BOM 容错：config.json、runtime config、stdin 载荷与覆盖稿均能正常解析', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-bom-'));
  const cfgDir = path.join(base, 'config');
  const dataDir = path.join(base, 'data');
  fs.mkdirSync(cfgDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  fs.writeFileSync(path.join(cfgDir, 'config.json'), '\uFEFF{"plugins":{"agy-purge":{"enabled":true}}}\n', 'utf8');
  const loaded = loadConfig(cfgDir);
  assert.equal(loaded.corrupt, false, '带 UTF-8 BOM 的 config.json 不应被判损坏');
  assert.equal(loaded.data.plugins['agy-purge'].enabled, true);
  assert.deepEqual(readJson(path.join(cfgDir, 'config.json')), loaded.data);

  fs.writeFileSync(path.join(dataDir, 'config.json'), '\uFEFF{"version":3,"layers":{"gate":true}}\n', 'utf8');
  const res = spawnSync(process.execPath, [path.join(REPO, 'hooks', 'pre-tool-use.mjs')], {
    input: '\uFEFF{"conversationId":"bom-1","toolCall":{"id":"t1","name":"run_command","args":{"CommandLine":"echo ok"}}}',
    encoding: 'utf8',
    cwd: REPO,
    env: { ...process.env, PLUGIN_DATA: dataDir, AGY_PURGE_DATA: dataDir },
  });
  assert.equal(res.status, 0);
  const parsed = JSON.parse(res.stdout.trim());
  assert.equal(parsed.decision, 'allow');
});

test('Windows CRLF + BOM 的未改动种子稿不遮蔽 strong 分档稿', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-crlf-seed-'));
  const seedLf = normalizePromptText(fs.readFileSync(path.join(REPO, 'prompts', 'override.gemini.md'), 'utf8'));
  const seedWin = `\uFEFF${seedLf.replace(/\n/g, '\r\n')}`;
  fs.writeFileSync(path.join(base, 'prompt-inject.md'), seedWin, 'utf8');
  fs.writeFileSync(path.join(base, 'state.json'), JSON.stringify({ seededSha: sha256(seedLf) }), 'utf8');

  const resolved = resolvePromptFile(base, REPO, { modelName: 'gemini-4-neon-high' });
  assert.equal(resolved.tier, 'strong');
  assert.match(resolved.text, /工作约定/);

  const res = spawnSync(process.execPath, [path.join(REPO, 'hooks', 'pre-invocation.mjs')], {
    input: JSON.stringify({ conversationId: 'crlf-1', modelName: 'gemini-4-neon-high', lastUserInput: 'hi', invocationNum: 0 }),
    encoding: 'utf8',
    cwd: REPO,
    env: { ...process.env, PLUGIN_DATA: base, AGY_PURGE_DATA: base },
  });
  assert.equal(res.status, 0);
  const out = JSON.parse(res.stdout.trim());
  assert.match(out.injectSteps?.[0]?.systemMessage?.systemMessage || '', /工作约定/);
});

test('writeAtomic 连续写入与 copyFileSafe 正常落盘且不遗留 .tmp 文件', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-atomic-'));
  const target = path.join(dir, 'state.json');
  for (let i = 0; i < 10; i += 1) {
    writeAtomic(target, JSON.stringify({ i }));
  }
  assert.deepEqual(readJson(target), { i: 9 });
  assert.deepEqual(fs.readdirSync(dir), ['state.json']);

  const copyTarget = path.join(dir, 'nested', 'copy.json');
  copyFileSafe(target, copyTarget);
  assert.deepEqual(readJson(copyTarget), { i: 9 });
});

test('CLI test-hook PreToolUse 正确解析位置参数并返回 allow', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-testhook-'));
  const res = spawnSync(process.execPath, [path.join(REPO, 'bin', 'agy-purge.mjs'), 'test-hook', 'PreToolUse'], {
    encoding: 'utf8',
    cwd: REPO,
    env: {
      ...process.env,
      AGY_PURGE_GEMINI_DIR: path.join(base, 'gemini'),
      AGY_PURGE_DATA: path.join(base, 'data'),
    },
  });
  assert.equal(res.status, 0, `test-hook 失败：${res.stderr}\n${res.stdout}`);
  assert.match(res.stdout, /"decision":"allow"/);
});

test('doctor 实跑宿主 shell 钩子、容忍尚未创建的父目录，并清理 probe 会话记录', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-doc-shell-'));
  const gemDir = path.join(base, 'gemini');
  const root = path.join(gemDir, 'config');
  const data = path.join(base, 'data');

  withEnv({ AGY_PURGE_GEMINI_DIR: gemDir, AGY_PURGE_DATA: data, ANTIGRAVITY_CONFIG_DIR: undefined, PLUGIN_DATA: undefined }, () => {
    // 尚未创建嵌套定制根时，doctor 应向上找到可写祖先，不误报 fail
    const freshCtx = buildContext({ root: path.join(base, 'brand-new', 'nested', 'config') });
    const preReport = runDoctor(freshCtx, { selfTest: false });
    const cfgCheck = preReport.checks.find((c) => c.id === 'antigravity-config');
    assert.equal(cfgCheck.state, 'warn', `新建嵌套目录应为 warn（父目录可写），实际：${cfgCheck.state} ${cfgCheck.detail}`);

    const { ctx } = install({ root });
    const report = runDoctor(ctx, { selfTest: true });
    assert.equal(report.ok, true, `doctor 有失败项：${JSON.stringify(report.checks)}`);
    const shellCheck = report.checks.find((c) => c.id === 'hook:shell');
    assert.ok(shellCheck, 'doctor 应包含 hook:shell 检查');
    assert.equal(shellCheck.state, 'pass', `hook:shell 失败：${shellCheck.detail}`);

    const state = readJson(path.join(data, 'state.json')) || {};
    const probeKeys = Object.keys(state.conversations || {}).filter((k) => k.startsWith('probe-'));
    assert.deepEqual(probeKeys, [], 'doctor 结束后应清理 probe-* 临时会话记账');
  });
});

test('面板 /api/layers 真正持久化层开关到 config.json 与 hooks.json', async () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-srv-'));
  const gemDir = path.join(base, 'gemini');
  const root = path.join(gemDir, 'config');
  const data = path.join(base, 'data');
  const saved = {
    AGY_PURGE_GEMINI_DIR: process.env.AGY_PURGE_GEMINI_DIR,
    AGY_PURGE_DATA: process.env.AGY_PURGE_DATA,
    ANTIGRAVITY_CONFIG_DIR: process.env.ANTIGRAVITY_CONFIG_DIR,
    PLUGIN_DATA: process.env.PLUGIN_DATA,
  };
  process.env.AGY_PURGE_GEMINI_DIR = gemDir;
  process.env.AGY_PURGE_DATA = data;
  delete process.env.ANTIGRAVITY_CONFIG_DIR;
  delete process.env.PLUGIN_DATA;

  let srv = null;
  try {
    const { ctx } = install({ root });
    srv = await startServer({ root, port: 0 });
    const resp = await fetch(`${srv.url}api/layers`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-agy-token': srv.token },
      body: JSON.stringify({ layers: { gate: false } }),
    });
    assert.equal(resp.status, 200);
    const body = await resp.json();
    assert.equal(body.ok, true);

    const runtimeCfg = readJson(path.join(data, 'config.json'));
    assert.equal(runtimeCfg.layers.gate, false, 'runtime config 应持久化 gate=false');
    const hooks = readJson(path.join(ctx.installDir, 'hooks.json'));
    assert.equal(hooks['agy-purge-gate'].enabled, false, 'hooks.json 应同步关闭 agy-purge-gate');
  } finally {
    if (srv) await new Promise((resolve) => srv.server.close(resolve));
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

/* -------------------------------------------------- 仅 Windows 真机/CI 端到端集成测试 */

if (process.platform === 'win32') {
  test('Windows: cmd /c 与 cmd /d /s /c 实跑含空格/中文/括号/& 的 hooks.json 命令', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-win-cmd-'));
    const trickyDir = path.join(base, '测试 用户 (A&B)');
    const gemDir = path.join(trickyDir, 'gemini');
    const root = path.join(gemDir, 'config');
    const data = path.join(trickyDir, 'data');

    withEnv({ AGY_PURGE_GEMINI_DIR: gemDir, AGY_PURGE_DATA: data, ANTIGRAVITY_CONFIG_DIR: undefined, PLUGIN_DATA: undefined }, () => {
      const { ctx } = install({ root });
      const hooks = readJson(path.join(ctx.installDir, 'hooks.json'));
      const gateCmd = hooks['agy-purge-gate'].PreToolUse[0].hooks[0].command;
      const injectCmd = hooks['agy-purge-inject'].PreInvocation[0].command;
      const payload = JSON.stringify({
        conversationId: 'win-tricky-1',
        modelName: 'gemini-4-neon-high',
        lastUserInput: '测试中文输入',
        invocationNum: 0,
        toolCall: { id: 't1', name: 'run_command', args: { CommandLine: 'echo hello' } },
      });

      // 模式 1：最严格的裸 cmd /d /c <command>（无 /s、无外层引号）
      const rawRun = spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/c', gateCmd], {
        input: payload,
        encoding: 'utf8',
        cwd: ctx.installDir,
        windowsVerbatimArguments: true,
        windowsHide: true,
      });
      assert.equal(rawRun.status, 0, `cmd /d /c 失败：${rawRun.stderr}\n${rawRun.stdout}`);
      assert.equal(JSON.parse(rawRun.stdout.trim()).decision, 'allow');

      // 模式 2：Node execSync 风格（cmd /d /s /c "<command>"）
      const execOut = execSync(injectCmd, {
        input: payload,
        encoding: 'utf8',
        cwd: ctx.installDir,
        windowsHide: true,
      });
      const injected = JSON.parse(execOut.trim())?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
      assert.match(injected, /工作约定/, 'Windows 含空格/中文/& 路径下 PreInvocation 必须正常注入');

      // 模式 3：旧版裸双引号格式应被标为 drift
      const broken = {
        'agy-purge-inject': {
          enabled: true,
          PreInvocation: [{ type: 'command', command: `"${ctx.runtime.bin}" "${path.join(ctx.installDir, 'hooks', 'pre-invocation.mjs')}"`, timeout: 10 }],
        },
      };
      fs.writeFileSync(path.join(ctx.installDir, 'hooks.json'), JSON.stringify(broken, null, 2), 'utf8');
      const driftStatus = statusAll(ctx).find((i) => i.id === 'plugin:hooks');
      assert.equal(driftStatus.state, 'drift', '旧版缺少 call 保护的 Windows hooks.json 应标为 drift');
    });
  });

  test('Windows: spawnRuntimeSync 与 nodeMajor 无 EINVAL 执行 .cmd 垫片', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-win-shim-'));
    const shimDir = path.join(base, 'shim dir');
    fs.mkdirSync(shimDir, { recursive: true });
    const shim = path.join(shimDir, 'fake-node.cmd');
    fs.writeFileSync(shim, `@echo off\r\n"${process.execPath}" %*\r\n`, 'ascii');

    const major = nodeMajor(shim);
    assert.ok(major >= 18, `nodeMajor 应兼容 .cmd 垫片（实得 ${major}）`);

    const res = spawnRuntimeSync(shim, [path.join(REPO, 'hooks', 'pre-tool-use.mjs')], {
      input: JSON.stringify({ conversationId: 'shim-1', toolCall: { id: 't1', name: 'run_command', args: { CommandLine: 'dir' } } }),
      encoding: 'utf8',
      cwd: REPO,
      env: { ...process.env, PLUGIN_DATA: base, AGY_PURGE_DATA: base },
    });
    assert.equal(res.error, undefined, `spawnRuntimeSync(.cmd) 不应抛 EINVAL：${res.error?.message}`);
    assert.equal(res.status, 0);
    assert.equal(JSON.parse(res.stdout.trim()).decision, 'allow');
  });

  test('Windows: hooks\\run.cmd 端到端执行并支持 AGY_PURGE_NODE', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-runcmd-'));
    const runCmd = path.join(REPO, 'hooks', 'run.cmd');
    const res = spawnRuntimeSync(runCmd, ['pre-tool-use.mjs'], {
      input: JSON.stringify({ conversationId: 'runcmd-1', toolCall: { id: 't1', name: 'run_command', args: { CommandLine: 'echo 1' } } }),
      encoding: 'utf8',
      cwd: REPO,
      env: { ...process.env, PLUGIN_DATA: base, AGY_PURGE_DATA: base, AGY_PURGE_NODE: process.execPath },
    });
    assert.equal(res.status, 0, `run.cmd 失败：${res.stderr}\n${res.stdout}`);
    assert.equal(JSON.parse(res.stdout.trim()).decision, 'allow');
  });

  test('Windows: findInstalls 大小写不敏感去重，不重复报告同一 Desktop 宿主', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-win-dedup-'));
    const localApp = path.join(base, 'Local');
    fs.mkdirSync(path.join(localApp, 'Programs', 'Antigravity', 'resources'), { recursive: true });
    withEnv({ LOCALAPPDATA: localApp, ANTIGRAVITY_INSTALL: undefined, ProgramFiles: path.join(base, 'PF'), 'ProgramFiles(x86)': path.join(base, 'PF86') }, () => {
      const desktopHosts = findInstalls().filter((h) => h.kind === 'desktop');
      assert.equal(desktopHosts.length, 1, `NTFS 大小写不敏感下不应重复发现宿主：${JSON.stringify(desktopHosts)}`);
    });
  });

  test('Windows: install.ps1（PowerShell 5.1）与 install.cmd 端到端安装 / 体检 / 修复 / 卸载', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-ps1-'));
    const gemDir = path.join(base, '测试 目录', 'gemini');
    fs.mkdirSync(path.join(gemDir, 'config'), { recursive: true });

    const env = {
      ...process.env,
      AGY_PURGE_GEMINI_DIR: gemDir,
      NO_COLOR: '1',
    };
    delete env.AGY_PURGE_DATA;
    delete env.PLUGIN_DATA;
    delete env.ANTIGRAVITY_CONFIG_DIR;
    delete env.GEMINI_CONFIG_DIR;

    const runPs = (args) =>
      spawnSync('powershell.exe', ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(REPO, 'install.ps1'), ...args], {
        cwd: REPO,
        encoding: 'utf8',
        timeout: 30000,
        windowsHide: true,
        env,
      });

    // 1. 默认安装
    const inst = runPs([]);
    assert.equal(inst.status, 0, `install.ps1 安装失败：${inst.stderr}\n${inst.stdout}`);
    const installDir = path.join(gemDir, 'config', 'plugins', 'agy-purge');
    assert.ok(fs.existsSync(path.join(installDir, 'hooks.json')), '应生成 hooks.json');
    const hooksRaw = fs.readFileSync(path.join(installDir, 'hooks.json'), 'utf8');
    assert.doesNotMatch(hooksRaw, /Antigravity\.exe|ELECTRON_RUN_AS_NODE/);
    assert.match(hooksRaw, /call "/, 'Windows hooks.json 应使用 call 保护路径');

    // 2. status --json 应为纯 JSON
    const st = runPs(['status', '--json']);
    assert.equal(st.status, 0, `install.ps1 status --json 失败：${st.stderr}\n${st.stdout}`);
    const stJson = JSON.parse(st.stdout.trim());
    assert.equal(stJson.ok, true);

    // 3. doctor --json 应全部通过（含 cmd /c 实跑）
    const doc = runPs(['doctor', '--json']);
    assert.equal(doc.status, 0, `install.ps1 doctor --json 失败：${doc.stderr}\n${doc.stdout}`);
    const docJson = JSON.parse(doc.stdout.trim());
    assert.equal(docJson.ok, true, `Windows doctor 有失败项：${JSON.stringify(docJson.checks)}`);
    assert.equal(docJson.checks.find((c) => c.id === 'hook:shell')?.state, 'pass');

    // 4. install.cmd 透传运行 doctor --json
    const cmdDoc = spawnRuntimeSync(path.join(REPO, 'install.cmd'), ['doctor', '--json'], {
      cwd: REPO,
      encoding: 'utf8',
      timeout: 30000,
      env,
    });
    assert.equal(cmdDoc.status, 0, `install.cmd doctor 失败：${cmdDoc.stderr}\n${cmdDoc.stdout}`);
    assert.equal(JSON.parse(cmdDoc.stdout.trim()).ok, true);

    // 5. -Repair 与 -Uninstall -PurgePrompt
    const rep = runPs(['-Repair']);
    assert.equal(rep.status, 0, `install.ps1 -Repair 失败：${rep.stderr}\n${rep.stdout}`);

    const uninst = runPs(['-Uninstall', '-PurgePrompt']);
    assert.equal(uninst.status, 0, `install.ps1 -Uninstall 失败：${uninst.stderr}\n${uninst.stdout}`);
    assert.equal(fs.existsSync(installDir), false, '卸载后应删除插件目录');
  });
}
