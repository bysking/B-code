import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseFrontmatter } from './frontmatter.js';
import { basePath } from './utils/paths.js';

/**
 * 技能系统（施工图 P4 §9）：把常用提示词包装成一个 `/name 参数` 命令。
 *
 * 技能搜索链（越靠前优先级越高，同名技能前者生效）：
 *   1. {cwd}/.claude/skills            项目级
 *   2. $B_CODE_SKILLS_DIR              显式覆盖（CI/多环境）
 *   3. $B_CODE_HOME/skills             用户级·随数据根迁移（对齐 B_CODE_HOME 哲学）
 *   4. ~/.claude/skills                兼容既有 claude 生态的兜底
 *
 * 技能形态（技能名 = 文件名 / 目录名，同一目录内平铺文件优先于同名目录）：
 *   - 平铺文件 {name}.md                 frontmatter 需显式 user-invocable: true
 *   - 技能目录 {name}/SKILL.md|skill.md  对齐 Claude 生态：目录名即技能名，描述与
 *                                       正文读目录下的 SKILL.md（或 skill.md），
 *                                       默认可调用（写 user-invocable: false 关闭）
 *   - 子技能  {parent}/skills/{child}/SKILL.md|skill.md
 *                                       对齐 Claude 插件/技能生态的命名空间：注册名
 *                                       `parent:child`，用 `/parent:child 参数` 调用。
 *                                       只下钻一层（防符号链接自指递归）；父目录没有
 *                                       自己的 SKILL.md 也照扫（插件根目录常无入口文件）。
 *
 * 技能文件 = frontmatter（name/description/user-invocable）+ 正文（可含 $ARGUMENTS 占位）。
 */

const MAX_ARGUMENTS_CHARS = 2000;
export const SKILLS_DIR_ENV = 'B_CODE_SKILLS_DIR';

/** 目录形态技能的描述文件（按此顺序探测） */
const SKILL_DOC_FILES = ['SKILL.md', 'skill.md'];

/** 子技能容器目录：{parent}/skills/{child}/SKILL.md → 注册名 parent:child */
const SUB_SKILLS_DIR = 'skills';

/** 技能入口：平铺的 {name}.md 本体，或技能目录里的 SKILL.md */
interface SkillEntry {
  name: string;
  file: string;
  directoryForm: boolean;
}

function skillDirs(cwd: string): string[] {
  const dirs: string[] = [join(cwd, '.claude', 'skills')];
  const envDir = process.env[SKILLS_DIR_ENV];
  if (envDir) dirs.push(envDir);
  dirs.push(join(basePath(), 'skills'));
  dirs.push(join(homedir(), '.claude', 'skills'));
  return dirs;
}

export interface SkillInfo {
  name: string;
  description: string;
  userInvocable: boolean;
  dir: string;
}

/** 技能名来自文件/目录名或用户输入，拦截 `.`/`..`/路径穿越/隐藏文件 */
function isSafeSkillName(name: string): boolean {
  return name !== '' && !name.startsWith('.') && !name.includes('/') && !name.includes('\\');
}

/** 扫描单个技能根目录：平铺 *.md + 含 SKILL.md 的子目录 + 子目录下 skills/ 里的子技能
 *  （返回值不含同名冲突中的落败方）。depth 只用于限制子技能下钻一层，防符号链接自指递归。 */
function scanSkillDir(dir: string, depth = 0): SkillEntry[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return []; // 目录消失/无权限
  }
  const flat = new Map<string, SkillEntry>();
  const nested = new Map<string, SkillEntry>();
  for (const name of names) {
    if (name.startsWith('.')) continue; // 隐藏文件/目录（.DS_Store 等）
    const full = join(dir, name);
    let st;
    try {
      st = statSync(full); // 跟随符号链接，symlink 的技能文件/目录也能被发现
    } catch {
      continue; // 坏链接跳过
    }
    if (st.isFile() && name.endsWith('.md')) {
      flat.set(name.slice(0, -3), { name: name.slice(0, -3), file: full, directoryForm: false });
    } else if (st.isDirectory()) {
      const doc = SKILL_DOC_FILES.map((f) => join(full, f)).find((p) => existsSync(p));
      if (doc) nested.set(name, { name, file: doc, directoryForm: true });
      // 子技能：{name}/skills/{child} → 注册名 name:child。父目录是否本身是技能不影响扫描
      // （插件形态的根目录可能没有 SKILL.md）；depth 限制只下钻一层。
      if (depth === 0) {
        for (const child of scanSkillDir(join(full, SUB_SKILLS_DIR), 1)) {
          const namespaced = `${name}:${child.name}`;
          nested.set(namespaced, { ...child, name: namespaced });
        }
      }
    }
  }
  return [...flat.values(), ...[...nested.values()].filter((e) => !flat.has(e.name))];
}

/** 单层查找技能入口：平铺 {name}.md 优先，其次 {name}/SKILL.md（displayName 为注册名） */
function lookupSkillEntry(dir: string, name: string, displayName: string): SkillEntry | null {
  if (!isSafeSkillName(name)) return null;
  const file = join(dir, `${name}.md`);
  if (existsSync(file)) return { name: displayName, file, directoryForm: false };
  for (const doc of SKILL_DOC_FILES) {
    const p = join(dir, name, doc);
    if (existsSync(p)) return { name: displayName, file: p, directoryForm: true };
  }
  return null;
}

/**
 * 在单个技能根目录里定位指定名称的技能入口（平铺优先，其次目录形态）。
 * 名称含 `:` 视为命名空间引用 parent:child，到 {parent}/skills/ 下查找。
 */
function findSkillEntry(dir: string, name: string): SkillEntry | null {
  const sep = name.indexOf(':');
  if (sep === -1) return lookupSkillEntry(dir, name, name);
  const parent = name.slice(0, sep);
  const child = name.slice(sep + 1);
  // 两段都要过白名单：挡掉 ":child" / "parent:" / "parent:../x" 这类输入
  if (!isSafeSkillName(parent) || !isSafeSkillName(child)) return null;
  return lookupSkillEntry(join(dir, parent, SUB_SKILLS_DIR), child, name);
}

/** 列出搜索链上发现的全部技能（同名技能前者生效） */
export function discoverSkills(cwd: string = process.cwd()): SkillInfo[] {
  const out: SkillInfo[] = [];
  const seen = new Set<string>();

  for (const dir of skillDirs(cwd)) {
    if (!existsSync(dir)) continue;
    for (const entry of scanSkillDir(dir)) {
      if (seen.has(entry.name)) continue; // 高优先级目录已注册同名
      seen.add(entry.name);
      try {
        const { meta } = parseFrontmatter(readFileSync(entry.file, 'utf-8'));
        out.push({
          name: entry.name,
          // 多行描述（块标量）折叠成一行，保证注入 prompt/菜单时格式不破
          description: (meta.description ?? '').replace(/\s+/g, ' ').trim(),
          // 目录形态对齐 Claude 生态默认可调用（显式 false 关闭）；平铺文件沿用显式 true
          userInvocable: entry.directoryForm
            ? meta['user-invocable'] !== 'false'
            : meta['user-invocable'] === 'true',
          dir,
        });
      } catch {
        // 坏文件跳过
      }
    }
  }
  return out;
}

/**
 * 解析技能调用的参数字串：支持双引号包裹多词参数。
 *
 *   /merge "feature/login fix" main
 *   → ['feature/login fix', 'main']
 *
 * 未闭合的引号按"到结尾"处理（不报错，宽容解析——用户少打一个引号不该让技能失效）。
 */
export function parseSkillArgs(raw: string): string[] {
  const out: string[] = [];
  let cur = '';
  let quoted = false;
  let has = false; // 当前是否已累积过内容（区分空引号 "" 与没有参数）
  for (const ch of raw) {
    if (ch === '"') {
      quoted = !quoted;
      has = true;
      continue;
    }
    if (!quoted && /\s/.test(ch)) {
      if (has) out.push(cur);
      cur = '';
      has = false;
      continue;
    }
    cur += ch;
    has = true;
  }
  if (has) out.push(cur);
  return out;
}

/**
 * 把调用参数填进技能正文。
 *
 * 占位符（均按位置替换，`$ARGUMENTS` 是整串）：
 *   $ARGUMENTS  → 全部参数的原始字符串（保留引号内的空格，未解析）
 *   $1 $2 …     → 第 n 个参数（越界替换为空串）
 *
 * 关键约定：**正文若一个占位符都没有，把参数以 `[调用参数]` 段追加到末尾**。
 * 否则技能作者忘了写 $ARGUMENTS 时参数会被静默丢弃——而技能里的工具（比如
 * 需要分支名的 git 操作）恰恰依赖这些参数，模型完全看不到就会瞎猜。
 */
export function fillSkillArgs(body: string, argsRaw: string): string {
  const args = parseSkillArgs(argsRaw);
  const hasPlaceholder = /\$ARGUMENTS|\$\d+/.test(body);
  const clipped = argsRaw.slice(0, MAX_ARGUMENTS_CHARS);

  // 一次性替换，且**参数内容不再参与后续匹配**：分两步做（先换 $ARGUMENTS 再换 $1）
  // 会让参数里的 `$1` 被二次替换——用户传 "价格$100" 会变成 "价格"。
  // 用单趟正则 + 占位符表彻底避开这个坑。
  const prompt = body.replace(/\$ARGUMENTS|\$(\d+)/g, (_m, d?: string) => {
    if (d === undefined) return clipped;
    return args[Number.parseInt(d, 10) - 1] ?? '';
  });

  // 正文一个占位符都没有：把参数显式追加，避免技能里的工具拿不到参数
  if (!hasPlaceholder && clipped.trim()) {
    return `${prompt}\n\n[调用参数] ${clipped}`;
  }
  return prompt;
}

/**
 * 解析技能调用："/commit 新功能" → name=commit, args="新功能"
 * 命中返回填好参数的正文；未命中返回 null。
 */
export function resolveSkill(input: string, cwd: string = process.cwd()): string | null {
  if (!input.startsWith('/')) return null;
  const trimmed = input.slice(1).trimStart();
  if (!trimmed) return null;
  // 只按空白切出技能名，其余全部作为参数字串（保留原始形式，交给 fillSkillArgs 解析）
  const match = /^(\S+)\s*([\s\S]*)$/.exec(trimmed);
  if (!match) return null;
  const name = match[1]!;
  const argsRaw = (match[2] ?? '').trim();

  for (const dir of skillDirs(cwd)) {
    const entry = findSkillEntry(dir, name);
    if (!entry) continue;
    const { meta, body } = parseFrontmatter(readFileSync(entry.file, 'utf-8'));
    if (!entry.directoryForm && !meta.name) continue; // 平铺形态无 name 的 frontmatter 不算技能
    return fillSkillArgs(body, argsRaw);
  }
  return null;
}

/**
 * 把 user-invocable 技能注入 system prompt（只暴露用户可主动调用的）。
 *
 * disabled：被用户禁用的技能名集合——**不进上下文**（省 token，也避免模型主动推荐）。
 * 注意只影响注入，不影响 `resolveSkill`：用户手打 `/commit` 依然照常执行，
 * 语义是"不主动推给模型"而非"封死"。
 */
export function buildSkillDescriptions(cwd: string = process.cwd(), disabled?: ReadonlySet<string>): string {
  const skills = discoverSkills(cwd).filter((s) => s.userInvocable && !disabled?.has(s.name));
  if (skills.length === 0) return '';
  const lines = skills.map((s) => `- /${s.name}: ${s.description}`);
  return `\n\n# Available Skills\n${lines.join('\n')}`;
}
