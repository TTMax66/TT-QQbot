/**
 * 会话（每个群 / 每个私聊一条独立上下文）。
 *
 * 原插件把这件事交给 DSH 的 agent 池（`AgentPool`），独立化后必须自己管。
 * 这里刻意做成**极简的 append-only 消息数组**，因为缓存命中率就是靠它：
 *
 *   messages[0]  system  人设 + 硬规矩（**永不改变**）
 *   messages[1]  system  会话上下文快照（摘要 / 身份 / 表情库，变了才整体替换）
 *   messages[2+]          对话历史，只追加
 *   最后一条              这一轮的新消息
 *
 * 三条铁律（改代码时别破坏，破了缓存命中率立刻掉到 0）：
 *  1. `messages[0]` 的文本在会话生命周期内**一个字都不能变**（连时间都不能写）；
 *  2. 工具定义的顺序与文案固定（`tools.mjs` 里是常量）；
 *  3. 历史只 `push`，不 `splice`、不回改。轮转 = 开新会话，不是删旧消息。
 *
 * 唯一的例外是 `collapseWeb()`：网页类工具的正文会在轮末被折成一行。
 * 它只动**历史最后几条**（本轮刚写进去的那几条），前面的一个字节都不碰，
 * 所以前缀缓存最多丢最后几条 —— 换来的是后面每轮少传几十 KB。
 * 不折叠的话那几十 KB 会跟着每一轮重复出现，直到会话轮转为止。
 */

const MAX_TOOL_RESULT_CHARS = 12000;

/**
 * 哪些工具的结果属于"看一眼就够、后面不该一直带着"。
 *
 * 只收网页读取类。`fs{action:"read"}` 故意**不在**里面：读文件通常是
 * 「读一次、后面几轮反复引用」，折叠掉会让模型反复重读同一个文件，
 * 反而更贵。网页正文不一样，它的价值就是当轮那一次判断。
 */
const WEB_TOOLS = new Set(['web_fetch', 'web_search']);

/**
 * 一次就回一大坨、但**只有当前这一轮有用**的查询类工具。
 *
 * 目前只有 `qq_channel_status`：它的返回是一整块 JSON（连接、计数、被动池、
 * 发言策略、记忆规模、识图命中、用量、余额……），动辄两三千字符。模型查它是
 * 为了回答"你为什么没说话""还剩多少余额"这种**当下这一句**的问题，答案一进
 * 回复就过期了 —— 后面每一轮再带着这块 JSON，纯粹是白付输入的钱。
 *
 * 注意**不要**把 `qq_lookup` / `qq_recall` 这类放进来：那些查出来的东西
 * （谁是谁、记过什么）是后面几轮还要反复引用的，折掉等于让模型重查一遍，
 * 反而更贵。判据就一条：结果的有效期是不是只管到这一轮结束。
 */
const ROUND_ONLY_TOOLS = new Set(['qq_channel_status']);

/** 正文超过这个长度才值得折叠（太短的折了也没省下什么，反而丢信息）。 */
const COLLAPSE_AFTER_CHARS = 800;

/**
 * 一条会话。
 */
export class Session {
  constructor({ key, scene = 'group', targetId = '', id = '' }) {
    this.key = key;
    this.scene = scene;
    this.targetId = targetId;
    this.id = id || `s${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    this.createdAt = Date.now();
    this.lastAt = Date.now();
    /** 系统消息（0=静态人设，1=上下文快照） */
    this.system = ['', ''];
    /** 对话消息（不含 system） */
    this.messages = [];
    /** 已经"交给过模型"的消息计数（用于轮转判断） */
    this.turnCount = 0;
    this.userMessageCount = 0;
    /** 本会话已经给过谁档案 / 哪条记忆（台账，避免每轮重发） */
    this.ledger = { people: new Map(), memories: new Set(), facts: new Set() };
    /** 上一次渲染的上下文文本（变了才替换 system[1]） */
    this.renderedContext = '';
    /** 新会话首轮要用的回顾是否已经给过 */
    this.opened = false;
    /**
     * 这条会话是不是**我们刚建出来的**（不是从磁盘恢复的老会话）。
     *
     * `lib/recap.js` 的 `shouldRecap()` 要求 `opened !== true && fresh === true`：
     * 只看 `opened` 的话，进程重启后所有会话都是"没给过回顾"，于是把已经在
     * 上下文里的历史又当新会话回顾一遍（2026-11-03 真机踩过）。
     * 本应用不落盘会话（重启就是全新上下文），所以现在恒为 true；
     * 保留这个字段是为了以后接上会话恢复时不用再改调用点。
     */
    this.fresh = true;
    /** 这一轮是否已经写进历史（防止重复） */
    this.busy = false;
    /**
     * 只在这一轮有效的消息（`qq_see` 塞进来的图片）。
     *
     * 为什么不留在历史里：一张图 base64 之后动辄几十万字符，留在上下文里等于
     * 每一轮都重新付一次钱、重新传一次流量。所以轮次结束时 `dropEphemeral()`
     * 会把它们整条摘掉 —— 下一轮模型只看到「上一轮你看过图」的文字痕迹
     * （见 `qq_see` 的返回文本），看不到图本身。
     */
    this.ephemeral = new Set();
    /**
     * 本轮的网页类工具结果（`web_fetch` / `web_search`），轮末由
     * `collapseWeb()` 把正文折成一行。
     *
     * 和 `ephemeral` 的区别很关键：
     *  - `ephemeral` 是**整条删掉**（图片，摘掉完全不留痕迹，反正也看不见）；
     *  - `collapsible` 是**改内容但保留消息**（tool 消息必须和 assistant 的
     *    tool_calls 成对出现，删了接口会 400）。
     */
    this.collapsible = new Set();
  }

  get length() {
    return this.messages.length;
  }

  setSystem(index, text) {
    const t = String(text ?? '');
    if (this.system[index] === t) return false;
    this.system[index] = t;
    return true;
  }

  /** 追加一条消息（只追加，不回改）。 */
  push(message) {
    this.messages.push(message);
    if (message.role === 'user') this.userMessageCount += 1;
    this.lastAt = Date.now();
    return message;
  }

  /** 追加工具调用与结果（assistant 的 tool_calls + 若干 tool 消息）。 */
  pushAssistantToolCalls({ content = '', toolCalls }) {
    this.push({
      role: 'assistant',
      content: content || '',
      tool_calls: toolCalls.map((c) => ({
        id: c.id,
        type: 'function',
        function: { name: c.name, arguments: typeof c.rawArgs === 'string' && c.rawArgs ? c.rawArgs : JSON.stringify(c.args ?? {}) },
      })),
    });
  }

  pushToolResult({ toolCallId, name, content }) {
    let text = String(content ?? '');
    if (text.length > MAX_TOOL_RESULT_CHARS) {
      text = `${text.slice(0, MAX_TOOL_RESULT_CHARS)}\n…（结果过长已截断，共 ${text.length} 字）`;
    }
    const m = this.push({ role: 'tool', tool_call_id: toolCallId, name, content: text });
    /**
     * 网页类工具的结果要在**本轮结束后**折叠成一行。
     *
     * 为什么不在本轮折叠：模型刚拿到正文，同一轮里可能还要再读一遍、
     * 或者基于它继续判断要不要再点开别的链接。它得看得到。
     * 为什么必须折叠：`web_fetch` 一次就是几十 KB 正文（央视新闻首页 58KB），
     * 留在历史里等于后面每一轮都重新付一次这个钱、还挤占上下文窗口。
     * 用户实测反馈就是这个（m06008）："跨轮后就不给模型原先的网页全部内容了"。
     */
    if (WEB_TOOLS.has(name) && text.length > COLLAPSE_AFTER_CHARS) {
      this.collapsible.add(m);
    }
    /**
     * 状态/余额查询：**只有这一轮有用**，跨轮一律折成一行（用户 m13044 要求）。
     *
     * 不设长度门槛：它本来就是一大块 JSON，而且它的价值不在于"再看一眼"，
     * 而在于"当时那一刻是什么样"——写进回复就已经交付完了。
     */
    if (ROUND_ONLY_TOOLS.has(name)) {
      this.collapsible.add(m);
    }
    return m;
  }

  /**
   * 把网页类工具结果折叠成一行（保留链接，扔掉正文）。
   *
   * 保留第一行是有讲究的：`web_fetch` 的返回第一行就是
   * `【https://news.cctv.com/china/】HTTP 200｜text/html｜58KB`，
   * 留着它模型才知道"这轮我看过哪个网址"，需要细看时会自己重新 fetch。
   * 折叠后仍留在历史里（不删消息本体），所以 assistant 的 tool_calls
   * 和 tool 结果还是成对的 —— 少一条就会 400。
   */
  collapseWeb() {
    let n = 0;
    for (const m of this.collapsible) {
      const idx = this.messages.indexOf(m);
      if (idx < 0) continue;
      const text = String(m.content ?? '');
      if (ROUND_ONLY_TOOLS.has(m.name)) {
        /**
         * 状态类结果不保留「第一行链接」那种东西 —— 它第一行是个 `{`。
         * 改成一句人话：告诉模型"这轮查过了、内容不再保留、要新数字就再查"，
         * 并且把**查过哪些项**留下（键名），模型才知道那次查询覆盖到了什么。
         */
        let keys = '';
        try {
          const obj = JSON.parse(text);
          keys = Object.keys(obj).slice(0, 12).join('、');
        } catch {
          keys = '';
        }
        m.content =
          `${m.name} 的结果已收起（只有查询的那一轮有效）` +
          (keys ? `，当时查了：${keys}` : '') +
          `。要最新数字就再调用一次 ${m.name}。`;
        n += 1;
        continue;
      }
      const first = text.split('\n').find((l) => l.trim()) ?? '';
      const keep = first.length > 200 ? `${first.slice(0, 200)}…` : first;
      m.content = `${keep}\n（正文 ${text.length} 字已从上文收起。要再看就重新调用 ${m.name}。）`;
      n += 1;
    }
    this.collapsible.clear();
    return n;
  }

  /** 记一条"只在这一轮有效"的消息（`qq_see` 的图），轮末由 `dropEphemeral()` 摘掉。 */
  pushEphemeral(message) {
    const m = this.push(message);
    this.ephemeral.add(m);
    /**
     * 临时消息（`qq_see` 塞进来的图）不该算进"用户消息条数"，否则
     * 轮转阈值会被识别图片悄悄推快（审查报告 B6）。
     */
    if (message?.role === 'user' && this.userMessageCount > 0) this.userMessageCount -= 1;
    return m;
  }

  /**
   * 把临时消息从历史里摘掉。
   *
   * 注意**不是**清空整段历史 —— 只摘 `ephemeral` 里记过的那几条本体。
   * 顺序不变（splice 保序），所以前缀缓存不受影响：这些消息本来就排在最后，
   * 摘掉之后前面的内容一个字节都没动。
   */
  dropEphemeral() {
    if (!this.ephemeral.size) return 0;
    const before = this.messages.length;
    this.messages = this.messages.filter((m) => !this.ephemeral.has(m));
    const dropped = before - this.messages.length;
    this.ephemeral.clear();
    return dropped;
  }

  /**
   * 把历史里的**真图**降级成一行文字占位（直连识图模式用）。
   *
   * `direct` 模式把这一轮的图塞进了 user 消息（多模态数组）。那条消息是普通历史，
   * 轮末不会像 `ephemeral` 那样整条摘掉 —— 于是下一轮、下下轮都会把 base64
   * 原样再传一遍。用户的要求是"图只有当前轮能看，跨轮不给原图"，这条就是执行它。
   *
   * 只动 `content` 数组里 `type === 'image_url'` 的部分，**文字一个字不删**：
   * 提示词正文（含【图片编号】/【看图结果】）留在原位，模型跨轮仍知道
   * "这张图是谁发的、编号是什么、当时看的结果是什么"，只是看不到原图了。
   *
   * 位置不变、消息条数不变 —— 跟 `collapseWeb` 一样是"改内容"不是"删消息"，
   * 前缀缓存只在这一次改动处断一次，之后恢复稳定。
   */
  stripImages(placeholder = '[原图已收起（图片只在收到它的那一轮可见）。要看细节用 qq_see{image:"编号"}，或让群友再发一次。]') {
    let n = 0;
    for (const m of this.messages) {
      if (!Array.isArray(m.content)) continue;
      const texts = [];
      let hadImage = false;
      for (const part of m.content) {
        if (part?.type === 'image_url') {
          hadImage = true;
          n += 1;
          continue;
        }
        if (part?.type === 'text') texts.push(String(part.text ?? ''));
      }
      if (!hadImage) continue;
      m.content = `${texts.join('\n')}\n${placeholder}`.trim();
    }
    return n;
  }

  /** 组装真正发给接口的 messages（system 两条 + 历史）。 */  toMessages() {
    const out = [];
    if (this.system[0]) out.push({ role: 'system', content: this.system[0] });
    if (this.system[1]) out.push({ role: 'system', content: this.system[1] });
    out.push(...this.messages);
    return out;
  }

  /**
   * 估算 token（粗算：中文 1 字 ≈ 1 token，英文 4 字符 ≈ 1 token）。
   * 只用于网页显示和轮转判断，不追求精确。
   */
  estimateTokens() {
    let chars = 0;
    for (const s of this.system) chars += s.length;
    for (const m of this.messages) {
      /**
       * `content` 可能是字符串，也可能是多模态数组
       * （`[{type:'text'}, {type:'image_url'}]`，直连识图模式）。
       *
       * 以前直接 `String(m.content).length`，数组会变成 "[object Object]" ——
       * 一张图被算成 15 个字符，后台 tokens 严重偏低，按 token 轮转也会失灵
       * （审查报告 B6）。图片按约 800 token 的粗估折算（900 字符 × 0.9）。
       */
      if (Array.isArray(m.content)) {
        for (const part of m.content) {
          if (part?.type === 'text') chars += String(part.text ?? '').length;
          else if (part?.type === 'image_url') chars += 900;
        }
      } else {
        chars += String(m.content ?? '').length;
      }
      if (m.tool_calls) chars += JSON.stringify(m.tool_calls).length;
    }
    return Math.round(chars * 0.9);
  }

  /** 概要（网页 / 状态页用）。 */
  snapshot() {
    return {
      key: this.key,
      scene: this.scene,
      targetId: this.targetId,
      id: this.id,
      createdAt: this.createdAt,
      lastAt: this.lastAt,
      turnCount: this.turnCount,
      messages: this.messages.length,
      tokens: this.estimateTokens(),
      busy: this.busy,
    };
  }
}

/**
 * 会话池。
 *
 * 只管"哪条会话活着、什么时候该换一条新的"，不做并发控制（那在 bot.mjs）。
 */
export class SessionPool {
  constructor({ maxMessages = 100, idleDisposeMin = 30, log = () => {}, ids = null, onId = null } = {}) {
    // 0 = 永不轮转（原插件的语义）；以前夹成 10，配置项直接失效
    const n = Number(maxMessages);
    this.maxMessages = Number.isFinite(n) && n >= 0 ? Math.floor(n) : 100;
    this.idleDisposeMin = Math.max(1, Number(idleDisposeMin) || 30);
    this.log = log;
    /**
     * 会话 id 的持久表（`sessions.json`）与回写回调。
     *
     * 会话 id 是存档、追踪、摘要游标的锚点，每次重启换一个新 id 会让
     * 「这个会话是同一个会话」这件事断掉（网页上看起来像换了个群）。
     */
    this.ids = ids ?? null;
    this.onId = onId;
    /** @type {Map<string, Session>} */
    this.sessions = new Map();
    this.stats = { created: 0, rotated: 0, disposed: 0 };
  }

  /** 把某个会话的 id 记进持久表（没有持久表就什么都不做）。 */
  #rememberId(key, id) {
    if (!this.ids) return;
    if (this.ids[key] === id) return;
    this.ids[key] = id;
    this.onId?.(key, id);
  }

  get(key) {
    return this.sessions.get(key) ?? null;
  }

  ensure({ key, scene, targetId }) {
    let s = this.sessions.get(key);
    if (s) return s;
    // 上次进程用过的 id 接着用：否则每次重启都换一个新会话，存档/追踪/摘要全对不上
    s = new Session({ key, scene, targetId, id: this.ids?.[key] ?? '' });
    this.sessions.set(key, s);
    this.#rememberId(key, s.id);
    this.stats.created += 1;
    this.log(`[${key}] 新建会话 ${s.id}`);
    return s;
  }

  /**
   * 轮转：消息数到上限就换一条新会话。
   *
   * **不是删旧消息**——旧会话的上下文整体丢掉，靠摘要 + 存档回顾接上，
   * 这也是原插件的做法（`session.maxMessages`）。
   * 返回新会话；调用方要负责在下一轮补上【开局快照】。
   */
  rotate(key) {
    const old = this.sessions.get(key);
    if (!old) return null;
    const fresh = new Session({ key: old.key, scene: old.scene, targetId: old.targetId });
    this.sessions.set(key, fresh);
    this.#rememberId(key, fresh.id);
    this.stats.rotated += 1;
    this.log(`[${key}] 会话轮转：${old.id}（${old.messages.length} 条）→ ${fresh.id}`);
    return { old, fresh };
  }

  /** 该不该轮转。 */
  needsRotate(session) {
    if (!session) return false;
    // 0 = 永不轮转
    if (!this.maxMessages) return false;
    // 只数"用户消息"：工具往返会让 messages 涨得比真实对话快得多
    return session.userMessageCount >= this.maxMessages;
  }

  keys() {
    return [...this.sessions.keys()];
  }

  all() {
    return [...this.sessions.values()];
  }

  dispose(key) {
    if (!this.sessions.has(key)) return false;
    this.sessions.delete(key);
    this.stats.disposed += 1;
    return true;
  }

  /** 回收长时间没动静的会话（内存友好；上下文丢了会靠摘要重建）。 */
  disposeIdle(now = Date.now()) {
    const limit = this.idleDisposeMin * 60_000;
    let n = 0;
    for (const [key, s] of [...this.sessions]) {
      if (s.busy) continue;
      if (now - s.lastAt < limit) continue;
      this.sessions.delete(key);
      this.stats.disposed += 1;
      n += 1;
    }
    if (n) this.log(`回收了 ${n} 条空闲会话`);
    return n;
  }

  disposeAll() {
    this.sessions.clear();
  }

  snapshot() {
    return {
      stats: this.stats,
      sessions: this.all().map((s) => s.snapshot()),
    };
  }
}

/**
 * 内存转录（最近 N 条人话），用于【开局快照】。
 *
 * 为什么不用存档：存档是落盘的、按段切的，读起来要 IO；
 * 快照只需要"最近几条"，内存里留一份最快。两者内容一致。
 */
export class TranscriptLog {
  constructor({ perConversation = 40 } = {}) {
    this.perConversation = perConversation;
    this.byKey = new Map();
  }

  push(key, entry) {
    let list = this.byKey.get(key);
    if (!list) {
      list = [];
      this.byKey.set(key, list);
    }
    list.push(entry);
    if (list.length > this.perConversation) list.shift();
  }

  recent(key, n = 12) {
    return (this.byKey.get(key) ?? []).slice(-n);
  }

  clear(key) {
    this.byKey.delete(key);
  }

  /** 渲染成提示词里的行（格式和 `formatLine` 一致，模型不用切换阅读习惯）。 */
  render(key, n = 12, opts = {}) {
    const { selfOpenid = '', botName = '', excludeMsgIds = null } = opts;
    const skip = excludeMsgIds instanceof Set ? excludeMsgIds : null;
    const rows = this.recent(key, n).filter((r) => {
      const id = String(r.msgId ?? '');
      return skip ? !skip.has(id) : true;
    });
    if (!rows.length) return '';
    return rows
      .map((r) => {
        const time = new Date(r.ts || Date.now()).toTimeString().slice(0, 8);
        const id = String(r.openid ?? '');
        const isSelf = r.self === true;
        const who = isSelf ? botName || '我' : r.who || '群友';
        const body = r.text || (r.media?.length ? `[${r.media.map((m) => m.kind).join('/')}]` : '');
        const tags = [];
        if (id) tags.push(id);
        if (isSelf) tags.push('这是你自己');
        else if (r.role) tags.push(r.role);
        const tagText = tags.length ? `（${tags.join('｜')}）` : '';
        return `- ${time} ${who}${tagText}：${body}`;
      })
      .join('\n');
  }
}

/**
 * 回复缓冲：模型在一轮里调 `qq_reply` 排下的内容，回合末统一投递。
 *
 * 和原插件 `ReplyBuffer` 行为一致（同轮相同文字去重、失败保留重试）。
 */
export class ReplyBuffer {
  static MAX_RETRY = 3;

  constructor() {
    this.items = [];
    this.deliveredCount = 0;
    this.texts = [];
  }

  clear() {
    this.items = this.items.filter((it) => Boolean(it?._retry) && Number(it._retry) <= ReplyBuffer.MAX_RETRY);
    this.deliveredCount = 0;
    this.texts = [];
  }

  push(item) {
    if (item?.kind === 'text') {
      const text = String(item.text ?? '').trim();
      if (text && this.items.some((x) => x?.kind === 'text' && String(x.text ?? '').trim() === text)) {
        return this.items.length;
      }
    }
    this.items.push(item);
    return this.items.length;
  }

  restore(items) {
    if (!items?.length) return this.items.length;
    this.items.unshift(...items);
    return this.items.length;
  }

  keepForRetry() {
    let n = 0;
    for (const it of this.items) {
      if (!it?._retry) {
        it._retry = 1;
        n += 1;
      }
    }
    return n;
  }

  get retrying() {
    return this.items.filter((it) => it?._retry).length;
  }

  get size() {
    return this.items.length;
  }

  get delivered() {
    return this.deliveredCount;
  }

  noteDelivered(n = 1, text = '') {
    this.deliveredCount += n;
    if (text) {
      this.texts.push(String(text));
      if (this.texts.length > 3) this.texts.shift();
    }
  }

  get recentDelivered() {
    return this.texts;
  }

  drain() {
    const out = this.items;
    this.items = [];
    return out;
  }

  peek() {
    return [...this.items];
  }
}
