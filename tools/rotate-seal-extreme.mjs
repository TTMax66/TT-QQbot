#!/usr/bin/env node
/**
 * 转轮前摘要的极端情况自检（用户 m06616 要求"模拟极端条件"）。
 *
 * 这里不测正常路径（正常路径在 tools/rotate-seal-check.mjs），只测：
 *   · 存档 / 游标 / 清计数 抛错时，转轮还能不能继续（不能把用户消息卡死）；
 *   · 摘要同步抛错、异步 reject 时，会不会冒出 unhandledRejection；
 *   · 配置缺字段 / 非数字 / 负数 / Infinity / 超大数据量；
 *   · 连续 100 次转轮，跳过时计数一次都不能清。
 *
 *   node tools/rotate-seal-extreme.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadConfig, normalize, deepMerge } from '../src/config.mjs';
import { Engine } from '../src/engine.mjs';

let bad = 0;
let checks = 0;
const report = (ok, label, note) => {
  checks += 1;
  if (!ok) bad += 1;
  console.log(`${ok ? '✓' : '✗'} ${label}${note ? ` → ${note}` : ''}`);
};

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-rotate-extreme-'));
const baseConfig = normalize(
  deepMerge(loadConfig().config, {
    enabled: false,
    storageDir: tmpRoot,
    console: { enabled: false, port: 7797 },
    model: { apiKey: 'sk-test' },
  }),
);

/** 每个场景新建引擎，避免上一个场景的桩串进来。 */
function makeEngine(mutate = () => {}) {
  const config = normalize(
    deepMerge(baseConfig, { summary: { sealBeforeRotate: true, sealMinMessages: 60 } }),
  );
  const engine = new Engine({ config, log: () => {} });
  const state = { rotates: 0, summaries: 0, resets: 0 };
  engine.turnCounts = {};
  engine.sessions = { rotate: () => { state.rotates += 1; } };
  engine.summaries = {
    enabled: true,
    cursorOf: () => 0,
    resetCount: () => { state.resets += 1; },
  };
  engine.archive = { since: () => [] };
  engine.runSummary = async () => { state.summaries += 1; return { ok: true }; };
  mutate(engine, config, state);
  return { engine, config, state };
}

/** 收集未处理的 Promise 拒绝（等一个 tick 后再统计）。 */
const rejections = [];
process.on('unhandledRejection', (err) => rejections.push(err));
const tick = () => new Promise((r) => setTimeout(r, 30));

{
  const { engine, state } = makeEngine((e) => {
    e.archive = { since: () => { throw new Error('存档坏了'); } };
  });
  const r = engine.maybeSealBeforeRotate('group:X');
  report(r.sealed === false && r.pending === 0, '存档读失败：按 0 条处理、不压', `pending=${r.pending}`);
  report(state.rotates === 1, '存档读失败：转轮照常发生', String(state.rotates));
  report(state.summaries === 0 && state.resets === 0, '存档读失败：不压不清计数', `${state.summaries}/${state.resets}`);
}

{
  const { engine, state } = makeEngine((e) => {
    e.summaries.cursorOf = () => { throw new Error('游标坏了'); };
  });
  const r = engine.maybeSealBeforeRotate('group:X');
  report(r.sealed === false, '游标读失败：不压', `pending=${r.pending}`);
  report(state.rotates === 1, '游标读失败：转轮照常发生', String(state.rotates));
}

{
  const { engine, state } = makeEngine((e) => {
    e.archive.since = (k, { limit }) => Array.from({ length: limit }, (_, i) => ({ ts: i + 1 }));
    e.runSummary = async () => { throw new Error('摘要接口 500'); };
  });
  const r = engine.maybeSealBeforeRotate('group:X');
  report(r.sealed === true, '摘要异步失败：仍按"已发起"转轮', String(r.sealed));
  report(state.rotates === 1, '摘要异步失败：转轮照常发生', String(state.rotates));
  await tick();
  // 审查 P1-2 改口径：失败不推进游标，计数必须保留，下一轮才会继续重试
  report(state.resets === 0, '摘要异步失败：不清计数（等下次重试）', String(state.resets));
}

{
  const { engine, state } = makeEngine((e) => {
    e.archive.since = (k, { limit }) => Array.from({ length: limit }, (_, i) => ({ ts: i + 1 }));
    e.runSummary = () => { throw new Error('摘要同步抛错'); };
  });
  const r = engine.maybeSealBeforeRotate('group:X');
  report(r.sealed === true, '摘要同步抛错：不把转轮一起炸掉', String(r.sealed));
  report(state.rotates === 1, '摘要同步抛错：转轮照常发生', String(state.rotates));
}

{
  const { engine, state } = makeEngine((e) => {
    e.archive.since = (k, { limit }) => Array.from({ length: limit }, (_, i) => ({ ts: i + 1 }));
    e.summaries.resetCount = () => { throw new Error('落盘失败'); };
  });
  const r = engine.maybeSealBeforeRotate('group:X');
  report(r.sealed === true, '清计数抛错：不把转轮一起炸掉', String(r.sealed));
  report(state.rotates === 1, '清计数抛错：转轮照常发生', String(state.rotates));
}

await tick();
report(rejections.length === 0, '没有冒出 unhandledRejection', String(rejections.length));

{
  const { engine, state } = makeEngine((e, config) => {
    config.summary.sealMinMessages = 'abc';
    config.summary.sealBeforeRotate = undefined;
    e.archive.since = (k, { limit }) => Array.from({ length: limit }, (_, i) => ({ ts: i + 1 }));
  });
  const r = engine.maybeSealBeforeRotate('group:X');
  report(r.sealed === true, '配置是垃圾值：回落到 60 条口径（这里给了 60 行）', `pending=${r.pending}`);
}

{
  const { engine, state } = makeEngine((e, config) => {
    config.summary.sealMinMessages = -5;
    config.summary.sealBeforeRotate = true;
    e.archive.since = (k, { limit }) => Array.from({ length: limit === 60 ? 60 : 0 }, (_, i) => ({ ts: i + 1 }));
  });
  const r = engine.maybeSealBeforeRotate('group:X');
  report(r.sealed === true, '负数门槛：回落到 60，不是 0', `min 生效、pending=${r.pending}`);
}

{
  const { engine, state } = makeEngine((e, config) => {
    config.summary.sealMinMessages = Number.POSITIVE_INFINITY;
    config.summary.sealBeforeRotate = true;
    e.archive.since = () => [{ ts: 1 }];
  });
  const r = engine.maybeSealBeforeRotate('group:X');
  report(r.sealed === false, 'Infinity 门槛：回落到 60（1 条不够）', `pending=${r.pending}`);
}

{
  // 数据量极端：10 万条也只取前 60 条来判断，不扫全表。
  const { engine, state } = makeEngine((e) => {
    const data = Array.from({ length: 100000 }, (_, i) => ({ ts: i + 1 }));
    e.archive.since = (k, { limit }) => data.slice(0, limit);
  });
  const t0 = Date.now();
  const r = engine.maybeSealBeforeRotate('group:X');
  report(r.sealed === true && r.pending === 60, '10 万条数据：只看前 60 条', `pending=${r.pending}, ${Date.now() - t0}ms`);
}

{
  // 连续 100 次转轮：每次 59 条就跳过、60 条才压/清。
  const rows = Array.from({ length: 200 }, (_, i) => ({ ts: i + 1 }));
  const { engine, state } = makeEngine((e) => {
    let take = 59;
    // 每次调用交替 59 / 60
    e.archive.since = (k, { limit }) => rows.slice(0, Math.min(limit, take));
    e.__setTake = (n) => { take = n; };
  });
  let compressed = 0;
  for (let i = 0; i < 100; i += 1) {
    engine.__setTake?.(i % 2 === 0 ? 59 : 60);
    const r = engine.maybeSealBeforeRotate('group:X');
    if (r.sealed) compressed += 1;
  }
  report(state.rotates === 100, '连续 100 次转轮都换了会话', String(state.rotates));
  await tick(); // 清计数改成摘要成功后才做，等微任务落地再数
  report(state.summaries === compressed, '摘要次数与 sealed 一致', `${state.summaries}/${compressed}`);
  report(state.resets === compressed, '只有压了的那几次清了计数', `${state.resets}/${compressed}`);
  report(compressed === 50, '59 条跳过、60 条压（交替 100 次 = 50 次压）', String(compressed));
}

{
  // summaries 整个对象缺失：不能崩，也不能压。
  const { engine, state } = makeEngine((e) => { e.summaries = null; });
  const r = engine.maybeSealBeforeRotate('group:X');
  report(r.sealed === false && r.enabled === false, '摘要对象缺失：不压', `${r.sealed}/${r.enabled}`);
  report(state.rotates === 1, '摘要对象缺失：转轮照常发生', String(state.rotates));
}

try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}

console.log(`\n${bad ? '✗' : '✓'} 共 ${checks} 项，失败 ${bad} 项`);
process.exit(bad ? 1 : 0);
