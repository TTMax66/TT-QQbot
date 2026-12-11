/**
 * 语音插件的端到端自检：
 *
 *   1. `plugins/` 目录能被认出来，tts 加载成功、工具/发送类型/提示词都注册上；
 *   2. 假 TTS 服务返回 24k 立体声 WAV → 转 SILK 成功（不装 ffmpeg 也能走通）；
 *   3. 模型调 tts_speak → 发送器收到 fileType=3、base64 是 SILK；
 *   4. **把插件目录删掉**（指向空目录再看）主程序照常：没有工具、没有提示词；
 *   5. 插件配置写在 data/plugins/tts/config.json，主程序 config.json 不动。
 *
 * 用假服务而不是真 key：这个自检要能离线跑，也不能花用户的钱。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

import { PluginHost } from '../src/plugins.mjs';
import { sniffAudio, silkDurationMs, toSilk } from '../plugins/tts/lib/audio.mjs';
import { systemSynth, systemVoices, systemLabel } from '../plugins/tts/lib/local.mjs';
import { PRESETS, isSystemMode } from '../plugins/tts/plugin.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const APP = path.resolve(HERE, '..');
let failures = 0;
const ok = (label, cond, extra = '') => {
  if (cond) console.log(`   ✓ ${label}`);
  else {
    failures += 1;
    console.log(`   ✗ ${label}${extra ? ` — ${extra}` : ''}`);
  }
};

/** 生成一段 WAV：24k 立体声 16 位，1 秒 440Hz 正弦 */
function makeWav({ rate = 24000, channels = 2, seconds = 1, bits = 16 } = {}) {
  const frames = Math.round(rate * seconds);
  const bytes = (bits >> 3) * channels;
  const data = Buffer.alloc(frames * bytes);
  for (let i = 0; i < frames; i++) {
    const v = Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 0.4 * 32767);
    for (let c = 0; c < channels; c++) data.writeInt16LE(v, i * bytes + c * (bits >> 3));
  }
  const hdr = Buffer.alloc(44);
  hdr.write('RIFF', 0, 'latin1');
  hdr.writeUInt32LE(36 + data.length, 4);
  hdr.write('WAVE', 8, 'latin1');
  hdr.write('fmt ', 12, 'latin1');
  hdr.writeUInt32LE(16, 16);
  hdr.writeUInt16LE(1, 20);
  hdr.writeUInt16LE(channels, 22);
  hdr.writeUInt32LE(rate, 24);
  hdr.writeUInt32LE((rate * bytes) | 0, 28);
  hdr.writeUInt16LE(bytes, 32);
  hdr.writeUInt16LE(bits, 34);
  hdr.write('data', 36, 'latin1');
  hdr.writeUInt32LE(data.length, 40);
  return Buffer.concat([hdr, data]);
}

async function main() {
  console.log('\n插件加载器 + 语音插件');

  /**
   * 临时目录优先用系统的；写不进去（沙箱很常见）就退回仓库里的 `.tmpcheck/`，
   * 免得自检因为"没权限写 %TEMP%"而红一片，看着像功能坏了。
   */
  let tmp;
  try {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-plug-'));
  } catch {
    fs.mkdirSync(path.join(APP, '.tmpcheck'), { recursive: true });
    tmp = fs.mkdtempSync(path.join(APP, '.tmpcheck', 'qq-plug-'));
  }
  // PluginHost 的 dataDir 就是"插件数据根"，主程序传进来的是 <主程序 data>/plugins
  const dataDir = path.join(tmp, 'data', 'plugins');
  fs.mkdirSync(dataDir, { recursive: true });
  /**
   * 语音插件出厂是**关**的（用户 m05742 要求：没有 data 目录时默认不加载）。
   * 下面这一组测的是开关流程，所以先把"用户已经手动打开过"的状态写进去；
   * 「全新机器默认关」另有独立用例在后面。
   */
  fs.mkdirSync(path.join(dataDir, 'tts'), { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'tts', 'config.json'), JSON.stringify({ enabled: true }, null, 2));

  // ---- 假 TTS 服务 ----
  const wav = makeWav();
  const seen = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      seen.push({ url: req.url, auth: req.headers.authorization ?? '', body: body ? JSON.parse(body) : null });
      if (req.url !== '/v1/audio/speech') {
        res.writeHead(404).end();
        return;
      }
      res.writeHead(200, { 'content-type': 'audio/wav' }).end(wav);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  // ---- 加载插件 ----
  const host = new PluginHost({ appRoot: APP, dataDir, log: () => {} });
  await host.load();
  const tts = host.list().find((p) => p.id === 'tts');
  ok('tts 插件被识别', Boolean(tts), tts?.error ?? '没找到');
  ok('tts 状态是 loaded', tts?.status === 'loaded', tts?.status);
  ok('注册了 tts_speak 工具', host.tools().some((t) => t.function.name === 'tts_speak'));
  ok('注册了 voice 发送类型', Boolean(host.outbound('voice')));
  ok('有提示词（模型知道能发语音）', host.promptText({ config: {} }).includes('tts_speak'));
  ok('插件配置写在自己的文件里（和主程序配置分开）', fs.existsSync(path.join(dataDir, 'tts', 'config.json')));

  // ---- 开关：关掉 = 工具/提示词/发送类型/后台接口全部失效，打开 = 原样回来 ----
  {
    const r1 = host.setEnabled('tts', false);
    ok('关闭插件返回成功且状态是 disabled', r1.ok && r1.status === 'disabled', JSON.stringify(r1));
    ok('关闭后 tools() 里没有它的工具', !host.tools().some((t) => t.function.name === 'tts_speak'));
    ok('关闭后 tool("tts_speak") 查不到', host.tool('tts_speak') === null);
    ok('关闭后 voice 发送类型不存在', host.outbound('voice') === null);
    ok('关闭后提示词里没有 tts_speak', !host.promptText({ config: {} }).includes('tts_speak'));
    ok('关闭后后台接口也摘掉了', !host.web().get('tts/test'));
    const row = host.list().find((p) => p.id === 'tts');
    ok('关闭后列表里仍能看到这个插件（状态 disabled）', Boolean(row) && row.status === 'disabled' && row.enabled === false);
    const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'tts', 'config.json'), 'utf8'));
    ok('关闭状态落盘（重启后还是关的）', saved.enabled === false);

    const r2 = host.setEnabled('tts', true);
    ok('重新打开成功且状态 loaded', r2.ok && r2.status === 'loaded', JSON.stringify(r2));
    ok('打开后工具回来了（且只有一份）', host.tools().filter((t) => t.function.name === 'tts_speak').length === 1);
    ok('打开后发送类型回来了', Boolean(host.outbound('voice')));
    ok('打开后提示词回来了', host.promptText({ config: {} }).includes('tts_speak'));
    ok('打开后后台接口回来了', Boolean(host.web().get('tts/test')));
    ok('打开状态落盘', JSON.parse(fs.readFileSync(path.join(dataDir, 'tts', 'config.json'), 'utf8')).enabled === true);

    // 配置表单里的 enabled 开关走的是 setConfigOf，也要能真正停用
    host.setConfigOf('tts', { enabled: false });
    ok('setConfigOf({enabled:false}) 立即摘掉工具', !host.tools().some((t) => t.function.name === 'tts_speak') && host.outbound('voice') === null);
    host.setConfigOf('tts', { enabled: true });
    ok('setConfigOf({enabled:true}) 立即恢复工具', Boolean(host.tool('tts_speak')) && Boolean(host.outbound('voice')));
  }

  // ---- 没有 data 目录时：语音插件默认关闭（用户 m05742）----
  {
    const freshDataDir = path.join(tmp, 'fresh', 'plugins');
    const freshHost = new PluginHost({ appRoot: APP, dataDir: freshDataDir, log: () => {} });
    await freshHost.load();
    const row = freshHost.list().find((p) => p.id === 'tts');
    ok('没有 data 时语音插件默认是关的', Boolean(row) && row.status === 'disabled' && row.enabled === false, JSON.stringify(row));
    ok('默认关闭时不注册 tts_speak', !freshHost.tools().some((t) => t.function.name === 'tts_speak'));
    ok('默认关闭时没有语音发送类型', freshHost.outbound('voice') === null);
    ok('默认关闭时提示词里也没有 tts_speak', !freshHost.promptText({ config: {} }).includes('tts_speak'));
    const savedFresh = JSON.parse(fs.readFileSync(path.join(freshDataDir, 'tts', 'config.json'), 'utf8'));
    ok('首次加载就落盘 enabled:false', savedFresh.enabled === false, JSON.stringify(savedFresh));
    const opened = freshHost.setEnabled('tts', true);
    ok('手动打开后才加载', opened.ok && opened.status === 'loaded' && Boolean(freshHost.tool('tts_speak')), JSON.stringify(opened));
    freshHost.unloadAll();
  }

  // ---- 把接口指向假服务，跑一次真实合成 ----
  host.setConfigOf('tts', {
    enabled: true,
    mode: 'custom',
    endpoint: { url: `http://127.0.0.1:${port}/v1`, apiKey: 'k-test', model: 'm', voice: 'v', responseFormat: 'wav' },
    maxChars: 80,
  });
  const cfg = host.configOf('tts');
  ok('端点是假服务', String(cfg.endpoint.url).includes(String(port)));
  /**
   * 真机契约：引擎传给插件提示词的是**主程序配置**（`engine.mjs` 的
   * `promptText({ config: c })`），不是插件配置。插件如果拿这个参数去判
   * "有没有配语音服务"，判断会永远为假，模型每轮都收到"还没配语音服务"的劝退句。
   */
  const promptWithMainConfig = host.promptText({ config: { model: { baseUrl: 'http://main' } } });
  ok(
    '配好语音服务后，提示词里不再出现「还没配语音服务」',
    !promptWithMainConfig.includes('还没配语音服务'),
    promptWithMainConfig.slice(0, 120),
  );

  const tool = host.tool('tts_speak');
  const sent = [];
  /** 工具直发后的记账钩子：引擎负责把它写进存档/回顾（`recordToolSend`） */
  const recorded = [];
  const ctx = {
    key: 'group:selftest',
    conv: { scene: 'group', targetId: 'selftest' },
    sender: {
      async send(p) {
        sent.push(p);
        return { ok: true, data: { id: 'msg-1' }, mode: 'voice' };
      },
    },
    buf: { noteDelivered() {} },
    recordOutbound: (info) => recorded.push(info),
    log: () => {},
  };
  const res = await tool.run({ text: '这是一条自检语音。' }, ctx);
  ok('工具返回"已发出语音"', /已发出语音/.test(res), res);
  ok('发送器收到一条', sent.length === 1, `收到 ${sent.length} 条`);
  ok(
    '直发的语音报了账（kind=voice + 原文）',
    recorded.length === 1 && recorded[0].kind === 'voice' && recorded[0].text === '这是一条自检语音。',
    JSON.stringify(recorded[0] ?? {}),
  );
  ok(
    '记账里带时长/格式，存档能写 [语音消息：…]',
    Number(recorded[0]?.durationMs) > 0 && Boolean(recorded[0]?.via),
    JSON.stringify(recorded[0] ?? {}),
  );
  const p = sent[0] ?? {};
  ok('按语音类型发（fileType=3）', p.fileType === 3, String(p.fileType));
  ok('带文件名', p.fileName === 'voice.silk', p.fileName);
  const silk = Buffer.from(String(p.fileData ?? ''), 'base64');
  ok('发出去的是 SILK', sniffAudio(silk) === 'silk', sniffAudio(silk));
  const ms = silkDurationMs(silk);
  ok('时长约 1 秒', ms > 500 && ms < 1500, `${ms}ms`);
  ok('请求体带了 input/voice/model', Boolean(seen[0]?.body?.input && seen[0]?.body?.model), JSON.stringify(seen[0]?.body ?? {}));
  ok('请求头带了 Bearer', String(seen[0]?.auth ?? '').startsWith('Bearer k-test'), seen[0]?.auth);

  // 缓存：同一句第二次不该再打服务
  const before = seen.length;
  const res2 = await tool.run({ text: '这是一条自检语音。' }, ctx);
  ok('第二次命中缓存（没再请求）', seen.length === before && /缓存/.test(res2), `${seen.length - before} 次请求｜${res2}`);

  /**
   * 真机 2026-12-10：工具通道的 ctx **没有 `conv`**，只有 `msg`。旧代码写
   * `ctx.conv?.targetId ?? ''` → 群号成空串 → 上传/发送都被发去 `/v2/groups//files`
   * → 平台回 `11001 不支持的调用`，表现像"没开语音权限"，连文字兜底都跟着失败。
   */
  const sentMsgOnly = [];
  const ctxMsgOnly = {
    ...ctx,
    conv: undefined,
    msg: { scene: 'group', targetId: 'group-openid-for-test' },
    sender: {
      async send(p) {
        sentMsgOnly.push(p);
        return { ok: true, data: { id: 'msg-msgonly' } };
      },
    },
    buf: { noteDelivered() {} },
  };
  const resMsgOnly = await tool.run({ text: '群号来源自检。' }, ctxMsgOnly);
  ok(
    '工具通道没有 conv 时，群号从 msg 里取',
    sentMsgOnly.length === 1 &&
      sentMsgOnly[0].targetId === 'group-openid-for-test' &&
      sentMsgOnly[0].scene === 'group',
    JSON.stringify(sentMsgOnly[0] ?? {}).slice(0, 160),
  );
  ok('群号来源自检也发出去了', /已发出语音/.test(resMsgOnly), resMsgOnly.slice(0, 80));

  // 超字数截断
  const long = '字'.repeat(200);
  const res3 = await tool.run({ text: long }, ctx);
  ok('超字数会截断并说明', /截断|没念/.test(res3) || res3.includes('超'), res3.slice(0, 60));

  // ---- 平台拒收语音（真机 11001「不支持的调用」）时的退路 ----
  const rejected = [];
  const ctxReject = {
    ...ctx,
    sender: {
      async send(p) {
        rejected.push(p);
        // 所有语音上传都拒（和 2026-12-10 真机一样），文字正常
        if (p.fileType === 3) return { ok: false, hint: '平台不支持这次媒体调用（11001）｜code=11001 message=不支持的调用', raw: { code: 11001 } };
        return { ok: true, data: { id: 'msg-2' } };
      },
    },
    buf: { noteDelivered() {} },
  };
  const resVoiceFail = await tool.run({ text: '兜底测试语音。' }, ctxReject);
  ok(
    '语音被平台拒后自动改发文字',
    /改成文字/.test(resVoiceFail) && rejected.some((x) => typeof x.text === 'string' && x.text.includes('兜底测试语音')),
    resVoiceFail,
  );
  ok(
    '文字兜底也补记了存档（kind=text）',
    recorded.some((r) => r.kind === 'text' && r.text === '兜底测试语音。'),
    JSON.stringify(recorded.at(-1) ?? {}),
  );
  const voiceAttempts = rejected.filter((x) => x.fileType === 3);
  ok(
    '先试 SILK 再试 WAV（两次语音上传）',
    voiceAttempts.length === 2 &&
      String(voiceAttempts[0]?.fileName).endsWith('.silk') &&
      String(voiceAttempts[1]?.fileName).endsWith('.wav'),
    voiceAttempts.map((x) => x.fileName).join('、'),
  );
  host.setConfigOf('tts', { fallbackText: false });
  const resNoFallback = await tool.run({ text: '兜底关掉的测试。' }, ctxReject);
  ok('关掉 fallbackText 后老实报失败', /没做到/.test(resNoFallback), resNoFallback);
  host.setConfigOf('tts', { fallbackText: true });
  ok('默认开文字兜底', fs.existsSync(path.join(APP, 'plugins', 'tts', 'default.json')) && JSON.parse(fs.readFileSync(path.join(APP, 'plugins', 'tts', 'default.json'), 'utf8')).fallbackText === true);

  // 后台试听接口：解回 WAV
  const testRoute = host.web().get('tts/test');
  const preview = await testRoute.handler({ text: '试听' }, { engine: {}, config: {}, plugin: cfg });
  ok('试听返回可播的 WAV', String(preview.audio ?? '').startsWith('data:audio/wav;base64'), String(preview.error ?? preview.audio ?? '').slice(0, 60));

  // ---- 本机语音（不联网）：有系统合成器就真合成一句，没有就跳过 ----
  ok('预设里有「本机系统语音」', Boolean(PRESETS?.system?.label));
  ok('isSystemMode 只认 system', isSystemMode({ mode: 'system' }) === true && isSystemMode({ mode: 'openai' }) === false);
  const sysVoices = await systemVoices().catch(() => []);
  if (sysVoices.length) {
    try {
      const out = await systemSynth({ text: '本机语音自检。' });
      const silk = await toSilk(out.audio, { sampleRate: 24000 });
      ok(`本机语音能合成（${systemLabel()}，${sysVoices.length} 个音色）`, out.audio.length > 1000 && silk.silk.length > 200, `${out.audio.length} 字节 → ${silk.silk.length}`);
    } catch (err) {
      ok('本机语音能合成', false, String(err?.message ?? err));
    }
  } else {
    console.log(`   - 本机语音：${systemLabel()} 没装可用的音色，跳过（不影响在线服务）`);
  }

  // ---- 删掉插件：换个空目录，主程序照常 ----
  const emptyHost = new PluginHost({ appRoot: APP, dataDir, dir: path.join(tmp, 'plugins-empty'), log: () => {} });
  await emptyHost.load();
  ok('空插件目录 → 没有工具', emptyHost.tools().length === 0);
  ok('空插件目录 → 没有提示词', emptyHost.promptText({}) === '');
  ok('空插件目录 → 没有发送类型', emptyHost.outbound('voice') === null);
  ok('空插件目录也会建好目录', fs.existsSync(path.join(tmp, 'plugins-empty')));

  // 坏插件：入口语法错误也不能连累别人
  const badDir = path.join(tmp, 'plugins-bad');
  fs.mkdirSync(path.join(badDir, 'broken'), { recursive: true });
  fs.writeFileSync(path.join(badDir, 'broken', 'plugin.mjs'), 'export default { setup() { throw new Error("boom") } };');
  const badHost = new PluginHost({ appRoot: APP, dataDir, dir: badDir, log: () => {} });
  await badHost.load();
  const broken = badHost.list().find((x) => x.id === 'broken');
  ok('坏插件只标记成 error', broken?.status === 'error', broken?.error);
  ok('坏插件不注册工具', badHost.tools().length === 0);
  ok('坏插件不影响别的（这里只有它自己）', badHost.list().length === 1);

  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(failures ? `\n插件自检失败 ${failures} 项\n` : '\n插件自检全过\n');
  process.exit(failures ? 1 : 0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
