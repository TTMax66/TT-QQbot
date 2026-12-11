/**
 * 追踪落盘 / 恢复自检：造一轮假记录 → 落盘 → 用新实例读回。
 *
 *   node tools/trace-check.mjs
 *
 * 验证的是「重启后后台还能看到上一轮的完整链路」这件事。
 */
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { Tracer } from '../src/trace.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'trace-check-'));
const key = 'group:DEMO';
const log = (m) => console.log('  ·', m);

// —— 第一段：写 ——
const a = new Tracer({ dir, limit: 50, log });
const turnId = a.beginTurn({
  key,
  inbound: [{ msgId: 'm1', who: '甲', text: '在吗' }],
  reason: '攒批',
  scene: 'group',
});
const rid = a.begin({
  kind: 'chat',
  key,
  turnId,
  label: '第 1 次请求',
  url: 'https://api.deepseek.com/chat/completions',
  request: { model: 'deepseek-chat', messages: [{ role: 'system', content: '人设' }] },
});
a.tool({ key, turnId, name: 'qq_reply', args: { text: '在的' }, result: '已排队 1 条', ok: true, durationMs: 3 });
a.end(rid, {
  text: '（调用了工具）',
  toolCalls: [{ id: 'call_1', name: 'qq_reply', args: { text: '在的' } }],
  usage: { prompt_tokens: 1200, completion_tokens: 30, prompt_cache_hit_tokens: 1024 },
  ok: true,
  durationMs: 880,
});
a.delivered({ turnId, items: [{ kind: 'text', text: '在的' }] });
/**
 * 轮次终态要能写回去。
 *
 * `beginTurn()` 返回的是轮次 id，而 `end()` 只认请求条目（entries）的 uuid ——
 * 以前 `runTurn` 拿 turnId 去调 `end()`，静默失败，轮次的
 * ok/text/delivered/sent/error 全丢，后台「轮次」页永远显示"进行中"。
 */
a.endTurn(turnId, { ok: true, text: '在的', delivered: true, sent: 1, durationMs: 1500 });

// —— 第二段：读（模拟重启）——
const b = new Tracer({ dir, limit: 50, log });
const restored = b.restore();
const t = b.getTurn(turnId);

const checks = [
  ['恢复了 1 轮', restored === 1],
  ['轮次还在', Boolean(t)],
  ['轮次终态 ok', t?.ok === true],
  ['轮次终态 text', t?.text === '在的'],
  ['轮次终态 delivered', t?.deliveredOk === true],
  ['轮次终态 sent', t?.sent === 1],
  ['入站消息还原', (t?.inbound?.length ?? 0) === 1],
  ['请求体还原', Boolean(t?.requests?.[0]?.request?.messages?.[0]?.content === '人设')],
  ['工具调用还原', t?.tools?.[0]?.name === 'qq_reply'],
  ['投递记录还原', t?.delivered?.[0]?.text === '在的'],
  ['usage 还原', t?.requests?.[0]?.usage?.prompt_cache_hit_tokens === 1024],
  // 「模型调用追踪」页读的是 entries，以前 restore 不重建它，页面重启后恒为空
  ['请求列表(entries)还原', b.list({ key, limit: 10 }).length === 1],
  ['entries 能按 id 取到完整请求体', Boolean(b.get(rid)?.request?.messages?.[0]?.content === '人设')],
  ['entries 里有 usage', b.get(rid)?.usage?.prompt_cache_hit_tokens === 1024],
  ['entries 里有工具调用', (b.get(rid)?.toolCalls?.length ?? 0) === 1],
];

/**
 * 命中率汇总（`aggregate`）。
 *
 * 这段是给"改了 system 段/封卷逻辑之后，命中率到底有没有上去"做判据的，
 * 算错了会直接把人带到沟里，所以边界都要钉住：
 *  · 只统计带 usage 的请求（没有 prompt 的不该被当成 0% 命中）；
 *  · `prompt_cache_miss_tokens` 缺省时用 `prompt_tokens - hit` 兜底；
 *  · 过滤条件要真的生效。
 */
{
  const t2 = new Tracer({ dir: '', limit: 100, log: () => {} });
  const mk = (id, key2, hit2, miss2, at) =>
    t2.entries.push({
      id,
      at,
      key: key2,
      usage: { prompt_tokens: hit2 + miss2, prompt_cache_hit_tokens: hit2, completion_tokens: 1 },
    });
  mk('a', 'group:A', 1000, 100, 1);
  mk('b', 'group:A', 2000, 50, 2);
  mk('c', 'group:B', 0, 800, 3);
  // 缺 miss 字段：必须用 prompt_tokens - hit 兜底，不能当 0
  t2.entries.push({ id: 'd', at: 4, key: 'group:A', usage: { prompt_tokens: 500, prompt_cache_hit_tokens: 400, completion_tokens: 1 } });
  /** 没有 usage 的记录**不该计入**（否则整体命中率被稀释成 0）。 */
  t2.entries.push({ id: 'e', at: 5, key: 'group:A', usage: null });

  const all = t2.aggregate({});
  const onlyA = t2.aggregate({ key: 'group:A' });
  checks.push(
    ['汇总只数带 usage 的请求', all.calls === 4],
    ['汇总 token 求和正确', all.hit === 3400 && all.miss === 1050],
    ['缺 miss 字段时用 prompt_tokens-hit 兜底', all.series.find((s) => s.id === 'd')?.miss === 100],
    ['总命中率按 token 加权（不是各条的算术平均）', all.rate === 76.4],
    ['汇总能按会话过滤', onlyA.calls === 3 && onlyA.miss === 250],
    ['未命中最多的排在前面', all.worst[0]?.id === 'c' && all.worst[0]?.miss === 800],
    ['series 与 entries 对齐（可用于画图）', all.series.length === 4 && all.series.every((s) => s.rate !== null)],
  );
}

let bad = 0;
for (const [name, ok] of checks) {
  if (!ok) bad += 1;
  console.log(`${ok ? '✓' : '✗'} ${name}`);
}

const hit = t?.requests?.[0]?.usage;
if (hit) {
  const rate = ((hit.prompt_cache_hit_tokens / hit.prompt_tokens) * 100).toFixed(0);
  console.log(`  缓存命中率算得出来：${rate}%`);
}

fs.rmSync(dir, { recursive: true, force: true });
console.log(bad ? `\n有 ${bad} 项没通过` : '\n追踪落盘 / 恢复正常');
process.exit(bad ? 1 : 0);
