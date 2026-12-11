/**
 * 语音（TTS 插件）自检 —— 钉住审计发现的那几类"看起来发出了、其实是错的"。
 *
 *  1. `synthesize` 收到 `200 + text/html`（反代错误页/认证页）必须抛错，
 *     不能把 HTML 当裸 PCM 编成一段噪音语音；
 *  2. `joinUrl` 不能把 `.../audio/speech?token=1` 拼成
 *     `...speech?token=1/audio/speech`；
 *  3. 语音被平台拒收、改发文字兜底时，`tts_speak` 只记一次 delivered
 *     （以前插件自己记一次、工具再记一次，等于一条文字占两个名额）；
 *  4. 兜底返回要带 `sentKind:'text'` 和 `msgId`，引擎才知道该按文字存档。
 *
 * 纯本地：一个临时 HTTP 服务 + 临时数据目录，跑完就删。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const PROJ = path.join(DIR, '..');
const fromProj = (p) => pathToFileURL(path.join(PROJ, p)).href;

const { PluginHost } = await import(fromProj('src/plugins.mjs'));
const { synthesize, joinUrl } = await import(fromProj('plugins/tts/lib/synth.mjs'));

let pass = 0;
let fail = 0;
const ok = (name, cond, detail = '') => {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${name}${detail ? `：${detail}` : ''}`);
  }
};

/** 1.2 秒的 24kHz 单声道 WAV（能被 sniffAudio / toSilk 认出来） */
function wav16(secs, rate = 24000) {
  const n = Math.round(rate * secs);
  const d = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i += 1) d.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 220 * i) / rate) * 9000), i * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0, 'latin1');
  h.writeUInt32LE(36 + d.length, 4);
  h.write('WAVE', 8, 'latin1');
  h.write('fmt ', 12, 'latin1');
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36, 'latin1');
  h.writeUInt32LE(d.length, 40);
  return Buffer.concat([h, d]);
}
const WAV = wav16(1.2);
let lastBody = null;

const srv = http.createServer((req, res) => {
  if (req.url.startsWith('/html')) {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<html><body>502 Bad Gateway ${'x'.repeat(4000)}</body></html>`);
    });
    return;
  }
  let b = '';
  req.on('data', (c) => {
    b += c;
  });
  req.on('end', () => {
    lastBody = JSON.parse(b || '{}');
    res.writeHead(200, { 'content-type': 'audio/wav' });
    res.end(WAV);
  });
});
await new Promise((r) => srv.listen(0, '127.0.0.1', r));
const port = srv.address().port;

try {
  console.log('\n===== joinUrl =====');
  ok(
    '已完整带 query 的地址原样用，不拼坏',
    joinUrl(`http://127.0.0.1:${port}/v1/audio/speech?token=1`, '', '') === `http://127.0.0.1:${port}/v1/audio/speech?token=1`,
  );
  ok(
    'baseUrl 带 /v1 时补上 /audio/speech',
    joinUrl(`http://127.0.0.1:${port}/v1`, '', '') === `http://127.0.0.1:${port}/v1/audio/speech`,
  );

  console.log('\n===== synthesize：返回的不是音频 =====');
  let htmlErr = '';
  try {
    await synthesize({ text: 'hi', endpoint: { url: `http://127.0.0.1:${port}/html` }, timeoutMs: 5000 });
  } catch (err) {
    htmlErr = String(err?.message ?? err);
  }
  ok('200 + text/html 抛错', Boolean(htmlErr), '没抛错，HTML 被当成音频收下了');
  ok('报错里说清楚"不是音频"', /不是音频/.test(htmlErr), htmlErr.slice(0, 80));
  let okAudio = false;
  try {
    const r = await synthesize({ text: 'hi', endpoint: { url: `http://127.0.0.1:${port}/v1` }, timeoutMs: 5000 });
    okAudio = r.audio.length === WAV.length;
  } catch {
    /* 留空 → 下面报失败 */
  }
  ok('正常的 audio/wav 仍能收下', okAudio);

  console.log('\n===== tts_speak：拒收 → 文字兜底 =====');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tts-check-'));
  const host = new PluginHost({ appRoot: PROJ, dir: path.join(PROJ, 'plugins'), dataDir: path.join(tmp, 'data'), log: () => {} });
  await host.load();
  host.setConfigOf('tts', {
    enabled: true,
    mode: 'custom',
    endpoint: { url: `http://127.0.0.1:${port}/v1`, responseFormat: 'wav' },
    cache: false,
    maxChars: 50,
  });

  const tool = host.tool('tts_speak');
  ok('插件启用后注册了 tts_speak', Boolean(tool));

  const buf = {
    deliveredCount: 0,
    texts: [],
    noteDelivered(n = 1, t = '') {
      this.deliveredCount += n;
      if (t) this.texts.push(t);
    },
  };
  const recs = [];
  const sentKinds = [];
  const sender = {
    async send(o) {
      sentKinds.push(o.fileData ? 'voice' : 'text');
      if (o.fileData) return { ok: false, hint: '11001 不支持的调用' };
      return { ok: true, data: { id: 'm1' } };
    },
  };
  const ctx = { key: 'group:ABCDEFGH', msg: { scene: 'group', targetId: 'ABCDEFGH' }, sender, buf, recordOutbound: (x) => recs.push(x) };
  const text = `${'啊'.repeat(48)}🐟啊啊`;
  const ret = await tool.run({ text }, ctx);

  ok('文字兜底不再重复记 delivered', buf.deliveredCount === 1, `delivered=${buf.deliveredCount}`);
  ok('投递记录里只有一条 [文字]', buf.texts.length === 1 && buf.texts[0] === '[文字]', JSON.stringify(buf.texts));
  ok('发送顺序是语音失败后改文字', sentKinds.join(',') === 'voice,voice,text', sentKinds.join(','));
  ok('截断后请求体不超字数上限', Number(lastBody?.input?.length) <= 50, `input=${lastBody?.input?.length}`);
  ok('截断落在省略号上，且没切出半个 emoji', lastBody?.input?.endsWith('…') && !/\uD800|\uDBFF/.test(lastBody?.input ?? ''), JSON.stringify(lastBody?.input?.slice(-3)));
  ok('recordOutbound 按文字记一次', recs.length === 1 && recs[0].kind === 'text' && recs[0].msgId === 'm1', JSON.stringify(recs));
  ok('工具返回里说明已改文字', /已经用文字发到群里/.test(String(ret)));

  // 排队发送路径：引擎拿 `sentKind` 决定存档类型
  const outbound = host.outbound('voice');
  const ob = await outbound({
    item: { kind: 'voice', text: '提醒你喝水', durationMs: 1000 },
    conv: { scene: 'group', targetId: 'ABCDEFGH' },
    key: 'group:ABCDEFGH',
    sender,
  });
  ok('排队兜底返回 sentKind:text', ob?.sentKind === 'text', JSON.stringify(ob));
  ok('排队兜底带回 msgId（能撤回/能查）', ob?.msgId === 'm1', String(ob?.msgId));

  console.log('\n===== 关掉插件之后 =====');
  host.setEnabled('tts', false);
  ok('关掉后 tools 里没有 tts_speak', !host.tools().some((t) => t.function.name === 'tts_speak'));
  ok('关掉后 outbound(voice) 为 null', host.outbound('voice') === null);
  ok('关掉后 tool(tts_speak) 为 null', host.tool('tts_speak') === null);

  fs.rmSync(tmp, { recursive: true, force: true });
} finally {
  srv.close();
}

console.log(`\n完成：通过 ${pass}，失败 ${fail}`);
if (fail) process.exitCode = 1;
