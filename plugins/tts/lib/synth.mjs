/**
 * TTS 的 HTTP 客户端 —— 只用一种协议：**OpenAI 兼容的 `POST /audio/speech`**。
 *
 * 为什么不做"每家一个适配器"：OpenRouter、各种中转站、本地的 Kokoro-FastAPI /
 * GPT-SoVITS 网关、以及自建的 vLLM 语音服务，全都认这套（`input` + `voice` +
 * `response_format`）。多写几套适配器只会让配置面板多出十几个没人填的框。
 *
 * 真遇到不兼容的服务，配置里还有 `extraBody` / `extraHeaders` 两个兜底：
 * 把对方要的字段原样塞进请求体/请求头就行，不用改代码。
 */

import { sniffAudio } from './audio.mjs';

/** 语音响应的上限：正常几十 KB，超过这个多半是错配端点回了大文件。 */
const MAX_AUDIO_BYTES = 16 * 1024 * 1024;

/**
 * 拼接 baseUrl 与 path：容忍用户把整条 url 填进来。
 *
 * 常见填法：`https://api.openai.com/v1`（下面接 `/audio/speech`）、
 * `.../v1/audio/speech`（已经完整）、或自建服务的
 * `.../audio/speech?token=xxx`。**带 query 时不能傻拼**——旧写法会拼成
 * `...speech?token=1/audio/speech`，把整个地址毁掉。
 */
export function joinUrl(baseUrl, p, fallbackUrl) {
  const raw = String(baseUrl ?? '').trim();
  if (!raw) return fallbackUrl;
  const cut = raw.search(/[?#]/);
  const headRaw = cut >= 0 ? raw.slice(0, cut) : raw;
  const tail = cut >= 0 ? raw.slice(cut) : '';
  const head = headRaw.replace(/\/+$/, '');
  // 已经以 /audio/speech 结尾：整条原样用（query/hash 一并保留）
  if (/\/audio\/speech$/i.test(head)) return raw;
  const sub = String(p ?? '/audio/speech').trim() || '/audio/speech';
  return `${head}${sub.startsWith('/') ? sub : `/${sub}`}${tail}`;
}

/** 请求失败时给一句人能看懂的话（后台/模型都会看到） */
function explain(status, text) {
  const body = String(text ?? '').replace(/\s+/g, ' ').slice(0, 300);
  let head = '';
  if (status === 401 || status === 403) head = 'Key 不对或没权限';
  else if (status === 402) head = '余额不足';
  else if (status === 404) head = '接口地址不对（检查 url 和 /audio/speech 路径）';
  else if (status === 429) head = '被限流了（等一会儿再试，或换 key）';
  else if (status >= 500) head = '上游服务出错';
  return `合成失败（HTTP ${status}${head ? `，${head}` : ''}）${body ? `：${body}` : ''}`;
}

/**
 * 合成一段语音。
 *
 * @param {object} o
 * @param {string} o.text
 * @param {string} [o.voice]
 * @param {number} [o.speed]
 * @param {object} o.endpoint  url/apiKey/model/responseFormat/extraBody/extraHeaders/path
 * @param {number} [o.timeoutMs]
 * @returns {Promise<{audio: Buffer, contentType: string}>}
 */
export async function synthesize({ text, voice, speed, endpoint, timeoutMs = 60_000 }) {
  if (!text) throw new Error('要合成的文字是空的');
  const ep = endpoint ?? {};
  const url = joinUrl(ep.url, ep.path, '');
  if (!url) throw new Error('没填语音服务地址（设置 → 插件 → 语音 里的「接口地址」）');

  const body = {
    input: text,
    ...(ep.model ? { model: ep.model } : {}),
    ...(voice ?? ep.voice ? { voice: voice || ep.voice } : {}),
    ...(ep.responseFormat ? { response_format: ep.responseFormat } : { response_format: 'wav' }),
    ...(Number(speed) > 0 || Number(ep.speed) > 0 ? { speed: Number(speed) || Number(ep.speed) } : {}),
    ...(ep.extraBody && typeof ep.extraBody === 'object' ? ep.extraBody : {}),
  };

  const headers = {
    'content-type': 'application/json',
    ...(ep.apiKey ? { authorization: `Bearer ${String(ep.apiKey).trim()}` } : {}),
    ...(ep.extraHeaders && typeof ep.extraHeaders === 'object' ? ep.extraHeaders : {}),
  };

  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(Math.max(1_000, Number(timeoutMs) || 60_000)),
    });
  } catch (err) {
    const msg = String(err?.message ?? err);
    if (/timeout|aborted/i.test(msg)) throw new Error(`合成超时（${Math.round((Number(timeoutMs) || 60000) / 1000)} 秒），服务太慢或地址不通`);
    throw new Error(`连不上语音服务（${url}）：${msg}`);
  }

  const ctype = String(res.headers.get('content-type') ?? '').toLowerCase();
  /**
   * 体积上限：错配的端点可能回一个几百 MB 的音频/压缩包，`arrayBuffer()`
   * 会整块进内存。先看 `content-length`，读完再兜底查一次。
   */
  const declared = Number(res.headers.get('content-length') ?? 0);
  if (declared > MAX_AUDIO_BYTES) throw new Error(`语音服务返回的内容太大（${(declared / 1024 / 1024).toFixed(1)} MB），可能配错了地址`);
  const raw = Buffer.from(await res.arrayBuffer());
  if (raw.length > MAX_AUDIO_BYTES) throw new Error(`语音服务返回的内容太大（${(raw.length / 1024 / 1024).toFixed(1)} MB），可能配错了地址`);
  if (!res.ok) throw new Error(explain(res.status, raw.toString('utf8')));

  // JSON 返回：有的是 `{audio:"<base64>"}`（带时间戳的服务），有的是错误包
  if (ctype.includes('json')) {
    let j = null;
    try {
      j = JSON.parse(raw.toString('utf8'));
    } catch {
      throw new Error(`语音服务返回了 JSON 但解析不了：${raw.toString('utf8').slice(0, 200)}`);
    }
    const b64 = j?.audio ?? j?.data?.audio ?? j?.audio_base64;
    if (typeof b64 === 'string' && b64) {
      const audio = Buffer.from(b64, 'base64');
      /**
       * 有些服务回的是裸 PCM 的 base64（没有文件头，`sniffAudio` 认不出），
       * 那种要放行；但错误页/占位内容（`<html>`、JSON、`data:`）要挡掉。
       */
      const head = audio.subarray(0, 16).toString('utf8').trimStart();
      if (!sniffAudio(audio) && /^(<|<!doctype|\{|\[|data:)/i.test(head)) {
        throw new Error('语音服务 JSON 里的 audio 不是音频（解出来的内容像错误页/占位文本）');
      }
      return { audio, contentType: 'audio/*' };
    }
    throw new Error(explain(res.status, j?.error?.message ?? j?.message ?? JSON.stringify(j).slice(0, 200)));
  }
  if (!raw.length) throw new Error('语音服务返回了空内容');
  /**
   * 反代 502 页、认证跳转页、填错路径返回的站点首页，都是 **HTTP 200**。
   * 只看 `content-type` 里有没有 JSON 是不够的：text/html 会被原样交给
   * `toSilk`，而"认不出格式就按裸 PCM"的兜底会把 HTML 字节编成一串噪音。
   * 所以这里先把"不是音频"的挡掉，并把开头一段放进报错里方便排查。
   */
  const sniff = sniffAudio(raw);
  const typeOk =
    ctype.startsWith('audio/') ||
    ctype.startsWith('application/octet-stream') ||
    ctype.startsWith('binary/octet-stream');
  if (!sniff && !typeOk) {
    const head = raw
      .subarray(0, 200)
      .toString('utf8')
      .replace(/\s+/g, ' ')
      .trim();
    throw new Error(`语音服务返回的不是音频（可能是错误页/认证页）：content-type=${ctype || '无'}，开头=${head || '（空）'}`);
  }
  return { audio: raw, contentType: ctype || (sniff ? `audio/${sniff}` : 'application/octet-stream') };
}
