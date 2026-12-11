/**
 * 图片描述缓存：**同一张图只花一次识图的钱**。
 *
 * 关键点（照 onebot-hub 的实测结论）：
 *  · 缓存键是**字节的内容哈希**，不是 URL。QQ 的附件链接每次重发都换一个（带新的 rkey），
 *    按 URL 缓存等于没缓存；同一个人把同一张图再发一遍，按内容哈希才命中。
 *  · 跨重启有效：写进 `<storageDir>/vision/cache.json`，重启后接着用。
 *  · 只缓存"成功"的结果。失败（超时、格式不认识）不写，下次还会重试——
 *    把失败也缓存起来，那张图就永远没描述了。
 *
 * 存的东西除了描述文本，还有 `kind`（图片 / 表情包）和 `emotion`（情绪词）：
 * 这两个字段是渲染时区分 `[图片：…]` 和 `[动画表情：…]` 的依据。
 */

import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

/**
 * `<storageDir>/vision/qq-channel-cache.json`
 *
 * **故意不叫 `cache.json`**：onebot-hub 的识图缓存在同一目录下就叫这个名字
 * （两边默认的 storageDir 可能指向同一个文件夹）。写同一个文件会互相覆盖格式，
 * 谁后写谁赢，另一边的条目就全废了。
 */
const CACHE_FILE = 'qq-channel-cache.json';

/** onebot-hub 的缓存文件名：只当**种子**读一次（不写），省掉重复识图的钱。 */
const SEED_FILE = 'cache.json';

/** 读数一次的默认上限：500 张图的描述大约几百 KB，够用且不会让文件无边界长。 */
const DEFAULT_LIMIT = 500;

/** 对文件内容算 sha256（识图缓存 / 表情去重都用它）。 */
export function contentHash(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

export class VisionCache {
  /**
   * @param {object} opts
   * @param {string} opts.dir        存储根（`<storageDir>/vision`）
   * @param {number} [opts.limit]    最多缓存多少条（超出按最久未用淘汰）
   * @param {(m:string)=>void} [opts.log]
   */
  constructor({ dir = '', limit = DEFAULT_LIMIT, seed = false, log = () => {} } = {}) {
    // `dir` 就是缓存目录本身（不再自己拼 'vision'）：由调用方按 paths.vision 算好
    this.dir = dir || '';
    this.file = this.dir ? path.join(this.dir, CACHE_FILE) : '';
    this.limit = Math.max(1, Math.floor(Number(limit) || DEFAULT_LIMIT));
    /**
     * 是否借用 onebot 的识图缓存当种子。**默认关**：
     * 那些描述是上一套 bot 识的图，里面可能有用户不想带过来的内容（他明确要求"从 0 开始"）。
     * 想要省钱就自己在设置里打开。
     */
    this.seed = seed === true;
    this.log = log;
    /** @type {Map<string, {text:string, kind:string|null, emotion:string[], at:number}>} */
    this.map = new Map();
    this.stats = { hit: 0, miss: 0, saved: 0 };
    this.load();
  }

  get enabled() {
    return Boolean(this.file);
  }

  load() {
    this.map = new Map();
    if (!this.file) return this;
    this.#loadFile(this.file, { seed: false });
    /**
     * 自己还没有缓存时，把 onebot 的同名缓存当**种子**读进来（只读不写）。
     *
     * 同一个群、同一批图，之前识过的描述没必要再花钱识一遍。种子条目没有
     * `kind`/`emotion`（那是本插件才有的字段），所以它们会被渲染成「图片」，
     * 也不会冒出一堆"要不要收藏"的提示——旧图不打扰，新图才提示。
     */
    if (this.seed && this.map.size === 0) {
      const seeded = this.#loadFile(path.join(this.dir, SEED_FILE), { seed: true });
      if (seeded > 0) this.log(`识图缓存：从 onebot 的 ${SEED_FILE} 借用了 ${seeded} 条描述（只读）`);
    }
    return this;
  }

  /** 读一个缓存文件进内存，返回读到的条数。 */
  #loadFile(file, { seed }) {
    try {
      if (!file || !fs.existsSync(file)) return 0;
      const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
      const rows = raw && typeof raw === 'object' && raw.entries && typeof raw.entries === 'object' ? raw.entries : {};
      let n = 0;
      for (const [hash, entry] of Object.entries(rows)) {
        if (!entry || typeof entry !== 'object') continue;
        const text = String(entry.text ?? '').trim();
        if (!text) continue; // 空描述没意义，别占位
        if (this.map.has(String(hash))) continue;
        this.map.set(String(hash), {
          text,
          // 种子（onebot 的）没有这两个字段 → 当"未判定"，渲染成普通图片
          kind: entry.kind === 'meme' || entry.kind === 'image' ? entry.kind : null,
          emotion: Array.isArray(entry.emotion) ? entry.emotion.map(String).slice(0, 4) : [],
          at: Number(entry.at) || 0,
          ...(seed ? { seed: true } : {}),
        });
        n += 1;
      }
      return n;
    } catch (err) {
      this.log(`读识图缓存失败（当作空缓存）${file}：${err?.message ?? err}`);
      return 0;
    }
  }

  /** 查一条；命中会把 `at` 刷新（LRU 依据）。 */
  get(hash) {
    const key = String(hash ?? '');
    if (!key) return null;
    const hit = this.map.get(key);
    if (!hit) {
      this.stats.miss += 1;
      return null;
    }
    hit.at = Date.now();
    this.stats.hit += 1;
    return { ...hit, cached: true };
  }

  /** 写一条并落盘（失败只记日志，不影响这一轮）。 */
  set(hash, { text, kind = null, emotion = [] } = {}) {
    const key = String(hash ?? '');
    const body = String(text ?? '').trim();
    if (!key || !body) return false;
    this.map.set(key, {
      text: body,
      kind: kind === 'meme' || kind === 'image' ? kind : null,
      emotion: Array.isArray(emotion) ? emotion.map(String).slice(0, 4) : [],
      at: Date.now(),
    });
    this.stats.saved += 1;
    while (this.map.size > this.limit) {
      // 最久没用过的先丢（`at` 在 get 里会刷新，天然是 LRU）
      let oldestKey = null;
      let oldest = Infinity;
      for (const [k, v] of this.map) {
        if (v.at < oldest) {
          oldest = v.at;
          oldestKey = k;
        }
      }
      if (oldestKey == null) break;
      this.map.delete(oldestKey);
    }
    this.flush();
    return true;
  }

  /** 落盘（小文件，同步写；只在有新描述时发生，频率跟着"新图"走）。 */
  flush() {
    if (!this.file) return;
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const entries = Object.fromEntries(this.map);
      fs.writeFileSync(this.file, JSON.stringify({ version: 1, entries }), 'utf8');
    } catch (err) {
      this.log(`写识图缓存失败：${err?.message ?? err}`);
    }
  }

  /** 状态面板用。 */
  snapshot() {
    return { enabled: this.enabled, count: this.map.size, limit: this.limit, ...this.stats };
  }
}
