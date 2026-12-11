/**
 * 表情缩图：PNG 走纯 JS（`png-scale.js`），JPEG/WebP 走 ffmpeg。
 *
 * 为什么分两条路：项目零依赖，不能引 sharp/canvas，PNG 自己解压缩放；
 * JPEG/WebP 没有解码器，**装了 ffmpeg 才缩，没装就保持原图**（不假装处理）。
 *
 * 用途只有一个：QQ 标成表情（`superFace` / faceType=6）的图，识图或直连
 * 上传前把最长边压到 512。表情看清楚就够，原图 2000×2000 和 512×512 在
 * 模型眼里几乎一样，但请求尺寸/流量差好几倍。普通图片一律不经过这里。
 *
 * **输出保持原格式**（JPEG→JPEG、WebP→WebP），不是一律转 PNG：
 * 低码率原图的 PNG 重编码可能反而更大，既费流量又费内存。转完再比一次
 * 字节数，**缩完反而更大就丢弃、保持原图**——宁可尺寸不缩，也不让文件变大。
 *
 * 动图（GIF/视频）不走这里——它们由 `anim.js` 抽帧拼图，尺寸由
 * `vision.anim.maxSheetPx` 控制。这里针对的是静态表情，以及识图管线里
 * 「动图判定失败」后剩下的 JPEG/WebP 表情（含动画 WebP，只取首帧，
 * 与视觉接口原本就只能看到首帧的行为一致）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { digestOf } from './media.js';
import { shrinkEmotePng } from './png-scale.js';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function sniff(buf) {
  if (!buf || buf.length < 8) return '';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
  return '';
}

/** 读 JPEG 的 SOF 段拿宽高（只扫描标记，不整图解码）。 */
function jpegSize(buf) {
  if (!buf || buf.length < 4 || buf[0] !== 0xff || buf[1] !== 0xd8) return null;
  let i = 2;
  while (i + 4 <= buf.length) {
    if (buf[i] !== 0xff) return null;
    let m = buf[i + 1];
    while (m === 0xff) { i += 1; m = buf[i + 1]; }
    if (m === 0xd8 || m === 0xd9) { i += 2; continue; }
    const len = buf.readUInt16BE(i + 2);
    const isSof = m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;
    if (isSof && i + 9 <= buf.length) {
      const h = buf.readUInt16BE(i + 5);
      const w = buf.readUInt16BE(i + 7);
      return w > 0 && h > 0 ? { width: w, height: h } : null;
    }
    if (len < 2) return null;
    i += 2 + len;
  }
  return null;
}

/** 读 WebP 画布宽高（VP8X 头；没有 VP8X 时读 VP8 帧头）。 */
function webpSize(buf) {
  if (!buf || buf.length < 16 || sniff(buf) !== 'webp') return null;
  let o = 12;
  while (o + 8 <= buf.length) {
    const id = buf.toString('ascii', o, o + 4);
    const size = buf.readUInt32LE(o + 4);
    const data = o + 8;
    if (id === 'VP8X' && size >= 10 && data + 10 <= buf.length) {
      const w = 1 + (buf[data + 4] | (buf[data + 5] << 8) | (buf[data + 6] << 16));
      const h = 1 + (buf[data + 7] | (buf[data + 8] << 8) | (buf[data + 9] << 16));
      return w > 0 && h > 0 ? { width: w, height: h } : null;
    }
    if (id === 'VP8 ' && size >= 10 && data + 10 <= buf.length) {
      const w = buf.readUInt16LE(data + 6) & 0x3fff;
      const h = buf.readUInt16LE(data + 8) & 0x3fff;
      return w > 0 && h > 0 ? { width: w, height: h } : null;
    }
    if (id === 'VP8L' && size >= 5 && data + 5 <= buf.length) {
      const b = buf.readUInt32LE(data + 1);
      const w = 1 + (b & 0x3fff);
      const h = 1 + ((b >> 14) & 0x3fff);
      return w > 0 && h > 0 ? { width: w, height: h } : null;
    }
    if (size < 1) return null;
    o = data + size + (size & 1);
  }
  return null;
}

function sizeOf(buf, kind) {
  if (kind === 'png') return null; // PNG 走纯 JS，不走这里
  if (kind === 'jpeg') return jpegSize(buf);
  if (kind === 'webp') return webpSize(buf);
  return null;
}

/** 真·探测：文件存在或 PATH 里能跑 `-version` 才算装了。 */
const probeCache = new Map();
export function probeFfmpeg(hint = '') {
  const key = String(hint ?? '');
  if (probeCache.has(key)) return probeCache.get(key);
  const named = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const cands = [];
  if (hint) cands.push(String(hint));
  cands.push(path.join(APP_ROOT, 'tools', named), path.join(APP_ROOT, 'bin', named), path.join(APP_ROOT, named), 'ffmpeg');
  let found = '';
  for (const c of cands) {
    try {
      execFileSync(c, ['-version'], { stdio: 'ignore', timeout: 5000, windowsHide: true });
      found = c;
      break;
    } catch {
      /* 试下一个 */
    }
  }
  probeCache.set(key, found);
  return found;
}

function readAt(file, max = 64 * 1024) {
  const fd = fs.openSync(file, 'r');
  try {
    const st = fs.fstatSync(fd);
    const buf = Buffer.alloc(Math.min(max, st.size));
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, n);
  } finally {
    try { fs.closeSync(fd); } catch { /* 忽略 */ }
  }
}

/**
 * 把表情图缩到最长边 `maxPx`。
 *
 * @param {string} localPath
 * @param {object} [opts]
 * @param {number}   [opts.maxPx=512]
 * @param {string}   [opts.cacheDir='']   缩好的图落这里（按内容哈希命名，重复出现只算一次）
 * @param {string}   [opts.ffmpegHint=''] 配置里的 ffmpeg 路径
 * @param {(m:string)=>void} [opts.log]
 * @param {(hint:string)=>string} [opts.lookup] 可注入的 ffmpeg 探测（测试用）
 * @param {(exe:string,args:string[])=>void} [opts.run] 可注入的执行器（测试用）
 * @returns {{ok:true,path:string,width:number,height:number,scaled:boolean,cached?:boolean,src?:string}|{ok:false,note:string}}
 */
export function shrinkEmoteImage(localPath, opts = {}) {
  const cap = Math.max(64, Number(opts.maxPx) || 512);
  let stat;
  try {
    stat = fs.statSync(localPath);
    if (!stat.isFile()) return { ok: false, note: '不是文件' };
  } catch (err) {
    return { ok: false, note: String(err?.message ?? err) };
  }

  let head;
  try {
    head = readAt(localPath, 16);
  } catch (err) {
    return { ok: false, note: String(err?.message ?? err) };
  }
  const kind = sniff(head);
  if (kind === 'png') return shrinkEmotePng(localPath, { maxPx: cap, cacheDir: opts.cacheDir });
  if (kind !== 'jpeg' && kind !== 'webp') return { ok: false, note: '不是 PNG/JPEG/WebP（保持原图）' };

  const lookup = opts.lookup ?? probeFfmpeg;
  const ffmpeg = lookup(String(opts.ffmpegHint ?? ''));
  if (!ffmpeg) return { ok: false, note: '没装 ffmpeg（JPEG/WebP 保持原图）' };

  let dir = String(opts.cacheDir ?? '') || path.dirname(localPath);
  const digest = digestOf(localPath);
  const out = path.join(dir, `${digest}-${cap}-ff.${kind === 'jpeg' ? 'jpg' : 'webp'}`);
  if (fs.existsSync(out)) {
    const sz = sizeOf(readAt(out), kind);
    if (sz) {
      opts.log?.(`表情缩图命中缓存 ${path.basename(localPath)} → ${sz.width}×${sz.height}`);
      return { ok: true, path: out, width: sz.width, height: sz.height, scaled: true, cached: true, src: kind };
    }
  }
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    dir = path.dirname(localPath);
  }

  /**
   * 缩放参数：目标框是「各边取 min(cap, 原边)」，再 force_original_aspect_ratio
   * =decrease 保持比例——小图不会被放大，大图最长边落到 cap。
   * `\,` 是 ffmpeg 滤镜语法里迷你表达式内的逗号转义，不能写成裸逗号。
   */
  const vf = `scale=min(${cap}\\,iw):min(${cap}\\,ih):force_original_aspect_ratio=decrease:flags=lanczos`;
  const argsFor = (outFile) => [
    '-hide_banner', '-loglevel', 'error', '-y',
    '-i', localPath,
    '-vf', vf,
    '-frames:v', '1',
    ...(kind === 'jpeg' ? ['-q:v', '5'] : ['-c:v', 'libwebp', '-quality', '80', '-compression_level', '4']),
    '-f', 'image2',
    outFile,
  ];
  const runIt = (outFile) => {
    try {
      const args = argsFor(outFile);
      if (opts.run) opts.run(ffmpeg, args);
      else execFileSync(ffmpeg, args, { stdio: 'ignore', timeout: 20000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
      return true;
    } catch (err) {
      try { fs.rmSync(outFile, { force: true }); } catch { /* 清不掉就算了 */ }
      opts.log?.(`表情缩图失败 ${path.basename(localPath)}：${String(err?.message ?? err).split('\n')[0]}`);
      return false;
    }
  };

  let okRun = runIt(out);
  let realOut = out;
  if (!okRun && kind === 'webp') {
    // 少数 ffmpeg 构建没带 libwebp 编码器：退回 PNG，尺寸照样能缩
    realOut = path.join(dir, `${digest}-${cap}-ff.png`);
    okRun = (() => {
      try {
        const args = [
          '-hide_banner', '-loglevel', 'error', '-y',
          '-i', localPath,
          '-vf', vf,
          '-frames:v', '1',
          '-f', 'image2',
          realOut,
        ];
        if (opts.run) opts.run(ffmpeg, args);
        else execFileSync(ffmpeg, args, { stdio: 'ignore', timeout: 20000, windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
        return true;
      } catch {
        try { fs.rmSync(realOut, { force: true }); } catch { /* 忽略 */ }
        return false;
      }
    })();
  }
  if (!okRun) return { ok: false, note: 'ffmpeg 转码失败（保持原图）' };

  const outKind = realOut === out ? kind : 'png';
  let outStat;
  let sz = null;
  try {
    outStat = fs.statSync(realOut);
    const buf = readAt(realOut);
    sz = outKind === 'png' ? null : sizeOf(buf, outKind);
    if (outKind === 'png') {
      // 只读 IHDR，别为了日志整图解码
      const w = buf.length >= 24 ? buf.readUInt32BE(16) : 0;
      const h = buf.length >= 24 ? buf.readUInt32BE(20) : 0;
      sz = w > 0 && h > 0 ? { width: w, height: h } : null;
    }
  } catch { /* 下面统一处理 */ }

  if (!sz) {
    try { fs.rmSync(realOut, { force: true }); } catch { /* 忽略 */ }
    return { ok: false, note: 'ffmpeg 没生成可用的图片（保持原图）' };
  }
  /**
   * 关键一步：缩完反而更大就丢弃。
   *
   * 用户 m07481 提的正是这个：低码率原图（比如 2000×2000 的 WebP 只有 40KB）
   * 重编码成 512 的新文件，码率一高，字节数可能反超——省了尺寸却费了流量
   * 和内存。这里比一次字节数，不划算就保持原图。
   */
  if (outStat.size >= stat.size) {
    try { fs.rmSync(realOut, { force: true }); } catch { /* 忽略 */ }
    opts.log?.(
      `表情缩图放弃 ${path.basename(localPath)}：缩后 ${Math.round(outStat.size / 1024)}KB 不小于原图 ${Math.round(stat.size / 1024)}KB`,
    );
    return { ok: false, note: `缩图后反而更大（${Math.round(outStat.size / 1024)}KB ≥ ${Math.round(stat.size / 1024)}KB），保持原图` };
  }
  opts.log?.(
    `表情缩图 ${path.basename(localPath)}（${kind}）→ ${sz.width}×${sz.height}，` +
      `${Math.round(stat.size / 1024)}KB → ${Math.round(outStat.size / 1024)}KB`,
  );
  return { ok: true, path: realOut, width: sz.width, height: sz.height, scaled: true, src: outKind === 'png' ? 'webp' : kind };
}
