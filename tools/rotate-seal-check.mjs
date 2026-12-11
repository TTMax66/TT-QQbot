#!/usr/bin/env node
/**
 * 转轮前摘要门槛自检（用户 m06616）。
 *
 * 要求：会话满了要转轮时，**距上次摘要不足 `summary.sealMinMessages` 条（默认 60）
 * 就不压摘要**——转轮后会以回顾方式把上一会话的消息交给模型，60 条以内装得下，
 * 不压也不丢内容；并且**不摘要时不清空计数**（下一轮接着数）。
 *
 * 这里直接对 Engine.maybeSealBeforeRotate 做白盒测试：换掉 sessions / summaries /
 * archive 三个依赖，断言 rotate 次数、摘要调用次数、resetCount 次数。
 *
 *   node tools/rotate-seal-check.mjs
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

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-rotate-'));
const config = normalize(
  deepMerge(loadConfig().config, {
    enabled: false,
    storageDir: tmpRoot,
    console: { enabled: false, port: 7798 },
    model: { apiKey: 'sk-test' },
  }),
);
const KEY = 'group:TEST';

const engine = new Engine({ config, log: () => {} });

/** 每个场景重装依赖，计数从零开始。 */
function setup({ rows = 100, start = 0, cursor = 0, sealBeforeRotate = true, sealMinMessages = 60, summaryEnabled = true, summaryOk = true, summaryNote = '' } = {}) {
  config.summary.sealBeforeRotate = sealBeforeRotate;
  config.summary.sealMinMessages = sealMinMessages;
  let rotates = 0;
  let summaries = 0;
  let resets = 0;
  let sinceUsed = null;
  let lastPending = 0;
  const data = Array.from({ length: rows }, (_, i) => ({ ts: start + i + 1 }));

  engine.sessions = { rotate: () => { rotates += 1; } };
  engine.summaries = {
    enabled: summaryEnabled,
    cursorOf: () => cursor,
    resetCount: () => { resets += 1; },
  };
  engine.archive = {
    since: (key, { sinceTs = 0, limit = 1000 } = {}) => {
      sinceUsed = sinceTs;
      const out = data.filter((r) => r.ts >= sinceTs).slice(0, limit);
      lastPending = out.length;
      return out;
    },
  };
  engine.turnCounts = { [KEY]: 3 };
  engine.runSummary = async () => { summaries += 1; return summaryOk ? { ok: true } : { ok: false, note: summaryNote || '模拟失败' }; };
  return {
    /**
     * **必须 await**：清计数现在挂在摘要结果的 `.then` 上（失败时保留计数），
     * 不再在 `maybeSealBeforeRotate` 里同步执行。setImmediate 让微任务先跑完。
     */
    run: async () => {
      const r = await engine.maybeSealBeforeRotate(KEY);
      await new Promise((res) => setImmediate(res));
      return r;
    },
    state: () => ({ rotates, summaries, resets, sinceUsed, lastPending }),
  };
}

{
  const { run, state } = setup({ rows: 30 });
  const r = await run();
  const st = state();
  report(r.sealed === false && r.pending === 30, '不足 60 条：不压摘要', `pending=${r.pending}`);
  report(st.rotates === 1, '仍然正常转轮', String(st.rotates));
  report(st.summaries === 0, '没有调用摘要模型', String(st.summaries));
  report(st.resets === 0, '不摘要 → 不清空计数', String(st.resets));
}

{
  const { run, state } = setup({ rows: 59 });
  const r = await run();
  const st = state();
  report(r.sealed === false, '59 条：仍不足 60，不压', `pending=${r.pending}`);
  report(st.resets === 0, '59 条跳过时计数保留', String(st.resets));
}

{
  const { run, state } = setup({ rows: 60 });
  const r = await run();
  const st = state();
  report(r.sealed === true && r.pending === 60, '正好 60 条：压摘要', `pending=${r.pending}`);
  report(st.summaries === 1, '调用了摘要模型', String(st.summaries));
  report(st.resets === 1, '压摘要 → 清空计数', String(st.resets));
}

{
  // 游标之后 70 条可压；如果误用 countFrom（这里模拟 500）就会只剩 10 条而跳过。
  const { run, state } = setup({ rows: 70, start: 100, cursor: 100 });
  const r = await run();
  const st = state();
  report(r.sealed === true && r.pending === 60, '按摘要游标算条数（不是 countFrom），≥60 就压', `pending=${r.pending}`);
  report(st.sinceUsed === 100, 'sinceTs = 上次摘要游标', String(st.sinceUsed));
}

{
  const { run, state } = setup({ rows: 120, sealBeforeRotate: false });
  const r = await run();
  const st = state();
  report(r.sealed === false, '关闭「轮转前压一次」：不压', `pending=${r.pending}`);
  report(st.summaries === 0 && st.resets === 0, '不压也不清计数', `${st.summaries}/${st.resets}`);
}

{
  const { run, state } = setup({ rows: 0, sealMinMessages: 0 });
  const r = await run();
  const st = state();
  report(r.sealed === true, '门槛 0：每次转轮都压（哪怕 0 条）', String(r.sealed));
  report(st.summaries === 1 && st.resets === 1, '门槛 0 也清计数', `${st.summaries}/${st.resets}`);
}

{
  const { run, state } = setup({ rows: 120, summaryEnabled: false });
  const r = await run();
  const st = state();
  report(r.sealed === false, '摘要总开关关：不压', String(r.sealed));
  report(st.summaries === 0 && st.resets === 0, '摘要关也不清计数', `${st.summaries}/${st.resets}`);
}

{
  /**
   * 摘要失败：游标没推进、消息还在——计数必须保留，下一轮才会继续重试；
   * 以前"一发起就清计数"，失败后要再等 60 条才试（审查 P1-2）。
   */
  const { run, state } = setup({ rows: 120, summaryOk: false });
  const r = await run();
  const st = state();
  report(r.sealed === true, '发起摘要（sealed=true）', String(r.sealed));
  report(st.summaries === 1 && st.resets === 0, '摘要失败 → 不清计数', `${st.summaries}/${st.resets}`);
  report(st.rotates === 1, '失败也不影响转轮', String(st.rotates));
}

{
  const { run, state } = setup({ rows: 120 });
  const r = await run();
  const st = state();
  report(st.resets === 1, '摘要成功 → 清计数', String(st.resets));
  report(st.rotates === 1, '成功转轮一次', String(st.rotates));
}


{
  const mk = (v) => normalize(deepMerge(loadConfig().config, { summary: { sealMinMessages: v } })).summary.sealMinMessages;
  report(mk('') === 60, 'normalize：留空 → 60', String(mk('')));
  report(mk(0) === 0, 'normalize：0 保留', String(mk(0)));
  report(mk(45) === 45, 'normalize：45 保留', String(mk(45)));
  report(mk(-1) === 60, 'normalize：负数 → 60', String(mk(-1)));
  report(mk(2001) === 2000, 'normalize：超过 2000 → 夹到 2000', String(mk(2001)));
  report(mk(5000) === 2000, 'normalize：5000 → 2000（防误填大数卡住摘要）', String(mk(5000)));
  report(mk(undefined) === 60, 'normalize：缺省 → 60', String(mk(undefined)));
}

try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch {}

console.log(`\n${bad ? '✗' : '✓'} 共 ${checks} 项，失败 ${bad} 项`);
process.exit(bad ? 1 : 0);
