/**
 * 「上一轮保持沉默」提示的自检（不需要真 QQ、不需要联网）。
 *
 * 校验三件事：
 *  1. 第一轮模型一个字没发 → 引擎记下 lastSilent；
 *  2. 第二轮醒来时，提示词最前面出现【上一轮你保持了沉默】（只有这一行，不带解释）；
 *  3. 这个提示只用一次 —— 第三轮不再重复出现（否则每轮都念旧账）。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert';

import { loadConfig, normalize, deepMerge } from '../src/config.mjs';
import { Engine } from '../src/engine.mjs';

const TMP = path.join(process.cwd(), 'data-silent-hint');
const prompts = [];
/**
 * 让上游按 `speak` 决定说不说话。
 *
 * 关键：第 3 轮那个断言要求「第 2 轮真的说了话」，否则引擎会**再**记一条新的
 * 沉默提示，第三轮看到它完全正确 —— 那不是旧账重念，是新账。
 * 第一版自检没考虑到这点，第二轮也走 silence 分支，于是第三轮必然复现。
 */
let speak = false;

const server = http.createServer((req, res) => {
  if (!req.url.endsWith('/chat/completions')) return res.writeHead(404).end('{}');
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const body = JSON.parse(raw);
    const userMsgs = body.messages.filter((m) => m.role === 'user');
    prompts.push(String(userMsgs.at(-1)?.content ?? ''));
    /**
     * 判「这次是不是刚拿到工具结果」要看**最后一条消息**的角色。
     *
     * 不能用「历史里有没有 tool 消息」—— 第二轮的会话里已经带着上一轮的
     * tool 记录，那样第二轮第一次调用就会被误判成"工具结果回来了"，
     * 模型直接收尾不说话，自检看上去像产品 bug。
     */
    const hasToolResult = body.messages.at(-1)?.role === 'tool';
    let message;
    if (String(body.messages?.[0]?.content ?? '').includes('更早的长期纪要')) {
      message = { role: 'assistant', content: '- 之前聊过一些事。' };
    } else if (!hasToolResult) {
      // speak=false → 只调 qq_reply{silent:true}（跑完了但一句话没说）
      // speak=true  → 正常发言
      message = speak
        ? {
            role: 'assistant',
            content: '',
            tool_calls: [
              { id: 'c1', type: 'function', function: { name: 'qq_reply', arguments: '{"text":"嗯，在。"}' } },
            ],
          }
        : {
            role: 'assistant',
            content: '',
            tool_calls: [{ id: 'c1', type: 'function', function: { name: 'qq_reply', arguments: '{"silent":true}' } }],
          };
    } else {
      message = { role: 'assistant', content: '嗯。' };
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'x',
        object: 'chat.completion',
        model: body.model,
        choices: [{ index: 0, message, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 1, total_tokens: 6 },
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
      maxSteps: 3,
      forceToolFirst: true,
      vision: { mode: 'off' },
    },
    console: { enabled: false },
  }),
);

const engine = new Engine({ config, log: () => {} });
engine.api = { recall: async () => ({ ok: true }) };
const sent = [];
engine.sender = { stats: {}, send: async (p) => (sent.push(p), { ok: true, mode: 'passive', data: { id: 'x' } }) };
engine.media = null;

const mkMsg = (id) => ({
  type: 'GROUP_AT_MESSAGE_CREATE',
  payload: {
    id,
    content: ' 鱼鱼 你在吗',
    timestamp: new Date().toISOString(),
    group_openid: 'G1',
    author: { id: 'x', member_openid: 'U1', nickname: '阿杰' },
    mentions: [{ is_you: true, id: 'BOT' }],
  },
});

/**
 * 跑一轮，返回**这一轮**期间上游收到的 user 提示词。
 *
 * 两个坑都踩过，所以这里用「固定等满 + 记下标边界」：
 *  1. 不能每轮 `prompts.length = 0`：上一轮迟到的请求落进清空后的数组，
 *     就会串台（表现为「第三轮还在念旧账」，其实第三轮根本没收到）；
 *  2. 不能一见 `sent.length` 就 break：投递是异步的，同一轮的第二次
 *     请求（带工具结果的那次）往往在第一条消息发出之后才到。
 * 固定等满 1.5s 最笨但最稳 —— 假上游是本地即时返回，1.5s 足够跑完两次调用。
 */
const ROUND_WAIT_MS = 1500;
async function runOne(id) {
  const roundStart = prompts.length;
  sent.length = 0;
  engine.onEvent(mkMsg(id).type, mkMsg(id).payload);
  await new Promise((r) => setTimeout(r, ROUND_WAIT_MS));
  return prompts.slice(roundStart).filter(Boolean).join('\n\n');
}

console.log('===== 第 1 轮：模型沉默 =====');
const p1 = await runOne('M1');
assert.equal(sent.length, 0, '第一轮不该发出消息');
assert.ok(!p1.includes('上一轮你保持了沉默'), '第一轮开头不该有这个提示（之前没跑过）');
console.log('  ✓ 第一轮沉默，群里 0 条');

console.log('\n===== 第 2 轮：应该看到"上一轮没说话"，且这轮正常发言 =====');
speak = true;
const p2 = await runOne('M2');
assert.ok(p2.includes('上一轮你保持了沉默'), `第二轮应该带提示，实际：${p2.slice(0, 200)}`);
console.log('  ✓ 第二轮提示词里有【上一轮你保持了沉默】');
assert.ok(p2.indexOf('上一轮你保持了沉默') < p2.indexOf('【新消息'), '提示要在【新消息】之前');
console.log('  ✓ 位置在本轮新消息之前');
/**
 * 用户 m12223 要求只留这一句，不再附解释。
 *
 * 注意不能断言「整段只出现一次」：同一轮里模型会调两次上游（先 qq_reply、
 * 再带工具结果收尾），两次都带同一条 user 消息，本来就各出现一次。
 * 要守的是**每条提示词里**恰好一次、且没有长解释。
 */
const p2Prompts = p2.split('\n\n');
assert.ok(
  p2Prompts.every((t) => (t.match(/【上一轮你保持了沉默】/g)?.length ?? 0) <= 1),
  '每条提示词里最多出现一次',
);
assert.ok(!p2.includes('把要说的话写在了正文里'), '不再附带长篇解释');
console.log('  ✓ 只有一行标题，没有附带解释');
assert.ok(sent.length > 0, '第二轮真的发出去了');
console.log(`  ✓ 第二轮正常发出 ${sent.length} 条（所以下面第三轮不会有新账）`);

console.log('\n===== 第 3 轮：提示只用一次 =====');
const p3 = await runOne('M3');
assert.ok(!p3.includes('上一轮你保持了沉默'), '旧账不该每轮重复念');
console.log('  ✓ 不再重复出现（消费即清）');

/**
 * 过期不翻旧账：群里静了三天再有人说话时，那句提示讲的是三天前那个回合，
 * 模型会把它当刚发生的去纠结。直接在引擎里塞一条"一小时前"的旧提示验证。
 */
console.log('\n===== 过期提示不再出现 =====');
engine.lastSilent.set('group:G1', {
  at: Date.now() - 60 * 60_000,
  text: '【上一轮你保持了沉默】\n（一小时前的旧账）',
});
assert.equal(engine.takeLastSilent('group:G1'), '', '超过 30 分钟应当当作过期');
console.log('  ✓ 一小时前的提示被丢弃');
engine.lastSilent.set('group:G1', { at: Date.now() - 60_000, text: '【上一轮你保持了沉默】\n（一分钟前）' });
assert.ok(engine.takeLastSilent('group:G1').includes('一分钟前'), '一分钟前的不该被丢');
console.log('  ✓ 一分钟前的仍然保留');

server.close();
fs.rmSync(TMP, { recursive: true, force: true });
console.log('\n完成');
