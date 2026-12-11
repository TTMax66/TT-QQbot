/**
 * 新会话首轮的「事件回顾」：把**没回复过的消息**也列进【我记得的事】。
 *
 * 为什么要从存档取，而不是从记忆库取：
 *  · 记忆只给"交给过模型的那批消息"写 event，**没叫模型的那些压根没进记忆**
 *    （打分不够 / 没 @ / 被名单挡住），所以它们永远不可能出现在【我记得的事】里；
 *  · 存档是**每条收发都有**的，能准确还原"谁说了什么、我回没回"。
 *
 * 三条硬规则（用户明确要求）：
 *  1. **只在新会话第一轮生成一次**——中途再给就会和对话历史重复（老问题）；
 *  2. 没回复的最多列 `unansweredLimit` 条，超了只留**最新**的几条，
 *     并在截断点加一行「达到上限」提示，让模型知道上面还有没回复的消息没列出来；
 *  3. 整段总共不超过 `recapLimit` 条（`memory.recapLimit`）。
 *     名额分配是**先给没回复的**（最多占 `unansweredLimit`），**剩下的全给
 *     回答过的 + 我主动发的**——所以"最近一堆没人管的消息"永远不会把
 *     "我之前答过的那部分"挤出回顾；两类再按时间交叉排序，
 *     模型看到的是"近期漏回 + 之前答过的片段"混在一起的真实时间线。
 *
 * 抽成纯函数：给定存档记录就能算出结果，单测不用起宿主。
 */

import { unescapeLiteralNewlines } from './reply.js';
import { voiceMarkOf, hasVoiceMark } from './voice.js';

/** 毫秒时间戳 → `HH:MM:SS`。 */
export function clockOfTs(ts) {
  const d = new Date(Number(ts) || Date.now());
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(
    d.getSeconds(),
  ).padStart(2, '0')}`;
}

/**
 * 把一段可能多行、带 markdown 的正文压成**一行**（可选截断）。
 *
 * 为什么必须压平：review 块（【我记得的事】/【开局快照】/消息行）是**一行一条**的列表，
 * 正文里只要有一个空行/换行，后面的内容就脱离列表、变成顶层段落；更要命的是
 * **代码围栏**——一条消息里出现奇数个 ```` ``` ````，从那里往后（包括【新消息】和
 * 这一轮的全部正文）在模型眼里都是代码块（2026-11-02 真机：首轮回顾里就有半个围栏，
 * 后半段提示词全被吞进代码块）。
 *
 * 两条规则：
 *  1. 换行（含连续空行）→ ` ⏎ `，内容始终在一行里；
 *  2. 连续 3 个以上反引号 → 2 个，**不让它开启/关闭代码块**（语义损失可忽略，
 *     而模型读到"半截代码块"的代价大得多）。
 *
 * `max` 只截长度，**不截在围栏中间**（因为围栏已经被降级，不存在"半个围栏"）。
 *
 * @param {string} raw
 * @param {{max?:number}} [opts] max=0 表示不截断
 */
export function inlineText(raw, { max = 80 } = {}) {
  let s = String(raw ?? '').replace(/\r\n?/g, '\n');
  // 先在行首去掉没意义的空白，再做压平；否则压平后会出现连续空格
  s = s
    .split('\n')
    .map((line) => line.replace(/^[ \t]+|[ \t]+$/g, ''))
    .filter((line, i, all) => line || (i > 0 && all[i - 1]))
    .join('\n')
    .trim();
  s = s.replace(/\n+/g, ' ⏎ ').replace(/ {2,}/g, ' ');
  s = s.replace(/`{3,}/g, '``');
  const limit = Math.max(0, Number(max) || 0);
  return limit && s.length > limit ? `${s.slice(0, limit)}…` : s;
}

/**
 * 一条存档记录 → 给模型看的内容（文字 + 附件摘要）。
 * 语音有转写就带上转写，没转写只写「几条语音」（别在这里编内容）。
 *
 * 正文走 `inlineText`：压成一行 + 降级围栏（见上）。
 *
 * **图片必须带编号和一句描述**。只写「发了1 张图」等于一句死话：
 * 模型手里既没有 id 去 `qq_see` 回看，也没有任何内容线索
 * （2026-12-08 真机：换会话后模型被问"还能看之前的图吗"，
 * 它只能去 `qq_see{msg_id}` 瞎试，然后回一句"图没了"）。
 *
 * 编号来源有两处，按可靠性排序：
 *  1. `rec.mediaStems[i]` —— 下载时写回存档的**媒体文件名前缀**，
 *     与 `prompt.mjs` 的 `imageIdOf` 同一套规则，也就是 `qq_see{image}` /
 *     `qq_reply{images}` 认的那个 id（跨会话、跨重启都能用）；
 *  2. `att.stem` / `att.imgStem` —— 本轮现算的、还没落盘的。
 *
 * 描述取 `rec.ai` 里同 `idx` 的那一行（识图结果），截短到 40 字：
 * 给回顾用不着全文，模型的 `qq_see` 才是看细节的正路。
 */
export function bodyOfRecord(rec, opts = {}) {
  const { idOf = null, descMax = 40 } = opts;
  const text = String(rec?.text ?? '').trim();
  const atts = Array.isArray(rec?.attachments) ? rec.attachments : [];
  const stems = Array.isArray(rec?.mediaStems) ? rec.mediaStems : [];
  const ai = Array.isArray(rec?.ai) ? rec.ai : [];
  const bits = [];
  if (text) bits.push(inlineText(text, { max: 80 }));
  if (atts.length) {
    const n = { image: 0, voice: 0, video: 0, file: 0 };
    /** 图片编号按附件顺序收集，和【图片编号】里的 `imgN` 序号规则保持一致 */
    const imgNotes = [];
    let imgAt = -1;
    const cap = Math.max(0, Number(descMax) || 0);

    /**
     * **图片描述按附件下标对齐**：`annotateVision()` 写的 `idx` 就是
     * `msg.attachments` 里的下标（见 `engine.preAnalyze`），不是"第几张图"。
     * 以前这里拿图片序号去对，消息里图片前面只要还有文件/语音，两边就错位，
     * 回顾里就只剩一个图片编号、描述消失（审查报告 B1，2026-12-11）。
     */
    /**
     * 判断这批 `ai` 的 `idx` 是哪种口径：
     *  · 有 url（新版）→ 附件下标；
     *  · 没有 url 时看 `idx` 是不是全都落在图片的附件下标上——是则按附件下标，
     *    否则按"第几张图"（旧版 0-based 图片序号）。
     * 以前这里对没有 url 的存档一概按图片序号，图片前夹了文件就错位（审查 B1）。
     * 但仍保留旧版的图片序号口径，不然 2026-12-11 之前的存档描述全丢。
     */
    const imageAttIndices = atts.map((a, i) => (a?.kind === 'image' ? i : -1)).filter((i) => i >= 0);
    const aiIdx = ai.map((x) => (x ? x.idx ?? x.index : undefined)).filter((v) => Number.isFinite(v));
    const aiUsesAttIndex =
      ai.some((x) => x && x.url) ||
      (aiIdx.length > 0 && aiIdx.every((v) => imageAttIndices.includes(v)));
    for (let attAt = 0; attAt < atts.length; attAt += 1) {
      const a = atts[attAt];
      if (!a) continue;
      n[a.kind] = (n[a.kind] ?? 0) + 1;
      if (a.kind !== 'image') continue;

      imgAt += 1;
      const id =
        (typeof idOf === 'function' ? idOf(a, imgAt + 1) : '') ||
        String(stems[imgAt] ?? a.stem ?? a.imgStem ?? '');
      /**
       * 匹配顺序：**先按 url**（`annotateVision` 每条都存 url，最不会错）。
       * 没有 url 的才是老存档：旧版把 `idx` 存成"第几张图"，拿附件下标去对，
       * 图前面只要还有文件/语音就会整段错位。判断法：这批 `ai` 有没有 url——
       * 有（新版）按附件下标；一个都没有（旧版）按图片序号。
       * 两种都匹配不到就**不显示描述**（宁缺勿错，审查 P2-5）——不再做
       * "反过来也试一下"的兜底，那会把 A 图的描述贴到 B 图上。
       */
      const row =
        (a.url ? ai.find((x) => x && x.url === a.url && x.ok !== false) : null) ??
        ai.find((x) => x && (x.idx ?? x.index) === (aiUsesAttIndex ? attAt : imgAt) && x.ok !== false) ??
        null;
      const desc = row?.text ? inlineText(String(row.text), { max: cap }) : '';
      if (id && desc) imgNotes.push(`${id}（${desc}）`);
      else if (id) imgNotes.push(id);
      else if (desc) imgNotes.push(`（${desc}）`);
    }

    const parts = [];
    if (n.image) parts.push(`${n.image} 张图`);
    if (n.video) parts.push(`${n.video} 段视频`);
    if (n.file) parts.push(`${n.file} 个文件`);
    if (parts.length) {
      const detail = imgNotes.length ? `：${imgNotes.join('、')}` : '';
      bits.push(`[发了${parts.join('、')}${detail}]`);
    }
    // 语音用统一样式（`[语音消息：…]`），内容为空也写「没转写」，见 lib/voice.js
    const voice = hasVoiceMark(text) ? '' : voiceMarkOf(atts, { max: 100 });
    if (voice) bits.push(voice);
  }
  return bits.join(' ').trim();
}

/**
 * 这一轮要不要给"新会话背景"（事件回顾 + 开局快照）。
 *
 * 两个条件缺一不可：
 *  · `opened` —— 这个会话在本进程里还没给过（每会话只给一次）；
 *  · `fresh`  —— 这个会话**是我们刚建出来的**，不是 resume 回来的老会话。
 *
 * 为什么第二个条件必须有（2026-11-03 真机）：插件重启后 `openedSessions` 是空的，
 * 而实际上那个会话已经聊了几十轮——只看 `opened` 会把它当成"新会话"，
 * 于是重启后的第一轮又发一次【我记得的事】和【开局快照】，
 * 而历史本来就在它的上下文里，纯属重复注入。
 *
 * @param {{opened?:boolean, fresh?:boolean}} [state]
 * @returns {boolean}
 */
export function shouldRecap({ opened = false, fresh = false } = {}) {
  return opened !== true && fresh === true;
}

/**
 * 生成新会话首轮的事件回顾。
 *
 * 输出是**消息行**，不是"问答对"：一条入站一行、它之后的每条回复各占一行，
 * 都带自己的时间（见下面实现里的说明）。
 *
 * @param {object[]} records  存档记录（`archive.recent()` 的结果，按时间升序）
 * @param {object} [opts]
 * @param {Set<string>} [opts.excludeMsgIds]  本批新消息 / 冷缓冲里还没交出去的：不算历史
 * @param {number} [opts.unansweredLimit]     没回复的最多列几条（0 = 不列）
 * @param {number} [opts.recapLimit]          整段最多几**行**（0 = 不限）
 * @param {string} [opts.botName]             机器人自己的名字（`我(鱼鱼bot)`）
 * @param {(rec:object)=>string} [opts.nameOf] 发送者显示名（带 #短码）
 * @returns {{
 *   rows: Array<{ts:number, text:string, hintBefore:boolean, hintKind:string}>,
 *   msgIds: Set<string>,
 *   truncated: boolean,
 *   answered: number,
 *   unanswered: number,
 *   kept: number,
 *   keptTotal: number,
 * }}
 */
export function buildSessionRecap(records, opts = {}) {
  const {
    excludeMsgIds = new Set(),
    unansweredLimit = 10,
    recapLimit = 30,
    botName = '我',
    nameOf = (rec) => rec.who || '某人',
    /**
     * 存档里没存过 `mediaStems`（老消息）时，用它按附件顺序现算编号。
     * 签名 `(att, index) => id`，`index` 是**图片序号**（从 1 开始，与 `imgN` 一致）。
     */
    idOf = null,
    descMax = 40,
  } = opts;
  const meName = botName || '我';

  /**
   * 第一遍：把存档拆成**时间线上的组**。
   *
   * 2026-12-06 改版：以前一条入站 + 它之后的第一条出站会合并成一行
   * （`- 07:41:28 某甲：联网｜我(鱼鱼bot)：@某甲 联网通了`）。问题有两个：
   *   · 回复被贴在**这一轮最后一条入站**后面，模型容易看成"这句话才是他说的"，
   *     而不是"我在回前面那个人"；
   *   · 回复自己的时间被吞掉，时间线看起来像同一秒发生的。
   * 现在改成**每组多行**：入站一行、它的每条回复各一行，都带自己的时间，
   * 组内仍按时间升序；组与组之间也按时间排序。
   */
  const groups = [];
  let pending = null;
  /** 入档顺序，作为**时间戳相同**时的排序依据（见下面 `sortStable` 的说明）。 */
  let order = 0;
  const closePending = () => {
    if (pending) {
      groups.push(pending);
      pending = null;
    }
  };

  for (const rec of Array.isArray(records) ? records : []) {
    if (!rec) continue;
    if (rec.t === 'in') {
      closePending();
      const msgId = String(rec.msgId ?? rec.id ?? '');
      if (msgId && excludeMsgIds.has(msgId)) continue;
      const body = bodyOfRecord(rec, { idOf: idOf || undefined, descMax });
      if (!body) continue;
      pending = {
        ts: Number(rec.ts) || 0,
        order: (order += 1),
        msgId,
        who: rec.who || '',
        openid: rec.openid || '',
        self: false,
        replyCount: 0,
        hintKind: '',
        rows: [],
      };
      pending.rows.push({
        ts: pending.ts,
        text: `${clockOfTs(pending.ts)} ${nameOf(pending)}：${body}`,
      });
    } else if (rec.t === 'out') {
      /**
       * 旧存档里可能留着字面量 `\n`（修复前的模型回复原样写进了存档）。
       * 回顾是 few-shot 示例，模型看到 `\n` 会照着学，所以这里也还原一次。
       */
      const text = unescapeLiteralNewlines(String(rec.text ?? '')).trim();
      const okOut = rec.ok !== false && Boolean(text);
      const ts = Number(rec.ts) || 0;
      const line = okOut ? inlineText(text, { max: pending ? 120 : 80 }) : '';
      if (pending) {
        // 一批多条入站只回一句时，回复挂在**这一批的最后一条**上（和 `rememberTurn` 一致），
        // 但每一句回复都单独占一行，不再拼进上一条入站的正文。
        if (line) {
          pending.replyCount += 1;
          pending.rows.push({ ts, text: `${clockOfTs(ts)} 我(${meName})：${line}` });
        }
      } else if (line) {
        // 主动消息：没有对应的入站，单独一组
        groups.push({
          ts,
          order: (order += 1),
          msgId: '',
          who: '',
          openid: '',
          self: true,
          replyCount: 0,
          hintKind: '',
          rows: [{ ts, text: `${clockOfTs(ts)} 我(${meName})：${line}` }],
        });
      }
    }
  }
  closePending();

  const unanswered = groups.filter((g) => !g.self && g.replyCount === 0);
  const answered = groups.filter((g) => !g.self && g.replyCount > 0);
  const selfGroups = groups.filter((g) => g.self);

  const perKind = Math.max(0, Number(unansweredLimit) || 0);
  const totalCap = Math.max(0, Number(recapLimit) || 0);

  // ① 没回复的：先按自己的上限取最新的几条，再被总上限压一道
  let keptUnanswered = perKind > 0 ? unanswered.slice(-perKind) : [];
  if (totalCap > 0 && keptUnanswered.length > totalCap) keptUnanswered = keptUnanswered.slice(-totalCap);

  /**
   * ② 剩下的名额**全给"回答过的 + 我主动发的"**（按时间留最新的）。
   *
   * 和旧版的唯一区别是"名额按**行**算而不是按组算"：一条入站带着两三条回复
   * 就是三四行，`recapLimit` 说的是"这段最多显示多少行"，
   * 所以从最新一组开始往回装，装不下就停（不再往前跳着挑，时间线会断）。
   */
  /**
   * 时间相同时按**入档顺序**排，别让排序算法自己决定。
   *
   * 真机 bug（2026-12-08）：QQ 把「图片」和紧随其后的「@我 看一下这张图片」
   * 两条消息打成了**同一个毫秒**（`ts: 1796733907000` 一模一样）。回顾分两趟
   * 组装——先放"回答过的"，再追加"没回复的"，最后才按 ts 合排。两个 ts 相等时，
   * `Array#sort` 保持的是**传入顺序**，于是没回复的那条图片消息被排到了它后面的
   * 回复（20:45:10 / 20:45:13）**下面**，时间线看着像"图是隔了 6 秒才发的"。
   *
   * 加 `order`（入档序号）做第二排序键即可：同一毫秒的消息，谁先入库谁在前。
   * 这个顺序对"图片 → 引用它的那句话"尤其重要，模型靠它判断图是谁发的、在说什么。
   */
  const sortStable = (a, b) => a.ts - b.ts || (a.order ?? 0) - (b.order ?? 0);

  const others = [...answered, ...selfGroups].sort(sortStable);
  let budget = totalCap > 0 ? Math.max(0, totalCap - keptUnanswered.length) : Infinity;
  const keptOthers = [];
  for (let i = others.length - 1; i >= 0; i -= 1) {
    const g = others[i];
    /**
     * **装不下就跳过这一组，继续看更老的**（审查报告 B5）。
     *
     * 以前是 `break`：最新那组（一条消息挂了好几条回复）一超预算，后面
     * 更老的组也全都不检查了，回顾可能只剩"没回复"的那几条。
     */
    if (g.rows.length > budget) continue;
    keptOthers.unshift(g);
    budget -= g.rows.length;
  }

  const cutUnanswered = unanswered.length > keptUnanswered.length;
  const cutOthers = others.length > keptOthers.length;

  // 按时间穿插：回答过的 + 保留的没回答的 + 我主动发的，一起排序
  const merged = [...keptOthers, ...keptUnanswered].sort(sortStable);

  /**
   * 提示行只挂在某一组**第一行前面**，所以两类截断可能抢同一个位置：
   *  · 整段被截断 → 最上面那组；
   *  · 只有"没回复"那类被截断 → 保留下来最老的那条没回复的消息。
   * 两个都成立且落在同一行时合成 `both`，不要吞掉其中任何一个意思。
   */
  if (cutOthers && merged.length) merged[0].hintKind = 'total';
  if (cutUnanswered && keptUnanswered.length) {
    const oldest = keptUnanswered.slice().sort(sortStable)[0];
    oldest.hintKind = oldest.hintKind ? 'both' : 'unanswered';
  }

  const rows = [];
  for (const g of merged) {
    g.rows.forEach((r, i) => {
      const first = i === 0;
      rows.push({
        ts: r.ts,
        text: r.text,
        hintBefore: first && typeof g.hintKind === 'string' && Boolean(g.hintKind),
        hintKind: first ? g.hintKind || '' : '',
      });
    });
  }

  return {
    rows,
    msgIds: new Set(groups.map((g) => g.msgId).filter(Boolean)),
    truncated: cutUnanswered || cutOthers,
    answered: answered.length,
    unanswered: unanswered.length,
    kept: keptUnanswered.length,
    keptTotal: rows.length,
  };
}

/** 截断提示的原文（渲染和测试共用，避免两处措辞不一致）。 */
export const RECAP_HINTS = {
  /** 没回复的那类到达 `unansweredLimit`。 */
  unanswered: '（没回答过的消息展示达到上限，上方只列出回答过的）',
  /** 整段到达 `recapLimit`：更早的消息没列出来。 */
  total: '（消息太多，这里只列出最近的一部分）',
  /** 两类都到上限了。 */
  both: '（消息太多，这里只列出最近的一部分；没回答过的另有更早的没列出）',
};

/** 兼容旧名字：默认就是"没回答过的到上限"那条。 */
export const RECAP_TRUNCATED_HINT = RECAP_HINTS.unanswered;
