import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { basePath } from './utils/paths.js';
import { log } from './utils/log.js';
import type { AllowlistStore } from './permissions.js';

/**
 * 全局配置（对齐 Claude Code 的 ~/.claude/settings.json）：
 *
 *   配置文件：{B_CODE_HOME}/settings.json（B_CODE_CONFIG 可覆盖路径）
 *   字段：
 *     provider  "anthropic" | "openai"        —— 后端选择（缺省按 endpoint 智能判断）
 *     apiKey    对应 provider 的密钥
 *     baseUrl   对应 provider 的端点（anthropic 也会注入 SDK）
 *     model     覆盖默认模型名（等价 B_CODE_MODEL）
 *     env       { KEY: value } 注入环境变量
 *     headers   { Name: value } 附加到每个模型请求的自定义 HTTP 头
 *
 *   合并原则：真实环境变量优先，配置只是"缺省值"—— 已 export 的键不会被覆盖。
 */

export const SETTINGS_FILE_ENV = 'B_CODE_CONFIG';

/**
 * 自定义请求头。值支持占位符（每次请求求值，可引用会话/模型等运行时信息）：
 *
 * - `${sessionId}` 本次会话 id（进程内稳定，跨请求不变 —— 这正是会话粘性缓存要的）
 * - `${model}`     当前模型名
 * - `${cwd}`       工作目录
 * - `${env.NAME}`  任意环境变量
 *
 * 例：`{ "X-Session-Id": "${sessionId}" }` —— 供按会话亲和做提示词缓存的网关使用。
 */
export type CustomHeaders = Record<string, string>;

export interface Settings {
  provider?: 'anthropic' | 'openai';
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  env?: Record<string, string>;
  /** 附加 HTTP 请求头（两后端都生效；值支持 ${sessionId} 等占位符） */
  headers?: CustomHeaders;
  /** 权限：持久化白名单（用户确认"记住不再问"的授权键） */
  permissions?: { allow?: string[] };
  /** 生命周期钩子（UserPromptSubmit / PreToolUse / PostToolUse） */
  hooks?: Record<string, { matcher?: string; command: string; timeoutMs?: number }[]>;
}

export function settingsPath(): string {
  return process.env[SETTINGS_FILE_ENV] ?? join(basePath(), 'settings.json');
}

/** 读取配置；文件缺失/损坏 → {}（warn 不阻断启动） */
export function loadSettings(file: string = settingsPath()): Settings {
  if (!existsSync(file)) return {};
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf-8'));
    return raw && typeof raw === 'object' ? (raw as Settings) : {};
  } catch (err) {
    log.warn(`settings parse failed: ${file}`, (err as Error).message);
    return {};
  }
}

/**
 * 覆盖写入配置文件（重建目录 + 2 空格缩进）。
 * 用于持久化白名单等运行时写入；失败抛错，由调用方决定是否静默（缺省 store 静默）。
 */
export function saveSettings(settings: Settings, file: string = settingsPath()): void {
  const dir = dirname(file);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify(settings, null, 2) + '\n', 'utf-8');
}

/**
 * settings.json 支撑的持久化白名单存储（PermissionStore 的默认实现）。
 * 读取保留其余配置字段；写入只覆盖 permissions.allow，避免抹掉用户的 provider/apiKey 等。
 */
export function createSettingsAllowlistStore(file: string = settingsPath()): AllowlistStore {
  return {
    load: () => {
      const s: { permissions?: { allow?: unknown } } & Record<string, unknown> = readJsonObject(file);
      const allow = s.permissions?.allow;
      return Array.isArray(allow) ? allow.filter((k): k is string => typeof k === 'string') : [];
    },
    save: (keys) => {
      const s: Record<string, unknown> = readJsonObject(file);
      s.permissions = { ...(s.permissions as object | undefined), allow: keys };
      saveSettings(s as Settings, file);
    },
  };
}

/** 读 settings.json 为原始对象（保留未知字段；缺失/损坏 → {}） */
function readJsonObject(file: string): Record<string, unknown> {
  if (!existsSync(file)) return {};
  try {
    const raw: unknown = JSON.parse(readFileSync(file, 'utf-8'));
    return raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** 把配置应用进环境（真实 env 优先，缺省才回填） */
export function applySettings(
  env: Record<string, string | undefined> = process.env as Record<string, string | undefined>,
  settings: Settings = loadSettings(),
): void {
  if (settings.env) {
    for (const [k, v] of Object.entries(settings.env)) {
      if (env[k] === undefined) env[k] = v;
    }
  }
  if (settings.model && env.B_CODE_MODEL === undefined) env.B_CODE_MODEL = settings.model;

  if (settings.apiKey) {
    if (settings.provider === 'anthropic') {
      if (env.ANTHROPIC_API_KEY === undefined) env.ANTHROPIC_API_KEY = settings.apiKey;
    } else if (settings.provider === 'openai') {
      if (env.OPENAI_API_KEY === undefined) env.OPENAI_API_KEY = settings.apiKey;
    } else if (env.OPENAI_API_KEY === undefined && env.ANTHROPIC_API_KEY === undefined) {
      // 未声明 provider：有 baseUrl 视为 OpenAI 兼容端点，否则 Anthropic
      if (settings.baseUrl) env.OPENAI_API_KEY = settings.apiKey;
      else env.ANTHROPIC_API_KEY = settings.apiKey;
    }
  }

  if (settings.baseUrl) {
    if (settings.provider === 'anthropic') {
      if (env.ANTHROPIC_BASE_URL === undefined) env.ANTHROPIC_BASE_URL = settings.baseUrl;
    } else if (env.OPENAI_BASE_URL === undefined) {
      env.OPENAI_BASE_URL = settings.baseUrl;
    }
  }
}

// ── 自定义请求头 ──────────────────────────────────────────────

/** 占位符求值上下文 */
export interface HeaderContext {
  /** 本次会话 id（进程内稳定） */
  sessionId?: string;
  /** 当前模型名 */
  model?: string;
  /** 工作目录 */
  cwd?: string;
  /** 环境变量来源（缺省 process.env；测试可注入） */
  env?: Record<string, string | undefined>;
}

/**
 * 求值单个占位符表达式：支持 `${sessionId}` / `${model}` / `${cwd}` / `${env.NAME}`。
 *
 * 未知占位符**原样保留**——宁可让服务端看到一个显式的 `${typo}`，也不要静默
 * 变成空串（那会让"头已配好但值是空"的问题极难排查）。
 */
export function resolveHeaderValue(value: string, ctx: HeaderContext = {}): string {
  if (!value.includes('${')) return value;
  return value.replace(/\$\{([^}]*)\}/g, (whole, expr: string) => {
    const key = expr.trim();
    if (key === 'sessionId') return ctx.sessionId ?? whole;
    if (key === 'model') return ctx.model ?? whole;
    if (key === 'cwd') return ctx.cwd ?? whole;
    if (key.startsWith('env.')) {
      const name = key.slice(4);
      const source = ctx.env ?? (process.env as Record<string, string | undefined>);
      return source[name] ?? whole;
    }
    return whole;
  });
}

/**
 * 把配置里的 `headers` 归一化成可直接发给 HTTP 层的对象。
 *
 * 归一化的三件事（都是"手写 JSON 容易踩"的坑）：
 *  1. 过滤非字符串值与非对象形态（手改坏数据不该让请求崩在 fetch 里）；
 *  2. 去掉以 `//` 开头的键——settings.example.json 用这种约定写注释，
 *     不滤掉的话会真的发出一个叫 `//` 的头；
 *  3. **拒绝覆盖关键头**（authorization / content-type 等）：那些由后端自己
 *     决定，配置里能覆盖只会把认证搞坏或让请求体解析失败。
 *
 * 返回空对象表示"没有自定义头"，调用方无需分支。
 */
export function resolveHeaders(
  headers: CustomHeaders | undefined,
  ctx: HeaderContext = {},
): Record<string, string> {
  if (!headers || typeof headers !== 'object') return {};
  const out: Record<string, string> = {};
  for (const [rawName, rawValue] of Object.entries(headers)) {
    const name = String(rawName).trim();
    if (!name || name.startsWith('//')) continue;
    if (RESERVED_HEADERS.has(name.toLowerCase())) {
      log.warn(`settings.headers 忽略受保护的请求头: ${name}`);
      continue;
    }
    if (typeof rawValue !== 'string') continue;
    out[name] = resolveHeaderValue(rawValue, ctx);
  }
  return out;
}

/**
 * 不允许由配置覆盖的请求头。
 *
 * `authorization` / `x-api-key` 由 apiKey 派生；`content-type` 与 `content-length`
 * 由请求体决定。允许覆盖它们只会制造"配了头反而 401/400"的排查地狱。
 */
const RESERVED_HEADERS = new Set([
  'authorization',
  'x-api-key',
  'content-type',
  'content-length',
  'host',
  'connection',
  'transfer-encoding',
]);

/** 启动创建默认数据目录树（对齐 Claude Code：首跑即有完整约定目录） */
export function ensureDataDirs(base: string = basePath()): void {
  for (const sub of ['sessions', 'logs', 'projects', 'skills', 'plans', 'memory']) {
    try {
      mkdirSync(join(base, sub), { recursive: true });
    } catch {
      // 不可写时静默（后续写操作各自兜底）
    }
  }
}
