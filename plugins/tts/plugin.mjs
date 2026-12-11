/**
 * 语音功能（TTS）——  把文字合成语音条发到 QQ 群/私聊。
 *
 * 这个插件演示了"外挂功能"该有的样子，也是写新功能时最好的参考：
 *
 *   · 只用 `api.*` 暴露的接口，不 import 主程序内部文件；
 *   · 配置放自己的 `config.json`（`data/plugins/tts/config.json`），
 *     主程序的 `config/config.json` 里没有它的任何键；
 *   · 整个文件夹删掉后，主程序照常跑：没有工具、没有提示词、没有发送类型，
 *     引擎里那几行 `if (this.plugins?.outbound(kind))` 自然就跳过去了。
 *
 * 支持的服务：任何 OpenAI 兼容的 `POST /audio/speech`。
 *   · 本地：Kokoro-FastAPI / GPT-SoVITS 网关 / 自己包的服务，url 填本机；
 *   · 中转站：url 填中转站的 `/v1`；
 *   · OpenRouter：`https://openrouter.ai/api/v1` + 模型 `fish-audio/s3-pro:free`。
 *
 * 输出格式默认要 `wav`：wav 走纯 JS 转 SILK，**不需要装 ffmpeg**。
 * 服务只给 mp3/ogg 时才需要 ffmpeg（放到程序目录的 `tools/` 或 PATH）。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { toSilk, silkToWav, silkDurationMs, sniffAudio } from './lib/audio.mjs';
import { synthesize, joinUrl } from './lib/synth.mjs';
import { systemSynth, systemVoices, systemLabel } from './lib/local.mjs';

/**
 * 预设：只填**没填**的字段，用户自己填过的一律不覆盖。
 *
 * 这样后台把 `mode` 切成 openrouter、url 留空，它就能直接用；反过来用户
 * 填了完整 url（比如中转站），即使 mode 还是 openrouter 也不会被改掉。
 */
const PRESETS = {
  local: {
    label: '本地服务（OpenAI 兼容，如 Kokoro-FastAPI）',
    endpoint: { url: 'http://127.0.0.1:8880/v1/audio/speech', model: 'kokoro', voice: 'af_heart', responseFormat: 'wav' },
  },
  openrouter: {
    label: 'OpenRouter（如 fish-audio/s3-pro:free）',
    endpoint: { url: 'https://openrouter.ai/api/v1/audio/speech', model: 'fish-audio/s3-pro:free', responseFormat: 'wav' },
  },
  openai: {
    label: 'OpenAI 官方',
    endpoint: { url: 'https://api.openai.com/v1/audio/speech', model: 'gpt-4o-mini-tts', voice: 'alloy', responseFormat: 'wav' },
  },
  custom: { label: '自定义（中转站 / 其他 OpenAI 兼容服务）', endpoint: {} },
  system: { label: '本机系统语音（Windows SAPI / macOS say / Linux espeak，离线免费）', endpoint: {} },
};

/** 本机系统语音：不请求任何 HTTP 接口，直接用操作系统自带的合成器 */
export function isSystemMode(config = {}) {
  return String(config.mode ?? '') === 'system';
}

/** 把配置里的空字段用预设补上，返回最终要用的 endpoint */
export function resolveEndpoint(config = {}) {
  const preset = PRESETS[config.mode]?.endpoint ?? {};
  const ep = { ...preset, ...(config.endpoint ?? {}) };
  for (const [k, v] of Object.entries(ep)) {
    if (v === '' && preset[k]) ep[k] = preset[k];
  }
  if (!ep.url) ep.url = config.endpoint?.url ?? '';
  return ep;
}

/** 可选音色：支持 `["a","b"]` 或 `[{id:"a",label:"温柔"}]` */
function voiceList(config = {}) {
  return (Array.isArray(config.voices) ? config.voices : [])
    .map((v) => (typeof v === 'string' ? { id: v, label: v } : { id: String(v?.id ?? ''), label: String(v?.label ?? v?.id ?? '') }))
    .filter((v) => v.id);
}

function describeDur(ms) {
  return `${(Number(ms || 0) / 1000).toFixed(1)} 秒`;
}

/**
 * 按**字数上限**截断，末尾用省略号，且不把 emoji 的代理对切开。
 * 旧写法 `slice(0, max) + '…'` 会多出一个字，还可能切出半个字符。
 */
function cutForSpeech(text, max) {
  const s = String(text ?? '');
  const cap = Math.max(1, Math.floor(Number(max) || 0));
  if (s.length <= cap) return { text: s, truncated: false };
  let n = Math.max(1, cap - 1);
  const code = s.charCodeAt(n - 1);
  if (code >= 0xd800 && code <= 0xdbff) n -= 1;
  return { text: `${s.slice(0, n)}…`, truncated: true };
}

export default {
  id: 'tts',
  name: '语音合成',
  version: '1.0.0',
  description: '把文字合成 QQ 语音条（SILK）发出去。支持本地语音服务、中转站、OpenRouter 等任何 OpenAI 兼容接口。',
  /**
   * 后台「插件」页按这些描述渲染表单项。没写进来的键仍然能在"原始 JSON"
   * 里改 —— 描述只是给常用项一个像样的控件。
   */
  settings: [
    { key: 'enabled', label: '启用语音功能', type: 'switch', hint: '关掉等于这个功能不存在（工具、提示词都不注册）' },
    {
      key: 'mode',
      label: '服务类型',
      type: 'select',
      options: Object.entries(PRESETS).map(([value, p]) => ({ value, label: p.label })),
      hint: '只决定"没填的字段用哪套默认值"，填过的不会被覆盖。选「本机系统语音」时不走网络，接口地址和 Key 都不起作用',
    },
    { key: 'endpoint.url', label: '接口地址', type: 'text', hint: '完整的 /audio/speech 地址，或只填 /v1 让下方路径接上去' },
    { key: 'endpoint.apiKey', label: 'API Key', type: 'secret', hint: '本地服务可以留空' },
    { key: 'endpoint.model', label: '模型', type: 'text', hint: '例如 fish-audio/s3-pro:free、gpt-4o-mini-tts' },
    { key: 'endpoint.voice', label: '默认音色', type: 'text', hint: '服务端要的音色 id；留空就用服务默认' },
    { key: 'endpoint.responseFormat', label: '请求的输出格式', type: 'select', options: [{ value: 'wav', label: 'wav（推荐，不用 ffmpeg）' }, { value: 'mp3', label: 'mp3（需要 ffmpeg）' }, { value: 'pcm', label: 'pcm（裸 16 位）' }] },
    { key: 'maxChars', label: '单条最多字数', type: 'number', hint: '超出的部分截断（语音条太长没人听，也拖慢合成）' },
    { key: 'timeoutSec', label: '合成超时（秒）', type: 'number' },
    { key: 'jumpOnSend', label: '自动语音', type: 'switch', hint: '开：模型可自行决定日常短回复发语音；关：只有你让它发它才发' },
    { key: 'cache', label: '缓存合成结果', type: 'switch', hint: '同一句话重复发不重复计费' },
    { key: 'fallbackText', label: '语音发不出去时改发文字', type: 'switch', hint: '平台拒收语音（如 11001「不支持的调用」）时，自动把同一句用文字发出去；关掉则直接报失败' },
    { key: 'ffmpeg', label: 'ffmpeg 路径', type: 'text', hint: '只有服务返回 mp3/ogg 时才需要' },
  ],

  setup(api) {
    const cfg = () => api.config ?? {};
    const log = (m) => api.log(m);

    /** 缓存：`<dataDir>/cache/<hash>.silk` + 同名 `.json` 记时长 */
    const cacheDir = path.join(api.dataDir, 'cache');
    /** 缓存键：音色/语速之外的风格参数（路径、输出格式、extraBody）也要算进去 */
    const cacheKeyOf = (text, voice, speed, ep) =>
      crypto
        .createHash('sha1')
        .update(
          JSON.stringify({
            url: joinUrl(ep.url, ep.path, ''),
            model: ep.model ?? '',
            voice: voice ?? '',
            speed: speed ?? 1,
            fmt: ep.responseFormat ?? 'wav',
            body: ep.extraBody ?? null,
            text,
          }),
        )
        .digest('hex');

    function cacheRead(key) {
      if (!cfg().cache) return null;
      try {
        const silk = fs.readFileSync(path.join(cacheDir, `${key}.silk`));
        const meta = JSON.parse(fs.readFileSync(path.join(cacheDir, `${key}.json`), 'utf8'));
        fs.utimesSync(path.join(cacheDir, `${key}.silk`), new Date(), new Date()); // 最近用过=不容易被清
        return { silk, durationMs: Number(meta?.durationMs) || silkDurationMs(silk) };
      } catch {
        return null;
      }
    }

    function cacheWrite(key, silk, durationMs) {
      if (!cfg().cache) return;
      try {
        fs.mkdirSync(cacheDir, { recursive: true });
        fs.writeFileSync(path.join(cacheDir, `${key}.silk`), silk);
        fs.writeFileSync(path.join(cacheDir, `${key}.json`), JSON.stringify({ durationMs, at: Date.now() }));
        pruneCache();
      } catch (err) {
        log(`写语音缓存失败（不影响发送）：${err?.message ?? err}`);
      }
    }

    function pruneCache() {
      const limit = Math.max(10, Number(cfg().cacheLimit) || 200);
      let names = [];
      try {
        names = fs.readdirSync(cacheDir).filter((n) => n.endsWith('.silk'));
      } catch {
        return;
      }
      if (names.length <= limit) return;
      const byTime = names
        .map((n) => {
          try {
            return { n, t: fs.statSync(path.join(cacheDir, n)).mtimeMs };
          } catch {
            return null;
          }
        })
        .filter(Boolean)
        .sort((a, b) => a.t - b.t);
      for (const f of byTime.slice(0, names.length - limit)) {
        try {
          fs.unlinkSync(path.join(cacheDir, f.n));
          fs.unlinkSync(path.join(cacheDir, f.n.replace(/\.silk$/, '.json')));
        } catch {
          /* ignore */
        }
      }
    }

    /**
     * 合成一段话 → SILK。缓存命中就不请求服务。
     * 返回 `{ silk, durationMs, source, cached }`。
     */
    async function speakRaw({ text, voice, speed }) {
      const ep = resolveEndpoint(cfg());
      const want = String(voice ?? '').trim() || String(ep.voice ?? '').trim();
      const rate = Number(speed) > 0 ? Number(speed) : Number(ep.speed) > 0 ? Number(ep.speed) : 1;
      const system = isSystemMode(cfg());
      const key = cacheKeyOf(text, want, rate, system ? { url: 'system', model: systemLabel(), voice: '' } : ep);
      const hit = cacheRead(key);
      if (hit) return { ...hit, cached: true, source: '缓存' };

      const timeoutMs = Math.max(1, Number(cfg().timeoutSec) || 60) * 1000;
      const { audio } = system
        ? await systemSynth({ text, voice: want, speed: rate, timeoutMs })
        : await synthesize({ text, voice: want, speed: rate, endpoint: ep, timeoutMs });
      const ffmpegPath = String(cfg().ffmpeg ?? '').trim() || api.findFfmpeg?.('') || null;
      const out = await toSilk(audio, { ffmpegPath, sampleRate: 24000 });
      cacheWrite(key, out.silk, out.durationMs);
      return { ...out, cached: false };
    }

    /**
     * 发一条语音。
     *
     * 平台侧的语音校验有自己的脾气：同一份 SILK，有的机器人能发、有的报
     * `11001 不支持的调用`（2026-12-10 用户真机踩到）。客户端看不到原因，
     * 所以这里按**能发出的顺序**退：SILK → WAV（官方文档语音支持 silk/mp3/wav）
     * → 同一句**文字**（`fallbackText`，默认开）。
     *
     * 文字兜底不是"糊弄"：语音失败时用户至少还能收到内容；关掉开关则老实
     * 返回失败，交给模型自己决定怎么重说。
     */
    async function sendVoice({ ctx, silk, durationMs, spoken, voice }) {
      const sender = ctx.sender;
      if (!sender) return { ok: false, hint: '引擎还没就绪，发不了语音' };
      /**
       * 发到哪儿：`ctx.conv` 是排队投递那条路径给的，工具调用这条路径**没有 conv**，
       * 只有 `ctx.msg`（当前这条入站消息）。2026-12-10 真机：这里写成
       * `ctx.conv?.scene ?? 'group'` / `ctx.conv?.targetId ?? ''`，targetId 就成了空串，
       * 上传和发送都被发去 `/v2/groups//files`，平台回 `11001 不支持的调用`——
       * 看起来像"没开语音权限"，其实是群号丢了（连文字兜底都跟着失败）。
       */
      const scene = ctx.conv?.scene ?? ctx.msg?.scene ?? 'group';
      const targetId = ctx.conv?.targetId ?? ctx.msg?.targetId ?? '';
      if (!targetId) {
        return { ok: false, hint: '拿不到这个群/这个人的 id（ctx 里没有 targetId），这条发不出去' };
      }
      /** @type {{buf:Buffer,name:string,label:string}[]} */
      const attempts = [{ buf: silk, name: 'voice.silk', label: 'SILK' }];
      try {
        const wav = await silkToWav(silk);
        if (wav?.length) attempts.push({ buf: wav, name: 'voice.wav', label: 'WAV' });
      } catch {
        /* 解不出 WAV 就只试 SILK，别把兜底写成新的失败点 */
      }
      const fails = [];
      for (const a of attempts) {
        const r = await sender.send({
          scene,
          targetId,
          fileData: a.buf.toString('base64'),
          fileType: 3,
          fileName: a.name,
          conversationKey: ctx.key,
        });
        if (r.ok) {
          if (fails.length) api.log(`语音改用 ${a.label} 发出：${fails.join('；')}`);
          return {
            ok: true,
            msgId: r.data?.id,
            via: a.label,
            durationMs,
            fileName: a.name,
            /** 存档用的正文（不带 `[语音 1.7 秒]` 前缀，由引擎统一写成 `[语音消息：…]`） */
            voiceText: spoken,
            /**
             * 前一种格式被拒过，返回文案里带一句"换了格式"，别让模型以为是第一次就成功
             */
            note: fails.length ? `（${fails.join('；')}，已改用 ${a.label}）` : '',
            brief: `[语音 ${describeDur(durationMs)}]`,
            text: `[语音 ${describeDur(durationMs)}${voice ? `，${voice}` : ''}] ${spoken}`,
          };
        }
        fails.push(`${a.label} 被拒：${r.hint ?? '未知错误'}`);
      }
      api.log(`语音上传失败：${fails.join('；')}`);
      if (cfg().fallbackText !== false) {
        const t = await sender.send({
          scene,
          targetId,
          text: spoken,
          onePiece: true,
          conversationKey: ctx.key,
        });
        if (t.ok) {
          /**
           * 这里**不再自己记 delivered**：工具路径（`run`）和排队路径（引擎）
           * 都会在拿到 `ok` 之后统一记一次；这里再记一次会把一条兜底文字
           * 算成两条，`reply.maxPerTurn` 的名额被白白吃掉，`[文字]` 也会重复
           * 写进【我记得的事】。
           *
           * `sentKind` 交给引擎：这条实际是文字，存档别再写成一整条语音。
           */
          return {
            ok: true,
            via: 'text',
            sentKind: 'text',
            msgId: t.data?.id,
            brief: '[文字]',
            text: `[语音失败改文字] ${spoken}`,
            note: `语音没发出去（${fails.join('；')}），已改成文字发出去`,
          };
        }
        fails.push(`文字兜底也没发出去：${t.hint ?? '未知错误'}`);
      }
      return { ok: false, hint: fails.join('；'), label: '语音' };
    }

    // ---- 工具：模型想发语音就调它 ----
    api.registerTool({
      name: 'tts_speak',
      description:
        '把一段话合成 QQ 语音条并发出去（立刻发，不用再调 qq_reply 重复同一句）。' +
        '适合短句、情绪、朗读；长文/代码/链接/需要反复看的清单用文字更合适。' +
        '返回"已发出语音（x 秒）"；失败会说明原因（没配服务/余额不足/需要 ffmpeg 等）。',
      parameters: {
        type: 'object',
        properties: {
          text: { type: 'string', description: '要念出来的话（纯文本，不要带表情包/代码块）' },
          voice: { type: 'string', description: '音色 id（可选，留空用默认）；不确定就别填' },
          speed: { type: 'number', description: '语速倍率，默认 1（0.5~2 之间）' },
        },
        required: ['text'],
        additionalProperties: false,
      },
      /**
       * 会直接发消息，所以声明 `serial`：引擎并行跑工具时把它排在"发送车道"，
       * 不会和 qq_reply 抢被动回复的 msg_id/msg_seq。
       */
      serial: true,
      async run(args, ctx) {
        const all = String(args?.text ?? '').trim();
        if (!all) return '【没做到】tts_speak 的 text 是空的。';
        const max = Math.max(20, Number(cfg().maxChars) || 400);
        const cut = cutForSpeech(all, max);
        const spoken = cut.text;
        const truncated = cut.truncated;
        let out;
        try {
          out = await speakRaw({ text: spoken, voice: args?.voice, speed: args?.speed });
        } catch (err) {
          return `【没做到】语音没合成：${err?.message ?? err}。可以直接用文字说这句。`;
        }
        const r = await sendVoice({ ctx, silk: out.silk, durationMs: out.durationMs, spoken, voice: args?.voice });
        if (!r.ok) return `【没做到】${r.hint}。这一句没用语音发出去，可以说文字版的。`;
        /**
         * 工具是**直接发**的（不走轮末投递），存档要自己补记一笔，
         * 否则网页记录、`qq_lookup{what:"chat"}`、【我记得的事】里都没有这条语音。
         * 没提供钩子（单测/经典模式）就跳过，不影响发送。
         */
        if (r.via === 'text') {
          ctx.recordOutbound?.({ kind: 'text', text: spoken, msgId: r.msgId, origin: 'tool' });
        } else {
          ctx.recordOutbound?.({
            kind: 'voice',
            text: spoken,
            msgId: r.msgId,
            origin: 'tool',
            durationMs: out.durationMs,
            via: r.via,
            fileName: r.fileName,
          });
        }
        // 塞进这一轮的投递记录：引擎据此知道"这一轮说过话了"
        ctx.buf?.noteDelivered?.(1, r.brief);
        if (r.via === 'text') {
          return (
            `${r.note}。这句话已经用文字发到群里了（不是语音条），` +
            '不要重复发同一句，也不用再解释失败原因；想再试语音可以换个说法重调。'
          );
        }
        return (
          `已发出语音（${describeDur(out.durationMs)}${out.cached ? '，来自缓存' : ''}）` +
          (truncated ? `。原文超过 ${max} 字，超出的部分没念。` : '。') +
          (r.note ? `${r.note}。` : '') +
          '别再发一遍文字版。'
        );
      },
    });

    // ---- 发送类型 `voice`：给"排队再发"的场景（定时提醒、分批投递）----
    api.registerOutbound('voice', async ({ item, conv, key, sender }) => {
      const spoken = String(item?.text ?? '').trim();
      if (!spoken) return { ok: false, hint: '语音条内容是空的', label: '语音' };
      let silk;
      let durationMs;
      let cached = false;
      if (item.silk) {
        silk = Buffer.from(String(item.silk), 'base64');
        durationMs = Number(item.durationMs) || silkDurationMs(silk);
      } else {
        try {
          const out = await speakRaw({ text: spoken, voice: item.voice, speed: item.speed });
          silk = out.silk;
          durationMs = out.durationMs;
          cached = out.cached;
        } catch (err) {
          return { ok: false, hint: `语音没合成：${err?.message ?? err}`, label: '语音' };
        }
      }
      return sendVoice({ ctx: { sender, conv, key }, silk, durationMs, spoken, voice: item.voice, cached });    });

    // ---- 提示词：模型得先知道"能发语音" ----
    /**
     * 引擎调用插件提示词时传的是**主程序配置**（`engine.mjs` 的
     * `promptText({ config: c })`），里面没有语音插件的 `url`。
     * 以前写成 `config ? resolveEndpoint(config) : resolveEndpoint(cfg())`，
     * 于是 `c.url` 恒为 undefined，"还没配语音服务"那句提示永远发给模型 ——
     * 哪怕后台已经把语音配好了，模型也会被劝退不敢用语音。
     * 插件自己的配置只认 `cfg()`（面板/配置文件里的 plugins.tts）。
     */
    api.registerPrompt(() => {
      const c = resolveEndpoint(cfg());
      const max = Math.max(20, Number(cfg().maxChars) || 400);
      const vs = voiceList(cfg());
      const voices = vs.length ? `可选音色：${vs.map((v) => (v.label === v.id ? v.id : `${v.id}（${v.label}）`)).join('、')}。` : '';
      return [
        '【语音】你可以发 QQ 语音条，不只是文字。',
        `- 想发语音就直接调 tts_speak{text:"要说的话"}：它会合成并**立刻发出去**，不需要再调 qq_reply 说同一句。`,
        `- 一条语音最多 ${max} 字，超了会被截断；${voices}`,
        `- ${cfg().jumpOnSend ? '日常短回复可以自己决定用语音，尤其是短句、语气词、情绪表达、念一句诗/歌词。' : '默认发文字。只有对方明确要语音、或语音明显更合适时（比如"说句话听听"）才用 tts_speak。'}`,
        '- 不适合语音的：长解释、代码、链接、表格、要反复看的内容 —— 那些用 qq_reply 发文字。',
        '- 语音和文字可以在同一轮都发，但别把同一句话发两遍。',
        isSystemMode(cfg()) || c.url ? '' : '- 后台还没配语音服务，这时 tts_speak 会失败，那就用文字。',
        isSystemMode(cfg()) ? `- 当前走${systemLabel()}，离线合成，音色名用系统里的名字（不确定就别填 voice）。` : '',
      ]
        .filter(Boolean)
        .join('\n');
    });

    // ---- 后台：试听（合成一句固定的话，把 SILK 解回 WAV 给浏览器播）----
    api.registerWeb('test', async (body) => {
      const max = Math.max(20, Number(cfg().maxChars) || 400);
      const rawText = String(body?.text ?? '').trim() || '你好，这是一条语音测试。';
      const text = cutForSpeech(rawText, max).text;
      try {
        const out = await speakRaw({ text, voice: body?.voice, speed: body?.speed });
        const wav = await silkToWav(out.silk);
        return {
          ok: true,
          ms: out.durationMs,
          seconds: Number((out.durationMs / 1000).toFixed(1)),
          bytes: out.silk.length,
          cached: out.cached,
          source: out.source,
          audio: `data:audio/wav;base64,${wav.toString('base64')}`,
        };
      } catch (err) {
        return { ok: false, error: String(err?.message ?? err) };
      }
    });

    // ---- 后台：探测（不合成，只检查地址/Key 是否能通）----
    api.registerWeb('probe', async () => {
      const ep = resolveEndpoint(cfg());
      const system = isSystemMode(cfg());
      /**
       * 本机模式顺便把系统音色列出来 —— 用户不知道该填什么 voice 时，
       * 这里直接给他一份可选清单（Windows 上是「Microsoft Huihui Desktop」这类中文名）。
       * 列不出来就返回空数组，不影响探测结果。
       */
      const sysVoices = system ? await systemVoices().catch(() => []) : [];
      return {
        ok: true,
        mode: cfg().mode,
        system,
        engine: system ? systemLabel() : 'OpenAI 兼容 HTTP',
        url: system ? '' : joinUrl(ep.url, ep.path, ''),
        model: ep.model || '',
        voice: ep.voice || '',
        voices: sysVoices,
        hasKey: Boolean(String(ep.apiKey ?? '').trim()),
        responseFormat: ep.responseFormat || 'wav',
        ffmpeg: api.findFfmpeg?.('') || '',
      };
    });

    api.onConfig(() => {
      log(`配置已更新（模式 ${cfg().mode}，超时 ${cfg().timeoutSec} 秒）`);
    });
  },
};

export { PRESETS, voiceList, describeDur, sniffAudio };
