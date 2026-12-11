/**
 * 识图：收到图片时先用视觉模型描述，再把描述当文字交给主模型。
 *
 * 为什么走「描述成文字」而不是直接把图片塞进消息里：
 *  · 主模型不一定支持图片输入（用户常用的插件模型未必是多模态）；
 *  · QQ 图片是 base64/本地文件，直接塞进消息会让每一轮上下文都背一份图。
 * 描述一次、缓存起来、只把文字送进去，token 和兼容性都更好。
 *
 * 需要 `ctx.llm`（宿主 llm 服务）和 `ctx.attachments`（把图片存成附件再读回来）。
 * 两者任一拿不到就如实降级（返回 null，图片只留路径给模型）。
 */

import fs from 'node:fs';
import { sniffExt } from './media.js';

const IMAGE_TYPES = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif' };

/**
 * 判断图片的 MIME。
 *
 * 先看扩展名；扩展名不可信（QQ 附件经常没有 filename/content_type，落盘成 `.bin`）
 * 时**读文件头**再判一次——不这么做就会出现「不认识的图片格式：xxx.bin」，
 * 而这正是「AI 看不到图」的直接原因。
 */
function mediaTypeOf(localPath) {
  const m = String(localPath ?? '').toLowerCase().match(/(\.[a-z0-9]{2,5})$/);
  const byName = m ? IMAGE_TYPES[m[1]] : undefined;
  if (byName) return byName;
  try {
    const fd = fs.openSync(localPath, 'r');
    const head = Buffer.alloc(16);
    const n = fs.readSync(fd, head, 0, 16, 0);
    fs.closeSync(fd);
    const ext = sniffExt(head.subarray(0, n));
    return ext ? IMAGE_TYPES[ext] : undefined;
  } catch {
    return undefined;
  }
}

/**
 * 附在用户自定义 prompt 之后的**结构化输出要求**。
 *
 * 为什么要结构化：光拿一段描述，分不出「这是一张照片」还是「这是一个表情包」——
 * 而这两者在下游完全不一样：表情包要能按场景再发出去（需要情绪词），
 * 照片只需要知道内容。让视觉模型**第一行先判性质**，一次请求同时拿到两样东西。
 *
 * 判定口径是"能不能表达情绪"，比"是不是卡通"更贴近实际用法，而且**刻意放宽**：
 *  · 真人照片配字的梗图是表情包，纯卡通风格的风景插画不是；
 *  · **没有配字的表情图也是表情包**——只要画面主体是卡通形象、拟人动物、夸张人脸、贴纸，
 *    或者明显是用来表达情绪的，就该算表情；
 *  · 拿不准时**算表情包**：收不收由下游的模型决定（它会看值不值得），
 *    但判成"图片"就等于提前把素材丢了——漏掉比多收代价大。
 */
export const DESCRIBE_FORMAT =
  '按下面的格式回答，用换行分成几部分：\n' +
  '第一行：这张图是「表情包」还是「图片」——只写这两个词之一。\n' +
  '  算表情包：卡通形象、拟人动物、夸张人脸、贴纸、梗图，以及任何**明显用来表达情绪**的图' +
  '（**没有配字也算**，动图/静态都算，不必有文字）。\n' +
  '  算图片：照片、截图、聊天记录、风景、纯文字图、界面/文档。\n' +
  '  拿不准就算表情包——后面会有人判断值不值得收，你不用替它筛。\n' +
  '第二行：只有第一行是「表情包」时才写——3 个描述它情绪或使用场景的词，用顿号分隔，' +
  '比如：开心、得意、嘲讽。是「图片」就跳过这一行。\n' +
  '之后：图片内容描述（画面主体、文字、能看出的上下文）。看不清就说看不清，不要猜。';

/**
 * 解析视觉模型的回复。
 *
 * 模型没按格式回答时**不猜**：`kind` 给 null，整段原样当内容——
 * 上层会把它当普通图片处理（宁可少判一个表情，也不要把照片当表情发）。
 *
 * @param {string} raw
 * @returns {{kind:'meme'|'image'|null, emotion:string[], text:string}|null} 空回复给 null
 */
export function parseDescribeReply(raw) {
  const all = String(raw ?? '').replace(/\r/g, '').trim();
  if (!all) return null;
  const lines = all.split('\n').map((s) => s.trim()).filter(Boolean);
  const head = lines[0] ?? '';
  const bare = /^(表情包|图片)\s*[：:.。!！?？]*$/.exec(head);
  const inline = bare ? null : /^(表情包|图片)\s*[：:]\s*(.+)$/.exec(head);
  if (!bare && !inline) return { kind: null, emotion: [], text: all };

  const kind = (bare ? bare[1] : inline[1]) === '表情包' ? 'meme' : 'image';
  let rest = bare ? lines.slice(1) : [inline[2], ...lines.slice(1)].filter(Boolean);

  let emotion = [];
  if (kind === 'meme' && rest.length) {
    // 情绪词那一行：2~4 个顿号分隔的短词、不带句读——像句子的内容行不会被误吞
    if (/^[^，。！？、\s]{1,12}(、[^，。！？、\s]{1,12}){0,3}$/.test(rest[0])) {
      emotion = rest[0]
        .split('、')
        .map((s) => s.trim())
        .filter(Boolean)
        .slice(0, 4);
      rest = rest.slice(1);
    }
  }
  /**
   * 模型经常在内容行开头再写一次「图片内容：」「画面内容：」——那是它照着 prompt 的
   * "之后：图片内容描述"抄的标签，读起来重复。剥掉，只留真正的描述。
   */
  const body = rest
    .join('\n')
    .trim()
    .replace(/^(图片内容|画面内容|内容|描述)\s*[：:]\s*/, '');
  return { kind, emotion, text: body };
}

/**
 * 调一次视觉模型，返回描述文字。
 * @param {object} deps { llm, attachments, log }
 * @param {object} options { localPath, prompt, provider, model, maxBytes, timeoutMs, signal }
 * @returns {Promise<
 *   {ok:true, text:string, kind:'meme'|'image'|null, emotion:string[], raw:string} |
 *   {ok:false, note:string}
 * >}
 */
export async function describeImage({ llm, attachments, log = () => {} }, options = {}) {
  const { localPath, prompt, provider = '', model = '', maxBytes = 10 * 1024 * 1024, timeoutMs = 60_000, signal } = options;

  if (!llm || typeof llm.stream !== 'function') {
    return { ok: false, note: '宿主没有 llm 服务：识图不可用' };
  }
  if (!attachments || typeof attachments.saveImage !== 'function') {
    return { ok: false, note: '宿主没有 attachments 服务：识图不可用' };
  }
  if (!localPath || !fs.existsSync(localPath)) {
    return { ok: false, note: `图片不存在：${localPath}` };
  }
  const mediaType = mediaTypeOf(localPath);
  if (!mediaType) {
    return { ok: false, note: `不认识的图片格式：${localPath}` };
  }
  let bytes = 0;
  try {
    const st = fs.statSync(localPath);
    bytes = st.size;
  } catch (err) {
    return { ok: false, note: `读不到图片：${err?.message ?? err}` };
  }
  if (bytes > maxBytes) {
    return { ok: false, note: `图片超过识图上限（${Math.round(bytes / 1024)}KB > ${Math.round(maxBytes / 1024)}KB）` };
  }

  // 存成宿主附件，才能被 llm 当作图片内容块消费
  let ref = null;
  try {
    const buf = fs.readFileSync(localPath);
    ref = await attachments.saveImage({
      data: buf,
      mediaType,
      name: String(localPath).split(/[\\/]/).pop() || 'image',
    });
  } catch (err) {
    return { ok: false, note: `保存图片附件失败：${err?.message ?? err}` };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(1000, timeoutMs));
  if (signal) signal.addEventListener('abort', () => controller.abort(), { once: true });

  try {
    const iterator = llm.stream({
      provider,
      model,
      messages: [
        {
          role: 'user',
          content: [
            // 用户 prompt 在前（定语气），结构化要求在后（定格式）——顺序反过来模型会忽略格式
            { type: 'text', text: `${String(prompt || '描述这张图片。')}\n\n${DESCRIBE_FORMAT}` },
            { type: 'image', attachment: ref },
          ],
        },
      ],
      signal: controller.signal,
    });

    let text = '';
    for await (const chunk of iterator) {
      if (chunk?.type === 'text-delta') text += String(chunk.text ?? '');
      else if (chunk?.type === 'finish') {
        const reason = chunk.reason;
        if (reason?.kind === 'error') return { ok: false, note: `识图失败：${reason.failure?.message ?? '未知错误'}` };
        if (reason?.kind === 'aborted') return { ok: false, note: '识图超时或被取消' };
      }
    }
    const clean = text.trim();
    if (!clean) return { ok: false, note: '视觉模型返回了空内容' };
    const parsed = parseDescribeReply(clean) ?? { kind: null, emotion: [], text: clean };
    return { ok: true, text: parsed.text || clean, kind: parsed.kind, emotion: parsed.emotion, raw: clean };
  } catch (err) {
    return { ok: false, note: `识图调用失败：${err?.message ?? err}` };
  } finally {
    clearTimeout(timer);
  }
}

/** 把 `provider/model` 拆开。 */
export function parseModelRef(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return null;
  const at = raw.indexOf('/');
  if (at <= 0) return { provider: '', model: raw };
  return { provider: raw.slice(0, at), model: raw.slice(at + 1) };
}
