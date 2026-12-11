#!/usr/bin/env node
/**
 * `qq_reply{silent:true}` 之后**立刻结束本轮**，不再多请求一次模型。
 *
 * 用户 m12259 要的效果：
 *
 *   以前（多一次请求、多烧一次 token）：
 *     [12] tool  ← 好，这条不发。群里不会收到任何东西。
 *     [13] assistant →（保持沉默）
 *
 *   现在：
 *     [12] tool  ← 选择了沉默，不会发送任何消息
 *     （本轮结束，等新消息）
 *
 * 这个脚本数**上游被请求了几次**来证明这一点：沉默那一轮应当只有 2 次
 * （第一步强制调工具 + 拿到工具结果那次收尾由引擎直接省掉）。
 *
 * 注意：真机里第一步是 `qq_reply{silent:true}` 一次调用，第二步本来会再问
 * 一次模型"你还有话说吗"。现在跳过，所以是 1 次请求而不是 2 次。
 */
import assert from 'node:assert';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

import { loadConfig, normalize, deepMerge } from '../src/config.mjs';
import { Engine } from '../src/engine.mjs';

const TMP = path.join(process.cwd(), 'data-silent-stop');
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });

/** 上游收到的每次请求都戳一下，用来数次数。 */
const hits = [];

const server = http.createServer((req, res) => {
  if (!req.url.endsWith('/chat/completions')) return res.writeHead(404).end('{}');
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const body = JSON.parse(raw);
    const model = String(body.model ?? '');
    hits.push({
      model,
      lastRole: body.messages.at(-1)?.role,
      // 收尾那次请求会带一个 tool 结果；如果引擎没跳过，这里会看到它
      hasToolResult: body.messages.at(-1)?.role === 'tool',
    });
    // 无条件选择沉默：模拟"模型拿到了消息，但判断这会儿不该开口"
    const message = {
      role: 'assistant',
      content: '',
      tool_calls: [
        {
          id: `c${hits.length}`,
          type: 'function',
          function: { name: 'qq_reply', arguments: '{"silent":true}' },
        },
      ],
    };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'x',
        object: 'chat.completion',
        model: body.model,
        choices: [{ index: 0, message, finish_reason: 'tool_calls' }],
        usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
      }),
    );
  });
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

const loaded = loadConfig();
const config = normalize(
  deepMerge(loaded.config, {
    enabled: false,
    storageDir: TMP,
    timing: { groupDelaySec: 0, mentionDelaySec: 0, c2cDelaySec: 0 },
    model: {
      baseUrl: `http://127.0.0.1:${port}/v1`,
      apiKey: 'sk-test',
      model: 'test-model',
      stream: false,
      maxSteps: 6,
      forceToolFirst: true,
      vision: { mode: 'off' },
    },
    console: { enabled: false },
  }),
);

const logs = [];
const engine = new Engine({ config, log: (m) => logs.push(m) });
engine.api = { recall: async () => ({ ok: true }) };
const sent = [];
engine.sender = {
  stats: {},
  send: async (p) => {
    sent.push(p);
    return { ok: true, mode: 'passive', data: { id: 'x' } };
  },
};
engine.media = null;

const msg = {
  type: 'GROUP_AT_MESSAGE_CREATE',
  payload: {
    id: 'AT1',
    content: ' 鱼鱼 你在吗',
    timestamp: new Date().toISOString(),
    group_openid: 'G1',
    author: { id: 'x', member_openid: 'U1', nickname: '阿杰' },
    mentions: [{ is_you: true, id: 'BOT' }],
  },
};

engine.onEvent(msg.type, msg.payload);
await new Promise((r) => setTimeout(r, 2000));

console.log('===== 沉默即结束本轮 =====');
console.log(`  上游被请求 ${hits.length} 次：`, JSON.stringify(hits));
assert.equal(hits.length, 1, `选择沉默后应当只请求 1 次（收尾那次被跳过），实际 ${hits.length} 次`);
console.log('  ✓ 只请求 1 次，没有再问一次"你还有话说吗"');

assert.equal(sent.length, 0, '沉默不该往群里发东西');
console.log('  ✓ 群里 0 条');

assert.ok(
  logs.some((m) => m.includes('工具要求结束本轮')),
  `日志里应说明是工具要求结束：${logs.slice(-5).join(' | ')}`,
);
console.log('  ✓ 日志说明了是因为 silent 才结束');

console.log('\n===== 工具结果仍留在会话里 =====');
/**
 * 关键：跳过的是"再问一次模型"，不是"丢掉这一次的工具往返"。
 * 下一轮模型必须还能看到自己上一轮调了 silent、以及那句新文案。
 */
const key = 'group:G1';
const session = engine.sessions.get?.(key) ?? [...(engine.sessions.map?.values?.() ?? [])][0];
const hist = session?.messages ?? session?.history ?? [];
const dumped = JSON.stringify(hist);
assert.ok(dumped.includes('选择了沉默，不会发送任何消息'), '工具结果要留在历史里，下一轮才看得到');
assert.ok(!dumped.includes('好，这条不发'), '旧文案已下线');
console.log('  ✓ 历史里有「选择了沉默，不会发送任何消息」，旧文案已消失');

console.log('\n===== 下一轮正常接上 =====');
hits.length = 0;
engine.onEvent(msg.type, { ...msg.payload, id: 'AT2', content: ' 又来了' });
await new Promise((r) => setTimeout(r, 2000));
assert.ok(hits.length >= 1, '下一轮应当照常开始');
console.log(`  ✓ 下一轮正常开始（${hits.length} 次请求）`);

server.close();
fs.rmSync(TMP, { recursive: true, force: true });
console.log('\n完成');
