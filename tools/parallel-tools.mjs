/**
 * **工具并行执行**的自检（用户 m04394 要求的功能）。
 *
 * 模型一步里可以带多个工具调用。引擎把互不相干的并行跑、发送类串行排队。
 * 这里不连 QQ、不调模型，只测 `engine.mjs` 导出的 `runToolCalls`：
 *
 *   1. 三个慢工具各自 100ms → 并行总耗时明显小于三个之和，且三者的运行区间有重叠；
 *   2. 两个「发送类」调用 → 严格一个接一个，第二个开始时第一个已经结束；
 *   3. 混合批次：并行车道和发送车道互不等待，结果一个不少；
 *   4. 结果按 id 存（谁先跑完不影响模型拿到的顺序）；
 *   5. 空批次、默认 isSerial 都是安全路径。
 */
import { runToolCalls } from '../src/engine.mjs';

let failures = 0;
const ok = (label, cond, extra = '') => {
  if (cond) console.log(`   ✓ ${label}`);
  else {
    failures += 1;
    console.log(`   ✗ ${label}${extra ? ` — ${extra}` : ''}`);
  }
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const now = () => Number(process.hrtime.bigint() / 1000n) / 1000; // ms

// ───────────────────────────────────────────────────────────
// 1. 全部并行：三个 100ms 的活应该在同一段 150ms 里跑完
// ───────────────────────────────────────────────────────────
console.log('\n━━━ 全是互不相干的工具 → 并行 ━━━');
{
  const spans = [];
  const calls = [
    { id: 'c1', name: 'read_file' },
    { id: 'c2', name: 'web_search' },
    { id: 'c3', name: 'qq_see' },
  ];
  const t0 = now();
  const started = new Map();
  const results = await runToolCalls(calls, {
    run: async (call) => {
      started.set(call.id, now());
      await sleep(100);
      spans.push([call.id, started.get(call.id), now()]);
      return `结果-${call.id}`;
    },
  });
  const wall = now() - t0;
  ok('三个结果都回来了', results.size === 3);
  ok('结果内容对得上', results.get('c2') === '结果-c2');
  ok('并行总耗时远小于 300ms（串行的话至少 300ms）', wall < 250, `实际 ${wall.toFixed(0)}ms`);
  // 三者运行区间必须两两重叠：说明真的是同时跑，而不是碰巧快
  const overlap = (a, b) => a[1] < b[2] && b[1] < a[2];
  const allOverlap =
    overlap(spans[0], spans[1]) && overlap(spans[0], spans[2]) && overlap(spans[1], spans[2]);
  ok('三者的运行区间两两重叠（确实同时在跑）', allOverlap, JSON.stringify(spans.map((s) => [s[0], Math.round(s[1] - t0), Math.round(s[2] - t0)])));
}

// ───────────────────────────────────────────────────────────
// 2. 发送类排队：两个 qq_reply 必须一前一后
// ───────────────────────────────────────────────────────────
console.log('\n━━━ 发送类工具（qq_reply）→ 串行排队 ━━━');
{
  const spans = [];
  const calls = [
    { id: 'r1', name: 'qq_reply' },
    { id: 'r2', name: 'qq_reply' },
  ];
  const results = await runToolCalls(calls, {
    isSerial: (c) => c.name === 'qq_reply',
    run: async (call) => {
      const a = now();
      await sleep(80);
      const b = now();
      spans.push([call.id, a, b]);
      return `发了-${call.id}`;
    },
  });
  ok('两条都发出去了', results.size === 2 && results.get('r1') === '发了-r1');
  ok('第二个开始的时候第一个已经结束（没有并行抢 msg_seq）', spans[1][1] >= spans[0][2], JSON.stringify(spans.map((s) => [s[0], Math.round(s[1]), Math.round(s[2])])));
  const wall = spans[1][2] - spans[0][1];
  ok('总耗时约等于两次之和（80+80）', wall >= 150, `实际 ${wall.toFixed(0)}ms`);
}

// ───────────────────────────────────────────────────────────
// 3. 混合：一条发送 + 两个慢查询，车道之间互不等待
// ───────────────────────────────────────────────────────────
console.log('\n━━━ 混合批次：发送车道与查询车道并行 ━━━');
{
  const events = [];
  const calls = [
    { id: 'q1', name: 'web_fetch' },
    { id: 'r1', name: 'qq_reply' },
    { id: 'q2', name: 'qq_see' },
  ];
  const results = await runToolCalls(calls, {
    isSerial: (c) => c.name === 'qq_reply',
    run: async (call) => {
      const a = now();
      events.push(`start:${call.id}`);
      await sleep(call.name === 'qq_reply' ? 120 : 100);
      events.push(`end:${call.id}`);
      return `ok-${call.id}`;
    },
  });
  ok('三个结果一个不少', results.size === 3 && results.get('r1') === 'ok-r1');
  // 两车道在同一个 tick 里启动（谁先排到无所谓，只要求几乎是同时），
  // 而且查询都在发送结束前就结束了 —— 这才叫并行，而不是"查询等发送让路"。
  const q1End = events.indexOf('end:q1');
  const q2End = events.indexOf('end:q2');
  const r1End = events.indexOf('end:r1');
  ok('查询和发送几乎同时启动（两车道起点挨着）', events.slice(0, 3).every((e) => e.startsWith('start:')), events.join(' '));
  ok('三条任务都跑完了', q1End !== -1 && q2End !== -1 && r1End !== -1, events.join(' '));
  ok('发送还没结束时，两条查询都已经结束（两车道确实并行）', q1End < r1End && q2End < r1End, events.join(' '));
}

// ───────────────────────────────────────────────────────────
// 4. 结果按 id 存：谁先跑完都不影响取
// ───────────────────────────────────────────────────────────
console.log('\n━━━ 结果按 id 存 ━━━');
{
  const calls = [
    { id: 'slow', name: 'a' },
    { id: 'fast', name: 'b' },
  ];
  const results = await runToolCalls(calls, {
    run: async (call) => {
      await sleep(call.id === 'slow' ? 90 : 10);
      return call.id;
    },
  });
  ok('慢的先结束也只占自己的 id', results.get('slow') === 'slow' && results.get('fast') === 'fast');
  ok('Map 的顺序与返回值无关', [...results.keys()].sort().join(',') === 'fast,slow');
}

// ───────────────────────────────────────────────────────────
// 5. 边界：空批次 / 默认 isSerial
// ───────────────────────────────────────────────────────────
console.log('\n━━━ 边界 ━━━');
{
  const empty = await runToolCalls([]);
  ok('空批次返回空表', empty.size === 0);
  const all = await runToolCalls([{ id: 'x', name: 'y' }], { run: async () => 'z' });
  ok('不给 isSerial 时默认全部并行', all.get('x') === 'z');
}

console.log(`\n${failures ? `✗ ${failures} 项失败` : '✓ 并行工具自检全过'}\n`);
process.exit(failures ? 1 : 0);
