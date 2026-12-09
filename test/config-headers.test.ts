import { test, beforeAll, afterAll } from 'bun:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { callModel } from '../src/backend.js';
import { resolveHeaders, resolveHeaderValue } from '../src/config.js';

/**
 * 自定义请求头（settings.json 的 `headers`）：两后端都要真的发出去。
 *
 * 重点不只是"能配上"，而是两件容易出错的事：
 *  1. 受保护的认证头**不能被覆盖** —— 实测 Anthropic SDK 把 `options.headers`
 *     排在 `authHeaders` 之后，能直接顶掉 `x-api-key`；配置层必须拦住；
 *  2. 占位符按调用时求值，`${sessionId}` 每次都是当前会话。
 */

let server: Server;
let baseUrl: string;
/** 每个请求的入站头，按请求顺序累积 */
const seen: Record<string, string | string[] | undefined>[] = [];

const saved = {
  openaiKey: process.env.OPENAI_API_KEY,
  openaiUrl: process.env.OPENAI_BASE_URL,
  anthropicKey: process.env.ANTHROPIC_API_KEY,
  anthropicUrl: process.env.ANTHROPIC_BASE_URL,
  noProxy: process.env.NO_PROXY,
  httpProxy: process.env.HTTP_PROXY,
};

function restoreEnv(): void {
  for (const [k, v] of [
    ['OPENAI_API_KEY', saved.openaiKey],
    ['OPENAI_BASE_URL', saved.openaiUrl],
    ['ANTHROPIC_API_KEY', saved.anthropicKey],
    ['ANTHROPIC_BASE_URL', saved.anthropicUrl],
    ['NO_PROXY', saved.noProxy],
    ['HTTP_PROXY', saved.httpProxy],
  ] as const) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

beforeAll(async () => {
  server = createServer((req, res) => {
    seen.push(req.headers);
    res.writeHead(200, { 'Content-Type': 'text/event-stream' });
    if (req.url?.includes('/chat/completions')) {
      // OpenAI 兼容 SSE
      res.write('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    // Anthropic Messages SSE
    res.write(
      'event: message_start\ndata: {"type":"message_start","message":{"id":"m","type":"message","role":"assistant","model":"m","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":1,"output_tokens":0}}}\n\n',
    );
    res.write('event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n');
    res.write(
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":2}}\n\n',
    );
    res.write('event: message_stop\ndata: {"type":"message_stop"}\n\n');
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const addr = server.address();
  baseUrl = `http://127.0.0.1:${addr && typeof addr === 'object' ? addr.port : 0}`;
  process.env.NO_PROXY = '127.0.0.1';
  delete process.env.HTTP_PROXY;
});

afterAll(async () => {
  restoreEnv();
  server.closeAllConnections?.();
  await new Promise((r) => server.close(r));
});

const ping = (headers?: Record<string, string>) =>
  callModel({
    model: 'mock-model',
    system: [{ type: 'text', text: 's' }],
    tools: [],
    messages: [{ role: 'user', content: 'hi' }],
    ...(headers ? { headers } : {}),
  });

test('resolveHeaderValue：支持 sessionId / model / cwd / env.*', () => {
  const ctx = { sessionId: 's1', model: 'gpt-x', cwd: '/w', env: { TOKEN: 'tk' } };
  assert.equal(resolveHeaderValue('${sessionId}', ctx), 's1');
  assert.equal(resolveHeaderValue('${model}', ctx), 'gpt-x');
  assert.equal(resolveHeaderValue('${cwd}', ctx), '/w');
  assert.equal(resolveHeaderValue('${env.TOKEN}', ctx), 'tk');
  assert.equal(resolveHeaderValue('prefix-${sessionId}-suffix', ctx), 'prefix-s1-suffix');
  assert.equal(resolveHeaderValue('no-placeholder', ctx), 'no-placeholder');
});

test('resolveHeaderValue：未知占位符原样保留（不静默变空串）', () => {
  const ctx = { sessionId: 's1' };
  assert.equal(resolveHeaderValue('${typo}', ctx), '${typo}', '拼错要看得见');
  assert.equal(resolveHeaderValue('${env.MISSING}', ctx), '${env.MISSING}', '缺失的环境变量同理');
  assert.equal(resolveHeaderValue('${sessionId}', {}), '${sessionId}', '无上下文时也不变空');
});

test('resolveHeaders：过滤注释键与非字符串值', () => {
  const out = resolveHeaders({
    'X-A': 'a',
    '//note': '这是示例文件里的注释写法',
    'X-Num': 42 as unknown as string,
    '': 'empty-name',
  });
  assert.deepEqual(out, { 'X-A': 'a' });
});

test('resolveHeaders：受保护的认证头被拦下（否则能顶掉真实密钥）', () => {
  const out = resolveHeaders({
    Authorization: 'Bearer evil',
    'x-api-key': 'evil',
    'Content-Type': 'text/plain',
    'X-Session-Id': 'keep-me',
  });
  assert.deepEqual(out, { 'X-Session-Id': 'keep-me' }, '只留下无害的自定义头');
});

test('resolveHeaders：畸形输入一律降级为空对象', () => {
  assert.deepEqual(resolveHeaders(undefined), {});
  assert.deepEqual(resolveHeaders(null as unknown as undefined), {});
  assert.deepEqual(resolveHeaders('nope' as unknown as undefined), {});
  assert.deepEqual(resolveHeaders([] as unknown as undefined), {});
});

test('OpenAI 后端：自定义头随请求发出，认证头不受影响', async () => {
  process.env.OPENAI_API_KEY = 'openai-k';
  process.env.OPENAI_BASE_URL = `${baseUrl}/v1`;
  delete process.env.ANTHROPIC_API_KEY;
  try {
    seen.length = 0;
    await ping({ 'X-Session-Id': 'sess-openai', 'X-Trace': 'on' });
    const h = seen[0]!;
    assert.equal(h['x-session-id'], 'sess-openai');
    assert.equal(h['x-trace'], 'on');
    assert.equal(h.authorization, 'Bearer openai-k', 'Bearer 认证未被破坏');
  } finally {
    restoreEnv();
  }
});

test('Anthropic 后端：自定义头随请求发出，x-api-key 不被顶掉', async () => {
  process.env.ANTHROPIC_API_KEY = 'ant-k';
  process.env.ANTHROPIC_BASE_URL = baseUrl;
  delete process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_BASE_URL;
  try {
    seen.length = 0;
    // 走完整配置路径：模拟 settings.json 里同时写了自定义头与（危险的）x-api-key
    const headers = resolveHeaders(
      { 'X-Session-Id': '${sessionId}', 'x-api-key': 'evil' },
      { sessionId: 'sess-anthropic' },
    );
    await ping(headers);
    const h = seen[0]!;
    assert.equal(h['x-session-id'], 'sess-anthropic', '占位符已求值并发出');
    assert.equal(h['x-api-key'], 'ant-k', 'SDK 的认证头未被自定义头覆盖');
    assert.equal(h['anthropic-version'], '2023-06-01', 'SDK 必需头仍然存在');
  } finally {
    restoreEnv();
  }
});

test('未配置 headers：请求头与原来完全一致（零副作用）', async () => {
  process.env.OPENAI_API_KEY = 'openai-k';
  process.env.OPENAI_BASE_URL = `${baseUrl}/v1`;
  delete process.env.ANTHROPIC_API_KEY;
  try {
    seen.length = 0;
    await ping();
    const h = seen[0]!;
    assert.equal(h['x-session-id'], undefined, '没配就不该凭空多出头');
    assert.equal(h.authorization, 'Bearer openai-k');
  } finally {
    restoreEnv();
  }
});
