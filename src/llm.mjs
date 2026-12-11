/**
 * 自定义模型 API 客户端（OpenAI 兼容 chat/completions）。
 *
 * 独立化的核心新增件：原插件把模型调用整个交给宿主（`llm.stream()`），
 * 这里自己发 HTTP，于是「用哪家的 API、哪个模型、什么参数」全在网页后台里可改。
 *
 * ## 为什么这么写（KV 缓存）
 *
 * DeepSeek 的上下文缓存是**前缀匹配**：从第一个 token 开始逐块（64 token 粒度）
 * 比对，命中就按缓存价计费，**一旦某个位置变了，它后面的全部失效**
 * （https://api-docs.deepseek.com/zh-cn/guides/kv_cache/ ）。
 *
 * 所以这里的请求体是**按"稳定 → 易变"排好的**：
 *
 *   1. `tools`（工具定义）—— 一次会话内绝不改变，顺序固定；
 *   2. `messages[0]` system：人设 + 硬规矩 + 引导 —— 静态；
 *   3. `messages[1]` system：会话上下文（长期摘要 / 表情库 / 身份）——
 *      只在摘要更新时整块替换，平时不动；
 *   4. 之后是 append-only 的对话历史；
 *   5. 最后才是这一轮的新消息。
 *
 * 由此带来三条硬约束，改代码时别破坏：
 *  · **不要在 system 里放"现在几点"** —— 每轮都变，等于每轮把整个前缀打掉；
 *  · **工具定义的顺序和文案必须稳定** —— 换一个字都会让后面全部失效；
 *  · **历史只追加、不回改** —— 回改（比如重写旧消息）会让缓存从回改点断掉。
 */

import fs from 'node:fs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** 把 baseUrl 归一成 chat/completions 的完整地址。 */
export function completionsUrl(baseUrl) {
  const base = String(baseUrl ?? '').trim().replace(/\/+$/, '');
  if (!base) return '';
  // 用户可能直接填了完整地址
  if (/\/chat\/completions$/i.test(base)) return base;
  if (/\/v\d+$/i.test(base)) return `${base}/chat/completions`;
  return `${base}/v1/chat/completions`;
}

/** 一次调用的错误：带上 HTTP 状态与原始响应，方便网页后台直接展示。 */
export class LlmError extends Error {
  constructor(message, { status = 0, body = '', url = '' } = {}) {
    super(message);
    this.name = 'LlmError';
    this.status = status;
    this.body = body;
    this.url = url;
  }
}

/**
 * 发一次 chat/completions。
 *
 * @param {object} opts
 * @param {string} opts.baseUrl
 * @param {string} opts.apiKey
 * @param {string} opts.model
 * @param {Array}  opts.messages
 * @param {Array}  [opts.tools]
 * @param {string} [opts.toolChoice] 'auto'（默认）| 'required' | 'none'
 * @param {number} [opts.temperature]
 * @param {number} [opts.maxTokens]
 * @param {boolean}[opts.stream]
 * @param {object} [opts.extraHeaders]
 * @param {object} [opts.extraBody]
 * @param {AbortSignal} [opts.signal]
 * @param {(delta:string)=>void} [opts.onDelta] 流式增量回调（只给"看得见"的正文）
 * @param {object} [opts.trace]  追踪器（见 trace.mjs），有就记一条
 * @param {string} [opts.traceKind] 'chat' | 'vision' | 'summary'
 * @param {string} [opts.traceKey] 会话 key
 */
export async function chat(opts) {
  const {
    baseUrl,
    apiKey,
    model,
    messages,
    tools,
    toolChoice = '',
    temperature = 1,
    maxTokens = 2048,
    stream = true,
    thinking = 'disabled',
    extraHeaders = {},
    extraBody = {},
    timeoutMs = 120000,
    signal,
    onDelta,
    trace = null,
    traceKind = 'chat',
    traceKey = '',
    turnId = '',
    label = '',
  } = opts;

  const url = completionsUrl(baseUrl);
  if (!url) throw new LlmError('还没配置模型 API 地址（后台 → 模型）', { url });
  if (!model) throw new LlmError('还没配置模型名（后台 → 模型）', { url });

  /** 请求体：**字段顺序固定**，任何键值变化都会打掉前缀缓存。 */
  const body = {
    model,
    messages,
    ...(Array.isArray(tools) && tools.length ? { tools, tool_choice: toolChoice || 'auto' } : {}),
    temperature,
    max_tokens: maxTokens,
    stream: Boolean(stream),
    ...(stream ? { stream_options: { include_usage: true } } : {}),
    ...(thinking === 'enabled' ? { thinking: { type: 'enabled' } } : {}),
    ...extraBody,
  };

  const headers = {
    'Content-Type': 'application/json',
    Authorization: `Bearer ${apiKey}`,
    ...extraHeaders,
  };

  const startedAt = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`模型调用超时（${timeoutMs}ms）`)), timeoutMs);
  const onAbort = () => controller.abort(signal?.reason ?? new Error('已取消'));
  signal?.addEventListener?.('abort', onAbort, { once: true });

  const traceId = trace ? trace.begin({ kind: traceKind, key: traceKey, label, url, request: body, turnId }) : '';

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new LlmError(`模型接口返回 ${res.status}：${pickError(text) || res.statusText}`, {
        status: res.status,
        body: text,
        url,
      });
    }

    let out;
    if (stream && /text\/event-stream/i.test(res.headers.get('content-type') ?? '')) {
      out = await readSse(res, { onDelta });
    } else {
      const text = await res.text();
      out = parseCompletion(text);
    }

    trace?.end(traceId, {
      ok: true,
      durationMs: Date.now() - startedAt,
      response: out.raw ?? out,
      text: out.text,
      toolCalls: out.toolCalls,
      usage: out.usage,
      model,
    });
    return out;
  } catch (err) {
    const message =
      err?.name === 'AbortError' || /aborted/i.test(String(err?.message))
        ? `模型调用被中断（${timeoutMs}ms 超时，或手动取消）`
        : String(err?.message ?? err);
    trace?.end(traceId, {
      ok: false,
      durationMs: Date.now() - startedAt,
      error: message,
      status: err?.status ?? 0,
      rawBody: err?.body ?? '',
      model,
    });
    if (err instanceof LlmError) throw err;
    throw new LlmError(message, { status: err?.status ?? 0, body: err?.body ?? '', url });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onAbort);
  }
}

/**
 * 这个错误是不是「上游不认 `tool_choice: required`」。
 *
 * 实测三种原文（都要认）：
 *  · 本机 chan 网关：`only tool_choice auto and none are supported`（所有路由、HTTP 400）
 *  · DeepSeek 官方：思考模式下调 `required` 直接 400，正文里会说 `tool_choice`
 *  · 其它 OpenAI 兼容中转：常见 `does not support tool_choice` / `unsupported value`
 *
 * 判不出来就是普通错误，照常往上抛 —— 不要因为猜错把真故障掩盖成"降级成功"。
 */
export function isToolChoiceUnsupported(err) {
  const s = `${err?.message ?? ''} ${err?.body ?? ''}`.toLowerCase();
  if (!s.includes('tool_choice') && !s.includes('tool choice')) return false;
  return /only tool_choice auto|not support|unsupported|invalid_request|must be auto|does not (?:support|allow)|不支持/.test(s);
}

/** 从错误响应体里抠一句人话（OpenAI / DeepSeek 都是 `{error:{message}}`）。 */
function pickError(text) {
  if (!text) return '';
  try {
    const j = JSON.parse(text);
    return String(j?.error?.message ?? j?.message ?? j?.msg ?? '').slice(0, 400);
  } catch {
    return String(text).replace(/\s+/g, ' ').slice(0, 400);
  }
}

/**
 * 解析非流式响应。
 *
 * 返回 `{text, toolCalls, usage, finishReason, raw}`：
 *  · `text` 是 `message.content`（可能是 null，模型只调工具时就是 null）；
 *  · `toolCalls` 归一成 `[{id, name, args}]`，`args` 已经 `JSON.parse` 过，
 *    解析失败给 `{__raw: "..."}`——**不要吞掉**，让工具层报一句人话。
 */
function parseCompletion(text) {
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    throw new LlmError(`模型返回的不是 JSON：${String(text).slice(0, 200)}`, { body: text });
  }
  const choice = json?.choices?.[0];
  const message = choice?.message ?? {};
  return {
    text: String(message.content ?? ''),
    reasoning: String(message.reasoning_content ?? ''),
    toolCalls: normalizeToolCalls(message.tool_calls),
    usage: json?.usage ?? null,
    finishReason: choice?.finish_reason ?? '',
    raw: json,
  };
}

function normalizeToolCalls(list) {
  if (!Array.isArray(list)) return [];
  return list
    .filter((x) => x && (x.function?.name || x.name))
    .map((x, i) => {
      const name = String(x.function?.name ?? x.name ?? '');
      const rawArgs = x.function?.arguments ?? x.arguments ?? '';
      let args = {};
      if (typeof rawArgs === 'string') {
        const s = rawArgs.trim();
        if (!s) args = {};
        else {
          try {
            args = JSON.parse(s);
          } catch {
            args = { __raw: s };
          }
        }
      } else if (rawArgs && typeof rawArgs === 'object') {
        args = rawArgs;
      }
      return { id: String(x.id ?? `call_${i}_${Date.now().toString(36)}`), name, args, rawArgs };
    });
}

/**
 * 读 SSE 流。
 *
 * 要同时处理三件事：正文增量、`reasoning_content` 增量、**分片到达的工具调用**。
 * 工具调用在流里是按 `index` 分片拼的：第一片给 id/name，后面的片只给
 * `arguments` 的一小段字符串，必须按 index 累加再 `JSON.parse`。
 */
async function readSse(res, { onDelta } = {}) {
  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let text = '';
  let reasoning = '';
  let usage = null;
  let finishReason = '';
  const calls = new Map();
  const chunks = [];

  const handleLine = (line) => {
    const s = line.trim();
    if (!s || s.startsWith(':')) return;
    if (!s.startsWith('data:')) return;
    const data = s.slice(5).trim();
    if (!data || data === '[DONE]') return;
    let json;
    try {
      json = JSON.parse(data);
    } catch {
      return;
    }
    chunks.push(json);
    if (json.usage) usage = json.usage;
    const choice = json.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) finishReason = choice.finish_reason;
    const delta = choice.delta ?? {};
    if (typeof delta.content === 'string' && delta.content) {
      text += delta.content;
      onDelta?.(delta.content);
    }
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content) {
      reasoning += delta.reasoning_content;
    }
    for (const tc of delta.tool_calls ?? []) {
      const idx = Number(tc.index ?? 0);
      const cur = calls.get(idx) ?? { id: '', name: '', args: '' };
      if (tc.id) cur.id = String(tc.id);
      if (tc.function?.name) cur.name = String(tc.function.name);
      if (typeof tc.function?.arguments === 'string') cur.args += tc.function.arguments;
      calls.set(idx, cur);
    }
  };

  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    // SSE 以空行分隔事件；这里按行处理，`\r\n` 也认
    let nl;
    while ((nl = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      handleLine(line.replace(/\r$/, ''));
    }
  }
  if (buffer.trim()) handleLine(buffer.replace(/\r$/, ''));

  const toolCalls = [...calls.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, v], i) => {
      let args = {};
      const raw = v.args.trim();
      if (raw) {
        try {
          args = JSON.parse(raw);
        } catch {
          args = { __raw: raw };
        }
      }
      return { id: v.id || `call_${i}_${Date.now().toString(36)}`, name: v.name, args, rawArgs: v.args };
    })
    .filter((c) => c.name);

  return {
    text,
    reasoning,
    toolCalls,
    usage,
    finishReason,
    raw: { streamed: true, chunks, usage, finishReason, text, reasoning, toolCalls },
  };
}

/**
 * 简单的一次性补全（摘要 / 识图转述用）。
 *
 * 和 `chat()` 的区别只有：不带工具、默认非流式、失败时重试一次
 * （摘要失败一次就整轮跳过太亏，而它不占用用户等待时间）。
 */
export async function complete(opts) {
  const { retries = 1, ...rest } = opts;
  let lastErr;
  for (let i = 0; i <= retries; i += 1) {
    try {
      const r = await chat({ ...rest, tools: undefined, stream: false, onDelta: undefined });
      return { ok: true, text: r.text, usage: r.usage, raw: r.raw };
    } catch (err) {
      lastErr = err;
      if (i < retries) await sleep(800);
    }
  }
  return { ok: false, note: String(lastErr?.message ?? lastErr), error: lastErr };
}

/**
 * 多模态消息：把本地图片变成 `image_url`（data URL）。
 *
 * `direct` 模式下把图直接塞给聊天模型；`relay` 模式下是发给视觉模型。
 * **不依赖外链**：QQ 的附件 URL 带签名且很快过期，转 base64 最稳。
 */
export function imagePart(localPath, mediaType = '') {
  const buf = fs.readFileSync(localPath);
  // 默认值**必须**是空串：以前写成 `'image/jpeg'`，那个默认值是恒真的，
  // 于是 `mediaType || guessMime()` 永远不会回落到猜后缀，一张 PNG 只要
  // 调用方没显式传 MIME 就会被标成 jpeg。DeepSeek 官方接口对此宽松，
  // 但严格的 OpenAI 兼容网关（如 OFM/TRAE）会直接回
  // `400 Declared image type does not match its bytes`。
  const mime = mediaType || guessMime(localPath);
  return {
    type: 'image_url',
    image_url: { url: `data:${mime};base64,${buf.toString('base64')}` },
  };
}

export function guessMime(p) {
  const ext = String(p ?? '').toLowerCase().match(/\.[a-z0-9]+$/)?.[0] ?? '';
  return (
    {
      '.png': 'image/png',
      '.jpg': 'image/jpeg',
      '.jpeg': 'image/jpeg',
      '.gif': 'image/gif',
      '.webp': 'image/webp',
      '.bmp': 'image/bmp',
    }[ext] ?? 'image/jpeg'
  );
}
