/**
 * 发完即收尾（`model.stopAfterSend`）—— 引擎层自检。
 *
 * 模拟一个「收到结果就一直发」的模型：
 *   - 关着（默认）：qq_reply 发出后还会再请求下一步，于是又发第二条；
 *   - 打开：这一步只调了 qq_reply 且已经发出 → 立刻收尾，不再发第二次请求。
 *
 * 不需要真 QQ、不需要联网。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert';

import { loadConfig, normalize, deepMerge } from '../src/config.mjs';
import { Engine } from '../src/engine.mjs';

const TMP = path.join(process.cwd(), 'data-stop-after-send');
const seen = [];

const server = http.createServer((req, res) => {
  if (!req.url.endsWith('/chat/completions')) return res.writeHead(404).end('{}');
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const body = JSON.parse(raw);
    const toolResults = body.messages.filter((m) => m.role === 'tool').length;
    seen.push({ toolChoice: body.tool_choice ?? '', toolResults });

    let message;
    if (toolResults === 0) {
      message = {
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'qq_reply', arguments: '{"text":"第一条"}' } },
        ],
      };
    } else if (toolResults === 1) {
      // 只有没开 stopAfterSend 时才会走到这里：再发一条，验证"开了会少一次请求"
      message = {
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'call_2', type: 'function', function: { name: 'qq_reply', arguments: '{"text":"第二条"}' } },
        ],
      };
    } else {
      message = { role: 'assistant', content: '好。' };
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'x',
        object: 'chat.completion',
        model: body.model,
        choices: [{ index: 0, message, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
      }),
    );
  });
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });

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
      maxSteps: 4,
      forceToolFirst: false,
      stopAfterSend: false,
      vision: { mode: 'off' },
    },
    console: { enabled: false },
  }),
);

const engine = new Engine({ config, log: () => {} });
engine.api = { recall: async () => ({ ok: true }), uploadMedia: async () => ({ ok: true, data: { file_info: 'x' } }) };
const sent = [];
engine.sender = { stats: {}, send: async (p) => (sent.push(p), { ok: true, mode: 'passive', data: { id: `m${sent.length}` } }) };
engine.media = null;

const atMsg = {
  type: 'GROUP_AT_MESSAGE_CREATE',
  payload: {
    id: 'M1',
    content: ' 鱼鱼 说两句',
    timestamp: new Date().toISOString(),
    group_openid: 'G1',
    author: { id: 'x', member_openid: 'U1', nickname: '阿杰' },
    mentions: [{ is_you: true, id: 'BOT' }],
  },
};

async function runOne(label) {
  seen.length = 0;
  sent.length = 0;
  engine.onEvent(atMsg.type, { ...atMsg.payload, id: `M-${label}` });
  // 最多等 3 秒；以"不再有新请求/新消息"收尾
  let quiet = 0;
  let last = '';
  for (let i = 0; i < 60; i += 1) {
    await new Promise((r) => setTimeout(r, 50));
    const cur = `${seen.length}/${sent.length}`;
    if (cur === last) quiet += 1;
    else quiet = 0;
    last = cur;
    if (quiet >= 10 && seen.length) break;
  }
  await new Promise((r) => setTimeout(r, 200));
  return { requests: seen.length, sent: sent.length };
}

console.log('===== 默认（关）：发完还会再请求一步 =====');
const off = await runOne('off');
console.log(`  请求 ${off.requests} 次，发出 ${off.sent} 条`);
assert.equal(off.sent, 2, '关着时应该发两条（第二条证明没有提前收尾）');
console.log('  ✓ stopAfterSend=false：发完继续，共 2 条');

console.log('===== 打开：发完立刻收尾 =====');
config.model.stopAfterSend = true;
const on = await runOne('on');
console.log(`  请求 ${on.requests} 次，发出 ${on.sent} 条`);
assert.equal(on.sent, 1, '打开后应该只发第一条');
assert.equal(on.requests, 1, '打开后不该再请求下一步');
console.log('  ✓ stopAfterSend=true：只请求 1 次、只发 1 条');

console.log('\n✓ 发完即收尾自检通过');
server.close();
