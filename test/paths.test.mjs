import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  configRoot,
  dataDir,
  detectProductDir,
  findInstall,
  geminiDir,
  hostFingerprint,
  installRoots,
  projectPluginDir,
  resolveContext,
} from '../lib/paths.mjs';
import { dataDir as hookDataDir } from '../hooks/lib/io.mjs';

function withEnv(patch, fn) {
  const saved = {};
  for (const [key, value] of Object.entries(patch)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test('geminiDir 优先 AGY_PURGE_GEMINI_DIR', () => {
  withEnv({ AGY_PURGE_GEMINI_DIR: path.join(os.tmpdir(), 'agy-x'), GEMINI_DIR: path.join(os.tmpdir(), 'gem-y') }, () => {
    assert.equal(geminiDir(), path.join(os.tmpdir(), 'agy-x'));
  });
});

test('configRoot 跟随 customization 环境变量', () => {
  withEnv({ GEMINI_DIR: undefined, AGY_PURGE_GEMINI_DIR: path.join(os.tmpdir(), 'gem-z'), ANTIGRAVITY_CONFIG_DIR: undefined, GEMINI_CONFIG_DIR: undefined }, () => {
    assert.equal(configRoot(), path.join(os.tmpdir(), 'gem-z', 'config'));
  });
  withEnv({ ANTIGRAVITY_CONFIG_DIR: path.join(os.tmpdir(), 'custom') }, () => {
    assert.equal(configRoot(), path.join(os.tmpdir(), 'custom'));
  });
});

test('dataDir 尊重 PLUGIN_DATA', () => {
  const dir = path.join(os.tmpdir(), 'agy-data-probe');
  withEnv({ AGY_PURGE_DATA: undefined, PLUGIN_DATA: dir }, () => {
    assert.equal(dataDir(), dir);
  });
});

test('installRoots 支持 ANTIGRAVITY_INSTALL 覆盖', () => {
  const dir = path.join(os.tmpdir(), 'agy-install');
  withEnv({ ANTIGRAVITY_INSTALL: dir }, () => {
    assert.deepEqual(installRoots(), [dir]);
  });
});

test('resolveContext: project 作用域落在 .agents/plugins', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cwd-'));
  const ctx = resolveContext({ scope: 'project', cwd, root: path.join(cwd, 'cfg') });
  assert.equal(ctx.installDir, projectPluginDir(cwd));
  assert.equal(ctx.scope, 'project');
  assert.equal(ctx.configRoot, path.join(cwd, 'cfg'));
});

test('dataDir 自动识别 antigravity-cli，并与 hooks/lib/io.mjs 一致', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-prod-'));
  fs.mkdirSync(path.join(base, 'antigravity-cli'), { recursive: true });
  withEnv({ AGY_PURGE_GEMINI_DIR: base, GEMINI_DIR: undefined, AGY_PURGE_DATA: undefined, PLUGIN_DATA: undefined }, () => {
    assert.equal(detectProductDir(), 'antigravity-cli');
    const expected = path.join(base, 'antigravity-cli', 'plugin_data', 'agy-purge');
    assert.equal(dataDir(), expected);
    assert.equal(hookDataDir(), expected);
  });
});

test('findInstall 与 hostFingerprint 支持 CLI 二进制宿主（ANTIGRAVITY_INSTALL）', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cli-host-'));
  const bin = path.join(base, process.platform === 'win32' ? 'agy.cmd' : 'agy');
  const script = process.platform === 'win32' ? '@echo off\r\necho 1.9.0\r\n' : '#!/bin/sh\necho 1.9.0\n';
  fs.writeFileSync(bin, script, 'utf8');
  if (process.platform !== 'win32') fs.chmodSync(bin, 0o755);

  withEnv({ ANTIGRAVITY_INSTALL: bin }, () => {
    const host = findInstall();
    assert.ok(host, '应检测到 CLI 宿主');
    assert.equal(host.kind, 'cli');
    assert.equal(host.executable.toLowerCase(), fs.realpathSync(bin).toLowerCase());
    assert.equal(host.version, '1.9.0');
    const fp = hostFingerprint(host);
    assert.ok(fp && fp.id && fp.size > 0, 'CLI 宿主应能生成构建指纹');
    assert.equal(fp.kind, 'cli');
  });
});

test('findInstall 与 hostFingerprint 支持 Desktop 宿主（resources/app.asar）', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-desk-host-'));
  fs.mkdirSync(path.join(base, 'resources'), { recursive: true });
  fs.writeFileSync(path.join(base, 'resources', 'app.asar'), 'dummy-asar-content', 'utf8');

  withEnv({ ANTIGRAVITY_INSTALL: base }, () => {
    const host = findInstall();
    assert.ok(host, '应检测到 Desktop 宿主');
    assert.equal(host.kind, 'desktop');
    const fp = hostFingerprint(host);
    assert.ok(fp && fp.id && fp.size === Buffer.byteLength('dummy-asar-content'));
    assert.equal(fp.kind, 'desktop');
  });
});
