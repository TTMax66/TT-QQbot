/**
 * 定时唤醒 / 定时发送。
 *
 * 用户原话：「6 点叫我起床」→ 模型建一个 6 点的提醒，到点唤醒它自己来处理。
 * 所以有两种：
 *   · `wake` —— 到点**叫醒模型**，由它决定说什么（群里刚好有新消息就一起交给它）；
 *   · `send` —— 到点**直接发**事先写好的话，不花一次模型调用。
 *
 * 几条硬规矩（都是用户明说的）：
 *   · 一次性：触发后就失效，不做每天/重复；
 *   · 只能设未来时间；
 *   · 每人最多 `maxPerOwner` 条（默认 3）；
 *   · 唤醒可以**提前** `advanceSec` 秒触发——模型要想、要发，正好卡点反而会迟到；
 *   · 时间接近的唤醒**合并**成一次（别让模型一分钟被叫三次）。
 *
 * 存盘是一个 JSON 数组，重启后照常恢复；`at` 存绝对毫秒时间戳。
 *
 * **记录不删**：触发过、取消过的条目都留在表里，只是 `status` 变了
 * （`pending` / `fired` / `deleted`）。用户要在网页上看到"这条干过什么"，
 * 而且模型删掉的东西也得留痕。表只在历史太长时清掉最老的已结束记录。
 */
import fs from 'node:fs';
import path from 'node:path';

const KINDS = new Set(['wake', 'send']);

/** 群聊 key 才谈得上 @ 和 Markdown（私聊平台不支持）。 */
function isGroupKey(key) {
  return String(key ?? '').startsWith('group:');
}

/** openid 的形状（和 qq_reply 的 at 参数同一套校验）。 */
function isOpenid(v) {
  return /^[0-9A-Za-z_-]{2,}$/.test(String(v ?? ''));
}

/**
 * 把 `markdown` / `mention` 收敛成唯一合法形态。
 *
 * 只有 **`send` + 群聊** 这两项才有意义：
 *   · `wake` 是"到点叫醒模型"，发什么由模型临场决定，这里存了也用不上；
 *   · 私聊不支持 Markdown，也没有「@ 某人」这回事。
 *
 * 不合法的一律落成 `false` / 空串，**不报错**——老数据、模型乱填都不该让任务建不出来。
 */
function normalizeSendOptions({ key, kind, markdown, mention }) {
  const ok = String(kind) === 'send' && isGroupKey(key);
  if (!ok) return { markdown: false, mention: '' };
  return {
    markdown: markdown === true,
    mention: isOpenid(mention) ? String(mention) : '',
  };
}

/**
 * 一条任务现在是什么状态。
 *
 * 用**时间戳字段**推导，而不是单独存一个 `status` 字符串：
 * 老数据只有 `firedAt`（那时触发就删，所以实际上没有历史），新数据都带字段，
 * 不需要迁移，也不会出现"status 和 firedAt 打架"。
 */
export function statusOf(item) {
  if (!item) return '';
  if (Number(item.deletedAt) > 0) return 'deleted';
  if (Number(item.firedAt) > 0) return 'fired';
  return 'pending';
}

/** 状态的人话（网页徽章、模型回执共用，免得两处措辞不一样）。 */
export function statusLabel(item) {
  const st = statusOf(item);
  if (st === 'deleted') return '已删除';
  if (st === 'fired') return item?.kind === 'send' ? '已发送' : '已触发';
  return item?.kind === 'send' ? '待发送' : '待触发';
}

/** 短 id：模型要能念出来、删得掉，所以只用小写字母+数字。 */
let seq = 0;
function nextId() {
  seq += 1;
  return `r${seq.toString(36)}${Date.now().toString(36).slice(-3)}`;
}

/**
 * 把模型给的时间解析成毫秒时间戳。
 *
 * 支持三种写法（都按**本机时区**理解）：
 *   · `"2026-10-31 06:00"` / `"2026-10-31T06:00:00"` —— 绝对时间；
 *   · `"06:00"` / `"6:00"` —— 今天这个点，已经过了就顺延到明天；
 *   · `"+600"` / `"600"` —— 从现在起多少**秒**后。
 *
 * @returns {{ok:true, at:number} | {ok:false, note:string}}
 */
/** 时/分/秒是否在合法范围（`setHours(25,99)` 会悄悄滚到第二天，不能让它蒙混过去）。 */
function inRange(h, mi, s) {
  const hh = Number(h);
  const mm = Number(mi);
  const ss = Number(s ?? 0);
  return hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59 && ss >= 0 && ss <= 59;
}

/**
 * 年月日是否真实存在。
 *
 * 为什么不能只判 `mo>12 || d>31`：JS 的 `new Date(2026, 1, 30)` **不会报错**，
 * 它会静默滚到 3 月 2 日——于是 `#提醒 2026-02-30 06:00 …` 被排到一个完全不存在的日子上，
 * 用户以为设的是 2 月底。同理 4-31、平年 2-29 都会滚。
 *
 * 做法：先用 `setFullYear` 把日期钉到 2000-01-01（避开闰年/月末干扰），再设年月日，
 * 最后比对三个分量是否**原样**保留 —— 滚动了就说明这日子不存在。
 *
 * @returns {{ok:true,y:number,m:number,d:number} | {ok:false,note:string}}
 */
function validYmd(y, mo, d) {
  const yy = Number(y);
  const mm = Number(mo);
  const dd = Number(d);
  if (!Number.isInteger(yy) || !Number.isInteger(mm) || !Number.isInteger(dd)) {
    return { ok: false, note: `日期认不出来：${y}-${mo}-${d}` };
  }
  if (yy < 1970 || yy > 2200) return { ok: false, note: `年份超出范围：${yy}` };
  if (mm < 1 || mm > 12) return { ok: false, note: `月份超出范围：${mm}（要 1~12）` };
  if (dd < 1 || dd > 31) return { ok: false, note: `日期超出范围：${dd}（要 1~31）` };
  const probe = new Date(2000, 0, 1, 0, 0, 0, 0);
  probe.setFullYear(yy, mm - 1, dd);
  if (probe.getFullYear() !== yy || probe.getMonth() !== mm - 1 || probe.getDate() !== dd) {
    return { ok: false, note: `日期不存在：${yy} 年 ${mm} 月 ${dd} 日` };
  }
  return { ok: true, y: yy, m: mm, d: dd };
}

export function parseWhen(input, now = Date.now()) {
  const raw = String(input ?? '').trim();
  if (!raw) return { ok: false, note: '缺少时间' };

  // 相对秒数
  const rel = /^\+?(\d{1,6})$/.exec(raw);
  if (rel) {
    const sec = Number(rel[1]);
    if (!Number.isFinite(sec) || sec <= 0) return { ok: false, note: '相对时间要写正数秒，比如 +600' };
    return { ok: true, at: now + sec * 1000 };
  }

  // 绝对：YYYY-MM-DD HH:MM[:SS]
  const abs = /^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(raw);
  if (abs) {
    const [, y, mo, d, h, mi, s] = abs;
    if (!inRange(h, mi, s)) return { ok: false, note: `时间超出范围：${raw}` };
    const ymd = validYmd(y, mo, d);
    if (!ymd.ok) return { ok: false, note: ymd.note };
    const at = new Date(Number(y), Number(mo) - 1, Number(d), Number(h), Number(mi), Number(s ?? 0)).getTime();
    if (!Number.isFinite(at)) return { ok: false, note: `时间认不出来：${raw}` };
    return { ok: true, at };
  }

  // 只有时分：今天，过了就明天
  const hm = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(raw);
  if (hm) {
    const [, h, mi, s] = hm;
    if (!inRange(h, mi, s)) return { ok: false, note: `时间超出范围：${raw}` };
    const d = new Date(now);
    d.setHours(Number(h), Number(mi), Number(s ?? 0), 0);
    let at = d.getTime();
    if (at <= now + 5000) at += 24 * 3600_000;
    return { ok: true, at };
  }

  return { ok: false, note: `时间格式不对：${raw}（用 "2026-10-31 06:00"、"06:00" 或 "+600"）` };
}

/**
 * 解析一个「时刻」（**解释成过去**，不像 `parseWhen` 那样往将来推）。
 *
 * 用在「这之前的聊天不要摘要」这种场景：用户填 `2026-11-02 04:00`，
 * 意思是「04:00 之前的不要」。只填 `04:00` 时选**今天的** 04:00
 * （即使已经过了）——因为用户说的就是「刚刚之前那一点」。
 *
 * @returns {number} 毫秒时间戳；认不出来就返回 0（调用方当「不限制」）
 */
export function parseClock(input, now = Date.now()) {
  const raw = String(input ?? '').trim();
  if (!raw) return 0;
  const pad = (n) => String(Number(n)).padStart(2, '0');
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(raw);
  if (m) {
    const ymd = validYmd(m[1], m[2], m[3]);
    if (!ymd.ok || !inRange(m[4], m[5], m[6])) return 0;
    const at = new Date(
      Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] ?? 0),
    ).getTime();
    return Number.isFinite(at) ? at : 0;
  }
  m = /^(\d{1,2})-(\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(raw);
  if (m) {
    const d = new Date(now);
    const ymd = validYmd(d.getFullYear(), m[1], m[2]);
    if (!ymd.ok || !inRange(m[3], m[4], m[5])) return 0;
    const at = new Date(
      d.getFullYear(), Number(m[1]) - 1, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5] ?? 0),
    ).getTime();
    return Number.isFinite(at) ? at : 0;
  }
  m = /^(\d{1,2}):(\d{2})(?::(\d{2}))?$/.exec(raw);
  if (m) {
    if (!inRange(m[1], m[2], m[3])) return 0;
    const d = new Date(now);
    const at = new Date(d.getFullYear(), d.getMonth(), d.getDate(), Number(m[1]), Number(m[2]), Number(m[3] ?? 0)).getTime();
    return Number.isFinite(at) ? at : 0;
  }
  void pad;
  return 0;
}

/** `HH:MM:SS`，给提示词和网页用。 */
export function clockOf(ts) {
  const d = new Date(Number(ts) || Date.now());
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}:${String(
    d.getSeconds(),
  ).padStart(2, '0')}`;
}

/** `10-31 06:00`，列表里看日期用。 */
export function stampOf(ts) {
  const d = new Date(Number(ts) || Date.now());
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${clockOf(ts).slice(0, 5)}`;
}

export class ReminderStore {
  constructor({ file = '', maxPerOwner = 3, maxHistory = 200, log = () => {} } = {}) {
    this.file = file;
    this.maxPerOwner = Math.max(1, Math.floor(Number(maxPerOwner) || 3));
    /** 已结束的记录最多留这么多（全局）。再多就删最老的——留痕有意义，但不是无底洞。 */
    this.maxHistory = Math.max(20, Math.floor(Number(maxHistory) || 200));
    this.log = log;
    /**
     * @type {Array<{id:string,key:string,owner:string,at:number,kind:string,text:string,
     *   created:number,firedAt:number,markdown:boolean,mention:string}>}
     */
    this.items = [];
    this.load();
  }

  load() {
    this.items = [];
    if (!this.file) return;
    let raw = null;
    try {
      if (!fs.existsSync(this.file)) return;
      raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
    } catch (err) {
      this.log(`定时任务读不出来（当作空）：${err?.message ?? err}`);
      return;
    }
    const rows = Array.isArray(raw) ? raw : Array.isArray(raw?.items) ? raw.items : [];
    for (const r of rows) {
      const at = Number(r?.at) || 0;
      if (!r?.key || !at || !KINDS.has(String(r.kind))) continue;
      // 已触发 / 已删除的**也恢复**：它们是历史记录，网页要显示
      const opts = normalizeSendOptions({
        key: r.key,
        kind: r.kind,
        markdown: r.markdown === true,
        mention: r.mention,
      });
      this.items.push({
        id: String(r.id || nextId()),
        key: String(r.key),
        owner: String(r.owner ?? ''),
        at,
        kind: String(r.kind),
        text: String(r.text ?? '').slice(0, 500),
        created: Number(r.created) || Date.now(),
        firedAt: Number(r.firedAt) || 0,
        deletedAt: Number(r.deletedAt) || 0,
        // 触发时是什么样也留一份：编辑过的任务，历史记录不该显示新时间
        firedText: String(r.firedText ?? ''),
        markdown: opts.markdown,
        mention: opts.mention,
      });
    }
    this.trimHistory();
  }

  /** 历史太长就删最老的**已结束**记录（pending 的一条都不动）。 */
  trimHistory() {
    const ended = this.items.filter((x) => statusOf(x) !== 'pending');
    if (ended.length <= this.maxHistory) return 0;
    const drop = new Set(
      ended
        .slice()
        .sort((a, b) => (a.firedAt || a.deletedAt) - (b.firedAt || b.deletedAt))
        .slice(0, ended.length - this.maxHistory)
        .map((x) => x.id),
    );
    this.items = this.items.filter((x) => !drop.has(x.id));
    return drop.size;
  }

  persist() {
    if (!this.file) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify({ items: this.items }, null, 1), 'utf8');
    } catch (err) {
      this.log(`定时任务写盘失败：${err?.message ?? err}`);
    }
  }

  /**
   * 列出来。
   *
   * 排序按"人看"来：**待触发的在前**（时间近的先），已结束的在后（最近结束的先）。
   * 这样网页上不用滑到底才发现有个还在等着的任务。
   *
   * @param {string} key  空 = 全部会话
   * @param {{only?:'pending'|'fired'|'deleted'}} [opts]
   */
  list(key = '', { only = '' } = {}) {
    let rows = key ? this.items.filter((x) => x.key === key) : this.items;
    if (only) rows = rows.filter((x) => statusOf(x) === only);
    return rows.slice().sort((a, b) => {
      const sa = statusOf(a);
      const sb = statusOf(b);
      if (sa === 'pending' && sb !== 'pending') return -1;
      if (sa !== 'pending' && sb === 'pending') return 1;
      if (sa === 'pending') return a.at - b.at;
      return (b.firedAt || b.deletedAt) - (a.firedAt || a.deletedAt);
    });
  }

  countByOwner(owner) {
    // **只算还没触发的**：触发过 / 删掉的不占名额，否则设满 3 条就永远建不了新的
    return this.items.filter((x) => x.owner === owner && statusOf(x) === 'pending').length;
  }

  /**
   * 新建一条。
   *
   * 校验都放在这里（时间、条数、正文），错误信息直接给模型看——它读得懂，
   * 下次就会自己改对（比如"时间已经过去了"）。
   */
  add({ key, owner = '', at, kind = 'wake', text = '', markdown = false, mention = '', now = Date.now() }) {
    if (!key) return { ok: false, note: '缺少会话 key' };
    const k = String(kind);
    if (!KINDS.has(k)) return { ok: false, note: `kind 只能是 wake（叫醒我）或 send（直接发），收到 ${kind}` };
    const when = Number(at) || 0;
    if (!when) return { ok: false, note: '缺少时间' };
    // 至少留 1 秒：太近的任务建完就立刻触发，没有意义
    const bad = this.#checkWhen(when, now);
    if (bad) return { ok: false, note: bad };
    const body = String(text ?? '').trim().slice(0, 500);
    if (!body) return { ok: false, note: '缺少内容' };
    if (owner && this.countByOwner(owner) >= this.maxPerOwner) {
      return {
        ok: false,
        note: `你最多同时设 ${this.maxPerOwner} 条定时任务（现在已满）。先删一条（qq_remind{action:"list"} 看 id）再建。`,
      };
    }
    const opts = normalizeSendOptions({ key, kind: k, markdown, mention });
    const item = {
      id: nextId(),
      key: String(key),
      owner: String(owner),
      at: when,
      kind: k,
      text: body,
      created: now,
      firedAt: 0,
      markdown: opts.markdown,
      mention: opts.mention,
    };
    this.items.push(item);
    this.persist();
    return { ok: true, item };
  }

  get(id) {
    return this.items.find((x) => x.id === String(id ?? '')) ?? null;
  }

  /**
   * 取消一条。
   *
   * **不删记录**，只写 `deletedAt`——网页上会显示成红色的「已删除」，
   * 谁建的、什么时候、原来说了什么都能查。
   *
   * `by` 记来源（`model` / `web`），排查时能分清是模型取消的还是人点的。
   * 给了 owner 就只允许删自己的（模型不能删别人建的）。
   */
  remove(id, { owner = '', by = 'model', now = Date.now() } = {}) {
    const item = this.get(id);
    if (!item) return { ok: false, note: `没有这个定时任务：${id}` };
    if (owner && item.owner && item.owner !== owner) {
      return { ok: false, note: '这条不是你建的，不能删（让对方自己取消）' };
    }
    const st = statusOf(item);
    if (st === 'deleted') return { ok: false, note: `这条已经取消过了（${stampOf(item.deletedAt)}）` };
    if (st === 'fired') return { ok: false, note: '这条已经触发过了，撤不回来（记录还在）' };
    item.deletedAt = now;
    item.deletedBy = String(by || 'model');
    this.trimHistory();
    this.persist();
    return { ok: true, item };
  }

  /**
   * 改一条（网页用，模型不给这个能力——改时间不如重建一条清楚）。
   *
   * 只允许改**还没触发**的：已经触发/删除的改了没意义，还会让历史失真。
   */
  update(id, patch = {}, { owner = '', now = Date.now() } = {}) {
    const item = this.get(id);
    if (!item) return { ok: false, note: `没有这个定时任务：${id}` };
    if (statusOf(item) !== 'pending') {
      return { ok: false, note: '这条已经触发或已取消，改不了了（记录还在）' };
    }
    if (owner && item.owner && item.owner !== owner) {
      return { ok: false, note: '这条不是你建的，不能改' };
    }
    const next = { ...item };

    if (patch.at !== undefined) {
      const when = Number(patch.at) || 0;
      const bad = this.#checkWhen(when, now);
      if (bad) return { ok: false, note: bad };
      next.at = when;
    }
    if (patch.kind !== undefined) {
      const k = String(patch.kind);
      if (!KINDS.has(k)) return { ok: false, note: `kind 只能是 wake 或 send，收到 ${patch.kind}` };
      next.kind = k;
    }
    if (patch.text !== undefined) {
      const body = String(patch.text ?? '').trim().slice(0, 500);
      if (!body) return { ok: false, note: '内容不能为空' };
      next.text = body;
    }
    /**
     * `markdown` / `mention` **每次都重算**，不是"patch 里没给就保留"。
     *
     * 因为改了 `kind`（send→wake）或换了会话（群→私聊）之后，旧的 md/@ 必须失效；
     * 只在 patch 里有时才更新，会留下"wake 却带着 @ 人"的脏数据。
     */
    const mdWanted = patch.markdown !== undefined ? patch.markdown === true : next.markdown === true;
    const mentionWanted = patch.mention !== undefined ? String(patch.mention) : next.mention;
    const opts = normalizeSendOptions({
      key: next.key,
      kind: next.kind,
      markdown: mdWanted,
      mention: mentionWanted,
    });
    next.markdown = opts.markdown;
    next.mention = opts.mention;
    next.editedAt = now;

    Object.assign(item, next);
    this.persist();
    return { ok: true, item };
  }

  /** 时间校验（add / update 共用）。返回 null = 通过。 */
  #checkWhen(when, now = Date.now()) {
    if (!when) return '缺少时间';
    if (when <= now + 1000) return '这个时间太近了（至少 2 秒后）。要设更远的未来时间。';
    if (when - now > 30 * 24 * 3600_000) return '最多只能设 30 天以内';
    return null;
  }

  /**
   * 到点该处理的任务。
   *
   * @param {number} now
   * @param {{advanceSec?:number, mergeSec?:number}} opts
   *        `advanceSec` 只对 wake 生效（模型要想、要发，卡点会迟到）；
   *        `mergeSec` 把"时间挨得很近"的唤醒并到同一批里。
   */
  due(now = Date.now(), { advanceSec = 0, mergeSec = 0 } = {}) {
    const adv = Math.max(0, Number(advanceSec) || 0) * 1000;
    const merge = Math.max(0, Number(mergeSec) || 0) * 1000;
    const dueNow = this.items.filter(
      (x) => statusOf(x) === 'pending' && x.at - (x.kind === 'wake' ? adv : 0) <= now,
    );
    if (!dueNow.length) return [];

    const taken = new Set();
    const out = [];
    for (const item of dueNow) {
      if (taken.has(item.id)) continue;
      taken.add(item.id);
      /**
       * 合并：这一条触发时，把**同一会话、且马上也要到点**（`merge` 秒内）的唤醒
       * 一起拉进来。否则"6:00 和 6:00:20 两条提醒"会连着把模型叫两次。
       */
      if (item.kind === 'wake' && merge > 0) {
        for (const other of this.items) {
          if (taken.has(other.id)) continue;
          if (statusOf(other) !== 'pending') continue;
          if (other.kind !== 'wake' || other.key !== item.key) continue;
          const otherDue = other.at - adv;
          if (otherDue > now + merge) continue; // 还太远，别提前叫
          taken.add(other.id);
          item.mergeIds = [...(item.mergeIds ?? []), other.id];
          item.mergedTexts = [...(item.mergedTexts ?? []), other];
        }
      }
      out.push(item);
    }
    return out;
  }

  /**
   * 标记已触发（**不删**）。
   *
   * 一次性任务触发后就失效（`statusOf` 变成 `fired`，`due()` 不会再选中它），
   * 但记录留在表里，网页上能看到灰色的「已触发 / 已发送」。
   * `firedText` 存触发时的正文——之后就算有人改了原条目，历史也不会变。
   */
  markFired(ids, { now = Date.now() } = {}) {
    const set = new Set((Array.isArray(ids) ? ids : [ids]).filter(Boolean));
    if (!set.size) return 0;
    let n = 0;
    for (const item of this.items) {
      if (!set.has(item.id) || statusOf(item) !== 'pending') continue;
      item.firedAt = now;
      item.firedText = item.text;
      n += 1;
    }
    if (n) {
      this.trimHistory();
      this.persist();
    }
    return n;
  }

  /** 网页侧：把某会话还在等的任务全部取消（同样是**标记**，不删记录）。 */
  clear(key, { by = 'web', now = Date.now() } = {}) {
    let n = 0;
    for (const item of this.items) {
      if (item.key !== key || statusOf(item) !== 'pending') continue;
      item.deletedAt = now;
      item.deletedBy = String(by);
      n += 1;
    }
    if (n) {
      this.trimHistory();
      this.persist();
    }
    return n;
  }
}
