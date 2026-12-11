/**
 * 表情包库（按群隔离）。
 *
 * 需求原话：「AI 会学习和发送**本群**群友发的表情，而不是跨群发其他群的表情；
 * 本群收藏的表情只能在本群用」。所以：
 *  · **索引按群分开** `<storageDir>/memes/<群>/index.json`，每群自己的 id 序列（m1、m2…）；
 *  · **图片文件共享** `<storageDir>/memes/files/<sha256>.<ext>` —— 同一张图在两个群被收藏，
 *    磁盘上只有一份，只是两个群的索引里各有一条自己的 m 号。
 *
 * 几条来自 onebot-hub 的硬经验（都是踩过的）：
 *  1. **按内容 sha256 去重**：同一张表情会被反复转发，按文件名/消息号去重会存一堆一样的图，
 *    模型看到十个长得一样的候选，反而挑不出来；
 *  2. **清单里必须写死"只能使用下面列出的 id"**：模型会凭空编 `m7`，而库里没有——
 *     发出去要么失败要么发错图。允许它做的是"从清单里挑"，不是"构造 id"；
 *  3. **淘汰要保护最近用过的**：刚用顺手的那几张被清掉，模型会觉得"我明明记得有这张"；
 *  4. **brief 进 prompt，description 不进**：一行简介够模型判断该不该发，
 *     完整描述留给 `qq_meme{action:"get"}` 现查，避免清单把上下文撑爆。
 *
 * 边界：本模块**不发消息**，只负责"收下来、存好、列出来、给路径"。
 */

import fs from 'node:fs';
import path from 'node:path';
import { contentHash } from './vision-cache.js';

/** id 形状：`m12`。载入坏索引时靠它挡脏数据。 */
const ID_RE = /^m\d+$/;

/** 单条关键词长度与条数上限（防止模型把一整段话塞进 keywords）。 */
const MAX_KEYWORD_CHARS = 24;
const MAX_KEYWORDS = 12;

/** mediaType → 扩展名。未知一律 bin（宁然后缀丑，也不要猜错）。 */
const EXT_BY_MEDIA = new Map([
  ['image/jpeg', 'jpg'],
  ['image/jpg', 'jpg'],
  ['image/png', 'png'],
  ['image/gif', 'gif'],
  ['image/webp', 'webp'],
]);

function extFor(mediaType) {
  const key = String(mediaType ?? '').split(';')[0].trim().toLowerCase();
  return EXT_BY_MEDIA.get(key) ?? 'bin';
}

/** 群键 → 安全目录名（`group:290E5F84…` → `group-290E5F84…`）。 */
export function slugOf(groupKey) {
  const s = String(groupKey ?? '')
    .replace(/[^0-9A-Za-z_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
  return s || '_all';
}

/** `m12` → 12；非法返回 0。 */
/**
 * 把"用了几次"分档，好让 **±几次的细微变化不改变 prompt 文本**。
 *
 * 为什么需要：`uses` 每次发表情都 +1，如果直接拿来排序，
 * 那么"m3 从 5 次变 6 次"就可能让两个表情交换位置 → `runtime-context` 整段变
 * → 宿主重新提交一份完整快照。为了一个位次白烧几百字节，很不划算。
 *
 * 分档后：1~3 次算一档、4~7 一档、8~15 一档、之后每翻倍一档。
 * 只有跨档才可能重排，而跨档是**真的用得多**了，重排一次也值。
 * 排序稳定（同档按 id），所以档内顺序永远不变。
 */
const bucketOf = (entry) => {
  const n = Math.max(0, Number(entry?.uses) || 0);
  if (n <= 0) return 0;
  if (n <= 3) return 1;
  if (n <= 7) return 2;
  if (n <= 15) return 3;
  return 4 + Math.floor(Math.log2(n / 15));
};

const idNumber = (id) => {
  const m = /^m(\d+)$/.exec(String(id ?? ''));
  return m ? Number(m[1]) : 0;
};

/** 关键词归一化：接受数组或顿号/逗号分隔的字符串。 */
export function normalizeKeywords(raw) {
  const parts = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(/[、,，;；|/\n\r\t]+/)
      : raw == null
        ? []
        : [raw];
  const out = [];
  const seen = new Set();
  for (const part of parts) {
    const word = String(part ?? '').trim().slice(0, MAX_KEYWORD_CHARS);
    if (!word || seen.has(word)) continue;
    seen.add(word);
    out.push(word);
    if (out.length >= MAX_KEYWORDS) break;
  }
  return out;
}

/**
 * 条目 → 给 prompt 看的一行：`m3（适用场景：开心、得意）一只鼓掌的猫`。
 * 点明"适用场景"而不是只给关键词，模型才读得出"什么气氛该发"。
 */
export function describeMeme(entry) {
  const id = String(entry?.id ?? '').trim();
  if (!id) return '';
  const words = normalizeKeywords(entry?.keywords);
  const desc = String(entry?.brief || entry?.description || '').replace(/\s+/g, ' ').trim();
  const head = words.length ? `${id}（适用场景：${words.join('、')}）` : id;
  if (!desc) return head;
  return words.length ? `${head}${desc}` : `${head} ${desc}`;
}

/** 把索引里的一行洗成合法条目；id 非法或没有 sha256 的直接丢掉。 */
function sanitizeEntry(row) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return null;
  const id = typeof row.id === 'string' ? row.id.trim() : '';
  if (!ID_RE.test(id)) return null;
  const sha = typeof row.sha256 === 'string' ? row.sha256.trim().toLowerCase() : '';
  if (!sha) return null; // 没有内容指纹就找不到文件，留着也是坏的
  const num = (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d);
  return {
    id,
    file: typeof row.file === 'string' ? row.file : '',
    sha256: sha,
    mediaType: typeof row.mediaType === 'string' && row.mediaType ? row.mediaType : 'image/jpeg',
    bytes: Math.max(0, Math.floor(num(row.bytes))),
    keywords: normalizeKeywords(row.keywords),
    brief: typeof row.brief === 'string' ? row.brief.replace(/\s+/g, ' ').trim() : '',
    description: typeof row.description === 'string' ? row.description : '',
    savedBy: typeof row.savedBy === 'string' ? row.savedBy : 'agent',
    source: typeof row.source === 'string' ? row.source : '',
    messageId: row.messageId == null ? '' : String(row.messageId),
    createdAt: Math.max(0, Math.floor(num(row.createdAt))),
    lastUsedAt: row.lastUsedAt == null ? null : Math.max(0, Math.floor(num(row.lastUsedAt))),
    uses: Math.max(0, Math.floor(num(row.uses))),
  };
}

/**
 * 一个群的表情库（内存态）。
 * 不直接对外，由 `MemeStore` 按群懒加载。
 */
class GroupStore {
  constructor(owner, groupKey) {
    this.owner = owner;
    this.groupKey = groupKey;
    this.slug = owner.perGroup ? slugOf(groupKey) : '_all';
    this.indexFile = owner.dir ? path.join(owner.dir, this.slug, 'index.json') : '';
    /** @type {Map<string, object>} */
    this.entries = new Map();
    this.seq = 0;
    this.load();
  }

  load() {
    this.entries = new Map();
    this.seq = 0;
    if (!this.indexFile) return;
    let raw = null;
    try {
      if (!fs.existsSync(this.indexFile)) return;
      raw = JSON.parse(fs.readFileSync(this.indexFile, 'utf8'));
    } catch (err) {
      this.owner.log(`读表情索引失败（当作空库）${this.indexFile}：${err?.message ?? err}`);
      return;
    }
    const rows = Array.isArray(raw) ? raw : Array.isArray(raw?.entries) ? raw.entries : [];
    this.seq = Math.max(0, Math.floor(Number(raw?.seq) || 0));
    for (const row of rows) {
      const entry = sanitizeEntry(row);
      if (!entry || this.entries.has(entry.id)) continue;
      this.entries.set(entry.id, entry);
      this.seq = Math.max(this.seq, idNumber(entry.id));
    }
  }

  persist() {
    if (!this.indexFile) return;
    try {
      fs.mkdirSync(path.dirname(this.indexFile), { recursive: true });
      const body = { version: 1, seq: this.seq, entries: this.list() };
      fs.writeFileSync(this.indexFile, JSON.stringify(body, null, 1), 'utf8');
    } catch (err) {
      this.owner.log(`写表情索引失败 ${this.indexFile}：${err?.message ?? err}`);
    }
  }

  list() {
    return [...this.entries.values()].sort((a, b) => idNumber(a.id) - idNumber(b.id));
  }

  get(id) {
    const key = String(id ?? '').trim();
    return ID_RE.test(key) ? this.entries.get(key) ?? null : null;
  }

  /** 按 sha256 找已收藏的同图（同群内去重）。 */
  findBySha(sha) {
    const want = String(sha ?? '').toLowerCase();
    if (!want) return null;
    for (const entry of this.entries.values()) if (entry.sha256 === want) return entry;
    return null;
  }

  /** 容量满了：先淘汰"最久没被用过、且不在最近展示里"的。 */
  evictIfNeeded(protectIds = new Set()) {
    const max = this.owner.maxPerGroup;
    while (this.entries.size > max) {
      const candidates = this.list().filter((e) => !protectIds.has(e.id));
      if (!candidates.length) break;
      candidates.sort((a, b) => (a.lastUsedAt ?? a.createdAt) - (b.lastUsedAt ?? b.createdAt));
      const victim = candidates[0];
      this.entries.delete(victim.id);
      this.owner.log(`表情库满（${max}），淘汰 ${victim.id}（${victim.brief || victim.sha256.slice(0, 8)}）`);
      // 文件不删：可能被别的群索引共用（files 是共享目录），由外层统一清理
    }
  }
}

export class MemeStore {
  /**
   * @param {object} opts
   * @param {string} opts.dir            存储根（`<storageDir>`）
   * @param {boolean} [opts.perGroup]    是否每群独立（true = 各群互不可见）
   * @param {number} [opts.maxPerGroup]  每群容量上限
   * @param {number} [opts.promptLimit]  每轮清单里列几个
   * @param {number} [opts.recentShown]  最近用过的、必须列出来的条数
   * @param {(m:string)=>void} [opts.log]
   */
  constructor({ dir = '', perGroup = true, maxPerGroup = 200, promptLimit = 8, recentShown = 4, log = () => {} } = {}) {
    this.dir = dir || '';
    this.perGroup = perGroup !== false;
    this.maxPerGroup = Math.max(1, Math.floor(Number(maxPerGroup) || 200));
    this.promptLimit = Math.max(1, Math.floor(Number(promptLimit) || 8));
    this.recentShown = Math.max(0, Math.floor(Number(recentShown) || 0));
    this.log = log;
    /** @type {Map<string, GroupStore>} */
    this.stores = new Map();
  }

  get enabled() {
    return Boolean(this.dir);
  }

  /** 群键统一：perGroup=false 时所有群共用 `_all`。 */
  #slugKey(groupKey) {
    return this.perGroup ? String(groupKey ?? '_all') : '_all';
  }

  #store(groupKey) {
    const key = this.#slugKey(groupKey);
    let store = this.stores.get(key);
    if (!store) {
      store = new GroupStore(this, key);
      this.stores.set(key, store);
    }
    return store;
  }

  /** 共享的文件目录（所有群共用）。 */
  get filesDir() {
    return this.dir ? path.join(this.dir, 'files') : '';
  }

  list(groupKey) {
    return this.#store(groupKey).list();
  }

  get(groupKey, id) {
    return this.#store(groupKey).get(id);
  }

  /** 条目对应的本地绝对路径；文件不在就返回 null。 */
  pathOf(groupKey, id) {
    const entry = this.get(groupKey, id);
    if (!entry || !this.dir) return null;
    const abs = path.join(this.dir, entry.file);
    try {
      return fs.existsSync(abs) ? abs : null;
    } catch {
      return null;
    }
  }

  /**
   * 收藏一张表情。
   *
   * @returns {Promise<{entry:object, duplicated:boolean}>}
   */
  async collect({ groupKey, bytes, mediaType = 'image/jpeg', keywords = [], brief = '', description = '', source = '', messageId = '' } = {}) {
    if (bytes == null) throw new TypeError('collect 需要 bytes（图片字节）');
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    const sha = contentHash(buf);
    const store = this.#store(groupKey);

    // 同群已有同图：不重复收藏，直接把已有的还回去（可能顺手补上关键词）
    const dup = store.findBySha(sha);
    if (dup) {
      const patch = {};
      if (brief && !dup.brief) patch.brief = brief;
      if (keywords && normalizeKeywords(keywords).length && !dup.keywords.length) patch.keywords = normalizeKeywords(keywords);
      if (description && !dup.description) patch.description = description;
      if (Object.keys(patch).length) {
        Object.assign(dup, patch);
        store.persist();
      }
      return { entry: dup, duplicated: true };
    }

    const id = `m${(store.seq += 1)}`;
    const media = String(mediaType || 'image/jpeg').split(';')[0].trim() || 'image/jpeg';
    const rel = path.join('files', `${sha}.${extFor(media)}`).replace(/\\/g, '/');
    const entry = {
      id,
      file: '',
      sha256: sha,
      mediaType: media,
      bytes: buf.length,
      keywords: normalizeKeywords(keywords),
      brief: String(brief ?? '').replace(/\s+/g, ' ').trim(),
      description: String(description ?? ''),
      savedBy: 'agent',
      source: String(source ?? ''),
      messageId: messageId == null ? '' : String(messageId),
      createdAt: Date.now(),
      lastUsedAt: null,
      uses: 0,
    };

    if (this.filesDir) {
      try {
        fs.mkdirSync(this.filesDir, { recursive: true });
        const abs = path.join(this.dir, rel);
        // 文件按内容命名，可能已被别的群收藏过 → 已存在就别重写
        if (!fs.existsSync(abs)) fs.writeFileSync(abs, buf);
        entry.file = rel;
      } catch (err) {
        this.log(`写表情文件失败 ${rel}：${err?.message ?? err}（条目仅存在于内存）`);
      }
    }

    store.entries.set(id, entry);
    store.evictIfNeeded(new Set(this.#recentIds(store)));
    store.persist();
    return { entry, duplicated: false };
  }

  /** 用过一次：`uses++` + `lastUsedAt`，影响清单排序与淘汰保护。 */
  noteUsed(groupKey, id) {
    const store = this.#store(groupKey);
    const entry = store.get(id);
    if (!entry) return null;
    entry.uses += 1;
    entry.lastUsedAt = Date.now();
    store.persist();
    return entry;
  }

  update(groupKey, id, patch = {}) {
    const store = this.#store(groupKey);
    const entry = store.get(id);
    if (!entry) return null;
    if (patch.keywords !== undefined) entry.keywords = normalizeKeywords(patch.keywords);
    if (patch.brief !== undefined) entry.brief = String(patch.brief ?? '').replace(/\s+/g, ' ').trim();
    if (patch.description !== undefined) entry.description = String(patch.description ?? '');
    store.persist();
    return { ...entry, keywords: [...entry.keywords] };
  }

  remove(groupKey, id) {
    const store = this.#store(groupKey);
    const entry = store.get(id);
    if (!entry) return false;
    store.entries.delete(entry.id);
    store.persist();
    // 文件是否删，看还有没有别的群在用
    if (this.dir && entry.file && entry.sha256) {
      const sharedInMemory = [...this.stores.values()].some((s) => s !== store && s.findBySha(entry.sha256));
      /**
       * 光查内存里的 stores 不够：**冷群**（这次进程还没聊过）的索引没加载，
       * 它收藏的同一张图会被当成"没人用"直接删掉 —— 那个群下次点发表情就报文件不见了。
       * 这里补一次磁盘扫描（只读各群的 index.json，不建 store，代价很小）。
       */
      const sharedOnDisk = sharedInMemory ? false : this.#shaOnDisk(entry.sha256, store.slug);
      if (!sharedInMemory && !sharedOnDisk) {
        try {
          fs.rmSync(path.join(this.dir, entry.file), { force: true });
        } catch {}
      }
    }
    return true;
  }

  /** 磁盘上还有没有别的群的索引引用这个 sha（排除 skipSlug 自己）。 */
  #shaOnDisk(sha, skipSlug = '') {
    if (!this.dir || !sha) return false;
    try {
      for (const name of fs.readdirSync(this.dir)) {
        if (name === 'files' || name === skipSlug) continue;
        const idx = path.join(this.dir, name, 'index.json');
        if (!fs.existsSync(idx)) continue;
        let raw = null;
        try {
          raw = JSON.parse(fs.readFileSync(idx, 'utf8'));
        } catch {
          continue; // 坏索引：当作没用，别因为读不动就删文件
        }
        const rows = Array.isArray(raw) ? raw : Array.isArray(raw?.entries) ? raw.entries : [];
        if (rows.some((r) => r?.sha256 === sha)) return true;
      }
    } catch {
      /* 目录读不了：保守起见当作"有人在用" */
      return true;
    }
    return false;
  }

  /** 库里最大的 id 号（`m12` → 12）。用来判断"有没有收藏新表情"。 */
  #maxIdOf(store) {
    let max = 0;
    for (const e of store.list()) max = Math.max(max, idNumber(e.id));
    return max;
  }

  /**
   * "使用次数分档"的聚合指纹。
   *
   * 把所有条目的 `bucketOf` 加起来就行——**不用逐条比**：
   * 目的是"粗略地知道热度分布有没有变"，只要跨了档总和就会变。
   * 这样"又用了一次但没跨档"不会让缓存失效（顺序本来也不会变）。
   */
  #useBucketSig(store) {
    let sum = 0;
    for (const e of store.list()) sum += bucketOf(e);
    return sum;
  }

  /**
   * "常用区"的 id —— **按最近使用倒序**（常用/刚用过的排在前面）。
   *
   * 用户 2026-11-02 确认：常用排在最前是有必要的，模型挑表情时更好选。
   *
   * 但这里有个**稳定性**问题：这个顺序每次发图都会变，而这段要进
   * `runtime-context`，宿主是"内容一变就整份重提"。解决办法**不在这里**，
   * 而是在 `renderForPrompt` 外面套一层**会话级缓存**（见 `MemesCache` 的用法）：
   *   · 会话活着 → 一直用同一份清单（顺序定住）；
   *   · 换会话 / 收藏或删除表情 → 重新算一份（这时才该看到新顺序）。
   *
   * 所以这里放心按热度排——它只在"重算那一刻"被调用。
   */
  #recentIds(store) {
    return store
      .list()
      .filter((e) => e.lastUsedAt)
      .sort((a, b) => (b.lastUsedAt ?? 0) - (a.lastUsedAt ?? 0))
      .slice(0, this.recentShown)
      .map((e) => e.id);
  }

  /**
   * 给 prompt 的表情清单。
   *
   * 两个数都要写清：**列出来的条数**和**全库总数**。只写总数会让模型以为漏了一大截，
   * 只写条数又不知道自己还有没有别的可挑。
   */
  /**
   * 会话级的 prompt 清单缓存：`groupKey -> { text, sig }`。
   *
   * 为什么需要（用户 2026-11-02）：这段进 `runtime-context`，宿主"内容一变就整份重提"。
   * 而清单里"常用优先"的顺序**每次发表情都会变**——换个位置就重提一整份快照，
   * 太不划算。用户要的是：**顺序在会话内定住，换会话再刷新**。
   *
   * 所以缓存挂在会话 key 上：
   *   · 同一会话反复取 → 同一份文本（顺序不动，宿主不会重提）；
   *   · 会话轮转/重建 → 调用方 `forget(groupKey)`，下次重算（拿到最新顺序）。
   *
   * `sig` 是"库本身变了没"的指纹（条目数 + 最大 id + 总使用次数分档）：
   * 收藏、删除、或某一项跨过使用次数档位时才重算——那是真的有新信息。
   */
  #promptCache = new Map();

  renderForPrompt(groupKey, { limit = this.promptLimit } = {}) {
    const store = this.#store(groupKey);
    const total = store.entries.size;
    /**
     * 指纹只包含**会影响清单内容/顺序的东西**：
     *  · `total` —— 收藏/删除会变；
     *  · `maxId` —— 新收藏的 id 号；
     *  · `limit` —— 配置变了。
     *
     * **刻意不含 `uses` / `lastUsedAt`**：那两个值每次发表情都变，
     * 但**清单本身不该因此重排**（用户明确说"只换个位置导致再发一次，很不划算"）。
     *
     * 代价：会话活着的期间，新用过的表情不会自动升到"常用区"——
     * 但换会话（`forget()`）时就刷新了，用户也接受这个节奏。
     */
    const sig = `${total}|${this.#maxIdOf(store)}|${limit}`;
    const cached = this.#promptCache.get(groupKey);
    if (cached && cached.sig === sig) return cached.text;
    if (total === 0) {
      const empty = 
        '表情包库（本群，还空着）：看到值得反复用的表情图，可以 qq_meme{action:"add", image:"<图片编号>", brief:"…", keywords:"…"} 收进来；' +
        '当前没有任何可用 id，不要编造 id。';
      this.#promptCache.set(groupKey, { text: empty, sig });
      return empty;
    }
    const recentIds = this.#recentIds(store);
    const recent = recentIds.map((id) => store.get(id)).filter(Boolean);
    const recentSet = new Set(recentIds);
    const cap = Math.max(0, Math.floor(Number(limit) || 0));
    const popular = store
      .list()
      .filter((e) => !recentSet.has(e.id))
      /**
       * 按"用过几次"的分档排（`bucketOf`），同档按 id 号。
       *
       * 用**分档**而不是原始次数：这样"又用了两次"不会让条目换位。
       * 配合会话级缓存，顺序在会话内是定住的。
       */
      .sort((a, b) => bucketOf(b) - bucketOf(a) || idNumber(a.id) - idNumber(b.id))
      .slice(0, cap);
    const picked = [...recent, ...popular];
    const where = this.perGroup ? '本群' : '全部会话共用';
    const text = [
      `表情包库（${where}，用于发送；下面列出常用的 ${picked.length} 个，全库共 ${total} 个；` +
        '**只能使用下面列出的 id，不要编造 id**；发表情时用 qq_reply 的 memes 字段填 id；气氛合适就发一个，别让库白攒着）：',
      ...picked.map((e) => `- ${describeMeme(e)}`),
    ].join('\n');
    /**
     * **写缓存再返回**（以前这里写成 `return ...` 之后才 `set`，那行永远是死的）。
     * 缓存命中时上层直接拿到同一份文本，宿主就不会因为"发了个表情"重提整段 runtime-context。
     */
    this.#promptCache.set(groupKey, { text, sig });
    return text;
  }

  /**
   * **丢掉某个会话的 prompt 缓存**（换会话时调用）。
   *
   * 会话内清单是冻结的（这样发/用表情不会重排、不会触发宿主的整段重提）；
   * 但换了会话就该看到**最新的"最近常用"顺序**——
   * 毕竟那个顺序本来就是为了"模型好挑表情"。
   *
   * 由 `createWithFreshId`（会话轮转）调用；不传 key 就清全部。
   */
  forget(groupKey) {
    if (groupKey === undefined) this.#promptCache.clear();
    else this.#promptCache.delete(String(groupKey));
  }

  /** 状态面板用。 */
  snapshot() {
    const perGroup = {};
    for (const [key, store] of this.stores) perGroup[store.slug] = store.entries.size;
    return {
      enabled: this.enabled,
      perGroup: this.perGroup,
      maxPerGroup: this.maxPerGroup,
      groups: perGroup,
      total: [...this.stores.values()].reduce((n, s) => n + s.entries.size, 0),
    };
  }
}
