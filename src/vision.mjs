/**
 * 识图。
 *
 * 两种模式（配置 `model.vision.mode`）：
 *   · `relay`  —— 副模型先看图，把描述转述给聊天模型（聊天模型不需要多模态）。
 *   · `direct` —— 图片直接塞进聊天模型的 user 消息（聊天模型必须支持视觉）。
 *   · `off`    —— 不识别，图片只报"有张图"，不猜内容。
 *
 * 无论哪种模式，结果都按**内容 sha256** 缓存：同一张图第二次出现不再调接口。
 * QQ 群里转发同一张表情/图片非常常见，这个缓存命中率很高。
 */

import fs from 'node:fs';
import path from 'node:path';

import { complete, imagePart, guessMime } from './llm.mjs';
import { digestOf } from './lib/media.js';
import { DESCRIBE_FORMAT, parseDescribeReply } from './lib/vision.js';
import { buildAnimSheet, sheetNote, animKindOf } from './lib/anim.js';
import { shrinkEmoteImage } from './lib/emote-scale.js';

/** 表情静态图缩到多小再送给视觉模型（按尺寸计费，512 足够看清）。 */
const EMOTE_MAX_PX = 512;

/** 视觉模型默认用的提示词（配置里可以覆盖）。 */
export const DEFAULT_VISION_PROMPT =
  '请用中文客观描述这张图片的内容，包括画面主体、文字、以及能看出的上下文。不要评价，不要推测情绪。';

/**
 * 让副模型描述一张图。
 *
 * @returns {Promise<{ok:true,text:string,kind:string|null,emotion:string[],raw:string,cached?:boolean,digest:string}|{ok:false,note:string}>}
 */
export async function describeImage(
  localPath,
  { config, visionCache = null, log = () => {}, signal = null, trace = null, traceKey = '', turnId = '', dirs = null, emote = false } = {},
) {
  const v = config?.model?.vision ?? {};
  let digest = '';
  try {
    digest = digestOf(localPath);
  } catch (err) {
    return { ok: false, note: `读不了这个文件（${err?.message ?? err}）` };
  }

  if (visionCache?.enabled) {
    const hit = visionCache.get(digest);
    if (hit) return { ok: true, text: hit.text, kind: hit.kind, emotion: hit.emotion ?? [], raw: hit.text, cached: true, digest };
  }

  let stat;
  try {
    stat = fs.statSync(localPath);
  } catch (err) {
    return { ok: false, note: `读不了这个文件（${err?.message ?? err}）` };
  }
  const maxBytes = Number(v.maxBytes) || 10 * 1024 * 1024;
  // 普通图片按上限直接拒绝；表情先给缩图一个机会（大尺寸表情缩完可能就合格了）
  if (stat.size > maxBytes && !emote) {
    return { ok: false, note: `图太大（${Math.round(stat.size / 1024 / 1024)}MB，上限 ${Math.round(maxBytes / 1024 / 1024)}MB）` };
  }

  /**
   * 动图 / 视频：先抽帧拼成一张图，再按普通图片送进去。
   *
   * 不这么做的话，视觉模型只能看到 GIF 的第一帧——「发个动图」在模型眼里
   * 永远是一张静止图。抽帧失败（比如视频没装 ffmpeg）时**退回原图**：
   * 至少第一帧还能看，比直接说"看不了"强；同时在 note 里说清为什么。
   */
  const anim = await prepareAnim(localPath, { config, log, dirs });
  let target = anim?.ok && anim.path ? anim.path : localPath;
  /**
   * 表情图缩到 512：视觉接口按尺寸计费，表情看清楚就够，
   * 原图 2000×2000 和 512×512 对模型几乎没有区别。动图已经走拼图，
   * 由 `anim.maxSheetPx`（默认 1024）控制尺寸，这里不重复缩。
   * PNG 纯 JS 缩，JPEG/WebP 装了 ffmpeg 才缩（动画 WebP 取首帧，
   * 本来视觉接口也只能看到首帧）。只认 `superFace`，普通图片保持原样。
   */
  if (!anim?.ok && emote) {
    const small = shrinkEmoteImage(localPath, {
      maxPx: EMOTE_MAX_PX,
      cacheDir: dirs?.vision ? path.join(dirs.vision, 'emote') : '',
      ffmpegHint: config?.model?.vision?.anim?.ffmpeg,
      log,
    });
    if (small.ok && small.scaled) {
      target = small.path;
    } else if (!small.ok) {
      log(`表情缩图跳过 ${path.basename(localPath)}：${small.note}`);
    }
  }
  try {
    const targetSize = fs.statSync(target).size;
    if (targetSize > maxBytes) {
      return { ok: false, note: `图太大（${Math.round(targetSize / 1024 / 1024)}MB，上限 ${Math.round(maxBytes / 1024 / 1024)}MB）` };
    }
  } catch (err) {
    return { ok: false, note: `读不了这个文件（${err?.message ?? err}）` };
  }

  const animNote = anim?.ok ? sheetNote(anim) : '';
  const mime = guessMime(target);
  let part;
  try {
    part = imagePart(target, mime);
  } catch (err) {
    return { ok: false, note: `读不了这个文件（${err?.message ?? err}）` };
  }

  const basePrompt = String(v.prompt ?? '').trim() || DEFAULT_VISION_PROMPT;
  const prompt = animNote ? `${basePrompt}\n\n${animNote}` : basePrompt;

  try {
    const r = await complete({
      baseUrl: v.baseUrl || config.model.baseUrl,
      apiKey: v.apiKey || config.model.apiKey,
      model: v.model || config.model.model,
      temperature: 0.3,
      maxTokens: 800,
      timeoutMs: Number(v.timeoutMs) || 60000,
      signal,
      // 用户提示词在前、格式要求在后：反过来的话模型经常只顾着描述，忽略格式
      messages: [
        {
          role: 'user',
          content: [{ type: 'text', text: `${prompt}\n\n${DESCRIBE_FORMAT}` }, part],
        },
      ],
      extraHeaders: config.model.extraHeaders,
      trace,
      traceKind: 'vision',
      traceKey,
      turnId,
      label: `识图 · ${path.basename(localPath)}${anim?.ok ? `（${anim.kind === 'video' ? '视频' : '动图'}抽 ${anim.picked?.length ?? 0} 帧）` : ''}`,
    });

    /**
     * 先看 `r.ok`。
     *
     * `complete()` 失败时只返回 `{ok:false, note}`、**没有 text**，以前这里直接
     * `parseDescribeReply(r.text)`，于是真实的网络/鉴权错误被伪装成
     * "视觉模型返回了空内容"，排查时完全看不出是 key 错了还是限流。
     */
    if (!r.ok) return { ok: false, note: r.note ?? r.error ?? '视觉模型调用失败' };

    const parsed = parseDescribeReply(r.text);
    const text = (parsed?.text || r.text || '').trim();
    if (!text) return { ok: false, note: '视觉模型返回了空内容' };

    const out = {
      ok: true,
      text,
      kind: parsed?.kind ?? null,
      emotion: parsed?.emotion ?? [],
      raw: r.text ?? '',
      digest,
      /** 这一条是动图/视频抽帧来的：上层据此在提示词里说明"这是变化过程" */
      anim: anim?.ok
        ? { kind: anim.kind, frames: anim.frames, picked: anim.picked, durationMs: anim.durationMs, cols: anim.cols, rows: anim.rows }
        : null,
      /** 抽帧失败的原因（成功时为 null），上层可以据此提示用户装 ffmpeg */
      animNote: anim && !anim.ok ? anim.note : null,
    };
    if (visionCache?.enabled) {
      visionCache.set(digest, { text, kind: out.kind, emotion: out.emotion, anim: out.anim });
    }
    return out;
  } catch (err) {
    log(`识图失败 ${path.basename(localPath)}：${err?.message ?? err}`);
    return { ok: false, note: String(err?.message ?? err) };
  }
}

/**
 * 动图/视频 → 一张拼图。**只在开启且确实是动图/视频时**才做事。
 *
 * 按源文件内容哈希缓存拼图，同一张动图第二次出现不再解码。
 */
async function prepareAnim(localPath, { config, log = () => {}, dirs = null }) {  const a = config?.model?.vision?.anim;
  if (!a || a.enabled === false) return null;
  let head;
  try {
    const fd = fs.openSync(localPath, 'r');
    head = Buffer.alloc(16);
    fs.readSync(fd, head, 0, 16, 0);
    fs.closeSync(fd);
  } catch {
    return null;
  }
  const kind = animKindOf(head);
  if (!kind) return null;
  if (kind === 'video' && a.video === false) return null;

  const cacheDir = dirs?.vision ? path.join(dirs.vision, 'sheets') : '';
  try {
    return await buildAnimSheet(localPath, {
      cacheDir,
      cellPx: a.cellPx,
      maxSheetPx: a.maxSheetPx,
      maxFrames: a.maxFrames,
      minFrames: a.minFrames,
      intervalSec: a.intervalSec,
      maxMB: Number(a.maxMB) || 30,
      ffmpeg: a.ffmpeg,
      video: a.video !== false,
      log,
    });
  } catch (err) {
    log(`抽帧失败 ${path.basename(localPath)}：${err?.message ?? err}`);
    return { ok: false, note: String(err?.message ?? err), kind };
  }
}

/**
 * 拿一张图的描述（优先缓存，没有就现问）。
 *
 * `qq_meme add` 在模型没写 brief 时用它兜底。
 */
export async function describeCached(localPath, opts) {
  return describeImage(localPath, opts);
}

/** 这张图要不要走"看图"（大小/格式不合适就直接判死）。 */
export function canLook(localPath, config) {
  try {
    const st = fs.statSync(localPath);
    const maxBytes = Number(config?.model?.vision?.maxBytes) || 10 * 1024 * 1024;
    if (!st.isFile() || st.size <= 0) return { ok: false, note: '文件是空的' };
    if (st.size > maxBytes) return { ok: false, note: `图太大（${Math.round(st.size / 1024 / 1024)}MB）` };
    return { ok: true, size: st.size };
  } catch (err) {
    return { ok: false, note: String(err?.message ?? err) };
  }
}
