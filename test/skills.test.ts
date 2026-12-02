import { test, beforeAll, afterAll } from 'bun:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  discoverSkills,
  resolveSkill,
  buildSkillDescriptions,
  fillSkillArgs,
  parseSkillArgs,
  SKILLS_DIR_ENV,
} from '../src/skills.js';
import { BASE_PATH_ENV } from '../src/utils/paths.js';

let home: string;
let proj: string;
let dataHome: string;

const savedHomeEnv = process.env[BASE_PATH_ENV];
const savedSkillsEnv = process.env[SKILLS_DIR_ENV];

beforeAll(async () => {
  home = await mkdtemp(join(tmpdir(), 'b-code-skills-'));
  proj = join(home, 'proj');
  dataHome = join(home, 'data'); // B_CODE_HOME 数据根
  await mkdir(join(proj, '.claude', 'skills'), { recursive: true });
  await mkdir(join(home, '.claude', 'skills'), { recursive: true });
  await mkdir(join(dataHome, 'skills'), { recursive: true });
  process.env[BASE_PATH_ENV] = dataHome;
});

afterAll(async () => {
  if (savedHomeEnv === undefined) delete process.env[BASE_PATH_ENV];
  else process.env[BASE_PATH_ENV] = savedHomeEnv;
  if (savedSkillsEnv === undefined) delete process.env[SKILLS_DIR_ENV];
  else process.env[SKILLS_DIR_ENV] = savedSkillsEnv;
  await rm(home, { recursive: true, force: true });
});

test('resolveSkill：命中并替换 $ARGUMENTS', async () => {
  await writeFile(
    join(proj, '.claude', 'skills', 'commit.md'),
    '---\nname: commit\ndescription: d\nuser-invocable: true\n---\nDo the commit. Request: $ARGUMENTS\n',
  );
  const out = resolveSkill('/commit add login', proj);
  assert.equal(out, 'Do the commit. Request: add login');
});

test('resolveSkill：未命中返回 null；非 / 开头返回 null', async () => {
  assert.equal(resolveSkill('/nothing-here', proj), null);
  assert.equal(resolveSkill('commit add login', proj), null);
});

test('resolveSkill：项目级覆盖用户级同名技能', async () => {
  await writeFile(
    join(home, '.claude', 'skills', 'dup.md'),
    '---\nname: dup\ndescription: user-level\nuser-invocable: true\n---\nUSER VERSION\n',
  );
  await writeFile(
    join(proj, '.claude', 'skills', 'dup.md'),
    '---\nname: dup\ndescription: project-level\nuser-invocable: true\n---\nPROJECT VERSION\n',
  );
  assert.equal(resolveSkill('/dup', proj), 'PROJECT VERSION');
});

test('discoverSkills：只收集 user-invocable 注入描述', async () => {
  await writeFile(
    join(proj, '.claude', 'skills', 'internal.md'),
    '---\nname: internal\ndescription: hidden\n---\ninternal body\n',
  );
  const desc = buildSkillDescriptions(proj);
  assert.ok(desc.includes('/commit'), 'commit 注入');
  assert.ok(!desc.includes('internal'), '非 user-invocable 不注入');
});

test('discoverSkills 返回元信息', async () => {
  const skills = discoverSkills(proj);
  const commit = skills.find((s) => s.name === 'commit');
  assert.ok(commit?.userInvocable);
});

test('buildSkillDescriptions：禁用集合里的技能不注入上下文', () => {
  const desc = buildSkillDescriptions(proj, new Set(['commit']));
  // 断言 "- /commit:"（行首的技能条目）而非裸 "/commit"：
  // 别的技能描述里也常出现 "/commit" 字样（如"采集两分支/commit 之间的变更"），
  // 裸子串匹配会把它们误判成"没禁用掉"。
  assert.ok(!desc.includes('- /commit:'), '被禁用的技能不进 system prompt');
  assert.ok(desc.includes('- /dup:') || desc.includes('- /portable:'), '其他技能照常注入');
});

test('禁用技能不影响 resolveSkill：手打 /commit 照常执行', () => {
  // 语义是"不主动推给模型"，不是"封死"——用户明确调用必须还能用
  const out = resolveSkill('/commit add login', proj);
  assert.equal(out, 'Do the commit. Request: add login');
});

// ── B_CODE_HOME / B_CODE_SKILLS_DIR 兼容层 ─────────────────────

test('B_CODE_HOME/skills 层：用户级技能随数据根迁移可发现', async () => {
  await writeFile(
    join(dataHome, 'skills', 'portable.md'),
    '---\nname: portable\ndescription: portable skill\nuser-invocable: true\n---\nportable body\n',
  );
  const skills = discoverSkills(proj);
  assert.ok(
    skills.some((s) => s.name === 'portable'),
    'B_CODE_HOME/skills 技能被发现',
  );
  assert.equal(resolveSkill('/portable', proj), 'portable body');
});

test('B_CODE_SKILLS_DIR 层：显式覆盖高于 B_CODE_HOME/skills', async () => {
  const custom = join(home, 'custom-skills');
  await mkdir(custom, { recursive: true });
  await writeFile(
    join(custom, 'dup2.md'),
    '---\nname: dup2\ndescription: from env dir\nuser-invocable: true\n---\nENV VERSION\n',
  );
  await writeFile(
    join(dataHome, 'skills', 'dup2.md'),
    '---\nname: dup2\ndescription: from data home\nuser-invocable: true\n---\nDATAHOME VERSION\n',
  );
  process.env[SKILLS_DIR_ENV] = custom;
  try {
    assert.equal(resolveSkill('/dup2', proj), 'ENV VERSION', 'env 目录优先于 B_CODE_HOME/skills');
  } finally {
    delete process.env[SKILLS_DIR_ENV];
  }
});

test('项目级仍高于 env 层（同名技能项目覆盖）', async () => {
  await writeFile(
    join(proj, '.claude', 'skills', 'dup2.md'),
    '---\nname: dup2\ndescription: from project\nuser-invocable: true\n---\nPROJECT VERSION\n',
  );
  const custom = join(home, 'custom-skills');
  process.env[SKILLS_DIR_ENV] = custom;
  try {
    assert.equal(resolveSkill('/dup2', proj), 'PROJECT VERSION', '项目级最高');
  } finally {
    delete process.env[SKILLS_DIR_ENV];
  }
});

// ── 目录形态技能（Claude 生态 {name}/SKILL.md）──────────────────

test('目录形态：{name}/SKILL.md 可发现且默认 user-invocable', async () => {
  const skillDir = join(proj, '.claude', 'skills', 'changelog-gen');
  await mkdir(skillDir, { recursive: true });
  await writeFile(
    join(skillDir, 'SKILL.md'),
    '---\nname: changelog-gen\ndescription: 生成变更日志\n---\nGenerate the changelog: $ARGUMENTS\n',
  );
  const skills = discoverSkills(proj);
  const found = skills.find((s) => s.name === 'changelog-gen');
  assert.ok(found, '目录形态技能可发现');
  assert.equal(found?.userInvocable, true, '目录形态默认可调用');
  assert.ok(found?.description.includes('变更日志'));
});

test('目录形态：小写 skill.md 也可用；user-invocable: false 可关闭', async () => {
  const skillDir = join(proj, '.claude', 'skills', 'lowercase-skill');
  await mkdir(skillDir, { recursive: true });
  await writeFile(
    join(skillDir, 'skill.md'),
    '---\nname: lowercase-skill\ndescription: desc\nuser-invocable: false\n---\nLOWER BODY\n',
  );
  const skills = discoverSkills(proj);
  const found = skills.find((s) => s.name === 'lowercase-skill');
  assert.ok(found, 'skill.md（小写）被发现');
  assert.equal(found?.userInvocable, false, '显式 false 关闭');
  assert.equal(resolveSkill('/lowercase-skill', proj), 'LOWER BODY', '正文可解析');
});

test('目录形态：resolveSkill 命中 SKILL.md 并替换 $ARGUMENTS', async () => {
  assert.equal(resolveSkill('/changelog-gen v1.0', proj), 'Generate the changelog: v1.0');
});

test('目录形态：无 SKILL.md 的目录不算技能；目录带辅助文件不受影响', async () => {
  await mkdir(join(proj, '.claude', 'skills', 'no-doc'), { recursive: true });
  await writeFile(join(proj, '.claude', 'skills', 'no-doc', 'README.md'), 'not a skill\n');
  const withAssets = join(proj, '.claude', 'skills', 'with-assets');
  await mkdir(withAssets, { recursive: true });
  await writeFile(
    join(withAssets, 'SKILL.md'),
    '---\nname: with-assets\ndescription: has assets\n---\nASSET BODY\n',
  );
  await writeFile(join(withAssets, 'template.txt'), 'asset\n');
  const skills = discoverSkills(proj);
  assert.ok(!skills.some((s) => s.name === 'no-doc'), '无 SKILL.md 的目录被忽略');
  assert.ok(
    skills.some((s) => s.name === 'with-assets'),
    '带辅助文件的目录正常',
  );
  assert.equal(resolveSkill('/with-assets', proj), 'ASSET BODY');
});

test('同名冲突：同目录内平铺文件优先于目录；跨目录高优先级生效', async () => {
  // 同目录：proj 里同时放 dup-form.md 和 dup-form/SKILL.md → 平铺生效
  await mkdir(join(proj, '.claude', 'skills', 'dup-form'), { recursive: true });
  await writeFile(
    join(proj, '.claude', 'skills', 'dup-form', 'SKILL.md'),
    '---\nname: dup-form\ndescription: nested\n---\nNESTED\n',
  );
  await writeFile(
    join(proj, '.claude', 'skills', 'dup-form.md'),
    '---\nname: dup-form\ndescription: flat\nuser-invocable: true\n---\nFLAT\n',
  );
  assert.equal(resolveSkill('/dup-form', proj), 'FLAT', '同目录平铺优先');

  // 跨目录：用户级目录形态与项目级平铺同名 → 项目级（更高优先级）生效
  await mkdir(join(home, '.claude', 'skills', 'proj-wins'), { recursive: true });
  await writeFile(
    join(home, '.claude', 'skills', 'proj-wins', 'SKILL.md'),
    '---\nname: proj-wins\ndescription: user nested\n---\nUSER NESTED\n',
  );
  await mkdir(join(proj, '.claude', 'skills', 'proj-wins'), { recursive: true });
  await writeFile(
    join(proj, '.claude', 'skills', 'proj-wins', 'SKILL.md'),
    '---\nname: proj-wins\ndescription: project nested\n---\nPROJECT NESTED\n',
  );
  assert.equal(resolveSkill('/proj-wins', proj), 'PROJECT NESTED', '项目级目录形态覆盖用户级');
});

// ── 子技能：{parent}/skills/{child} → 注册名 parent:child（Claude 生态）──

test('子技能：目录形态 {parent}/skills/{child}/SKILL.md 以 parent:child 被发现和调用', async () => {
  const parentDir = join(proj, '.claude', 'skills', 'plugin-x');
  await mkdir(join(parentDir, 'skills', 'child-a'), { recursive: true });
  await writeFile(
    join(parentDir, 'SKILL.md'),
    '---\nname: plugin-x\ndescription: 父技能\n---\nPARENT BODY\n',
  );
  await writeFile(
    join(parentDir, 'skills', 'child-a', 'SKILL.md'),
    '---\nname: child-a\ndescription: 子技能描述\n---\nCHILD: $ARGUMENTS\n',
  );

  const skills = discoverSkills(proj);
  const parent = skills.find((s) => s.name === 'plugin-x');
  assert.ok(parent, '父技能照常被发现');
  const child = skills.find((s) => s.name === 'plugin-x:child-a');
  assert.ok(child, '子技能以 parent:child 命名被发现');
  assert.ok(child?.description.includes('子技能描述'), '描述取自子技能自己的 SKILL.md');
  assert.equal(child?.userInvocable, true, '目录形态子技能默认可调用');
  assert.equal(resolveSkill('/plugin-x:child-a v1', proj), 'CHILD: v1', '命名空间调用可解析');
  assert.equal(resolveSkill('/plugin-x', proj), 'PARENT BODY', '父技能调用不受影响');
});

test('子技能：平铺 {parent}/skills/{child}.md 也可用，显式 user-invocable 规则同平铺文件', async () => {
  const parentDir = join(proj, '.claude', 'skills', 'plugin-y');
  await mkdir(join(parentDir, 'skills'), { recursive: true });
  await writeFile(
    join(parentDir, 'skills', 'child-flat.md'),
    '---\nname: child-flat\ndescription: flat child\nuser-invocable: true\n---\nFLAT CHILD\n',
  );
  await writeFile(
    join(parentDir, 'skills', 'hidden-child.md'),
    '---\nname: hidden-child\ndescription: hidden\n---\nHIDDEN\n',
  );
  const skills = discoverSkills(proj);
  assert.equal(skills.find((s) => s.name === 'plugin-y:child-flat')?.userInvocable, true);
  assert.equal(skills.find((s) => s.name === 'plugin-y:hidden-child')?.userInvocable, false);
  assert.equal(resolveSkill('/plugin-y:child-flat', proj), 'FLAT CHILD');
});

test('子技能：父目录没有 SKILL.md 也扫描其 skills/（兼容插件形态）', async () => {
  const parentDir = join(proj, '.claude', 'skills', 'plugin-bare');
  await mkdir(join(parentDir, 'skills', 'child-bare'), { recursive: true });
  await writeFile(
    join(parentDir, 'skills', 'child-bare', 'SKILL.md'),
    '---\nname: child-bare\ndescription: bare child\n---\nBARE CHILD\n',
  );
  const skills = discoverSkills(proj);
  assert.ok(!skills.some((s) => s.name === 'plugin-bare'), '无入口文件的父目录本身不算技能');
  assert.ok(
    skills.some((s) => s.name === 'plugin-bare:child-bare'),
    '子技能仍被发现',
  );
  assert.equal(resolveSkill('/plugin-bare:child-bare', proj), 'BARE CHILD');
});

test('子技能：只下钻一层（child 自己的 skills/ 不再展开）', async () => {
  const parentDir = join(proj, '.claude', 'skills', 'plugin-deep');
  await mkdir(join(parentDir, 'skills', 'child-deep', 'skills', 'grand'), { recursive: true });
  await writeFile(
    join(parentDir, 'skills', 'child-deep', 'SKILL.md'),
    '---\nname: child-deep\ndescription: deep\n---\nDEEP\n',
  );
  await writeFile(
    join(parentDir, 'skills', 'child-deep', 'skills', 'grand', 'SKILL.md'),
    '---\nname: grand\ndescription: grand\n---\nGRAND\n',
  );
  const skills = discoverSkills(proj);
  assert.ok(
    skills.some((s) => s.name === 'plugin-deep:child-deep'),
    '一层子技能被发现',
  );
  assert.ok(!skills.some((s) => s.name.includes('grand')), '不展开第二层');
});

test('resolveSkill：路径穿越与隐藏名不命中技能', async () => {
  assert.equal(resolveSkill('/..', proj), null);
  assert.equal(resolveSkill('/a/b', proj), null);
  assert.equal(resolveSkill('/.hidden', proj), null);
  assert.equal(resolveSkill('/plugin-x:../evil', proj), null, '命名空间段同样挡穿越');
  assert.equal(resolveSkill('/:child-a', proj), null, '空父名不命中');
  assert.equal(resolveSkill('/plugin-x:', proj), null, '空子名不命中');
});

// ── 参数透传：$1 $2 位置参数 / 缺占位符自动追加 ─────────────────

test('parseSkillArgs：按空白切分，双引号内保留空格', () => {
  assert.deepEqual(parseSkillArgs('feature/x main'), ['feature/x', 'main']);
  assert.deepEqual(parseSkillArgs('"feature/login fix" main'), ['feature/login fix', 'main']);
  assert.deepEqual(parseSkillArgs(''), []);
  assert.deepEqual(parseSkillArgs('""'), [''], '空引号算一个空参数');
});

test('parseSkillArgs：未闭合引号宽容处理（不因少打个引号失效）', () => {
  assert.deepEqual(parseSkillArgs('"unclosed arg'), ['unclosed arg']);
});

test('fillSkillArgs：$1 $2 位置参数按位置替换', () => {
  const out = fillSkillArgs('把分支 $1 合并到 $2，全部: $ARGUMENTS', 'feature/x main');
  assert.equal(out, '把分支 feature/x 合并到 main，全部: feature/x main');
});

test('fillSkillArgs：位置参数越界替换为空串（不残留占位符）', () => {
  const out = fillSkillArgs('第二个是 $2', 'only-one');
  assert.equal(out, '第二个是 ', '越界不报错、不残留 $2');
});

test('回归：参数里含 $1 这类文本不得被二次替换', () => {
  // 分两步替换（先 $ARGUMENTS 再 $1）会把 "价格$100" 吃成 "价格"
  const out = fillSkillArgs('值: $ARGUMENTS', '价格$100');
  assert.equal(out, '值: 价格$100');
});

test('fillSkillArgs：正文无占位符时，参数以 [调用参数] 追加（参数不丢）', () => {
  const out = fillSkillArgs('打印 hello world', '哈哈 你好');
  assert.ok(out.startsWith('打印 hello world'), '正文保留');
  assert.ok(out.includes('[调用参数] 哈哈 你好'), '参数明确追加，模型能据此传给工具');
});

test('fillSkillArgs：无参数时不做任何追加（保持正文原样）', () => {
  assert.equal(fillSkillArgs('打印 hello world', ''), '打印 hello world');
  assert.equal(fillSkillArgs('打印 hello world', '   '), '打印 hello world');
});

test('resolveSkill：无占位符的技能也能拿到参数（曾经静默丢失）', async () => {
  await writeFile(
    join(proj, '.claude', 'skills', 'plain.md'),
    '---\nname: plain\ndescription: d\nuser-invocable: true\n---\n打印 hello world\n',
  );
  const out = resolveSkill('/plain 哈哈', proj);
  assert.ok(out?.includes('[调用参数] 哈哈'), '参数必须送达，否则技能里的工具拿不到');
});

test('resolveSkill：带引号的多词参数原样透传', async () => {
  await writeFile(
    join(proj, '.claude', 'skills', 'merge.md'),
    '---\nname: merge\ndescription: d\nuser-invocable: true\n---\n合并 $1 到 $2\n',
  );
  const out = resolveSkill('/merge "feature/login fix" main', proj);
  assert.equal(out, '合并 feature/login fix 到 main');
});

test('resolveSkill：技能名后多个空格 / 制表符也能正确取参', async () => {
  await writeFile(
    join(proj, '.claude', 'skills', 'spaced.md'),
    '---\nname: spaced\ndescription: d\nuser-invocable: true\n---\n参数: $1|$2\n',
  );
  const out = resolveSkill('/spaced   a\t b', proj);
  assert.equal(out, '参数: a|b');
});
