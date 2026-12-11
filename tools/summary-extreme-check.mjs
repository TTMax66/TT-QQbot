#!/usr/bin/env node
/**
 * 摘要存储的极端情况自检（用户 m06616 要求"模拟极端条件"）。
 *
 * 覆盖：坏 JSON、字段类型全错、空 key/空正文、截断后绝不超字数、
 * 游标只进不退、touch 不清正文、resetCount 防倒退、卷/纪要的脏数据，
 * 以及 500 次随机操作的模糊测试 + 落盘重读后的一致性。
 *
 *   node tools/summary-extreme-check.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SummaryStore } from '../src/lib/summarizer.js';

let bad = 0;
let checks = 0;
const report = (ok, label, note) => {
  checks += 1;
  if (!ok) bad += 1;
  console.log(`${ok ? '✓' : '✗'} ${label}${note ? ` → ${note}` : ''}`);
};

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-summary-extreme-'));
const file = path.join(dir, 'summaries.json');
const KEY = 'group:X';
const mk = (f = file, opts = {}) => new SummaryStore({ file: f, log: () => {}, ...opts });

/** 1. 坏 JSON：不能抛，读成空；之后还能正常写回。 */
{
  fs.writeFileSync(file, '{"oops": ', 'utf8');
  const s = mk();
  report(s.get(KEY) === null, '坏 JSON：读成空，不崩');
  report(s.set(KEY, { text: '- 新要点', cursor: 10 }) === true, '坏 JSON：之后还能正常写入');
  report(JSON.parse(fs.readFileSync(file, 'utf8'))?.version === 2, '坏 JSON：flush 后文件是合法 JSON');
}

/** 2. 结构全错：entries 是数组、volumes 是字符串、字段类型乱七八糟。 */
{
  const weird = path.join(dir, 'weird.json');
  fs.writeFileSync(
    weird,
    JSON.stringify({
      version: 2,
      entries: [
        { key: KEY, text: '- 不该被读到' },
      ],
      volumes: 'not-an-object',
      epochs: { [KEY]: 'nope' },
    }),
    'utf8',
  );
  const s = mk(weird);
  report(s.get(KEY) === null, 'entries 是数组：忽略，不当摘要');

  const weird2 = path.join(dir, 'weird2.json');
  fs.writeFileSync(
    weird2,
    JSON.stringify({
      version: 2,
      entries: {
        [KEY]: { text: 42, cursor: '100', turnMark: 'abc', countFrom: 'x', from: -3, deprecated: false, at: 'when' },
        'group:D': { text: '- 废弃的', deprecated: true },
        'group:E': { text: null, cursor: 5 },
      },
      volumes: { [KEY]: [null, { idx: 1, text: 'A', cursor: 10 }, { idx: 'bad', text: 'B', cursor: '30' }] },
      epochs: { [KEY]: [null, { idx: 1, text: 'E1', volumes: [1, '2', null] }] },
    }),
    'utf8',
  );
  const t = mk(weird2);
  report(t.get(KEY)?.text === '42', '字段类型错：text 转成字符串', JSON.stringify(t.get(KEY)?.text));
  report(t.cursorOf(KEY) === 100, '字段类型错：cursor "100" → 100', String(t.cursorOf(KEY)));
  report(t.turnMarkOf(KEY) === 0, '字段类型错：turnMark "abc" → 0', String(t.turnMarkOf(KEY)));
  report(t.countFromOf(KEY) === 0, '字段类型错：countFrom "x" → 0', String(t.countFromOf(KEY)));
  report(t.get('group:D') === null && t.rawEntry('group:D')?.deprecated === true, '废弃条目：对模型不可见');
  report(t.get('group:E') === null && t.cursorOf('group:E') === 5, '空正文条目：get 为 null，但游标还在');
  const pend = t.pendingVolumesOf(KEY);
  report(pend.length === 1 && pend[0]?.idx === 0, '脏卷：坏条目过滤、被纪要覆盖的卷不算待归并', JSON.stringify(pend.map((v) => v.idx)));
}

/** 3. 空 key / 空正文：一律拒绝，不改已有内容。 */
{
  const s = mk();
  s.set(KEY, { text: '- 已有', cursor: 5 });
  report(s.set('', { text: 'x' }) === false, '空 key：拒绝写入');
  report(s.set(KEY, { text: '   ' }) === false, '纯空白正文：拒绝写入');
  report(s.get(KEY)?.text === '- 已有', '拒绝写入时不动已有摘要');
}

/** 4. 截断：20 行长文，最终连提示行一起不超过 maxChars，且保留最新的行。 */
{
  const s = mk(path.join(dir, 'clamp.json'), { maxChars: 200 });
  const lines = Array.from({ length: 20 }, (_, i) => `- 第${i + 1}条：这是一条比较长的要点，用来撑爆字数上限`);
  const r = s.set(KEY, { text: lines.join('\n'), cursor: 1 });
  const text = s.get(KEY)?.text ?? '';
  report(r === true && text.length <= 200, '截断：连同提示行不超过 maxChars', `${text.length} 字`);
  report(text.includes('第20条'), '截断：保留最新的一条（第 20 条）', text.slice(-30));
  report(!text.includes('第1条：'), '截断：最旧的一条被丢掉', String(!text.includes('第1条：')));
  report(text.startsWith('（摘要超过 200 字'), '截断：开头有“已省略”提示');
}

/** 5. 游标只进不退；touch 不传 text 时保留正文，传空串才是真清空。 */
{
  const s = mk(path.join(dir, 'cursor.json'));
  s.set(KEY, { text: '- 在', cursor: 100 });
  s.set(KEY, { text: '- 在（新）', cursor: 50 });
  report(s.cursorOf(KEY) === 100, 'set：cursor 倒退被挡住', String(s.cursorOf(KEY)));
  s.touch(KEY, { cursor: 120, reason: '无要点' });
  report(s.get(KEY)?.text === '- 在（新）', 'touch 不传 text：正文保留', s.get(KEY)?.text);
  s.touch(KEY, { cursor: 130, text: '', reason: '后台删除' });
  report(s.get(KEY) === null && s.cursorOf(KEY) === 130, 'touch text:\'\'：正文清空但游标保留', `cursor=${s.cursorOf(KEY)}`);
}

/** 6. resetCount：旧时间/NaN 不会把计数起点倒退，turnMark 只前进。 */
{
  const s = mk(path.join(dir, 'reset.json'));
  s.set(KEY, { text: '- 有', cursor: 10, turnMark: 9 });
  s.resetCount(KEY, { ts: 500, turns: 5 });
  report(s.countFromOf(KEY) === 500, 'resetCount：起点推到 500', String(s.countFromOf(KEY)));
  s.resetCount(KEY, { ts: 100, turns: 3 });
  report(s.countFromOf(KEY) === 500, 'resetCount：旧时间不会倒退', String(s.countFromOf(KEY)));
  report(s.turnMarkOf(KEY) === 9, 'resetCount：轮数标尺只进不退', String(s.turnMarkOf(KEY)));
  s.resetCount(KEY, { ts: Number.NaN, turns: Number.NaN });
  report(s.countFromOf(KEY) >= 500, 'resetCount：NaN 回落到当前时间', String(s.countFromOf(KEY)));
}

/** 7. 卷上限与纪要：旧卷丢弃、去重后仍能列出、纪要覆盖的卷不再算“待归并”。 */
{
  const s = mk(path.join(dir, 'vols.json'), { maxChars: 200, sealAt: 1, maxVolumes: 2 });
  // 每次 body 都超过 200 字，且已有一卷正文 → 触发封卷
  const long = Array.from({ length: 20 }, (_, i) => `- 要点${i}：${'内容'.repeat(10)}`).join('\n');
  s.set(KEY, { text: long, cursor: 10 });
  for (let i = 0; i < 4; i += 1) s.set(KEY, { text: `${long}\n- 再来${i}`, cursor: 20 + i });
  report(s.volumesOf(KEY).length <= 2, '卷数上限：最多留 2 卷', String(s.volumesOf(KEY).length));
  s.addEpoch(KEY, { text: '- 纪要：早年的几卷', volumes: [s.volumesOf(KEY)[0]?.idx], maxChars: 80 });
  report(s.epochsOf(KEY).length === 1, '纪要：能压出一段');
  const pending = s.pendingVolumesOf(KEY);
  report(!pending.some((v) => v.idx === s.volumesOf(KEY)[0]?.idx), '纪要覆盖的卷：不再算待归并', JSON.stringify(pending.map((v) => v.idx)));
}

/** 8. 模糊测试：500 次随机操作不抛，落盘重读后满足不变量。 */
{
  const fz = path.join(dir, 'fuzz.json');
  const s = mk(fz, { maxChars: 300, sealAt: 0.8, maxVolumes: 3, maxEpochChars: 120, maxEpochs: 4 });
  let seed = 20261211;
  const rnd = () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };
  const keys = [KEY, 'group:Y', 'c2c:Z', ''];
  const pick = () => keys[Math.floor(rnd() * keys.length)];
  const junk = () => (rnd() < 0.15 ? null : rnd() < 0.3 ? rnd() * 1e6 : rnd() < 0.5 ? 'abc' : Math.floor(rnd() * 1e5));
  let threw = null;
  for (let i = 0; i < 500; i += 1) {
    const op = Math.floor(rnd() * 6);
    try {
      if (op === 0) {
        const n = Math.floor(rnd() * 15) + 1;
        const text = Array.from({ length: n }, () => `- ${Math.random().toString(36).slice(2)} 要点`).join('\n');
        s.set(pick(), { text, cursor: junk(), turns: junk(), turnMark: junk(), by: rnd() < 0.2 ? 'manual' : 'auto' });
      } else if (op === 1) {
        s.touch(pick(), { cursor: junk(), turns: junk(), reason: '模糊', text: rnd() < 0.5 ? '' : undefined });
      } else if (op === 2) {
        s.resetCount(pick(), { ts: junk(), turns: junk() });
      } else if (op === 3) {
        s.setDeprecated(pick(), rnd() < 0.5);
      } else if (op === 4) {
        s.addEpoch(pick(), { text: `- 纪要 ${i}`, volumes: [Math.floor(rnd() * 5)], maxChars: 60 + Math.floor(rnd() * 100) });
      } else {
        s.setVolumeDeprecated(pick(), Math.floor(rnd() * 5), rnd() < 0.5);
      }
    } catch (err) {
      threw = err;
      break;
    }
  }
  report(threw === null, '模糊测试：500 次随机操作不抛错', threw?.message);
  s.flush();
  const re = mk(fz, { maxChars: 300, sealAt: 0.8, maxVolumes: 3 });
  for (const k of [KEY, 'group:Y', 'c2c:Z']) {
    const e = re.rawEntry(k);
    if (!e) continue;
    report(e.cursor >= 0 && e.countFrom >= 0 && e.turnMark >= 0, `重读不变量：${k} 计数不为负`, JSON.stringify({ c: e.cursor, f: e.countFrom, t: e.turnMark }));
    report(!e.text || e.text.length <= 300, `重读不变量：${k} 正文不超过 300`, String(e.text?.length));
    report((re.volumesOf(k) ?? []).length <= 3, `重读不变量：${k} 卷数不超过 3`, String((re.volumesOf(k) ?? []).length));
  }
  report(JSON.parse(fs.readFileSync(fz, 'utf8'))?.version === 2, '模糊测试：最终文件仍是合法 JSON');
}

try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}

console.log(`\n${bad ? '✗' : '✓'} 共 ${checks} 项，失败 ${bad} 项`);
process.exit(bad ? 1 : 0);
