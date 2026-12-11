/**
 * 对话存档：把**每一条**收发记录落到本地，供网页按会话翻看。
 *
 * 为什么要单独一套（而不是直接用内存里的 `transcripts`）：
 *  · `transcripts` 只留最近 40 条、只在内存里，重启就没了，而且**没交给模型的消息
 *    根本没进去**。用户要的是"我们发过什么、别人发过什么、为什么没理它"都能回看。
 *  · 会话日志一大就不该一个文件装完：这里按 `segmentBytes`（默认 1MB）滚动分段，
 *    网页从最新的一段往回翻，顶端「加载更早」再读上一段。
 *
 * 目录结构：
 *   <root>/group_<openid>/meta.json          会话元信息（条数、最后一句、别名）
 *   <root>/group_<openid>/seg-0001.jsonl     一行一条记录，追加写
 *   <root>/c2c_<openid>/...
 *
 * 记录类型（`t`）：
 *   in     入站消息。带 `raw`（官方原始事件，超过 32KB 截断），`handled` 表示有没有交给模型
 *   out    出站消息。带发送模式（被动/主动）、结果、官方返回的 msg id
 *   sys    系统记录（连上/断开、被拉进群等）
 *   patch  给某条记录补内容（识图结果就是走这里，不改原记录）
 *   mark   给一批记录标"已交给模型 / 没交给模型 + 原因"
 *
 * 为什么补丁是追加而不是重写：JSONL 追加是原子的、便宜的；重写整个分段既慢，
 * 一旦进程崩了还会留下半份文件。网页读取时再合并。
 */

import fs from 'node:fs';
import path from 'node:path';

import { readJson, safeName, writeJsonAtomic } from './storage.js';

/** 单个会话 key 的形状。群 `group:<openid>`，私聊 `c2c:<openid>`。 */
const KEY_RE = /^(group|c2c):[A-Za-z0-9_-]{4,80}$/;
/** 分段文件名。用序号而不是时间：同一毫秒也能排出稳定顺序，翻页游标就是文件名。 */
const SEG_RE = /^seg-(\d{4,})\.jsonl$/;
/** 原始事件最多存这么多字符。一条事件正常 1~3KB，超过基本是异常膨胀。 */
const MAX_RAW = 32 * 1024;

let seq = 0;
function nextId() {
  seq += 1;
  return `a${Date.now().toString(36)}${seq.toString(36)}`;
}

const clip = (v, n = 80) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

/** 原始事件太大就截断成一段 JSON 文本，别让单条记录把分段撑爆。 */
function capRaw(raw) {
  if (!raw || typeof raw !== 'object') return null;
  let json = '';
  try {
    json = JSON.stringify(raw);
  } catch {
    return null;
  }
  if (json.length <= MAX_RAW) return raw;
  return { _truncated: true, bytes: json.length, json: json.slice(0, MAX_RAW) };
}

/**
 * 把补丁合进记录。
 *
 * `ai` 是数组语义（一条消息可能有多张图，每张一份识图结果），其余字段直接覆盖。
 */
function applyPatch(rec, patch) {
  if (!patch || typeof patch !== 'object') return rec;
  for (const [k, v] of Object.entries(patch)) {
    if (k === 'ai') {
      const list = Array.isArray(rec.ai) ? rec.ai.slice() : [];
      const one = Array.isArray(v) ? v : [v];
      for (const item of one) {
        if (!item) continue;
        /**
         * 同一张图重复识图（换了路径/重试）只留最后一次。
         *
         * 这里必须**同时认 `index` 和 `idx`**：`annotateVision()` 写进存档的字段
         * 叫 `idx`，而这段代码以前只比对 `index` —— 两个名字对不上，去重逻辑
         * 等于从来没生效过。真机现象：一条带 3 张图的消息被识图两次之后，
         * `ai` 里躺着 6 行，网页上看着像"同一张图识别出了好几个结果"。
         */
        const slot = item.index ?? item.idx;
        const at = slot === undefined ? -1 : list.findIndex((x) => x && (x.index ?? x.idx) === slot);
        if (at >= 0) list[at] = item;
        else list.push(item);
      }
      rec.ai = list;
    } else {
      rec[k] = v;
    }
  }
  return rec;
}

export class ConversationArchive {
  #root;
  #segmentBytes;
  #meta = new Map();
  /** 记录 id → 所在分段文件。补丁要写回原记录那一段，翻页时才不会丢。 */
  #loc = new Map();

  constructor({ dir = '', segmentBytes = 1024 * 1024, log = () => {} } = {}) {
    this.#root = String(dir ?? '');
    this.#segmentBytes = Math.max(64 * 1024, Number(segmentBytes) || 1024 * 1024);
    this.log = log;
    this.enabled = Boolean(this.#root);
    if (this.enabled) {
      try {
        fs.mkdirSync(this.#root, { recursive: true });
      } catch (err) {
        this.log(`对话存档目录不可用（${this.#root}）：${err?.message ?? err}`);
        this.enabled = false;
      }
    }
  }

  get root() {
    return this.#root;
  }

  get segmentBytes() {
    return this.#segmentBytes;
  }

  /** 会话目录：`group_xxx` / `c2c_xxx`。key 不合法直接拒绝（防目录穿越）。 */
  #dirOf(key) {
    const k = String(key ?? '');
    if (!KEY_RE.test(k)) return '';
    return path.join(this.#root, safeName(k));
  }

  #metaOf(key) {
    let meta = this.#meta.get(key);
    if (meta) return meta;
    meta = readJson(path.join(this.#dirOf(key), 'meta.json'), null) ?? {};
    meta.key = key;
    const [scene, targetId = ''] = key.split(':');
    meta.scene = scene;
    meta.targetId = targetId;
    meta.alias = String(meta.alias ?? '');
    meta.seq = Number(meta.seq) || 0;
    meta.current = String(meta.current ?? '');
    meta.count = Number(meta.count) || 0;
    meta.firstAt = Number(meta.firstAt) || 0;
    meta.lastAt = Number(meta.lastAt) || 0;
    meta.lastText = String(meta.lastText ?? '');
    meta.lastWho = String(meta.lastWho ?? '');
    this.#meta.set(key, meta);
    return meta;
  }

  #saveMeta(key, meta) {
    try {
      writeJsonAtomic(path.join(this.#dirOf(key), 'meta.json'), meta);
    } catch (err) {
      this.log(`写会话元信息失败（${key}）：${err?.message ?? err}`);
    }
  }

  #segments(key) {
    const dir = this.#dirOf(key);
    if (!dir) return [];
    try {
      return fs
        .readdirSync(dir)
        .filter((f) => SEG_RE.test(f))
        .sort();
    } catch {
      return [];
    }
  }

  /** 读一段，返回 [{line, rec}]；坏行跳过（宁少一条，别整页打不开）。 */
  #readSeg(key, file) {
    const full = path.join(this.#dirOf(key), file);
    let text = '';
    try {
      text = fs.readFileSync(full, 'utf8');
    } catch {
      return [];
    }
    const out = [];
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const raw = lines[i].trim();
      if (!raw) continue;
      try {
        const rec = JSON.parse(raw);
        if (rec && typeof rec === 'object') out.push({ line: i, rec });
      } catch {
        /* 半行/坏行：跳过 */
      }
    }
    return out;
  }

  /**
   * 追加一条记录。
   *
   * @returns {object|null} 真正写下去的记录（带 id/ts）；存档关闭或 key 非法时 null
   */
  append(key, rec = {}) {
    if (!this.enabled) return null;
    const dir = this.#dirOf(key);
    if (!dir) {
      this.log(`会话 key 不合法，拒绝存档：${key}`);
      return null;
    }
    try {
      fs.mkdirSync(dir, { recursive: true });
      const meta = this.#metaOf(key);
      const ts = Number(rec.ts) || Date.now();
      let file = meta.current;
      let full = false;
      if (file) {
        try {
          full = fs.statSync(path.join(dir, file)).size >= this.#segmentBytes;
        } catch {
          file = ''; // 文件被删了：重新开一段
        }
      }
      if (!file || full) {
        meta.seq = (Number(meta.seq) || 0) + 1;
        file = `seg-${String(meta.seq).padStart(4, '0')}.jsonl`;
        meta.current = file;
      }
      const out = {
        id: rec.id || nextId(),
        ts,
        ...rec,
      };
      if (out.raw) out.raw = capRaw(out.raw);
      const line = `${JSON.stringify(out)}\n`;
      fs.appendFileSync(path.join(dir, file), line, 'utf8');
      // 顺带记累计字节数：会话列表只用它显示体积，不用每次把每个分段都 stat 一遍
      meta.bytes = (Number(meta.bytes) || 0) + Buffer.byteLength(line);
      this.#loc.set(out.id, file);
      // id → 分段 的索引也要有上限：长期跑下来每条消息都留一个键，只涨不降。
      // 删掉最早的几个不影响读写，只是老记录再也补不了 patch（annotate 会返回 false）。
      if (this.#loc.size > 50_000) {
        let drop = 10_000;
        for (const id of this.#loc.keys()) {
          if (drop <= 0) break;
          this.#loc.delete(id);
          drop -= 1;
        }
      }

      const isMessage = out.t === 'in' || out.t === 'out';
      if (isMessage) {
        meta.count += 1;
        if (!meta.firstAt) meta.firstAt = ts;
        meta.lastAt = Math.max(meta.lastAt, ts);
        if (out.t === 'in') {
          meta.lastText = clip(out.text || (out.attachments?.length ? `[${out.attachments.map((a) => a.kind).join('/')}]` : ''));
          meta.lastWho = clip(out.who || '', 40);
        } else {
          meta.lastText = clip(out.text || (out.kind === 'image' ? '[图片]' : ''));
          meta.lastWho = '机器人';
        }
      }
      this.#saveMeta(key, meta);
      return out;
    } catch (err) {
      this.log(`对话存档失败（${key}）：${err?.message ?? err}`);
      return null;
    }
  }

  /** 找到某条记录所在的分段（补丁要写回那一段）。 */
  #segOf(key, id) {
    const hit = this.#loc.get(id);
    if (hit) return hit;
    const files = this.#segments(key);
    for (let i = files.length - 1; i >= 0; i -= 1) {
      for (const { rec } of this.#readSeg(key, files[i])) {
        if (rec.id === id) {
          this.#loc.set(id, files[i]);
          return files[i];
        }
      }
    }
    return '';
  }

  /** 给一条记录补内容（识图结果、纠错）。补丁和原记录放在同一段。 */
  annotate(key, id, patch) {
    if (!this.enabled || !id) return false;
    const file = this.#segOf(key, id);
    if (!file) return false;
    try {
      fs.appendFileSync(
        path.join(this.#dirOf(key), file),
        `${JSON.stringify({ t: 'patch', id, patch, ts: Date.now() })}\n`,
        'utf8',
      );
      return true;
    } catch (err) {
      this.log(`写存档补丁失败（${key}/${id}）：${err?.message ?? err}`);
      return false;
    }
  }

  /**
   * 给一批记录标"交给模型了没"。
   *
   * 这个字段是排查「群里聊得热闹它为什么不说话」的关键：网页上能直接看到
   * 每条消息是被访问控制挡了、打分不够、还是已经喂给模型了。
   */
  mark(key, ids, patch = {}) {
    if (!this.enabled) return 0;
    const list = (Array.isArray(ids) ? ids : [ids]).filter(Boolean);
    if (!list.length) return 0;
    const bySeg = new Map();
    for (const id of list) {
      const file = this.#segOf(key, id);
      if (!file) continue;
      if (!bySeg.has(file)) bySeg.set(file, []);
      bySeg.get(file).push(id);
    }
    let n = 0;
    for (const [file, group] of bySeg) {
      try {
        fs.appendFileSync(
          path.join(this.#dirOf(key), file),
          `${JSON.stringify({ t: 'mark', ids: group, patch, ts: Date.now() })}\n`,
          'utf8',
        );
        n += group.length;
      } catch (err) {
        this.log(`写存档标记失败（${key}）：${err?.message ?? err}`);
      }
    }
    return n;
  }

  /**
   * 读一页。
   *
   * @param {object} opts
   *   seg      分段文件名；空 = 最新一段
   *   before   只取行号小于它的记录（向上翻页的游标）
   *   limit    最多几条（默认 300）
   *   around   行号；给了就取这条附近的一窗（搜索结果跳转用）
   */
  page(key, { seg = '', before = Number.POSITIVE_INFINITY, limit = 300, around = null } = {}) {
    const k = String(key ?? '');
    if (!this.enabled) return { ok: false, note: '对话存档没开（archive.enabled=false）' };
    if (!KEY_RE.test(k)) return { ok: false, note: `会话 key 不合法：${k}` };
    const files = this.#segments(k);
    if (!files.length) {
      return { ok: true, key: k, seg: '', records: [], total: 0, hasMore: false, prevSeg: '', firstLine: null };
    }
    let idx = seg ? files.indexOf(String(seg)) : files.length - 1;
    if (idx < 0) idx = files.length - 1;
    const file = files[idx];

    const rows = this.#readSeg(k, file);
    const byId = new Map();
    const order = [];
    for (const row of rows) {
      if (row.rec.t === 'patch' || row.rec.t === 'mark') continue;
      byId.set(row.rec.id, { ...row.rec });
      order.push(row);
    }
    // 两遍合并：补丁/标记可能写在目标记录后面，也可能被写到下一段（极少见）
    const extra = [];
    for (const row of rows) {
      if (row.rec.t === 'patch') extra.push(row.rec);
      else if (row.rec.t === 'mark') {
        for (const id of row.rec.ids ?? []) {
          const target = byId.get(id);
          if (target) applyPatch(target, row.rec.patch);
        }
      }
    }
    if (idx + 1 < files.length) {
      for (const row of this.#readSeg(k, files[idx + 1])) {
        if (row.rec.t === 'patch') extra.push(row.rec);
      }
    }
    for (const p of extra) {
      const target = byId.get(p.id);
      if (target) applyPatch(target, p.patch);
    }

    const all = order.filter((row) => byId.has(row.rec.id)).map((row) => ({ line: row.line, rec: byId.get(row.rec.id) }));
    let picked = all;
    let hasMore = false;
    if (Number.isFinite(around)) {
      const at = all.findIndex((x) => x.line === Number(around));
      const center = at >= 0 ? at : all.length - 1;
      const half = Math.max(20, Math.floor(limit / 2));
      const from = Math.max(0, center - half);
      picked = all.slice(from, from + limit);
      hasMore = from > 0;
    } else {
      const beforeLine = Number.isFinite(before) ? Number(before) : Number.POSITIVE_INFINITY;
      const older = all.filter((x) => x.line < beforeLine);
      picked = older.slice(-limit);
      hasMore = older.length > picked.length;
    }
    const firstLine = picked.length ? picked[0].line : null;
    const prevSeg = idx > 0 ? files[idx - 1] : '';
    const needPrevSeg = !hasMore && prevSeg && (!picked.length || firstLine === 0 || around !== null);
    return {
      ok: true,
      key: k,
      seg: file,
      segIndex: idx,
      total: files.length,
      records: picked.map((x) => ({ ...x.rec, _line: x.line })),
      firstLine,
      hasMore: hasMore || Boolean(needPrevSeg),
      // 注意：hasMore 只表示"同一段里还能往上翻"，不代表上一段变了——别把当前段塞进 prevSeg
      prevSeg,
      // 下次「加载更早」该读哪：同一段更早的部分，还是上一段
      nextCursor: hasMore ? { seg: file, before: firstLine } : prevSeg ? { seg: prevSeg, before: null } : null,
      nextSeg: idx + 1 < files.length ? files[idx + 1] : '',
      segmentBytes: this.#segmentBytes,
    };
  }

  /** 最近 n 条（给摘要/排错用）。 */
  recent(key, n = 30) {
    if (!this.enabled) return [];
    const k = String(key ?? '');
    if (!KEY_RE.test(k)) return [];
    const files = this.#segments(k);
    if (!files.length) return [];
    const want = Math.max(1, Math.floor(Number(n) || 30));
    /**
     * 从**最新分段**往回逐段取，每段只取它的**尾巴**（段内是时间正序），
     * 取够 want 条就停。不能只读最后一段：一段 100 条 + 下一段 5 条时，
     * `recent(30)` 会只拿到 5 条（真机出现过，模型就"失忆"了）。
     * 补丁/标记和 `page()` 一样在最后合并。
     */
    const chunks = [];
    const patches = [];
    const marks = [];
    let need = want;
    for (let i = files.length - 1; i >= 0 && need > 0; i -= 1) {
      const msgs = [];
      for (const row of this.#readSeg(k, files[i])) {
        const rec = row.rec;
        if (rec.t === 'patch') patches.push(rec);
        else if (rec.t === 'mark') marks.push(rec);
        else if (rec.t === 'in' || rec.t === 'out') msgs.push({ ...rec });
      }
      const take = msgs.slice(-need);
      if (take.length) chunks.push(take);
      need -= take.length;
    }
    // chunks 是"新段→老段"、段内正序；翻过来拼就是时间正序
    const list = chunks.reverse().flat();
    const byId = new Map(list.map((m) => [m.id, m]));
    for (const p of patches) {
      const target = byId.get(p.id);
      if (target) applyPatch(target, p.patch);
    }
    for (const p of marks) {
      for (const id of p.ids ?? []) {
        const target = byId.get(id);
        if (target) applyPatch(target, p.patch);
      }
    }
    return list;
  }

  /**
   * **全量**读一次，按时间正序，并给每条打上**从 1 开始的全局序号** `_seq`。
   *
   * 为什么需要它：模型翻旧对话时要的是"第 20 到 60 条"这种**绝对位置**，
   * 而 `page()` 的 `before` 是**段内行号**、`since()` 会截断、`recent()` 只给尾巴——
   * 没有一个能回答"第 N 条在哪"。以前模型只能靠时间点瞎猜，
   * 真实反馈就是"想翻更前面的得靠关键词搜，硬往前翻翻不动"。
   *
   * 代价是会把所有分段读一遍。所以**只在 `qq_lookup{chat}` 走序号/游标路径时用**，
   * 并且结果由调用方自己 limit——别拿它当热路径。
   *
   * 合并规则和 `page()` 保持一致：`patch` / `mark` 要应用，被删的不返回。
   *
   * @returns {Array<object>} 每条 = 存档记录 + `_seq`（1 开始）+ `_line`（段内行号）
   */
  all(key) {
    const k = String(key ?? '');
    if (!this.enabled) return [];
    if (!KEY_RE.test(k)) return [];
    const files = this.#segments(k);
    if (!files.length) return [];
    /**
     * 先按"分段顺序 + 行号"把所有记录摊平，同时收集补丁/标记。
     * 跨段补丁极少见，但 `page()` 已经处理了，这里照同一个语义来，免得两套实现分岔。
     */
    const flat = [];
    const patches = [];
    for (const file of files) {
      for (const row of this.#readSeg(k, file)) {
        const rec = row.rec;
        if (rec.t === 'patch') {
          patches.push(rec);
        } else if (rec.t === 'mark') {
          patches.push({ id: null, patch: rec.patch, ids: rec.ids ?? [] });
        } else {
          flat.push({ line: row.line, rec: { ...rec } });
        }
      }
    }
    const byId = new Map();
    for (const x of flat) if (x.rec?.id) byId.set(x.rec.id, x.rec);
    for (const p of patches) {
      const targets = p.ids?.length ? p.ids : p.id ? [p.id] : [];
      for (const id of targets) {
        const target = byId.get(id);
        if (target) applyPatch(target, p.patch);
      }
    }
    const onlyMessages = flat.filter((x) => x.rec?.t === 'in' || x.rec?.t === 'out');
    // 时间排序 + 同毫秒按原始位置兜底（和摘要的 byTimeThenId 同一个思路，顺序要稳）
    onlyMessages.sort(
      (a, b) => (Number(a.rec.ts) || 0) - (Number(b.rec.ts) || 0) || (a.rec.id ?? '').localeCompare(b.rec.id ?? ''),
    );
    return onlyMessages.map((x, i) => ({ ...x.rec, _seq: i + 1, _line: x.line }));
  }

  /**
   * 按**绝对序号**取一段（1 开始），返回窗口 + 双向游标。
   *
   * @param {string} key
   * @param {object} [opts]
   *   from  起始序号（1 开始，默认 1）
   *   to    结束序号（含，默认 from + limit - 1）
   *   limit 只给 from 时，往后取几条
   *   who   只看某人的 openid（'' = 不限）
   *   around 围绕某个序号取窗口（给了它就忽略 from/to/limit 的取整逻辑）
   * @returns {{ok:boolean, note?:string, total:number, records:object[], from:number, to:number,
   *           cursorPrev:number|null, cursorNext:number|null}}
   */
  window(key, { from = 1, to = 0, limit = 20, who = '', around = null } = {}) {
    const rows = this.all(key);
    const total = rows.length;
    if (!total) {
      return { ok: true, total: 0, records: [], from: 0, to: 0, cursorPrev: null, cursorNext: null };
    }
    const want = String(who ?? '').trim();
    /**
     * `who` 过滤后**序号会变**——这是个容易搞错的地方：模型看到"第 20 条"，
     * 下次带 `who` 再来，同一个序号指的是另一个人。所以过滤后重新编号，
     * 并在返回值里如实说明"已按某人筛选，序号是筛后的"。
     */
    const pool = want ? rows.filter((r) => String(r.openid ?? '') === want) : rows;
    const poolTotal = pool.length;
    if (!poolTotal) {
      return { ok: true, total: 0, records: [], from: 0, to: 0, cursorPrev: null, cursorNext: null, filtered: Boolean(want) };
    }
    let lo;
    let hi;
    if (Number.isFinite(around)) {
      const center = Math.max(1, Math.min(poolTotal, Math.round(Number(around))));
      const half = Math.max(1, Math.floor(Math.max(1, Number(limit) || 20) / 2));
      lo = Math.max(1, center - half);
      hi = Math.min(poolTotal, lo + Math.max(1, Number(limit) || 20) - 1);
    } else {
      /**
       * `from` 必须**夹在 [1, poolTotal]**：
       * 模型把序号算错（翻过头、多打一位）时不该返回空、也不该原样回显它填的数字
       * ——那样它以为自己翻到了，其实什么都没有。夹到最后一页，并如实给出真实范围。
       */
      lo = Math.max(1, Math.min(poolTotal, Math.round(Number(from) || 1)));
      const hiWanted = Math.round(Number(to) || 0);
      hi = hiWanted > 0 ? Math.min(poolTotal, hiWanted) : Math.min(poolTotal, lo + Math.max(1, Number(limit) || 20) - 1);
      if (hi < lo) hi = Math.min(poolTotal, lo);
    }
    /**
     * **`who` 筛选后必须真的重编序号**（2026-11-03 真机抓到的 bug）。
     *
     * 以前这里只做了 `pool.slice()`，返回的记录还带着**全区原始 `_seq`**：
     * 界面说"序号是按筛选结果重新编的"，实际印的却是 `#553`（全区的第 553 条），
     * 而它在筛选结果里明明是第 250 条左右。文案和数字自相矛盾，
     * 模型按这个号去 `seq:` 翻就会跳到完全不相干的地方。
     *
     * 现在筛选时**逐条改成筛后序号** `_seq`，并额外保留原始号 `_seqAll`：
     *   · 模型用 `seq:` / `from:` / `to:` 翻页 → 用筛后 `_seq`（和文案一致）；
     *   · 万一它要拿原始号去查（比如和别处的日志对号）→ `_seqAll` 还在。
     *
     * 不筛选时两者相同，不必多一份字段。
     */
    const records = pool.slice(lo - 1, hi).map((r, i) => {
      if (!want) return r;
      return { ...r, _seqAll: r._seq, _seq: lo + i };
    });
    return {
      ok: true,
      total: poolTotal,
      rawTotal: total,
      filtered: Boolean(want),
      records,
      from: lo,
      to: hi,
      cursorPrev: lo > 1 ? Math.max(1, lo - records.length) : null,
      cursorNext: hi < poolTotal ? hi + 1 : null,
    };
  }

  /**
   * 从 **`sinceTs` 之后**取最多 `limit` 条真实收发（`in`/`out`）。
   *
   * 摘要用的就是这个：**增量**读存档，每次只拿上次摘要以来新增的那一段，
   * 而不是每轮把整个会话重新读一遍、重新压一遍（那样 token 会随聊天变长而线性增长）。
   *
   * 为什么不是 `recent(key, n)`：那个只能拿"最新的 n 条"，重启后照样要重读，
   * 而且 n 大了就贵。增量游标让"压过的不再压"成为可能。
   *
   * @param {string} key 会话 key
   * @param {object} [opts]
   *   sinceTs 只取 ts > 它的记录（0 = 从最早开始）
   *   limit   最多几条（默认 200，防一次读爆）
   * @returns {Array<object>} 按时间正序；每条带 `ts` / `t` / `text` / `who`
   */
  since(key, { sinceTs = 0, limit = 200 } = {}) {
    if (!this.enabled) return [];
    const files = this.#segments(key);
    if (!files.length) return [];
    const max = Math.max(1, Math.floor(Number(limit) || 200));
    /** @type {Array<object>} */
    const out = [];
    /**
     * **从最老的分段往新读**，读到 max 条就停。
     *
     * 以前是从最新分段往回读、凑够 max 就停，再把这一窗排序取前 max —— 那一窗
     * 全是"最新的 max 条"，取前 max 还是同一批，结果摘要游标一跳就**把中间
     * 没压过的消息永久跳过**了（真机：600 条 / 5 段 / limit 200，返回的起点是
     * 第 275 条）。要的是"最早的没压过的 max 条"，只能从最老的分段起读。
     * 老分段里大部分记录 `ts <= sinceTs` 被过滤掉，但文件不读就不知道 ts，这是
     * 正确性的必要代价（每段一次 readFileSync + JSON.parse）。
     */
    for (let i = 0; i < files.length && out.length < max; i += 1) {
      for (const { rec } of this.#readSeg(key, files[i])) {
        if (rec.t !== 'in' && rec.t !== 'out') continue;
        if ((Number(rec.ts) || 0) <= sinceTs) continue;
        out.push(rec);
      }
    }
    // 按时间正序：跨段时 ts 可能因时钟回拨而不严格有序，显式排序最稳。
    // 多读的不能算进去（游标要停在真正返回的最后一条上）。
    out.sort((a, b) => (Number(a.ts) || 0) - (Number(b.ts) || 0));
    return out.length > max ? out.slice(0, max) : out;
  }

  /** 会话清单。只读 meta.json，不扫分段，几千个会话也不卡。 */
  list() {
    if (!this.enabled) return [];
    let dirs = [];
    try {
      dirs = fs.readdirSync(this.#root, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
    } catch {
      return [];
    }
    const out = [];
    for (const name of dirs) {
      const dir = path.join(this.#root, name);
      let meta = readJson(path.join(dir, 'meta.json'), null);
      const files = (() => {
        try {
          return fs.readdirSync(dir).filter((f) => SEG_RE.test(f)).sort();
        } catch {
          return [];
        }
      })();
      if (!meta && !files.length) continue;
      meta = meta ?? {};
      let key = String(meta.key ?? '');
      if (!key) {
        // 目录名 `group_xxx` → key；没有 meta 的老目录也能列出来
        const m = name.match(/^(group|c2c)_(.+)$/);
        if (!m) continue;
        key = `${m[1]}:${m[2]}`;
      }
      if (!KEY_RE.test(key)) continue;
      const [scene, targetId] = key.split(':');
      let bytes = 0;
      let lastAt = Number(meta.lastAt) || 0;
      let count = Number(meta.count) || 0;
      // 优先用 append 时累加的字节数（零 stat）；老数据没有这个字段才扫一遍
      bytes = Number(meta.bytes) || 0;
      if (!bytes && files.length) {
        try {
          bytes = files.reduce((sum, f) => {
            try {
              return sum + fs.statSync(path.join(dir, f)).size;
            } catch {
              return sum;
            }
          }, 0);
        } catch {
          /* 忽略 */
        }
      }
      if (!lastAt && files.length) {
        try {
          lastAt = fs.statSync(path.join(dir, files[files.length - 1])).mtimeMs;
        } catch {
          /* 忽略 */
        }
      }
      out.push({
        key,
        scene,
        targetId,
        alias: String(meta.alias ?? ''),
        count,
        lastAt,
        lastText: String(meta.lastText ?? ''),
        lastWho: String(meta.lastWho ?? ''),
        segments: files.length,
        bytes,
      });
    }
    out.sort((a, b) => b.lastAt - a.lastAt);
    return out;
  }

  /** 搜索。默认搜全部会话；给了 key 就只搜那个。倒着扫，先给最近的消息。 */
  search({ q = '', key = '', limit = 100 } = {}) {
    const needle = String(q ?? '').trim().toLowerCase();
    if (!needle) return { ok: true, hits: [], scanned: 0 };
    const cap = Math.max(1, Math.min(500, Number(limit) || 100));
    const keys = key ? [String(key)] : this.list().map((c) => c.key);
    const hits = [];
    let scanned = 0;
    for (const k of keys) {
      const files = this.#segments(k);
      for (let i = files.length - 1; i >= 0 && hits.length < cap; i -= 1) {
        const rows = this.#readSeg(k, files[i]);
        const byId = new Map();
        for (const { line, rec } of rows) {
          if (rec.t === 'patch' || rec.t === 'mark') continue;
          byId.set(rec.id, { line, rec: { ...rec } });
        }
        for (const { rec } of rows) {
          if (rec.t === 'patch') {
            const t = byId.get(rec.id);
            if (t) applyPatch(t.rec, rec.patch);
          } else if (rec.t === 'mark') {
            for (const id of rec.ids ?? []) {
              const t = byId.get(id);
              if (t) applyPatch(t.rec, rec.patch);
            }
          }
        }
        for (const { line, rec } of byId.values()) {
          scanned += 1;
          const hay = [
            rec.text,
            rec.who,
            rec.note,
            /**
             * 语音的转写在 `attachments[].asrText` 里，不是 `rec.text`。
             * 不拼进来，按"语音里说过的话"搜就是搜不到 —— 而这正是群友
             * 最常想找的东西（"他昨天语音里说的那个链接"）。
             */
            ...(rec.attachments ?? []).map(
              (a) => `${a.kind} ${a.name ?? ''} ${a.asrText ?? ''} ${a.note ?? ''}`,
            ),
            ...(rec.ai ?? []).map((a) => `${a.kind ?? ''} ${a.text ?? ''} ${(a.emotion ?? []).join(' ')}`),
          ]
            .filter(Boolean)
            .join(' ')
            .toLowerCase();
          if (!hay.includes(needle)) continue;
          /** 纯语音消息 `rec.text` 是空的：摘要行退回转写，别让结果只剩一个「[语音]」 */
          const asrText = (rec.attachments ?? [])
            .map((a) => (a.kind === 'voice' ? String(a.asrText ?? '').trim() : ''))
            .filter(Boolean)
            .join(' / ');
          hits.push({
            key: k,
            id: rec.id,
            ts: rec.ts,
            t: rec.t,
            who: rec.who ?? (rec.t === 'out' ? '机器人' : ''),
            text: clip(rec.text || asrText || rec.note || '', 160),
            seg: files[i],
            line,
          });
          if (hits.length >= cap) break;
        }
      }
      if (hits.length >= cap) break;
    }
    return { ok: true, hits, scanned };
  }

  /** 改会话显示名（群名官方不给，只能自己起一个，否则左栏全是 openid 认不出）。 */
  rename(key, alias) {
    if (!this.enabled) return { ok: false, note: '存档没开' };
    const dir = this.#dirOf(key);
    if (!dir) return { ok: false, note: '会话 key 不合法' };
    try {
      fs.mkdirSync(dir, { recursive: true });
      const meta = this.#metaOf(key);
      meta.alias = clip(alias, 40);
      this.#saveMeta(key, meta);
      return { ok: true, alias: meta.alias };
    } catch (err) {
      return { ok: false, note: `改名失败：${err?.message ?? err}` };
    }
  }

  stats() {
    if (!this.enabled) return { enabled: false };
    const list = this.list();
    return {
      enabled: true,
      conversations: list.length,
      messages: list.reduce((n, c) => n + c.count, 0),
      bytes: list.reduce((n, c) => n + c.bytes, 0),
      root: this.#root,
      segmentBytes: this.#segmentBytes,
    };
  }

  dispose() {
    this.#meta.clear();
    this.#loc.clear();
  }
}
