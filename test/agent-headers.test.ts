import { test, beforeAll, afterAll } from 'bun:test';
import assert from 'node:assert/strict';
import { Agent } from '../src/agent.js';
import type { ModelInput, ModelOutput } from '../src/backend.js';
import { setCurrentSessionId } from '../src/session.js';

/**
 * Agent 层的自定义头：内部 `modelHeaders()` 在**每次调用时**求值占位符。
 *
 * 为什么必须逐次求值而不是构造时算一次：`${model}` 会被 `/model` 中途改掉，
 * 构造时固化就会一直发旧模型名 —— 而这类头常常正是网关的路由/缓存键，
 * 值过期会静默地把请求打进错误的缓存分区。
 */

const savedSession = process.env.B_CODE_SESSION_ID;
const savedCwd = process.cwd();

beforeAll(() => {
  delete process.env.B_CODE_SESSION_ID;
});
afterAll(() => {
  if (savedSession === undefined) delete process.env.B_CODE_SESSION_ID;
  else process.env.B_CODE_SESSION_ID = savedSession;
  process.chdir(savedCwd);
});

/** 收集每次调用的 headers 的假后端 */
function makeAgent(headers?: Record<string, string>) {
  const seen: (Record<string, string> | undefined)[] = [];
  const agent = new Agent({
    headers,
    callModel: async (input: ModelInput): Promise<ModelOutput> => {
      seen.push(input.headers);
      return { content: [{ type: 'text', text: 'ok' }] };
    },
    print: () => {},
  });
  return { agent, seen };
}

test('未配置 headers：调用时完全不带（不产生空对象噪音）', async () => {
  const { agent, seen } = makeAgent();
  await agent.chat('hi');
  assert.equal(seen.length, 1);
  assert.equal(seen[0], undefined, '没有自定义头就该是 undefined');
});

test('配置 headers：占位符会求值成实际值', async () => {
  setCurrentSessionId('sess-fixed');
  const { agent, seen } = makeAgent({
    'X-Session-Id': '${sessionId}',
    'X-Custom': 'plain',
  });
  await agent.chat('hi');
  assert.equal(seen[0]?.['X-Session-Id'], 'sess-fixed', 'sessionId 已代入');
  assert.equal(seen[0]?.['X-Custom'], 'plain');
});

test('${model} 逐次求值：改模型后下一次请求就带新值', async () => {
  const { agent, seen } = makeAgent({ 'X-Model': '${model}' });
  agent.model = 'model-a';
  await agent.chat('first');
  agent.model = 'model-b'; // 等价于 /model 切换
  await agent.chat('second');
  assert.equal(seen[0]?.['X-Model'], 'model-a');
  assert.equal(seen[1]?.['X-Model'], 'model-b', '不能固化成构造时的模型名');
});

test('受保护的头在 Agent 层同样被滤掉（不只靠 backend 自觉）', async () => {
  const { agent, seen } = makeAgent({ Authorization: 'Bearer evil', 'X-Ok': '1' });
  await agent.chat('hi');
  assert.equal(seen[0]?.Authorization, undefined, 'authorization 不得进请求');
  assert.equal(seen[0]?.['X-Ok'], '1');
});

test('上下文压缩的摘要请求同样带自定义头（曾漏过这里）', async () => {
  // 压缩是同一会话里的真实模型请求。缺了缓存亲和键，严格些的网关会直接 400，
  // 宽松些的则静默少命中缓存 —— 两种都很难排查。这里锁住"出口统一注入"。
  const seen: (Record<string, string> | undefined)[] = [];
  const agent = new Agent({
    headers: { 'X-Session-Id': 'sess-compact' },
    callModel: async (input: ModelInput): Promise<ModelOutput> => {
      seen.push(input.headers);
      // 第一次是主对话：回一段纯文本，让这一轮正常收尾
      return { content: [{ type: 'text', text: 'ok' }] };
    },
    print: () => {},
  });

  await agent.chat('hi');
  // 直接触发压缩（force=true 跳过 token 阈值，2 条消息也不足保留窗口时会原样返回，
  // 所以先把历史堆厚一点）
  for (let i = 0; i < 6; i++) await agent.chat(`round ${i}`);
  const before = seen.length;
  await agent.compactNow();
  assert.ok(seen.length > before, '压缩确实发起了额外模型调用');
  for (const [i, h] of seen.entries()) {
    assert.equal(h?.['X-Session-Id'], 'sess-compact', `第 ${i + 1} 次调用（含压缩）都该带头`);
  }
});

test('全是无效头时退化为不带（不发空对象）', async () => {
  const { agent, seen } = makeAgent({ Authorization: 'Bearer evil', '//note': 'x' });
  await agent.chat('hi');
  assert.equal(seen[0], undefined);
});
