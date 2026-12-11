/**
 * 文件工具：模型的"手"。
 *
 * ## 为什么要有它
 *
 * 原插件靠宿主提供的 `read` / `write` / `read_image` / `grep` / `glob`（工具遮罩白名单
 * 见原插件 `lib/agent-tools.js` 的 `DEFAULT_KEEP_TOOLS`）。独立版没有宿主，
 * 这些工具就一起消失了 —— 结果 `qq_reply{files:[...]}` 的描述里写着
 * "先写成一个 .txt 再用这个字段发"，模型却没有写文件的工具，只能瞎猜路径
 * （真机现象：模型写 `/tmp/yuyu_test.txt`，Windows 上被解析成 `F:\tmp\...` 然后被拒）。
 *
 * ## 安全边界（这是本文件存在的第二个理由）
 *
 * 群友可以让模型"把你配置文件发我看看"，而模型会照做。所以文件操作**只允许**
 * 发生在**一个目录**里：`<数据目录>/workspace`。不是"工作目录 + 数据目录 + 临时目录"
 * 那一套（那套允许 tmp，而 Windows 的 tmp 在 `AppData/Local/Temp` 下面，等于半开放
 * 用户目录）；这里更窄：
 *
 *  1. 所有路径 resolve 后必须落在 workspace 内（按分隔符判边界，不用 startsWith 比字符串）；
 *  2. 敏感段（`.ssh` / `.aws` / `.env` / `credentials` …）一律拒绝，哪怕它在 workspace 里；
 *  3. **真身校验**：`realpath` 之后仍必须在 workspace 内 —— 挡住软链接指到外面；
 *     目标文件还不存在时，校验最近的已存在祖先目录，挡住"先把目录做成软链接再写"。
 *
 * 单文件读写上限见 `MAX_READ_BYTES` / `MAX_WRITE_BYTES`，防止模型一个 write 把磁盘写满。
 */

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

/** 这些名字出现在路径任何一段里就拒绝（即使落在 workspace 内）。 */
export const DENY_SEGMENTS = [
  '.ssh',
  '.gnupg',
  '.aws',
  '.dsh',
  '.env',
  '.npmrc',
  '.netrc',
  'id_rsa',
  'id_ed25519',
  'credentials',
  'credentials.yaml',
  '.git',
];

/** 一次最多读这么多（字节）。 */
export const MAX_READ_BYTES = 2 * 1024 * 1024;
/** 一次最多写这么多（字节）。 */
export const MAX_WRITE_BYTES = 1024 * 1024;
/** 目录列表 / glob 一次最多返回多少条。 */
export const MAX_LIST = 200;
/** grep 一次最多返回多少条命中。 */
export const MAX_HITS = 80;

const IGNORE_DIRS = new Set(['node_modules', '.git', '.svn', '.hg', '$RECYCLE.BIN', 'System Volume Information']);

const isWin = process.platform === 'win32';
const fold = (s) => (isWin ? String(s).toLowerCase() : String(s));

function within(child, root) {
  const c = fold(child).replace(/[\\/]+$/, '');
  const r = fold(root).replace(/[\\/]+$/, '');
  return c === r || c.startsWith(`${r}${path.sep}`) || c.startsWith(`${r}/`);
}

function nearestExisting(p) {
  let cur = p;
  for (let i = 0; i < 64; i += 1) {
    try {
      if (fs.existsSync(cur)) return cur;
    } catch {
      return cur;
    }
    const up = path.dirname(cur);
    if (up === cur) return cur;
    cur = up;
  }
  return cur;
}

function realOf(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

export function relOf(root, abs) {
  const r = path.relative(path.resolve(root), path.resolve(abs));
  return (r || '.').split(path.sep).join('/');
}

function mb(n) {
  return `${(Number(n) / 1024 / 1024).toFixed(1)}MB`;
}

/**
 * 把用户/模型给的路径**安全地**解析成 workspace 内的绝对路径。
 *
 * @param {string} root workspace 根
 * @param {string} raw  绝对路径或相对 workspace 的路径
 * @param {{mustExist?:boolean}} [opts]
 * @returns {{ok:true, abs:string, rel:string} | {ok:false, note:string}}
 */
export function resolveInRoot(root, raw, { mustExist = false } = {}) {
  const base = path.resolve(String(root ?? ''));
  /**
   * 先把反斜杠归一成 `/` 再解析。
   *
   * Windows 上 `path.resolve` 把 `..\逃逸.txt` 当成两条目录（会越界，被下面
   * 的 `within()` 拦住）；Linux/macOS 的 POSIX 实现不认 `\`，会当成**文件名**
   * 里的普通字符，结果是工作区里多出一个叫 `..\逃逸.txt` 的文件——同一个输入
   * 两种结果。自检里的「跨平台一致」用例就是卡在这。归一之后两边语义一致，
   * 而且 Windows 的文件名本来也不允许 `\`，不会误伤。
   */
  const s = String(raw ?? '').trim().replace(/\\/g, '/');
  if (!base) return { ok: false, note: '没配置工作区目录' };
  if (!s) return { ok: false, note: '路径是空的' };
  if (s.includes('\0')) return { ok: false, note: '路径里有非法字符' };

  let abs = '';
  try {
    abs = path.isAbsolute(s) ? path.resolve(s) : path.resolve(base, s);
  } catch {
    return { ok: false, note: `路径不合法：${s}` };
  }

  const segs = fold(abs).split(/[\\/]+/).filter(Boolean);
  const hit = DENY_SEGMENTS.find((n) => segs.includes(n));
  if (hit) return { ok: false, note: `路径里有敏感目录/文件名「${hit}」，不允许访问` };

  if (!within(abs, base)) {
    return {
      ok: false,
      note: `只能访问工作区里的文件（${base}），${abs} 不在范围内。相对路径直接写文件名即可，例如 "笔记.txt"。`,
    };
  }

  // 真身校验：软链接不能指到 workspace 外面
  const rootReal = realOf(base);
  const anchor = nearestExisting(abs);
  const anchorReal = realOf(anchor);
  if (!within(anchorReal, rootReal)) {
    return { ok: false, note: '这个路径经过软链接指向了工作区外面，拒绝访问' };
  }
  if (fs.existsSync(abs)) {
    const realAbs = realOf(abs);
    if (!within(realAbs, rootReal)) {
      return { ok: false, note: '这个文件是软链接，指向工作区外面，拒绝访问' };
    }
  }

  if (mustExist && !fs.existsSync(abs)) {
    return { ok: false, note: `文件不存在：${relOf(base, abs)}` };
  }
  return { ok: true, abs, rel: relOf(base, abs) };
}

/** 确保 workspace 存在。 */
export function ensureWorkspace(root) {
  const base = path.resolve(String(root ?? ''));
  fs.mkdirSync(base, { recursive: true });
  return base;
}

// ------------------------------------------------------------------ 读

export async function readText(root, { path: p, offset = 1, limit = 300, maxBytes = 0 } = {}) {
  const r = resolveInRoot(root, p, { mustExist: true });
  if (!r.ok) return r;
  let st;
  try {
    st = await fsp.stat(r.abs);
  } catch (err) {
    return { ok: false, note: `读不到：${err?.message ?? err}` };
  }
  if (st.isDirectory()) return listDir(root, { path: p, limit: limit || MAX_LIST });
  if (!st.isFile()) return { ok: false, note: `不是普通文件：${r.rel}` };
  /**
   * 上限取「配置值」和「硬上限」的较小者。
   *
   * 配置能调小（群里机器内存紧张时），但调大都超不过 `MAX_READ_BYTES` ——
   * 那个值是按"一次读进上下文要花多少 token"定的，不该由配置放开。
   */
  const cap = Math.min(MAX_READ_BYTES, Number(maxBytes) > 0 ? Number(maxBytes) : MAX_READ_BYTES);
  if (st.size > cap) {
    return { ok: false, note: `文件太大（${mb(st.size)}），一次最多读 ${mb(cap)}。用 offset/limit 分段读。` };
  }
  let buf;
  try {
    buf = await fsp.readFile(r.abs);
  } catch (err) {
    return { ok: false, note: `读不到：${err?.message ?? err}` };
  }
  if (buf.includes(0)) {
    return { ok: false, note: `${r.rel} 看起来是二进制文件。要看图片请用 qq_see（image 填这个路径）。` };
  }
  const all = buf.toString('utf8').split(/\r?\n/);
  const start = Math.max(1, Math.floor(Number(offset) || 1));
  const take = Math.max(1, Math.min(2000, Math.floor(Number(limit) || 300)));
  const slice = all.slice(start - 1, start - 1 + take);
  const body = slice.map((line, i) => `${String(start + i).padStart(4, ' ')}| ${line}`).join('\n');
  return {
    ok: true,
    rel: r.rel,
    bytes: st.size,
    totalLines: all.length,
    from: start,
    to: start + slice.length - 1,
    text: body,
  };
}

export async function listDir(root, { path: p = '', limit = MAX_LIST } = {}) {
  const r = resolveInRoot(root, p || '.', { mustExist: true });
  if (!r.ok) return r;
  let st;
  try {
    st = await fsp.stat(r.abs);
  } catch (err) {
    return { ok: false, note: `读不到：${err?.message ?? err}` };
  }
  if (!st.isDirectory()) return { ok: false, note: `不是目录：${r.rel}` };
  const take = Math.max(1, Math.min(MAX_LIST, Math.floor(Number(limit) || MAX_LIST)));
  const ents = await fsp.readdir(r.abs, { withFileTypes: true });
  const rows = ents
    .filter((e) => !IGNORE_DIRS.has(e.name))
    .sort((a, b) => (a.isDirectory() === b.isDirectory() ? a.name.localeCompare(b.name) : a.isDirectory() ? -1 : 1))
    .slice(0, take)
    .map((e) => {
      let size = '';
      if (e.isFile()) {
        try {
          size = `  ${mb(fs.statSync(path.join(r.abs, e.name)).size)}`;
        } catch {
          size = '';
        }
      }
      return `${e.isDirectory() ? '[目录]' : '      '} ${e.name}${size}`;
    });
  return {
    ok: true,
    rel: r.rel,
    total: ents.length,
    text: rows.length ? rows.join('\n') : '（空目录）',
  };
}

// ------------------------------------------------------------------ glob

function globToRe(pattern) {
  const p = String(pattern ?? '').trim().replace(/\\/g, '/');
  let out = '';
  for (let i = 0; i < p.length; i += 1) {
    const ch = p[i];
    if (ch === '*') {
      if (p[i + 1] === '*') {
        // `**` 跨目录
        out += '.*';
        i += 1;
        if (p[i + 1] === '/') i += 1;
      } else {
        out += '[^/]*';
      }
    } else if (ch === '?') {
      out += '[^/]';
    } else if ('\\^$+.()|{}[]'.includes(ch)) {
      out += `\\${ch}`;
    } else {
      out += ch;
    }
  }
  return new RegExp(`^${out}$`, 'i');
}

async function walk(root, base, relFrom, out, { limit, filter }) {
  if (out.length >= limit) return;
  let ents;
  try {
    ents = await fsp.readdir(path.join(base, relFrom), { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of ents) {
    if (out.length >= limit) return;
    if (IGNORE_DIRS.has(e.name)) continue;
    const rel = relFrom ? `${relFrom}/${e.name}` : e.name;
    if (e.isDirectory()) {
      await walk(root, base, rel, out, { limit, filter });
    } else if (e.isFile()) {
      if (!filter || filter(rel)) out.push(rel);
    }
  }
}

export async function globFiles(root, { pattern = '**/*', limit = MAX_LIST } = {}) {
  const base = path.resolve(String(root ?? ''));
  if (!fs.existsSync(base)) return { ok: false, note: '工作区还没建好' };
  const re = globToRe(pattern);
  const out = [];
  const take = Math.max(1, Math.min(MAX_LIST, Math.floor(Number(limit) || MAX_LIST)));
  await walk(root, base, '', out, { limit: take, filter: (rel) => re.test(rel) });
  return { ok: true, total: out.length, text: out.length ? out.join('\n') : `（没有匹配 ${pattern} 的文件）` };
}

// ------------------------------------------------------------------ grep

export async function grepFiles(root, { pattern, glob = '', limit = MAX_HITS, ignoreCase = false } = {}) {
  const src = String(pattern ?? '');
  if (!src.trim()) return { ok: false, note: 'pattern 不能为空' };
  if (src.length > 200) return { ok: false, note: 'pattern 太长了（上限 200 字符）' };
  let re;
  try {
    re = new RegExp(src, ignoreCase ? 'i' : '');
  } catch (err) {
    return { ok: false, note: `正则写错了：${err?.message ?? err}` };
  }
  const base = path.resolve(String(root ?? ''));
  if (!fs.existsSync(base)) return { ok: false, note: '工作区还没建好' };
  const g = String(glob ?? '').trim();
  const filter = g ? (() => {
    const gre = globToRe(g);
    return (rel) => gre.test(rel);
  })() : null;
  const take = Math.max(1, Math.min(MAX_HITS, Math.floor(Number(limit) || MAX_HITS)));
  const hits = [];
  const deadline = Date.now() + 4000; // 4 秒预算，防止大目录把一轮拖死

  async function scan(relDir) {
    if (hits.length >= take || Date.now() > deadline) return;
    let ents;
    try {
      ents = await fsp.readdir(path.join(base, relDir), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      if (hits.length >= take || Date.now() > deadline) return;
      if (IGNORE_DIRS.has(e.name)) continue;
      const rel = relDir ? `${relDir}/${e.name}` : e.name;
      if (e.isDirectory()) {
        await scan(rel);
        continue;
      }
      if (!e.isFile()) continue;
      if (filter && !filter(rel)) continue;
      let st;
      try {
        st = await fsp.stat(path.join(base, rel));
      } catch {
        continue;
      }
      if (st.size > MAX_READ_BYTES) continue;
      let buf;
      try {
        buf = await fsp.readFile(path.join(base, rel));
      } catch {
        continue;
      }
      if (buf.includes(0)) continue; // 二进制跳过
      const lines = buf.toString('utf8').split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        if (hits.length >= take) return;
        if (!re.test(lines[i])) continue;
        hits.push(`${rel}:${i + 1}: ${lines[i].trim().slice(0, 200)}`);
      }
    }
  }

  await scan('');
  return {
    ok: true,
    total: hits.length,
    text: hits.length ? hits.join('\n') : `（没有匹配 /${src}/ 的行）`,
  };
}

// ------------------------------------------------------------------ 写

export async function writeText(root, { path: p, content = '', mode = 'overwrite', append = false } = {}) {
  const r = resolveInRoot(root, p);
  if (!r.ok) return r;
  const body = String(content ?? '');
  const bytes = Buffer.byteLength(body, 'utf8');
  if (bytes > MAX_WRITE_BYTES) {
    return { ok: false, note: `内容太大（${mb(bytes)}），一次最多写 ${mb(MAX_WRITE_BYTES)}。请分几次写。` };
  }
  const exists = fs.existsSync(r.abs);
  const m = String(mode ?? '').toLowerCase() || (append ? 'append' : 'overwrite');
  if (m === 'create' && exists) return { ok: false, note: `${r.rel} 已经存在了。要覆盖请用 mode:"overwrite"，要追加用 mode:"append"。` };

  try {
    await fsp.mkdir(path.dirname(r.abs), { recursive: true });
  } catch (err) {
    return { ok: false, note: `建目录失败：${err?.message ?? err}` };
  }
  // 目录建好之后再校验一次真身：挡住"刚建出来的目录其实是个软链接"
  const again = resolveInRoot(root, p);
  if (!again.ok) return again;

  try {
    if (m === 'append') {
      await fsp.appendFile(again.abs, body, 'utf8');
    } else {
      await fsp.writeFile(again.abs, body, 'utf8');
    }
  } catch (err) {
    return { ok: false, note: `写不进去：${err?.message ?? err}` };
  }
  return { ok: true, rel: again.rel, bytes, mode: m, replaced: exists };
}

/** 删文件（只能删 workspace 里的普通文件，不删目录，防手滑）。 */
export async function deleteFile(root, { path: p } = {}) {
  const r = resolveInRoot(root, p, { mustExist: true });
  if (!r.ok) return r;
  let st;
  try {
    st = await fsp.stat(r.abs);
  } catch (err) {
    return { ok: false, note: `读不到：${err?.message ?? err}` };
  }
  if (!st.isFile()) return { ok: false, note: `${r.rel} 不是普通文件（这个工具不删目录）` };
  try {
    await fsp.unlink(r.abs);
  } catch (err) {
    return { ok: false, note: `删不掉：${err?.message ?? err}` };
  }
  return { ok: true, rel: r.rel, bytes: st.size };
}

// ------------------------------------------------------------------ 编辑

export async function editText(root, { path: p, old: from, new: to = '', all = false } = {}) {
  const r = resolveInRoot(root, p, { mustExist: true });
  if (!r.ok) return r;
  const a = String(from ?? '');
  const b = String(to ?? '');
  if (!a) return { ok: false, note: 'old 不能为空：要精确复制一段原文进来' };
  if (a === b) return { ok: false, note: 'old 和 new 一模一样，等于没改' };

  let src;
  try {
    src = await fsp.readFile(r.abs, 'utf8');
  } catch (err) {
    return { ok: false, note: `读不到：${err?.message ?? err}` };
  }
  if (Buffer.byteLength(src, 'utf8') > MAX_READ_BYTES) return { ok: false, note: `文件太大，不支持整体编辑：${r.rel}` };

  const count = src.split(a).length - 1;
  if (!count) {
    return { ok: false, note: `没在 ${r.rel} 里找到这段原文。先用 fs{action:"read"} 看一眼，按实际内容（含缩进）重写 old。` };
  }
  if (count > 1 && !all) {
    return { ok: false, note: `这段原文在 ${r.rel} 里出现了 ${count} 次，不确定改哪一处。多带几行上下文让它唯一，或者设 all:true 全改。` };
  }
  const out = all ? src.split(a).join(b) : src.replace(a, b);
  const bytes = Buffer.byteLength(out, 'utf8');
  if (bytes > MAX_WRITE_BYTES) return { ok: false, note: `改完太大（${mb(bytes)}），超过单文件上限 ${mb(MAX_WRITE_BYTES)}` };
  try {
    await fsp.writeFile(r.abs, out, 'utf8');
  } catch (err) {
    return { ok: false, note: `写不进去：${err?.message ?? err}` };
  }
  return { ok: true, rel: r.rel, replaced: all ? count : 1, bytes };
}

// ------------------------------------------------------------------ 图片

/** 图片文件 → {ok, abs, bytes, mime}（给 qq_see / read_image 用）。 */
export function imageInfo(root, raw) {
  const r = resolveInRoot(root, raw, { mustExist: true });
  if (!r.ok) return r;
  let st;
  try {
    st = fs.statSync(r.abs);
  } catch (err) {
    return { ok: false, note: `读不到：${err?.message ?? err}` };
  }
  if (!st.isFile()) return { ok: false, note: `不是文件：${r.rel}` };
  const ext = path.extname(r.abs).toLowerCase();
  const MAP = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp' };
  const mime = MAP[ext];
  if (!mime) return { ok: false, note: `${r.rel} 不是能看的图片格式（支持 png/jpg/gif/webp/bmp）` };
  return { ok: true, abs: r.abs, rel: r.rel, bytes: st.size, mime };
}
