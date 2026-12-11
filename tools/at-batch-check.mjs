#!/usr/bin/env node
/**
 * 「先 @ 你、再连发几条」时，强制调工具的提醒必须还在。
 *
 * 用户 m12259 实测的 bug：
 *   - 16:01:04 群主：@我 我测试一下
 *   - 16:01:04 ~ 16:01:06 又连发了 2 1 5 4 3 6
 * 这七条攒成一轮，提示词里有【新消息 7 条】，但**末尾那行强制调工具的提醒没了**。
 *
 * 根因：判据写的是 `msg.atMe`，而 `msg` 是**本批最后一条**（「6」，没 @ 你）。
 * 修法：看整批 `msgs.some(m => m.atMe)` —— 只要有一条 @ 了就算被点名。
 *
 * 顺带守住另外两件事：
 *   2. 提醒的**位置**在【新消息】标题下一行，不在整段末尾；
 *   3. 私聊用另一套措辞（不带"@"字样）。
 */
import assert from 'node:assert';

import { loadConfig, normalize, deepMerge } from '../src/config.mjs';
import { Engine } from '../src/engine.mjs';
import { buildTurnPrompt } from '../src/prompt.mjs';

const config = normalize(
  deepMerge(loadConfig().config, {
    enabled: false,
    model: { forceToolFirst: true, vision: { mode: 'off' } },
    console: { enabled: false },
  }),
);

const engine = new Engine({ config, log: () => {} });
engine.api = { recall: async () => ({ ok: true }) };

const GID = '290E5F84A8D5DE53E0445786AB834B6B';
const KEY = `group:${GID}`;
const ME = '4CF893B74731BAEBEE4B964AA4DFAEB3';

const session = engine.sessions.ensure({ key: KEY, scene: 'group', targetId: GID });
session.opened = true;

/** 造一条消息；`atMe` 只有第一条为真 —— 这正是用户报的那个形状。 */
const mk = (i, text, atMe) => ({
  scene: 'group',
  targetId: GID,
  msgId: `BATCH-${i}`,
  sender: { openid: ME, nickname: '(๑Õ_Õ๑)' },
  text,
  ts: Date.now() + i,
  attachments: [],
  atMe,
});

const msgs = [mk(0, '@我 我测试一下', true), mk(1, '2', false), mk(2, '1', false), mk(3, '5', false)];

const out = buildTurnPrompt({
  key: KEY,
  msgs,
  msg: msgs.at(-1), // 最后一条不带 @ —— 就是这个让旧代码判错的
  session,
  config,
  memory: engine.memory,
  archive: engine.archive,
  transcripts: engine.transcripts,
  summaries: engine.summaries,
  selfOpenid: 'BOT',
  botName: config.botName || '鱼鱼',
  vision: { takePending: () => '', resolveFor: () => [] },
});

console.log('===== 先 @ 后连发：提醒必须还在 =====');
assert.ok(out.text.includes('【新消息 4 条】'), '应该有 4 条新消息');
assert.ok(
  out.text.includes('包含一条 @ 你的消息，至少调一次工具发送消息再结束'),
  `提醒不该消失。实际提示词：\n${out.text.slice(-400)}`,
);
console.log('  ✓ 提醒还在（旧代码在这里会整条丢失）');

console.log('\n===== 新措辞 =====');
assert.ok(!out.text.includes('必须至少调一次工具'), '旧措辞已下线');
assert.ok(out.text.includes('想沉默用 qq_reply{silent:true}'), '要说清沉默的出口');
console.log('  ✓ 用的是新措辞');

console.log('\n===== 位置：贴在【新消息】标题下面 =====');
const headIdx = out.text.indexOf('【新消息 4 条】');
const hintIdx = out.text.indexOf('包含一条 @ 你的消息');
const firstMsgIdx = out.text.indexOf('- ', headIdx);
assert.ok(headIdx < hintIdx, '提醒要在标题之后');
assert.ok(hintIdx < firstMsgIdx, '提醒要在消息行之前（紧贴标题）');
const gap = out.text.slice(headIdx, hintIdx).split('\n').length;
assert.ok(gap <= 2, `提醒应紧贴标题（中间隔了 ${gap} 行）`);
console.log('  ✓ 紧跟标题，在消息行之前');

console.log('\n===== 末尾不再重复一份 =====');
const tail = out.text.slice(out.text.lastIndexOf('- '));
assert.ok(!tail.includes('至少调一次工具'), '整段末尾不该再有一份旧提醒');
console.log('  ✓ 只在标题下出现一次');

console.log('\n===== 私聊用另一套措辞 =====');
const sess2 = engine.sessions.ensure({ key: `c2c:${ME}`, scene: 'c2c', targetId: ME });
sess2.opened = true;
const dm = { ...mk(9, '在吗', false), scene: 'c2c', targetId: ME };
const out2 = buildTurnPrompt({
  key: `c2c:${ME}`,
  msgs: [dm],
  msg: dm,
  session: sess2,
  config,
  memory: engine.memory,
  archive: engine.archive,
  transcripts: engine.transcripts,
  summaries: engine.summaries,
  selfOpenid: 'BOT',
  botName: config.botName || '鱼鱼',
  vision: { takePending: () => '', resolveFor: () => [] },
});
assert.ok(out2.text.includes('私聊消息，至少调一次工具发送消息再结束'), `私聊措辞不对：\n${out2.text.slice(-300)}`);
assert.ok(!out2.text.includes('包含一条 @ 你的消息'), '私聊不该说"@"');
console.log('  ✓ 私聊措辞正确');

console.log('\n===== 没被点名时不加提醒 =====');
const msgs3 = [mk(20, '聊点别的', false), mk(21, '嗯', false)];
const out3 = buildTurnPrompt({
  key: KEY,
  msgs: msgs3,
  msg: msgs3.at(-1),
  session,
  config,
  memory: engine.memory,
  archive: engine.archive,
  transcripts: engine.transcripts,
  summaries: engine.summaries,
  selfOpenid: 'BOT',
  botName: config.botName || '鱼鱼',
  vision: { takePending: () => '', resolveFor: () => [] },
});
assert.ok(!out3.text.includes('至少调一次工具'), '群里没人 @ 时不该强制');
console.log('  ✓ 没人 @ 时不加');

console.log('\n完成');
