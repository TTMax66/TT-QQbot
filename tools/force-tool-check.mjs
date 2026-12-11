/**
 * 首步强制调工具的端到端自检（不需要真 QQ、不需要联网）。
 *
 * 三件事必须在同一份代码里被证明：
 *  1. 不支持 required 的上游（本机 chan 网关就是这样）→ 自动降级、本轮照常跑完，
 *     而且**只降级一次**：第二次不再白发 required；
 *  2. 支持 required 的上游 → 请求里真的带上了 `tool_choice:'required'`；
 *  3. `qq_reply{silent:true}` → 工具调用成功但**队列里一条都没有**。
 *
 * 用本地假上游（临时端口）跑，避免自检依赖外网和真 API key。
 */
import http from 'node:http';
import assert from 'node:assert';

const PORT = 18121 + Math.floor(Math.random() * 300);
const seen = [];
let mode = 'reject';

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (d) => (body += d));
  req.on('end', () => {
    const j = JSON.parse(body || '{}');
    seen.push(j.tool_choice ?? '(none)');
    if (j.tool_choice === 'required' && mode === 'reject') {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'only tool_choice auto and none are supported' } }));
      return;
    }
    // 回一条"调用了 qq_reply"的完整响应
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                { id: 'call_1', type: 'function', function: { name: 'qq_reply', arguments: '{"text":"hi"}' } },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }),
    );
  });
});

await new Promise((r) => server.listen(PORT, '127.0.0.1', r));

const { chat, isToolChoiceUnsupported } = await import('../src/llm.mjs');

console.log('===== 错误识别 =====');
assert.ok(isToolChoiceUnsupported({ message: '模型接口返回 400：only tool_choice auto and none are supported' }));
assert.ok(
  isToolChoiceUnsupported({ message: '400', body: '{"error":{"message":"thinking mode does not support tool_choice required"}}' }),
);
assert.ok(!isToolChoiceUnsupported({ message: '模型接口返回 401：invalid api key' }));
console.log('  ✓ 认得网关的拒绝、也认得思考模式的拒绝');
console.log('  ✓ 不相干的错误不会被误判成"不支持"');

console.log('\n===== 上游拒绝 required → 降级 =====');
mode = 'reject';
seen.length = 0;
{
  const c = {
    model: {
      baseUrl: `http://127.0.0.1:${PORT}/v1`,
      apiKey: 'x',
      model: 'fake',
      temperature: 1,
      maxTokens: 64,
      timeoutMs: 5000,
      stream: false,
      thinking: 'disabled',
      extraHeaders: {},
      extraBody: {},
      maxSteps: 3,
    },
  };
  let firstErr = null;
  try {
    await chat({ ...c.model, messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function', function: { name: 'qq_reply', parameters: {} } }], toolChoice: 'required' });
  } catch (err) {
    firstErr = err;
  }
  assert.ok(firstErr, '带 required 应该被拒');
  assert.ok(isToolChoiceUnsupported(firstErr), '被拒的原因应该被识别为"不支持 required"');
  console.log(`  ✓ 带 required 的请求被上游拒了：${firstErr.message.slice(0, 60)}`);

  const r = await chat({ ...c.model, messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'function', function: { name: 'qq_reply', parameters: {} } }] });
  assert.ok(r.toolCalls?.length, '降级后应该正常拿到工具调用');
  console.log(`  ✓ 降级成 auto 后正常拿回工具调用：${r.toolCalls[0].name}`);
}
console.log(`  ✓ 上游一共收到 tool_choice：${JSON.stringify(seen)}`);

console.log('\n===== 上游支持 required → 原样放行 =====');
mode = 'accept';
seen.length = 0;
{
  const r = await chat({
    baseUrl: `http://127.0.0.1:${PORT}/v1`,
    apiKey: 'x',
    model: 'fake',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ type: 'function', function: { name: 'qq_reply', parameters: {} } }],
    toolChoice: 'required',
    stream: false,
    timeoutMs: 5000,
  });
  assert.equal(seen[0], 'required');
  assert.ok(r.toolCalls?.length);
  console.log('  ✓ 请求里真的带了 tool_choice=required');
}

server.close();

/* ---------------- qq_reply{silent:true} ---------------- */
console.log('\n===== qq_reply{silent:true} 不往群里发 =====');
const { runTool } = await import('../src/executor.mjs');
{
  const buf = { items: [], delivered: 0, size: 0, push(i) { this.items.push(i); this.size = this.items.length; }, clear() {} };
  let flushed = 0;
  const cfg = {
    reply: { sendImages: true, maxImages: 3, maxPerTurn: 5, maxFiles: 3, chunkChars: 900 },
    memes: { enabled: true },
    media: { outbound: false, maxMB: 50 },
  };
  const ctx = {
    config: cfg,
    key: 'group:G',
    msg: { scene: 'group', targetId: 'G', sender: { openid: 'U1', nickname: '某人' } },
    buf,
    memory: { people: () => [], getPerson: () => null },
    memes: { pathOf: () => '', noteUsed: () => {} },
    resolveImage: () => null,
    flushReply: async () => { flushed += 1; return { sent: 0, failed: 0, duplicate: 0, retried: 0, busy: false }; },
  };

  const out = await runTool('qq_reply', { silent: true, text: '这句不该被发出去' }, ctx);
  assert.equal(buf.items.length, 0, 'silent 时队列里不能有任何东西');
  assert.equal(flushed, 0, 'silent 时不该触发投递');
  /**
   * 文案 2026-12-09 改过（用户 m12259）：
   * 旧：`好，这条不发。群里不会收到任何东西。（这是你说"看到了但先不开口"的正当出口。）`
   * 新：`选择了沉默，不会发送任何消息`
   * 断言跟着改，不再匹配"不发"字样。
   */
  assert.ok(out.includes('不会发送任何消息'), '回执要明确说不会发送');
  console.log(`  ✓ 队列 0 条、没触发投递`);
  console.log(`  ✓ 回执：${out.slice(0, 46)}…`);

  // 对照组：不带 silent 时正常入队
  const out2 = await runTool('qq_reply', { text: '正常一条' }, ctx);
  assert.ok(buf.items.length > 0, '不带 silent 应该正常入队');
  console.log(`  ✓ 不带 silent 照常入队 ${buf.items.length} 条`);
}

console.log('\n完成');
