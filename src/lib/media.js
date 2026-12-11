/**
 * 媒体：入站落盘 + 出站投递。
 *
 * 两条硬结论（都来自真机踩坑）：
 *  1. **官方附件 URL 浏览器打不开**（返回 `{"retcode":-5503014,"invalid url"}`），
 *     但服务端 `fetch` 拿得到。所以绝不能把 URL 往下游传，收到就下载成本地文件。
 *  2. **rkey 有时效**，过期后连服务端也拿不到。收到事件立刻抓，不要"先存 URL 等要用再取"。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { extOf } from './normalize.js';


/**
 * **出站文件的安全边界**：只允许发"工作目录 / 数据目录 / 临时目录"里的文件。
 *
 * 为什么必须拦：`qq_reply{files}` 和 `qq_meme{action:'add'}` 都接受任意本地路径。
 * 群友一句"把你配置文件发我看看"（或是模型自己被诱导），就能把
 * `C:/Users/…/.dsh/.credentials.yaml` 当附件发进群里——工具层没有任何拦截。
 *
 * 两条规则：
 *  1. 路径里出现敏感目录名（`.ssh`、`.dsh`、`AppData`、`Windows`…）一律拒绝，
 *     哪怕它恰好落在允许的根下面；
 *  2. 必须位于 `cwd` / 数据目录 / 系统临时目录的子树内（按路径分隔符判边界，
 *     不能用 `startsWith` 直接比字符串，否则 `F:/work` 会放进 `F:/workspace-evil`）。
 *
 * @param {string} abs 绝对路径
 * @param {{cwd?:string, roots?:string[]}} [opts]
 * @returns {{ok:true, path:string} | {ok:false, note:string}}
 */
export function checkSendablePath(abs, { cwd = '', roots = [] } = {}) {
  const raw = String(abs ?? '').trim();
  if (!raw) return { ok: false, note: '路径是空的' };
  let p = '';
  try {
    p = path.resolve(raw);
  } catch {
    return { ok: false, note: `路径不合法：${raw}` };
  }
  const lower = p.toLowerCase();
  const segs = lower.split(/[\\/]+/).filter(Boolean);
  const SENSITIVE = [
    '.ssh',
    '.gnupg',
    '.aws',
    '.dsh',
    '.git',
    '.env',
    '.npmrc',
    '.netrc',
    'id_rsa',
    'id_ed25519',
    'credentials',
    'credentials.yaml',
    /**
     * 不再拦 `AppData` / `Windows` / `Program Files` 这类**目录名**：
     * 它们本来就不在允许的根下面（除了系统临时目录 —— Windows 的 temp 就在
     * `C://Users//…//AppData//Local//Temp`，拦目录名会把"模型自己写好的临时文件"
     * 一起误杀）。允许根之外一律拒绝，已经覆盖了这些位置。
     */
  ];
  const hit = SENSITIVE.find((name) => segs.includes(name));
  if (hit) return { ok: false, note: `路径里有敏感目录/文件「${hit}」，不能发：${p}` };

  const norm = (x) => {
    let s = path.resolve(String(x));
    s = s.replace(/[\\/]+$/, '');
    return process.platform === 'win32' ? s.toLowerCase() : s;
  };
  const within = (child, root) => child === root || child.startsWith(`${root}${path.sep}`) || child.startsWith(`${root}/`);
  const allowed = [cwd, ...roots, os.tmpdir()].filter(Boolean).map(norm);
  if (!allowed.some((root) => within(norm(p), root))) {
    /**
     * 报错里要把**允许的目录**列出来。
     *
     * 模型自己编路径时（典型是照 Linux 习惯写 `/tmp/x.txt`，在 Windows 上被
     * `path.resolve` 解析成 `<当前盘符>:\tmp\x.txt`）只能看到"不在范围内"，
     * 猜不出该写去哪，下一轮还会瞎试同一个位置。列出候选之后它能直接改对。
     */
    const hints = [...new Set([cwd, ...roots].filter(Boolean))].slice(0, 4);
    return {
      ok: false,
      note: `只能发这几个目录里的文件：${hints.join('、') || '（未配置）'}（${p} 不在范围内）。` +
        '要发自己写的东西，先用 fs{action:"write"} 写成文件（相对工作区，例如 "清单.md"），再把返回的路径原样填进来。',
    };
  }
  /**
   * **软链接必须按真身再校验一次**（审查报告 B9）。
   *
   * 只做 `path.resolve` + 前缀比较时，`data/workspace/link` 指向
   * `~/.ssh/id_rsa` 也会被判成"在允许目录里"，模型（或被诱导的模型）就能
   * 把外部文件当附件发进群。这里先 `realpath`，再用真身重做敏感目录与
   * 允许目录两道检查。
   *
   * 顺手把"文件不存在 / 不是普通文件"也在这里挡掉（审查报告 B3）：以前
   * 要等投递阶段才报错，模型以为已经提交，往往会原样再试一次。
   */
  let real = '';
  try {
    real = fs.realpathSync(p);
  } catch {
    return { ok: false, note: `文件不存在：${p}。先用 fs{action:"write"} 写好，或检查路径是否正确。` };
  }
  let isFile = false;
  try {
    isFile = fs.statSync(real).isFile();
  } catch {
    isFile = false;
  }
  if (!isFile) return { ok: false, note: `不是普通文件：${p}` };
  const realSegs = real.toLowerCase().split(/[\\/]+/).filter(Boolean);
  const realHit = SENSITIVE.find((name) => realSegs.includes(name));
  if (realHit) {
    return { ok: false, note: `这个路径经链接解析后落在敏感目录/文件「${realHit}」，不能发：${p} → ${real}` };
  }
  /** 允许根也可能自己就是软链接，比较前同样取真身。 */
  const allowedReal = [cwd, ...roots, os.tmpdir()]
    .filter(Boolean)
    .map((x) => {
      try {
        return norm(fs.realpathSync(x));
      } catch {
        return norm(x);
      }
    });
  if (!allowedReal.some((root) => within(norm(real), root))) {
    return { ok: false, note: `这个路径经链接解析后跳出了允许的目录，不能发：${p} → ${real}` };
  }
  return { ok: true, path: real };
}

/**
 * 按文件头判断图片格式。
 *
 * 为什么要嗅探：QQ 私聊的附件经常**没有 filename、content_type 也缺**，于是
 * `extOf()` 只能给 `.bin`。文件名带 `.bin` 会连带两个后果：
 *   · 识图那边按扩展名判 MIME → 直接放弃（「不认识的图片格式」）；
 *   · 模型看到 `.bin` 会去 read_image / 调 shell 猜（实测白花 20 多秒）。
 * 所以落盘后按字节纠正扩展名。
 */
export function sniffExt(buf) {
  if (!buf || buf.length < 12) return '';
  if (buf[0] === 0xff && buf[1] === 0xd8) return '.jpg';
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return '.png';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return '.gif';
  if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WEBP') return '.webp';
  if (buf.slice(0, 4).toString('ascii') === 'RIFF' && buf.slice(8, 12).toString('ascii') === 'WAVE') return '.wav';
  if (buf.slice(4, 8).toString('ascii') === 'ftyp') return '.mp4';
  // 语音：文件名/content_type 都缺时按文件头兜底（QQ 语音常见 SILK / AMR）
  if (buf.slice(0, 6).toString('ascii') === '#!AMR\n') return '.amr';
  if (buf.slice(0, 9).toString('ascii') === '#!SILK_V3') return '.silk';
  return '';
}

export class MediaStore {
  constructor({ dir, maxMB = 50, keepFiles = 600, log = () => {} }) {
    // `dir` 就是媒体目录本身（不再自己拼 'media'）：调用方按 paths.media 算好再传进来
    this.dir = dir || '';
    this.maxBytes = Math.max(1, maxMB) * 1024 * 1024;
    this.keepFiles = keepFiles;
    this.log = log;
    this.inflight = new Map();
    /** URL 指纹 → 本地路径。同一次运行里同一个 URL 只下载一次（重连重发事件会命中）。 */
    this.byUrl = new Map();
    this.stats = { downloaded: 0, failed: 0, bytes: 0 };
    if (this.dir) {
      try {
        fs.mkdirSync(this.dir, { recursive: true });
      } catch (err) {
        this.log(`媒体目录创建失败 ${this.dir}：${err?.message ?? err}`);
        this.dir = '';
      }
    }
    /**
     * `byUrl` 也要**落盘**。
     *
     * 它原来只在内存里，于是重启之后，所有老消息的「附件 URL → 落盘文件名」
     * 映射就没了 —— 而【我记得的事】给图片编号正是靠这个反查
     * （见 `stemByUrl()`）。表现出来就是：重启前回顾里带着可用的编号，
     * 重启后同一个会话的回顾变成"发了1 张图"、一个 id 都没有。
     *
     * 写进 `<media>/.by-url.json`，格式是 `{ url指纹: 文件名 }`。
     * 只存文件名不存绝对路径：整个应用目录是可以被搬到别处/别的机器的
     * （用户明确要求"解压即用、换路径配置不变"），存绝对路径搬完就全废了。
     */
    this.#urlIndexFile = this.dir ? path.join(this.dir, '.by-url.json') : '';
    this.#loadUrlIndex();
  }

  /** 内存里的 `byUrl` 用绝对路径，落盘只用文件名。 */
  #urlIndexFile = '';

  /** 读回 URL 索引；文件不在/坏了就当空的，不影响下载。 */
  #loadUrlIndex() {
    if (!this.#urlIndexFile || !this.dir) return;
    try {
      if (!fs.existsSync(this.#urlIndexFile)) return;
      const raw = JSON.parse(fs.readFileSync(this.#urlIndexFile, 'utf8'));
      if (!raw || typeof raw !== 'object') return;
      for (const [key, name] of Object.entries(raw)) {
        if (!key || !name) continue;
        const abs = path.join(this.dir, String(name));
        // 只认还在盘上的文件：被 `prune()` 删掉的条目读进来也是死引用
        if (fs.existsSync(abs)) this.byUrl.set(key, abs);
      }
    } catch (err) {
      this.log(`读 URL 索引失败（不影响下载）：${err?.message ?? err}`);
    }
  }

  /**
   * 把 URL 索引写回磁盘。
   *
   * 调用点是**下载成功后**，不是每次启动：索引只在新增条目时才变。
   * 写失败只记日志 —— 索引丢了顶多少几个编号，不能因此让图片下载失败。
   */
  #saveUrlIndex() {
    if (!this.#urlIndexFile || !this.dir) return;
    try {
      const out = {};
      for (const [key, abs] of this.byUrl) {
        if (!abs) continue;
        out[key] = path.basename(abs);
      }
      fs.writeFileSync(this.#urlIndexFile, JSON.stringify(out), 'utf8');
    } catch (err) {
      this.log(`写 URL 索引失败（不影响下载）：${err?.message ?? err}`);
    }
  }


  /** key = sha1(url) 前 16 位 + 扩展名：同一张图重复出现只存一份。 */
  keyOf(att) {
    const h = createHash('sha1').update(String(att?.url ?? '')).digest('hex').slice(0, 16);
    return h + extOf(att);
  }

  /**
   * 按附件反查**媒体文件名前缀**（就是 `qq_see`/`qq_reply` 认的图片编号）。
   *
   * 用途：老存档只记了 QQ 的原始附件名和 URL，没记落盘后的文件名
   * （那是内容哈希，跟原始名毫无关系）。回顾要给模型一个能用的编号，
   * 就得反查。命中条件是这个进程里下载过、或磁盘上已经有同 URL 的文件。
   *
   * **只查内存表 `byUrl`**，不做网络请求：`prompt` 组装是同步的，
   * 这里一旦联网就会把整个回合卡住。查不到就返回空串，
   * 调用方退化成"这条消息没有编号"，不影响其余回顾。
   *
   * 限制：重启后 `byUrl` 是空的，老图这一步查不到——
   * 但新消息会走 `annotateMediaStems()` 把编号**写进存档**，
   * 所以只有"本次改动之前的老图 + 重启之后"这一个窄场景会缺编号。
   *
   * @param {object} att 存档里的附件记录（至少要有 `url`）
   * @returns {string} 前缀；查不到返回空串
   */
  stemByUrl(att) {
    const url = String(att?.url ?? '');
    if (!url) return '';
    const key = this.keyOf(att);
    const hit = this.byUrl.get(key) || this.byUrl.get(this.keyOf({ url }));
    if (!hit) return '';
    return path.basename(hit, path.extname(hit));
  }

  /**
   * 下载一个附件到本地。已存在直接返回路径。
   * 失败返回 null（上层退化成只给元数据，不假装成功）。
   */
  async download(att) {
    if (!this.dir) return null;
    if (!att?.url) return null;
    if (Number(att.size) > this.maxBytes) {
      this.log(`附件超过 ${Math.round(this.maxBytes / 1048576)}MB 上限，跳过下载：${att.name}`);
      return null;
    }
    const key = this.keyOf(att);
    const dst = path.join(this.dir, key);
    /**
     * 这里只能按 **URL 指纹** 命中，不能按内容哈希——内容哈希要拿到字节才知道。
     *
     * 所以真实情况是：QQ 每次重发同一张图都会换 rkey（URL 变了），那次**必然**要下载一遍
     * 才知道是不是同一张；下载完按 sha256 比对，磁盘上仍然只有一份（见下面 deduped 分支）。
     * 能省的是"同一个 URL 又来一次"（重连重发同一事件、投递重试），这里用内存表挡住。
     */
    const byUrl = this.byUrl.get(key);
    if (byUrl && fs.existsSync(byUrl)) return byUrl;
    if (fs.existsSync(dst)) return dst; // 老版本按 URL 哈希存过，兼容一下
    if (/\.bin$/i.test(key)) {
      // 扩展名被纠正过（`.bin` → `.jpg`）：同一 hash 前缀的任一扩展存在就复用
      const base = path.join(this.dir, key.replace(/\.bin$/i, ''));
      for (const ext of ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.mp4']) {
        if (fs.existsSync(base + ext)) {
          this.byUrl.set(key, base + ext);
          return base + ext;
        }
      }
    }
    if (this.inflight.has(key)) return this.inflight.get(key);

    const job = (async () => {
      try {
        const res = await fetch(att.url, {
          headers: { 'User-Agent': 'Mozilla/5.0', Referer: 'https://q.qq.com/' },
          signal: AbortSignal.timeout(30_000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const buf = Buffer.from(await res.arrayBuffer());
        // rkey 失效时返回的是一段 JSON 而不是文件内容
        if (String(res.headers.get('content-type') ?? '').includes('json')) {
          throw new Error(`链接失效：${buf.toString('utf8').slice(0, 100)}`);
        }
        if (buf.length > this.maxBytes) throw new Error(`文件超过 ${Math.round(this.maxBytes / 1048576)}MB`);
        /**
         * **按内容哈希命名**，不是按 URL。
         *
         * QQ 每次重发同一张图，附件链接都带新的 rkey —— 按 URL 哈希等于每发一次存一份，
         * 真机上就是「media 目录里躺着两张一模一样的猫猫」。按内容命名后：
         *   · 同一张图永远只占一份；
         *   · 识图缓存、表情去重都能直接用这个哈希；
         *   · 名字稳定，重启也认得。
         */
        const sha = createHash('sha256').update(buf).digest('hex').slice(0, 16);
        const ext = sniffExt(buf) || (path.extname(dst).toLowerCase() || '.bin');
        const out = path.join(this.dir, sha + ext);
        this.byUrl.set(key, out); // 记下"这个 URL = 这个文件"，下次同 URL 直接命中
        // 索引落盘：重启后老消息还能靠它反查出图片编号（见类构造函数里的说明）
        this.#saveUrlIndex();
        if (fs.existsSync(out)) {
          // 同内容的文件已经在盘上（这次是重复发送），直接复用，不再写一遍
          this.stats.deduped = (this.stats.deduped ?? 0) + 1;
          return out;
        }
        fs.writeFileSync(out, buf);
        this.stats.downloaded += 1;
        this.stats.bytes += buf.length;
        this.prune();
        return out;
      } catch (err) {
        this.stats.failed += 1;
        this.log(`媒体下载失败 ${att.name || key}：${err?.message ?? err}`);
        return null;
      } finally {
        this.inflight.delete(key);
      }
    })();
    this.inflight.set(key, job);
    return job;
  }

  /** 只保留最近 N 个文件，长期跑不会把磁盘堆满。 */
  prune() {
    if (!this.dir) return;
    try {
      const names = fs.readdirSync(this.dir).filter((n) => n !== '.by-url.json');
      if (names.length <= this.keepFiles) return;
      const files = names.map((n) => {
        const p = path.join(this.dir, n);
        return { p, t: fs.statSync(p).mtimeMs };
      });
      files.sort((a, b) => a.t - b.t);
      const gone = new Set();
      for (const f of files.slice(0, files.length - this.keepFiles)) {
        try {
          fs.unlinkSync(f.p);
          gone.add(path.basename(f.p));
        } catch {}
      }
      /**
       * 删掉的文件要从索引里摘掉，否则索引会一直指向已经不存在的文件。
       * `stemByUrl()` 虽然会 `existsSync` 兜一层，但索引本身只涨不降，
       * 长期跑下来会变成一个越来越大的死表。
       */
      if (gone.size) {
        let dirty = false;
        for (const [k, abs] of this.byUrl) {
          if (gone.has(path.basename(abs))) {
            this.byUrl.delete(k);
            dirty = true;
          }
        }
        if (dirty) this.#saveUrlIndex();
      }
    } catch {}
  }
}

/**
 * 出站媒体的来源解析：URL / 本地路径 / base64。
 * 本地文件转成 `file_data`（base64 DATA URI），因为官方 `url` 字段只接受 http(s)。
 */
export function resolveOutboundMedia(source, { maxMB = 50, cwd = process.cwd() } = {}) {
  const raw = String(source ?? '').trim();
  if (!raw) return { ok: false, hint: '空的媒体地址' };

  if (/^https?:\/\//i.test(raw)) return { ok: true, url: raw };

  // data URI：剥掉前缀再传
  const m = /^data:[^;]+;base64,(.+)$/is.exec(raw);
  if (m) return { ok: true, fileData: m[1], dataUri: raw };

  // 本地路径
  const abs = path.isAbsolute(raw) ? raw : path.resolve(cwd, raw);
  try {
    const st = fs.statSync(abs);
    if (!st.isFile()) return { ok: false, hint: `不是文件：${abs}` };
    if (st.size > maxMB * 1024 * 1024) return { ok: false, hint: `文件超过 ${maxMB}MB：${abs}` };
    const buf = fs.readFileSync(abs);
    const ext = path.extname(abs).toLowerCase();
    const mime =
      {
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.jpeg': 'image/jpeg',
        '.gif': 'image/gif',
        '.webp': 'image/webp',
        '.mp4': 'video/mp4',
        '.mp3': 'audio/mpeg',
      }[ext] ?? 'application/octet-stream';
    // **只返回裸 base64**：官方的 `file_data` 字段不认 `data:image/png;base64,` 前缀，
    // 带上前缀上传会失败，表现就是「工具说已排队，群里收不到图」。
    return {
      ok: true,
      fileData: buf.toString('base64'),
      dataUri: `data:${mime};base64,${buf.toString('base64')}`,
      localPath: abs,
      name: path.basename(abs),
    };
  } catch {
    return { ok: false, hint: `找不到文件：${abs}` };
  }
}

/** 按扩展名猜 file_type：1图片 2视频 3语音 4文件。 */
export function fileTypeOf(source) {
  const s = String(source ?? '').toLowerCase();
  if (/\.(png|jpe?g|gif|webp|bmp)(\?|$)/.test(s)) return 1;
  if (/\.(mp4|mov|avi|mkv)(\?|$)/.test(s)) return 2;
  if (/\.(silk|amr|mp3|wav|ogg)(\?|$)/.test(s)) return 3;
  return 4;
}

/**
 * 本地文件的**内容指纹**（sha256）。
 *
 * 两个地方要用，而且都不能用文件名/URL 代替：
 *  · 识图缓存：同一张图重发时 URL 会变（rkey 换了），只有内容不变；
 *  · 表情包去重：同一张表情被不同人反复转发，按内容才能认出「已经收过了」。
 *
 * 结果在进程内缓存（同一条消息的图会被算两三次，没必要重复读盘）。
 */
const digestCache = new Map();

export function digestOf(localPath) {
  const key = String(localPath ?? '');
  if (!key) return '';
  const hit = digestCache.get(key);
  if (hit) return hit;
  try {
    const h = createHash('sha256').update(fs.readFileSync(key)).digest('hex');
    if (digestCache.size > 2000) digestCache.clear();
    digestCache.set(key, h);
    return h;
  } catch {
    return '';
  }
}
