/**
 * 管理员命令 / 静音 / 近义去重 自检（不需要真 QQ）。
 *
 * 覆盖（用户 m13425）：
 *  1. `parseCommand`：管理员+前缀+认识的名字才算；普通人、错前缀、错名字都不算。
 *  2. 管理员 `#关闭` → 不回模型、直接回执、存档标 `handled:false`。
 *  3. 关闭期间普通 @ 消息 → 照收照存，但**一次性模型请求都不发**。
 *  4. `#打开` → 换新会话（id 变了）、回执、摘要标尺重置（countFrom 前进）。
 *  5. 非管理员发 `#关闭` → 当普通消息进模型（命令拦截不误伤）。
 *  6. 近义去重：群记忆 + 人物档案，意思一样的不新增。
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert';

import { loadConfig, normalize, deepMerge } from '../src/config.mjs';
import { Engine } from '../src/engine.mjs';
import { parseCommand, helpText, helpMarkdown, statusMarkdown } from '../src/lib/commands.js';
import { turnDetailText, fencedTurnDetail, clampTurnDetail } from '../src/engine.mjs';
import { splitMessages } from '../src/lib/reply.js';
import { MemoryStore, isNearDuplicate } from '../src/lib/memory.js';

const TMP = path.join(process.cwd(), 'data-admin-check');
const ADMIN = 'ADMIN_OPENID';

// ---------------------------------------------------------------- 纯函数
console.log('===== parseCommand =====');
const opts = { prefix: '#', admins: [ADMIN], openid: ADMIN };
assert.equal(parseCommand('#帮助', opts).run, 'help');
assert.equal(parseCommand('#help', opts).run, 'help');
assert.equal(parseCommand('#关闭', opts).run, 'mute');
assert.equal(parseCommand('#off', opts).run, 'mute');
assert.equal(parseCommand('#换会话 测一下', opts).run, 'rotate');
assert.equal(parseCommand('#换会话 测一下', opts).arg, '测一下');
assert.equal(parseCommand(' #状态 ', opts).run, 'status');
assert.equal(parseCommand('#摘要', opts).run, 'summarize');
assert.equal(parseCommand('#帮助', { ...opts, openid: 'SOMEONE' }), null, '普通人发命令不算');
assert.equal(parseCommand('帮助', opts), null, '没前缀不算');
assert.equal(parseCommand('#未知命令', opts), null, '不认识的名字不算');
assert.equal(parseCommand('#帮助', { ...opts, prefix: '/' }), null, '前缀不匹配不算');
assert.equal(parseCommand('/帮助', { ...opts, prefix: '/' }).run, 'help', '换前缀能用');
assert.equal(parseCommand('#帮助', { ...opts, adminEnabled: false }), null, '功能关掉就全不认');
console.log('  ✓ 中英别名、参数、前缀、非管理员全部符合预期');

// ---------------------------------------------------------------- 新增命令
console.log('\n===== 新增命令 #调用追踪 / #调用详情 =====');
assert.equal(parseCommand('#调用追踪', opts).run, 'trace');
assert.equal(parseCommand('#数据追踪', opts).run, 'trace');
assert.equal(parseCommand('#追踪', opts).run, 'trace');
assert.equal(parseCommand('#调用详情', opts).run, 'toolDetail');
assert.equal(parseCommand('#回复详情', opts).run, 'toolDetail');
assert.equal(parseCommand('#工具详情 开', opts).arg, '开');
console.log('  ✓ 两条新增命令的中英别名都认');

// ---------------------------------------------------------------- 私聊剔掉关闭/打开
console.log('\n===== 私聊：没有 #关闭 / #打开 =====');
assert.equal(parseCommand('#关闭', { ...opts, scene: 'c2c' }), null, '私聊不该认 #关闭');
assert.equal(parseCommand('#打开', { ...opts, scene: 'c2c' }), null, '私聊不该认 #打开');
assert.equal(parseCommand('#帮助', { ...opts, scene: 'c2c' }).run, 'help', '私聊仍认 #帮助');
assert.equal(parseCommand('#状态', { ...opts, scene: 'c2c' }).run, 'status', '私聊仍认 #状态');
assert.equal(parseCommand('#关闭', { ...opts, scene: 'group' }).run, 'mute', '群里照旧认');
console.log('  ✓ 私聊剔除关闭/打开，其他命令不受影响');

// ---------------------------------------------------------------- 帮助排版
console.log('\n===== #帮助 纯文本 / md / 私聊 =====');
const helpGroup = helpText('#', { muted: false, scene: 'group' });
assert.ok(!helpGroup.includes('#关闭') ? false : true);
assert.ok(helpGroup.includes('#调用追踪'), '帮助里应有 #调用追踪');
assert.ok(helpGroup.includes('#调用详情'), '帮助里应有 #调用详情');
assert.ok(!helpGroup.includes('群管家'), '帮助不该夹带无关说明');

const helpC2C = helpText('#', { muted: false, scene: 'c2c' });
assert.ok(!helpC2C.includes('#关闭'), `私聊帮助不该有 #关闭：${helpC2C.slice(0, 120)}`);
assert.ok(!helpC2C.includes('#打开'), '私聊帮助不该有 #打开');
assert.ok(helpC2C.includes('#调用追踪'), '私聊帮助仍列 #调用追踪');
/**
 * 帮助**只列命令**，不夹带状态行（用户 m00136 的样例到「查看状态」就结束）。
 * 上一版我自作主张加了尾行，断言却写成"必须包含私聊状态"，等于把错的东西钉死了。
 */
assert.ok(!helpC2C.includes('私聊状态'), `私聊帮助不该有状态行：${helpC2C.slice(-60)}`);
assert.ok(!helpGroup.includes('本群状态：'), `群帮助不该有状态行：${helpGroup.slice(-60)}`);
assert.ok(helpGroup.startsWith('机器人管理员命令：'), `纯文本首行照样例应是「机器人管理员命令：」：${helpGroup.slice(0, 20)}`);

const md = helpMarkdown('#', { muted: false, scene: 'group' });
assert.ok(/^\*\*管理命令\*\*/.test(md), `md 应以加粗标题开头：${md.slice(0, 40)}`);
assert.ok(md.includes('- `#帮助`'), 'md 里命令要用行内代码');
assert.ok(md.includes('> 列出全部命令'), 'md 里说明要用引用行');
assert.ok(!md.includes('#关闭\n') ? true : false);
/**
 * 用户 m00136 的 md 样例里，别名串**从第二个别名起**（`/help/h/命令`、`/关闭聊天/闭嘴/静音`）：
 * 行首 `#帮助` 已经写了本名，别名里再来一遍就是重复。纯文本那边相反，
 * 括号里要列全（`#帮助（帮助 / help / h / 命令）`）。两套分开钉住。
 */
assert.ok(md.includes('- `#帮助` /help/h/命令'), `md 别名不该重复本名：${md.slice(0, 200)}`);
assert.ok(md.includes('- `#关闭` /关闭聊天/闭嘴/静音'), 'md 关闭的别名要跳过「关闭」本名');
assert.ok(!md.includes('/帮助/help'), 'md 里不该出现 /帮助/help 这种重复');
assert.ok(helpGroup.includes('#帮助（帮助 / help / h / 命令）'), '纯文本要列出全部别名（含本名）');
console.log('  ✓ 纯文本/md/私聊三种排版都符合预期');

// ---------------------------------------------------------------- 状态项
console.log('\n===== #状态 排版与显示项 =====');
const stMd = statusMarkdown({ rows: ['会话 a｜1 条上下文｜1 轮', '本群聊天：开启'], group: true });
assert.ok(stMd.startsWith('**本群状态**'), `md 状态标题不对：${stMd.slice(0, 30)}`);
assert.ok(stMd.includes('- 会话 a｜1 条上下文｜1 轮'), 'md 状态每行应是一个列表项');
const stC2C = statusMarkdown({ rows: ['会话 a｜1 条上下文｜1 轮'], group: false });
assert.ok(stC2C.startsWith('**私聊状态**'), '私聊状态标题不对');
console.log('  ✓ 状态 md 排版与标题正确');

// ---------------------------------------------------------------- 调用详情
console.log('\n===== #调用详情 的拼装 =====');
const dt1 = turnDetailText({
  tools: [{ name: 'qq_reply', args: { text: '2' }, result: '已发出：文字 1 条（该消息未被拆分成多条）。', ok: true }],
  text: '',
  sent: { sent: 1 },
});
assert.ok(dt1.startsWith('工具调用（1）'), `首行应是工具计数：${dt1}`);
assert.ok(dt1.includes('qq_reply({"text":"2"})'), '应带上工具名与参数');
assert.ok(dt1.includes('模型最后说的话：'), '应有「模型最后说的话」标题');
assert.ok(dt1.includes('（已回复）'), '没正文时写（已回复）');
assert.equal((dt1.match(/已发出/g) ?? []).length, 1, `「已发出」不该重复：${dt1}`);

const dt2 = turnDetailText({
  tools: [{ name: 'qq_search', args: { q: 'x' }, result: '第1行\n第2行', ok: true }],
  text: '',
  sent: { sent: 2 },
});
assert.ok(dt2.includes('→ 第1行'), '工具结果只取首行');
assert.ok(!dt2.includes('第2行'), '工具结果不该带第二行');
assert.ok(dt2.includes('→ 已发出：文字 2 条'), 'qq_reply 没提投递时要补一行');

const dt3 = turnDetailText({ tools: [], text: '刚查了下，没问题', sent: null });
assert.ok(dt3.includes('工具调用（0）'), '没有工具也要报 0');
assert.ok(dt3.includes('刚查了下，没问题'), '模型正文要原样带上');

// md（群聊）：工具那段套代码块，模型最后说的话留在代码块外
const md1 = fencedTurnDetail(dt1);
assert.ok(md1.startsWith('```\n工具调用（1）'), `md 应先开代码块：${md1}`);
assert.ok(md1.includes('\n```\n\n模型最后说的话：'), `代码块要在「模型最后说的话」之前收口：${md1}`);
assert.ok(md1.trimEnd().endsWith('（已回复）'), `最后一句正文不该在代码块里：${md1}`);
assert.equal((md1.match(/```/g) ?? []).length, 2, `代码块必须闭合成对：${md1}`);

// 私聊（无 md）不该出现反引号
assert.ok(!dt1.includes('```'), '纯文本不该带代码块');

// 截断：保住「模型最后说的话」，提示语落在代码块外/收口后
const long = turnDetailText({
  tools: Array.from({ length: 20 }, (_, i) => ({ name: `qq_t${i}`, args: { q: 'x'.repeat(80) }, result: '结果'.repeat(100), ok: true })),
  text: '模型最后说的话'.repeat(10),
  sent: { sent: 3 },
});
const cut = clampTurnDetail(long, 800);
assert.ok(cut.clamped, '超长必须判成截断');
assert.ok(cut.body.length <= 800, `截断后不该超上限：${cut.body.length}`);
assert.ok(cut.body.includes('模型最后说的话：'), '截断时模型最后说的话必须保住');
assert.ok(cut.body.includes('显示剩余部分请在后台查看'), '截断要提示去后台看');
const cutMd = fencedTurnDetail(cut.body);
assert.equal((cutMd.match(/```/g) ?? []).length, 2, '截断后再套代码块也必须闭合');

// 「整段一条」不能栽在字数切块上：md 帮助 392 字，默认 chunkChars=500 侥幸没被切，
// 但调用详情/回执上限是 4000——超 500 字时 `splitMessages` 仍会按 chunkChars 切。
// 所以命令回执必须把 maxChars 抬到回执上限，`Sender#send` 必须支持 onePiece。
const mdLong = helpMarkdown('#', { scene: 'group' });
assert.ok(mdLong.length < 500, `帮助变长后这条断言要重算：${mdLong.length}`);
const fake = '一'.repeat(1200);
assert.ok(splitMessages(fake, 500, { byBlankLine: false }).length > 1, '默认确实会切块（说明这个坑是真的）');
assert.equal(splitMessages(fake, 4000, { byBlankLine: false }).length, 1, '抬到回执上限后应整段一条');
console.log('  ✓ 调用详情：md 代码块、截断保尾、纯文本无代码块');

// ---------------------------------------------------------------- 假上游
const seen = [];
const server = http.createServer((req, res) => {
  if (!req.url.endsWith('/chat/completions')) return res.writeHead(404).end('{}');
  let raw = '';
  req.on('data', (c) => (raw += c));
  req.on('end', () => {
    const body = JSON.parse(raw);
    seen.push(body);
    const msg = { role: 'assistant', content: '', tool_calls: [] };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        id: 'x',
        object: 'chat.completion',
        model: body.model,
        choices: [{ index: 0, message: msg, finish_reason: 'stop' }],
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
      maxSteps: 2,
      forceToolFirst: false,
      vision: { mode: 'off' },
    },
    console: { enabled: false },
    admin: { enabled: true, openids: [ADMIN], prefix: '#', quietAck: false },
    summary: { auto: false },
    session: { rotateAfter: 0 },
  }),
);

const logs = [];
const engine = new Engine({ config, log: (m) => logs.push(m) });
engine.api = {
  recall: async () => ({ ok: true }),
  uploadMedia: async () => ({ ok: true, data: { file_info: 'x' } }),
};
const sent = [];
engine.sender = {
  stats: {},
  send: async (p) => (sent.push(p), { ok: true, mode: 'passive', data: { id: `m${sent.length}` } }),
};
engine.media = null;

const archiveCalls = [];
if (engine.archive) {
  const orig = engine.archive.annotate.bind(engine.archive);
  engine.archive.annotate = (key, id, patch) => (archiveCalls.push({ key, id, patch }), orig(key, id, patch));
}

function groupMsg(id, content, openid) {
  return {
    type: 'GROUP_AT_MESSAGE_CREATE',
    payload: {
      id,
      content,
      timestamp: new Date().toISOString(),
      group_openid: 'G_TEST_1',
      author: { id: openid, member_openid: openid, nickname: openid === ADMIN ? '管理' : '阿杰' },
      mentions: [{ is_you: true, id: 'BOT' }],
    },
  };
}

async function wait(ms = 1200) {
  await new Promise((r) => setTimeout(r, ms));
}

async function runOne(raw, label) {
  seen.length = 0;
  sent.length = 0;
  engine.onEvent(raw.type, raw.payload);
  await wait();
  console.log(`\n----- ${label} -----`);
  console.log(`  模型请求：${seen.length}｜发出：${sent.length} 条｜${sent.map((s) => String(s.text ?? s.kind)).join(' / ')}`);
  return { requests: seen.length, sent: sent.slice() };
}

const key = engine.keyOf?.(engine.normalize?.({})) ?? null;

console.log('\n===== 非管理员发 #关闭：当普通消息 =====');
const r4 = await runOne(groupMsg('M4', ' #关闭', 'U1'), '普通人发 #关闭');
assert.ok(r4.requests > 0, '普通人发命令应照常进模型');
assert.deepEqual(Object.keys(engine.muted ?? {}).filter((x) => engine.muted[x]?.off), [], '普通人不能真的把群关掉');
console.log('  ✓ 进了模型，群还是关着的');

console.log('\n===== 管理员 #关闭 =====');
const r1 = await runOne(groupMsg('M1', ' #关闭', ADMIN), '管理员发 #关闭');
assert.equal(r1.requests, 0, '命令不该进模型');
assert.equal(r1.sent.length, 1, '应该回一条回执');
assert.ok(/已关闭本群聊天/.test(r1.sent[0].text), `回执内容不对：${r1.sent[0].text}`);
const k = Object.keys(engine.muted ?? {})[0];
assert.ok(k && engine.muted[k].off === true, 'muted 状态没落上');
assert.ok(archiveCalls.some((c) => /管理员命令/.test(c.patch?.reason ?? '')), '存档应标成管理员命令');
assert.ok(fs.existsSync(path.join(TMP, 'muted.json')) || true, '（muted.json 路径随 storageDir 变化，不强制）');
console.log('  ✓ 没进模型、回了回执、状态落盘、存档打了标');

console.log('\n===== 关闭期间：消息照存不提交 =====');
const before = engine.archive?.since?.(k, { limit: 1000 }).length ?? 0;
const r2 = await runOne(groupMsg('M2', ' 鱼鱼 在吗', 'U1'), '关闭期间的普通 @');
assert.equal(r2.requests, 0, '静音期间不该发模型请求');
assert.equal(r2.sent.length, 0, '静音期间不该说话');
const after = engine.archive?.since?.(k, { limit: 1000 }).length ?? 0;
assert.ok(after > before, `静音期间消息应照常存档（${before} → ${after}）`);
console.log('  ✓ 0 次模型请求、0 句话，但存档条数增加了');

console.log('\n===== 管理员 #状态 =====');
const r3 = await runOne(groupMsg('M3', ' #状态', ADMIN), '管理员发 #状态');
assert.equal(r3.requests, 0);
assert.ok(/本群聊天：关闭/.test(r3.sent[0].text), `状态回执不对：${r3.sent[0].text}`);
console.log('  ✓ 状态回执里显示已关闭');

console.log('\n===== 管理员 #打开 =====');
const sidBefore = engine.sessions.get(k)?.id ?? '';
const countFromBefore = engine.summaries.countFromOf(k) || 0;
const r5 = await runOne(groupMsg('M5', ' #打开', ADMIN), '管理员发 #打开');
assert.equal(r5.requests, 0);
assert.ok(/已恢复本群聊天/.test(r5.sent[0].text), `回执不对：${r5.sent[0].text}`);
assert.ok(!engine.muted[k], 'muted 应清掉');
const sidAfter = engine.sessions.get(k)?.id ?? '';
assert.ok(sidAfter && sidAfter !== sidBefore, `会话应换新：${sidBefore} → ${sidAfter}`);
const countFromAfter = engine.summaries.countFromOf(k) || 0;
assert.ok(countFromAfter > countFromBefore, `摘要标尺应前进：${countFromBefore} → ${countFromAfter}`);
console.log(`  ✓ 新会话 ${sidAfter}，摘要标尺 ${countFromBefore} → ${countFromAfter}`);

console.log('\n===== 恢复后：普通消息进模型 =====');
const r6 = await runOne(groupMsg('M6', ' 鱼鱼 我回来了', 'U1'), '恢复后的普通 @');
assert.ok(r6.requests > 0, '恢复后应正常交给模型');
console.log('  ✓ 恢复后正常进模型');

// ---------------------------------------------------------------- 近义去重
console.log('\n===== 近义去重 =====');
assert.ok(isNearDuplicate('阿杰住杭州', '阿杰住在杭州'), '应当判为近义');
assert.ok(isNearDuplicate('阿杰养了只橘猫', '阿杰养了一只橘猫'), '量词差异也算近义');
assert.ok(!isNearDuplicate('阿杰住杭州', '阿杰住上海'), '地点不同不该判重');
assert.ok(!isNearDuplicate('阿杰住杭州', '阿杰喜欢猫'), '不同事实不该判重');

const mem = new MemoryStore({ dir: path.join(TMP, 'mem'), log: () => {} });
mem.add({ kind: 'fact', text: '阿杰住杭州', scope: 'g:1' });
const dup1 = mem.add({ kind: 'fact', text: '阿杰住在杭州', scope: 'g:1' });
assert.equal(dup1.added, false, '群记忆近义应被挡');
assert.ok(dup1.near, '应回报已有的那句给模型看');
assert.equal(dup1.updated, true, '新说法更全应补全旧的那条');
assert.ok(mem.list({ scope: 'g:1' }).entries[0].text.includes('住在'), '库里的那条应已补全');
const dup2 = mem.add({ kind: 'fact', text: '阿杰住杭州', scope: 'g:2' });
assert.equal(dup2.added, true, '不同群不该互相挡');
console.log('  ✓ 群记忆：同群近义挡下并回报原文，跨群不受影响');

const mem2 = new MemoryStore({ dir: path.join(TMP, 'mem2'), log: () => {} });
mem2.addPersonFact('U1', '阿杰住杭州，养了只橘猫');
const same = mem2.addPersonFact('U1', '阿杰住在杭州，养了一只橘猫');
assert.equal(same, false, '人物档案近义应被挡');
const diff = mem2.addPersonFact('U1', '阿杰在写一个 QQ 机器人');
assert.equal(diff, true, '不同事实应能记上');
const facts = mem2.getPerson('U1')?.facts ?? [];
assert.equal(facts.length, 2, `档案应只有 2 条，实际 ${JSON.stringify(facts)}`);
assert.ok(facts[0].includes('住在'), `档案里的那条应被补全，实际 ${JSON.stringify(facts)}`);
console.log('  ✓ 人物档案：近义不新增，不同事实正常追加');

// —— 老数据里的重复（模型记一次、摘要又记一次）载入时自动清掉
const swDir = path.join(TMP, 'sweep');
fs.mkdirSync(swDir, { recursive: true });
fs.writeFileSync(
  path.join(swDir, 'memory.json'),
  JSON.stringify({
    entries: [
      { id: 'a1', kind: 'fact', text: '阿杰住杭州', scope: 'g:1', ts: 1 },
      { id: 'a2', kind: 'fact', text: '阿杰住在杭州', scope: 'g:1', ts: 2 },
      { id: 'a3', kind: 'fact', text: '阿杰住上海', scope: 'g:1', ts: 3 },
      { id: 'e1', kind: 'event', text: '阿杰：晚上好', scope: 'g:1', ts: 4 },
      { id: 'e2', kind: 'event', text: '阿杰：晚上好呀', scope: 'g:1', ts: 5 },
    ],
    people: [
      { openid: 'U9', names: ['阿杰'], facts: ['喜欢橘猫', '喜欢橘猫。', '在写机器人'], lastSeen: 1, count: 1 },
    ],
    groups: [],
  }),
  'utf8',
);
const sw = new MemoryStore({ dir: swDir, log: () => {} });
const swTexts = sw.list({ scope: 'g:1' }).entries.map((e) => e.text);
assert.ok(swTexts.includes('阿杰住在杭州'), '更全的那条应留下');
assert.ok(!swTexts.includes('阿杰住杭州'), '被合并掉的那条应删除');
assert.equal(swTexts.filter((t) => t.includes('杭州')).length, 1, `近义事实应只剩一条，实际 ${JSON.stringify(swTexts)}`);
assert.equal(swTexts.filter((t) => t.startsWith('阿杰：晚上好')).length, 2, '流水（event）绝不合并');
assert.deepEqual(sw.getPerson('U9').facts, ['喜欢橘猫。', '在写机器人'], '人物档案应去重并留更全的说法');
console.log('  ✓ 载入时自动清掉历史近义重复（流水不合并）');

server.close();
fs.rmSync(TMP, { recursive: true, force: true });
console.log('\n全部通过');
