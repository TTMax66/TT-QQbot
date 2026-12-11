/**
 * 调试追踪：把「发给模型的原始请求」「模型返回了什么」「调了哪些工具、结果是什么」
 * 全记下来，供网页后台查看。
 *
 * 为什么需要它：真机上最难的排查永远是那几类——
 *  · 模型说"我看不到图" → 其实是提示词里没给描述；
 *  · 模型答非所问 → 其实是它收到的消息根本是另一批；
 *  · 模型不调 `qq_reply` → 其实是工具定义没发过去 / 被截断；
 *  · 明明说了话群里却没有 → 其实是投递失败。
 * 这些光看日志都看不出来，必须能**逐字看到请求体和响应**。
 *
 * 存储策略：
 *  · 内存里保留最近 `traceLimit` 条（网页默认看这个，快）；
 *  · 同时按天追加到 `data/trace/YYYY-MM-DD.jsonl`（重启后还能翻，用 `load()` 读回）。
 *  请求体可能很大（几十 KB），所以**默认只落盘前 512KB 的条目**，超长的截断并标记。
 */

import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const MAX_ENTRY_BYTES = 512 * 1024;

export class Tracer {
  /**
   * @param {object} opts
   * @param {string} opts.dir      落盘目录（`data/trace`）
   * @param {number} [opts.limit]  内存里保留多少条
   * @param {(m:string)=>void} [opts.log]
   */
  /**
   * `enabled` 默认 true 是**库的默认**：单独用 Tracer 时按全量来。
   * 应用层（`src/engine.mjs`）总是显式传 `config.console.traceEnabled`，
   * 那边默认关（用户 m13425：轮次太多，内存和磁盘都扛不住）。
   */
  constructor({ dir = '', limit = 200, log = () => {}, onUsage = null, enabled = true } = {}) {
    this.dir = dir;
    this.limit = Math.max(20, Number(limit) || 200);
    this.log = log;
    /**
     * 是否记「完整追踪」：请求体、返回、工具参数与结果。
     *
     * 关掉（默认，见 `config.console.traceEnabled`）后：
     *  · **不建 entry、不存请求体、不写追踪 jsonl** —— 真机上这堆东西一个群能攒几千条；
     *  · 仍然保留**轮次骨架**（收到哪几条、发了几条、成没成功）与 `stats`，
     *    网页「最近几轮」照常能看；
     *  · `end()` 拿不到 entry 时用轻量 pending 里的信息，照样把 usage 交给用量账本，
     *    否则关掉追踪会连带「花了多少钱」一起丢。
     */
    this.enabled = enabled === true;
    /** 关掉追踪时的轻量 pending：请求 id → {kind,key,turnId,at} */
    this.pending = new Map();
    /**
     * 每次请求拿到 usage 时回调一次（`{kind, key, usage}`）。
     *
     * 用量账本（`UsageStore`）挂在这上面：`chat` / 识图 / 摘要三条路径
     * 最后都会走到 `end()`，挂这里就不会漏记任何一种调用。
     */
    this.onUsage = typeof onUsage === 'function' ? onUsage : null;
    /** @type {Array<object>} 按时间正序，末尾最新 */
    this.entries = [];
    this.stats = { requests: 0, failures: 0, tools: 0, tokensIn: 0, tokensOut: 0, cachedIn: 0 };
    /** turnId -> { id, key, at, inbound, requests, tools, delivered, note } */
    this.turns = new Map();
    if (this.dir) {
      try {
        fs.mkdirSync(this.dir, { recursive: true });
      } catch (err) {
        this.log(`追踪目录创建失败（不影响运行）：${err?.message ?? err}`);
      }
    }
  }

  /**
   * 网页/设置页改开关时调用，立刻生效。
   *
   * 关掉时把**已有的重型数据**清出去（请求体最占内存），但保留轮次骨架里的
   * 收/发/成败——那些是「最近几轮」和排查"这句话到底发出去没有"要用的。
   */
  setEnabled(on) {
    const next = on === true;
    if (next === this.enabled) return this.enabled;
    this.enabled = next;
    if (!next) {
      this.entries.length = 0;
      this.pending.clear();
      for (const turn of this.turns.values()) {
        turn.requests = [];
        turn.tools = [];
      }
    }
    this.log(`模型调用追踪已${next ? '打开' : '关闭'}`);
    return this.enabled;
  }

  /** 一轮对话开始：把这一轮收到的东西挂上，后面所有请求/工具都归到它下面。 */
  beginTurn({ key, turnId, inbound = [], reason = '', scene = '' }) {
    const id = turnId || `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    const rec = {
      id,
      turnId: id,
      key,
      scene,
      reason,
      at: Date.now(),
      inbound,
      requests: [],
      tools: [],
      delivered: [],
      notes: [],
      error: '',
    };
    this.turns.set(id, rec);
    // 只留最近的 200 轮，避免长期运行内存涨
    if (this.turns.size > 400) {
      const drop = [...this.turns.keys()].slice(0, this.turns.size - 200);
      for (const k of drop) this.turns.delete(k);
    }
    // 落一条"轮次开头"：重启后靠它把 inbound / reason 还原出来
    this.#persistTurn(rec, 'begin');
    return id;
  }

  /** 轮次记录落盘（**不含请求体**，请求体由 `#persist(entry)` 单独存）。 */
  #persistTurn(turn, phase) {
    // 追踪关掉就完全不落盘：轮次骨架只留在内存里，重启后不要它
    if (!this.enabled) return;
    this.#persist({
      id: `turn-${turn.id}-${phase}`,
      kind: 'turn',
      turnId: turn.id,
      key: turn.key,
      scene: turn.scene,
      reason: turn.reason,
      at: turn.at,
      phase,
      inbound: turn.inbound,
      delivered: turn.delivered,
      notes: turn.notes,
      text: turn.text ?? '',
      ok: turn.ok,
      durationMs: turn.durationMs ?? 0,
      // 终态字段：重启后「投递了几条」「算不算说过」要能读回来
      sent: turn.sent ?? 0,
      deliveredOk: turn.deliveredOk !== false,
      endedAt: turn.endedAt ?? 0,
    });
  }

  /**
   * 重启后从当天文件把轮次读回内存。
   *
   * 不这么做的话，进程一重启「模型调用追踪」就是空的 —— 而排查问题时
   * 恰恰经常是重启之后才去看刚才那一轮发生了什么。磁盘上本来就有记录，
   * 只是以前只写不读。
   */
  restore() {
    if (this.turns.size > 0) return 0;
    // 追踪没开就别把历史请求体读回内存（那正是关掉它的原因）
    if (!this.enabled) return 0;
    const days = this.listDays();
    if (!days.length) return 0;
    let added = 0;
    for (const rec of this.loadDay(days[0])) {
      const turnId = String(rec?.turnId ?? '');
      if (!turnId) continue;
      if (rec.kind === 'turn') {
        let turn = this.turns.get(turnId);
        if (!turn) {
          turn = {
            id: turnId,
            turnId,
            key: rec.key ?? '',
            scene: rec.scene ?? '',
            reason: rec.reason ?? '',
            at: Number(rec.at) || 0,
            inbound: rec.inbound ?? [],
            requests: [],
            tools: [],
            delivered: [],
            notes: [],
            error: '',
          };
          this.turns.set(turnId, turn);
          added += 1;
        }
        // 后写的覆盖先写的（begin 之后还有 end）
        if (Array.isArray(rec.delivered) && rec.delivered.length) turn.delivered = rec.delivered;
        if (Array.isArray(rec.notes) && rec.notes.length) turn.notes = rec.notes;
        if (rec.text) turn.text = rec.text;
        if (rec.ok !== undefined && rec.ok !== null) turn.ok = rec.ok;
        if (rec.durationMs) turn.durationMs = rec.durationMs;
        // 终态补字段（endTurn 写的）：以前不落盘也不读回，重启后"投递了几条/算不算说过"就没了
        if (rec.sent !== undefined) turn.sent = Number(rec.sent) || 0;
        if (rec.deliveredOk !== undefined) turn.deliveredOk = rec.deliveredOk !== false;
        continue;
      }
      const turn = this.turns.get(turnId);
      if (!turn) {
        /**
         * 老格式（升级前落盘的）没有 `kind:'turn'` 行，只有 chat/tool。
         * 这里按需补一个空壳轮次，别让那天的记录白丢 —— 排查时经常就是要看升级前那几轮。
         */
        this.turns.set(turnId, {
          id: turnId,
          turnId,
          key: rec.key ?? '',
          scene: '',
          reason: '',
          at: Number(rec.at) || 0,
          inbound: [],
          requests: [],
          tools: [],
          delivered: [],
          notes: [],
          error: '',
          legacy: true,
        });
        added += 1;
      }
      const t2 = this.turns.get(turnId);
      if (rec.kind === 'tool') {
        t2.tools.push({
          at: rec.at,
          name: rec.name ?? '',
          args: rec.args ?? null,
          result: rec.result ?? '',
          ok: rec.ok !== false,
          durationMs: rec.durationMs ?? 0,
        });
      } else if (rec.request) {
        t2.requests.push({
          id: rec.id,
          kind: rec.kind ?? 'chat',
          label: rec.label ?? '',
          at: rec.at,
          durationMs: rec.durationMs ?? 0,
          ok: rec.ok,
          error: rec.error ?? '',
          text: rec.text ?? '',
          toolCalls: rec.toolCalls ?? [],
          usage: rec.usage ?? null,
          request: rec.request,
          response: rec.response ?? null,
        });
        /**
         * 「模型调用追踪」页读的是 this.entries，不是 turns。
         * 以前 restore 只重建 turns，所以进程一重启那页就永远是空的 ——
         * 而排查问题恰恰经常是重启之后才去看刚才那一轮。
         */
        this.entries.push({
          id: rec.id,
          kind: rec.kind ?? 'chat',
          key: rec.key ?? '',
          turnId,
          label: rec.label ?? '',
          url: rec.url ?? '',
          at: Number(rec.at) || 0,
          request: rec.request,
          response: rec.response ?? null,
          text: rec.text ?? '',
          toolCalls: rec.toolCalls ?? [],
          usage: rec.usage ?? null,
          ok: rec.ok ?? null,
          error: rec.error ?? '',
          durationMs: Number(rec.durationMs) || 0,
          model: rec.model ?? '',
        });
      }
    }
    if (added) {
      // 磁盘上是追加写的，请求和工具要按时间重新排一下，否则网页上顺序是乱的
      for (const turn of this.turns.values()) {
        turn.requests.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
        turn.tools.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
      }
      this.log(`追踪：从磁盘恢复了 ${added} 轮`);
    }
    if (this.entries.length) {
      this.entries.sort((a, b) => (a.at ?? 0) - (b.at ?? 0));
      if (this.entries.length > this.limit) {
        this.entries.splice(0, this.entries.length - this.limit);
      }
      this.stats.requests = Math.max(this.stats.requests, this.entries.length);
    }
    return added;
  }

  getTurn(turnId) {
    return this.turns.get(turnId) ?? null;
  }

  /**
   * 记一次模型请求的开头，返回 id。
   * 请求体**原样保存**（网页上要能逐字看到模型收到了什么）。
   */
  begin({ kind = 'chat', key = '', label = '', url = '', request = null, turnId = '' }) {
    const id = randomUUID().slice(0, 12);
    this.stats.requests += 1;
    if (!this.enabled) {
      // 轻量模式：只留"这次请求存在过、属于谁"，供 end() 记用量
      this.pending.set(id, { kind, key, turnId, at: Date.now() });
      if (this.pending.size > 500) {
        const drop = [...this.pending.keys()].slice(0, this.pending.size - 200);
        for (const k of drop) this.pending.delete(k);
      }
      return id;
    }
    const entry = {
      id,
      kind,
      key,
      turnId,
      label,
      url,
      at: Date.now(),
      request: request ? slim(request) : null,
      response: null,
      text: '',
      toolCalls: [],
      usage: null,
      ok: null,
      error: '',
      durationMs: 0,
      model: '',
    };
    this.entries.push(entry);
    if (this.entries.length > this.limit) this.entries.splice(0, this.entries.length - this.limit);
    return id;
  }

  end(id, patch = {}) {
    const e = this.entries.find((x) => x.id === id);
    if (!e) {
      /**
       * 追踪关掉的轻量模式（或者 entry 已被淘汰）：仍然要把成败与用量记下来。
       *  · `stats` 是网页「运行状态」里"请求/失败"的来源；
       *  · `onUsage` 是用量账本的唯一入口 —— 漏了就是"花了钱没算进去"。
       */
      const p = this.pending.get(id);
      if (p) this.pending.delete(id);
      if (patch.ok === false) this.stats.failures += 1;
      if (patch.usage) {
        this.stats.tokensIn += Number(patch.usage.prompt_tokens) || 0;
        this.stats.tokensOut += Number(patch.usage.completion_tokens) || 0;
        this.stats.cachedIn +=
          Number(patch.usage.prompt_cache_hit_tokens) ||
          Number(patch.usage.prompt_tokens_details?.cached_tokens) ||
          0;
        try {
          this.onUsage?.({ kind: p?.kind ?? patch.kind ?? 'chat', key: p?.key ?? '', usage: patch.usage, at: p?.at ?? Date.now() });
        } catch (err) {
          this.log(`记用量失败（不影响运行）：${err?.message ?? err}`);
        }
      }
      // 轮次骨架里补一句"这轮调过一次模型"，不带请求体
      const turn = p?.turnId ? this.turns.get(p.turnId) : null;
      if (turn) {
        turn.requests.push({
          id,
          kind: p?.kind ?? 'chat',
          label: '',
          at: p?.at ?? Date.now(),
          durationMs: Number(patch.durationMs) || 0,
          ok: patch.ok !== false,
          error: String(patch.error ?? ''),
          text: '',
          toolCalls: [],
          usage: patch.usage ?? null,
          request: null,
          response: null,
        });
        if (patch.text) turn.text = String(patch.text);
        if (patch.sent) turn.sent = Number(patch.sent) || 0;
        if (patch.delivered !== undefined) turn.deliveredOk = patch.delivered !== false;
      }
      return;
    }
    Object.assign(e, patch, { ok: patch.ok !== false });
    if (patch.ok === false) this.stats.failures += 1;
    if (patch.usage) {
      this.stats.tokensIn += Number(patch.usage.prompt_tokens) || 0;
      this.stats.tokensOut += Number(patch.usage.completion_tokens) || 0;
      this.stats.cachedIn +=
        Number(patch.usage.prompt_cache_hit_tokens) ||
        Number(patch.usage.prompt_tokens_details?.cached_tokens) ||
        0;
      /**
       * 用量账本在这里记。
       *
       * 挂 `end()` 而不是各条调用路径（chat / 识图 / 摘要）分别记：
       * 三条路最后都走这里，只要有一处漏挂就会"花了钱却没算进去"。
       * `restore()` 不经过 `end()`，所以重启不会把历史重复计一遍。
       */
      try {
        this.onUsage?.({ kind: e.kind, key: e.key, usage: patch.usage, at: e.at });
      } catch (err) {
        this.log(`记用量失败（不影响运行）：${err?.message ?? err}`);
      }
    }
    const turn = e.turnId ? this.turns.get(e.turnId) : null;
    if (turn) {
      turn.requests.push({
        id: e.id,
        kind: e.kind,
        label: e.label,
        at: e.at,
        durationMs: e.durationMs,
        ok: e.ok,
        error: e.error,
        text: String(e.text ?? '').slice(0, 8000),
        toolCalls: e.toolCalls,
        usage: e.usage,
        request: e.request,
        response: e.response,
      });
      turn.ok = turn.requests.every((r) => r.ok !== false);
      turn.durationMs = (turn.durationMs ?? 0) + (Number(e.durationMs) || 0);
      if (patch.text) turn.text = patch.text;
      if (patch.sent) turn.sent = patch.sent;
      if (patch.delivered !== undefined) turn.deliveredOk = patch.delivered;
    }
    this.#persist(e);
    // 轮次本身也补一条终态，重启后能还原"这轮最后到底发了什么"
    if (turn) this.#persistTurn(turn, 'end');
  }

  /**
   * 给**一轮**补终态。
   *
   * `beginTurn()` 返回的是轮次 id（`t<base36>`），跟 `begin()` 返回的
   * 请求 id（uuid）不是一回事——以前调用方拿轮次 id 去调 `end()`，
   * 在 `entries` 里永远找不到，于是轮次的 `ok/text/delivered/sent/error`
   * 全部丢失，追踪页看到的是"这轮既没成功也没失败"。
   */
  endTurn(id, patch = {}) {
    const turn = this.turns.get(id);
    if (!turn) return null;
    if (patch.text !== undefined) turn.text = String(patch.text ?? '');
    if (patch.sent !== undefined) turn.sent = Number(patch.sent) || 0;
    if (patch.delivered !== undefined) turn.deliveredOk = patch.delivered !== false;
    if (patch.reason !== undefined) turn.reason = String(patch.reason ?? '');
    if (patch.error !== undefined) turn.error = String(patch.error ?? '');
    if (patch.ok !== undefined) turn.ok = patch.ok !== false;
    if (patch.at !== undefined) turn.endedAt = Number(patch.at);
    if (patch.durationMs !== undefined) turn.durationMs = Number(patch.durationMs) || turn.durationMs;
    // 没显式给 ok 时，用已有请求的结果推：有一条失败就整体算失败
    else if (patch.ok === undefined) turn.ok = (turn.requests ?? []).every((r) => r.ok !== false);
    this.#persistTurn(turn, 'end');
    return turn;
  }

  /** 记一次工具调用（参数 + 返回值 + 耗时 + 是否报错）。 */
  tool({ key = '', turnId = '', name = '', args = null, result = '', ok = true, durationMs = 0 }) {
    this.stats.tools += 1;
    const rec = { at: Date.now(), name, args, result: String(result ?? '').slice(0, 8000), ok, durationMs };
    const turn = turnId ? this.turns.get(turnId) : null;
    if (turn) {
      /**
       * 关掉追踪时只留「调了哪个工具、成没成、多久」，参数与结果不存 ——
       * 工具结果动辄上千字，这才是内存和磁盘涨得最快的一块。
       */
      turn.tools.push(
        this.enabled ? rec : { at: rec.at, name, ok, durationMs, args: null, result: '' },
      );
    }
    if (this.enabled) {
      const last = this.entries[this.entries.length - 1];
      if (last && last.turnId === turnId) {
        last.toolCalls = Array.isArray(last.toolCalls) ? last.toolCalls : [];
      }
      this.#persist({ id: `tool-${Date.now().toString(36)}`, kind: 'tool', key, turnId, ...rec });
    }
    return this.enabled ? rec : { at: rec.at, name, ok, durationMs };
  }

  /** 一轮结束时记下真正发出去的内容（和模型说的对照，能立刻看出"说了但没发"）。 */
  delivered({ turnId = '', items = [] }) {
    const turn = turnId ? this.turns.get(turnId) : null;
    if (!turn) return;
    for (const it of items) turn.delivered.push(it);
    this.#persistTurn(turn, 'delivered');
  }

  note({ turnId = '', text = '' }) {
    const turn = turnId ? this.turns.get(turnId) : null;
    if (turn && text) {
      turn.notes.push({ at: Date.now(), text });
      if (turn.notes.length > 200) turn.notes.shift();
    }
  }

  /** 网页用：最近的请求（可按会话 key 过滤）。 */
  list({ key = '', kind = '', limit = 50 } = {}) {
    let rows = this.entries;
    if (key) rows = rows.filter((x) => x.key === key);
    if (kind) rows = rows.filter((x) => x.kind === kind);
    return rows.slice(-Math.max(1, limit)).reverse();
  }

  /**
   * 网页用：缓存命中率的汇总（按当前过滤条件，统计**全部**保留的请求，不是只有当前页）。
   *
   * 为什么需要它：单条请求的命中率看不出趋势。一次封卷、一次改 system 段，
   * 只在某一条上掉一截，逐条翻根本看不出「整体是 95% 还是 99%」。
   * 这里给出总量 + 逐条序列，页面就能画一条曲线并标出最差的那几条。
   *
   * @param {{key?:string, kind?:string}} opts
   */
  aggregate({ key = '', kind = '' } = {}) {
    let rows = this.entries;
    if (key) rows = rows.filter((x) => x.key === key);
    if (kind) rows = rows.filter((x) => x.kind === kind);
    const hitOf = (u) =>
      Number(u?.prompt_cache_hit_tokens) || Number(u?.prompt_tokens_details?.cached_tokens) || 0;
    let hit = 0;
    let miss = 0;
    let out = 0;
    let calls = 0;
    const series = [];
    for (const e of rows) {
      const u = e.usage;
      if (!u) continue;
      const h = hitOf(u);
      const p = Number(u.prompt_tokens) || 0;
      const m = Number(u.prompt_cache_miss_tokens) || Math.max(0, p - h);
      hit += h;
      miss += m;
      out += Number(u.completion_tokens) || 0;
      calls += 1;
      const tot = h + m;
      series.push({
        id: e.id,
        at: e.at,
        key: e.key,
        hit: h,
        miss: m,
        // 0 表示"这一条没有任何 prompt"，画图时跳过，别当成 0% 命中
        rate: tot ? Math.round((h / tot) * 1000) / 10 : null,
      });
    }
    const total = hit + miss;
    /**
     * 最差的两条单独拎出来。总命中率被几千条好请求稀释，
     * 真正要看的往往是"哪一波掉下来了、掉了多少 token"。
     */
    const worst = [...series]
      .filter((s) => s.miss > 0)
      .sort((a, b) => b.miss - a.miss)
      .slice(0, 3);
    return {
      calls,
      hit,
      miss,
      out,
      total,
      rate: total ? Math.round((hit / total) * 1000) / 10 : null,
      worst,
      series,
    };
  }

  /** 网页用：最近的轮次（含请求/工具/投递的完整链路）。 */
  listTurns({ key = '', limit = 30 } = {}) {
    let rows = [...this.turns.values()];
    if (key) rows = rows.filter((x) => x.key === key);
    rows.sort((a, b) => b.at - a.at);
    return rows.slice(0, Math.max(1, limit));
  }

  get(id) {
    return this.entries.find((x) => x.id === id) ?? null;
  }

  snapshot() {
    return { stats: this.stats, entries: this.entries.length, turns: this.turns.size, enabled: this.enabled };
  }

  /**
   * 清空追踪记录。
   *
   * 「越叠越多」是这个模块的默认行为：内存留 `limit` 条请求 + 最多 400 轮，
   * 磁盘按天追加**永不删除**。排查完一轮问题后没有任何清空手段，下次再进来
   * 还是满屏旧请求 —— 而旧请求恰恰是最不该再占注意力的。
   *
   * `disk:true` 时连当天的 jsonl 一起删（会丢历史，所以要用户在网页上确认）。
   */
  clear({ disk = false } = {}) {
    const cleared = { entries: this.entries.length, turns: this.turns.size, files: 0 };
    this.entries.length = 0;
    this.turns.clear();
    if (disk && this.dir) {
      for (const day of this.listDays()) {
        try {
          fs.unlinkSync(path.join(this.dir, `${day}.jsonl`));
          cleared.files += 1;
        } catch (err) {
          this.log(`删除追踪文件失败 ${day}：${err?.message ?? err}`);
        }
      }
    }
    this.log(`追踪已清空：${cleared.entries} 条请求、${cleared.turns} 轮${cleared.files ? `、${cleared.files} 个文件` : ''}`);
    return cleared;
  }

  /**
   * 删掉超过 `keepDays` 天的追踪文件。
   *
   * 启动时跑一次。按天分文件只是方便翻，不代表可以无限攒 ——
   * 真机上跑一周就是好几 MB 的 jsonl，全是已经排查完的陈年请求。
   */
  pruneDays(keepDays = 7) {
    const keep = Math.max(1, Number(keepDays) || 7);
    const cutoff = Date.now() - keep * 86400000;
    let removed = 0;
    for (const day of this.listDays()) {
      const ts = Date.parse(`${day}T00:00:00`);
      if (!Number.isFinite(ts) || ts >= cutoff) continue;
      try {
        fs.unlinkSync(path.join(this.dir, `${day}.jsonl`));
        removed += 1;
      } catch (err) {
        this.log(`清理追踪文件失败 ${day}：${err?.message ?? err}`);
      }
    }
    if (removed) this.log(`清理了 ${removed} 个超过 ${keep} 天的追踪文件`);
    return removed;
  }

  /** 当天文件（跨天自动换）。 */
  #fileFor(ts = Date.now()) {
    if (!this.dir) return '';
    const d = new Date(ts);
    const p = (n) => String(n).padStart(2, '0');
    return path.join(this.dir, `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}.jsonl`);
  }

  #persist(entry) {
    const file = this.#fileFor(entry.at);
    if (!file) return;
    try {
      const json = JSON.stringify(entry);
      if (json.length > MAX_ENTRY_BYTES) {
        const cut = { ...entry, truncated: true, request: entry.request ? '[过大已省略]' : null };
        fs.appendFileSync(file, `${JSON.stringify(cut)}\n`, 'utf8');
        return;
      }
      fs.appendFileSync(file, `${json}\n`, 'utf8');
    } catch (err) {
      // 落盘失败绝不能影响主流程
      this.log(`追踪落盘失败：${err?.message ?? err}`);
    }
  }

  /** 从磁盘读回某天的记录（网页上翻历史用）。 */
  loadDay(day) {
    if (!this.dir || !day) return [];
    const file = path.join(this.dir, `${day}.jsonl`);
    try {
      const text = fs.readFileSync(file, 'utf8');
      return text
        .split('\n')
        .filter(Boolean)
        .map((line) => {
          try {
            return JSON.parse(line);
          } catch {
            return null;
          }
        })
        .filter(Boolean);
    } catch {
      return [];
    }
  }

  listDays() {
    if (!this.dir) return [];
    try {
      return fs
        .readdirSync(this.dir)
        .filter((f) => /^\d{4}-\d{2}-\d{2}\.jsonl$/.test(f))
        .map((f) => f.replace(/\.jsonl$/, ''))
        .sort()
        .reverse();
    } catch {
      return [];
    }
  }
}

/**
 * 请求体瘦身：把超长的 base64 图片换成占位说明。
 *
 * 不这么做的话，一条带图的请求就是几百 KB，网页直接卡死；而排查时真正要看的是
 * 文本部分（提示词、消息行、工具定义），图片只需要知道"有几张、什么类型、多大"。
 */
function slim(request) {
  const walk = (v, depth = 0) => {
    if (depth > 8) return '[过深]';
    if (typeof v === 'string') {
      if (v.startsWith('data:') && v.includes(';base64,')) {
        const mime = v.slice(5, v.indexOf(';'));
        const bytes = Math.round((v.length - v.indexOf(';base64,') - 8) * 0.75);
        return `[图片 data URL｜${mime}｜约 ${Math.round(bytes / 1024)}KB]`;
      }
      return v;
    }
    if (Array.isArray(v)) return v.map((x) => walk(x, depth + 1));
    if (v && typeof v === 'object') {
      const out = {};
      for (const [k, val] of Object.entries(v)) out[k] = walk(val, depth + 1);
      return out;
    }
    return v;
  };
  return walk(request);
}
