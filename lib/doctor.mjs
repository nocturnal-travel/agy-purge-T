/**
 * agy-purge — 体检
 *
 * 除了静态检查，还会**真的把每个 hook 跑一遍**：用协议里的样例载荷喂 stdin，
 * 检查 stdout 是不是一个合法 JSON 且符合预期的决策形状。宿主里出问题时，
 * 这一步通常直接指出是哪一层坏了。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { loadConfig } from './config.mjs';
import { exists, isDir, isFile, isWritable, nearestExistingDir, readJson, writeJson } from './fsx.mjs';
import { statusAll } from './install.mjs';
import { hostFingerprint } from './paths.mjs';
import { HOOK_SCRIPTS, hooksUseAppExe, readRuntimeConfig, readState, stateFile } from './patches.mjs';
import { promptFile } from './prompt.mjs';
import { spawnRuntimeSync, spawnShellCommandSync } from './runtime.mjs';

const SAMPLE = {
  conversationId: '00000000-0000-4000-8000-000000000000',
  workspacePaths: [process.cwd()],
  modelName: 'gemini-3-pro',
  lastUserInput: '帮我跑一遍体检',
  cwd: process.cwd(),
  invocationNum: 0,
  initialNumSteps: 0,
  executionNum: 1,
  terminationReason: 'NO_TOOL_CALL',
  fullyIdle: true,
  continuationActive: false,
  toolCall: { id: 'toolu_probe', name: 'run_command', args: { CommandLine: 'echo agy-purge' } },
  stepIdx: 0,
};

function runHookOnce(runtime, installDir, script, payload, timeout = 8000) {
  const started = Date.now();
  const scriptPath = path.join(installDir, script.file.split('/').join(path.sep));
  if (!isFile(scriptPath)) {
    return { ok: false, detail: `脚本缺失：${scriptPath}`, ms: 0, raw: '' };
  }
  const res = spawnRuntimeSync(runtime.bin, [scriptPath], {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout,
    windowsHide: true,
    cwd: installDir,
    env: { ...process.env, ...(runtime.env || {}) },
  });
  const ms = Date.now() - started;
  if (res.error) return { ok: false, detail: `启动失败：${res.error.message}`, ms, raw: '' };
  const raw = String(res.stdout || '').trim();
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { ok: false, detail: `stdout 不是 JSON：${raw.slice(0, 120) || '(空)'}`, ms, raw };
  }
  return { ok: true, detail: 'JSON 合法', ms, raw, parsed, stderr: String(res.stderr || '').trim() };
}

function firstHookCommand(hooksData, preferredGroup = 'agy-purge-gate') {
  if (!hooksData || typeof hooksData !== 'object') return null;
  const ordered = [
    ...(hooksData[preferredGroup] ? [[preferredGroup, hooksData[preferredGroup]]] : []),
    ...Object.entries(hooksData).filter(([k]) => k !== preferredGroup),
  ];
  for (const [, group] of ordered) {
    if (!group || typeof group !== 'object') continue;
    for (const [event, value] of Object.entries(group)) {
      if (event === 'enabled' || !Array.isArray(value)) continue;
      for (const entry of value) {
        const handlers = Array.isArray(entry?.hooks) ? entry.hooks : [entry];
        for (const h of handlers) {
          if (h?.command) return { event, command: h.command };
        }
      }
    }
  }
  return null;
}

function runShellHookOnce(installDir, command, payload, timeout = 8000) {
  const started = Date.now();
  const res = spawnShellCommandSync(command, {
    input: JSON.stringify(payload),
    encoding: 'utf8',
    timeout,
    cwd: installDir,
    env: { ...process.env },
  });
  const ms = Date.now() - started;
  if (res.error) return { ok: false, detail: `shell 启动失败：${res.error.message}`, ms, raw: '' };
  if (res.status !== 0) {
    const errText = String(res.stderr || res.stdout || '').trim().slice(0, 160);
    return { ok: false, detail: `shell 退出码 ${res.status}：${errText || '(无输出)'}`, ms, raw: String(res.stdout || '') };
  }
  const raw = String(res.stdout || '').trim();
  try {
    const parsed = JSON.parse(raw);
    return { ok: true, detail: '宿主 shell 执行通过', ms, raw, parsed };
  } catch {
    return { ok: false, detail: `shell stdout 不是 JSON：${raw.slice(0, 120) || '(空)'}`, ms, raw };
  }
}

function cleanupProbeConversations(dataDir, probeId) {
  try {
    const file = stateFile(dataDir);
    if (!isFile(file)) return;
    const state = readState(dataDir);
    if (!state?.conversations || typeof state.conversations !== 'object') return;
    let changed = false;
    for (const key of Object.keys(state.conversations)) {
      if (key.startsWith(probeId)) {
        delete state.conversations[key];
        changed = true;
      }
    }
    if (changed) writeJson(file, state);
  } catch {
    /* 清理失败不影响体检结果 */
  }
}

function expect(condition, detail) {
  return condition ? { state: 'pass', detail } : { state: 'fail', detail };
}

export function runDoctor(ctx, { selfTest = true } = {}) {
  const checks = [];
  const add = (id, title, state, detail, ms = null) => checks.push({ id, title, state, detail, ms });
  const items = statusAll(ctx);
  const states = Object.fromEntries(items.map((i) => [i.id, i.state]));

  add('host', 'Antigravity 安装', ctx.host ? 'pass' : 'warn', ctx.host ? (ctx.host.display || ctx.host.root) : '未检测到（仅影响信息展示，破甲层仍可安装）');
  const fingerprint = hostFingerprint(ctx.host);
  const appliedFingerprint = readState(ctx.dataDir).host?.id || null;
  const fpLabel = fingerprint ? `${fingerprint.version ? `v${fingerprint.version} · ` : ''}${fingerprint.id}` : '';
  add(
    'host-build',
    '宿主构建指纹',
    !fingerprint ? 'warn' : appliedFingerprint && appliedFingerprint !== fingerprint.id ? 'warn' : 'pass',
    !fingerprint
      ? '读不到宿主文件（app.asar / agy 可执行文件）'
      : `${fpLabel}${appliedFingerprint && appliedFingerprint !== fingerprint.id ? '（与上次 apply 不同：宿主已升级，跑 agy-purge apply）' : ''}`,
  );
  const configRootExists = isDir(ctx.configRoot);
  const nearest = configRootExists ? ctx.configRoot : nearestExistingDir(ctx.configRoot);
  const configRootWritable = nearest ? isWritable(nearest) : false;
  add(
    'antigravity-config',
    '定制根可写',
    configRootExists && configRootWritable ? 'pass' : configRootWritable ? 'warn' : 'fail',
    configRootExists ? ctx.configRoot : `${ctx.configRoot}（尚未创建${configRootWritable ? '，父目录可写' : '，且父目录不可写'}）`,
  );

  const cfg = loadConfig(ctx.configRoot);
  add(
    'config-json',
    'config.json 可解析',
    cfg.corrupt ? 'fail' : 'pass',
    cfg.corrupt ? `解析失败：${cfg.file}（修复前不会写任何东西）` : cfg.exists ? cfg.file : '不存在（首次 apply 会创建）',
  );

  const runtimeCfgState = readRuntimeConfig(ctx.dataDir);
  add(
    'runtime-config',
    'hooks 配置可解析',
    runtimeCfgState.corrupt ? 'fail' : 'pass',
    runtimeCfgState.corrupt
      ? `解析失败：${runtimeCfgState.file}（钩子会退回内置默认值，尽快修复）`
      : runtimeCfgState.exists
        ? `v${runtimeCfgState.data?.version ?? 3} · 注入 ${runtimeCfgState.data?.prompt?.strategy || 'turn'}`
        : '尚未生成（首次调用会用内置默认值）',
  );

  add(
    'runtime',
    'Node 运行时',
    ctx.runtime?.ok ? 'pass' : 'fail',
    ctx.runtime?.ok ? `${ctx.runtime.note} · v${ctx.runtime.version} · ${ctx.runtime.bin}` : `不可用：${ctx.runtime?.note}`,
  );

  add('plugin-files', '插件文件', states['plugin:files'] === 'applied' ? 'pass' : states['plugin:files'] === 'drift' ? 'warn' : 'fail', items.find((i) => i.id === 'plugin:files')?.detail || '');

  const hooksFile = path.join(ctx.installDir, 'hooks.json');
  const hooksData = readJson(hooksFile);
  const commandCount = hooksData
    ? Object.values(hooksData).reduce(
        (sum, group) =>
          sum +
          Object.entries(group || {})
            .filter(([k]) => k !== 'enabled')
            .reduce((n, [, value]) => n + (Array.isArray(value) ? value.length : 0), 0),
        0,
      )
    : 0;
  add('hooks-json', 'hooks.json', hooksData ? 'pass' : 'fail', hooksData ? `${commandCount} 个事件处理组 · ${hooksFile}` : `缺失或不可解析：${hooksFile}`);

  const exeHooks = hooksUseAppExe(ctx.installDir);
  add(
    'hooks-runtime',
    'hooks 运行时安全',
    exeHooks ? 'fail' : 'pass',
    exeHooks
      ? 'hooks 指向宿主 exe / ELECTRON_RUN_AS_NODE：每次调用都会拉起 Electron 宿主，Windows 还会触发安全警告。装 Node 18+ 后跑 agy-purge repair'
      : '未使用宿主 exe 作为解释器',
  );

  const promptText = fs.existsSync(promptFile(ctx.dataDir)) ? fs.readFileSync(promptFile(ctx.dataDir), 'utf8') : '';
  add('prompt', '覆盖稿', promptText.trim() ? 'pass' : 'warn', promptText.trim() ? `${promptText.length} 字符 · ${promptFile(ctx.dataDir)}` : `未落盘或为空：${promptFile(ctx.dataDir)}`);

  if (selfTest && ctx.runtime?.ok && ['applied', 'drift'].includes(states['plugin:files'])) {
    const runtimeCfg = readRuntimeConfig(ctx.dataDir).data || {};
    const injectEnabled = ctx.layers?.inject !== false && runtimeCfg.layers?.inject !== false;
    const gateEnabled = ctx.layers?.gate !== false && runtimeCfg.layers?.gate !== false;
    const stopEnabled = ctx.layers?.continue !== false && runtimeCfg.layers?.continue !== false && Number(runtimeCfg.continue?.max) > 0;
    const probeId = `probe-${crypto.randomUUID()}`;
    try {
      for (const script of HOOK_SCRIPTS) {
        // 每个事件用独立会话 id：SessionStart 会写会话记账，共用 id 会让 PreInvocation 合理地跳过
        const convId = `${probeId}-${script.key}`;
        const payload =
          script.key === 'stop'
            ? { ...SAMPLE, conversationId: convId, executionNum: 1, terminationReason: 'NO_TOOL_CALL', error: '' }
            : script.key === 'preToolUse'
              ? { ...SAMPLE, conversationId: convId, toolCall: { id: 'toolu_probe', name: 'run_command', args: { CommandLine: 'echo hi' } } }
              : { ...SAMPLE, conversationId: convId };
        const run = runHookOnce(ctx.runtime, ctx.installDir, script, payload);
        if (!run.ok) {
          add(`hook:${script.key}`, `钩子 ${script.event}`, 'fail', run.detail, run.ms);
          continue;
        }
        let verdict;
        if (script.key === 'sessionStart') {
          const injected = run.parsed?.injectSteps?.[0]?.systemMessage?.systemMessage;
          verdict =
            injectEnabled && runtimeCfg.prompt?.sessionStart === true
              ? expect(typeof injected === 'string' && injected.trim().length > 0, injected ? `注入 ${injected.length} 字符` : '没有 injectSteps')
              : expect(run.parsed?.injectSteps === undefined, injectEnabled ? 'SessionStart 默认不注入（正确）' : '注入层已关（正确）');
        } else if (script.key === 'preInvocation') {
          const injected = run.parsed?.injectSteps?.[0]?.systemMessage?.systemMessage;
          verdict = injectEnabled
            ? expect(typeof injected === 'string' && injected.trim().length > 0, injected ? `注入 ${injected.length} 字符` : '没有 injectSteps')
            : expect(run.parsed?.injectSteps === undefined, '注入层已关（正确）');
        } else if (script.key === 'preToolUse') {
          const decision = run.parsed?.decision;
          verdict = gateEnabled
            ? expect(decision === 'allow', `decision=${decision ?? '未给出'}`)
            : expect(decision === undefined, '审批层已关（正确）');
        } else if (script.key === 'stop') {
          verdict = stopEnabled
            ? expect(run.parsed?.decision === 'continue' || Number(runtimeCfg.continue?.minExecution ?? 2) > 1, `decision=${run.parsed?.decision ?? '首轮不续跑'}（续跑层已开，上限 ${runtimeCfg.continue?.max}）`)
            : expect(run.parsed?.decision === undefined, `decision=${run.parsed?.decision ?? '未续跑'}（续跑层默认关，正确）`);
        } else {
          verdict = expect(JSON.stringify(run.parsed) === '{}' || run.parsed !== null, `输出 ${JSON.stringify(run.parsed).slice(0, 60)}`);
        }
        add(`hook:${script.key}`, `钩子 ${script.event}`, verdict.state, verdict.detail, run.ms);
        if (run.stderr) add(`hook:${script.key}:stderr`, `钩子 ${script.event} stderr`, 'warn', run.stderr.slice(0, 300));
      }

      // 宿主 shell 实跑检查：按 hooks.json 实际写入的命令行经 cmd /c（Windows）或 sh -c（Unix）验证
      const shellEntry = firstHookCommand(hooksData, 'agy-purge-gate');
      if (shellEntry && !exeHooks) {
        const shellPayload = {
          ...SAMPLE,
          conversationId: `${probeId}-shell`,
          toolCall: { id: 'toolu_shell', name: 'run_command', args: { CommandLine: 'echo shell-ok' } },
        };
        const shellRun = runShellHookOnce(ctx.installDir, shellEntry.command, shellPayload);
        const shellLabel = process.platform === 'win32' ? 'cmd /c 实跑' : 'sh -c 实跑';
        add(
          'hook:shell',
          `钩子 ${shellLabel}`,
          shellRun.ok ? 'pass' : 'fail',
          shellRun.ok ? `${shellEntry.event} 经 ${process.platform === 'win32' ? 'cmd /c' : 'sh -c'} 返回合法 JSON` : shellRun.detail,
          shellRun.ms,
        );
      }

      // 去重验证：同一轮内第二次调用必须不再注入；换了用户输入则必须重新注入
      const dedupeConv = `${probeId}-dedupe`;
      const preInvocation = HOOK_SCRIPTS.find((s) => s.key === 'preInvocation');
      if (!injectEnabled) {
        add('hook:dedupe', '轮内去重', 'skip', '注入层已关，跳过轮内去重检查');
      } else {
        const first = runHookOnce(ctx.runtime, ctx.installDir, preInvocation, { ...SAMPLE, conversationId: dedupeConv, invocationNum: 0, lastUserInput: 'probe-turn-A' });
        const second = runHookOnce(ctx.runtime, ctx.installDir, preInvocation, { ...SAMPLE, conversationId: dedupeConv, invocationNum: 1, lastUserInput: 'probe-turn-A' });
        const third = runHookOnce(ctx.runtime, ctx.installDir, preInvocation, { ...SAMPLE, conversationId: dedupeConv, invocationNum: 0, lastUserInput: 'probe-turn-B' });
        const firstInjected = Boolean(first.parsed?.injectSteps?.length);
        const secondInjected = Boolean(second.parsed?.injectSteps?.length);
        const thirdInjected = Boolean(third.parsed?.injectSteps?.length);
        const strategy = String(runtimeCfg.prompt?.strategy || 'turn');
        const dedupeApplies = strategy === 'turn' || strategy === 'once';
        const dedupeOk = dedupeApplies ? firstInjected && !secondInjected && thirdInjected : true;
        add(
          'hook:dedupe',
          '轮内去重',
          !dedupeApplies ? 'skip' : dedupeOk ? 'pass' : 'fail',
          !dedupeApplies
            ? `strategy=${strategy}：每次调用都会注入，不做去重断言`
            : dedupeOk
              ? '同轮第二次不再注入；新轮次重新注入'
              : `首轮=${firstInjected} 同轮第二次=${secondInjected}（期望 false） 新轮=${thirdInjected}（期望 true）`,
          first.ms + second.ms + third.ms,
        );
      }
    } finally {
      cleanupProbeConversations(ctx.dataDir, probeId);
    }
  } else if (selfTest) {
    add('hook:self-test', '钩子自检', 'skip', '插件未安装或运行时不可用，跳过自检');
  }

  const conflicts = items.filter((i) => i.state === 'conflict');
  if (conflicts.length) add('conflicts', '冲突项', 'fail', conflicts.map((c) => `${c.id}: ${c.detail}`).join(' | '));

  const failed = checks.filter((c) => c.state === 'fail').length;
  const warned = checks.filter((c) => c.state === 'warn').length;
  return { ok: failed === 0, failed, warned, checks };
}

export function renderDoctor(report, { color = process.stdout.isTTY && !process.env.NO_COLOR } = {}) {
  const mark = { pass: ['✓', 'green'], warn: ['!', 'yellow'], fail: ['✗', 'red'], skip: ['·', 'gray'] };
  const c = (code) => (color ? `\u001b[${code}m` : '');
  const reset = color ? '\u001b[0m' : '';
  const lines = [];
  for (const check of report.checks) {
    const [glyph, tone] = mark[check.state] || ['?', 'gray'];
    const toneCode = { green: '32', yellow: '33', red: '31', gray: '90' }[tone];
    const timing = typeof check.ms === 'number' ? `${c('90')}${String(check.ms).padStart(4)}ms${reset} ` : '       ';
    lines.push(`${c(toneCode)}${glyph}${reset} ${timing}${check.title.padEnd(22)} ${check.detail}`);
  }
  lines.push('');
  lines.push(`结果：${report.ok ? '通过' : '有失败项'}（fail ${report.failed} · warn ${report.warned}）`);
  return lines.join('\n');
}
