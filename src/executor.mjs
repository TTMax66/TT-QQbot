/**
 * 工具执行器。
 *
 * 模型通过 function calling 调这 6 个工具，这里负责真正干活并把结果文本回给它。
 * 每个工具都必须返回**给模型看的字符串**：模型看不到控制台，只能看到这里返回的话。
 *
 * 与 DSH 版本的差别只有一处：原来 `qq_reply` 把消息塞进宿主缓冲区、由宿主投递；
 * 这里塞进我们自己的 `ReplyBuffer`，由 `engine.deliver()` 在本轮模型跑完之后统一发出。
 */

import fs from 'node:fs';
import path from 'node:path';

import { WRITABLE_KINDS, modelKind, memoryLine, datedMemoryLine, ageTag, MAX_TEXT, pickName } from './lib/memory.js';
import { splitMessages, toPlainText, unescapeLiteralNewlines } from './lib/reply.js';
import { resolveOutboundMedia, fileTypeOf, checkSendablePath, digestOf } from './lib/media.js';
import { parseWhen, parseClock, statusLabel } from './lib/reminders.js';
import { describeMeme } from './lib/memes.js';
import { inlineText, clockOfTs } from './lib/recap.js';
import { voiceMarkOf, hasVoiceMark } from './lib/voice.js';
import { stripHandWrittenAt, withCode, nameOfId, roleLabel, shortWho } from './prompt.mjs';
import { guessMime } from './llm.mjs';
import { readText, listDir, globFiles, grepFiles, writeText, editText, deleteFile } from './lib/fstools.js';
import { webFetch, webSearch } from './lib/webtools.js';

const MAX_AT = 5;
const RECALL_MAX_SEC = 100;
const clip = (s, n) => {
  const t = String(s ?? '');
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

/**
 * 按 `\n\n` 拆不拆。
 *
 * `markdown:true` 通常意味着模型在排版（清单、表格、代码块），空行是有意义的，
 * 不能拆；但如果 markdown 是被 `at` 逼出来的（`mdOnlyForAt`），那它本来只是普通聊天，
 * 该拆还是拆。
 */
function byBlankOf(markdown, split, demoted, mdOnlyForAt) {
  /**
   * 字符串布尔也要认。
   *
   * 模型经常把 `split` 传成 `"true"` / `"false"`（JSON Schema 里说是 boolean，
   * 但 function calling 的实参是模型的自由发挥）。以前只认 `=== true/false`
   * 两个分支，`"false"` 会被当成"没传"从而回到按 markdown 推断，`"true"`
   * 也一样失效——用户明确要"整条不拆"时反而拆成好几条。
   */
  const asBool = (v) => {
    if (v === true || v === false) return v;
    const s = String(v ?? '').trim().toLowerCase();
    if (s === 'true' || s === '1' || s === 'yes' || s === 'on') return true;
    if (s === 'false' || s === '0' || s === 'no' || s === 'off') return false;
    return undefined;
  };
  const b = asBool(split);
  if (b === true) return true;
  if (b === false) return false;
  if (mdOnlyForAt && !demoted) return true;
  return !(markdown === true || demoted === true);
}

/**
 * `splitLines` 的真假。
 *
 * 模型经常把布尔传成 `"true"` / `"1"`，这里统一认一遍；只有明确为真才按行拆，
 * 默认（没传/认不出）保持原来的空行规则。
 */
function byLineOf(v) {
  if (v === true) return true;
  const s = String(v ?? '').trim().toLowerCase();
  return s === 'true' || s === '1' || s === 'yes' || s === 'on';
}

/** 工具层"做了一部分但没全做到"的标记前缀，`runTool` 靠它判 ok:false。 */
const PARTIAL_FAIL = '【没做到】';

/**
 * 执行一次工具调用。
 *
 * `ok` 不能只看有没有抛错：工具自己"没找到图 / 表情没这个 id / 文件超限"
 * 也都是失败，必须让模型和追踪页都看得见（以前这些只写进一句 note，
 * 结果里照样是"已排队"的口吻，模型以为发成功了）。
 */
export async function runTool(name, args, ctx) {
  const started = Date.now();
  let result;
  /**
   * 模型把 JSON 写坏了（少个逗号、某个键只写了名没写值、被 max_tokens 截断）。
   *
   * `llm.mjs` 解析失败时会把原文塞进 `{__raw}`，以前一路走到 `qq_reply`，
   * 对方看到的是「text 是空的」——模型以为"我说的话丢了"，实际是参数坏了，
   * 于是它会把同一句话重发一次（真机抓到过：带 `"split"` 的调用先失败、
   * 去掉参数后重发）。这里直接告诉它参数坏了，并把原文还给它自己看。
   */
  const badJson =
    args && typeof args === 'object' && !Array.isArray(args) && args.__raw !== undefined && Object.keys(args).length === 1
      ? String(args.__raw ?? '')
      : null;
  try {
    if (badJson !== null) {
      const shown = badJson.length > 400 ? `${badJson.slice(0, 400)}…（共 ${badJson.length} 字）` : badJson;
      result = `工具参数不是合法 JSON，这次调用没执行（参数可能被截断，或者某个键只写了名字没写值）。你实际给的是：${shown}。请把参数补完整后重新调用；不想说就不要再调这个工具。`;
      ctx.log?.(`工具 ${name} 的参数不是合法 JSON：${badJson.slice(0, 120)}`);
    } else {
      result = await dispatch(name, args ?? {}, ctx);
    }
  } catch (err) {
    result = `工具执行出错：${err?.message ?? err}。这一条可能没发出去，说一句就停手，不要重试别的工具。`;
    ctx.log?.(`工具 ${name} 抛错：${err?.stack ?? err}`);
  }
  const s = String(result ?? '');
  ctx.trace?.tool({
    key: ctx.key,
    turnId: ctx.turnId,
    name,
    args,
    result: s,
    ok: !s.startsWith('工具执行出错') && !s.startsWith(PARTIAL_FAIL) && badJson === null,
    durationMs: Date.now() - started,
  });
  return s;
}

async function dispatch(name, args, ctx) {
  switch (name) {
    case 'qq_reply':
      return replyTool(args, ctx);
    case 'qq_remember':
      return rememberTool(args, ctx);
    case 'qq_group':
      return groupToolRun(args, ctx);
    case 'qq_lookup':
      return lookupTool(args, ctx);
    case 'qq_recall':
      return recallTool(args, ctx);
    case 'qq_meme':
      return memeTool(args, ctx);
    case 'qq_remind':
      return remindTool(args, ctx);
    case 'qq_forget':
      return forgetToolRun(args, ctx);
    case 'qq_see':
      return await seeToolRun(args, ctx);
    case 'fs':
      return fsToolRun(args, ctx);
    case 'web_fetch':
      return webFetchToolRun(args, ctx);
    case 'web_search':
      return webSearchToolRun(args, ctx);
    case 'qq_channel_status':
      return await statusTool(args, ctx);
    default: {
      /**
       * 插件工具：只有主程序 switch 里没有的名字才会落到这里。
       * 插件没注册 / 插件被删 / 插件加载失败，都返回同一句 —— 模型看到的是
       * "没这个工具"，而不是一个 500 错误把这一轮打断。
       */
      const p = ctx.plugins?.tool(name);
      if (p) {
        const r = await p.run(args, ctx);
        return typeof r === 'string' ? r : JSON.stringify(r ?? '');
      }
      return `没有这个工具：${name}。不要找代码、不要调 shell，直接说一句没发出去就停手。`;
    }
  }
}

// ------------------------------------------------------------- qq_forget

/**
 * 删记忆。
 *
 * 记忆库以前只进不出：模型记错了只能再记一条相反的，两条并存；用户压测灌进去
 * 的垃圾也删不掉（网页后台能删，但模型自己不行）。这个工具补上那一半。
 *
 * **隔离是硬规矩**：`what:"entry"` 只允许删**本会话**的条目 —— 别的群的记忆
 * 连看都看不到，更不能删。人物档案是跨群的，要单独走 `fact` / `person`。
 */
function forgetToolRun(args, ctx) {
  const { memory, key } = ctx;
  if (!memory?.enabled) return '记忆功能没开，没有可删的。';
  const what = String(args.what ?? 'entry').trim() || 'entry';

  if (what === 'eventAll') {
    const n = memory.removeByKind(key, 'event');
    if (!n) return '这个会话没有流水记忆（`memory.writeOnTurnEnd` 关掉之后本来就不写了）。';
    return `清掉了 ${n} 条流水记忆。原来每轮自动记的那些已经全没了，后续对话记录还完整留在存档里。`;
  }

  if (what === 'fact') {
    const openid = String(args.openid ?? '').trim();
    const fact = String(args.fact ?? '').trim();
    if (!openid) return '要删人物档案里的事实，得给 openid（不是昵称）。先用 qq_lookup{what:"people"} 查到 openid。';
    if (!fact) return '要删哪一条？把 fact 的**原文**逐字抄进来（先用 qq_lookup{what:"people",query:"名字"} 看一眼）。';
    const p = memory.getPerson(openid);
    if (!p) return `没有 ${openid} 的档案。`;
    const ok = memory.removePersonFact(openid, fact);
    if (!ok) {
      const near = (p.facts ?? []).join('；');
      return `${PARTIAL_FAIL}档案里没有这条事实。现有的是：${near || '（空）'}\n要删的那条请逐字抄（含标点）。`;
    }
    return `从 ${withCode(pickName(p.names) || '', openid)} 的档案里删掉了：「${clip(fact, 60)}」。`;
  }

  if (what === 'person') {
    const openid = String(args.openid ?? '').trim();
    if (!openid) return '要删谁的档案？给 openid。';
    const p = memory.getPerson(openid);
    if (!p) return `没有 ${openid} 的档案。`;
    const name = withCode(pickName(p.names) || '', openid);
    const ok = memory.removePerson(openid);
    if (!ok) return `${PARTIAL_FAIL}删不掉（可能刚被删过）。`;
    return `删掉了 ${name} 的整个档案（${(p.facts ?? []).length} 条事实、备注也一起没了）。`;
  }

  // 默认：删一条
  /**
   * 三段兜底，都是真机上踩过的：
   *  1. 模型会把方括号/引号一起抄进来（`[m1ja6d]`、`"m1ja6d"`）→ 先洗掉包裹符号；
   *  2. id 抄错一两个字符 → 按前缀唯一匹配；
   *  3. 模型干脆给 `text` 而不是 id → 按正文在本会话里唯一匹配。
   *
   * 以前只认 `memory.getById(id)`，抄歪一个字就回「记忆里没有这条」，
   * 而列表里明明摆着——表现就是「明明有，就是删不掉」。
   */
  const idRaw = String(args.id ?? '').trim();
  const text = String(args.text ?? '').trim();
  let rec = null;
  let idNote = '';

  if (idRaw) {
    const id = idRaw.replace(/^[\[\(「『"'\s]+|[\]\)」』"'\s]+$/g, '');
    rec = memory.getById(id) ?? memory.getById(idRaw);
    if (!rec) {
      // 前缀唯一匹配（容忍抄漏/抄错尾部）
      const near = memory
        .list({ scope: key, limit: 1000 })
        .entries.filter((e) => id.length >= 3 && e.id.startsWith(id.slice(0, 3)));
      const exactPrefix = near.filter((e) => e.id.startsWith(id));
      if (exactPrefix.length === 1) {
        rec = memory.getById(exactPrefix[0].id);
        idNote = `（${idRaw} 没对上，按前缀认成 ${exactPrefix[0].id}）`;
      } else if (near.length === 1) {
        rec = memory.getById(near[0].id);
        idNote = `（${idRaw} 没对上，本会话只有 ${near[0].id} 一条形近的）`;
      } else if (near.length > 1) {
        return `${PARTIAL_FAIL}${idRaw} 对不上具体哪一条，本会话有几条形近的：${near.slice(0, 6).map((e) => e.id).join('、')}。请把 id 逐字抄准。`;
      }
    }
  } else if (text) {
    /**
     * 模型给了正文没给 id。只在本会话里按「正文包含」找，且**必须唯一**——
     * 两条都能匹配时宁可让它重查，也不要猜着删（删错记忆比删不掉更糟）。
     */
    const hits = memory.list({ scope: key, limit: 1000 }).entries.filter((e) => e.text.includes(text) || text.includes(e.text));
    if (hits.length === 1) {
      rec = memory.getById(hits[0].id);
      idNote = `（按正文认成 ${hits[0].id}）`;
    } else if (hits.length > 1) {
      return `${PARTIAL_FAIL}有 ${hits.length} 条都含这段文字，不敢猜：${hits.slice(0, 6).map((e) => e.id).join('、')}。请给 id。`;
    }
  }

  if (!rec) {
    if (!idRaw && !text) {
      return '要删哪一条？给 id（从 qq_lookup{what:"memory"} 的结果里抄，形如 [m7] 方括号里那个）。要清空全部流水请用 what:"eventAll"。';
    }
    return `${PARTIAL_FAIL}记忆里没有 ${idRaw || text} 这条（可能已经删过了）。先用 qq_lookup{what:"memory"} 重新查一眼，行首方括号里就是 id。`;
  }
  /**
   * 只能删本会话的。跨群删记忆以前完全没拦——模型在 A 群删掉 B 群的记忆，
   * 用户根本不知道发生了什么。记忆隔离是硬规矩，这里也不破例。
   */
  if (rec.scope && rec.scope !== key) {
    return `${PARTIAL_FAIL}${rec.id} 是别的会话的记忆，看不到也删不了。本会话（${key}）的请用 qq_lookup{what:"memory"} 重新查。`;
  }
  const ok = memory.remove(rec.id);
  if (!ok) return `${PARTIAL_FAIL}删不掉 ${rec.id}（可能刚被删过）。`;
  return `删掉了${idNote}（${memoryLine(rec.kind, rec.text)}）。这条以后不会再被想起来。`;
}

// --------------------------------------------------------------- qq_see

/**
 * 本轮亲眼看图。
 *
 * 工具结果本身只能是字符串，图挂不上去；所以这里返回的是一句"说明 + 我做了
 * 什么"，真正的图由引擎在执行器返回后**另插一条临时 user 消息**（见
 * `ctx.seeQueue` / `engine` 的处理）。这样设计的好处是执行器不必知道会话长什么样，
 * 坏处是"看图"这一步在两个地方各写一半 —— 改的时候两边都要看。
 */
async function seeToolRun(args, ctx) {
  const engine = ctx.engine;
  const image = String(args.image ?? '').trim();
  const msgId = String(args.msg_id ?? '').trim();
  const n = Math.max(1, Math.floor(Number(args.n) || 1));

  let hit = null;
  if (msgId) {
    const p = await engine?.imageOfMessage?.(ctx.key, msgId, n);
    if (!p) {
      /**
       * `msg_id` 很容易填成**发送者 openid**。
       *
       * 真机（2026-12-08）：模型想回看上一轮的图，把消息行括号里的
       * `4CF893B74731BAEBEE4B964AA4DFAEB3`（openid）当成了 msg_id 填进来，
       * 拿到"没找到"就放弃了，转头跟群友说"图没了"。
       *
       * 所以失败时**点名这件事**，并把当前能用的编号直接列出来 ——
       * 模型手里只要有一个能用的 id，这一步就还能往下走。
       */
      const have = ctx.turnImgIds?.() ?? [];
      const recent = ctx.recentImgIds?.() ?? [];
      const looksLikeOpenid = /^[0-9A-F]{20,}$/i.test(msgId);
      const why = looksLikeOpenid ? '（这看起来是**发送者 openid**，不是消息 id）' : '';
      const pool = recent.length ? recent : have;
      const fallback = pool.length
        ? `能用的编号：${pool.join('、')}——直接用 qq_see{image:"<编号>"} 就能看。`
        : '之前几轮的图可以用【图片编号】或【我记得的事】里给的编号（形如 `31b2b9cdc62d8a29`）。';
      return `${PARTIAL_FAIL}没找到那条消息的第 ${n} 张图${why}。可能是更早的消息、图没下载下来，或者那条消息本来就没图。${fallback}`;
    }
    hit = p;
  } else if (image) {
    /**
     * 先按编号/路径解析：编号是**图片文件名前缀**（跨轮有效，见 `prompt.mjs`
     * 的 `imageIdOf`），也接受工作区里的路径。解析不出来就当作"想不起来是哪张"，
     * 明确说清楚，别让模型瞎猜。
     */
    const r = ctx.resolveImage?.(image);
    if (!r) {
      const have = ctx.turnImgIds?.() ?? [];
      return `${PARTIAL_FAIL}没有 ${image} 这张图（可能太早、媒体文件已经被清理了）。` +
        `这一轮上下文里出现过的是 ${have.length ? have.join('、') : '（这一轮没有图）'}；` +
        '更早的图可以换消息里的其他编号，工作区里的图片请写文件名（先用 fs{action:"list"} 看一眼）。';
    }
    hit = r;
  } else {
    /**
     * **什么参数都不填** = 看本会话最近一张图。
     *
     * 这是真实用法里占绝大多数的那种（"你还能看之前发的图吗"）。以前这里
     * 直接回一句"要看哪张？"，逼模型自己去找 id —— 而它手里往往只有一个
     * 发送者 openid，找不到就放弃。
     */
    const latest = await engine?.latestImage?.(ctx.key);
    if (latest?.localPath) {
      hit = latest.localPath;
    } else {
      return `${PARTIAL_FAIL}这个会话里还没收到过能看的图。要么让群友发一张，要么用 image:"<图片编号>" 指定工作区里的文件。`;
    }
  }

  const abs = typeof hit === 'string' ? hit : String(hit?.localPath ?? hit?.url ?? '');
  if (/^https?:\/\//i.test(abs)) {
    return `${PARTIAL_FAIL}这张图还没下载到本地，看不了。等下一轮再试，或者让群友重发一次。`;
  }
  /**
   * 不要求图一定在工作区里：本轮收到的图落在媒体目录，那是有意的（不是用户文件）。
   * 只校验"确实是张图、且大小不超限"，路径来源本身在上面两步已经收窄过了。
   */
  let bytes = 0;
  try {
    bytes = fs.statSync(abs).size;
  } catch {
    return `${PARTIAL_FAIL}这张图在磁盘上找不到了：${abs}`;
  }
  const cap = Number(ctx.config?.model?.vision?.maxBytes) || 0;
  if (cap > 0 && bytes > cap) {
    return `${PARTIAL_FAIL}这张图有 ${Math.round(bytes / 1024)}KB，超过看图上限 ${Math.round(cap / 1024)}KB（model.vision.maxBytes）。`;
  }
  const ext = path.extname(abs).toLowerCase();
  /**
   * 动图/视频也放行：引擎会把它们抽帧拼成一张图再挂上来（见 `engine` 里
   * `seeQueue` 的消费处）。不在这里放行的话，模型想细看一个 GIF 只会得到
   * "不是能看的图片格式"，而它其实完全能看。
   */
  const isAnim = ['.gif', '.mp4', '.mov', '.webm', '.mkv', '.avi'].includes(ext);
  if (!isAnim && !['.png', '.jpg', '.jpeg', '.webp', '.bmp'].includes(ext)) {
    return `${PARTIAL_FAIL}${path.basename(abs)} 不是能看的图片/动图（支持 png/jpg/gif/webp/bmp，动图视频会抽帧）。`;
  }

  // 交给引擎：它会在这一轮里塞一条临时 user 消息（轮末自动摘掉）
  ctx.seeQueue?.push({ localPath: abs, label: path.basename(abs) });
  return `图已经挂到眼前了（${path.basename(abs)}，${Math.round(bytes / 1024)}KB），这一步之后你就能看到它。\n` +
    '**只能看到这一轮**：看完把图里的关键信息（字、数字、结论）写进 qq_reply 或 qq_remember，下一轮图就不再发了。';
}

// ------------------------------------------------------------------ fs

async function fsToolRun(args, ctx) {
  const ws = ctx.workspace;
  if (!ws) return '文件工具没配置工作区（tools.fs.workspace），用不了。';
  const action = String(args.action ?? '').trim();
  const p = String(args.path ?? '').trim();
  const readCap = (Number(ctx.config?.tools?.fs?.maxReadKB) || 0) * 1024;

  if (action === 'read') {
    const r = await readText(ws, { path: p, offset: args.offset, limit: args.limit, maxBytes: readCap });
    if (!r.ok) return `${PARTIAL_FAIL}${r.note}`;
    const head = r.totalLines ? `【${r.rel}】第 ${r.from}~${r.to} 行 / 共 ${r.totalLines} 行（${Math.round(r.bytes / 1024)}KB）` : `【${r.rel}】目录`;
    return `${head}\n${r.text}`;
  }
  if (action === 'list') {
    const r = await listDir(ws, { path: p, limit: args.limit });
    if (!r.ok) return `${PARTIAL_FAIL}${r.note}`;
    return `【${r.rel}】${r.total} 项\n${r.text}`;
  }
  if (action === 'glob') {
    const r = await globFiles(ws, { pattern: String(args.pattern ?? '**/*'), limit: args.limit });
    if (!r.ok) return `${PARTIAL_FAIL}${r.note}`;
    return r.text;
  }
  if (action === 'grep') {
    const r = await grepFiles(ws, {
      pattern: String(args.pattern ?? ''),
      glob: String(args.glob ?? ''),
      limit: args.limit,
      ignoreCase: args.ignoreCase === true,
    });
    if (!r.ok) return `${PARTIAL_FAIL}${r.note}`;
    return r.text;
  }
  if (action === 'write') {
    const body = String(args.content ?? '');
    const bytes = Buffer.byteLength(body, 'utf8');
    const limitBytes = (Number(ctx.config?.tools?.fs?.maxWriteKB) || 512) * 1024;
    if (bytes > limitBytes) {
      return `${PARTIAL_FAIL}内容有 ${Math.round(bytes / 1024)}KB，超过单次写入上限 ${Math.round(limitBytes / 1024)}KB。分几次写（第二次用 mode:"append"）。`;
    }
    const r = await writeText(ws, { path: p, content: body, mode: String(args.mode ?? '') });
    if (!r.ok) return `${PARTIAL_FAIL}${r.note}`;
    return `写好了：${r.rel}（${Math.round(r.bytes / 1024)}KB，${r.replaced ? '覆盖了原来的' : '新建'}）。\n` +
      `要发给群友就用 qq_reply{files:["${r.rel}"]}。`;
  }
  if (action === 'edit') {
    const r = await editText(ws, { path: p, old: args.old, new: args.new, all: args.all === true });
    if (!r.ok) return `${PARTIAL_FAIL}${r.note}`;
    return `改好了：${r.rel}（替换 ${r.replaced} 处）。`;
  }
  if (action === 'delete') {
    const r = await deleteFile(ws, { path: p });
    if (!r.ok) return `${PARTIAL_FAIL}${r.note}`;
    return `删掉了：${r.rel}（原 ${Math.round(r.bytes / 1024)}KB）。`;
  }
  return `action 只能是 read/write/edit/list/glob/grep/delete，收到的是「${action}」。`;
}

// ----------------------------------------------------------- web_fetch/search

async function webFetchToolRun(args, ctx) {
  const url = String(args.url ?? '').trim();
  if (!url) return 'url 是空的。';
  const cap = Number(ctx.config?.tools?.web?.maxKB) || 0;
  const timeoutMs = Number(ctx.config?.tools?.web?.timeoutMs) || 20000;
  const r = await webFetch({ url, timeoutMs, maxBytes: cap ? cap * 1024 : undefined, raw: args.raw === true });
  if (!r.ok) return `${PARTIAL_FAIL}${r.note}`;
  const head = `【${r.url}】HTTP ${r.status}｜${r.contentType || '未知类型'}｜${Math.round(r.bytes / 1024)}KB${r.truncated ? '（已截断）' : ''}`;
  // 空正文的原因在 `r.note` 里（webtools 已经分好类了），不能一律回一句"页面是空的"——
  // 那会让模型以为网络挂了，真机上它就照着回了「联网挂了吧」。
  return `${head}\n${r.text || r.note || '（页面是空的）'}`;
}

async function webSearchToolRun(args, ctx) {
  const query = String(args.query ?? '').trim();
  if (!query) return '搜索词是空的。';
  const r = await webSearch({
    query,
    limit: args.limit,
    endpoint: String(ctx.config?.tools?.web?.searchEndpoint ?? ''),
    timeoutMs: Number(ctx.config?.tools?.web?.timeoutMs) || 20000,
  });
  if (!r.ok) return `${PARTIAL_FAIL}${r.note}`;
  return `搜到 ${r.results.length} 条：\n${r.text}\n\n（要看细节用 web_fetch 打开某个链接。）`;
}

// ------------------------------------------------------- qq_channel_status

/**
 * 机器人自己的实时状态（原插件里这是注册在宿主会话上的全局工具，
 * 独立版没有宿主会话，就给聊天模型用——群里问"你怎么不说话"时它能自己查）。
 *
 * 只读：不发送、不改配置。
 */
async function statusTool(args, ctx) {
  const engine = ctx.engine;
  if (!engine?.snapshot) return '读不到状态（引擎没就绪）。';
  const s = engine.snapshot();
  const key = ctx.key;
  const pool = engine.passive;
  const view = {
    连接: s.connected ? '在线' : '离线',
    自己: s.selfName || '（不知道名字）',
    收发: s.stats,
    投递: s.sender,
    '被动池（本会话）': pool
      ? { 可用凭证: pool.available(key), 还能发几条: pool.capacity(key) }
      : null,
    本轮会话: (s.sessions?.sessions ?? []).find((x) => x.key === key) ?? null,
    发言策略: {
      冷却中: s.policy?.cooldownEnabled ?? null,
      小时限额: s.policy?.rateLimitEnabled ?? null,
      本会话: (s.policy?.conversations ?? []).find((x) => x.key === key) ?? null,
      最近一次决策: s.policy?.last ?? null,
    },
    记忆: s.memory,
    存档: s.archive,
    表情: s.memes,
    摘要: s.summaries ? { 条数: s.summaries.count, 最近失败: s.summaries.lastError } : null,
    /**
     * 识图缓存：命中率直接决定"每张图要不要再掏一次副模型的 token"。
     * 原插件的状态工具会报这项，独立版之前只有 `snapshot()` 里存着、
     * 模型看不到 —— 排查"为什么同一张图还在烧 token"时没有依据。
     */
    识图: s.vision
      ? {
          模式: ctx.config?.model?.vision?.mode ?? null,
          缓存: s.vision.enabled === false ? '关' : '开',
          存了: s.vision.count,
          上限: s.vision.limit,
          命中: s.vision.hit,
          未命中: s.vision.miss,
          省下的钱: s.vision.saved,
          命中率: (() => {
            const h = Number(s.vision.hit) || 0;
            const m = Number(s.vision.miss) || 0;
            return h + m ? `${Math.round((h / (h + m)) * 100)}%` : '（还没查过）';
          })(),
        }
      : null,
    定时: s.reminders,
    节奏: engine.snapshotTiming?.(key) ?? null,
    最近事件: (engine.rawEvents ?? []).slice(-5),
  };

  /**
   * 用量 / 余额（`model.selfStatus` 关掉就整块不出现）。
   *
   * 为什么让模型自己看得见：群里被问「你今天花了多少」「你还记得住我吗」
   * 时，它原本只能瞎猜或者反问你；有了这块就能直接答，而且答的是真数。
   * 余额要联网，放在最后、失败也不影响前面那些本地状态。
   */
  if (ctx.config?.model?.selfStatus !== false) {
    try {
      const usage = engine.usage;
      if (usage) {
        const mine = usage.session(key);
        const today = usage.today();
        const all = usage.total();
        view.用量 = {
          本会话: mine,
          今日: today,
          累计: all,
          说明:
            '「本会话」是这个群/这个人从头到现在累加的总量；「今日」是所有会话今天的合计。' +
            '命中率 = 缓存命中 token / 输入 token，越高越省钱。',
        };
      }
      const { getBalance, summarizeBalance } = await import('./balance.mjs');
      /**
       * 模型自查时给短超时（4 秒）。
       *
       * 这是**在回合中途**调的工具：15 秒等不到余额，这一轮就多卡 15 秒，
       * 群友只看到机器人哑着。余额又不急，缓存 60 秒，实在拿不到就写"稍后再看"。
       */
      const b = await getBalance({
        baseUrl: ctx.config?.model?.baseUrl ?? '',
        apiKey: ctx.config?.model?.apiKey ?? '',
        timeoutMs: 4000,
      });
      view.余额 = {
        提供商: b.supported ? 'DeepSeek（支持查询）' : '该提供商不支持查询余额',
        结果: summarizeBalance(b),
        明细: b.balances ?? null,
      };
    } catch (err) {
      view.用量失败 = String(err?.message ?? err);
    }
  }

  return JSON.stringify(view, null, 2);
}

// ---------------------------------------------------------------- qq_reply

async function replyTool(args, ctx) {
  const { config, key, msg, buf } = ctx;
  const scene = msg?.scene ?? 'c2c';
  const targetId = msg?.targetId ?? '';
  const r = config.reply;

  /**
   * `silent:true` —— 「工具我调了，但这条不发」。
   *
   * 配套的是 `model.forceToolFirst`：被 @ / 私聊时第一步强制调工具，
   * 免得模型把答复写在正文里、群里什么都收不到（用户 m11520 实测）。
   * 强制之后必须留一个"合法的不说话"出口，否则模型为了满足要求
   * 会被迫在群里发一句废话 —— 那比沉默更糟。
   *
   * 这里**必须最先返回**：silent 时其余参数一律不看，也不碰队列。
   *
   * `ctx.stopTurn`（用户 m12259）：沉默是**本轮的终点**，不是中间状态。
   * 以前这里返回一句结果，模型还要再被叫一次来写「（保持沉默）」——
   * 多一次完整的请求/响应往返，纯浪费 token，而它想说的事已经说完了。
   * 引擎看到这个标记就直接收尾，不再请求下一步。等有新消息时，
   * 这条结果照常跟着历史补进去，下一轮接着就是【新消息 x 条】。
   */
  if (args.silent === true) {
    ctx.stopTurn?.();
    return '选择了沉默，不会发送任何消息';
  }

  // —— @ 名单 ——
  const atRaw = Array.isArray(args.at) ? args.at.join(',') : String(args.at ?? '');
  const atTokens = atRaw
    .trim()
    .replace(/^@+/, '')
    .split(/[,，、\s]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  /**
   * 非法 openid / 超过上限都**不能静默丢**。
   *
   * 以前 `.filter(...).slice(0, MAX_AT)` 把不合法的一律扔掉、超出的直接截断，
   * 模型收到的是"已排队"，但那条 @ 根本没带上——群里看到的就是"@ 了个寂寞"。
   * 原插件遇到这种情况是明确报错的。
   */
  const atLooksOk = (s) => {
    if (!/^[0-9A-Za-z_-]{2,}$/.test(s)) return false;
    // 真实 openid 都是 32 位；短 id 基本是模型凭空编的。只放行通讯录里确实存在的，
    // 免得拼出 `<qqbot-at-user id="ok" />` 这种非法标签把整条消息带废（审查报告 B8）。
    if (s.length >= 16) return true;
    try {
      return ctx.memory?.getPerson?.(s)?.openid === s;
    } catch {
      return false;
    }
  };
  const atBad = atTokens.filter((s) => !atLooksOk(s));
  const atOk = atTokens.filter((s) => atLooksOk(s));
  const atOver = atOk.slice(MAX_AT);
  const atIds = atOk.slice(0, MAX_AT);
  const problems = [];
  if (atBad.length) {
    problems.push(`这些 @ 的 openid 看着不合法，没带上：${atBad.join(', ')}（要 openid 或短码对应的完整 id）`);
  }
  if (atOver.length) {
    problems.push(`一次最多 @ ${MAX_AT} 个人，多出来的 ${atOver.length} 个没带上：${atOver.join(', ')}`);
  }
  let atNote = '';
  if (atIds.length && scene === 'c2c') {
    atIds.length = 0;
    atNote = '（私聊不能 @ 人，这条按普通消息发出）';
  }

  /**
   * 模型把换行写成字面量 `\n`（多转义了一层）时先还原——
   * 不然群友收到的是一行里夹着字母 `\n`，而且分条逻辑也切不开。
   */
  const text = unescapeLiteralNewlines(String(args.text ?? '')).trim();

  /**
   * 模型爱把「@昵称」直接写进正文——那只是普通文字，**不会真的 @ 到人**，
   * 对方连提醒都收不到。这里不替它改（自动 @ 可能 @ 错人），只在回执里
   * 点一次，能查到 openid 的连 id 一起给它，省得它再翻上下文。
   */
  let handAtNote = '';
  if (!atIds.length && scene === 'group' && text.includes('@')) {
    const asked = new Set();
    for (const m of text.matchAll(/@([^\s@，。！？、,:;：；)）】\]]{1,24})/g)) asked.add(m[1]);
    const tips = [];
    for (const name of [...asked].slice(0, 3)) {
      const hits = ctx.memory?.people?.({ q: name, limit: 5 }) ?? [];
      const hit = hits.find((p) => {
        const names = [p?.note, ...(p?.names ?? [])].filter(Boolean).map(String);
        return names.some((n) => n === name || n.includes(name) || name.includes(n));
      });
      tips.push(hit ? `「${name}」→ at 填 "${hit.openid}"` : `「${name}」没查到对应的人`);
    }
    if (tips.length) {
      handAtNote = `（正文里的 @ 只是普通文字，不会真的 @ 到人、对方也收不到提醒；${tips.join('；')}）`;
      atNote = `${atNote}${handAtNote}`;
    }
  }
  const atTags = scene === 'group' ? atIds.map((id) => `<qqbot-at-user id="${id}" />`) : [];
  /**
   * 收集这次 at 的人**可能被模型抄进正文的名字**：群名片（本批消息里能查到的）
   * + 记忆里的昵称/备注名。模型抄的时候可能带也可能不带 `#短码`，
   * `stripHandWrittenAt` 两种形态都认。
   */
  const atNames = [];
  for (const id of atIds) {
    if (msg?.sender?.openid === id && msg?.sender?.nickname) atNames.push(msg.sender.nickname);
    const p = ctx.memory?.getPerson?.(id);
    if (p) {
      const main = pickName(p.names);
      if (main) atNames.push(main);
      // 档案里的备注常常就是群友叫他的名字，一并当候选
      if (p.note) atNames.push(String(p.note).trim());
      // 同一人的其它别名也可能被模型抄出来
      /**
       * `p.names` 是**数组**（`memory.js` 里 `names: []`）。以前写成
       * `Object.keys(p.names ?? {})`，拿到的是下标 `"0"`、`"1"` ——
       * 真实别名一个都没进候选，反而让 `stripHandWrittenAt` 把正文里的
       * `@0`、`@1` 当名字删掉（审查报告 B2）。兼容老数据里可能存的数组/对象两种形态。
       */
      const aliases = Array.isArray(p.names) ? p.names : Object.values(p.names ?? {});
      for (const n of aliases) {
        const alias = String(n ?? '').trim();
        if (alias) atNames.push(alias);
      }
    }
  }
  const cleanText = stripHandWrittenAt(text, atIds, atNames);
  const body = atTags.length ? `${atTags.join(' ')} ${cleanText}` : cleanText;

  const wantMd = args.markdown === true;
  const useMd = scene === 'group' && (wantMd || atTags.length > 0);
  const mdOnlyForAt = useMd && !wantMd;
  const demoted = wantMd && scene !== 'group';
  const plainBody = demoted ? toPlainText(body) : body;

  const images = Array.isArray(args.images)
    ? args.images.map(String).map((s) => s.trim()).filter(Boolean)
    : String(args.images ?? '')
        .split(/[,，、\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
  const memes = Array.isArray(args.memes)
    ? args.memes.map(String).map((s) => s.trim()).filter(Boolean)
    : String(args.memes ?? '')
        .split(/[,，、\s]+/)
        .map((s) => s.trim())
        .filter(Boolean);
  const files = Array.isArray(args.files)
    ? args.files.map(String).map((s) => s.trim()).filter(Boolean)
    : String(args.files ?? '')
        .split(/[\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);

  const wantImages = r.sendImages !== false ? images.slice(0, Math.max(0, r.maxImages)) : [];
  const wantMemes = config.memes?.enabled !== false ? memes : [];
  const wantFiles = config.media?.outbound !== false ? files.slice(0, Math.max(0, r.maxFiles)) : [];

  /**
   * 只把 `endTurn:true` 当"收尾开关"单独调一次（用户 m06826 现场遇到）：
   * 上一句已经用另一个调用发出去了，模型想再说一声"完了"，于是发了个
   * `{text:"", endTurn:true}`。这不是要发东西，而是收尾——不该再返回
   * 「什么都没给」让模型多绕一轮。真发东西的调用照旧走下面的检查。
   */
  if (
    args.endTurn === true &&
    !plainBody &&
    !atTags.length &&
    !wantImages.length &&
    !wantMemes.length &&
    !wantFiles.length
  ) {
    ctx.stopTurn?.('endTurn');
    return '本轮到此结束（这次没有要发的新内容）。';
  }

  if (!plainBody && !atTags.length && !wantImages.length && !wantMemes.length && !wantFiles.length) {
    return '什么都没给：text 是空的，也没有图片/表情/文件。要说的话就写 text；不想说就别调这个工具。';
  }

  // 上限按"还没发出去的 + 已经发出去的"算：只算 delivered 永远是 0
  const queued = buf.size + buf.delivered;
  if (queued >= r.maxPerTurn) {
    return `这一轮已经排了 ${queued} 条，到上限了（reply.maxPerTurn=${r.maxPerTurn}）。剩下的话留到下一轮，或者合并成一条。`;
  }
  /** 本次调用开始前队列里已有的条数：撤回只挂在这之后新排的那些 */
  const queueMark = buf.items.length;

  const notes = [];

  // —— 文字 ——
  /**
   * 「空行要不要拆」要跟着这条消息一起交给投递端。
   *
   * 以前只在这里用来 `splitMessages()` 切段，push 的条目里没有 `split`
   * 字段，投递端 `byBlankOf(item.split)` 收到 `undefined` → 走"自动"，
   * 于是模型显式写 `split:false`（整条不拆）在投递时又被空行拆开了。
   */
  /**
   * 分条方式：
   *  · 默认按空行拆（单个 `\n` 只是同一段里的换行）；
   *  · 模型传 `splitLines:true` 时，**每个换行都拆**。
   *
   * 模型常把「空行分条」记成「换行分条」：写了单个 `\n` 以为发了两条、实际合成了
   * 一条（真机被用户抓到过）。给它一个显式开关，比让它猜「空行」稳；回执也会
   * 说清这次是按哪种规则拆的。
   */
  const byLine = byLineOf(args.splitLines);
  const byBlankLine = byLine ? false : byBlankOf(args.markdown === true, args.split, demoted, mdOnlyForAt);
  let pieces = [];
  if (plainBody) {
    pieces = splitMessages(plainBody, r.chunkChars, { byBlankLine, byLine });
  }
  if (pieces.length) {
    for (const piece of pieces) {
      buf.push({
        kind: 'text',
        text: piece,
        markdown: useMd,
        demoted,
        mdOnlyForAt,
        split: byBlankLine,
        byLine,
        origin: 'reply',
      });
    }
    const onePieceHasInnerNewline =
      !byLine && pieces.length === 1 && /[^\n]\n[^\n]/.test(plainBody);
    notes.push(
      pieces.length > 1
        ? byLine
          ? `文字 ${pieces.length} 条（按 newline 拆开了，分 ${pieces.length} 次发出）`
          : `文字 ${pieces.length} 条（被 blank line/字数拆开了，分 ${pieces.length} 次发出）`
        : onePieceHasInnerNewline
          ? '文字 1 条（该消息未被拆分成多条：单个 newline（\\n）不会分条，想拆分用 splitLines:true，或 blank line（\\n\\n）。）'
          : '文字 1 条（该消息未被拆分成多条）',
    );
  }

  // —— 图片 ——
  for (const raw of wantImages) {
    const hit = ctx.resolveImage?.(raw);
    if (!hit) {
      problems.push(
        `图片 ${raw} 没找到（只能用【图片编号】里的 id —— 就是图片文件名前缀，或者工作目录/媒体目录下的路径、http(s) 链接）`,
      );
      continue;
    }
    buf.push({ kind: 'image', source: hit, origin: 'reply' });
    notes.push(`图片 ${raw} 1 张`);
  }
  if (images.length > wantImages.length) {
    problems.push(`图片太多，只发了前 ${wantImages.length} 张`);
  }

  // —— 表情 ——
  for (const raw of wantMemes) {
    const id = /^m?(\d+)$/i.exec(raw)?.[1] ? `m${/^m?(\d+)$/i.exec(raw)[1]}` : raw;
    const p = ctx.memes?.pathOf(key, id);
    if (!p) {
      problems.push(`表情 ${raw} 本群库里没有这个 id（只能用清单里列出的）`);
      continue;
    }
    buf.push({ kind: 'image', source: p, meme: id, origin: 'reply' });
    ctx.memes.noteUsed(key, id);
    notes.push(`表情 ${id} 1 个`);
  }

  // —— 文件 ——
  for (const raw of wantFiles) {
    /**
     * 相对路径先在工作区里找，再退回数据目录。
     *
     * `fs{action:'write'}` 写出来的文件都落在 `data/workspace/` 下，返回的也是
     * 相对工作区的路径（`清单.md`）。如果这里只按 `ctx.cwd`（数据根）解析，
     * 模型照着工具返回的原样回填就会变成 `data/清单.md` —— 文件明明写成功了，
     * 发的时候却说"找不到"。所以顺序是：工作区命中优先，再退回数据目录。
     */
    let abs = '';
    if (path.isAbsolute(raw)) {
      abs = raw;
    } else {
      const inWs = ctx.workspace ? path.resolve(ctx.workspace, raw) : '';
      const inCwd = path.resolve(ctx.cwd ?? process.cwd(), raw);
      abs = inWs && fs.existsSync(inWs) ? inWs : inCwd;
    }
    const chk = checkSendablePath(abs, { cwd: ctx.cwd, roots: ctx.allowedRoots });
    if (!chk.ok) {
      problems.push(`文件 ${raw} 不能发：${chk.note ?? '不在允许的目录里'}`);
      continue;
    }
    let size = 0;
    try {
      size = fs.statSync(abs).size;
    } catch {
      problems.push(`文件 ${raw} 不存在（找的是 ${abs}）。要发自己写的文件，先用 fs{action:"write"} 写好，再把返回的路径原样填进来`);
      continue;
    }
    const maxMB = Number(config.media?.maxMB) || 50;
    if (size > maxMB * 1024 * 1024) {
      problems.push(`文件 ${path.basename(abs)} 有 ${Math.round(size / 1024 / 1024)}MB，超过上限 ${maxMB}MB`);
      continue;
    }
    buf.push({ kind: 'file', source: abs, origin: 'reply' });
    notes.push(`文件 ${path.basename(abs)} 1 个`);
  }

  // —— 撤回 ——
  const recallAfter = Number(args.recallAfter);
  if (Number.isFinite(recallAfter) && recallAfter > 0) {
    /**
     * 只给**这一次调用新排的**消息挂撤回。
     *
     * 以前遍历 `buf.items` 全量，把本轮之前已经排好的消息也一起挂上了——
     * 模型这一轮说了三句，最后一句带了 `recallAfter`，结果前两句也被撤回，
     * 群里看到的是"话说到一半被删掉"。
     */
    for (let i = queueMark; i < buf.items.length; i += 1) {
      const item = buf.items[i];
      if (!item || item.recallAfter) continue;
      item.recallAfter = Math.min(RECALL_MAX_SEC, Math.max(1, Math.round(recallAfter)));
    }
    notes.push(`发完 ${Math.min(RECALL_MAX_SEC, Math.round(recallAfter))} 秒后撤回`);
  }

  const summary = notes.filter(Boolean).join('；') || '文字 1 条';
  /**
   * Markdown 提示要跟实际拆分口径一致。
   *
   * 以前只要 `useMd` 就写"空行也拆"，可 `byBlankLine` 为 false 时（比如模型
   * 明确 `split:false`）根本没拆——模型照着提示去排版，结果全挤成一条。
   */
  const mdNote = useMd
    ? byBlankOf(args.markdown === true, args.split, demoted, mdOnlyForAt)
      ? '（Markdown，blank line 也拆）'
      : '（Markdown，整条不拆）'
    : demoted
      ? '（私聊不支持 Markdown，已降级纯文本，星号/井号/反引号都去掉了）'
      : '';
  const bad = problems.length ? `${PARTIAL_FAIL}${problems.join('；')}。` : '';

  /**
   * **调用即发**：塞进队列的这一刻就投递，不再等这一轮模型把话说完。
   *
   * 以前回执写「本轮模型结束后会真正发出」——模型连续翻网页、写文件的长回合，
   * 群里要等十几秒才看到一句"在的"。现在复用轮末那条投递管线立刻发，
   * 回执也改成"真发了多少"：发了几条、被去重跳过几条、几条进了自动重试。
   * 没有 `flushReply`（单测/经典模式）才退回旧文案。
   */
  const flushed = typeof ctx.flushReply === 'function' ? await ctx.flushReply() : null;
  /**
   * 记到**这一步**的发送回执里（用户 m06036 的 stopAfterSend 用）。
   *
   * 不记的话引擎只能拿"整轮累计"做差：上一步的自动重试可能刚好在这一步
   * 成功，于是本轮明明没发新内容，却被当成"刚发完"提前收尾（审查 P2-4）。
   */
  if (flushed && !flushed.busy) {
    ctx.stepReplySent = (Number(ctx.stepReplySent) || 0) + (Number(flushed.sent) || 0);
    ctx.stepReplyFailed = (Number(ctx.stepReplyFailed) || 0) + (Number(flushed.failed) || 0);
    ctx.stepReplyRetried = (Number(ctx.stepReplyRetried) || 0) + (Number(flushed.retried) || 0);
  }
  if (!flushed) return `${bad}已排队 ${summary}。本轮模型结束后会真正发出。`;
  if (flushed.busy) {
    return `${bad}${summary} 已排入投递队列（上一条还在发，这一轮结束前补发）${mdNote}${atNote}。`;
  }

  const tail = [];
  if (Number(flushed.sent) > 0) tail.push(`已发出：${summary}`);
  if (Number(flushed.duplicate) > 0) {
    tail.push(
      Number(flushed.sent) > 0
        ? `另有 ${flushed.duplicate} 条与刚发过的完全一样，被去重跳过`
        : '这条和刚发过的完全一样，被去重跳过了（reply.dedupeSec）',
    );
  }
  if (Number(flushed.retried) > 0) tail.push(`${flushed.retried} 条投递失败，已进入自动重试`);
  if (Number(flushed.failed) > 0) tail.push(`${flushed.failed} 条没发出去`);
  if (!tail.length) tail.push('已提交，但没有实际发出（检查「发图片/发文件」开关）');
  /**
   * 软提醒：模型习惯"一句话调一次工具"，每多调一次，整段上下文都要重发。
   * 只在"这一轮已经发了 ≥2 条、而这次又只发 1 条"时说一句——这正是它把
   * 一句话拆成三次的地方；不拦它继续调，只告诉它下次可以并成一次。
   */
  const turnSent = Number(flushed.turn?.sent) || 0;
  const batchHint =
    pieces.length === 1 && turnSent >= 2
      ? '（本轮已经单独发了 2 条以上：想连说几句就把它们放进同一次调用、用 blank line（空行）隔开，别一句一次调用——每多调一次工具，前面整段上下文都要重发一遍）'
      : '';
  /**
   * `endTurn`（用户 m06298）：说完了就收尾。
   *
   * 和 `silent` 的区别：silent 是一条都不发、直接结束；endTurn 是**发成功之后**
   * 结束，模型不用再被叫一次回来写「（已回复）」这种没用的正文。
   * 只在真的发出（sent>0）时结束：失败/进重试时留着这一轮，让模型看到回执、
   * 必要时补一句或改口；被去重跳过（duplicate）也算没发新内容，不结束。
   */
  const ended = args.endTurn === true && Number(flushed.sent) > 0 && !flushed.failed && !flushed.busy;
  if (ended) ctx.stopTurn?.('endTurn');
  return `${bad}${tail.join('；')}${mdNote}${atNote}${batchHint}${ended ? '（本轮到此结束）' : ''}。`;
}

// ------------------------------------------------------------- qq_remember

function rememberTool(args, ctx) {
  const { memory, key, msg } = ctx;
  if (!memory?.enabled) return '记忆功能没开，记不了。';
  const text = String(args.text ?? '').trim();
  if (!text) return 'text 是空的，没记。';
  const kind = modelKind(args.kind, 'fact');
  const rec = memory.add({
    kind,
    text: text.slice(0, MAX_TEXT),
    scope: key,
    /**
     * 字段名是 `name`，不是 `nickname`。
     *
     * `MemoryStore.add()` 里读的是 `actor.name`（`lib/memory.js:333`），
     * 以前传的是 `nickname`，于是每条记忆的 actor 姓名都是空的——
     * 「谁记的」这个信息在档案里永远显示不出来。
     */
    actor: { openid: msg?.sender?.openid ?? '', name: msg?.sender?.nickname ?? '' },
  });
  if (!rec?.added) {
    if (rec?.rejected) return `没记：${rec.rejected}`;
    // 近义重复时把"已经记过的那句"给模型看一眼：它才知道自己记重了，别再记一次
    if (rec?.near) {
      return rec?.updated
        ? `这条跟已经记过的意思一样，没新增；不过新说法更全，已经把那条补成：${rec.text}`
        : `这条跟已经记过的意思一样，没再记（已有的：${rec.near}）`;
    }
    return '这条和已经记过的重复了，没再记。';
  }

  const about = String(args.about ?? '').trim();
  let extra = '';
  if (about) {
    /**
     * 不再要求"这个人已经有档案"。
     *
     * `memory.addPersonFact()` 自己就会建 person（`lib/memory.js:586-594`），
     * 外面的 `if (getPerson(about))` 只会把"给新认识的人写一条事实"挡掉——
     * 表现是模型明明调了 `qq_remember{about}`，档案里却什么都没有。
     */
    const known = Boolean(memory.getPerson(about));
    const added = memory.addPersonFact(about, text.slice(0, MAX_TEXT));
    const who = withCode(pickName(memory.getPerson(about)?.names) || '', about);
    if (!added) extra = `（${who} 的档案里已经有类似的话了，没重复写）`;
    else if (known) extra = `，同时记进了 ${who} 的档案（跨群可见）`;
    else extra = `，并新建了 ${who} 的人物档案`;
  }
  return `记下了（${memoryLine(kind, text)}）${extra}`;
}

// ---------------------------------------------------------------- qq_group

/**
 * 写本群的群档案。
 *
 * 群档案（`groups{}`）以前是只读的空壳：`touchGroup()` 每条消息建一次、
 * 只传 `{name:''}`，模型既看不到也写不进去。现在两件事都补上了：
 * 这里负责写，`buildSystemContext()` 负责把非空字段注入【本群档案】。
 *
 * 不传任何字段 = 读一遍现在的档案，方便模型先看一眼再改。
 */
function groupToolRun(args, ctx) {
  const { memory, msg } = ctx;
  if (!memory?.enabled) return '记忆功能没开，群档案写不了（设置 → 记忆里打开）。';
  if (!msg || msg.scene !== 'group') return '私聊没有群档案——这个工具只在群里用。';
  const openid = String(msg.targetId ?? '').trim();
  if (!openid) return `${PARTIAL_FAIL}拿不到这个群的 openid，没写。`;

  const patch = {};
  for (const k of ['name', 'culture', 'notice']) {
    if (args[k] !== undefined) patch[k] = String(args[k] ?? '');
  }
  if (!Object.keys(patch).length) {
    const g = memory.getGroup(openid) ?? {};
    return (
      '没写东西，下面是现在的群档案（要改哪一项就把它抄进来，传空串 = 清掉）：\n' +
      `- 群名：${g.name || '（空）'}\n` +
      `- 风气：${g.culture || '（空）'}\n` +
      `- 规矩：${g.notice || '（空）'}`
    );
  }

  const r = memory.updateGroup(openid, patch);
  if (!r?.ok) return `${PARTIAL_FAIL}${r?.note || '没写进去'}`;
  const label = { name: '群名', culture: '风气', notice: '规矩' };
  const done = Object.keys(patch).map((k) => label[k]).join('、');
  return r.changed
    ? `已写入群档案（${done}）。下一轮的【本群档案】里就能看到。`
    : `群档案的${done}本来就是这些内容，没改动。`;
}

// --------------------------------------------------------------- qq_lookup

function lookupTool(args, ctx) {
  const { archive, memory, summaries, key, msg } = ctx;
  const what = String(args.what ?? '').trim();
  /**
   * 上限 30（原插件 `lib/index.js:5379` 就是 `Math.min(30, ...)`）。
   * 以前写 200，模型随手 `limit:200` 就能把几千字灌进上下文。
   */
  const limit = Math.max(1, Math.min(30, Number(args.limit) || 8));

  if (what === 'chat') return lookupChat(args, ctx, limit);
  if (what === 'memory') return lookupMemory(args, ctx, limit);
  if (what === 'people') return lookupPeople(args, ctx, limit);
  if (what === 'remind') return lookupRemind(args, ctx);
  if (what === 'summary') return lookupSummary(args, ctx, limit);
  return `what 只能是 chat / memory / people / remind / summary，收到的是「${what}」。`;
}

function chatLine(rec, ctx) {
  const seq = rec._seq ? `#${rec._seq} ` : '';
  const time = clockOfTs(rec.ts);
  const who = rec.t === 'out' ? `我(${ctx.botName || '机器人'})` : rec.who || '某人';
  return `- ${seq}${time} ${who}：${bodyOf(rec)}`;
}

function bodyOf(rec) {
  const bits = [];
  const text = String(rec.text ?? '').trim();
  if (text) bits.push(clip(text, 180));
  if (rec.attachments?.length) {
    const n = {};
    for (const a of rec.attachments) n[a.kind] = (n[a.kind] ?? 0) + 1;
    /**
     * 语音不算进「发了N条语音」的计数式标签里：它有自己的样式
     * `[语音消息：转写内容]`，模型查记录时直接能读到说了什么（见 lib/voice.js）。
     */
    const label = Object.entries(n)
      .filter(([k]) => k !== 'voice')
      .map(([k, v]) => `${v}${k === 'image' ? '张图' : k === 'video' ? '段视频' : '个文件'}`)
      .join('、');
    if (label) bits.push(`[发了${label}]`);
    const voice = hasVoiceMark(text) ? '' : voiceMarkOf(rec.attachments, { max: 160 });
    if (voice) bits.push(voice);
  }
  if (rec.files?.length) bits.push(`[文件 ${rec.files.join('、')}]`);
  if (rec.recalled) bits.push('（已撤回）');
  return bits.length ? bits.join(' ') : '（空）';
}

function lookupChat(args, ctx, limit) {
  const { archive, key, msg } = ctx;
  // 对话存档被关掉时 `archive` 是 undefined，以前直接 `.window()` 抛 TypeError，
  // 模型只会看到"工具执行出错"，不知道是配置问题。
  if (!archive?.enabled) return '对话存档没开（设置里的 `archive.enabled`），翻不了聊天记录。';
  const who = String(args.who ?? '').trim();
  const wq = who ? `who:"${who}" ` : '';

  /** 只有在真的传了值时才转数字：`Number('')` 是 0，会让"没传"变成"第 0 条" */
  const numOf = (v) => {
    if (v === undefined || v === null || v === '') return NaN;
    const n = Number(v);
    return Number.isFinite(n) ? n : NaN;
  };
  /**
   * 时间点：既认毫秒时间戳，也认 `MM-DD HH:MM` / `HH:MM` / `YYYY-MM-DD HH:MM`。
   *
   * 原插件 `lib/index.js:5389` 用的就是 `parseClock`。以前这里只写 `Number(...)`，
   * 模型按提示词里的习惯传 `'11-02 04:00'` → NaN → 时间窗口整个失效，返回"那个时间段没有消息"。
   */
  const tsOf = (v) => {
    const n = numOf(v);
    if (Number.isFinite(n) && n > 1e11) return n;
    return parseClock(v);
  };

  const seqArg = numOf(args.seq);
  // `from` 是数字就是绝对序号；是时间字样就走下面的时间分支
  const fromN = Number.isFinite(seqArg) ? seqArg : numOf(args.from);
  const toN = numOf(args.to);

  // ① 序号区间（`seq` 等价于 `from:数字`）
  if (Number.isFinite(fromN) || Number.isFinite(toN)) {
    const w = archive.window(key, { from: Number.isFinite(fromN) ? fromN : 1, to: Number.isFinite(toN) ? toN : 0, limit, who });
    const rows = w.records ?? [];
    if (!rows.length) {
      return `序号 ${fromN}~${toN} 之间没有消息（这个会话一共 ${w.total ?? 0} 条${w.filtered ? '，已按 who 筛选' : ''}）。`;
    }
    return [
      `第 ${w.from}~${w.to} 条（共 ${rows.length} 条${w.filtered ? '，已按某人筛选，序号是筛后的' : ''}）：`,
      ...rows.map((r, i) => chatLine({ ...r, _seq: w.from + i }, ctx)),
      `\n往前：${wq}seq:${w.cursorPrev}｜往后：${wq}seq:${w.cursorNext}`,
    ].join('\n');
  }

  // ② 时间区间
  const fromTs = tsOf(args.fromTs) || tsOf(args.from);
  const toTs = tsOf(args.toTs) || tsOf(args.to);
  if (fromTs || toTs) {
    const all = archive.all(key).filter((r) => (!fromTs || r.ts >= fromTs) && (!toTs || r.ts <= toTs));
    const rows = (who ? all.filter((r) => r.openid === who || r.who === who) : all).slice(0, 200);
    if (!rows.length) return '那个时间段没有消息。';
    return [`那个时间段 ${rows.length} 条：`, ...rows.map((r) => chatLine(r, ctx))].join('\n');
  }

  // ③ 关键词
  const q = String(args.query ?? '').trim();
  if (q) {
    const found = archive.search({ q, key, limit: Math.max(limit * 2, 20) });
    const hits = found.hits ?? [];
    if (!hits.length) return `没搜到「${q}」。`;
    const around = args.context === true || args.around ? Math.min(10, Math.max(1, Number(args.around) || 3)) : 0;
    if (!around) {
      return [`搜到 ${hits.length} 条（关键词：${q}）：`, ...hits.map((r) => chatLine(r, ctx))].join('\n');
    }
    // 展开上下文并合并重叠窗口
    const all = archive.all(key);
    const seqOf = new Map(all.map((r, i) => [r.id, i + 1]));
    const windows = [];
    for (const h of hits) {
      const seq = seqOf.get(h.id) ?? 0;
      if (seq <= 0) continue;
      const lo = Math.max(1, seq - around);
      const hi = Math.min(all.length, seq + around);
      const last = windows.at(-1);
      if (last && lo <= last.hi + 1) last.hi = Math.max(last.hi, hi);
      else windows.push({ lo, hi, ts: h.ts });
    }
    const out = [];
    windows.slice(0, 8).forEach((w, i) => {
      out.push(`〔第 ${i + 1} 段，命中 ${clockOfTs(w.ts)} 附近，${w.hi - w.lo + 1} 条〕`);
      for (let s = w.lo; s <= w.hi; s += 1) {
        const rec = all[s - 1];
        if (rec) out.push(chatLine({ ...rec, _seq: s }, ctx));
      }
    });
    return out.join('\n');
  }

  // ④ 最近若干条
  const rows = archive.recent(key, Math.min(60, limit));
  if (!rows.length) return '这个会话还没有存档。';
  const total = archive.all(key).length;
  return [
    `最近 ${rows.length} 条（一共 ${total} 条）：`,
    ...rows.map((r, i) => chatLine({ ...r, _seq: total - rows.length + i + 1 }, ctx)),
    `\n想往前翻：from:${Math.max(1, total - rows.length - 20)} to:${Math.max(1, total - rows.length)}`,
  ].join('\n');
}

function lookupMemory(args, ctx, limit) {
  const { memory, key } = ctx;
  if (!memory?.enabled) return '记忆功能没开（设置里的 `memory.enabled`），查不了。';
  const q = String(args.query ?? '').trim();
  const kinds = ['fact', 'pref', 'episode', 'persona'];
  /**
   * `memory.list()` 返回的是 `{ total, entries }`，**不是数组**。
   * 直接 for-of 会得到 "list is not a function or its return value is not iterable"，
   * 模型只会看到一句工具报错，然后按硬规矩停手 —— 等于查询功能整个坏掉。
   */
  const fetch = (kind, n) => memory.list({ scope: key, q, kind, limit: n }).entries ?? [];
  const picked = [];
  for (const kind of kinds) {
    const rows = fetch(kind, 1);
    if (rows[0]) picked.push(rows[0]);
  }
  const seen = new Set(picked.map((r) => r.id));
  for (const kind of kinds) {
    if (picked.length >= limit) break;
    for (const row of fetch(kind, limit * 2)) {
      if (picked.length >= limit) break;
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      picked.push(row);
    }
  }
  if (!picked.length) {
    return q ? `记忆里没有跟「${q}」相关的条目。` : '这个会话还没记过任何事。';
  }
  /**
   * **每一行都带 id**。
   *
   * `qq_forget` 要 id 才能删，但这里以前只打 `memoryLine(kind, text)`（种类 + 正文），
   * id 藏在返回对象里没露出来。模型看得见条目、拿不到 id，于是真机上它回了
   * 「查不到 id，删不了」——工具明明做对了，是查询这边没给钥匙。
   *
   * id 放行首并加方括号：模型抄的时候不容易把正文末尾的标点一起抄进去。
   * （不要用 `withCode`：那是给 openid 拼短码的，会把 `m1ja6d` 显示成 `m1ja6d#ja6d`。）
   */
  /**
   * 行首带日期、行尾带时效标签，和提示词里的【我记得的事】同一套格式。
   * 旧记忆不删，但模型能看出"这条是 9 月的"。
   */
  const stale = picked.some((r) => ageTag(r.ts) === '可能过时');
  return [
    `记忆里翻到 ${picked.length} 条（要删就用 qq_forget{what:"entry", id:"…"}）：`,
    ...picked.map((r) => `- [${r.id}] ${datedMemoryLine(r.kind, r.text, r.ts)}`),
    ...(stale ? ['（标了「可能过时」的是 30 天以前记的；引用前先确认现状，别当刚发生。）'] : []),
  ].join('\n');
}

function lookupPeople(args, ctx, limit) {
  const { memory, msg } = ctx;
  if (!memory?.enabled) return '记忆功能没开（设置里的 `memory.enabled`），查不了人物档案。';
  const q = String(args.query ?? '').trim();
  const rows = memory.people({ q, limit: 200 });
  const target = msg?.scene === 'group' ? msg.targetId : '';
  const hit = rows.filter((p) => (target ? (p.groups ?? []).includes(target) : p.openid === msg?.targetId));
  const use = (hit.length ? hit : rows).slice(0, limit);
  if (!use.length) return q ? `没找到跟「${q}」有关的人。` : '还没认识任何人。';
  return [
    `共 ${use.length} 人：`,
    ...use.map((p) => {
      const role = target ? roleLabel((p.roles ?? {})[target]) : '';
      const facts = (p.facts ?? []).slice(-4).join('；');
      const note = p.note ? `备注：${p.note}` : '';
      const body = [facts, note].filter(Boolean).join('；');
      return `- ${withCode(p.names?.[0] ?? '', p.openid)}（${p.openid}${role ? `｜${role}` : ''}）${body ? `：${body}` : ''}`;
    }),
  ].join('\n');
}

function lookupRemind(args, ctx) {
  const { reminders, key } = ctx;
  if (!reminders) return '提醒功能没开。';
  const rows = reminders.list(key, { only: 'pending' });
  if (!rows.length) return '这个会话没有待触发的提醒。';
  return [
    `待触发 ${rows.length} 条：`,
    ...rows.map((r) => `- ${r.id}｜${new Date(r.at).toLocaleString('zh-CN')}｜${r.kind === 'send' ? '定时发送' : '叫醒我'}${r.text ? `｜${clip(r.text, 40)}` : ''}`),
  ].join('\n');
}

function lookupSummary(args, ctx, limit) {
  const { summaries, key, archive } = ctx;
  if (!summaries?.enabled) return '摘要功能没开。';
  if (summaries.isDeprecated(key) && !args.volume) {
    return '这个会话的摘要已被人工废弃，别拿它当事实。要原始对话用 qq_lookup{what:"chat"}。';
  }
  const q = String(args.query ?? '').trim();
  if (q) {
    const found = summaries.search(key, { q, limit: Math.min(60, limit) });
    const hits = found.hits ?? [];
    if (!hits.length) return `摘要里没搜到「${q}」。`;
    return [
      `摘要里搜到 ${hits.length} 行：`,
      ...hits.map((h) => `- ${h.line}${h.idx ? `  [旧卷 volume:${h.idx}]` : ''}`),
    ].join('\n');
  }
  const vol = Number(args.volume);
  if (Number.isFinite(vol) && vol > 0) {
    const v = summaries.volumeAt(key, vol);
    if (!v) return `没有第 ${vol} 卷。`;
    return `【第 ${vol} 卷】${v.text}`;
  }
  const cur = summaries.get(key);
  const out = [];
  out.push(cur?.text ? `【当前摘要】\n${cur.text}` : '【当前摘要】还没有。');
  /**
   * `chat:true`：连同"那段原始对话"一起给。
   *
   * 工具 schema 里声明了这个参数（"summary：连同那一段的原始对话一起看"），
   * 但实现里从来没读过 `args.chat`。摘要被压过的细节只能靠这里核对，
   * 不然模型只能看到要点、看不到原话。
   */
  if (args.chat === true || args.chat === 'true' || args.chat === 1) {
    if (!archive?.enabled) {
      out.push('（对话存档没开，看不到原始对话）');
    } else {
      const upto = Number(cur?.cursor) || 0;
      const rows = archive
        .all(key)
        .filter((r) => !upto || r.ts <= upto)
        .slice(-Math.min(60, Math.max(limit, 8)));
      if (!rows.length) out.push('（这段还没有原始对话）');
      else {
        out.push(`【这段的原始对话】最近 ${rows.length} 条（摘要只记要点，细节在这里）：`);
        for (const r of rows) out.push(chatLine(r, ctx));
      }
    }
  }
  const outline = summaries.outline(key, { perVolume: 3, maxVolumes: Math.min(20, limit) });
  const volumes = outline?.volumes ?? [];
  if (volumes.length) {
    out.push('【更早的摘要】');
    for (const v of volumes) {
      out.push(
        `- 第 ${v.idx} 卷（${v.from ? clockOfTs(v.from) : ''}~${v.cursor ? clockOfTs(v.cursor) : ''}）：${(v.keywords ?? []).join('、')}`,
      );
    }
  }
  const epochs = outline?.epochs ?? [];
  if (epochs.length) {
    out.push('【更早的纪要】（摘要的摘要，比旧卷再往前；每轮 system 里也有一份）');
    for (const e of epochs) {
      out.push(`- 第 ${e.idx} 段${e.level > 1 ? `（已合并 ${e.level - 1} 次）` : ''}：${e.head}`);
    }
  }
  /**
   * `history:true`：连摘要的**旧版本**一起列出来。
   *
   * 原插件的 `qq_lookup` 有这个参数（对应后台「摘要历史」那一栏），
   * 独立版把「旧卷」和「历史版本」混成一个概念了 —— 封存成旧卷是
   * `volumeAt()` 能按卷号取的；而 `summaries.history` 记的是
   * "同一条当前摘要被改过几次"，排查"摘要怎么越写越怪"时要用它。
   */
  if (args.history === true || args.history === 'true' || args.history === 1) {
    if (!summaries.history?.enabled) {
      out.push('（摘要历史没开，看不到旧版本）');
    } else {
      const rows = summaries.history.list(key, { limit: Math.min(20, Math.max(limit, 5)) });
      if (!rows.length) out.push('（这条摘要还没有历史版本）');
      else {
        out.push(`【摘要历史】${rows.length} 个旧版本（新的在前）：`);
        for (const r of rows) {
          const when = r.ts ? new Date(r.ts).toLocaleString('zh-CN', { hour12: false }) : '';
          const why = r.reason ? `｜${r.reason}` : '';
          out.push(`- ${when}${why}｜${clip(String(r.text ?? '').replace(/\s+/g, ' '), 80)}`);
        }
      }
    }
  }
  return out.join('\n');
}

// --------------------------------------------------------------- qq_recall

async function recallTool(args, ctx) {
  const { archive, api, key, msg, config } = ctx;
  // 撤回依赖存档里的 `msgId`；存档关着就没有可撤的清单，说清楚而不是抛 TypeError
  if (!archive?.enabled) return '对话存档没开（设置里的 `archive.enabled`），拿不到自己发过哪些消息，撤不了。';
  const target = msg?.scene === 'c2c' ? `/v2/users/${msg.targetId}` : `/v2/groups/${msg.targetId}`;
  const scan = Math.max(20, (Number(config.recall?.scan) || 30) * 2);
  const mine = archive.recent(key, scan).filter((r) => r.t === 'out' && r.ok !== false && r.msgId);

  /** 真的去撤一条（n / msg_id 两个入口共用，免得各写一份慢慢分岔）。 */
  const doRecall = async (pick) => {
    if (Date.now() - pick.ts > 120_000) {
      return `撤不了：这条是 ${clockOfTs(pick.ts)} 发的，已经超过 2 分钟。官方硬限制，没有绕过的办法。要补救只能在群里补一句说明。`;
    }
    const r = await api.recall(target, pick.msgId);
    if (!r.ok) return `${PARTIAL_FAIL}撤回失败：${r.hint ?? r.status}`;
    archive.mark(key, [pick.id], { recalled: true, recalledAt: Date.now() });
    return `已撤回${pick.text ? `：${clip(pick.text, 40)}` : ''}。群里现在看不到它了。`;
  };

  /**
   * 直接按 `msg_id` 撤。
   *
   * 工具 schema 里一直声明着这个参数（"备用：直接给消息 id"），但实现里
   * 全文没读过 `args.msg_id`——模型照着 schema 传进来会被当成"没传 n"，
   * 于是返回一张列表而不是撤回。现在补上。
   */
  const wantMsgId = String(args.msg_id ?? '').trim();
  if (wantMsgId) {
    const pick = mine.find((r) => r.msgId === wantMsgId);
    if (!pick) {
      return `${PARTIAL_FAIL}最近 ${scan} 条里没有 msg_id=${wantMsgId} 的我发的消息（只能撤自己刚发的）。`;
    }
    return doRecall(pick);
  }

  /** 没传 n 就是"给我列一下能撤什么" */
  const nGiven = args.n !== undefined && args.n !== null && args.n !== '';
  if (!nGiven) {
    if (!mine.length) return '这个会话我还没发过能撤回的消息。';
    const list = mine.slice(-Math.min(20, Number(args.limit) || 8)).reverse();
    return [
      '我最近发的（n 是序号，撤回用 qq_recall{n:N}）：',
      ...list.map((r, i) => {
        const left = 120_000 - (Date.now() - r.ts);
        const state = left > 0 ? `还能撤（剩 ${Math.round(left / 1000)} 秒）` : '已超 2 分钟，撤不了';
        return `${i + 1}｜${clockOfTs(r.ts)}｜${clip(r.text || '[媒体]', 40)}｜${state}`;
      }),
    ].join('\n');
  }
  const wanted = Number(args.n);
  // 传了 n 但不是正整数：明确报错，别默默退化成列表（原插件 `lib/index.js:5925` 同语义）
  if (!Number.isFinite(wanted) || wanted <= 0) return `${PARTIAL_FAIL}n 要填正整数（1 = 最近一条）。`;

  const list = mine.slice(-20).reverse();
  const pick = list[wanted - 1];
  if (!pick) return `只有 ${list.length} 条能撤的，没有第 ${wanted} 条。`;
  return doRecall(pick);
}

// ---------------------------------------------------------------- qq_meme

async function memeTool(args, ctx) {
  const { memes, key } = ctx;
  if (!memes?.enabled) return '表情库没开。';
  const action = String(args.action ?? '').trim();
  const id = String(args.id ?? '').trim();

  if (action === 'list') {
    const rows = memes.list(key);
    /**
     * 只映射必要字段。
     *
     * 以前直接 `JSON.stringify(rows)`，每条都带着 sha256、落盘路径、使用时间戳，
     * 几十条表情能吃掉好几千 token，还把本机路径写进上下文（原插件
     * `lib/index.js:6041` 只给 `{id, brief, keywords, uses}`）。
     */
    const slim = rows.map((e) => ({
      id: e.id,
      brief: e.brief || '',
      keywords: e.keywords ?? [],
      uses: e.uses ?? 0,
    }));
    return JSON.stringify({ 本群表情数: slim.length, entries: slim }, null, 1);
  }
  if (action === 'get') {
    const entry = memes.get(key, id);
    if (!entry) return `本群库里没有 ${id}。`;
    return JSON.stringify({ ...entry, path: memes.pathOf(key, id) }, null, 1);
  }
  if (action === 'send') {
    const p = memes.pathOf(key, id);
    if (!p) return `本群库里没有 ${id}，发不了。`;
    /**
     * 表情也是一条消息，同样受 `reply.maxPerTurn` 约束。
     *
     * 以前直接 push，模型一轮里能刷十几张表情——原插件
     * `lib/index.js:6051-6064` 两处都检查（注释明确"表情也是一条"），
     * 原插件 `test/reply-budget.mjs` 专门验证过。
     */
    const max = Math.max(1, Number(ctx.config?.reply?.maxPerTurn) || 3);
    const queued = ctx.buf.size + ctx.buf.delivered;
    if (queued >= max) {
      return `${PARTIAL_FAIL}这一轮已经排了 ${queued} 条，到上限了（reply.maxPerTurn=${max}），表情没发。`;
    }
    ctx.buf.push({ kind: 'image', source: p, meme: id, origin: 'meme' });
    memes.noteUsed(key, id);
    // 表情也是消息：跟 qq_reply 一样，调用完就投递，不回执"排队"
    const flushed = typeof ctx.flushReply === 'function' ? await ctx.flushReply() : null;
    if (!flushed) return `已排队发表情 ${id}。`;
    if (flushed.busy) return `表情 ${id} 已排入投递队列（上一条还在发，这一轮结束前补发）。`;
    if (Number(flushed.sent) > 0) return `已发出表情 ${id}。`;
    if (Number(flushed.duplicate) > 0) return `表情 ${id} 和刚发过的完全一样，被去重跳过了。`;
    return `${PARTIAL_FAIL}表情 ${id} 没发出去${Number(flushed.retried) > 0 ? '，已进入自动重试' : '（检查「发图片」开关）'}。`;
  }
  if (action === 'add') {
    const src = String(args.image ?? '').trim();
    /**
     * `ctx.resolveImage()` 返回的是**字符串**（本地绝对路径，或 http 地址），
     * 不是对象。以前写成 `hit?.localPath`，恒为 undefined，于是退化成
     * `fs.existsSync("img1")` 必假 → 模型每次收表情都报"找不到这张图"。
     * 顺带把 mediaType 也从扩展名算，以前写死 `image/jpeg`，PNG/GIF 会被
     * 存成 jpg（和原插件 `mimeOfPath` 的行为对齐）。
     */
    const hit = ctx.resolveImage?.(src);
    const localPath = (typeof hit === 'string' && hit ? hit : '') || (src && fs.existsSync(src) ? src : '');
    if (!localPath) {
      return `${PARTIAL_FAIL}找不到这张图：${src}（用【图片编号】里的 id，或者工作目录/媒体目录下的路径）`;
    }
    if (/^https?:\/\//i.test(localPath)) {
      return `${PARTIAL_FAIL}这张图是网络地址，收表情只支持【图片编号】或本地/媒体目录里的文件。`;
    }
    const chk = checkSendablePath(localPath, { cwd: ctx.cwd, roots: ctx.allowedRoots });
    if (!chk.ok) return `${PARTIAL_FAIL}${chk.note ?? '这个路径不允许读'}`;
    let bytes;
    try {
      bytes = fs.readFileSync(localPath);
    } catch (err) {
      return `${PARTIAL_FAIL}读不了这张图：${err?.message ?? err}`;
    }
    let brief = String(args.brief ?? '').trim();
    let description = String(args.description ?? '').trim();
    if (!brief || !description) {
      // 模型没写简介时，用识图缓存兜底（同一张图一般已经识别过了）
      const cached = ctx.visionCache?.get(digestOf(localPath));
      if (cached) {
        if (!brief) brief = clip(cached.text, 40);
        if (!description) description = cached.text;
      }
    }
    /**
     * `collect()` 返回的是 `{entry, duplicated}`，不是 entry 本身
     * （`lib/memes.js:311 / :349`）。以前整个塞进 `if (!entry)`，
     * 包装对象永远是真值，于是"重复收藏"永远检测不到，`describeMeme()`
     * 拿到的也是包装对象。
     */
    const collected = await memes.collect({
      groupKey: key,
      bytes,
      mediaType: guessMime(localPath),
      keywords: args.keywords,
      brief,
      description,
      source: 'qq_meme',
      messageId: ctx.msg?.msgId ?? '',
    });
    const entry = collected?.entry ?? null;
    if (!entry) return `${PARTIAL_FAIL}收表情失败（可能是超出上限了）。`;
    if (collected.duplicated) {
      return `这张图本群表情库里已经有了：${describeMeme(entry)}（本群共 ${memes.list(key).length} 个）`;
    }
    return `已收进本群表情库：${describeMeme(entry)}（本群共 ${memes.list(key).length} 个）`;
  }
  if (action === 'update') {
    const ok = memes.update(key, id, {
      brief: args.brief === undefined ? undefined : String(args.brief),
      keywords: args.keywords,
      description: args.description === undefined ? undefined : String(args.description),
    });
    return ok ? `改好了：${describeMeme(memes.get(key, id))}` : `本群库里没有 ${id}。`;
  }
  if (action === 'remove') {
    return memes.remove(key, id) ? `删掉了 ${id}。` : `本群库里没有 ${id}。`;
  }
  return `action 只能是 add / list / get / send / update / remove，收到的是「${action}」。`;
}

// -------------------------------------------------------------- qq_remind

function remindTool(args, ctx) {
  const { reminders, key, msg } = ctx;
  if (!reminders?.enabled) return '提醒功能没开。';
  const action = String(args.action ?? '').trim();
  const owner = msg?.sender?.openid ?? '';

  if (action === 'list') {
    const rows = reminders.list(key, { only: 'pending' });
    const all = reminders.list(key);
    if (!rows.length) {
      return all.length ? `没有待触发的（另有 ${all.length} 条已触发/已取消）。` : '这个会话没有提醒。';
    }
    return [
      `待触发 ${rows.length} 条${all.length > rows.length ? `（另有 ${all.length - rows.length} 条已触发/已取消）` : ''}：`,
      ...rows.map(
        (r) =>
          `- ${r.id}｜${new Date(r.at).toLocaleString('zh-CN')}｜${r.kind === 'send' ? '定时发送' : '叫醒我'}${r.text ? `｜${clip(r.text, 40)}` : ''}｜${statusLabel(r)}`,
      ),
    ].join('\n');
  }
  if (action === 'remove') {
    /**
     * `remove()` 返回 `{ok, note}` / `{ok, item}`，不是"成功就返回对象、失败返回 null"。
     *
     * 以前写 `r ? \`取消了 ${r.id}\` : ...`，失败时的 `{ok:false, note}` 也是真值，
     * 于是"没有这个任务 / 不是你建的 / 已经触发过了"全部报成"取消了 undefined"。
     */
    const r = reminders.remove(String(args.id ?? ''), { owner, by: 'model' });
    if (!r?.ok) return `${PARTIAL_FAIL}${r?.note ?? '取消失败'}`;
    return `取消了 ${r.item?.id ?? args.id}。`;
  }
  if (action === 'add') {
    /**
     * `parseWhen` 返回的是 `{ok:true, at}` / `{ok:false, note}`，**不是时间戳**。
     * 这里原来直接当数字用（`if (!at)`），对象永远是真值 → 检查不生效；
     * 再把对象传进 `add()`，`Number({...})` 是 NaN → 报「缺少时间」。
     * 两个 bug 互相掩盖：表现成"说超出上限，但列表是空的"（`r.hint` 也不存在，恒为 undefined）。
     */
    const parsed = parseWhen(String(args.at ?? ''));
    if (!parsed?.ok) {
      return `${parsed?.note ?? '时间看不懂'}。可以写 "2026-10-31 06:00"、"06:00"（过点算明天）或 "+600"（多少秒后）。`;
    }
    const kind = args.kind === 'send' ? 'send' : 'wake';
    const r = reminders.add({
      key,
      owner,
      at: parsed.at,
      kind,
      text: clip(unescapeLiteralNewlines(String(args.text ?? '')), 500),
      markdown: args.markdown === true,
      mention: String(args.mention ?? '').trim(),
    });
    if (!r?.ok) return `${PARTIAL_FAIL}${r?.note ?? '加不上（原因不明）。'}`;
    const adv = Number(ctx.config.reminder?.advanceSec) || 0;
    const newId = r.id ?? r.item?.id ?? '';
    /**
     * 成功时必须把**怎么取消**一起告诉模型。
     *
     * 原插件 `lib/index.js:5071` 的成功文本里带着
     * `qq_remind{action:'remove',id:'…'}`；少了这句，模型定了任务之后
     * 想撤只能瞎猜 id，或者干脆告诉用户"撤不了"。
     */
    return (
      `定好了：${new Date(parsed.at).toLocaleString('zh-CN')}${kind === 'send' ? ' 发那条话' : ' 叫醒我'}` +
      `${adv ? `（会提前 ${adv} 秒叫醒我，留出说话的时间）` : ''}。` +
      `${newId ? `\n想取消就调 qq_remind{action:'remove',id:'${newId}'}。` : ''}`
    );
  }
  return `action 只能是 add / list / remove，收到的是「${action}」。`;
}

export { byBlankOf };
