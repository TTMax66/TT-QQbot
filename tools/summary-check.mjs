/**
 * 摘要计数自检（用户 m06298）。
 *
 * 用户问「转轮前压缩会清空 180 条计数吗？」——期望：轮转（手动 #换会话 / #打开、
 * 以及自动轮转）、满 180 条、手动 #摘要，都从"这一刻"重新数；但**只清计数**，
 * 不删摘要、不后退游标（没压过的消息下次还要压）。
 *
 *   node tools/summary-check.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SummaryStore } from '../src/lib/summarizer.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-summary-'));
let bad = 0;
let checks = 0;
const report = (ok, label, note) => {
  checks += 1;
  if (!ok) bad += 1;
  console.log(`${ok ? '✓' : '✗'} ${label}${note ? ` → ${note}` : ''}`);
};

const s = new SummaryStore({ file: path.join(dir, 'summaries.json'), log: () => {} });
const KEY = 'group:TEST';

s.set(KEY, { text: '- 旧要点：阿杰住杭州', turns: 3, cursor: 100, turnMark: 3, reason: '自检' });
report(s.cursorOf(KEY) === 100, '初始游标 = 100', String(s.cursorOf(KEY)));
report(s.turnMarkOf(KEY) === 3, '初始轮数标尺 = 3', String(s.turnMarkOf(KEY)));

/**
 * 清空计数：只推标尺，不动摘要正文、不动游标。
 * 对应 `#换会话` / `#打开` / 自动轮转 调用的 `resetCount`。
 */
s.resetCount(KEY, { ts: 500, turns: 8 });
report(s.turnMarkOf(KEY) === 8, 'resetCount：轮数标尺推到 8', String(s.turnMarkOf(KEY)));
report(s.countFromOf(KEY) === 500, 'resetCount：消息计数起点推到 500', String(s.countFromOf(KEY)));
report(s.cursorOf(KEY) === 100, 'resetCount：游标不动（旧消息仍会进下次摘要）', String(s.cursorOf(KEY)));
report(s.get(KEY)?.text === '- 旧要点：阿杰住杭州', 'resetCount：摘要正文原样保留', s.get(KEY)?.text);
report(s.get(KEY)?.turnMark === 8, 'resetCount：落盘条目里的 turnMark 也更新了', String(s.get(KEY)?.turnMark));

/** 再清一次不能把标尺倒退（只前进不后退）。 */
s.resetCount(KEY, { ts: 400, turns: 6 });
report(s.turnMarkOf(KEY) === 8 && s.countFromOf(KEY) === 500, 'resetCount：旧参数不会把标尺拉回去', `${s.turnMarkOf(KEY)} / ${s.countFromOf(KEY)}`);

/**
 * 摘要成功后 `set` 推游标与 turnMark（这是"满 180 条 / 手动摘要"清计数的路径）。
 * 自动摘要把 `countFrom` 归零是**有意的**：游标已经越过这段，`max(cursor, countFrom)`
 * 会让起点从游标算起（等价于清零），且不丢"游标之后还没压的消息"。
 */
s.set(KEY, { text: '- 又一个要点', turns: 9, cursor: 900, turnMark: 9, reason: '自检' });
report(s.cursorOf(KEY) === 900, '摘要成功：游标推到 900', String(s.cursorOf(KEY)));
report(s.turnMarkOf(KEY) === 9, '摘要成功：轮数标尺推到 9', String(s.turnMarkOf(KEY)));
report(s.countFromOf(KEY) === 0, '摘要成功：自动摘要把显式 countFrom 归零（起点从游标算）', String(s.countFromOf(KEY)));

/** 手动编辑（网页改错别字）不能把用户刚清空的 countFrom 还原。 */
s.resetCount(KEY, { ts: 600, turns: 9 });
s.set(KEY, { text: '- 手动改过', turns: 9, cursor: 900, turnMark: 9, reason: '网页编辑', by: 'manual' });
report(s.countFromOf(KEY) === 600, '手动编辑：保留 countFrom（不把清空还原）', String(s.countFromOf(KEY)));

/** `touch({text:''})` 只清正文，游标保留（后台删除摘要的路径）。 */
s.touch(KEY, { cursor: 900, turnMark: 9, turns: 9, reason: '后台删除', text: '' });
report(s.get(KEY) === null, '删除摘要：正文变空（get 返回 null）');
report(s.rawEntry(KEY)?.cursor === 900, '删除摘要：游标保留（不会重复压旧消息）', String(s.rawEntry(KEY)?.cursor));

console.log(`\n共 ${checks} 项，${bad ? `${bad} 项失败` : '全部通过'}`);
try {
  fs.rmSync(dir, { recursive: true, force: true });
} catch {}
process.exit(bad ? 1 : 0);
