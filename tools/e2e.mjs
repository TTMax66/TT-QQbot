/**
 * 端到端联调：假装自己是 QQ + 假装自己是模型服务，把一整轮跑通。
 *
 *   node tools/e2e.mjs
 *
 * 它会：
 *  1. 起一个假的 OpenAI 兼容服务（第一轮返回 qq_reply 工具调用，第二轮返回普通文本收尾）；
 *  2. 造一条假的群 @ 消息，喂给引擎；
 *  3. 打印：发给模型的请求体、模型返回、工具调用、最终"发出去"的内容。
 *
 * 用来验证「提示词 → 模型 → 工具 → 投递」整条链路，不需要真的连 QQ，也不需要真的 key。
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

import { loadConfig, normalize, deepMerge, resolveDirs } from '../src/config.mjs';
import { Engine } from '../src/engine.mjs';
import { buildSystemContext } from '../src/prompt.mjs';

const TMP = path.join(process.cwd(), 'data-e2e');

// —— 假模型服务 ——
let callCount = 0;
const seenRequests = [];

const server = http.createServer((req, res) => {
  if (!req.url.endsWith('/chat/completions')) {
    res.writeHead(404).end('{}');
    return;
  }
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const body = JSON.parse(raw);
    seenRequests.push(body);
    callCount += 1;

    const hasToolResult = body.messages.some((m) => m.role === 'tool');
    // 「更早的纪要」的合并请求：system 里有 EPOCH_SYSTEM 的标志句
    const isEpoch = String(body.messages?.[0]?.content ?? '').includes('更早的长期纪要');
    let message;
    if (isEpoch) {
      message = { role: 'assistant', content: '- 很久以前测过文件发送和联网。' };
    } else if (!hasToolResult) {
      // 第一次：调工具说话
      message = {
        role: 'assistant',
        content: '',
        tool_calls: [
          {
            id: 'call_1',
            type: 'function',
            function: { name: 'qq_reply', arguments: JSON.stringify({ text: '在的\n\n怎么了' }) },
          },
        ],
      };
    } else {
      // 第二次：收尾
      message = { role: 'assistant', content: '说完了。' };
    }

    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'chatcmpl-test',
        object: 'chat.completion',
        model: body.model,
        choices: [{ index: 0, message, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1234, completion_tokens: 56, total_tokens: 1290, prompt_cache_hit_tokens: 1000 },
      }),
    );
  });
});

await new Promise((r) => server.listen(0, '127.0.0.1', r));
const port = server.address().port;

// —— 造一个干净的引擎 ——
fs.rmSync(TMP, { recursive: true, force: true });
/**
 * 必须先建目录再交给 `resolvePortableDir()`：
 * 它对「绝对路径但不存在」的 storageDir 会判定"这台机器上没这个目录"，回退到真 `data/`。
 * 结果就是跑一次 e2e 往用户真实数据里塞 7 个文件（logs/memory/sessions…），
 * 打包发给别人之前跑自检会把测试数据一起带出去。这里先 mkdir 锁死路径。
 */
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
      vision: { mode: 'off' },
    },
    console: { enabled: false, traceEnabled: true },
  }),
);

const logs = [];
const engine = new Engine({ config, log: (m) => logs.push(m) });

// 种一个人物档案：验证「发言人档案会不会进提示词」（真机上这块没进去过，模型不认识人）
engine.memory.touchPerson('OPENID-A', { name: '阿杰', groupOpenid: 'TESTGROUP', role: 'owner' });
engine.memory.addPersonFact('OPENID-A', '喜欢猫');

// 桩：不发真 QQ
const sent = [];
engine.api = {
  recall: async () => ({ ok: true }),
  uploadMedia: async () => ({ ok: true, data: { file_info: 'x' } }),
};
engine.sender = {
  stats: {},
  send: async (payload) => {
    sent.push(payload);
    return { ok: true, mode: 'passive', data: { id: `msg${sent.length}` } };
  },
};

// 桩：媒体不下载
engine.media = null;

const key = 'group:TESTGROUP';
const raw = {
  id: 'MSG-1',
  content: ' 鱼鱼 在吗',
  timestamp: new Date().toISOString(),
  group_openid: 'TESTGROUP',
  author: { id: 'x', member_openid: 'OPENID-A', nickname: '阿杰' },
  mentions: [{ is_you: true, id: 'BOT' }],
};

console.log('\n===== 开始一轮 =====');
engine.onEvent('GROUP_AT_MESSAGE_CREATE', raw);

// 等回合跑完
/**
 * 等的是**这一轮跑完**，不是"第一条消息发出去"。
 *
 * `qq_reply` 现在是调用即发（用户 m07462）：第一次请求返回工具调用后，
 * 消息立刻就在 `sent` 里了，但模型还有第二次收尾请求没发出。以前按
 * `sent.length` 提前 break，`seenRequests[1]` 也就永远拿不到。
 */
for (let i = 0; i < 100; i += 1) {
  await new Promise((r) => setTimeout(r, 100));
  if (sent.length && callCount >= 2) break;
}
await new Promise((r) => setTimeout(r, 600));

console.log(`\n模型被调用 ${callCount} 次`);
console.log(`发出去 ${sent.length} 条：`);
for (const s of sent) console.log(`  → ${JSON.stringify(s.text)}  (markdown=${s.markdown})`);

console.log('\n===== 第 1 次请求的 messages =====');
for (const [i, m] of (seenRequests[0]?.messages ?? []).entries()) {
  const c = typeof m.content === 'string' ? m.content : JSON.stringify(m.content);
  console.log(`\n--- [${i}] ${m.role} (${c.length} 字) ---`);
  console.log(c.length > 1200 ? `${c.slice(0, 1200)}\n…（截断）` : c);
}

console.log('\n===== 第 2 次请求新增的 messages =====');
const n1 = seenRequests[0]?.messages?.length ?? 0;
for (const m of (seenRequests[1]?.messages ?? []).slice(n1)) {
  console.log(`  [${m.role}] ${String(m.content ?? '').slice(0, 200)}`);
}

console.log('\n===== 工具调用记录 =====');
for (const t of engine.tracer.listTurns({ limit: 5 })) {
  console.log(`turn ${t.turnId} key=${t.key} reason=${t.reason}`);
  for (const tool of t.tools ?? []) {
    console.log(`  ${tool.name}(${JSON.stringify(tool.args)}) → ${String(tool.result).slice(0, 160)}`);
  }
  for (const n of t.notes ?? []) console.log(`  note: ${n.text}`);
}

console.log('\n===== 上下文注入自检 =====');
const firstPrompt = String(seenRequests[0]?.messages?.find((m) => m.role === 'user')?.content ?? '');
const checks = [
  ['人物档案', '这几条消息里的人'],
  ['人物事实', '喜欢猫'],
  ['新消息块', '【新消息'],
];
let bad = 0;
for (const [label, needle] of checks) {
  const ok = firstPrompt.includes(needle);
  if (!ok) bad += 1;
  console.log(`  ${ok ? '✓' : '✗'} ${label}`);
}

/**
 * 调用即发（用户 m07462）：工具回执要是"已发出"，不能还是"已排队/轮末发出"。
 * `sent` 在第一次模型请求返回工具调用时就已经有货了，这也是"即时"的证据。
 */
{
  const replyRec = (engine.tracer.listTurns({ limit: 5 }) ?? [])
    .flatMap((t) => t.tools ?? [])
    .find((t) => t.name === 'qq_reply');
  const result = String(replyRec?.result ?? '');
  const ok = result.includes('已发出') && !result.includes('本轮模型结束后');
  if (!ok) bad += 1;
  console.log(`  ${ok ? '✓' : '✗'} qq_reply 回执是"已发出"（调用即发） → ${result.slice(0, 80)}`);
  const early = sent.length >= 2;
  if (!early) bad += 1;
  console.log(`  ${early ? '✓' : '✗'} 消息在回合结束前就发出去了（第一跳工具调用后 ${sent.length} 条）`);
}

// —— 缓存前缀稳定性自检 ——
// DeepSeek 的前缀缓存要求：两次请求从第 1 个 token 开始逐字节相同，直到某处才允许不同。
// 所以「上一轮的 messages」必须是「这一轮 messages」的严格前缀。
console.log('\n===== 缓存前缀自检 =====');
function prefixOk(prev, next) {
  if (!prev || !next) return { ok: false, why: '请求次数不足' };
  if (prev.length > next.length) return { ok: false, why: '这一轮比上一轮还短' };
  for (let i = 0; i < prev.length; i += 1) {
    const a = JSON.stringify(prev[i]);
    const b = JSON.stringify(next[i]);
    if (a !== b) return { ok: false, why: `第 ${i} 条（${prev[i].role}）变了`, a, b };
  }
  return { ok: true, kept: prev.length, added: next.length - prev.length };
}
const a = seenRequests[0]?.messages;
const b = seenRequests[1]?.messages;
const r = prefixOk(a, b);
if (r.ok) {
  console.log(`  ✓ 第 2 次请求完整复用了第 1 次的 ${r.kept} 条消息，只追加了 ${r.added} 条`);
} else {
  bad += 1;
  console.log(`  ✗ 前缀断了：${r.why}`);
  if (r.a) console.log(`    上一轮：${r.a.slice(0, 300)}`);
  if (r.b) console.log(`    这一轮：${r.b.slice(0, 300)}`);
}
console.log(`  工具定义 ${seenRequests[0]?.tools?.length ?? 0} 个｜system 段 ${a?.filter((m) => m.role === 'system').length ?? 0} 条`);

// —— 插话不丢自检 ——
/**
 * 回合还在跑的时候又来了新消息，以前是「记一条 note 然后 return」——
 * 消息已经从 pending 里删掉了，既没进正在跑的回合，也没回队列，直接蒸发。
 * 这里直接把会话置成 busy 再灌一条消息，验证它进了 steerQueue 并能被取出来。
 */
console.log('\n===== 插话自检 =====');
/**
 * 这里必须**显式**开关 `steer`，不能依赖配置文件里的值。
 *
 * 真机配置里 `steer` 现在是 `false`（"别打断正在跑的这一轮"），
 * 直接跑会让"能拼成插话文字"这条断言永远失败 —— 那不是代码坏了，
 * 是测试在用一个不该假定的配置值。两段分别把开关拨到两边再验。
 */
const steerSession = engine.sessions.ensure({ key, scene: 'group', targetId: 'TESTGROUP' });
steerSession.busy = true;
engine.pending.delete(key);
const savedSteer = engine.config.steer;
engine.config.steer = true;
const steerMsg = {
  msgId: 'MSG-STEER-1',
  ts: Date.now(),
  scene: 'group',
  targetId: 'TESTGROUP',
  senderOpenid: 'OPENID-B',
  senderName: '小李',
  text: '等等，我补一句',
  atMe: false,
  attachments: [],
  blocks: [],
};
engine.scheduleTurn(key, steerMsg, { reason: '插话自检' });
await new Promise((res) => setTimeout(res, 60));
const steerChecks = [
  ['插话进了会话的插话队列', (steerSession.steerQueue ?? []).length === 1],
  ['pending 里没有残留', !engine.pending.has(key)],
];
const steerText = engine.drainSteer(steerSession, { key, turnId: 't-steer' });
steerChecks.push(['能拼成一段插话文字', steerText.includes('补一句') && steerText.includes('【插话】')]);
steerChecks.push(['取走之后队列空了', (steerSession.steerQueue ?? []).length === 0]);
// steer=false 时不能并进去，但也不能丢：drainSteer 应返回空、消息留在队列里等下一轮
steerSession.steerQueue = [{ ...steerMsg, msgId: 'MSG-STEER-2' }];
engine.config.steer = false;
const offText = engine.drainSteer(steerSession, { key, turnId: 't-steer' });
engine.config.steer = savedSteer;
steerChecks.push(['steer=false 时不并进当前回合', offText === '']);
steerChecks.push(['steer=false 时消息还在队列里（没丢）', (steerSession.steerQueue ?? []).length === 1]);
steerSession.steerQueue = [];
steerSession.busy = false;
for (const [label, ok] of steerChecks) {
  if (!ok) bad += 1;
  console.log(`  ${ok ? '✓' : '✗'} ${label}`);
}

// —— 摘要失败不能推进游标自检 ——
/**
 * 旧代码不查 `r.ok`，模型挂了也是 `parsed.text` 为空 → 走"没有要点"分支 →
 * 照样 `summaries.touch({cursor: lastTs})`。游标一推进，这段对话就永久不会再被摘要。
 * 这里把 baseUrl 指到一个没人监听的端口，逼它失败，然后看游标有没有动。
 */
console.log('\n===== 摘要失败自检 =====');
const cursorBefore = engine.summaries.get(key)?.cursor ?? 0;
const savedBase = engine.config.model.baseUrl;
engine.config.model.baseUrl = 'http://127.0.0.1:1/v1';
let sumFail = null;
try {
  sumFail = await engine.runSummary(key, { reason: '自检', force: true });
} catch (err) {
  sumFail = { ok: false, note: String(err?.message ?? err) };
} finally {
  engine.config.model.baseUrl = savedBase;
}
const cursorAfter = engine.summaries.get(key)?.cursor ?? 0;
const sumChecks = [
  ['摘要失败时报 ok:false', sumFail?.ok === false],
  ['失败后游标没动（这段下次还会再压）', cursorAfter === cursorBefore],
];
for (const [label, ok] of sumChecks) {
  if (!ok) bad += 1;
  console.log(`  ${ok ? '✓' : '✗'} ${label}`);
}
console.log(`  游标 ${cursorBefore} → ${cursorAfter}`);

// —— 「更早的纪要」（摘要的摘要）自检 ——
/**
 * 四种记忆层：回顾 → 长期摘要 → 更早的纪要。最后一层承载"180 条之外还聊过什么"，
 * 一旦存进去没读出来、或者没进 system，模型就永远只知道最近一卷。
 *
 * 这里不依赖真模型：直接往 store 里种 4 卷老摘要，调 `runEpoch`，
 * 假模型对 epoch system 有专门的回复（见上方 server）。
 */
console.log('\n===== 更早的纪要自检 =====');
const epochKey = key;
// 轮末的摘要/纪要是异步触发的（`void runEpoch()`），先让它跑完，再自己种数据，
// 否则它可能先一步把刚种下的 4 卷收走，这里就变成"还不用压"。
await new Promise((r) => setTimeout(r, 150));
engine.summaries.epochs.clear();
engine.summaries.volumes.set(
  epochKey,
  [1, 2, 3, 4].map((i) => ({
    idx: i,
    text: `第 ${i} 卷：测过文件发送和联网。`,
    chars: 20,
    from: i * 1000,
    cursor: i * 10,
    at: Date.now() - (5 - i) * 60000,
    turns: 12,
    reason: '自检',
    deprecated: false,
  })),
);
// 自检不跟着线上配置走：固定「4 卷一批」，正好把上面种的 4 卷压成一段
engine.config.summary.epochEvery = 4;
const epochRun = await engine.runEpoch(epochKey, { reason: '自检' });const epochsNow = engine.summaries.epochsOf(epochKey);
const sysBody = String(
  buildSystemContext({
    key: epochKey,
    scene: 'group',
    botName: '鱼鱼',
    summaries: engine.summaries,
    memes: engine.memes,
    config: engine.config,
    memory: engine.memory,
    groupOpenid: 'TESTGROUP',
  }) ?? '',
);
const epochChecks = [
  ['4 卷能压成 1 段更早的纪要', epochRun.ok === true && epochsNow.length === 1],
  ['纪要记下了它覆盖的卷', JSON.stringify(epochsNow[0]?.volumes ?? []) === '[1,2,3,4]'],
  ['system[1] 带【更早的纪要】', sysBody.includes('【更早的纪要】')],
  ['【更早的纪要】排在【长期摘要】前面（还没有长期摘要时也算过）', sysBody.indexOf('【更早的纪要】') >= 0 && (sysBody.indexOf('【长期摘要】') < 0 || sysBody.indexOf('【更早的纪要】') < sysBody.indexOf('【长期摘要】'))],
];
for (const [label, ok] of epochChecks) {
  if (!ok) bad += 1;
  console.log(`  ${ok ? '✓' : '✗'} ${label}`);
}

// —— 「图只在这一轮有效」自检 ——
/**
 * `qq_see` 的图是靠**一条临时 user 消息**塞给模型的（工具结果只能是纯文本，
 * 放不下图）。这条消息必须在本轮结束时摘掉，否则下一轮会把整张 base64
 * 再发一遍——既多花钱又多传流量，用户明确要求"图只有本轮有效"。
 *
 * 这里不真去调模型，直接验 `Session` 的记账行为：
 * 摘掉之后历史长度回到原来、内容一个字节没变、临时集合清空。
 */
console.log('\n===== 看图只在当轮有效 =====');
const ephSession = engine.sessions.ensure({ key, scene: 'group', targetId: 'TESTGROUP' });
const historyBefore = JSON.stringify(ephSession.messages);
const lenBefore = ephSession.messages.length;
const ephMsg = ephSession.pushEphemeral({
  role: 'user',
  content: [
    { type: 'text', text: '（这是你刚要求看的图）' },
    { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
  ],
});
const withEph = ephSession.messages.length;
const dropped = ephSession.dropEphemeral();
const ephChecks = [
  ['临时图消息真的进了历史', withEph === lenBefore + 1],
  ['dropEphemeral 摘掉 1 条', dropped === 1],
  ['摘掉之后历史回到原样（前面一个字节没动）', JSON.stringify(ephSession.messages) === historyBefore],
  ['临时集合已清空', ephSession.ephemeral.size === 0],
  ['摘掉的是那条带图的', !ephSession.messages.includes(ephMsg)],
];
for (const [label, ok] of ephChecks) {
  if (!ok) bad += 1;
  console.log(`  ${ok ? '✓' : '✗'} ${label}`);
}

console.log('\n===== 跨轮收起原图（direct 鉴图）=====');
/**
 * 用户要求：**图只有收到它的那一轮能看到**，跨轮之后只留文字。
 *
 * `direct` 模式把图塞进普通 user 消息（多模态数组），那条消息不会像
 * `ephemeral` 那样整条摘掉，所以引擎在轮末要调 `session.stripImages()`
 * 把 `image_url` 换成一行占位。这里跑真的一轮验证：
 *   · 轮内请求里**有** image_url（当前轮能看原图）；
 *   · 轮末历史里**没有** image_url（跨轮不再传原图），正文原样保留。
 */
{
  const reqBefore = seenRequests.length;
  ephSession.push({
    role: 'user',
    content: [
      { type: 'text', text: '【图片编号】abcdef1234567890：阿杰 发的' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } },
    ],
  });
  engine.onEvent('GROUP_AT_MESSAGE_CREATE', { ...raw, id: 'MSG-DIRECT', content: ' 鱼鱼 再看一眼' });
  for (let i = 0; i < 60; i += 1) {
    await new Promise((r) => setTimeout(r, 100));
    if (logs.some((l) => l.includes('张历史原图'))) break;
  }
  const inTurnSawImage = seenRequests
    .slice(reqBefore)
    .some((r) => r.messages?.some((m) => Array.isArray(m.content) && JSON.stringify(m.content).includes('image_url')));
  const historyText = JSON.stringify(ephSession.messages);
  const dirChecks = [
    ['轮内请求里带着原图（当前轮能看）', inTurnSawImage],
    ['轮末历史里没有 image_url（跨轮不再传原图）', !historyText.includes('image_url')],
    ['收起原图后正文还在（【图片编号】没被删）', historyText.includes('【图片编号】abcdef1234567890')],
    ['收起原图后留了提示行', historyText.includes('原图已收起')],
  ];
  for (const [label, ok] of dirChecks) {
    if (!ok) bad += 1;
    console.log(`  ${ok ? '✓' : '✗'} ${label}`);
  }
}

console.log('\n===== 日志 =====');
for (const l of logs) console.log('  ' + l);

server.close();
/**
 * 跑完把临时数据目录也删掉。只在开头清、结尾不清的话，每跑一次就留一份
 * `data-e2e/`（里面还有 logs/media/trace），几次之后自己都分不清哪个是哪个。
 */
try {
  fs.rmSync(TMP, { recursive: true, force: true });
} catch {
  /* 删不掉不影响结论 */
}
if (bad) {
  console.log(`\n失败：${bad} 项断言没过\n`);
  // 以前这里恒 exit(0)，脚本永远"成功"
  process.exit(1);
}
console.log('\n完成\n');
process.exit(0);
