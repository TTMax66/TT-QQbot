/**
 * 用量账本：token、缓存命中率、花了多少钱。
 *
 * 为什么要单独一份（而不是从 `trace` 里现算）：
 *  · `trace` 只保留最近 N 条请求（`console.traceLimit`，默认 200），
 *    重启还会按天清理 —— 用它算"今日花费"会在跑久了以后**越算越少**；
 *  · 这里按「会话键 + 日期」累加，只存数字，不存请求体，几天也就几 KB。
 *
 * 数据形状（`<数据目录>/usage.json`）：
 * ```json
 * {
 *   "since": 1733500000000,
 *   "keys": { "group:ABC": { "calls": 12, "in": 34000, "out": 900, "cached": 31000 } },
 *   "days": { "2026-12-09": { "calls": 40, "in": 900000, "out": 12000, "cached": 880000 } }
 * }
 * ```
 *
 * 计费口径（和 DeepSeek 的 KV 缓存文档一致）：
 *  · 命中缓存的输入 token 按 `cacheHitPerM`（便宜）
 *  · 未命中的输入 token 按 `cacheMissPerM`（贵）
 *  · 输出 token 按 `outputPerM`
 * 单价是**可配的**：各家、各版本都不同，写死只会算错。
 */

import fs from 'node:fs';
import path from 'node:path';

const DAY_MS = 86400000;

/** 本地日期串 `YYYY-MM-DD`（账本要按用户所在时区的"今天"算，不能用 UTC）。 */
export function localDay(at = Date.now()) {
  const d = new Date(at);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

/** 从上游返回的 `usage` 里抠出三项 token（各家字段名不统一，挨个兜）。 */
export function pickUsage(u) {
  if (!u || typeof u !== 'object') return { in: 0, out: 0, cached: 0 };
  const inTok = num(u.prompt_tokens ?? u.input_tokens);
  const outTok = num(u.completion_tokens ?? u.output_tokens);
  const cached = num(
    u.prompt_cache_hit_tokens ??
      u.prompt_tokens_details?.cached_tokens ??
      u.cache_read_input_tokens ??
      u.input_tokens_details?.cached_tokens,
  );
  return { in: inTok, out: outTok, cached: Math.min(cached, inTok || cached) };
}

function emptyBucket() {
  return { calls: 0, in: 0, out: 0, cached: 0 };
}

function addTo(bucket, x) {
  bucket.calls += 1;
  bucket.in += x.in;
  bucket.out += x.out;
  bucket.cached += x.cached;
}

export class UsageStore {
  /**
   * @param {object} opts
   * @param {string} [opts.file]  账本文件（空=只在内存里，测试用）
   * @param {(m:string)=>void} [opts.log]
   * @param {()=>object} [opts.pricing] 每次算钱时现取单价（改设置后立刻生效）
   */
  constructor({ file = '', log = () => {}, pricing = () => ({}) } = {}) {
    this.file = file;
    this.log = log;
    this.pricingOf = typeof pricing === 'function' ? pricing : () => pricing;
    /** @type {number} 第一笔记录的时间 */
    this.since = 0;
    /** @type {Record<string, ReturnType<typeof emptyBucket>>} */
    this.keys = {};
    /** @type {Record<string, ReturnType<typeof emptyBucket>>} */
    this.days = {};
    this.#dirty = false;
    this.#timer = null;
    this.#load();
  }

  #dirty = false;
  #timer = null;

  #load() {
    if (!this.file) return;
    try {
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      this.since = num(raw?.since);
      this.keys = raw?.keys && typeof raw.keys === 'object' ? raw.keys : {};
      this.days = raw?.days && typeof raw.days === 'object' ? raw.days : {};
      // 老文件里的桶可能缺字段（升级前的版本），补全免得后面算出 NaN
      for (const b of [...Object.values(this.keys), ...Object.values(this.days)]) {
        b.calls = num(b.calls);
        b.in = num(b.in);
        b.out = num(b.out);
        b.cached = num(b.cached);
      }
    } catch {
      /* 没有就是第一次跑 */
    }
  }

  /**
   * 记一笔。
   *
   * @param {object} x
   * @param {string} x.key   会话键（`group:xxx` / `c2c:xxx`）；空=不记到某个会话
   * @param {object} x.usage 上游返回的 usage 原文
   * @param {number} [x.at]  时间戳（补记老数据时才用）
   */
  record({ key = '', usage = null, at = Date.now() } = {}) {
    const tok = pickUsage(usage);
    // 一项都没有就不记：失败的请求没有 usage，记了只会把调用次数灌水
    if (!tok.in && !tok.out) return null;
    if (!this.since) this.since = at;
    if (key) {
      this.keys[key] ??= emptyBucket();
      addTo(this.keys[key], tok);
    }
    const day = localDay(at);
    this.days[day] ??= emptyBucket();
    addTo(this.days[day], tok);
    this.#prune();
    this.#touch();
    return tok;
  }

  /** 只留最近 `keepDays` 天的日桶，免得账本无限长。 */
  #prune(keepDays = 90) {
    const days = Object.keys(this.days).sort();
    const keep = Math.max(7, Number(keepDays) || 90);
    while (days.length > keep) {
      const drop = days.shift();
      delete this.days[drop];
    }
  }

  #touch() {
    this.#dirty = true;
    if (!this.file || this.#timer) return;
    /**
     * 落盘防抖 3 秒。
     *
     * 一次对话可能连发好几次请求（工具循环），每次都同步写盘会让
     * 回复变慢；攒 3 秒再写一次足够，进程被强杀最多丢最近 3 秒的统计。
     */
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.save();
    }, 3000);
    this.#timer.unref?.();
  }

  save() {
    if (!this.file || !this.#dirty) return;
    this.#dirty = false;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(
        this.file,
        JSON.stringify({ since: this.since, keys: this.keys, days: this.days }, null, 0),
        'utf8',
      );
    } catch (err) {
      this.log(`写用量账本失败（不影响运行）：${err?.message ?? err}`);
    }
  }

  /** 按单价把桶换算成钱。返回 `{cost, currency, priced}`。 */
  #cost(b) {
    const p = this.pricingOf() ?? {};
    const hitPerM = num(p.cacheHitPerM);
    const missPerM = num(p.cacheMissPerM);
    const outPerM = num(p.outputPerM);
    const cached = Math.min(b.cached, b.in);
    const miss = Math.max(0, b.in - cached);
    const cost = (cached / 1e6) * hitPerM + (miss / 1e6) * missPerM + (b.out / 1e6) * outPerM;
    return {
      cost,
      currency: String(p.currency ?? 'CNY'),
      // 单价全为 0 = 用户没填，这时候报"¥0.00"会误导，前端要显示成"未设置单价"
      priced: hitPerM > 0 || missPerM > 0 || outPerM > 0,
    };
  }

  #view(b) {
    const cached = Math.min(b.cached, b.in);
    const miss = Math.max(0, b.in - cached);
    const total = cached + miss;
    return {
      calls: b.calls,
      输入: b.in,
      输出: b.out,
      缓存命中: cached,
      未命中: miss,
      命中率: total ? Math.round((cached / total) * 1000) / 10 : null,
      ...this.#cost(b),
    };
  }

  /** 某个会话键的累计（`group:xxx` 就是一个群）。 */
  session(key) {
    return this.#view(this.keys[key] ?? emptyBucket());
  }

  /** 今天（本地时区）的累计。 */
  today(at = Date.now()) {
    return this.#view(this.days[localDay(at)] ?? emptyBucket());
  }

  /** 全部历史累计。 */
  total() {
    const sum = emptyBucket();
    for (const b of Object.values(this.keys)) {
      sum.calls += b.calls;
      sum.in += b.in;
      sum.out += b.out;
      sum.cached += b.cached;
    }
    return this.#view(sum);
  }

  /** 网页上"每个群花了多少"要用；按花费从高到低。 */
  byKey(limit = 30) {
    return Object.entries(this.keys)
      .map(([key, b]) => ({ key, ...this.#view(b) }))
      .sort((a, b) => b.输入 + b.输出 - (a.输入 + a.输出))
      .slice(0, Math.max(1, limit));
  }

  /** 最近 `n` 天的逐日序列（画趋势用）。 */
  recentDays(n = 14, at = Date.now()) {
    const out = [];
    const keep = Math.max(1, Number(n) || 14);
    for (let i = keep - 1; i >= 0; i -= 1) {
      const t = at - i * DAY_MS;
      const day = localDay(t);
      out.push({ day, ...this.#view(this.days[day] ?? emptyBucket()) });
    }
    return out;
  }

  /** 面板顶部那一行：今日 + 累计 + 账本起点。 */
  snapshot(at = Date.now()) {
    const today = this.today(at);
    const total = this.total();
    return {
      since: this.since,
      今日: today,
      累计: total,
      // 今日之外的花费 = 累计 − 今日，页面上能直接说"今天花了多少、之前一共多少"
      计价: this.#cost({
        ...emptyBucket(),
        in: total.输入,
        out: total.输出,
        cached: total.缓存命中,
      }).priced,
    };
  }
}
