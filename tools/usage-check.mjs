/**
 * 用量账本 + 余额查询 + 状态工具里那两块的自检。
 *
 *   node tools/usage-check.mjs
 *
 * 全部离线：余额接口用假 `fetch` 打桩，绝不真的去问 DeepSeek ——
 * 那种测试会在别人机器上红（没网/没 key），最后大家都学会忽略它。
 */
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { UsageStore, pickUsage, localDay } from '../src/usage.mjs';
import { getBalance, summarizeBalance, isDeepSeek } from '../src/balance.mjs';

let bad = 0;
let checks = 0;
const report = (ok, label, note) => {
  checks += 1;
  if (!ok) bad += 1;
  console.log(`${ok ? '✓' : '✗'} ${label}${note ? ` → ${String(note).slice(0, 140)}` : ''}`);
};
const group = (t) => console.log(`\n===== ${t} =====`);

const PRICE = { currency: 'CNY', cacheHitPerM: 0.04, cacheMissPerM: 2, outputPerM: 8 };
const approx = (a, b, eps = 1e-9) => Math.abs(a - b) < eps;

// ---------------------------------------------------------------- 抠 token
group('从 usage 里抠 token');
{
  assert.deepEqual(pickUsage({ prompt_tokens: 100, completion_tokens: 10, prompt_cache_hit_tokens: 60 }), {
    in: 100,
    out: 10,
    cached: 60,
  });
  report(true, 'DeepSeek 的字段名');

  // OpenAI 风格：只有 prompt_tokens_details.cached_tokens
  assert.deepEqual(pickUsage({ prompt_tokens: 200, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 150 } }), {
    in: 200,
    out: 5,
    cached: 150,
  });
  report(true, 'OpenAI 风格 prompt_tokens_details.cached_tokens');

  // Anthropic 风格
  assert.deepEqual(pickUsage({ input_tokens: 80, output_tokens: 7, cache_read_input_tokens: 40 }), {
    in: 80,
    out: 7,
    cached: 40,
  });
  report(true, 'Anthropic 风格 input_tokens / cache_read_input_tokens');

  // 上游乱报：命中比输入还多，不能让它把命中率算成 120%
  const weird = pickUsage({ prompt_tokens: 10, completion_tokens: 1, prompt_cache_hit_tokens: 999 });
  assert.equal(weird.cached, 10, '命中数要被夹到输入以内');
  report(true, '命中数超过输入时被夹住');

  assert.deepEqual(pickUsage(null), { in: 0, out: 0, cached: 0 });
  report(true, '没有 usage 时返回全 0');
}

// ---------------------------------------------------------------- 记账
group('记账与汇总');
{
  const u = new UsageStore({ pricing: () => PRICE });
  // 没 usage 的调用（失败请求）不记，否则"调用次数"全是失败的
  assert.equal(u.record({ key: 'group:A', usage: null }), null);
  report(u.total().calls === 0, '没有 usage 的请求不计入');

  u.record({ key: 'group:A', usage: { prompt_tokens: 1000, completion_tokens: 100, prompt_cache_hit_tokens: 900 } });
  u.record({ key: 'group:A', usage: { prompt_tokens: 2000, completion_tokens: 50, prompt_cache_hit_tokens: 2000 } });
  u.record({ key: 'c2c:B', usage: { prompt_tokens: 100, completion_tokens: 10 } });

  const a = u.session('group:A');
  assert.equal(a.calls, 2);
  assert.equal(a.输入, 3000);
  assert.equal(a.输出, 150);
  assert.equal(a.缓存命中, 2900);
  assert.equal(a.未命中, 100);
  assert.equal(a.命中率, 96.7);
  report(true, '单会话累加正确（3000 入 / 150 出 / 命中率 96.7%）');

  // 钱：(2900*0.04 + 100*2 + 150*8) / 1e6
  const expect = (2900 * 0.04 + 100 * 2 + 150 * 8) / 1e6;
  assert.ok(approx(a.cost, expect), `cost ${a.cost} != ${expect}`);
  report(true, `按单价算钱正确（${a.cost.toFixed(6)} 元）`);

  const t = u.total();
  assert.equal(t.输入, 3100);
  assert.equal(t.输出, 160);
  report(true, '全局累计把多个会话加起来');

  const today = u.today();
  assert.equal(today.calls, 3);
  report(true, '今日 = 所有会话今天的合计');

  const byKey = u.byKey();
  assert.equal(byKey[0].key, 'group:A', '花费高的排前面');
  assert.equal(byKey.length, 2);
  report(true, '逐群列表按用量排序');

  assert.equal(u.session('group:不存在').calls, 0);
  report(true, '没出现过的会话返回空桶而不是崩');
}

// ---------------------------------------------------------------- 单价
group('没填单价');
{
  const u = new UsageStore({ pricing: () => ({}) });
  u.record({ key: 'group:A', usage: { prompt_tokens: 1000, completion_tokens: 100 } });
  const v = u.session('group:A');
  assert.equal(v.cost, 0);
  assert.equal(v.priced, false, '单价全 0 时要标记成"未设置单价"，页面才不会显示成花了 ¥0');
  report(true, '单价全 0 → priced=false');
}

// ---------------------------------------------------------------- 落盘
group('落盘与重载');
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usage-'));
  const file = path.join(dir, 'usage.json');
  const u1 = new UsageStore({ file, pricing: () => PRICE });
  u1.record({ key: 'group:A', usage: { prompt_tokens: 500, completion_tokens: 20, prompt_cache_hit_tokens: 400 } });
  u1.save();

  const u2 = new UsageStore({ file, pricing: () => PRICE });
  const v = u2.session('group:A');
  assert.equal(v.calls, 1);
  assert.equal(v.输入, 500);
  assert.equal(v.缓存命中, 400);
  report(true, '重启后账本还在（不是从 trace 现算）');

  // 账本文件里不能出现会话原文以外的东西，且不能巨大
  const raw = fs.readFileSync(file, 'utf8');
  assert.ok(raw.length < 2000, `账本不该这么大：${raw.length}`);
  assert.ok(!raw.includes('prompt_tokens'), '账本只存数字，不存 usage 原文');
  report(true, '账本只存数字，体积很小');
  fs.rmSync(dir, { recursive: true, force: true });
}

// ---------------------------------------------------------------- 日期
group('按本地日期分桶');
{
  const now = new Date();
  const today = localDay(now);
  assert.match(today, /^\d{4}-\d{2}-\d{2}$/);
  // 跨日边界：本地 00:00:01 必须归到当天，而不是 UTC 的前一天
  const midnight = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 1).getTime();
  assert.equal(localDay(midnight), today);
  report(true, '本地 00:00 之后算"今天"（不用 UTC，否则北京时间 0~8 点会算到昨天）');
}

// ---------------------------------------------------------------- 余额
group('余额查询（假 fetch）');
{
  const realFetch = globalThis.fetch;
  const calls = [];
  const stub = (res) => {
    globalThis.fetch = async (url, init) => {
      calls.push({ url: String(url), init });
      return res(String(url), init);
    };
  };

  assert.equal(isDeepSeek('https://api.deepseek.com'), true);
  assert.equal(isDeepSeek('https://api.deepseek.com/v1'), true);
  assert.equal(isDeepSeek('https://api.openai.com/v1'), false);
  assert.equal(isDeepSeek(''), false);
  report(true, '只认 DeepSeek 官方域名');

  // 非 DeepSeek：必须明确说"不支持"，而不是打一个注定 404 的请求
  calls.length = 0;
  stub(() => new Response('{}', { status: 200 }));
  const no = await getBalance({ baseUrl: 'https://api.openai.com/v1', apiKey: 'sk-x' });
  assert.equal(no.ok, false);
  assert.equal(no.supported, false);
  assert.equal(calls.length, 0, '不支持的提供商不该发请求');
  assert.match(summarizeBalance(no), /不支持查询余额/);
  report(true, '别的提供商：不发请求，直接说"不支持查询余额"');

  // DeepSeek：地址要拼对（/user/balance，不是 /v1/user/balance）
  calls.length = 0;
  stub(() =>
    new Response(
      JSON.stringify({
        is_available: true,
        balance_infos: [
          { currency: 'CNY', total_balance: '12.34', granted_balance: '2.00', topped_up_balance: '10.34' },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    ),
  );
  const ok = await getBalance({ baseUrl: 'https://api.deepseek.com/v1', apiKey: 'sk-test', force: true });
  assert.equal(ok.ok, true);
  assert.equal(calls[0].url, 'https://api.deepseek.com/user/balance');
  assert.equal(calls[0].init.headers.authorization, 'Bearer sk-test');
  assert.equal(ok.balances[0].total, 12.34);
  assert.equal(summarizeBalance(ok), '¥12.34');
  report(true, `地址拼对 + 解析正确（${calls[0].url} → ¥12.34）`);

  // 401 要说人话
  stub(() => new Response('{"error":"bad key"}', { status: 401 }));
  const bad401 = await getBalance({ baseUrl: 'https://api.deepseek.com', apiKey: 'sk-bad', force: true });
  assert.equal(bad401.ok, false);
  assert.match(bad401.note, /API Key 无效/);
  report(true, '401 直接说 Key 无效');

  // 没填 key 不打请求
  calls.length = 0;
  const noKey = await getBalance({ baseUrl: 'https://api.deepseek.com', apiKey: '   ' });
  assert.equal(noKey.ok, false);
  assert.equal(calls.length, 0);
  report(true, '没填 key 时不发请求');

  // 网络炸了也不能抛出去（工具里是 await，抛出去会把整轮打成失败）
  globalThis.fetch = async () => {
    throw new Error('ECONNREFUSED');
  };
  const boom = await getBalance({ baseUrl: 'https://api.deepseek.com', apiKey: 'sk-x', force: true });
  assert.equal(boom.ok, false);
  assert.match(boom.note, /ECONNREFUSED/);
  report(true, '网络错误被接住，不向上抛');

  globalThis.fetch = realFetch;
}

console.log(`\n${bad ? `✗ ${bad}/${checks} 项失败` : `✓ 全部通过（${checks} 项）`}`);
process.exit(bad ? 1 : 0);
