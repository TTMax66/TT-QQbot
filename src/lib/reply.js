/**
 * 被动回复池 + 出站发送。
 *
 * ## 被动池为什么是「池」而不是「最后一条」
 *
 * 官方规则：每条入站消息的 `d.id` 是**被动回复凭证**，窗口 5 分钟，同一个 msg_id
 * 最多回 5 条（`msg_seq` 1→5）。如果只记最后一条，连发第二条就会撞 `40034128`。
 * 正确做法是把最近 N 条的 id 都留下，回复时挑「最新、且没用满 5 次」的那个：
 * 群里只要有正常聊天，就永远走被动，主动额度一次不花。
 *
 * ## 消息形态的取舍（全都是实测结论）
 *
 *  · 正文有 `@` → **msg_type=2 markdown**，纯文本会把 `<qqbot-at-user>` 原样吐出去；
 *    群聊 markdown 需要平台能力，失败（304036 / 40034124）就降级纯文本，把标签换成「@昵称」字样。
 *  · 媒体 → 先 `/files` 上传拿 `file_info`，再 msg_type=7；`media` 里**只能有 file_info**，
 *    多塞 file_uuid 直接 40011000（踩过）。撞上去重 40054005 就换一个 msg_seq。
 *  · 引用（`message_reference`）传了 QQ 客户端也不渲染，所以「回复谁」一律用 @发言人 表达。
 */

/** 官方窗口 5 分钟，默认留 30 秒余量（可在 `reply.passiveWindowMin` 里改）。 */
const PASSIVE_WINDOW_MS = 4.5 * 60_000;
const PASSIVE_MAX_USES = 5;

export class PassivePool {
  #byConversation = new Map();

  /**
   * @param {{windowMs?:number, maxUses?:number}} [opts]
   *        `windowMs` 以前写死 4.5 分钟，现在跟 `reply.passiveWindowMin` 走。
   */
  constructor({ windowMs = PASSIVE_WINDOW_MS, maxUses = PASSIVE_MAX_USES } = {}) {
    const w = Number(windowMs);
    this.windowMs = Number.isFinite(w) && w > 0 ? w : PASSIVE_WINDOW_MS;
    const m = Math.floor(Number(maxUses));
    this.maxUses = Number.isFinite(m) && m > 0 ? m : PASSIVE_MAX_USES;
    this.#byConversation = new Map();
  }

  /** 每条入站消息都进池。 */
  push(conversationKey, msgId) {
    if (!msgId) return;
    let list = this.#byConversation.get(conversationKey);
    if (!list) {
      list = [];
      this.#byConversation.set(conversationKey, list);
    }
    // 同一个 id 重复进来（重连时官方会重发）不要重复占位
    if (list.some((r) => r.id === msgId)) return;
    list.push({ id: msgId, at: Date.now(), used: 0 });
    if (list.length > 24) list.shift();
  }

  /**
   * 取一个可用凭证。
   * @returns {{msg_id:string, msg_seq:number}|null}
   */
  /**
   * 取一个可用凭证（**不预扣**）。
   *
   * 早先是"先 `used++` 再发送"——发送失败时这次配额就白白消耗掉了，
   * 于是模型看到「被动还剩 1 次」却怎么都发不出去（真机报过）。
   * 现在只在**确认发成功之后**才 `commit()`，失败就走 `release()` 把配额退回来。
   */
  peek(conversationKey) {
    const list = this.#byConversation.get(conversationKey);
    if (!list?.length) return null;
    const cutoff = Date.now() - this.windowMs;
    for (let i = list.length - 1; i >= 0; i--) {
      const rec = list[i];
      if (rec.at < cutoff) continue;
      if (rec.used >= this.maxUses) continue;
      // 下一个可用序号（不写回）
      return { msg_id: rec.id, msg_seq: rec.used + 1, _rec: rec };
    }
    return null;
  }

  /** 发送成功后确认消耗一次配额。 */
  commit(ticket) {
    if (!ticket?._rec) return;
    if (ticket._rec.used < this.maxUses) ticket._rec.used += 1;
    // 打上标记：只有真正 commit 过的才允许 release 退还。
    // （peek 不占配额；如果失败后无条件 used-=1，等于白送一次，长期会超过 5 次/凭证）
    ticket._committed = true;
  }

  /**
   * 成功后确认消耗，并把池子推进到**实际发出用的那个序号**。
   *
   * 降级重发（markdown 失败改纯文本、file_info 失败改 file_uuid）会把
   * `msg_seq` +1 再发一次；那条成功了，池子却只 +1，下一个序号就会撞上
   * 刚用过的那个 → 40054005 → `invalidate` 把整个 msg_id 的配额丢掉。
   */
  commitThrough(ticket, seq) {
    if (!ticket?._rec) return;
    this.commit(ticket);
    const n = Math.floor(Number(seq) || 0);
    if (n > ticket._rec.used) ticket._rec.used = Math.min(this.maxUses, n);
  }

  /** 发送失败（凭证不可用/网络错误）：把这次尝试占的配额退回来。 */
  release(ticket) {
    if (!ticket?._rec) return;
    if (!ticket._committed) return; // 没占过就别退
    ticket._committed = false;
    if (ticket._rec.used > 0) ticket._rec.used -= 1;
  }

  /** 兼容旧调用：取一个并立即占用（保留给测试与不关心失败回退的调用方）。 */
  take(conversationKey) {
    const ticket = this.peek(conversationKey);
    if (!ticket) return null;
    this.commit(ticket);
    // 返回纯数据（外部只关心 msg_id / msg_seq）；
    // `_committed` 是给 release() 用的内部标记，顺手一起摘掉。
    delete ticket._rec;
    delete ticket._committed;
    return ticket;
  }

  /** 主动消息撞 40034128（凭证失效）时，把这个 id 做废，下一轮换下一个。 */
  invalidate(conversationKey, msgId) {
    const list = this.#byConversation.get(conversationKey);
    const rec = list?.find((r) => r.id === msgId);
    if (rec) rec.used = this.maxUses;
  }

  /** 某个会话还有几个可用凭证（给状态面板用）。 */
  available(conversationKey) {
    const list = this.#byConversation.get(conversationKey) ?? [];
    const cutoff = Date.now() - this.windowMs;
    return list.filter((r) => r.at >= cutoff && r.used < this.maxUses).length;
  }

  /** 某个会话最多还能发几条（= 剩余凭证数 × 每凭证上限）。 */
  capacity(conversationKey) {
    const list = this.#byConversation.get(conversationKey) ?? [];
    const cutoff = Date.now() - this.windowMs;
    return list.reduce((sum, r) => (r.at >= cutoff ? sum + (this.maxUses - r.used) : sum), 0);
  }

  prune() {
    const cutoff = Date.now() - this.windowMs;
    for (const [key, list] of this.#byConversation) {
      const kept = list.filter((r) => r.at >= cutoff && r.used < this.maxUses);
      if (kept.length) this.#byConversation.set(key, kept);
      else this.#byConversation.delete(key);
    }
  }
}

/**
 * 把模型写出来的**字面量 `\n`** 还原成真换行。
 *
 * 起因（2026-12-06 真机）：模型调用工具时把正文多转义了一层——
 * 实际发出的参数是 `"text":"…记忆按群分\\n两个池子…"`，JSON 解析后字符串里
 * 是**两个字符** `\` + `n`，于是群友收到的就是一行里夹着 `\n` 字母，
 * 而不是换行。模型自己看不出问题（它以为已经换行了），只能由出口清洗。
 *
 * 三条边界，都是为了不误伤正常内容：
 *  1. **只认单个反斜杠**：`\\n`（转义过的反斜杠 + n）保持原样；
 *  2. **只跳过真正的路径片段**：`C:\new\test.txt` 里的 `\n` 属于路径，不能转。
 *     但**不能因为"整段里出现过盘符"就整段放弃**——上一版就是这么写的
 *     （`if (/[A-Za-z]:\\/.test(s)) return s;`），结果是"文件在 C:\temp，然后\n换行"
 *     里那个**明显是换行**的 `\n` 也被一起保住了，模型照样把 `\n` 当字母发出去。
 *     现在改成按片段匹配：只有紧跟在盘符路径里（`C:\new`、`D:\node`）的那个 `\n`
 *     跳过，其余照转；
 *  3. 只处理 `\n`，`\t` / `\r` 不动——正文里出现的概率低，而误伤的代价不小。
 */

/**
 * Windows 盘符路径片段：`C:\` 后面跟一串**ASCII 路径字符**。
 *
 * 段内只允许 `[A-Za-z0-9._-]`，这是关键：中文路径（`C:\用户\文档`）确实存在，
 * 但它们**几乎不会和 `\n` 转义混在一起**；反过来，"然后\n换行" 这种
 * `\n` 后面紧跟汉字的情况，才正是模型把换行写坏了的典型形态。
 * 若把汉字也算进路径字符，`\n换行` 会连同前面的 `C:\temp` 一起被认成一段路径，
 * 那个明显是换行的 `\n` 又被保住了 —— 这正是上一版修掉又复发的问题。
 */
const WIN_PATH_RE = /[A-Za-z]:\\[A-Za-z0-9._-]+(?:\\[A-Za-z0-9._-]*)*/g;

export function unescapeLiteralNewlines(raw) {
  const s = String(raw ?? '');
  if (!s.includes('\\n')) return s;
  /**
   * 先把路径片段挖出占位符，转完再放回。
   *
   * 直接 `replace` 一遍是不行的：`C:\new\n第二行` 里第一个 `\n`（`\new` 的开头）
   * 属于路径、第二个才是换行，正则没法一次分清。挖出来最稳。
   */
  const holes = [];
  const masked = s.replace(WIN_PATH_RE, (m) => {
    // 路径里没有 `\n` 就不用占位（省得无谓改动原文）
    if (!m.includes('\\n')) return m;
    holes.push(m);
    return `\u0000${holes.length - 1}\u0000`;
  });
  const out = masked.replace(/(^|[^\\])\\n/g, (_, pre) => `${pre}\n`);
  return out.replace(/\u0000(\d+)\u0000/g, (_, i) => holes[Number(i)] ?? '');
}

/** 按字数切块，尽量在换行/句号处断开，避免把一句话劈成两半。 */
export function chunkText(text, maxChars = 900) {
  const src = String(text ?? '').trim();
  if (!src) return [];
  /**
   * **必须有下限**：配置里"单条字数上限"填 0 或负数时，下面的
   * `while (rest.length > maxChars)` 里 cut 恒为 0、rest 永远不缩短 —— 死循环。
   * 这是设置页能填出来的值（`Schema.number()` 不校验最小值），一旦填错整个宿主进程卡死。
   */
  const n = Math.floor(Number(maxChars));
  const limit = Number.isFinite(n) && n >= 1 ? n : 900;
  if (src.length <= limit) return [src];
  const out = [];
  let rest = src;
  while (rest.length > limit) {
    const window = rest.slice(0, limit);
    let cut = window.lastIndexOf('\n');
    if (cut < limit * 0.6) cut = Math.max(window.lastIndexOf('。'), window.lastIndexOf('！'), window.lastIndexOf('？'));
    if (cut < limit * 0.6) cut = Math.max(window.lastIndexOf('，'), window.lastIndexOf('.'));
    if (cut < limit * 0.5) cut = limit;
    else cut += 1;
    out.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }
  if (rest) out.push(rest);
  return out.filter(Boolean);
}

/**
 * 一段文字最终会发成几条消息 —— **和 `deliver()` 用的是同一条规则**。
 *
 * 规则只有两步：
 *  1. **空行（连续两个及以上换行）分条**；单个 `\n` 只是同一段里的换行，不分条；
 *  2. 每一段超过 `maxChars` 再按字数切块。
 *
 * 单独抽出来是为了让 `qq_reply` 的回执能说真话："已排队 2 条"——模型写了空行、
 * 以为发一条，实际发了两条，回执能立刻让它发现。
 */
export function splitMessages(text, maxChars = 900, { byBlankLine = true, byLine = false } = {}) {
  const src = String(text ?? '');
  /**
   * `byBlankLine: false` = **不按空行拆**，整段当一条发。
   *
   * 为什么需要它：markdown 靠空行分段落，按空行拆会把一份排版好的消息
   * 劈成五六条独立消息，列表、引用、段落间距全废（真机上模型自己发现了：
   * 「空行被拆成 6 条了，md 里别留空行」）。
   *
   * 注意：**超长仍然会按字数切块**。单条消息有长度上限，不切根本发不出去；
   * 这里只关掉"空行分条"这一层。
   *
   * `byLine: true` = **每个换行都拆**（`splitLines`）。模型经常把「空行分条」
   * 记成「换行分条」，写了单个 `\n` 以为发出两条、实际合成了一条；给它一个
   * 明确的开关，比让它猜「空行」更稳。两种模式下超长都仍按字数切块。
   */
  const parts = byLine
    ? src.split(/\r?\n/)
    : byBlankLine
      ? src.split(/\n{2,}/)
      : [src];
  return parts
    .map((s) => s.trim())
    .filter(Boolean)
    .flatMap((piece) => chunkText(piece, maxChars));
}

/**
 * 把常见 markdown 记号去掉，退回"像人写的"纯文本。
 *
 * markdown 能力不可用（304036 / 40034124）时会降级成 msg_type=0，
 * 原样发过去群里就是一堆 `**` 和 `#`——比不排版更难看。
 */
export function stripMarkdownLite(text) {
  return String(text ?? '')
    .replace(/```[a-zA-Z0-9]*\n?/g, '')   // 代码块围栏
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1') // 图片 → alt
    .replace(/\[([^\]]*)\]\(([^)]*)\)/g, '$1（$2）') // 链接 → 文字（地址）
    .replace(/^#{1,6}\s+/gm, '')          // 标题的井号
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')   // 粗体：**粗** → 粗
    .replace(/__([^_\n]+)__/g, '$1')
    /**
     * 斜体：只认「两侧有分隔」的写法（行首 / 空白 / 中文标点）。
     *
     * 不能用宽匹配 `\*([^*]+)\*`：颜文字 `(*^▽^*)` 会被吃成 `(^▽^)`。
     * 宁可漏掉一个不规范的斜体，也别把正常表情改坏。
     */
    .replace(/(^|[\s，。！？、；：""''）】」])\*([^*\n]+?)\*(?=$|[\s，。！？、；：""''（【「])/gm, '$1$2')
    .replace(/`([^`\n]+)`/g, '$1')         // 行内代码的反引号
    .replace(/^>\s?/gm, '');              // 引用
}

/**
 * 纯文本出口用的清洗。
 *
 * 和 `stripMarkdownLite` 的区别：**保留 `-` 列表和缩进**——纯文本里
 * 「- 第一条」看着还是清单，不难看；去掉反而不好读。只清真正碍眼的记号
 * （`**`、`#`、反引号、代码围栏）。
 */
export function toPlainText(text) {
  const src = stripMarkdownLite(text);
  return src
    .split('\n')
    .map((line) => {
      // 1) `# 标题`（井号后有空格）：一定是标题，直接清
      let out = line.replace(/^(\s{0,3})#{1,6}\s+/, '$1');
      /**
       * 2) `#标题`（井号后没空格）：只在**这一行没有别的井号**时当成误用的标题清掉。
       *    这样 `##二级标题` 会清成 `二级标题`，而 `#话题#` 原样保留（那是话题标签）。
       */
      const lead = /^(\s{0,3})(#{1,6})(?=[^\s#])/.exec(out);
      if (lead && !out.slice(lead[0].length).includes('#')) {
        out = lead[1] + out.slice(lead[0].length);
      }
      /**
       * 3) 行内孤立的井号（`和 #井号标题`）：整行只剩一个 `#`、且前面是空白/括号时才清。
       *    保住 `C# 语言`、`F#`、`#话题#`。
       */
      if ((out.match(/#/g) ?? []).length === 1) {
        out = out.replace(/([\s（【])#+(?=[^\s#])/, '$1');
      }
      return out;
    })
    .join('\n');
}

/** 把 `<qqbot-at-user id="…"/>` 换成「@昵称」字样（markdown 不可用时降级）。 */
export function stripAtTags(content, nickOf = () => '群友') {
  return String(content ?? '').replace(AT_TAG_RE, (_, id) => `@${nickOf(id)} `);
}
const AT_TAG_RE = /<qqbot-at-user\s+id="([^"]+)"\s*\/>\s*/g;

/**
 * 定时 `send` 的一条正文该长什么样（纯函数，方便单测）。
 *
 * 规则和 `qq_reply` 完全一致：
 *   · 群聊 + `mention` → 正文前拼 `<qqbot-at-user id="…" />`；
 *   · 群聊 + `markdown` 或带 @ → 走 msg_type=2（`markdown:true`）；
 *   · 私聊 + `markdown`（只可能是老数据）→ 降级纯文本（`toPlainText`），别把 `**` 发出去；
 *   · 私聊的 `mention` 一律忽略（平台没有「@ 某人」这回事）。
 *
 * @param {{markdown?:boolean, mention?:string}} item 定时任务
 * @param {'group'|'c2c'} scene
 * @param {string} text
 */
export function reminderSendPayload(item, scene, text) {
  const isGroup = scene === 'group';
  const mention = isGroup ? String(item?.mention ?? '') : '';
  const body = mention ? `<qqbot-at-user id="${mention}" /> ${text}` : String(text ?? '');
  const demoted = !isGroup && item?.markdown === true;
  return {
    kind: 'text',
    text: demoted ? toPlainText(body) : body,
    markdown: isGroup && (item?.markdown === true || Boolean(mention)),
    demoted,
  };
}

export function hasAtTag(content) {
  return /<qqbot-at-user\s+id="/.test(String(content ?? ''));
}

/**
 * 出站发送器。
 *
 * 一次 `send()` 的完整决策链：
 *  1. 有没有媒体？有 → 上传 + msg_type=7（每次一条，媒体不跟文字混发）。
 *  2. 正文有没有 @ 标签？有 → msg_type=2 markdown；否则 msg_type=0 纯文本。
 *  3. 走被动还是主动？preferPassive 且池里有 → 被动；池空且 allowProactive → 主动。
 *  4. 失败按错误码分支：40034128 换凭证重试、304036 降级纯文本、40054005 换 msg_seq。
 */
export class Sender {
  constructor({ api, pool, config, log = () => {} }) {
    this.api = api;
    this.pool = pool;
    this.config = config;
    this.log = log;
    this.stats = { sent: 0, failed: 0, passive: 0, proactive: 0, degraded: 0 };
  }

  #path(scene, targetId) {
    return scene === 'c2c' ? `/v2/users/${targetId}` : `/v2/groups/${targetId}`;
  }

  /**
   * 发一条消息。
   * @param {object} input
   * @param {'group'|'c2c'} input.scene
   * @param {string} input.targetId
   * @param {string} [input.text] 正文（可能含 @ 标签）
   * @param {boolean} [input.onePiece] 整段一条发（调用方已保证不超平台上限；不按 chunkChars 切）
   * @param {string} [input.mediaUrl] 媒体 URL
   * @param {string} [input.fileData] base64 DATA URI（媒体）
   * @param {1|2|3|4} [input.fileType] 1图片 2视频 3语音 4文件
   * @param {string} [input.fileName] 文件名（二进制上传必填，否则对方看到「未命名」）
   * @param {string} input.conversationKey
   * @param {(id:string)=>string} [input.nickOf]
   * @param {AbortSignal} [input.signal]
   */
  async send({
    scene,
    targetId,
    text = '',
    markdown = false,
    onePiece = false,
    mediaUrl = '',
    fileData = '',
    fileType = 1,
    fileName = '',
    conversationKey,
    nickOf,
    signal,
  }) {
    const target = this.#path(scene, targetId);
    let body;
    let mediaAlt = null;

    if (mediaUrl || fileData) {
      const up = await this.api.uploadMedia(target, {
        url: mediaUrl || undefined,
        fileData: fileData || undefined,
        fileType,
        /**
         * 二进制上传必须带 `file_name`，否则群里显示「未命名」。
         * 优先用调用方给的真名；URL 来源就退到 URL 末段。
         */
        fileName: fileName || (mediaUrl ? decodeURIComponent(mediaUrl.split('?')[0].split('/').pop() || '') : ''),
      });
      if (!up.ok) {
        this.stats.failed += 1;
        /**
         * 把原始响应带回去：`hint` 只翻译成人话，`code`/`message` 才是平台真话。
         * 语音报 11001「不支持的调用」时，不看原码根本分不清是权限、编码，
         * 还是这个场景压根不支持这种媒体 —— 所以原码必须能传出来。
         */
        return { ok: false, hint: up.hint, raw: up.raw };
      }
      body = { msg_type: 7, media: { file_info: up.fileInfo } };
      // 40011000 兜底：有些实现只认 file_uuid，备用形态再试一次
      mediaAlt = { file_uuid: up.fileInfo };
    } else {
      const content = String(text ?? '').trim();
      if (!content) return { ok: false, hint: '空消息' };
      /**
       * 分块：默认按 `reply.chunkChars` 切，**这里只发第一块**，其余交给调用方循环。
       *
       * `onePiece: true` = 调用方已经保证整段不超过平台单条上限（命令回执、
       * 调用详情都是这种：要求「整段一条、超了截断」）。**必须绕开切块**，
       * 否则 4000 字的调用详情会被 `chunkChars`（默认 500）切掉、只发出前 500 字，
       * 后面全丢——而且丢得无声无息。
       */
      const chunks = onePiece ? [content] : chunkText(content, this.config.reply.chunkChars);
      // 长文本：只发第一块，其余交给调用方（reply 工具会自己循环）
      const head = chunks[0] ?? content;
      /**
       * 什么时候用 markdown（msg_type=2）：
       *  · 调用方明确要求（`markdown: true`，模型想排版清单/加粗/代码块）；
       *  · 正文里有 `<qqbot-at-user>`（纯文本会把标签原样吐出来）。
       * **只有群聊支持**：私聊发 msg_type=2 会直接失败，所以私聊一律纯文本。
       */
      const wantsMd = markdown === true || hasAtTag(head);
      const useMd = scene === 'group' && wantsMd;
      /**
       * **只有在「要求发 md，但这里发不了」时才降级清理**（私聊）。
       *
       * 其它情况一律原样：私聊普通文本不清记号（用户要什么发什么）、
       * 群聊普通文本也不清（模型本来就不该在里面写 md）。
       * 之前无脑清，会把「私聊里就想发两个星号」的内容也改掉。
       */
      const plain = !useMd && wantsMd ? toPlainText(head) : head;
      body = useMd ? { msg_type: 2, markdown: { content: head } } : { msg_type: 0, content: plain };
    }

    const result = await this.#dispatch({ target, body, mediaAlt, conversationKey, scene, nickOf, signal });
    if (result.ok) this.stats.sent += 1;
    else this.stats.failed += 1;
    return result;
  }

  async #dispatch({ target, body, mediaAlt, conversationKey, scene, nickOf, signal }) {
    // ---- 1) 选被动 / 主动 ----
    // 注意：这里**只 peek 不占用**，等真发成功再 commit，失败 release（退还配额）。
    let usedMode = 'proactive';
    let ticket = null;
    if (this.config.reply.preferPassive) {
      ticket = this.pool.peek(conversationKey);
      if (ticket) {
        body.msg_id = ticket.msg_id;
        body.msg_seq = ticket.msg_seq;
        usedMode = 'passive';
      } else if (!this.config.reply.allowProactive) {
        return {
          ok: false,
          hint: '被动回复池已空（4.5 分钟内没有新的入站消息），且 allowProactive=false，这条没有发出去',
        };
      }
    }

    let r = await this.api.call('POST', `${target}/messages`, body, { signal });

    // ---- 2) 被动凭证失效：换一个重试一次 ----
    if (!r.ok && body.msg_id && [40034128, 40034005].includes(Number(r.code))) {
      // 这个凭证确实不能用（不是"扣了又退"，是彻底废掉）
      this.pool.invalidate(conversationKey, body.msg_id);
      ticket = null;
      const retry = this.pool.peek(conversationKey);
      if (retry) {
        ticket = retry;
        body.msg_id = retry.msg_id;
        body.msg_seq = retry.msg_seq;
        r = await this.api.call('POST', `${target}/messages`, body, { signal });
      } else if (this.config.reply.allowProactive) {
        delete body.msg_id;
        delete body.msg_seq;
        usedMode = 'proactive';
        r = await this.api.call('POST', `${target}/messages`, body, { signal });
      }
    }

    // ---- 3) 媒体字段形态兜底 ----
    if (!r.ok && body.msg_type === 7 && mediaAlt) {
      const alt = { ...body, media: mediaAlt };
      let r2 = await this.api.call('POST', `${target}/messages`, alt, { signal });
      if (!r2.ok && Number(r2.code) === 40054005 && alt.msg_seq) {
        alt.msg_seq = alt.msg_seq + 1;
        r2 = await this.api.call('POST', `${target}/messages`, alt, { signal });
      }
      if (r2.ok) {
        this.stats.degraded += 1;
        return this.#settle(true, usedMode, ticket, conversationKey, {
          mode: usedMode,
          data: r2.data,
          usedSeq: alt.msg_seq,
          hint: 'file_info 失败，已用 file_uuid 重发成功',
        });
      }
      r = r2;
    }

    // ---- 4) markdown 不可用：降级纯文本 ----
    if (!r.ok && body.msg_type === 2) {
      // 降级也走 `toPlainText`：保留 `-` 列表、井号按上下文清（和纯文本出口一致）
      const plain = toPlainText(stripAtTags(body.markdown?.content ?? '', nickOf));
      const fallback = { msg_type: 0, content: plain };
      if (body.msg_id) {
        fallback.msg_id = body.msg_id;
        fallback.msg_seq = (body.msg_seq ?? 0) + 1;
      }
      const r2 = await this.api.call('POST', `${target}/messages`, fallback, { signal });
      if (r2.ok) {
        this.stats.degraded += 1;
        return this.#settle(true, usedMode, ticket, conversationKey, {
          mode: usedMode,
          data: r2.data,
          usedSeq: fallback.msg_seq,
          hint: `markdown 失败 ${r.status}，已降级纯文本`,
        });
      }
      this.log(`markdown 与纯文本都失败：${r.hint ?? r.status} / ${r2.hint ?? r2.status}`);
      return this.#settle(false, usedMode, ticket, conversationKey, {
        hint: `markdown 与纯文本都失败：${r.hint ?? r.status} / ${r2.hint ?? r2.status}`,
      });
    }

    if (!r.ok) {
      this.log(`发送失败 ${r.status}：${r.hint}`);
      return this.#settle(false, usedMode, ticket, conversationKey, { hint: r.hint, status: r.status, code: r.code });
    }
    return this.#settle(true, usedMode, ticket, conversationKey, { mode: usedMode, data: r.data });
  }

  /**
   * 统一的收尾：成功才 commit 被动配额，失败就 release 退还。
   *
   * 早先是"取的时候先扣"，发不出去也照扣——于是模型看到「还剩 1 次」却发不出，
   * 因为那一次其实已经被失败的重试吃掉了。
   */
  #settle(ok, usedMode, ticket, conversationKey, payload) {
    if (ok) {
      if (usedMode === 'passive') {
        this.pool.commitThrough(ticket, payload?.usedSeq);
        this.stats.passive += 1;
      } else {
        this.stats.proactive += 1;
      }
    } else if (ticket) {
      // 失败：把这轮占用退还（只退还没 commit 的那个）
      this.pool.release(ticket);
    }
    return { ok, ...payload };
  }
}
