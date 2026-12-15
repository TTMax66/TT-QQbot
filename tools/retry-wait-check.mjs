/**
 * `qq_reply` 等自动重试结果再回执。
 *
 *   node tools/retry-wait-check.mjs
 *
 * 背景（用户 2026-12-15）：第一次 POST 遇到 `fetch failed` 时，旧回执立刻写
 * 「投递失败，已进入自动重试」，模型以为没发出去又补一句道歉；0.8 秒后自动
 * 重试其实已经把原消息发成功了。现在 `flushReply` 必须等重试尘埃落定：
 *  · 重试成功 → `sent:1 / retried:0`，回执是「已发出」；
 *  · 两次重试都失败 → `failed:1 / retried:0`，才是真的没发出去；
 *  · 轮末投递（`deliver`）保持异步重试，不拖慢一轮收尾。
 */
import fs from 'node:fs';
import path from 'node:path';

import { loadConfig, normalize, deepMerge } from '../src/config.mjs';
import { Engine } from '../src/engine.mjs';

const TMP = path.join(process.cwd(), '.tmpcheck', 'retry-wait');
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });

const loaded = loadConfig();
const config = normalize(
  deepMerge(loaded.config, {
    enabled: false,
    storageDir: TMP,
    timing: { groupDelaySec: 0, mentionDelaySec: 0, c2cDelaySec: 0 },
    model: { baseUrl: 'http://127.0.0.1:1/v1', apiKey: 'sk-test', model: 'test-model', stream: false, vision: { mode: 'off' } },
    console: { enabled: false, traceEnabled: false },
  }),
);

const logs = [];
const engine = new Engine({ config, log: (m) => logs.push(m) });

const sends = [];
const plans = new Map();
const used = new Set();
engine.sender = {
  stats: {},
  send: async (p) => {
    const k = String(p.conversationKey ?? '');
    const mode = plans.get(k);
    if (mode === 'once' && !used.has(k)) {
      used.add(k);
      return { ok: false, hint: '网络错误：fetch failed（ENOTFOUND）' };
    }
    if (mode === 'always') return { ok: false, hint: '网络错误：fetch failed（ENOTFOUND）' };
    sends.push({ k, text: String(p.text ?? '') });
    return { ok: true, mode: 'passive', data: { id: `m${sends.length}` } };
  },
};
engine.api = {
  recall: async () => ({ ok: true }),
  uploadMedia: async () => ({ ok: true, data: { file_info: 'x' } }),
};

let failed = 0;
function report(ok, label, extra = '') {
  if (ok) console.log(`  ✓ ${label}${extra ? `（${extra}）` : ''}`);
  else {
    failed += 1;
    console.log(`  ✗ ${label}${extra ? `（${extra}）` : ''}`);
  }
}

async function queue(key, text) {
  engine.bufferFor(key).push({ kind: 'text', text, origin: 'model' });
}
const conv = (id) => ({ scene: 'group', targetId: id });

// —— 1. 第一次失败、重试成功：必须等出成功结果 ——
{
  const key = 'group:A';
  plans.set(key, 'once');
  await queue(key, '第一次网络抖动');
  const t0 = Date.now();
  const r = await engine.flushReply(key, { ...conv('A') }, 't-A');
  const ms = Date.now() - t0;
  report(ms >= 700, '确实等了重试（没有立刻回失败回执）', `${ms}ms`);
  report(Number(r.sent) === 1, '回执是已发出 1 条', `sent=${r.sent}`);
  report(Number(r.retried) === 0, '回执里没有“还在重试”', `retried=${r.retried}`);
  report(Number(r.failed) === 0, '回执里没有失败', `failed=${r.failed}`);
  report(!engine.retryTimers.has(key), '重试定时器已清掉，不会再后台重复发');
  report(sends.filter((s) => s.k === key && s.text === '第一次网络抖动').length === 1, '消息只发成功一次');
  report(logs.some((l) => l.includes('等 0.8s 的重试结果')), '日志写了在等重试结果');
}

// —— 2. 两次重试都失败：才允许回执“没发出去” ——
{
  const key = 'group:B';
  plans.set(key, 'always');
  await queue(key, '永远发不出去');
  const t0 = Date.now();
  const r = await engine.flushReply(key, { ...conv('B') }, 't-B');
  const ms = Date.now() - t0;
  report(ms >= 2000, '两次重试都等完了', `${ms}ms`);
  report(Number(r.sent) === 0, '没有假报成功', `sent=${r.sent}`);
  report(Number(r.retried) === 0, '不再是“正在重试”的中间态', `retried=${r.retried}`);
  report(Number(r.failed) === 1, '最终判定为失败', `failed=${r.failed}`);
  report(!engine.retryTimers.has(key), '失败后也没有遗留定时器');
  report(logs.some((l) => l.includes('发送失败（文字）')), '失败日志仍在');
}

// —— 3. 轮末投递保持异步：不拖慢收尾 ——
{
  const key = 'group:C';
  plans.set(key, 'once');
  await queue(key, '轮末异步重试');
  const t0 = Date.now();
  const r = await engine.deliver(key, conv('C'), null);
  const ms = Date.now() - t0;
  report(ms < 700, '轮末投递没有等重试', `${ms}ms`);
  report(Number(r.retried) === 1, '轮末回执仍是“已进入自动重试”', `retried=${r.retried}`);
  report(engine.retryTimers.has(key), '轮末重试定时器已挂上');
  await new Promise((res) => setTimeout(res, 1000));
  report(sends.some((s) => s.k === key && s.text === '轮末异步重试'), '后台定时器把消息发出去了');
  report(!engine.retryTimers.has(key), '后台定时器跑完后自己清掉了');
}

engine.stop();
fs.rmSync(TMP, { recursive: true, force: true });

console.log(failed ? `\n✗ ${failed} 项失败` : '\n✓ 全部通过');
process.exit(failed ? 1 : 0);
