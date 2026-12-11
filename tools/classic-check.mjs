/**
 * 原版对话记录页（classic console）的路由自检。
 *
 *   node tools/classic-check.mjs
 *
 * 这个页面是从插件原样搬过来的（`classic/page.html` 86KB + `classic-console.mjs`），
 * 搬过来最大的风险不是解析，而是**挂载方式变了却没验证**：
 * 插件里靠 `ctx.webServer.register`，这里靠一个 Map 精确匹配 pathname。
 * 所以这里真起一个 http server，用真的 HTTP 请求打每一个端点。
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, normalize, deepMerge } from '../src/config.mjs';
import { Engine } from '../src/engine.mjs';
import { startConsole } from '../src/web/server.mjs';

let bad = 0;
let checks = 0;
const report = (ok, label, note) => {
  checks += 1;
  if (!ok) bad += 1;
  console.log(`${ok ? '✓' : '✗'} ${label}${note ? ` → ${String(note).slice(0, 120)}` : ''}`);
};

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-classic-'));
const loaded = loadConfig();
const base = normalize(
  deepMerge(loaded.config, {
    enabled: false,
    storageDir: tmpRoot,
    model: { apiKey: 'sk-test' },
    console: { enabled: true, port: 0, open: false, token: '', traceEnabled: true },
  }),
);

async function boot(overrides = {}) {
  const config = normalize(deepMerge(base, overrides));
  const log = () => {};
  const engine = new Engine({ config, log });
  // 造一点数据，否则 overview 是空的、测不出"有会话"的分支
  engine.archive.append('group:CLS1', { t: 'in', ts: Date.now(), who: '群友', text: '自检用的一条群聊记录' });
  engine.archive.append('group:CLS1', { t: 'out', ts: Date.now(), who: '鱼鱼', self: true, text: '自检用的一条回复' });
  engine.memory.add({ kind: 'fact', text: '自检：档案里的一条', scope: 'group:CLS1', actor: { openid: 'U9', name: '群友' } });
  // 造一卷历史：`set` 写正文，再 `sealNow` 收进旧卷（方法名就是 set，不是 setCurrent）
  engine.summaries.set('group:CLS1', {
    text: '自检的旧卷正文内容，长度要够否则 chars 会是 0',
    turns: 3,
    cursor: 0,
  });
  engine.summaries.sealNow('group:CLS1', { reason: '自检封卷' });
  /**
   * 封卷后**必须还有正文**（接续），不能变成空串。
   *
   * 空串会让 `get()` 返回 null → `buildSystemContext()` 里【长期摘要】
   * 整段消失 → system[1] 从 1313 字掉到 508 字 → DeepSeek 前缀缓存
   * 从第 1 条消息之后全部作废（实测一次丢 3609 token）。
   */
  const afterSeal = engine.summaries.get('group:CLS1');
  report(Boolean(afterSeal?.text), '封卷后仍有接续正文（不会把摘要清空）', `长度 ${afterSeal?.text?.length ?? 0}`);
  report(afterSeal?.text !== '', '封卷后 get() 不返回 null（system[1] 形状稳定）');
  const con = await startConsole({ config, engine, log, saveConfig: () => ({}) });
  const port = Number(new URL(con.url).port || 0);
  return { config, engine, con, port };
}

const get = async (port, p, headers = {}) => {
  const r = await fetch(`http://127.0.0.1:${port}${p}`, { headers });
  const text = await r.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* 页面就是 HTML */
  }
  return { status: r.status, text, json };
};
const post = async (port, p, body, headers = {}) => {
  const r = await fetch(`http://127.0.0.1:${port}${p}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body ?? {}),
  });
  const text = await r.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* ignore */
  }
  return { status: r.status, text, json };
};

// ============================================================ 无 token
{
  const { con, port } = await boot();
  try {
    const page = await get(port, '/qq-channel/console');
    report(page.status === 200, '原版页能打开', page.status);
    report(page.text.includes('/qq-channel/console/api'), '页面里写着 API 前缀', page.text.length);
    report(page.text.length > 60000, '页面是全的（不是截断的壳）', `${page.text.length} 字节`);

    const ov = await get(port, '/qq-channel/console/api/overview');
    report(ov.json?.ok === true, 'overview 接口 ok', JSON.stringify(ov.json).slice(0, 80));
    report((ov.json?.conversations?.length ?? 0) >= 1, 'overview 列出会话', ov.json?.conversations?.length);

    const key = ov.json?.conversations?.[0]?.key;
    report(Boolean(key), '拿得到会话 key', key);

    const msgs = await get(port, `/qq-channel/console/api/messages?key=${encodeURIComponent(key)}&limit=20`);
    report(msgs.json?.ok === true, 'messages 接口 ok');
    report((msgs.json?.records?.length ?? 0) >= 1, 'messages 有记录', msgs.json?.records?.length);

    const sum = await get(port, `/qq-channel/console/api/summary?key=${encodeURIComponent(key)}`);
    report(sum.json?.ok === true, 'summary 接口 ok');
    /**
     * 卷的 `chars` 曾经缺失，页面读 `v.chars` 显示成「0 字」——
     * 数据里明明有 800 字。现在服务端会补，这里钉住。
     */
    const vol = sum.json?.volumes?.[0];
    report(vol != null, 'summary 有旧卷', JSON.stringify(vol)?.slice(0, 60));
    report(Number(vol?.chars) > 0, '**旧卷的 chars 不是 0**', `chars=${vol?.chars} 正文=${String(vol?.text ?? '').length} 字`);

    for (const p of ['memory', 'people', 'reminders']) {
      const r = await get(port, `/qq-channel/console/api/${p}`);
      report(r.json?.ok === true, `${p} 接口 ok`, JSON.stringify(r.json).slice(0, 60));
    }

    const mem = await get(port, '/qq-channel/console/api/memory');
    report((mem.json?.entries?.length ?? mem.json?.total ?? 0) >= 1, 'memory 里有造的那条', mem.json?.total ?? mem.json?.entries?.length);

    // 新版自己的总览页仍要能开，且 classic 入口可用
    const st = await get(port, '/api/status');
    report(st.json?.classic?.available === true, '新版 /api/status 报 classic 可用');
    report(String(st.json?.classic?.url ?? '').includes('/qq-channel/console'), 'classic.url 指向原版页', st.json?.classic?.url);

    const idx = await get(port, '/');
    report(idx.status === 200 && /<!doctype/i.test(idx.text), '新版后台首页仍正常', idx.status);
  } finally {
    await con.close();
  }
}

// ============================================================ 有 token
{
  /**
   * 配了 `console.token` 之后，**原版页和它的接口也必须要求 token**。
   * 原版页前端靠 `withQs()` 把 `location.search` 原样带到每个 fetch 上，
   * 所以从新版入口点过来（url 已带 ?token=）是能用的；
   * 直接裸访问则必须 401 —— 这条以前没人验过。
   */
  const { con, port } = await boot({ console: { enabled: true, port: 0, open: false, token: 'sekret' } });
  try {
    const noTok = await get(port, '/qq-channel/console');
    report(noTok.status === 401, '**配了 token 后原版页裸访问被拒**', noTok.status);

    const withTok = await get(port, '/qq-channel/console?token=sekret');
    report(withTok.status === 200, '带 token 能打开原版页', withTok.status);

    const apiNo = await get(port, '/qq-channel/console/api/overview');
    report(apiNo.status === 401, '**原版页的接口也校验 token**', apiNo.status);

    const apiYes = await get(port, '/qq-channel/console/api/overview?token=sekret');
    report(apiYes.json?.ok === true, '带 token 的接口能用', apiYes.status);

    const postNo = await post(port, '/qq-channel/console/api/memory', { action: 'add', kind: 'fact', text: 'x' });
    report(postNo.status === 401, '**写接口也要 token**', postNo.status);

    const st = await get(port, '/api/status?token=sekret');
    report(
      String(st.json?.classic?.url ?? '').includes('token=sekret'),
      '**入口 url 会自动带上 token（否则点过去 401）**',
      st.json?.classic?.url,
    );
  } finally {
    await con.close();
  }
}

// ============================================================ 关掉时降级
{
  /**
   * `console.classic: false` 是给"不想开原版页"的人用的。
   * 关掉后新版不能崩，只能把入口标成不可用。
   */
  const { con, port } = await boot({ console: { enabled: true, port: 0, open: false, token: '', classic: false } });
  try {
    const st = await get(port, '/api/status');
    report(st.json?.classic?.available === false, '关掉后 available 是 false', JSON.stringify(st.json?.classic));
    report(Boolean(st.json?.classic?.note), '关掉后给出原因', st.json?.classic?.note);
    const page = await get(port, '/qq-channel/console');
    report(page.status === 404, '关掉后原版页 404', page.status);
    const idx = await get(port, '/');
    report(idx.status === 200, '新版首页不受影响');
  } finally {
    await con.close();
  }
}

// ============================================================ 网页正文折叠
{
  /**
   * `web_fetch` 一次回几十 KB 正文，留在历史里后面每一轮都重新传一遍。
   * `collapseWeb()` 在轮末把它折成一行（保留链接），但**不能删消息** ——
   * tool 消息和 assistant 的 tool_calls 必须成对，删了接口直接 400。
   */
  const { Session } = await import('../src/sessions.mjs');
  const s = new Session({ key: 'group:CLS1' });
  const body = `【https://news.cctv.com/china/】HTTP 200｜text/html｜58KB\n${'中国新闻正文'.repeat(2000)}`;
  s.pushAssistantToolCalls({ content: '', toolCalls: [{ id: 'c1', name: 'web_fetch', args: { url: 'https://news.cctv.com/china/' } }] });
  s.pushToolResult({ toolCallId: 'c1', name: 'web_fetch', content: body });
  report(s.length === 2, '折叠前两条消息都在（assistant + tool）', s.length);

  const folded = s.collapseWeb();
  report(folded === 1, '折了 1 条网页正文', folded);
  report(s.length === 2, '**折叠后消息条数不变（删了会 400）**', s.length);
  const toolMsg = s.messages[1];
  report(String(toolMsg.content).includes('https://news.cctv.com/china/'), '**保留了链接**', String(toolMsg.content).slice(0, 60));
  report(String(toolMsg.content).length < 400, '正文已经收掉', String(toolMsg.content).length);
  report(toolMsg.tool_call_id === 'c1', 'tool_call_id 没被破坏', toolMsg.tool_call_id);
  report(Object.keys(s.messages[0].tool_calls[0]).length > 0, 'assistant 的 tool_calls 还在');

  // 短结果不该被动（信息价值 > 省下的那几个字节）
  const s2 = new Session({ key: 'group:CLS2' });
  s2.pushAssistantToolCalls({ content: '', toolCalls: [{ id: 'c2', name: 'web_search', args: {} }] });
  s2.pushToolResult({ toolCallId: 'c2', name: 'web_search', content: '1. 标题\n2. 标题' });
  report(s2.collapseWeb() === 0, '短结果不折叠', s2.messages[1].content);

  // fs 读文件不该折（读了就是要反复引用）
  const s3 = new Session({ key: 'group:CLS3' });
  s3.pushAssistantToolCalls({ content: '', toolCalls: [{ id: 'c3', name: 'fs', args: { action: 'read' } }] });
  s3.pushToolResult({ toolCallId: 'c3', name: 'fs', content: 'x'.repeat(3000) });
  report(s3.collapseWeb() === 0, '**fs 读文件不折叠**（要反复引用）', s3.messages[1].content.length);

  /**
   * `qq_channel_status` 也要折，但**不设长度门槛**：它是几千字的 JSON，
   * 而且价值只在查询的那一刻（用户 m13044 要求"跟图片一样，跨轮折叠"）。
   * 这里特意造一个很短的返回，验证它照样被折 —— 这是它跟网页类工具的区别。
   */
  const s4 = new Session({ key: 'group:CLS4' });
  s4.pushAssistantToolCalls({
    content: '',
    toolCalls: [{ id: 'c4', name: 'qq_channel_status', args: {} }],
  });
  s4.pushToolResult({
    toolCallId: 'c4',
    name: 'qq_channel_status',
    content: JSON.stringify({ 连接: '在线', 用量: { 本会话: { calls: 3 } }, 余额: { 结果: '¥12.00' } }, null, 2),
  });
  report(s4.collapseWeb() === 1, '**状态查询结果（短）也折叠**', s4.messages[1].content);
  const stMsg = String(s4.messages[1].content);
  report(/当时查了：连接、用量、余额/.test(stMsg), '折叠后留下"查过哪些项"', stMsg);
  report(stMsg.length < 200, '折叠后很短（不再每轮白传几千字）', stMsg.length);
  report(s4.messages[1].tool_call_id === 'c4', '状态折叠也没破坏 tool_call_id');

  // qq_lookup 恰好相反：查到的"谁是谁"后面几轮还要引用，绝不能折
  const s5 = new Session({ key: 'group:CLS5' });
  s5.pushAssistantToolCalls({ content: '', toolCalls: [{ id: 'c5', name: 'qq_lookup', args: { what: 'people' } }] });
  s5.pushToolResult({ toolCallId: 'c5', name: 'qq_lookup', content: 'x'.repeat(3000) });
  report(s5.collapseWeb() === 0, '**qq_lookup 不折叠**（后面还要引用）', s5.messages[1].content.length);
}

// ============================================================ 追踪清空 / 修剪
{
  const { engine, con, port } = await boot();
  try {
    /**
     * **先真造几条记录**。第一版忘了这一步，`entries` 本来就是 0，
     * 「清空后总数归零」当然通过 —— 那测的是空气。断言绿和覆盖到是两件事。
     */
    for (let i = 0; i < 3; i += 1) {
      const id = engine.tracer.begin({ kind: 'chat', key: 'group:CLS1', request: { messages: [{ role: 'user', content: `自检 ${i}` }] } });
      engine.tracer.end(id, { ok: true, usage: { prompt_cache_hit_tokens: 10, prompt_cache_miss_tokens: 5 } });
    }
    engine.tracer.beginTurn({ key: 'group:CLS1', turnId: 't-cls', inbound: [], reason: '自检' });

    const before = await get(port, '/api/traces?limit=200');
    report(before.json?.ok === true, 'traces 接口可用');
    report(before.json?.total === 3, '**先造出 3 条真实记录**', before.json?.total);
    report(typeof before.json?.total === 'number', '**返回总数**（不然页面不知道还有多少没显示）', before.json?.total);
    report(typeof before.json?.keepDays === 'number', '返回保留天数', before.json?.keepDays);
    report(before.json?.keepDays === 7, '默认保留 7 天', before.json?.keepDays);

    const limited = await get(port, '/api/traces?limit=2');
    report(limited.json?.shown === 2 && limited.json?.total === 3, '**limit 只限制显示条数，total 仍是全量**', `${limited.json?.shown}/${limited.json?.total}`);

    const cleared = await post(port, '/api/clearTraces', { disk: false });
    report(cleared.json?.ok === true, 'clearTraces 可用', JSON.stringify(cleared.json?.cleared));
    report(cleared.json?.cleared?.entries === 3, '**真删掉了 3 条**（不是删空气）', JSON.stringify(cleared.json?.cleared));

    const after = await get(port, '/api/traces?limit=200');
    report(after.json?.total === 0, '**清空后总数归零**', after.json?.total);
  } finally {
    await con.close();
  }
}

// ============================================================ 追踪文件按天清理
{
  const { Tracer } = await import('../src/trace.mjs');
  const dir = path.join(tmpRoot, 'trace-prune');
  fs.mkdirSync(dir, { recursive: true });
  const day = (ago) => new Date(Date.now() - ago * 86400000).toISOString().slice(0, 10);
  for (const ago of [1, 5, 30, 90]) fs.writeFileSync(path.join(dir, `${day(ago)}.jsonl`), '{}\n');
  const tr = new Tracer({ dir, limit: 50, log: () => {} });
  const removed = tr.pruneDays(7);
  const left = tr.listDays().sort();
  report(removed === 2, '删掉 2 个超过 7 天的文件（30 天 / 90 天）', removed);
  report(left.length === 2, '留下 2 个（1 天 / 5 天）', left.join(','));
  report(left.includes(day(1)) && left.includes(day(5)), '留下的是新的那两个', left.join(','));
  report(tr.pruneDays(0) === 0, 'keepDays 传 0 按 7 天算，不误删', tr.listDays().length);
}

try {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
} catch {
  /* 清理失败不影响结论 */
}
console.log(`\n共 ${checks} 项，${bad ? `${bad} 项失败` : '全部通过'}`);
process.exit(bad ? 1 : 0);
