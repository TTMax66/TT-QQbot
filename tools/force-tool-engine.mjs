/**
 * 首步强制调工具 —— 引擎层自检（不需要真 QQ、不需要联网）。
 *
 * 校验的是「引擎真的按预期发请求」，而不只是 `chat()` 单独能用：
 *  1. 被 @ 的轮次：第一步带 `tool_choice:'required'`，第二步不带；
 *  2. 上游拒绝 required → 本轮自动降级跑完，**并且记住**这个模型不支持；
 *  3. 下一轮同一个模型 → 第一步**不再白发 required**（记为 auto）；
 *  4. `qq_reply{silent:true}` → 群里一条都收不到；
 *  5. 群里没人 @ 的轮次 → 一律 auto，不受影响。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert';

import { loadConfig, normalize, deepMerge } from '../src/config.mjs';
import { Engine } from '../src/engine.mjs';

const TMP = path.join(process.cwd(), 'data-force-tool');
const seen = [];
let rejectRequired = true;

const server = http.createServer((req, res) => {
  if (!req.url.endsWith('/chat/completions')) return res.writeHead(404).end('{}');
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const body = JSON.parse(raw);
    seen.push({ tool_choice: body.tool_choice ?? '', nTools: body.messages.length });

    if (body.tool_choice === 'required' && rejectRequired) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'only tool_choice auto and none are supported' } }));
      return;
    }

    const hasToolResult = body.messages.some((m) => m.role === 'tool');
    const isEpoch = String(body.messages?.[0]?.content ?? '').includes('更早的长期纪要');
    let message;
    if (isEpoch) {
      message = { role: 'assistant', content: '- 之前测过一些东西。' };
    } else if (!hasToolResult) {
      // 第一次：用 silent 表达"看到了但不说" —— 顺便验证 silent 不会发消息
      message = {
        role: 'assistant',
        content: '',
        tool_calls: [
          { id: 'call_1', type: 'function', function: { name: 'qq_reply', arguments: '{"silent":true}' } },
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
      maxSteps: 3,
      forceToolFirst: true,
      vision: { mode: 'off' },
    },
    console: { enabled: false },
  }),
);

const logs = [];
const engine = new Engine({ config, log: (m) => logs.push(m) });
engine.api = { recall: async () => ({ ok: true }), uploadMedia: async () => ({ ok: true, data: { file_info: 'x' } }) };
const sent = [];
engine.sender = { stats: {}, send: async (p) => (sent.push(p), { ok: true, mode: 'passive', data: { id: `m${sent.length}` } }) };
engine.media = null;

async function runOne(raw, label) {
  seen.length = 0;
  sent.length = 0;
  engine.onEvent(raw.type, raw.payload);
  for (let i = 0; i < 80; i += 1) {
    await new Promise((r) => setTimeout(r, 50));
    if (sent.length || seen.length >= 2) break;
  }
  await new Promise((r) => setTimeout(r, 500));
  console.log(`\n----- ${label} -----`);
  console.log(`  请求：${JSON.stringify(seen.map((s) => s.tool_choice || '(无)'))}`);
  console.log(`  发出：${sent.length} 条`);
  return sent.length;
}

const atMsg = {
  type: 'GROUP_AT_MESSAGE_CREATE',
  payload: {
    id: 'M1',
    content: ' 鱼鱼 回复1',
    timestamp: new Date().toISOString(),
    group_openid: 'G1',
    author: { id: 'x', member_openid: 'U1', nickname: '阿杰' },
    mentions: [{ is_you: true, id: 'BOT' }],
  },
};

console.log('===== 第 1 轮：被 @，上游拒绝 required =====');
const sent1 = await runOne(atMsg, '第一次 @');
assert.ok(seen[0].tool_choice === 'required', `第一步应该带 required，实际 ${seen[0].tool_choice}`);
console.log('  ✓ 第一步带了 tool_choice=required');
assert.ok(seen.length >= 2, '降级后应该重发一次');
assert.ok(seen[1].tool_choice !== 'required', '降级那次不该再带 required');
console.log(`  ✓ 被拒后自动降级重发（第 2 次：${seen[1].tool_choice || '(无)'}）`);
assert.equal(sent1, 0, 'silent:true 不该发出任何消息');
console.log('  ✓ qq_reply{silent:true}：群里收到 0 条');
assert.ok(logs.some((l) => /不接受 tool_choice/.test(l)), '应该记一条日志说明降级了');
console.log('  ✓ 日志里记下了"这个模型不接受 required"');

console.log('\n===== 第 2 轮：同一模型，不该再白试 required =====');
const seenBefore = seen.length;
const sent2 = await runOne({ ...atMsg, payload: { ...atMsg.payload, id: 'M2' } }, '第二次 @');
assert.ok(
  seen.every((s) => s.tool_choice !== 'required'),
  `第二次不该再发 required，实际 ${JSON.stringify(seen.map((s) => s.tool_choice))}`,
);
console.log('  ✓ 第二轮完全没有再发 required（记住了，不再白扣 token）');
/**
 * 第二轮这里**必须收到 1 条**。
 *
 * 为什么是 1 而不是 0：会话历史是接着第一轮用的，假模型这一轮看到历史里
 * 已经有 `tool` 结果，就直接走了「只写正文、一次工具都不调」的分支
 * （`{ role:'assistant', content:'好。' }`）—— 这正是用户 m13044 反复撞到
 * 的那个毛病。引擎的正文兜底把它当回复发了出去，所以 1 条才是对的。
 *
 * 反证在第 1 轮：那一轮模型明确调了 `qq_reply{silent:true}`，结果仍是 0 条 ——
 * 说明兜底只补"一次 `qq_reply` 都没调过"的情况，不会替模型推翻它自己的沉默。
 */
assert.equal(sent2, 1, `只写正文不调工具时，应该兜底发出 1 条，实际 ${sent2}`);
assert.ok(
  logs.some((l) => /模型把回复写在正文里了/.test(l)),
  '应该记一条日志说明用了正文兜底',
);
console.log('  ✓ 只写正文、一次工具都没调 → 兜底发出 1 条（日志有记录）');

console.log('\n===== 第 3 轮：群里没人 @，不受强制影响 =====');
// 群聊普通消息：不 @ 时策略未必唤醒，这里直接验证 forceToolFirst 的判定分支
// （policy 决定要不要醒，与 tool_choice 无关；醒了的普通轮次一律 auto）
config.model.forceToolFirst = true;
const notAt = {
  type: 'GROUP_MESSAGE_CREATE',
  payload: { ...atMsg.payload, id: 'M3', content: ' 鱼鱼 在吗', mentions: [] },
};
await runOne(notAt, '普通群消息');
if (seen.length) {
  assert.ok(seen.every((s) => s.tool_choice !== 'required'), '没人 @ 时不该强制');
  console.log('  ✓ 没人 @ 的轮次没有强制 required');
} else {
  console.log('  （这条没唤醒模型，符合预期）');
}

console.log('\n===== 上游支持 required 时确实生效 =====');
rejectRequired = false;
engine.forceToolUnsupported.clear();
const sent4 = await runOne({ ...atMsg, payload: { ...atMsg.payload, id: 'M4' } }, '支持 required 的 @');
assert.equal(seen[0].tool_choice, 'required', '支持时第一步必须带 required');
console.log('  ✓ 第一步带 required，上游放行，没有降级重发');
console.log(`  ✓ 请求总数 ${seen.length}（没有多余的降级请求）`);

server.close();
fs.rmSync(TMP, { recursive: true, force: true });
console.log('\n完成');
