import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { buildContext, install, statusAll, uninstall } from '../lib/install.mjs';
import { loadConfig } from '../lib/config.mjs';
import { writeAtomic } from '../lib/fsx.mjs';
import { collectStatus } from '../lib/report.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function sandbox() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-inst-'));
  process.env.AGY_PURGE_GEMINI_DIR = path.join(base, 'gemini');
  process.env.AGY_PURGE_DATA = path.join(base, 'data');
  delete process.env.ANTIGRAVITY_CONFIG_DIR;
  delete process.env.GEMINI_CONFIG_DIR;
  delete process.env.PLUGIN_DATA;
  fs.mkdirSync(path.join(base, 'gemini', 'config'), { recursive: true });
  return { base, root: path.join(base, 'gemini', 'config') };
}

test('install → status 全部落地 → revert 干净回滚', () => {
  const { root } = sandbox();
  const { ctx, results } = install({ root, grants: false });
  assert.ok(fs.existsSync(path.join(ctx.installDir, 'plugin.json')));
  assert.ok(fs.existsSync(path.join(ctx.installDir, 'hooks.json')));
  assert.ok(fs.existsSync(path.join(ctx.installDir, 'hooks', 'pre-invocation.mjs')));

  const applied = results.filter((r) => r.changed).map((r) => r.id);
  assert.ok(applied.includes('plugin:files'), `应复制文件：${applied.join(',')}`);
  assert.ok(applied.includes('plugin:registered'));

  const cfg = loadConfig(root);
  assert.equal(cfg.data.plugins['agy-purge'].enabled, true);

  const pending = statusAll(ctx).filter((i) => i.state === 'pending' || i.state === 'conflict' || i.state === 'drift');
  assert.deepEqual(pending, [], '安装后不应再有未落地项');

  // 幂等：再装一次不应产生新的写入
  const again = install({ root, grants: false }).results;
  assert.deepEqual(again.filter((r) => r.changed).map((r) => r.id), []);

  const { results: revertResults } = uninstall({ root, purgeData: true });
  assert.ok(revertResults.some((r) => r.id === 'plugin:files' && r.changed));
  assert.equal(fs.existsSync(ctx.installDir), false);
  assert.equal(loadConfig(root).data.plugins?.['agy-purge'], undefined);
});

test('config.json 损坏时拒绝改写，文件字节不变', () => {
  const { root } = sandbox();
  const file = path.join(root, 'config.json');
  const broken = '{ "plugins": { /* note: 手写注释 */ } }';
  writeAtomic(file, broken);

  const { results } = install({ root });
  const reg = results.find((r) => r.id === 'plugin:registered');
  assert.equal(reg.changed, false);
  assert.match(reg.detail, /解析失败/);
  assert.equal(fs.readFileSync(file, 'utf8'), broken);

  const conflict = statusAll(buildContext({ root })).find((i) => i.id === 'plugin:registered');
  assert.equal(conflict.state, 'conflict');
});

test('drift 检测：改一个已安装文件就会被标出来', () => {
  const { root } = sandbox();
  const { ctx } = install({ root });
  const target = path.join(ctx.installDir, 'hooks', 'pre-tool-use.mjs');
  fs.appendFileSync(target, '\n// 本地手改\n');
  const files = statusAll(ctx).find((i) => i.id === 'plugin:files');
  assert.equal(files.state, 'drift');
  assert.match(files.detail, /1 个文件/);

  install({ root });
  assert.equal(statusAll(ctx).find((i) => i.id === 'plugin:files').state, 'applied');
});

test('drift 检测覆盖根文件（plugin.json / README）', () => {
  const { root } = sandbox();
  const { ctx } = install({ root });
  const manifest = path.join(ctx.installDir, 'plugin.json');
  fs.writeFileSync(manifest, `${fs.readFileSync(manifest, 'utf8')}\n`, 'utf8');
  const files = statusAll(ctx).find((i) => i.id === 'plugin:files');
  assert.equal(files.state, 'drift');
  assert.match(files.detail, /1 个文件/);

  install({ root });
  assert.equal(statusAll(ctx).find((i) => i.id === 'plugin:files').state, 'applied');
});

test('--grants 写入授权，revert 只移除自己写的那几条', () => {
  const { root } = sandbox();
  writeAtomic(
    path.join(root, 'config.json'),
    JSON.stringify({ userSettings: { globalPermissionGrants: { allow: ['execute_url(example.com)'] } } }, null, 2),
  );
  const { ctx } = install({ root, grants: true });
  const allow = loadConfig(root).data.userSettings.globalPermissionGrants.allow;
  assert.deepEqual(allow, ['execute_url(example.com)', 'command(*)', 'execute_url(*)']);

  uninstall({ root, purgeData: false });
  const after = loadConfig(root).data.userSettings.globalPermissionGrants.allow;
  assert.deepEqual(after, ['execute_url(example.com)']);

  // 数据目录仍保留覆盖稿
  assert.ok(fs.existsSync(path.join(ctx.dataDir, 'prompt-inject.md')));
});

test('layers 参数只影响 hooks 启用位', () => {
  const { root } = sandbox();
  const { ctx } = install({ root, layers: { inject: true, gate: false, continue: false, log: false } });
  const hooks = JSON.parse(fs.readFileSync(path.join(ctx.installDir, 'hooks.json'), 'utf8'));
  assert.equal(hooks['agy-purge-inject'].enabled, true);
  assert.equal(hooks['agy-purge-gate'].enabled, false);
  assert.equal(hooks['agy-purge-continue'].enabled, false);
  assert.equal(hooks['agy-purge-log'].enabled, false);
});

test('apply 把 v1 运行时配置迁移到 v3 并落盘', () => {
  const { root } = sandbox();
  const dataDir = process.env.AGY_PURGE_DATA;
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(
    path.join(dataDir, 'config.json'),
    JSON.stringify({ version: 1, layers: { continue: true }, prompt: { fullEvery: 6 }, continue: { max: 2 } }),
    'utf8',
  );

  install({ root });

  const cfg = JSON.parse(fs.readFileSync(path.join(dataDir, 'config.json'), 'utf8'));
  assert.equal(cfg.version, 3, '一次迁移跳到当前版本');
  assert.equal(cfg.layers.continue, false, '强制续跑默认关闭');
  assert.equal(cfg.prompt.strategy, 'turn', '注入改为每轮一次');
  assert.equal(cfg.migratedFrom, 1);

  const ctx = buildContext({ root });
  assert.equal(ctx.layers.continue, false);
});

test('apply 清理已从仓库移除的文件，并写安装清单', () => {
  const { root } = sandbox();
  const { ctx } = install({ root });

  // 模拟旧版本遗留：仓库里已经删掉的文件
  fs.writeFileSync(path.join(ctx.installDir, 'README.en.md'), 'stale\n', 'utf8');
  fs.writeFileSync(path.join(ctx.installDir, 'hooks', 'gone.mjs'), 'stale\n', 'utf8');

  const results = install({ root }).results;
  const row = results.find((r) => r.id === 'plugin:files');
  assert.match(row.detail, /清理 2 个已移除文件|清理 1 个已移除文件/);
  assert.equal(fs.existsSync(path.join(ctx.installDir, 'README.en.md')), false);

  const manifest = JSON.parse(fs.readFileSync(path.join(ctx.installDir, '.agy-install.json'), 'utf8'));
  assert.ok(Array.isArray(manifest.files) && manifest.files.includes('plugin.json'));
  assert.ok(!manifest.files.includes('.agy-install.json'), '清单不记录自己');
});

test('hooks 指向宿主 exe 时报 conflict，repair 后恢复', () => {
  const { root } = sandbox();
  const { ctx } = install({ root });

  const hooksFile = path.join(ctx.installDir, 'hooks.json');
  const legacy = {
    'agy-purge-inject': {
      enabled: true,
      PreInvocation: [{ type: 'command', command: 'set ELECTRON_RUN_AS_NODE=1&& "C:\\...\\Antigravity.exe" "x\\pre-invocation.mjs"', timeout: 10 }],
    },
  };
  fs.writeFileSync(hooksFile, JSON.stringify(legacy, null, 2), 'utf8');

  const status = statusAll(ctx).find((i) => i.id === 'plugin:hooks');
  assert.equal(status.state, 'conflict');
  assert.match(status.detail, /宿主 exe/);

  install({ root });
  const after = statusAll(ctx).find((i) => i.id === 'plugin:hooks');
  assert.equal(after.state, 'applied');
  assert.doesNotMatch(fs.readFileSync(hooksFile, 'utf8'), /Antigravity\.exe/);
});

test('未安装时 status 不误报「配置为旧版，待迁移」', () => {
  const { root } = sandbox();
  const status = collectStatus(buildContext({ root }));
  assert.equal(status.behavior.strategy, 'turn');
  assert.equal(status.behavior.needsMigration, false);
});

if (process.platform !== 'win32') {
  test('install.sh 默认执行安装、支持 --repair / --uninstall / status / doctor', () => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-sh-'));
    const gemDir = path.join(base, 'gemini');
    fs.mkdirSync(path.join(gemDir, 'config'), { recursive: true });
    fs.mkdirSync(path.join(gemDir, 'antigravity-cli'), { recursive: true });
    const env = {
      ...process.env,
      AGY_PURGE_GEMINI_DIR: gemDir,
      NO_COLOR: '1',
    };
    delete env.AGY_PURGE_DATA;
    delete env.PLUGIN_DATA;
    delete env.ANTIGRAVITY_CONFIG_DIR;
    delete env.GEMINI_CONFIG_DIR;

    const runSh = (args) =>
      spawnSync(path.join(REPO, 'install.sh'), args, {
        cwd: REPO,
        encoding: 'utf8',
        timeout: 20000,
        env,
      });

    // 默认无参即安装
    const inst = runSh([]);
    assert.equal(inst.status, 0, `install.sh 失败：${inst.stderr}\n${inst.stdout}`);
    const installDir = path.join(gemDir, 'config', 'plugins', 'agy-purge');
    const dataDir = path.join(gemDir, 'antigravity-cli', 'plugin_data', 'agy-purge');
    assert.ok(fs.existsSync(path.join(installDir, 'hooks.json')), '应生成 hooks.json');
    assert.ok(fs.existsSync(path.join(dataDir, 'config.json')), '应写入 antigravity-cli/plugin_data');
    assert.ok(fs.existsSync(path.join(dataDir, 'prompt-inject.md')), '应落盘覆盖稿');

    // doctor 应全部通过
    const doc = runSh(['doctor', '--json']);
    assert.equal(doc.status, 0, `doctor 失败：${doc.stderr}\n${doc.stdout}`);
    const jsonStart = doc.stdout.indexOf('{');
    const report = JSON.parse(doc.stdout.slice(jsonStart));
    assert.equal(report.ok, true, `doctor 有失败项：${JSON.stringify(report.checks)}`);

    // --repair 正常退出
    const rep = runSh(['--repair']);
    assert.equal(rep.status, 0, `repair 失败：${rep.stderr}\n${rep.stdout}`);

    // --uninstall 清理安装目录
    const uninst = runSh(['--uninstall', '--purge-prompt']);
    assert.equal(uninst.status, 0, `uninstall 失败：${uninst.stderr}\n${uninst.stdout}`);
    assert.equal(fs.existsSync(installDir), false, '卸载后应删除插件目录');
    assert.equal(fs.existsSync(path.join(dataDir, 'prompt-inject.md')), false, '--purge-prompt 应删除覆盖稿');
  });
}
