/**
 * system[1] 冻结自检（用户 m03632）。
 *
 *   node tools/freeze-check.mjs
 *
 * 要验证的四件事：
 *  1. 冻结开（默认）：同一会话里摘要变了，system[1] **一个字都不变**；
 *  2. 冻结开：换会话之后，新会话的 system[1] 才能看到新摘要；
 *  3. 冻结关：摘要一变，system[1] 当轮就跟上（回到老行为）；
 *  4. 冻结只动 system[1]，system[0] 与历史照旧。
 *
 * 用假模型服务真跑两轮、抓请求体里真正发出去的 system，而不是只看内存里的字段
 * —— 缓存断点看的是**请求字节**，内存里没变但请求里重发了等于没冻。
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

import { loadConfig, normalize, deepMerge } from '../src/config.mjs';
import { Engine } from '../src/engine.mjs';

const TMP = path.join(process.cwd(), 'data-freeze');
const checks = [];
const ok = (name, pass) => {
  checks.push({ name, pass });
  console.log(`  ${pass ? '✓' : '✗'} ${name}`);
};

let calls = 0;
const reqs = [];
const server = http.createServer((req, res) => {
  if (!req.url.endsWith('/chat/completions')) return res.writeHead(404).end('{}');
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const body = JSON.parse(raw);
    reqs.push(body);
    calls += 1;
    /**
     * 只看**最后一条**：这一轮开始时最后一条是 user（模型该调工具），
     * 工具结果回来之后最后一条变成 tool（模型该收尾）。
     * 用"历史里有没有 tool"判断是错的——第二轮开头历史里就有上一轮留下的 tool。
     */
    const hasTool = (body.messages[body.messages.length - 1]?.role ?? '') === 'tool';
    const message = hasTool
      ? { role: 'assistant', content: '好' }
      : {
          role: 'assistant',
          content: '',
          tool_calls: [
            { id: `c${calls}`, type: 'function', function: { name: 'qq_reply', arguments: JSON.stringify({ text: '嗯' }) } },
          ],
        };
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

/** 造引擎：每轮 = 2 次请求（第一次调工具、第二次收尾）。 */
async function makeEngine({ freeze }) {
  const dir = `${TMP}-${freeze ? 'on' : 'off'}`;
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(dir, { recursive: true });
  const loaded = loadConfig();
  const config = normalize(
    deepMerge(loaded.config, {
      enabled: false,
      storageDir: dir,
      session: { freezeContext: freeze },
      timing: { groupDelaySec: 0, mentionDelaySec: 0, c2cDelaySec: 0, coldFreshSec: 0 },
      model: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-test', model: 'test', stream: false, vision: { mode: 'off' } },
      console: { enabled: false },
    }),
  );
  const engine = new Engine({ config, log: () => {} });
  engine.api = { recall: async () => ({ ok: true }), uploadMedia: async () => ({ ok: true, data: { file_info: 'x' } }) };
  engine.sender = { stats: {}, send: async () => ({ ok: true, mode: 'passive', data: { id: 'm' } }) };
  engine.media = null;
  return engine;
}

const key = 'group:FREEZE';
let seq = 0;
const MSG = (text) => ({
  // 每条消息 id 必须唯一：引擎按 msgId 去重，重复 id 的第二轮会被直接丢掉（自检里踩过一次）
  id: `F${(seq += 1)}`,
  content: ` 鱼鱼 ${text}`,
  timestamp: new Date().toISOString(),
  group_openid: 'FREEZE',
  author: { id: 'x', member_openid: 'OPENID-F', nickname: '测试员' },
  mentions: [{ is_you: true, id: 'BOT' }],
});

/** 跑一轮并返回这一轮请求体里的 system[1]（第二个 system 消息的正文）。 */
async function turn(engine, text) {
  const before = calls;
  const n = reqs.length;
  engine.onEvent('GROUP_AT_MESSAGE_CREATE', MSG(text));
  for (let i = 0; i < 120; i += 1) {
    await new Promise((r) => setTimeout(r, 50));
    if (calls >= before + 2) break;
  }
  await new Promise((r) => setTimeout(r, 200));
  const body = reqs[n];
  const systems = (body?.messages ?? []).filter((m) => m.role === 'system');
  if (process.env.FREEZE_DEBUG) {
    console.log(`  [dbg] 请求 ${n}/${reqs.length}·${calls} sys0=${systems[0]?.content?.length} sys1=${systems[1]?.content?.length} 末条=${body?.messages?.at(-1)?.role}`);
  }
  return { sys0: systems[0]?.content ?? '', sys1: systems[1]?.content ?? '' };
}

console.log('\n===== 冻结开（默认）=====');
const on = await makeEngine({ freeze: true });
const t1 = await turn(on, '第一轮');
ok('第一轮 system[1] 有内容', t1.sys1.length > 0);
ok('第一轮 system[1] 带【会话】', t1.sys1.includes('【会话】'));

// 模拟"中途摘要更新 / 表情库增删"：直接把摘要写进去
on.summaries.set(key, { text: '- 冻结测试写进来的新摘要', cursor: 0, reason: 'test' });

const t2 = await turn(on, '第二轮');
ok('第二轮 system[1] 与第一轮**逐字节相同**', t2.sys1 === t1.sys1);
ok('第二轮 system[1] 里还看不到新摘要（这就是冻结的代价）', !t2.sys1.includes('冻结测试写进来的新摘要'));
ok('system[0] 两轮完全一致', t2.sys0 === t1.sys0);

// 换会话：新 Session 应该重新构建
const rotated = on.sessions.rotate(key);
ok('rotate 返回了新会话', Boolean(rotated?.fresh));
const t3 = await turn(on, '第三轮');
ok('换会话后 system[1] 变了', t3.sys1 !== t2.sys1);
ok('换会话后 system[1] 带上了新摘要', t3.sys1.includes('冻结测试写进来的新摘要'));

console.log('\n===== 冻结关（回到老行为）=====');
const off = await makeEngine({ freeze: false });
const u1 = await turn(off, '第一轮');
off.summaries.set(key, { text: '- 不冻结时立刻可见', cursor: 0, reason: 'test' });
const u2 = await turn(off, '第二轮');
ok('冻结关：摘要一变，下一轮 system[1] 就跟上', u2.sys1 !== u1.sys1 && u2.sys1.includes('不冻结时立刻可见'));

fs.rmSync(`${TMP}-on`, { recursive: true, force: true });
fs.rmSync(`${TMP}-off`, { recursive: true, force: true });
server.close();

const bad = checks.filter((c) => !c.pass);
console.log(`\n${bad.length ? `✗ ${bad.length} 项没通过` : 'system[1] 冻结自检全过'}\n`);
process.exit(bad.length ? 1 : 0);
