/**
 * 记忆系统。
 *
 * 与 onebot-hub 的取舍一致，但按 QQ 官方通道的场景收窄了：
 *
 *  · **写入永远全量，隔离只影响「能看见什么」**——模型不能自己升格可见性。
 *  · **同一条只留一条**：同一 kind + scope + 说话人 + 文本 = 同一条。模型常把同一件事
 *    说两遍，不去重的话库会随轮数线性膨胀。
 *  · **短期/长期分开**：短期记忆挂会话（进程重启就没了），长期记忆跨会话落盘。
 *  · **人靠 openid 认，不靠 QQ 号**：官方拿不到 QQ 号，昵称只能从发言里攒。
 *
 * 数据结构：
 *   entries[]  { id, kind, text, scope, actor, ts, hits, sensitivity }
 *   people{}   openid -> { openid, names[], note, facts[], lastSeen, count }
 *   groups{}   group_openid -> { name, culture, activeMembers[], lastSeen }
 *
 * **可见性（按群隔离）**：
 *  · `entries` 用 `scope`（会话 key）硬隔离，召回只给本会话 + 全局(persona)；
 *  · `people` 是全局的：同一个人在 1 群和 2 群聊过，机器人都认识他，
 *    只是不记得 1 群具体聊了什么。提示词里只注入**本批发言人**的档案
 *    （省 token，也避免整本名册每轮回灌把缓存打掉）。
 */

import { JsonStore } from './storage.js';

/**
 * 记忆种类。
 *
 *  · `fact`    客观事实（谁住哪、养了什么）
 *  · `pref`    偏好（喜欢什么、讨厌什么）
 *  · `episode` **模型自己记下的「发生过的事」**——可见、可查、会注入
 *  · `persona` 关于自己的设定
 *  · `event`   **插件自动写的对话流水**（`flushTurn` 里一条条写），
 *              **不是给模型用的种类**：它不注入（历史里本来就有）、
 *              默认也不出现在 `qq_lookup` 的结果里。
 *
 * `event` 和 `episode` 分成两种，是 2026-11-03 真机的教训：
 * 以前只给模型一个 `event`，模型照着描述写下「群主让我测接口」，
 * 结果存成流水 → 查询默认不显示 → **写了查不到，而且一句提示都没有**
 * （群主在后台看到的 45 条记忆里 39 条是 event，全是流水）。
 * 流水是插件自己的账，模型记的"事"是另一回事，两者不该共用同一个名字。
 */
export const MEMORY_KINDS = ['fact', 'pref', 'episode', 'persona', 'event'];

/** 模型可以主动写的种类（`qq_remember` 的 enum 用这个，**不含 event**）。 */
export const WRITABLE_KINDS = ['fact', 'pref', 'episode', 'persona'];

/**
 * 种类的展示名。
 *
 * 注入【我记得的事】和 `qq_lookup` 都用它，避免两处各写一份、慢慢分岔
 * （以前 `KIND_LABEL` 只在 lookup 里有，注入端就只发正文没有标签）。
 */
export const KIND_LABEL = { fact: '事实', pref: '偏好', episode: '事件', persona: '自我设定', event: '流水' };

/**
 * 记忆条目的**一行式**：`[偏好] 鱼鱼喜欢白饭 token，讨厌被叫大肥鱼。`
 *
 * 为什么要带前缀（用户 2026-11-03 要求）：只发正文时，模型分不清这条是
 * "客观事实"还是"我的设定"，容易把偏好当事实讲出去、或者拿 persona 当用户信息。
 * 前缀让种类在上下文里一眼可见。
 *
 * `event`（流水）不带前缀——它只在 `chat` 查询和存档里出现，那里的行首已经有
 * "谁、几点"，再加 `[流水]` 只是噪声。
 */
export function memoryLine(kind, text) {
  const k = String(kind ?? '');
  const label = KIND_LABEL[k];
  const body = String(text ?? '');
  if (!label || k === 'event') return body;
  return `[${label}] ${body}`;
}

/**
 * 记忆时间：本地时区的 `MM-DD`。
 *
 * 为什么不用「几天前」：相对时间**每天都会变**，而记忆是拼进 `system[1]` 的，
 * 一改就是整段前缀缓存作废。绝对日期只在新增记忆时才变。
 */
export function dateLabel(ts) {
  const t = Number(ts) || 0;
  if (!t) return '';
  const d = new Date(t);
  if (!Number.isFinite(d.getTime())) return '';
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * 记忆的时效标签。
 *
 * 规则（用户 2026-12-06 要求）：≤7 天不标；8~30 天「较早」；>30 天「可能过时」。
 * 目的不是删除旧记忆，而是让模型知道"这条可能和现状对不上"，引用前先确认。
 */
export function ageTag(ts, now = Date.now()) {
  const t = Number(ts) || 0;
  if (!t) return '';
  const days = (Number(now) - t) / 86400000;
  if (!Number.isFinite(days) || days < 0) return '';
  if (days > 30) return '可能过时';
  if (days > 7) return '较早';
  return '';
}

/**
 * 记忆的**带日期一行式**：`12-01 [事实] 群主说周末不发公告（较早）`。
 *
 * 提示词与工具结果共用，免得同一个东西两套格式。
 */
export function datedMemoryLine(kind, text, ts, now = Date.now()) {
  const date = dateLabel(ts);
  const tag = ageTag(ts, now);
  return `${date ? `${date} ` : ''}${memoryLine(kind, text)}${tag ? `（${tag}）` : ''}`;
}

/**
 * 把模型/网页传来的 kind 归一成内部种类。
 *
 * **老习惯要兼容**：模型以前一直写 `event`（提示词里就是这么教的），
 * 改成新名字之后它可能还会写几次。这时**重定向到 `episode`**，
 * 而不是把它当流水存进去——否则又变回"写了查不到"。
 *
 * 只有插件内部（`flushTurn` 写流水）才允许直接传 `event`，
 * 那条路不经过这里。
 */
export function modelKind(input, fallback = 'fact') {
  const k = String(input ?? '').trim();
  if (k === 'event') return 'episode'; // 老名字 → 新种类，保证查得到
  if (WRITABLE_KINDS.includes(k)) return k;
  if (MEMORY_KINDS.includes(k)) return k;
  return fallback;
}

/** 单条记忆的字数上限。超长拒绝而不是截断（见 add）。 */
export const MAX_TEXT = 400;

export function normalizeText(text) {
  return String(text ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** 去重键：同 kind + scope + 说话人 + 文本 = 同一条。 */
export function dedupeKey(rec) {
  return [rec.kind ?? 'fact', rec.scope ?? '', rec.actor?.openid ?? '', normalizeText(rec.text)].join('\u0000');
}

/**
 * 近义判重用的"骨感"文本：去标点、去空白、统一小写。
 *
 * 只用来**比较**，不会替换存下来的原文——存的是 `normalizeText` 的结果，
 * 网页上看到的还是人写的那句话。
 */
export function skeleton(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

/** 二元组集合（中文没有空格，按字切二元组比按词切靠谱）。 */
function bigrams(s) {
  const out = new Set();
  if (s.length <= 2) {
    if (s) out.add(s);
    return out;
  }
  for (let i = 0; i < s.length - 1; i += 1) out.add(s.slice(i, i + 2));
  return out;
}

/**
 * `short` 是不是 `long` 的子序列（允许中间插字）。
 *
 * 用来识别"只是多了几个虚词/量词"的情况：`阿杰住杭州` ⊂ `阿杰住在杭州`。
 * 纯字面包含不行（`他喜欢猫` 不能把 `他喜欢猫和狗` 吞掉——那多了条狗），
 * 所以还要看多出来的字是不是虚词，见 `STOP_CHARS`。
 */
function isSubsequence(short, long) {
  let i = 0;
  for (const ch of long) {
    if (i < short.length && ch === short[i]) i += 1;
  }
  return i === short.length;
}

/**
 * 两个骨架的逐字差集里，长出来的那些字。
 *
 * 用 LCS 对齐，没被对上的就是"多出来的"。只在长度差 ≤ 3 时调用，
 * 开销可以忽略（两句最多十几二十个字）。
 */
function extraChars(short, long) {
  const n = short.length;
  const m = long.length;
  const dp = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = short[i] === long[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const out = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (short[i] === long[j]) {
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i += 1;
    } else {
      out.push(long[j]);
      j += 1;
    }
  }
  while (j < m) {
    out.push(long[j]);
    j += 1;
  }
  return out.join('');
}

/**
 * 允许"多出来"的虚词/量词/指代。
 *
 * 只有长出来的字**全部**落在这个集合里，才算同一个意思——
 * `阿杰住杭州` / `阿杰住在杭州`（多了"在"）、
 * `养了只橘猫` / `养了一只橘猫`（多了"一"）都是这种情况。
 * `他喜欢猫` / `他喜欢猫和狗` 多出"和狗"，"狗"不在集合里，所以不算重复。
 */
const STOP_CHARS = new Set(
  '的了着过是在有和与及一个两只些又也都就而而且很太还他她它你您我咱几半'.split(''),
);

/**
 * 两句话是不是"一个意思"。
 *
 * 用户的真实场景（m13425）：模型自己用 `qq_remember` 记了一条，摘要又抽了一条
 * 意思一样的，于是人物档案里出现两条几乎相同的话。只按原文完全相等去重挡不住
 * 这种——标点、语序、多了个"他"就漏过去了。
 *
 * 判据（宁可漏判，不可错杀）：
 *  · 骨架完全相同 → 重复；
 *  · 长出来的字全是虚词（见 `STOP_CHARS`），且长度差 ≤ 3 → 重复；
 *  · 二元组 Jaccard ≥ `NEAR_DUP_JACCARD`，**且**两边长度差不到一半 → 重复。
 *
 * @returns {boolean}
 */
export const NEAR_DUP_JACCARD = 0.85;
export function isNearDuplicate(a, b) {
  const x = skeleton(a);
  const y = skeleton(b);
  if (!x || !y) return false;
  if (x === y) return true;
  const short = x.length <= y.length ? x : y;
  const long = x.length <= y.length ? y : x;
  // 差太多（不到 2/3 长度）基本不是同一件事，别硬算
  if (short.length / long.length < 0.66) return false;
  if (long.length - short.length <= 3 && isSubsequence(short, long)) {
    const extra = extraChars(short, long);
    if ([...extra].every((ch) => STOP_CHARS.has(ch))) return true;
  }
  const A = bigrams(x);
  const B = bigrams(y);
  if (!A.size || !B.size) return false;
  let inter = 0;
  for (const g of A) if (B.has(g)) inter += 1;
  return inter / (A.size + B.size - inter) >= NEAR_DUP_JACCARD;
}

/** 敏感内容只留在本地 scope（不上跨群分享）。官方平台审核也更容易拦这些。 */
const SENSITIVE_RE = /(密码|口令|身份证|银行卡|住址|手机号|电话|发我|私聊我|转账|借钱|微信号|余额)/;

export function isSensitive(text) {
  return SENSITIVE_RE.test(String(text ?? ''));
}

/** 从文本里粗提「关键词」，用于召回打分（中文按 bigram，英文按词）。 */
export function tokenize(text) {
  const out = new Set();
  const src = String(text ?? '');
  const cjk = /[\u3400-\u9fff\uf900-\ufaff]/;
  let buf = '';
  let word = '';
  const pushWord = () => {
    if (word) out.add(word.toLowerCase());
    word = '';
  };
  for (const ch of src) {
    if (cjk.test(ch)) {
      pushWord();
      buf += ch;
      if (buf.length >= 2) {
        out.add(buf.slice(-2));
        buf = buf.slice(-1);
      }
    } else if (/[A-Za-z0-9]/.test(ch)) {
      buf = '';
      word += ch;
    } else {
      buf = '';
      pushWord();
    }
  }
  pushWord();
  return [...out];
}

let seq = 0;
function nextId() {
  seq += 1;
  return `m${seq.toString(36)}${Date.now().toString(36).slice(-4)}`;
}

/**
 * 伪名：平台没给昵称时，我们自己拿 openid 后几位生成的 `…AEB3` / `…1F2A3B`。
 *
 * 它是**占位符，不是名字**。以前照样被 `touchPerson` 存进档案，还因为后到
 * 而排在数组末尾——取 `.at(-1)` 时正好把真名顶掉：档案里明明有
 * `["(๑Õ_Õ๑)", "…AEB3"]`，提示词里却显示成「某人#DFAEB3」。
 */
export function isAutoName(name) {
  const s = String(name ?? '').trim();
  return !s || s.startsWith('…');
}

/**
 * 从名字列表里挑一个**真名**（最后一个不是伪名的）。
 *
 * 名字会变，最新的是对的；但最新的可能是伪名，所以从后往前跳过伪名，
 * 而不是无脑取 `.at(-1)`——那是「有名字却显示某人」的直接原因。
 */
export function pickName(names) {
  const list = Array.isArray(names) ? names : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const s = String(list[i] ?? '').trim();
    if (s && !s.startsWith('…')) return s;
  }
  return '';
}

/**
 * 人物档案读回来时补齐字段。
 *
 * 老数据（或手工改过的 memory.json）里 `facts/names/groups` 可能是缺的，
 * 而 `rosterFor()` / `addPersonFact()` 都是直接读这几个数组 —— 缺一个就抛 TypeError，
 * 而 rosterFor 在 renderContext 主链路上，整段动态上下文会退化成一行报错。
 */
export function hydratePerson(raw) {
  if (!raw?.openid) return null;
  const facts = Array.isArray(raw.facts) ? raw.facts.map((x) => normalizeText(x)).filter(Boolean) : [];
  /**
   * 读盘时**顺手把历史伪名剔掉**：老数据里存过 `…AEB3` 这种占位名，
   * 不清的话它会一直排在末尾盖住真名。这样不用手改 memory.json，
   * 下次存盘时干净的数据就写回去了。
   */
  const names = Array.isArray(raw.names)
    ? raw.names.map((x) => String(x ?? '').trim()).filter((x) => x && !isAutoName(x))
    : [];
  if (!names.length && raw.name && !isAutoName(raw.name)) names.push(String(raw.name).trim());
  const groups = Array.isArray(raw.groups) ? raw.groups.map(String).filter(Boolean) : [];
  /**
   * **每个群各一个身份**。
   *
   * 旧数据只有一个 `role`，没有群维度——那个人到底是在哪个群当的群主就无从知道了。
   * 所以旧值只留在 `role` 里（当"最近一次"），`roles` 从空开始，等下次在任何群说话时补上。
   * 不能把旧 `role` 硬塞给所有群：那正是"1 群群主在 2 群也显示成群主"的来源。
   */
  const roles = {};
  if (raw.roles && typeof raw.roles === 'object' && !Array.isArray(raw.roles)) {
    for (const [g, r] of Object.entries(raw.roles)) {
      const v = String(r ?? '').trim();
      if (g && v) roles[String(g)] = v;
    }
  } else if (raw.role && groups.length === 1) {
    // 只在"确实只加过一个群"时迁移：多群时代的老数据猜不出归属，宁可留空
    roles[groups[0]] = String(raw.role).trim();
  }
  return {
    openid: String(raw.openid),
    names: [...new Set(names)],
    note: String(raw.note ?? ''),
    role: String(raw.role ?? ''),
    roles,
    facts: [...new Set(facts)].slice(-12),
    groups,
    lastSeen: Number(raw.lastSeen) || 0,
    count: Number(raw.count) || 0,
  };
}

/**
 * 这个人在**某个群**里的身份（群主/管理员/成员）。
 *
 * 为什么必须按群取：同一个人可能在 A 群是群主、B 群只是成员。以前档案里只有一个
 * `role` 字段，谁最后说话就覆盖成谁的 —— 于是 B 群里也会把他显示成群主。
 * 私聊（groupOpenid 为空）没有"群内身份"，返回空串，别拿别的群的身份糊上去。
 */
export function roleIn(person, groupOpenid = '') {
  if (!person || !groupOpenid) return '';
  return String(person.roles?.[groupOpenid] ?? '');
}

export class MemoryStore {
  #entries = [];
  #byKey = new Map();
  #people = new Map();
  #groups = new Map();
  #store;

  constructor({ dir = '', limit = 5000, perScopeLimit = 800, log = () => {}, maxFactsPerPerson = 40 } = {}) {
    this.limit = limit;
    this.perScopeLimit = Math.max(0, Number(perScopeLimit) || 0);
    /**
     * 人物事实上限。
     *
     * 以前写死 20 条且直接 `shift()`（丢最老的）——
     * “他是开发者”这种一开始记下的关键事实，日子一长就被新的挤掉了，
     * 而人根本不知道丢了什么。现在超出的转进 `cold`（冷存档，
     * 不注入、可在网页看），**不会真的消失**。
     */
    this.maxFactsPerPerson = Math.max(3, Math.floor(Number(maxFactsPerPerson) || 40));
    this.log = log;
    this.deduped = 0;
    this.#store = new JsonStore(dir, 'memory.json', { log });
    const data = this.#store.read(null);
    if (data) {
      for (const raw of data.entries ?? []) this.#hydrate(raw);
      /**
       * 人物档案也要**补齐字段**再进内存，不能原样塞。
       *
       * 旧版本（或手工改过）的 memory.json 里 people 可能没有 facts / names / groups，
       * 而 `rosterFor()` 和 `addPersonFact()` 会直接访问它们 —— 读到一个缺字段的档案
       * 就是 `TypeError: Cannot read properties of undefined`，而 rosterFor 在
       * renderContext 的主链路上，整段上下文都会退化成一行报错。
       */
      for (const raw of data.people ?? []) {
        const p = hydratePerson(raw);
        if (p) this.#people.set(p.openid, p);
      }
      for (const g of data.groups ?? []) this.#groups.set(g.openid, g);
      seq += this.#entries.length;
      // 老数据里的近义重复（模型记一次、摘要又记一次）在载入后清一遍
      try {
        this.sweepNearDuplicates();
      } catch (err) {
        this.log(`载入后去重失败（不影响使用）：${err?.message ?? err}`);
      }
      this.log(`记忆已载入：${this.#entries.length} 条、${this.#people.size} 个人物、${this.#groups.size} 个群`);
    }
  }

  #hydrate(raw) {
    if (!raw?.text) return;
    const rec = {
      id: raw.id || nextId(),
      kind: MEMORY_KINDS.includes(raw.kind) ? raw.kind : 'fact',
      text: normalizeText(raw.text),
      scope: raw.scope || '',
      actor: raw.actor?.openid ? { openid: raw.actor.openid, name: raw.actor.name ?? '' } : raw.actor ?? null,
      ts: Number(raw.ts) || Date.now(),
      hits: Number(raw.hits) || 0,
      sensitivity: raw.sensitivity === 'local' ? 'local' : 'normal',
    };
    const key = dedupeKey(rec);
    if (this.#byKey.has(key)) return; // 读回时折叠历史重复
    this.#byKey.set(key, rec);
    this.#entries.push(rec);
  }

  get size() {
    return this.#entries.length;
  }

  get stats() {
    const byKind = {};
    for (const e of this.#entries) byKind[e.kind] = (byKind[e.kind] ?? 0) + 1;
    return {
      total: this.#entries.length,
      byKind,
      people: this.#people.size,
      groups: this.#groups.size,
      scopes: new Set(this.#entries.map((e) => e.scope || '')).size,
    };
  }

  /**
   * 写一条记忆。同一条（kind+scope+actor+text）已存在就只更新 hits，不新增。
   *
   * **超长是拒绝而不是截断**：静默截断会让模型以为自己存了原文，
   * 之后按截断后的内容推理就会出错。
   *
   * @returns {{added:boolean, id?:string, rejected?:string}}
   */
  add({ kind = 'fact', text, scope = '', actor = null, ts = Date.now() }) {
    const clean = normalizeText(text);
    if (!clean) return { added: false, rejected: '空内容' };
    if (clean.length > MAX_TEXT) {
      return { added: false, rejected: `超长：${clean.length} 字 > 上限 ${MAX_TEXT} 字，请改短（一条一句话）后重发` };
    }
    const rec = {
      kind: MEMORY_KINDS.includes(kind) ? kind : 'fact',
      text: clean,
      scope,      actor: actor?.openid ? { openid: actor.openid, name: actor.name ?? '' } : null,
      ts,
      hits: 0,
      sensitivity: isSensitive(clean) ? 'local' : 'normal',
    };
    const key = dedupeKey(rec);
    const existing = this.#byKey.get(key);
    if (existing) {
      existing.hits += 1;
      existing.ts = Math.max(existing.ts, ts);
      this.deduped += 1;
      this.#persist();
      return { added: false, id: existing.id };
    }
    /**
     * 近义判重（用户 m13425）：同一 scope 下已经有一句意思一样的，就不再存第二条。
     *
     * 只比**同一个 scope**：跨群/跨人的话看着像也不是同一条（"他喜欢猫"
     * 在这个群指 A、在那个群指 B）。代价是最多扫一遍该 scope 的记忆，
     * 而 `add()` 本来就在写盘路径上，这点开销可以接受。
     */
    const twin = this.#nearInScope(rec.scope, clean);
    if (twin) {
      twin.hits += 1;
      twin.ts = Math.max(twin.ts, ts);
      this.deduped += 1;
      /**
       * 新说法更全就顺手补全（"住杭州"→"住在杭州，养了只橘猫"）。
       *
       * 不补全的话，先记下的那条更短的会一直压着后来的更详细版本，
       * 模型怎么记都补不进去。
       */
      const before = twin.text;
      if (this.#enrich(twin, clean)) this.#persist();
      return { added: false, id: twin.id, near: before, updated: twin.text !== before, text: twin.text };
    }
    rec.id = nextId();
    this.#byKey.set(key, rec);
    this.#entries.push(rec);
    this.#evict(rec.scope);
    this.#persist();
    return { added: true, id: rec.id };
  }

  /**
   * 清掉**已经存在**的近义重复（用户 m13425：模型记一次、摘要又记一次，库里就两条）。
   *
   * 写入口的 `#nearInScope` 只能挡新来的；老数据里已经躺着的重复得单独扫一遍。
   * 什么时候扫：载入之后（`#load()`），以及网页手动清理时。只扫
   * `fact / pref / episode / persona` —— `event` 是时间线流水，合并会丢历史。
   *
   * 保留哪条：**更全的那条**（字多）；一样长保留较新的。合并时把 `hits` 加上去，
   * 免得"常被召回"的那条被删后热度归零、下一步就被 `#evict` 淘汰。
   *
   * @returns {number} 删掉几条
   */
  sweepNearDuplicates() {
    const KEEP_KINDS = new Set(['fact', 'pref', 'episode', 'persona']);
    const byScope = new Map();
    for (const e of this.#entries) {
      if (!KEEP_KINDS.has(e.kind)) continue;
      const k = e.scope || '';
      if (!byScope.has(k)) byScope.set(k, []);
      byScope.get(k).push(e);
    }
    const drop = new Set();
    for (const list of byScope.values()) {
      // 从旧到新扫；每条只跟"留下的那些"比，避免一条被合并两次
      list.sort((a, b) => a.ts - b.ts);
      const kept = [];
      for (const e of list) {
        if (drop.has(e.id)) continue;
        const twin = kept.find((k) => isNearDuplicate(k.text, e.text));
        if (!twin) {
          kept.push(e);
          continue;
        }
        const more = e.text.length > twin.text.length ? e : twin;
        const less = more === e ? twin : e;
        more.hits += less.hits;
        more.ts = Math.max(more.ts, less.ts);
        drop.add(less.id);
        // less 后面还要当"已删除"跳过；kept 里替换掉它
        const i = kept.indexOf(less);
        if (i >= 0) kept[i] = more;
      }
    }
    let removed = 0;
    for (const p of this.#people.values()) {
      const facts = Array.isArray(p.facts) ? p.facts : [];
      const out = [];
      for (const f of facts) {
        const twin = out.find((x) => isNearDuplicate(x, f));
        if (!twin) {
          out.push(f);
          continue;
        }
        // 同一个人：留更全的说法
        if (f.length > twin.length) out[out.indexOf(twin)] = f;
        removed += 1;
      }
      p.facts = out;
    }
    if (drop.size) {
      removed += drop.size;
      this.#drop([...drop]);
    }
    if (removed) {
      this.log(`去重：清掉 ${removed} 条近义重复的记忆/档案事实`);
      this.#persist();
    }
    return removed;
  }

  /**
   * 同 scope 里跟 `text` 意思一样的那条（没有就返回 null）。
   *
   * `event` 类不参与：那是"谁在什么时候说了什么"的时间线，
   * 两句话一样但发生在不同时间是**两条**记录，合并会丢历史。
   */
  #nearInScope(scope, text) {
    if (!text) return null;
    for (const e of this.#entries) {
      if (e.kind === 'event') continue;
      if ((e.scope ?? '') !== (scope ?? '')) continue;
      if (isNearDuplicate(e.text, text)) return e;
    }
    return null;
  }

  /**
   * 用更全的说法覆盖旧的那条（只在"只是多了些字"时）。
   *
   * 返回是否真的改了。`#byKey` 里存的是文本哈希，改文本必须同步换键，
   * 否则同一句话下次进来又会当成新的写一条。
   */
  #enrich(rec, clean) {
    const oldSk = skeleton(rec.text);
    const newSk = skeleton(clean);
    if (newSk.length <= oldSk.length) return false;
    if (newSk.length - oldSk.length > 8) return false;
    if (!isSubsequence(oldSk, newSk)) return false;
    const extra = extraChars(oldSk, newSk);
    if (![...extra].every((ch) => STOP_CHARS.has(ch))) return false;
    this.#byKey.delete(dedupeKey(rec));
    rec.text = clean;
    this.#byKey.set(dedupeKey(rec), rec);
    return true;
  }

  /** 删一条（模型通过工具显式纠错时用）。 */
  remove(id) {
    const idx = this.#entries.findIndex((e) => e.id === id);
    if (idx < 0) return false;
    const [rec] = this.#entries.splice(idx, 1);
    this.#byKey.delete(dedupeKey(rec));
    this.#persist();
    return true;
  }

  /**
   * 按 id 取一条（模型删之前要先确认"这条到底是哪个群的"）。
   *
   * 没有它就只能拿 `list()` 全量扫，而 `list()` 上限 1000 条 ——
   * 记忆多的时候刚好把目标漏掉。
   */
  getById(id) {
    const want = String(id ?? '').trim();
    if (!want) return null;
    const e = this.#entries.find((x) => x.id === want);
    if (!e) return null;
    return { id: e.id, kind: e.kind, text: e.text, scope: e.scope, actor: e.actor, ts: e.ts, hits: e.hits };
  }

  /**
   * 批量删掉某个会话里某一类记忆，返回删了几条。
   *
   * 专门给"清流水"用：`kind:'event'` 是每轮自动记的那种流水，
   * 压测、调试时会堆几百条，占着 `perScopeLimit` 的配额把有用的挤出去。
   * 不传 `kind` 时不动 —— 免得一次手滑把整个会话的记忆清空。
   */
  removeByKind(scope, kind) {
    const wantScope = String(scope ?? '');
    const wantKind = String(kind ?? '');
    if (!wantKind) return 0;
    const keep = [];
    const drop = [];
    for (const e of this.#entries) {
      if (e.scope === wantScope && e.kind === wantKind) drop.push(e);
      else keep.push(e);
    }
    if (!drop.length) return 0;
    for (const e of drop) this.#byKey.delete(dedupeKey(e));
    this.#entries = keep;
    this.#persist();
    return drop.length;
  }

  /**
   * 改一条（网页里编辑记忆用）。
   *
   * 改完可能和另一条撞车（同 kind+scope+说话人+文本），这时**拒绝**而不是悄悄合并：
   * 用户正在编辑，合并会让他刚写的内容消失。
   */
  update(id, { text, kind } = {}) {
    const rec = this.#entries.find((e) => e.id === id);
    if (!rec) return { ok: false, note: '这条记忆不在了（可能刚被删掉）' };
    const clean = normalizeText(text ?? rec.text);
    if (!clean) return { ok: false, note: '内容不能为空' };
    if (clean.length > MAX_TEXT) return { ok: false, note: `超长：${clean.length} 字 > 上限 ${MAX_TEXT} 字` };
    const nextKind = MEMORY_KINDS.includes(kind) ? kind : rec.kind;
    const oldKey = dedupeKey(rec);
    const next = { ...rec, text: clean, kind: nextKind };
    const nextKey = dedupeKey(next);
    if (nextKey !== oldKey) {
      const clash = this.#byKey.get(nextKey);
      if (clash && clash.id !== id) return { ok: false, note: '已经有一条一模一样的记忆了' };
      this.#byKey.delete(oldKey);
      this.#byKey.set(nextKey, next);
    }
    rec.text = clean;
    rec.kind = nextKind;
    rec.sensitivity = isSensitive(clean) ? 'local' : rec.sensitivity === 'local' ? 'normal' : rec.sensitivity;
    this.#persist();
    return { ok: true, entry: rec };
  }

  /**
   * 网页用的列表：可按会话 / 关键词筛。
   *
   * `scope` 为空表示"全部"（管理页面用）。模型召回**不走这里**，走 `recall`，
   * 那条路径强制隔离，不能由调用方放宽。
   */
  list({ scope = '', q = '', kind = '', limit = 200, offset = 0 } = {}) {
    const needle = String(q ?? '').trim().toLowerCase();
    const wantScope = String(scope ?? '');
    const wantKind = String(kind ?? '');
    const rows = this.#entries
      .filter((e) => (wantScope ? e.scope === wantScope : true))
      .filter((e) => (wantKind ? e.kind === wantKind : true))
      .filter((e) => {
        if (!needle) return true;
        return `${e.text} ${e.actor?.name ?? ''} ${e.actor?.openid ?? ''}`.toLowerCase().includes(needle);
      })
      .sort((a, b) => b.ts - a.ts);
    const start = Math.max(0, Number(offset) || 0);
    const take = Math.max(1, Math.min(1000, Number(limit) || 200));
    return {
      total: rows.length,
      entries: rows.slice(start, start + take).map((e) => ({
        id: e.id,
        kind: e.kind,
        text: e.text,
        scope: e.scope,
        actor: e.actor,
        ts: e.ts,
        hits: e.hits,
      })),
    };
  }

  /** 每个会话各有多少条（网页左栏/记忆分组用）。 */
  scopeCounts() {
    const out = {};
    for (const e of this.#entries) out[e.scope || ''] = (out[e.scope || ''] ?? 0) + 1;
    return out;
  }

  /**
   * 超上限时先丢「最久没被命中、最老」的普通记忆；敏感记忆与 persona 尽量留。
   *
   * 两级上限：`perScopeLimit` 先按**会话**裁（一个吵闹的群不会把别的群的记忆挤掉），
   * 再按全局 `limit` 裁。这正对应"每个群的记忆是单独的"——隔离不只是看不见，
   * 连淘汰也互不影响。
   */
  #evict(scope = '') {
    if (this.perScopeLimit > 0 && scope) {
      const inScope = this.#entries.filter(
        (e) => e.scope === scope && e.kind !== 'persona' && e.sensitivity !== 'local',
      );
      const over = inScope.length - this.perScopeLimit;
      if (over > 0) {
        this.#drop(
          inScope
            .sort((a, b) => a.hits - b.hits || a.ts - b.ts)
            .slice(0, over)
            .map((e) => e.id),
        );
      }
    }
    if (this.#entries.length <= this.limit) return;
    const victims = this.#entries
      .map((e, i) => ({ e, i }))
      .filter(({ e }) => e.kind !== 'persona' && e.sensitivity !== 'local')
      .sort((a, b) => a.e.hits - b.e.hits || a.e.ts - b.e.ts);
    this.#drop(victims.slice(0, this.#entries.length - this.limit).map(({ e }) => e.id));
  }

  #drop(ids) {
    const drop = new Set(ids);
    if (!drop.size) return;
    this.#entries = this.#entries.filter((e) => !drop.has(e.id));
    this.#byKey.clear();
    for (const e of this.#entries) this.#byKey.set(dedupeKey(e), e);
  }

  /**
   * 召回：给当前这段话找相关记忆。
   *
   * **按会话硬隔离**：只返回本会话（`scope`）的条目，外加 `scope=''` 的全局条目和
   * persona（关于自己的设定）。别的群的聊天记忆一条都不会进来——这是"1 群不知道
   * 2 群聊了什么"的落点。人物档案不在这里，它是全局的，由调用方单独注入。
   *
   * 打分=关键词重叠（主）+ 同人加权 + 新鲜度（次）。
   */
  recall({ query = '', scope = '', actorOpenid = '', limit = 24, excludeKinds = [], newest = false } = {}) {
    const tokens = new Set(tokenize(query));
    const skip = new Set((excludeKinds ?? []).map(String));
    const now = Date.now();
    const scored = [];
    for (const e of this.#entries) {
      // 隔离：别的群的记忆直接不看（persona 是全局设定，例外）
      if (e.scope && e.scope !== scope && e.kind !== 'persona') continue;
      // 敏感记忆只在它自己的 scope 里可见（空 scope 的敏感记忆只在本会话可见）
      if (e.sensitivity === 'local' && e.scope !== scope) continue;
      /**
       * **种类排除必须发生在打分阶段**（2026-11-03 真机 bug 的修法）。
       *
       * 以前调用方拿到 `limit` 条之后再剔除 `event`：而一个活跃群的流水几百条、
       * 还每轮都刷新（同人加权 + 新鲜度），`recallLimit: 14` 的名额被流水占满，
       * 过滤后一条不剩。实测 14 条全是 event，`fact`/`pref`/`persona` 全部被挤掉，
       * 用户看到的是"每轮只带一条、要好几轮才发完"，最冷门的 `pref` 永远不出现。
       * 被排除的种类**根本不进候选池**，也就不占名额。
       */
      if (skip.has(String(e.kind ?? ''))) continue;
      let score = 0;
      if (tokens.size && e.text) {
        let hit = 0;
        for (const t of tokenize(e.text)) if (tokens.has(t)) hit += 1;
        score += hit * 1.0;
      }
      if (e.scope && e.scope === scope) score += 1.5;
      if (actorOpenid && e.actor?.openid === actorOpenid) score += 1.2;
      if (e.kind === 'persona') score += 0.8;
      score += Math.min(1, e.hits * 0.1);
      // 新鲜度：30 天半衰
      const ageDays = (now - e.ts) / 86_400_000;
      score += 0.6 * Math.exp(-ageDays / 30);
      if (score > 0) scored.push({ e, score });
    }
    if (newest) {
      /**
       * **最新的优先**（用户 2026-11-03 要求："召回候选数要最新的优先，老的后发"）。
       *
       * 按分数排的话，新记的事实要先"赢过"老条目才排得进配额——
       * 而用户要的是"新的覆盖老的"：配额有限时先给最近的，自然就压住了旧的。
       * `ts` 相同（同一批写入的几条）再按 id 兜底，保证顺序稳定，
       * 否则同一毫秒写的几条每轮顺序会变，模型看到的记忆顺序随机。
       */
      scored.sort(
        (a, b) => (Number(b.e.ts) || 0) - (Number(a.e.ts) || 0) || String(b.e.id ?? '').localeCompare(String(a.e.id ?? '')),
      );
    } else {
      scored.sort((a, b) => b.score - a.score);
    }
    const picked = scored.slice(0, limit).map((s) => s.e);
    for (const e of picked) e.hits += 1;
    return picked;
  }

  // ---- 人物档案 ----

  touchPerson(openid, { name = '', groupOpenid = '', role = '', bot = false } = {}) {
    if (!openid) return null;
    let p = this.#people.get(openid);
    if (!p) {
      p = { openid, names: [], facts: [], note: '', role: '', roles: {}, count: 0, lastSeen: 0, groups: [], bot: false };
      this.#people.set(openid, p);
    }
    /**
     * 官方机器人（群管家 / QQ 小冰这类，`author.bot === true`，用户 m00136）。
     *
     * 只打标记，**不建"人"的档案**：`bot` 一旦为 true 就永久保留（平台不会
     * 把机器人改回真人），人物行会渲染成 `（openid｜机器人）`，模型据此知道
     * 这句话不是真人说的。档案本体（名字/事实）照旧能存，方便看历史。
     */
    if (bot) p.bot = true;
    /**
     * 群内身份（群主/管理员/群员）：官方只在消息里给 member_role，拿不到就留空。
     *
     * **按群存**：`roles[groupOpenid] = role`。同一个人在 A 群是群主、B 群是成员时，
     * 两边各记各的，下次在哪个群说话就刷新哪个群的那一条。
     * `p.role` 只作为"最近一次"的兼容字段保留，不再参与展示。
     */
    if (groupOpenid && role) {
      if (!p.roles || typeof p.roles !== 'object') p.roles = {};
      p.roles[String(groupOpenid)] = String(role);
      // 群太多时只留最近的 30 个（Map 语义上够用；再多也没人看）
      const keys = Object.keys(p.roles);
      if (keys.length > 30) delete p.roles[keys[0]];
    }
    if (role) p.role = String(role);
    // 伪名（`…AEB3`）**不入库**：存了就会盖住真名，等于白瞎一个真名字
    if (name && !isAutoName(name) && !p.names.includes(name)) {
      p.names.push(name);
      if (p.names.length > 5) p.names.shift();
    }
    p.count += 1;
    p.lastSeen = Date.now();
    if (groupOpenid && !p.groups.includes(groupOpenid)) {
      p.groups.push(groupOpenid);
      if (p.groups.length > 20) p.groups.shift();
    }
    this.#persist();
    return p;
  }

  getPerson(openid) {
    return this.#people.get(openid) ?? null;
  }

  /**
   * 加一条人物事实。
   *
   * **不涨 count**：这条可能来自 `qq_remember` 或网页编辑，不是"他说了一句话"。
   * 早先复用了 touchPerson，结果人物活跃度虚高。
   */
  addPersonFact(openid, fact) {
    if (!openid) return false;
    const clean = normalizeText(fact);
    if (!clean) return false;
    let p = this.#people.get(openid);
    if (!p) {
      p = { openid, names: [], facts: [], note: '', role: '', count: 0, lastSeen: 0, groups: [], bot: false };
      this.#people.set(openid, p);
    }
    if (p.facts.includes(clean)) return false;
    /**
     * 近义判重（用户 m13425）：模型自己记过一次、摘要又抽了一条意思一样的，
     * 人物档案里就会出现两条几乎相同的话。意思一样就只算"又提到一次",
     * 不新增一条（`hits` 不在人物事实上，所以这里只是不写）。
     */
    const twinAt = p.facts.findIndex((f) => isNearDuplicate(f, clean));
    if (twinAt >= 0) {
      // 新说法更全就补全旧的（"住杭州"→"住在杭州"）
      const old = p.facts[twinAt];
      const oldSk = skeleton(old);
      const newSk = skeleton(clean);
      if (
        newSk.length > oldSk.length &&
        newSk.length - oldSk.length <= 8 &&
        isSubsequence(oldSk, newSk) &&
        [...extraChars(oldSk, newSk)].every((ch) => STOP_CHARS.has(ch))
      ) {
        p.facts[twinAt] = clean;
        this.#persist();
      }
      return false;
    }
    if (Array.isArray(p.cold)) {
      const back = p.cold.findIndex((f) => isNearDuplicate(f, clean));
      if (back >= 0) {
        // 冷存档里的旧事又被提起来了：从冷区捞回活跃区（不新增一条）
        const [old] = p.cold.splice(back, 1);
        p.facts.push(old);
        this.#persist();
        return false;
      }
    }
    p.facts.push(clean);
    /**
     * 超出上限：最老的那条**转进 cold**，不直接丢。
     * `cold` 不注入进上下文，只在网页人物档案里能看到。
     */
    if (p.facts.length > this.maxFactsPerPerson) {
      const spill = p.facts.shift();
      if (spill) {
        p.cold = Array.isArray(p.cold) ? p.cold : [];
        if (!p.cold.includes(spill)) p.cold.push(spill);
        // 冷存档也要有上限，但给得很宽
        while (p.cold.length > this.maxFactsPerPerson * 5) p.cold.shift();
      }
    }
    this.#persist();
    return true;
  }

  removePersonFact(openid, fact) {
    const p = this.#people.get(openid);
    if (!p) return false;
    const i = p.facts.indexOf(String(fact));
    if (i < 0) return false;
    p.facts.splice(i, 1);
    this.#persist();
    return true;
  }

  /** 人物备注（网页里编辑）：跨群共享的一段"这个人大概是什么样"。 */
  notePerson(openid, note) {
    const p = this.#people.get(openid);
    if (!p) return false;
    p.note = normalizeText(note).slice(0, 300);
    this.#persist();
    return true;
  }

  removePerson(openid) {
    if (!this.#people.delete(openid)) return false;
    this.#persist();
    return true;
  }

  /** 一批人的档案（当前这批消息的发言人）。全局共享，与群无关。 */
  profilesOf(openids) {
    const out = [];
    const seen = new Set();
    for (const raw of openids ?? []) {
      const id = String(raw ?? '');
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const p = this.#people.get(id);
      if (p) out.push(p);
    }
    return out;
  }

  /** 网页的人物列表。 */
  people({ q = '', limit = 500 } = {}) {
    const needle = String(q ?? '').trim().toLowerCase();
    const rows = [...this.#people.values()]
      .filter((p) => {
        if (!needle) return true;
        return `${p.names?.join(' ') ?? ''} ${p.openid} ${p.note ?? ''} ${(p.facts ?? []).join(' ')}`
          .toLowerCase()
          .includes(needle);
      })
      .sort((a, b) => b.count - a.count || b.lastSeen - a.lastSeen)
      .slice(0, Math.max(1, Math.min(2000, Number(limit) || 500)));
    return rows.map((p) => ({
      openid: p.openid,
      names: p.names ?? [],
      role: p.role ?? '',
      roles: p.roles ?? {},
      note: p.note ?? '',
      facts: p.facts ?? [],
      count: p.count ?? 0,
      lastSeen: p.lastSeen ?? 0,
      groups: p.groups ?? [],
    }));
  }

  /** 本群最活跃的几个人（给 prompt 用）。 */
  rosterFor(groupOpenid, limit = 30) {
    const list = [...this.#people.values()].filter((p) => !groupOpenid || p.groups.includes(groupOpenid));
    list.sort((a, b) => b.count - a.count || b.lastSeen - a.lastSeen);
    return list.slice(0, limit);
  }

  // ---- 群档案 ----

  touchGroup(openid, patch = {}) {
    if (!openid) return null;
    let g = this.#groups.get(openid);
    if (!g) {
      g = { openid, name: '', culture: '', notice: '', activeMembers: [], lastSeen: 0, count: 0 };
      this.#groups.set(openid, g);
    }
    Object.assign(g, patch);
    g.lastSeen = Date.now();
    g.count += 1;
    this.#persist();
    return g;
  }

  getGroup(openid) {
    return this.#groups.get(openid) ?? null;
  }

  /**
   * 群档案（模型用 `qq_group` 写、后台也能改）。
   *
   * 和 `touchGroup()` 的区别：**不碰 count / lastSeen**——写一次人设不该让
   * 「这个群聊过多少次」跟着涨。空串表示"清掉这一项"。
   */
  updateGroup(openid, patch = {}) {
    const id = String(openid ?? '').trim();
    if (!id) return { ok: false, note: '没有群 openid' };
    let g = this.#groups.get(id);
    if (!g) {
      g = { openid: id, name: '', culture: '', notice: '', activeMembers: [], lastSeen: 0, count: 0 };
      this.#groups.set(id, g);
    }
    const limits = { name: 60, culture: 300, notice: 500 };
    let changed = false;
    for (const k of Object.keys(limits)) {
      if (patch[k] === undefined) continue;
      const next = normalizeText(patch[k]).slice(0, limits[k]);
      if (next === String(g[k] ?? '')) continue;
      g[k] = next;
      changed = true;
    }
    if (Array.isArray(patch.activeMembers)) {
      const next = [...new Set(patch.activeMembers.map((x) => String(x ?? '').trim()).filter(Boolean))].slice(0, 50);
      if (next.join('\u0000') !== (g.activeMembers ?? []).join('\u0000')) {
        g.activeMembers = next;
        changed = true;
      }
    }
    if (changed) this.#persist();
    return { ok: true, group: g, changed };
  }

  /** 后台的群档案列表（按活跃度排）。 */
  groups({ q = '', limit = 500 } = {}) {
    const needle = String(q ?? '').trim().toLowerCase();
    const rows = [...this.#groups.values()]
      .filter((g) => {
        if (!needle) return true;
        return `${g.openid} ${g.name ?? ''} ${g.culture ?? ''} ${g.notice ?? ''}`.toLowerCase().includes(needle);
      })
      .sort((a, b) => (b.count ?? 0) - (a.count ?? 0) || (b.lastSeen ?? 0) - (a.lastSeen ?? 0))
      .slice(0, Math.max(1, Math.min(2000, Number(limit) || 500)));
    return rows.map((g) => ({
      openid: g.openid,
      name: g.name ?? '',
      culture: g.culture ?? '',
      notice: g.notice ?? '',
      activeMembers: g.activeMembers ?? [],
      count: g.count ?? 0,
      lastSeen: g.lastSeen ?? 0,
    }));
  }

  /** 只删群档案，不动这个群的记忆（记忆按 scope 存，清起来容易误伤）。 */
  removeGroup(openid) {
    return this.#groups.delete(String(openid ?? ''));
  }

  #persist() {
    this.#store.save(() => ({
      version: 1,
      entries: this.#entries,
      people: [...this.#people.values()],
      groups: [...this.#groups.values()],
    }));
  }

  flush() {
    this.#persist();
    this.#store.flush();
  }

  dispose() {
    this.flush();
    this.#store.dispose();
  }
}
