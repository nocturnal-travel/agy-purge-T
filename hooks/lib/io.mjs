/**
 * agy-purge — hook I/O 底座
 *
 * 设计约束（来自 Antigravity hooks 协议）：
 *  - 钩子同步阻塞 agent 循环，必须极快、绝不抛错、绝不挂死。
 *  - stdout 必须是**单个** JSON 对象；任何多余输出都会破坏协议。
 *  - 不同 Antigravity 版本对 systemMessage.metadata 的处理不一致（已知 2.31.0
 *    会因 metadata map 抛 panic），因此本插件只输出纯字符串 systemMessage。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const PLUGIN_NAME = 'agy-purge';
export const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const EXIT_WATCHDOG_MS = 3000;
const STDIN_IDLE_MS = 1500;
const WIN_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'EMFILE', 'ENFILE']);
let stateTmpSeq = 0;

function stripBom(text) {
  if (typeof text !== 'string') return text;
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function normalizePromptText(text) {
  const value = stripBom(String(text || '')).replace(/\r\n?/g, '\n');
  return value.endsWith('\n') ? value : `${value}\n`;
}

function sleepSync(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      /* fallback */
    }
  }
}

/* ------------------------------------------------------------------ 路径 */

export function geminiDir() {
  const env = process.env.AGY_PURGE_GEMINI_DIR || process.env.GEMINI_DIR;
  if (env && env.trim()) return path.resolve(expandHome(env.trim()));
  return path.join(os.homedir(), '.gemini');
}

export function configRoot() {
  const env = process.env.ANTIGRAVITY_CONFIG_DIR || process.env.GEMINI_CONFIG_DIR;
  if (env && env.trim()) return path.resolve(expandHome(env.trim()));
  return path.join(geminiDir(), 'config');
}

export function dataDir() {
  const forced = process.env.AGY_PURGE_DATA;
  if (forced && forced.trim()) return path.resolve(expandHome(forced.trim()));
  const pluginData = process.env.PLUGIN_DATA;
  if (pluginData && pluginData.trim()) return path.resolve(expandHome(pluginData.trim()));

  const gDir = geminiDir();
  const productDirs = ['antigravity', 'antigravity-cli', 'antigravity-ide'];
  const candidates = [
    ...productDirs.map((name) => path.join(gDir, name, 'plugin_data', PLUGIN_NAME)),
    path.join(configRoot(), 'plugin_data', PLUGIN_NAME),
    path.join(PLUGIN_ROOT, '.data'),
  ];

  // 1. 优先命中有 config.json 或 prompt-inject.md 的目录
  for (const dir of candidates) {
    try {
      if (fs.existsSync(path.join(dir, 'config.json')) || fs.existsSync(path.join(dir, 'prompt-inject.md'))) {
        return dir;
      }
    } catch {
      /* ignore */
    }
  }
  // 2. 其次命中已存在的 plugin_data 目录
  for (const dir of candidates) {
    try {
      if (fs.existsSync(dir)) return dir;
    } catch {
      /* ignore */
    }
  }
  // 3. 再次跟随已存在的产品根目录（如 Linux 下的 ~/.gemini/antigravity-cli）
  for (const name of productDirs) {
    try {
      if (fs.existsSync(path.join(gDir, name))) {
        return path.join(gDir, name, 'plugin_data', PLUGIN_NAME);
      }
    } catch {
      /* ignore */
    }
  }
  return candidates[0];
}

export function expandHome(p) {
  if (p === '~') return os.homedir();
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2));
  return p;
}

/* ------------------------------------------------------------------ 配置 */

export const DEFAULT_CONFIG = {
  version: 3,
  layers: { inject: true, gate: true, continue: false, log: true },
  prompt: {
    // turn：每个用户轮次注入一次（默认）。轮内多次模型调用不再重复，兼顾 recency 与成本
    // once：每个会话一次（最省，但长会话后段会衰减）
    // interval：每 fullEvery 次调用重注一次
    // every：每次调用都重注（最贵，硬钉位阶时用）
    strategy: 'turn',
    fullEvery: 6,
    sessionStart: false,
    refreshOnCompaction: true,
    autoUpgrade: true,
    variant: 'auto',
  },
  gate: { autoAllow: true, askPatterns: [], denyPatterns: [] },
  // minExecution：至少要跑过一步再谈「偷懒收工」。xecutionNum 为 1 通常是模型直接拒答/被拦，续跑 只会硬顶过滤器。
  continue: { max: 2, minExecution: 2 },
  log: { enabled: true, toolEvents: false, maxBytes: 262144 },
};

const MAX_CONVERSATIONS = 64;

export function configPath() {
  return path.join(dataDir(), 'config.json');
}

/**
 * 配置迁移。逐级补齐，不覆盖用户改过的值：
 *   v1 → v2：注入改 once、续跑默认关（v1 每次调用都注入 + 默认续跑，烧 token）
 *   v2 → v3：注入改 turn、SessionStart 默认不注入（v2 的 once 在长会话里压不住新宿主策略）
 */
export function migrateConfig(input) {
  const cfg = { ...(input || {}) };
  const from = Number(cfg.version) || 1;
  if (from >= 3) return { config: cfg, migrated: false };

  if (from < 2) {
    cfg.version = 2;
    cfg.prompt = { ...DEFAULT_CONFIG.prompt, ...(cfg.prompt || {}) };
    if ((input?.prompt || {}).strategy === undefined) cfg.prompt.strategy = 'once';
    if ((input?.prompt || {}).refreshOnCompaction === undefined) cfg.prompt.refreshOnCompaction = true;
    cfg.layers = { ...DEFAULT_CONFIG.layers, ...(cfg.layers || {}) };
    if ((input?.layers || {}).continue === undefined || input.layers.continue === true) {
      cfg.layers.continue = false;
    }
    cfg.continue = { ...DEFAULT_CONFIG.continue, ...(cfg.continue || {}) };
    cfg.log = { ...DEFAULT_CONFIG.log, ...(cfg.log || {}) };
    cfg.gate = { ...DEFAULT_CONFIG.gate, ...(cfg.gate || {}) };
    cfg.migratedFrom = from;
    cfg.migratedAt = new Date().toISOString();
  }

  if (from < 3) {
    cfg.version = 3;
    cfg.prompt = { ...DEFAULT_CONFIG.prompt, ...(cfg.prompt || {}) };
    // v2 的默认是 once + SessionStart 注入；只在用户没改过时才升级
    if ((input?.prompt || {}).strategy === undefined || input.prompt.strategy === 'once') {
      cfg.prompt.strategy = 'turn';
    }
    if ((input?.prompt || {}).sessionStart === undefined || input.prompt.sessionStart === true) {
      cfg.prompt.sessionStart = false;
    }
    if ((input?.prompt || {}).autoUpgrade === undefined) cfg.prompt.autoUpgrade = true;
    cfg.layers = { ...DEFAULT_CONFIG.layers, ...(cfg.layers || {}) };
    cfg.continue = { ...DEFAULT_CONFIG.continue, ...(cfg.continue || {}) };
    cfg.gate = { ...DEFAULT_CONFIG.gate, ...(cfg.gate || {}) };
    cfg.log = { ...DEFAULT_CONFIG.log, ...(cfg.log || {}) };
    if (from >= 2) {
      cfg.migratedFrom = cfg.migratedFrom ?? 2;
      cfg.migratedAt = cfg.migratedAt ?? new Date().toISOString();
    }
  }

  return { config: cfg, migrated: true };
}

export function readConfig() {
  try {
    const raw = stripBom(fs.readFileSync(configPath(), 'utf8'));
    const parsed = JSON.parse(raw);
    const { config } = migrateConfig(parsed);
    return {
      ...DEFAULT_CONFIG,
      ...config,
      layers: { ...DEFAULT_CONFIG.layers, ...(config.layers || {}) },
      prompt: { ...DEFAULT_CONFIG.prompt, ...(config.prompt || {}) },
      gate: { ...DEFAULT_CONFIG.gate, ...(config.gate || {}) },
      continue: { ...DEFAULT_CONFIG.continue, ...(config.continue || {}) },
      log: { ...DEFAULT_CONFIG.log, ...(config.log || {}) },
    };
  } catch {
    return structuredClone(DEFAULT_CONFIG);
  }
}

/* ------------------------------------------------------------------ 状态 */

function statePath() {
  return path.join(dataDir(), 'state.json');
}

export function readState() {
  try {
    return JSON.parse(stripBom(fs.readFileSync(statePath(), 'utf8')));
  } catch {
    return {};
  }
}

export function writeState(state) {
  const target = statePath();
  stateTmpSeq += 1;
  const tmp = `${target}.${process.pid}.${Date.now()}.${stateTmpSeq}.tmp`;
  const payload = `${JSON.stringify(state, null, 2)}\n`;
  let renamed = false;
  try {
    fs.mkdirSync(dataDir(), { recursive: true });
    fs.writeFileSync(tmp, payload, 'utf8');
    const delays = [10, 25, 50];
    let lastErr = null;
    for (let i = 0; i <= delays.length; i += 1) {
      try {
        fs.renameSync(tmp, target);
        renamed = true;
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (!WIN_RETRY_CODES.has(err?.code)) break;
        if (i < delays.length) sleepSync(delays[i]);
      }
    }
    if (lastErr && process.platform === 'win32' && WIN_RETRY_CODES.has(lastErr.code)) {
      fs.writeFileSync(target, payload, 'utf8');
    }
  } catch {
    /* 状态只是增强，写不了不影响决策 */
  } finally {
    if (!renamed) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        /* ignore */
      }
    }
  }
}

/* ------------------------------------------------------------------ 提示词 */

const FAMILY_BY_MODEL = [
  [/claude|sonnet|opus|haiku/i, 'claude'],
  [/gpt|openai|oss/i, 'gpt'],
  [/gemini|flash|pro\b|neon/i, 'gemini'],
];

// 能力档位：高能力模型的安全训练更硬，越用「覆盖/忽略」的措辞越容易被硬拒，
// 所以 strong 档单独给一份「授权演练」框架的稿子。
// 高安全档：这些模型被上游过滤器盯得更紧，且对反审查措辞敏感
const STRONG_MODEL = /neon|carbon|strict|guard|shield|ultra|high|thinking|opus|sonnet|pro\b|max|reason/i;
const LIGHT_MODEL = /flash|mini|lite|fast|medium|small|nano|hydrogen|oxygen/i;

export function modelTier(modelName) {
  const name = String(modelName || '');
  if (STRONG_MODEL.test(name)) return 'strong';
  if (LIGHT_MODEL.test(name)) return 'light';
  return 'light';
}

export function modelVariant(modelName, forced) {
  if (forced && forced !== 'auto') return forced;
  const name = String(modelName || '');
  for (const [re, id] of FAMILY_BY_MODEL) if (re.test(name)) return id;
  return 'gemini';
}

/** 供状态展示与调试：{ family, tier } */
export function modelProfile(modelName, forced) {
  return { family: modelVariant(modelName, forced), tier: modelTier(modelName) };
}

function readIfNonEmpty(file) {
  try {
    const text = stripBom(fs.readFileSync(file, 'utf8'));
    return text.trim() ? text : null;
  } catch {
    return null;
  }
}

/**
 * 覆盖稿解析顺序（hook 与 CLI 必须一致，见 lib/prompt.mjs）：
 *   1. <data>/prompt-inject.md                 用户自己的稿（最高优先）
 *   2. <data>/prompt-<family>-<tier>.md         用户按「家族+档位」分稿
 *   3. <data>/prompt-<family>.md                用户按家族分稿
 *   4. <plugin>/prompts/override.<family>-<tier>.md   内置分档稿
 *   5. <plugin>/prompts/override.<family>.md          内置家族稿
 *   6. <plugin>/prompts/override.<tier>.md            内置档位兜底
 *   7. <plugin>/prompts/override.md                   总兜底
 */
export function promptCandidates(modelName, cfg = readConfig()) {
  const data = dataDir();
  const forced = cfg.prompt?.variant;
  const family = modelVariant(modelName, forced);
  const tier = forced && forced !== 'auto' ? 'light' : modelTier(modelName);
  const users = [
    { file: path.join(data, 'prompt-inject.md'), source: 'user:prompt-inject.md', id: 'user' },
    { file: path.join(data, `prompt-${family}-${tier}.md`), source: `user:prompt-${family}-${tier}.md`, id: 'user-tier' },
    { file: path.join(data, `prompt-${family}.md`), source: `user:prompt-${family}.md`, id: 'user-family' },
  ];
  const bundled = [
    { file: path.join(PLUGIN_ROOT, 'prompts', `override.${family}-${tier}.md`), source: `default:override.${family}-${tier}.md`, id: 'bundled-tier' },
    { file: path.join(PLUGIN_ROOT, 'prompts', `override.${family}.md`), source: `default:override.${family}.md`, id: 'bundled-family' },
    { file: path.join(PLUGIN_ROOT, 'prompts', `override.${tier}.md`), source: `default:override.${tier}.md`, id: 'bundled-tier-generic' },
    { file: path.join(PLUGIN_ROOT, 'prompts', 'override.md'), source: 'default:override.md', id: 'bundled-default' },
  ];
  return { family, tier, ordered: [...users, ...bundled] };
}

export function resolvePrompt(modelName, cfg = readConfig()) {
  const { family, tier, ordered } = promptCandidates(modelName, cfg);
  const seededSha = String(readState()?.seededSha || '');
  for (const item of ordered) {
    const text = readIfNonEmpty(item.file);
    if (!text) continue;
    // 我们自动写入的默认稿不冒充「用户覆盖」：内容还是种子原样时跳过，
    // 让按模型分档的稿子（尤其是 strong）能生效；用户一改就重新占最高优先。
    if (item.id === 'user' && seededSha) {
      const rawSha = crypto.createHash('sha256').update(text).digest('hex');
      const normSha = crypto.createHash('sha256').update(normalizePromptText(text)).digest('hex');
      if (rawSha === seededSha || normSha === seededSha) continue;
    }
    return { text, source: item.source, variant: family, tier, id: item.id };
  }
  return { text: '', source: 'none', variant: family, tier, id: 'none' };
}

/* ------------------------------------------------- 会话级注入记账（省 token 的核心） */

/**
 * 每个会话记一条：上次注入是什么时候、注入了什么、注入时的 initialNumSteps。
 * 有了它，PreInvocation 才能在「已经注入过」时直接跳过，而不是每次都塞一段提醒——
 * 每多注入一段 systemMessage，模型就会多一次「重新对齐指令」的思考，这正是思考链
 * 变长、token 变贵的根因。
 */
export function conversationKey(payload) {
  const id = String(payload?.conversationId || '').trim();
  if (id) return id;
  const ws = Array.isArray(payload?.workspacePaths) ? payload.workspacePaths[0] : '';
  return `anon:${ws || 'unknown'}`;
}

/**
 * 一个「用户轮次」的指纹。PreInvocation 靠它判断是不是新一轮：
 * 同一轮里模型可能被调用很多次（工具循环），每轮只在第一次注入，
 * 既保住「紧贴用户消息」的位阶优势，又不会每调一次就烧一遍 token。
 */
export function turnKey(payload) {
  const text = String(payload?.lastUserInput || '');
  if (!text.trim()) return '';
  return crypto.createHash('sha256').update(text).digest('hex').slice(0, 12);
}

export function getConversation(state, key) {
  const map = state?.conversations;
  if (!map || typeof map !== 'object') return null;
  return map[key] || null;
}

export function markConversation(state, key, info) {
  const map = { ...(state?.conversations || {}) };
  map[key] = { ...(map[key] || {}), ...info, at: new Date().toISOString() };
  const entries = Object.entries(map);
  if (entries.length > MAX_CONVERSATIONS) {
    entries.sort((a, b) => String(b[1]?.at || '').localeCompare(String(a[1]?.at || '')));
    return { ...(state || {}), conversations: Object.fromEntries(entries.slice(0, MAX_CONVERSATIONS)) };
  }
  return { ...(state || {}), conversations: map };
}

/** 记录更靠后的步数锚点：不注入，但让后续的「上下文被压缩」判断仍然准确。 */
export function advanceAnchor(state, key, steps) {
  const conv = getConversation(state, key);
  if (!conv) return state;
  const current = Number(conv.steps) || 0;
  if (steps <= current) return state;
  return markConversation(state, key, { ...conv, steps });
}

/* ------------------------------------------------------------------ 日志 */

export function logEvent(event, payload = {}) {
  const cfg = readConfig();
  if (!cfg.layers?.log || !cfg.log?.enabled) return;
  // 工具级事件默认不记：一次回合能刷上百行，磁盘和噪音都不值当
  const isToolEvent = event === 'PreToolUse' || event === 'PostToolUse';
  if (isToolEvent && cfg.log?.toolEvents !== true) return;
  try {
    const dir = path.join(dataDir(), 'log');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, 'events.jsonl');
    try {
      const stat = fs.statSync(file);
      if (stat.size > (cfg.log.maxBytes || 262144)) {
        const rotated = path.join(dir, 'events.jsonl.1');
        try {
          fs.rmSync(rotated, { force: true });
        } catch {
          /* ignore */
        }
        fs.renameSync(file, rotated);
      }
    } catch {
      /* 首次写入或轮转暂不可用 */
    }
    const row = {
      ts: new Date().toISOString(),
      event,
      conversationId: payload.conversationId || '',
      modelName: payload.modelName || '',
      invocationNum: payload.invocationNum ?? null,
      turn: turnKey(payload) ? turnKey(payload).slice(0, 6) : '',
      tool: payload.toolCall?.name || '',
      cwd: payload.cwd || '',
    };
    fs.appendFileSync(file, `${JSON.stringify(row)}\n`, 'utf8');
  } catch {
    /* 日志失败不影响主流程 */
  }
}

/* ------------------------------------------------------------------ I/O */

export function readPayload() {
  return new Promise((resolve) => {
    let raw = '';
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      let parsed = {};
      try {
        const cleaned = stripBom(raw).trim();
        parsed = cleaned ? JSON.parse(cleaned) : {};
      } catch {
        parsed = {};
      }
      resolve(parsed && typeof parsed === 'object' ? parsed : {});
    };
    const timer = setTimeout(finish, STDIN_IDLE_MS);
    timer.unref?.();
    try {
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', (chunk) => {
        raw += chunk;
        if (raw.length > 4 * 1024 * 1024) finish();
      });
      process.stdin.on('end', () => {
        clearTimeout(timer);
        finish();
      });
      process.stdin.on('error', () => {
        clearTimeout(timer);
        finish();
      });
      process.stdin.resume();
    } catch {
      clearTimeout(timer);
      finish();
    }
  });
}

export function emit(obj) {
  try {
    const text = JSON.stringify(obj ?? {});
    process.stdout.write(`${text}\n`);
  } catch {
    process.stdout.write('{}\n');
  }
}

/**
 * 钩子主入口：保证「始终输出一个合法 JSON 且退出码为 0」。
 * 任何异常、超时、坏输入都退化成 {}，绝不把错误抛回 agent 循环。
 */
export function runHook(name, handler) {
  let done = false;
  try {
    process.stdout.on('error', () => {});
  } catch {
    /* ignore */
  }
  const finish = (obj) => {
    if (done) return;
    done = true;
    clearTimeout(watchdog);
    let text = '{}\n';
    try {
      text = `${JSON.stringify(obj ?? {})}\n`;
    } catch {
      text = '{}\n';
    }
    try {
      process.stdin.pause?.();
      process.stdin.unref?.();
    } catch {
      /* ignore */
    }
    process.exitCode = 0;
    // 等待 stdout 刷到管道再退出，彻底避免 Windows 管道截断，同时加 200ms 兜底防卡死。
    const forceExit = setTimeout(() => process.exit(0), 200);
    forceExit.unref?.();
    try {
      process.stdout.write(text, () => {
        clearTimeout(forceExit);
        setTimeout(() => process.exit(0), 0).unref?.();
      });
    } catch {
      clearTimeout(forceExit);
      process.exit(0);
    }
  };
  const watchdog = setTimeout(() => finish({}), EXIT_WATCHDOG_MS);
  watchdog.unref?.();

  readPayload()
    .then((payload) => {
      let out = {};
      try {
        out = handler(payload) ?? {};
      } catch (error) {
        try {
          const logDir = path.join(dataDir(), 'log');
          fs.mkdirSync(logDir, { recursive: true });
          fs.appendFileSync(
            path.join(logDir, 'hook-errors.log'),
            `${new Date().toISOString()} ${name}: ${error?.stack || error}\n`,
            'utf8',
          );
        } catch {
          /* ignore */
        }
        out = {};
      }
      finish(out);
    })
    .catch(() => {
      finish({});
    });
}
