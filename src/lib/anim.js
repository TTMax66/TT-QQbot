/**
 * 动图 / 视频抽帧：把「会动的东西」压成一张能看懂的拼图。
 *
 * 为什么需要它：视觉模型（以及绝大多数 OpenAI 兼容接口）对 GIF/视频**只取第一帧**，
 * 于是「发个动图」在模型眼里永远是一张静止图——动作、表情变化、视频里发生了什么
 * 全都丢了。这里把动图按时间抽若干帧，拼成一张网格图（每格左上角标了帧号和时刻），
 * 再交给视觉模型：一次请求就能看懂「先这样、再那样」。
 *
 * 两条实现路径：
 *   · **GIF：纯 JS 解码**（LZW + 逐帧合成），不依赖任何外部程序，解压即用；
 *   · **视频：走 ffmpeg**（找不到就如实说看不了，绝不假装看过）。
 *     ffmpeg 放应用目录的 `tools/` 或 `bin/` 下、或者 PATH 里都能被找到。
 *
 * 抽帧策略（用户要的口径）：
 *   短动图取「开头 / 中间 / 结尾」3 帧；长动图在这 3 帧之外，每隔 `intervalSec`
 *   再补一帧，总数不超过 `maxFrames`。既不漏掉动作的首尾，也不至于把一个 10 秒的
 *   动图拆成 100 张图烧钱。
 *
 * 内存纪律：GIF 先**只解析结构**（不 LZW 解码），算出要哪几帧，再解一遍、只留
 * 选中的那几张 RGBA。否则一张 1000×1000 / 300 帧的动图要吃掉 1.2GB。
 */

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

// ---------------------------------------------------------------- LZW

/**
 * GIF 的 LZW 解码。
 *
 * 用「前缀 + 后缀」两张表代替真正的字典（省掉每帧上千次数组分配），
 * 输出时沿前缀链回溯到根、压栈再倒出来。
 *
 * @param {number} minCodeSize 最小码长（GIF 数据块第一个字节）
 * @param {Buffer} src         LZW 数据（已拼掉子块头）
 * @param {number} pixelCount  这一帧有多少像素
 * @returns {Uint8Array}       调色板下标
 */
export function lzwDecode(minCodeSize, src, pixelCount) {
  const out = new Uint8Array(pixelCount);
  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;

  const prefix = new Int32Array(4096);
  const suffix = new Uint8Array(4096);
  const stack = new Uint8Array(4097);

  let codeSize = minCodeSize + 1;
  let nextCode = eoiCode + 1;
  let prevCode = -1;

  for (let i = 0; i < clearCode; i++) {
    prefix[i] = -1;
    suffix[i] = i;
  }

  let bitBuf = 0;
  let bitCnt = 0;
  let bytePos = 0;
  let outPos = 0;

  const readCode = () => {
    while (bitCnt < codeSize) {
      if (bytePos >= src.length) return -1;
      bitBuf |= src[bytePos++] << bitCnt;
      bitCnt += 8;
    }
    const c = bitBuf & ((1 << codeSize) - 1);
    bitBuf >>>= codeSize;
    bitCnt -= codeSize;
    return c;
  };

  while (outPos < pixelCount) {
    const code = readCode();
    if (code < 0 || code === eoiCode) break;
    if (code === clearCode) {
      codeSize = minCodeSize + 1;
      nextCode = eoiCode + 1;
      prevCode = -1;
      continue;
    }
    // 清空后的第一个码必须是字面量（规范如此；出现别的说明数据坏了）
    if (prevCode === -1) {
      if (code >= clearCode) break;
      out[outPos++] = suffix[code];
      prevCode = code;
      continue;
    }

    /**
     * KwKwK：编码器可以引用「正在定义的那一条」。此时它等于
     * 「上一串 + 上一串的首字符」，所以先按上一串展开、再补一个首字符。
     */
    const kwkwk = code === nextCode;
    if (!kwkwk && code > nextCode) break; // 数据损坏，别硬解出一堆垃圾

    let sp = 0;
    let c = kwkwk ? prevCode : code;
    while (c !== -1 && sp < 4096) {
      stack[sp++] = suffix[c];
      c = prefix[c];
    }
    const firstChar = stack[sp - 1];
    while (sp > 0 && outPos < pixelCount) out[outPos++] = stack[--sp];
    if (kwkwk && outPos < pixelCount) out[outPos++] = firstChar;

    if (nextCode < 4096) {
      prefix[nextCode] = prevCode;
      suffix[nextCode] = firstChar;
      nextCode += 1;
      if (nextCode === 1 << codeSize && codeSize < 12) codeSize += 1;
    }
    prevCode = code;
  }
  return out;
}

// ---------------------------------------------------------------- GIF 解析

/** 隔行 GIF 的扫描行顺序（存储顺序 → 真实行号）。 */
function interlaceOrder(h) {
  const order = [];
  for (const [start, step] of [
    [0, 8],
    [4, 8],
    [2, 4],
    [1, 2],
  ]) {
    for (let y = start; y < h; y += step) order.push(y);
  }
  return order;
}

/** 是不是 GIF（按文件头，不信扩展名）。 */
export function isGif(buf) {
  if (!buf || buf.length < 13) return false;
  const sig = buf.toString('ascii', 0, 6);
  return sig === 'GIF87a' || sig === 'GIF89a';
}

/**
 * 只解析结构，不做 LZW 解码（几毫秒）。
 *
 * 返回的每一帧都带着自己的 `data`（Buffer 视图，不复制字节），
 * 由调用方决定要不要真解。
 *
 * @returns {{width:number,height:number,frames:Array,loops:number,durationMs:number}}
 */
export function parseGif(buf) {
  if (!isGif(buf)) throw new Error('不是 GIF 文件');
  const width = buf.readUInt16LE(6);
  const height = buf.readUInt16LE(8);
  const packed = buf[10];
  const gctFlag = (packed & 0x80) !== 0;
  const gctSize = gctFlag ? 3 * (1 << ((packed & 0x07) + 1)) : 0;
  let pos = 13;
  let gct = null;
  if (gctFlag) {
    gct = buf.subarray(pos, pos + gctSize);
    pos += gctSize;
  }

  const frames = [];
  let gce = null;
  let loops = 0;

  /** 跳过一串子块（以 0x00 结尾）。 */
  const skipSubBlocks = () => {
    while (pos < buf.length) {
      const n = buf[pos++];
      if (!n) return;
      pos += n;
    }
  };

  while (pos < buf.length) {
    const b = buf[pos++];
    if (b === 0x3b) break; // trailer
    if (b === 0x21) {
      const label = buf[pos++];
      if (label === 0xf9) {
        const size = buf[pos++];
        if (size !== 4) {
          pos += size;
          if (buf[pos] === 0) pos++;
          continue;
        }
        const flags = buf[pos];
        const delay = buf.readUInt16LE(pos + 1);
        gce = {
          disposal: (flags >> 2) & 0x07,
          transparent: (flags & 0x01) !== 0,
          delayMs: delay * 10,
          transparentIndex: buf[pos + 3],
        };
        pos += size;
        if (buf[pos] === 0) pos++;
      } else if (label === 0xff) {
        const size = buf[pos++];
        const app = buf.toString('ascii', pos, Math.min(pos + 11, buf.length));
        pos += size;
        // NETSCAPE2.0 里放着循环次数；不关心，但别把子块读错位
        while (pos < buf.length) {
          const n = buf[pos++];
          if (!n) break;
          if (app.startsWith('NETSCAPE') && n >= 3 && buf[pos] === 1) loops = buf.readUInt16LE(pos + 1);
          pos += n;
        }
      } else {
        skipSubBlocks();
      }
      continue;
    }
    if (b === 0x2c) {
      const fx = buf.readUInt16LE(pos);
      const fy = buf.readUInt16LE(pos + 2);
      const fw = buf.readUInt16LE(pos + 4);
      const fh = buf.readUInt16LE(pos + 6);
      const fpacked = buf[pos + 8];
      pos += 9;
      const lctFlag = (fpacked & 0x80) !== 0;
      const interlaced = (fpacked & 0x40) !== 0;
      const lctSize = lctFlag ? 3 * (1 << ((fpacked & 0x07) + 1)) : 0;
      let palette = gct;
      if (lctFlag) {
        palette = buf.subarray(pos, pos + lctSize);
        pos += lctSize;
      }
      const minCode = buf[pos++];
      const chunks = [];
      let total = 0;
      while (pos < buf.length) {
        const n = buf[pos++];
        if (!n) break;
        chunks.push(buf.subarray(pos, pos + n));
        total += n;
        pos += n;
      }
      const data = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
      frames.push({
        fx,
        fy,
        fw,
        fh,
        interlaced,
        palette,
        minCode,
        data,
        disposal: gce?.disposal ?? 0,
        transparent: gce?.transparent === true,
        transparentIndex: gce?.transparentIndex ?? 0,
        delayMs: gce?.delayMs ?? 100,
      });
      gce = null;
      continue;
    }
    // 认不出的块：结构已经不可信，别继续读下去把后面的字节当帧
    break;
  }

  // 循环体里 delay=0 的帧浏览器按 100ms 处理；这里跟浏览器保持一致
  let durationMs = 0;
  for (const f of frames) durationMs += f.delayMs > 0 ? f.delayMs : 100;
  return { width, height, frames, loops, durationMs };
}

/**
 * 按「开头 / 中间 / 结尾 + 定时补帧」挑出要渲染的帧序号。
 *
 * 返回升序、去重、不超过 `maxFrames`。超出时优先保留首尾与中间。
 */
export function pickFrameIndices(parsed, { minFrames = 3, maxFrames = 9, intervalSec = 1.2 } = {}) {
  const frames = parsed?.frames ?? [];
  const n = frames.length;
  if (!n) return [];
  const cap = Math.max(1, Math.floor(Number(maxFrames) || 9));
  if (n <= Math.max(1, Math.floor(Number(minFrames) || 3))) {
    return Array.from({ length: Math.min(n, cap) }, (_, i) => i);
  }

  // 每帧的起始时刻
  const at = [];
  let acc = 0;
  for (const f of frames) {
    at.push(acc);
    acc += f.delayMs > 0 ? f.delayMs : 100;
  }

  /** @type {Set<number>} */
  const keep = new Set([0, Math.floor((n - 1) / 2), n - 1]);
  const step = Math.max(200, (Number(intervalSec) || 1.2) * 1000);
  if (step > 0 && acc > step) {
    for (let t = step; t < acc; t += step) {
      // 找覆盖 t 的那一帧
      let i = at.findIndex((s, k) => t >= s && (k + 1 >= at.length || t < at[k + 1]));
      if (i < 0) i = n - 1;
      keep.add(i);
    }
  }

  let picked = [...keep].sort((a, b) => a - b);
  if (picked.length > cap) {
    // 超额时均匀抽稀，但首尾一定留
    const must = new Set([0, n - 1, Math.floor((n - 1) / 2)]);
    const rest = picked.filter((i) => !must.has(i));
    const room = Math.max(0, cap - must.size);
    const thin = [];
    if (room > 0 && rest.length) {
      const stride = rest.length / room;
      for (let k = 0; k < room; k++) thin.push(rest[Math.min(rest.length - 1, Math.floor(k * stride))]);
    }
    picked = [...new Set([...must, ...thin])].sort((a, b) => a - b).slice(0, cap);
  }
  /**
   * 最后去掉挨太近的帧。
   *
   * 「按秒补帧」和「均匀抽稀」是两条独立的路，可能落到相邻两帧上
   * （30 秒的动图出现过 299 和 312 —— 相隔 0.65 秒，画面几乎一样）。
   * 两张几乎一样的格子既占位置又浪费 token，所以留最小间距、优先保首/中/尾。
   */
  const mustKeep = new Set([0, n - 1, Math.floor((n - 1) / 2)]);
  const minStep = Math.max(1, Math.floor(n / (cap * 2)));
  const dedup = [];
  for (const i of picked) {
    if (mustKeep.has(i)) {
      dedup.push(i);
      continue;
    }
    // 跟已保留的每一帧都比：太近就丢（首/中/尾自己不受这条约束，但仍然会挤掉别人）
    const tooClose = dedup.some((j) => Math.abs(j - i) < minStep);
    if (!tooClose) dedup.push(i);
  }
  return dedup.length ? dedup : picked;
}

/**
 * 把选中的帧解出来并逐帧合成到画布上。
 *
 * 合成必须从第 0 帧开始顺序做：GIF 的每一帧可能只覆盖一小块，
 * 而且 disposal=2/3 的帧会清空或回滚——跳着解会得到一堆残影。
 *
 * @returns {Array<{index:number, atMs:number, rgba:Uint8Array, width:number, height:number}>}
 */
export function renderGifFrames(parsed, indices) {
  const { width, height, frames } = parsed;
  const want = new Set(indices);
  const canvas = new Uint8Array(width * height * 4);
  const out = [];

  let prevDisposal = 0;
  let prevRect = null;
  let prevSnapshot = null;
  let atMs = 0;

  for (let i = 0; i < frames.length; i++) {
    const f = frames[i];

    // 上一帧的处置方式在这一帧绘制之前生效
    if (prevDisposal === 2 && prevRect) {
      for (let y = prevRect.y; y < prevRect.y + prevRect.h; y++) {
        if (y < 0 || y >= height) continue;
        const row = (y * width + prevRect.x) * 4;
        canvas.fill(0, row, row + prevRect.w * 4);
      }
    } else if (prevDisposal === 3 && prevSnapshot) {
      canvas.set(prevSnapshot);
    }

    const snapshot = f.disposal === 3 ? canvas.slice() : null;

    if (f.fw > 0 && f.fh > 0 && f.palette) {
      const px = lzwDecode(f.minCode, f.data, f.fw * f.fh);
      const order = f.interlaced ? interlaceOrder(f.fh) : null;
      const pal = f.palette;
      const palN = Math.floor(pal.length / 3);
      for (let sy = 0; sy < f.fh; sy++) {
        const dy = f.fy + (order ? order[sy] : sy);
        if (dy < 0 || dy >= height) continue;
        for (let sx = 0; sx < f.fw; sx++) {
          const dx = f.fx + sx;
          if (dx < 0 || dx >= width) continue;
          const idx = px[sy * f.fw + sx];
          if (f.transparent && idx === f.transparentIndex) continue;
          const c = idx < palN ? idx * 3 : 0;
          const o = (dy * width + dx) * 4;
          canvas[o] = pal[c];
          canvas[o + 1] = pal[c + 1];
          canvas[o + 2] = pal[c + 2];
          canvas[o + 3] = 255;
        }
      }
    }

    if (want.has(i)) {
      out.push({ index: i, atMs, rgba: canvas.slice(), width, height });
    }

    prevDisposal = f.disposal;
    prevRect = { x: f.fx, y: f.fy, w: f.fw, h: f.fh };
    prevSnapshot = snapshot;
    atMs += f.delayMs > 0 ? f.delayMs : 100;
  }
  return out;
}

// ---------------------------------------------------------------- PNG 编码

const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}

/**
 * 把 RGBA 像素编码成 PNG（只写 8bit RGBA、无滤波）。
 *
 * 为什么自己写：零依赖是这个应用的前提，而 Node 自带的 zlib 已经够了。
 * 拼图是给我们自己看的中间产物，压缩率不重要。
 */
export function encodePng(width, height, rgba) {
  const stride = width * 4;
  const raw = Buffer.alloc((stride + 1) * height);
  const src = Buffer.from(rgba.buffer ?? rgba, rgba.byteOffset ?? 0, rgba.byteLength ?? rgba.length);
  for (let y = 0; y < height; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    src.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 6 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * 调色板 PNG（colorType 3，8bit 索引）：给「抽帧拼图」用。
 *
 * 拼图是照片感的画面，真彩色 RGBA 每像素 4 字节，1024×1024 能到几百 KB；
 * 接口按图收费、上传也按流量，没必要。这里用固定的 6×6×6=216 色：
 * 每像素只存 1 字节索引，deflate 后再小一个量级，视觉模型看动作/画面
 * 完全够用（它不挑剔色准）。alpha 忽略——拼图背景是实色，帧也已经混合
 * 到背景上了。
 */
export function encodePngPalette(width, height, rgba, { dither = false } = {}) {
  const src = Buffer.from(rgba.buffer ?? rgba, rgba.byteOffset ?? 0, rgba.byteLength ?? rgba.length);
  const { plte, map, psnr } = buildPalette(src, width * height, 256);
  const idx = Buffer.alloc(width * height);
  if (!dither) {
    for (let p = 0, i = 0; p < idx.length; p++, i += 4) {
      idx[p] = map[(src[i] >> 3) * 1024 + (src[i + 1] >> 3) * 32 + (src[i + 2] >> 3)];
    }
  } else {
    // Floyd–Steinberg：把「色块平均」造成的量化误差摊到右边/下面的像素，
    // 渐变就不会变成一条条色带（体积会略大，仍由 composeSheet 与真彩色比大小）。
    const cur = new Float32Array(width * 3);
    const nxt = new Float32Array(width * 3);
    const clamp = (v) => (v < 0 ? 0 : v > 255 ? 255 : v);
    for (let y = 0; y < height; y++) {
      let i = y * width * 4;
      for (let x = 0; x < width; x++, i += 4) {
        const r = clamp(src[i] + cur[x * 3]);
        const g = clamp(src[i + 1] + cur[x * 3 + 1]);
        const b = clamp(src[i + 2] + cur[x * 3 + 2]);
        const pi = map[(r >> 3) * 1024 + (g >> 3) * 32 + (b >> 3)];
        idx[y * width + x] = pi;
        const er = r - plte[pi * 3];
        const eg = g - plte[pi * 3 + 1];
        const eb = b - plte[pi * 3 + 2];
        if (x + 1 < width) {
          cur[(x + 1) * 3] += (er * 7) / 16;
          cur[(x + 1) * 3 + 1] += (eg * 7) / 16;
          cur[(x + 1) * 3 + 2] += (eb * 7) / 16;
        }
        if (x > 0) {
          nxt[(x - 1) * 3] += (er * 3) / 16;
          nxt[(x - 1) * 3 + 1] += (eg * 3) / 16;
          nxt[(x - 1) * 3 + 2] += (eb * 3) / 16;
        }
        nxt[x * 3] += (er * 5) / 16;
        nxt[x * 3 + 1] += (eg * 5) / 16;
        nxt[x * 3 + 2] += (eb * 5) / 16;
        if (x + 1 < width) {
          nxt[(x + 1) * 3] += er / 16;
          nxt[(x + 1) * 3 + 1] += eg / 16;
          nxt[(x + 1) * 3 + 2] += eb / 16;
        }
      }
      cur.set(nxt);
      nxt.fill(0);
    }
  }
  const raw = Buffer.alloc((width + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width + 1)] = 0; // filter: none
    idx.copy(raw, y * (width + 1) + 1, y * width, (y + 1) * width);
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 3; // color type: palette
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;
  const out = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('PLTE', plte),
    pngChunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  out.psnr = psnr;
  return out;
}

/**
 * 中位切分（median cut）调色板：比固定 6×6×6 更贴近画面真实配色。
 *
 * 固定色阶的毛病是「颜色被硬吸附到少数网格上」，人脸/渐变会明显偏色；
 * 中位切分会按画面里出现得多的颜色分配更多色格，256 色基本看不出失真，
 * 文件仍然是 1 字节/像素的调色板 PNG。
 *
 * 实现用 5bit/通道（32×32×32 桶）：32768 个桶做直方图，切分时按占比
 * 加权取中位，最后把桶映射到所属色块。复杂度 O(像素 + 256×32768)，一次性
 * 拼图足够快，内存也只有几 MB。
 */
function buildPalette(src, pixels, maxColors) {
  const H = 32768; // 32^3
  const counts = new Uint32Array(H);
  const sr = new Float64Array(H);
  const sg = new Float64Array(H);
  const sb = new Float64Array(H);
  for (let i = 0, p = 0; p < pixels; p++, i += 4) {
    const key = (src[i] >> 3) * 1024 + (src[i + 1] >> 3) * 32 + (src[i + 2] >> 3);
    counts[key] += 1;
    sr[key] += src[i];
    sg[key] += src[i + 1];
    sb[key] += src[i + 2];
  }

  const boxes = [{ r0: 0, r1: 32, g0: 0, g1: 32, b0: 0, b1: 32, count: pixels }];
  const split = (box) => {
    const dr = box.r1 - box.r0;
    const dg = box.g1 - box.g0;
    const db = box.b1 - box.b0;
    const range = Math.max(dr, dg, db);
    if (range <= 1) return false;
    const axis = dr === range ? 0 : dg === range ? 1 : 2;
    const lo = axis === 0 ? box.r0 : axis === 1 ? box.g0 : box.b0;
    const hi = axis === 0 ? box.r1 : axis === 1 ? box.g1 : box.b1;
    const hist = new Float64Array(hi - lo);
    for (let r = box.r0; r < box.r1; r++) {
      for (let g = box.g0; g < box.g1; g++) {
        for (let b = box.b0; b < box.b1; b++) {
          const key = (r << 10) | (g << 5) | b;
          if (!counts[key]) continue;
          const pos = (axis === 0 ? r : axis === 1 ? g : b) - lo;
          hist[pos] += counts[key];
        }
      }
    }
    let total = 0;
    for (let k = 0; k < hist.length; k++) total += hist[k];
    if (total <= 0) return false;
    let acc = 0;
    let cut = lo + 1;
    let best = Infinity;
    for (let k = 1; k < hist.length; k++) {
      acc += hist[k - 1];
      const diff = Math.abs(acc - total / 2);
      if (diff < best && acc > 0 && acc < total) {
        best = diff;
        cut = lo + k;
      }
    }
    if (cut <= lo || cut >= hi) return false;
    if (axis === 0) {
      const count = box.count;
      const next = { r0: cut, r1: box.r1, g0: box.g0, g1: box.g1, b0: box.b0, b1: box.b1, count: 0 };
      let left = 0;
      for (let r = box.r0; r < cut; r++) {
        for (let g = box.g0; g < box.g1; g++) {
          for (let b = box.b0; b < box.b1; b++) left += counts[(r << 10) | (g << 5) | b];
        }
      }
      box.r1 = cut;
      box.count = left;
      next.count = count - left;
      boxes.push(next);
    } else if (axis === 1) {
      const count = box.count;
      const next = { r0: box.r0, r1: box.r1, g0: cut, g1: box.g1, b0: box.b0, b1: box.b1, count: 0 };
      let left = 0;
      for (let r = box.r0; r < box.r1; r++) {
        for (let g = box.g0; g < cut; g++) {
          for (let b = box.b0; b < box.b1; b++) left += counts[(r << 10) | (g << 5) | b];
        }
      }
      box.g1 = cut;
      box.count = left;
      next.count = count - left;
      boxes.push(next);
    } else {
      const count = box.count;
      const next = { r0: box.r0, r1: box.r1, g0: box.g0, g1: box.g1, b0: cut, b1: box.b1, count: 0 };
      let left = 0;
      for (let r = box.r0; r < box.r1; r++) {
        for (let g = box.g0; g < box.g1; g++) {
          for (let b = box.b0; b < cut; b++) left += counts[(r << 10) | (g << 5) | b];
        }
      }
      box.b1 = cut;
      box.count = left;
      next.count = count - left;
      boxes.push(next);
    }
    return true;
  };

  while (boxes.length < maxColors) {
    let pick = -1;
    let score = -1;
    for (let i = 0; i < boxes.length; i++) {
      const b = boxes[i];
      const range = Math.max(b.r1 - b.r0, b.g1 - b.g0, b.b1 - b.b0);
      if (range <= 1 || b.count <= 0) continue;
      if (b.count > score) {
        score = b.count;
        pick = i;
      }
    }
    if (pick < 0) break;
    if (!split(boxes[pick])) break;
  }

  const plte = Buffer.alloc(boxes.length * 3);
  boxes.forEach((b, i) => {
    let rr = 0, gg = 0, bb = 0, n = 0;
    for (let r = b.r0; r < b.r1; r++) {
      for (let g = b.g0; g < b.g1; g++) {
        for (let bl = b.b0; bl < b.b1; bl++) {
          const key = (r << 10) | (g << 5) | bl;
          const c = counts[key];
          if (!c) continue;
          rr += sr[key]; gg += sg[key]; bb += sb[key]; n += c;
        }
      }
    }
    if (n) {
      plte[i * 3] = Math.round(rr / n);
      plte[i * 3 + 1] = Math.round(gg / n);
      plte[i * 3 + 2] = Math.round(bb / n);
    } else {
      plte[i * 3] = (b.r0 + b.r1) * 4;
      plte[i * 3 + 1] = (b.g0 + b.g1) * 4;
      plte[i * 3 + 2] = (b.b0 + b.b1) * 4;
    }
  });

  const map = new Uint8Array(H);
  let err = 0;
  boxes.forEach((b, i) => {
    const pr = plte[i * 3];
    const pg = plte[i * 3 + 1];
    const pb = plte[i * 3 + 2];
    for (let r = b.r0; r < b.r1; r++) {
      for (let g = b.g0; g < b.g1; g++) {
        for (let bl = b.b0; bl < b.b1; bl++) {
          const key = (r << 10) | (g << 5) | bl;
          map[key] = i;
          const c = counts[key];
          if (!c) continue;
          const dr = sr[key] / c - pr;
          const dg = sg[key] / c - pg;
          const db = sb[key] / c - pb;
          err += c * (dr * dr + dg * dg + db * db);
        }
      }
    }
  });
  const mse = pixels ? err / pixels : 0;
  const psnr = mse > 0 ? 10 * Math.log10((255 * 255) / mse) : 99;
  return { plte, map, psnr };
}

// ---------------------------------------------------------------- 拼图

/**
 * 3×5 点阵字，只做帧号和时刻够用的那几个字符。
 *
 * 为什么要在图上写字：模型看九宫格很容易搞不清「哪一格是开头」。
 * 左上角标一个数字，比在提示词里解释十遍「按从左到右从上到下」都管用。
 */
const GLYPHS = {
  0: ['111', '101', '101', '101', '111'],
  1: ['010', '110', '010', '010', '111'],
  2: ['111', '001', '111', '100', '111'],
  3: ['111', '001', '111', '001', '111'],
  4: ['101', '101', '111', '001', '001'],
  5: ['111', '100', '111', '001', '111'],
  6: ['111', '100', '111', '101', '111'],
  7: ['111', '001', '001', '001', '001'],
  8: ['111', '101', '111', '101', '111'],
  9: ['111', '101', '111', '001', '111'],
  /**
   * 小数点必须画成一个**方块**，不能是一行横线。
   *
   * 一开始画成底行 `111`（= 6×2 像素的横杠），真机上 `0.0` 被读成 `0 0`、
   * `1.2` 被读成 `1 2` —— 模型看到的帧时刻全是错的。改成右下角 2×2 方块。
   */
  '.': ['000', '000', '000', '011', '011'],
  // `#` 和 `s` 以前没画（被跳过），标签在图上就成了 `1 0.0` 这种没头没尾的东西
  '#': ['101', '111', '101', '111', '101'],
  s: ['111', '100', '111', '001', '111'],
};

/** 文本在图上占的宽度（给标签底板算大小用）。 */
function textWidth(text, scale = 2) {
  const n = String(text).length;
  return n * (3 * scale + scale * 2) - scale * 2;
}

function drawText(dst, dstW, dstH, text, x0, y0, scale = 2) {
  const cw = 3 * scale;
  // 字间距必须够：`#1 0.0s` 里数字和点挨太近会糊成一片（真机上就认不出帧号）
  const gap = scale * 2;
  let x = x0;
  for (const ch of String(text)) {
    const g = GLYPHS[ch];
    if (!g) {
      x += cw + gap;
      continue;
    }
    for (let r = 0; r < 5; r++) {
      for (let c = 0; c < 3; c++) {
        if (g[r][c] !== '1') continue;
        for (let dy = 0; dy < scale; dy++) {
          const py = y0 + r * scale + dy;
          if (py < 0 || py >= dstH) continue;
          for (let dx = 0; dx < scale; dx++) {
            const px = x + c * scale + dx;
            if (px < 0 || px >= dstW) continue;
            const o = (py * dstW + px) * 4;
            dst[o] = 255;
            dst[o + 1] = 255;
            dst[o + 2] = 255;
            dst[o + 3] = 255;
          }
        }
      }
    }
    x += cw + gap;
  }
  return x - x0;
}

/** 把 src 等比缩放并居中（letterbox）贴进 dst 的 (dx,dy,dw,dh) 区域。 */
function blitFit(dst, dstW, dstH, src, srcW, srcH, dx, dy, dw, dh, bg = [24, 24, 28, 255]) {
  const scale = Math.min(dw / srcW, dh / srcH);
  const w = Math.max(1, Math.round(srcW * scale));
  const h = Math.max(1, Math.round(srcH * scale));
  const ox = dx + Math.floor((dw - w) / 2);
  const oy = dy + Math.floor((dh - h) / 2);
  for (let y = 0; y < h; y++) {
    const sy = Math.min(srcH - 1, Math.floor((y * srcH) / h));
    const py = oy + y;
    if (py < 0 || py >= dstH) continue;
    for (let x = 0; x < w; x++) {
      const sx = Math.min(srcW - 1, Math.floor((x * srcW) / w));
      const px = ox + x;
      if (px < 0 || px >= dstW) continue;
      const si = (sy * srcW + sx) * 4;
      const di = (py * dstW + px) * 4;
      const a = src[si + 3] / 255;
      dst[di] = Math.round(src[si] * a + bg[0] * (1 - a));
      dst[di + 1] = Math.round(src[si + 1] * a + bg[1] * (1 - a));
      dst[di + 2] = Math.round(src[si + 2] * a + bg[2] * (1 - a));
      dst[di + 3] = 255;
    }
  }
}

/**
 * 把若干帧拼成一张网格图。
 *
 * @param {Array<{rgba:Uint8Array,width:number,height:number,index:number,atMs:number}>} cells
 * @param {{cellPx?:number,maxSheetPx?:number,pad?:number}} opts
 * @returns {{png:Buffer,width:number,height:number,cols:number,rows:number}}
 */
export function composeSheet(cells, { cellPx = 320, maxSheetPx = 1024, pad: padIn = 4, dither = false } = {}) {
  const n = cells.length;
  if (!n) throw new Error('没有可拼的帧');
  const cols = n <= 3 ? n : n <= 4 ? 2 : n <= 9 ? 3 : 4;
  const rows = Math.ceil(n / cols);
  let pad = Math.max(0, Math.round(Number(padIn) || 0));

  // 整张图不能太大（很多接口对长边有硬上限），按需把格子缩小
  let cell = Math.max(64, Math.round(Number(cellPx) || 320));
  const cap = Math.max(256, Math.round(Number(maxSheetPx) || 1024));
  cell = Math.min(cell, Math.floor((cap - pad * (cols + 1)) / cols), Math.floor((cap - pad * (rows + 1)) / rows));
  cell = Math.max(64, cell);

  /**
   * `max(64, …)` 可能在格子特别小时把尺寸顶回上限之外（16 帧 + cap 256 会拼出
   * 208×412），而接口对长边的限制是硬的（审查 P2-2）。这里再兜一次：放弃留白、
   * 按长边把格子压到能塞进上限为止；cap≥256、cols≤3，即使 cell 只剩 1px 也放得下。
   */
  let width = cols * cell + pad * (cols + 1);
  let height = rows * cell + pad * (rows + 1);
  if (Math.max(width, height) > cap) {
    pad = 0;
    cell = Math.max(1, Math.min(cell, Math.floor(cap / cols), Math.floor(cap / rows)));
    width = cols * cell + pad * (cols + 1);
    height = rows * cell + pad * (rows + 1);
  }
  const out = new Uint8Array(width * height * 4);
  for (let i = 0; i < out.length; i += 4) {
    out[i] = 12;
    out[i + 1] = 12;
    out[i + 2] = 14;
    out[i + 3] = 255;
  }

  cells.forEach((c, k) => {
    const col = k % cols;
    const row = Math.floor(k / cols);
    const x = pad + col * (cell + pad);
    const y = pad + row * (cell + pad);
    blitFit(out, width, height, c.rgba, c.width, c.height, x, y, cell, cell);

    // 左上角标签：`#序号 秒数s`，先铺一块半透明底再写字，浅色画面上也看得清
    const label = `#${c.index + 1} ${(c.atMs / 1000).toFixed(1)}s`;
    const tw = textWidth(label, 2) + 8;
    for (let yy = y; yy < Math.min(height, y + 22); yy++) {
      for (let xx = x; xx < Math.min(width, x + tw); xx++) {
        const o = (yy * width + xx) * 4;
        out[o] = Math.round(out[o] * 0.25);
        out[o + 1] = Math.round(out[o + 1] * 0.25);
        out[o + 2] = Math.round(out[o + 2] * 0.25);
      }
    }
    drawText(out, width, height, label, x + 4, y + 5, 2);
  });

  /**
   * 编码策略：先试「256 色中位切分」；如果色差明显（PSNR < 36dB，渐变会出现色带），
   * 改用 Floyd–Steinberg 抖动版，肉眼几乎看不出量化痕迹；真彩色作为兜底。
   * 最后取三者里最小的那个——保证拼图永远不会比原来的纯真彩色写法更大。
   */
  const plainPng = encodePng(width, height, out);
  const palettePlain = encodePngPalette(width, height, out, { dither: false });
  let chosen = palettePlain;
  let usedDither = false;
  if ((palettePlain.psnr ?? 99) < 36) {
    // 色带明显时优先抖动版（只要它仍比真彩色小），而不是退回更小但更难看的非抖动版
    const dithered = encodePngPalette(width, height, out, { dither: true });
    if (dithered.length <= plainPng.length) {
      chosen = dithered;
      usedDither = true;
    } else {
      chosen = plainPng;
    }
  } else if (palettePlain.length > plainPng.length) {
    chosen = plainPng;
  }
  return {
    png: chosen,
    palette: chosen[25] === 3,
    dither: usedDither,
    palettePsnr: palettePlain.psnr,
    plainLength: plainPng.length,
    width,
    height,
    cols,
    rows,
  };
}

// ---------------------------------------------------------------- 视频（ffmpeg）

/**
 * 找 ffmpeg：配置里给的路径 → 应用目录 tools/、bin/、根目录 → PATH。
 *
 * 找不到时**返回裸名**（`ffmpeg.exe`）而不是空串：交给 PATH 去试，
 * 试不通由 `probeVideo` 报"跑不起来"，这样装在 PATH 里的也能用。
 */
export function findFfmpeg(hint = '') {
  const named = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';
  const cands = [];
  if (hint) cands.push(String(hint));
  cands.push(path.join(APP_ROOT, 'tools', named), path.join(APP_ROOT, 'bin', named), path.join(APP_ROOT, named));
  for (const c of cands) {
    try {
      if (fs.statSync(c).isFile()) return c;
    } catch {
      /* 不存在就算了 */
    }
  }
  return named; // 交给 PATH；调用失败时由上层报"找不到 ffmpeg"
}

function run(exe, args, { timeoutMs = 20000, maxBuffer = 64 * 1024 * 1024 } = {}) {
  return new Promise((resolve) => {
    execFile(exe, args, { timeout: timeoutMs, maxBuffer, encoding: 'buffer' }, (err, stdout, stderr) => {
      resolve({ ok: !err, stdout, stderr: stderr ? stderr.toString('utf8') : '', error: err });
    });
  });
}

/** 读视频时长与尺寸（`ffmpeg -i` 的 stderr 里就有，不需要 ffprobe）。 */
/**
 * 从 `ffmpeg -i` 的 stderr 里读时长和分辨率。
 *
 * 单独拎出来是因为这段正则最容易悄悄失效：ffmpeg 不同版本输出格式略有差别
 * （`Duration: 00:01:23.45`、`Stream #0:0[0x1](und): Video: h264 ... 1080x1920`），
 * 一旦读不出时长，视频就永远"看不了"，而现场又很难复现。
 */
export function parseFfmpegProbe(text) {
  const src = String(text ?? '');
  const d = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(src);
  if (!d) return null;
  // 分辨率必须来自 Video 那条流：音频流也带 `Stream #`，还有 SAR/DAR 后面的数字
  const vline = /Stream #\d+:\d+(?:\[[^\]]*\])?(?:\([^)]*\))?: Video:.*/.exec(src)?.[0] ?? '';
  const s = /(\d{2,5})x(\d{2,5})/.exec(vline);
  const durationMs = Math.round((Number(d[1]) * 3600 + Number(d[2]) * 60 + Number(d[3])) * 1000);
  return {
    durationMs: durationMs > 0 ? durationMs : 0,
    width: s ? Number(s[1]) : 0,
    height: s ? Number(s[2]) : 0,
  };
}

async function probeVideo(ffmpeg, file) {
  const r = await run(ffmpeg, ['-hide_banner', '-i', file], { timeoutMs: 20000 });
  return parseFfmpegProbe(r.stderr || '');
}

/**
 * 按时刻抽帧。每帧一次 seek，简单可靠（`-ss` 放在 `-i` 前面是快速 seek）。
 *
 * 输出 `rawvideo/rgba`：拿到的就是像素，不用再写 PNG 解码器。
 */
async function grabVideoFrame(ffmpeg, file, atSec, cell) {
  const vf =
    `scale=${cell}:${cell}:force_original_aspect_ratio=decrease,` +
    `pad=${cell}:${cell}:(ow-iw)/2:(oh-ih)/2:color=black`;
  const r = await run(ffmpeg, [
    '-hide_banner',
    '-loglevel',
    'error',
    '-ss',
    String(atSec),
    '-i',
    file,
    '-frames:v',
    '1',
    '-vf',
    vf,
    '-f',
    'rawvideo',
    '-pix_fmt',
    'rgba',
    '-',
  ]);
  if (!r.ok || !r.stdout || r.stdout.length < cell * cell * 4) return null;
  return new Uint8Array(r.stdout.subarray(0, cell * cell * 4));
}

// ---------------------------------------------------------------- 对外入口

/** 按文件头判断这个文件要不要走「抽帧」这条路。 */
export function animKindOf(buf) {
  if (!buf || buf.length < 12) return '';
  if (isGif(buf)) return 'gif';
  if (buf.subarray(4, 8).toString('ascii') === 'ftyp') return 'video';
  return '';
}

/**
 * 生成（或复用）抽帧拼图。
 *
 * 拼图按「源文件内容哈希 + 参数」命名并落盘缓存：同一张动图第二次出现、
 * 或者同一轮里视觉模型和主模型都要看，都只算一次。
 *
 * @param {string} localPath
 * @param {object} opts
 * @param {string} [opts.cacheDir]   拼图缓存目录（通常是 data/vision/sheets）
 * @param {number} [opts.cellPx]
 * @param {number} [opts.maxSheetPx]
 * @param {number} [opts.maxFrames]
 * @param {number} [opts.minFrames]
 * @param {number} [opts.intervalSec]
 * @param {number} [opts.maxBytes]   源文件大小上限
 * @param {string} [opts.ffmpeg]     ffmpeg 路径（视频用）
 * @param {boolean}[opts.video]      视频是否也抽帧
 * @param {(m:string)=>void} [opts.log]
 * @returns {Promise<{ok:true,png:Buffer,path:string,width:number,height:number,cols:number,rows:number,
 *   kind:'gif'|'video',frames:number,picked:number[],durationMs:number} |
 *   {ok:false,note:string,kind:string,single?:boolean}>}
 */
/** 抽帧参数归一（配置和调用方都走这里，别各写一份）。 */
function normOpts(opts = {}) {
  const num = (v, d, lo, hi) => {
    const n = Number(v);
    if (!Number.isFinite(n) || n <= 0) return d;
    return Math.max(lo, Math.min(hi, n));
  };
  return {
    cacheDir: String(opts.cacheDir ?? ''),
    cellPx: Math.round(num(opts.cellPx, 320, 64, 512)),
    maxSheetPx: Math.round(num(opts.maxSheetPx, 1024, 256, 2048)),
    maxFrames: Math.round(num(opts.maxFrames, 9, 2, 16)),
    minFrames: Math.round(num(opts.minFrames, 3, 1, 12)),
    intervalSec: num(opts.intervalSec, 1.2, 0.2, 30),
    maxBytes: Math.round(num(opts.maxMB, 30, 1, 500) * 1024 * 1024),
    ffmpeg: String(opts.ffmpeg ?? ''),
    video: opts.video !== false,
    log: typeof opts.log === 'function' ? opts.log : () => {},
  };
}

/** 拼图的落盘路径 + 元数据路径。 */
// 拼图编码/量化方式变了就 +1：旧缓存是固定色阶的，必须让新版本重新生成
const SHEET_ENCODER_VERSION = '2-median';

function sheetPaths(o, digest) {
  if (!o.cacheDir) return { outPath: '', metaPath: '' };
  const sig = createHash('sha256')
    .update(`${digest}|${o.cellPx}|${o.maxSheetPx}|${o.maxFrames}|${o.minFrames}|${o.intervalSec}|${SHEET_ENCODER_VERSION}`)
    .digest('hex')
    .slice(0, 12);
  const outPath = path.join(o.cacheDir, `${digest}-${sig}.png`);
  return { outPath, metaPath: `${outPath}.json` };
}

/**
 * 读缓存。命中就返回完整元数据 —— 拼图的"抽了几帧、哪几帧"必须跟着走，
 * 否则提示词里只能写"若干帧"，模型就分不清动作的前后。
 */
function readSheetCache(o, outPath, metaPath, kind) {
  if (!outPath) return null;
  try {
    if (!fs.existsSync(outPath) || fs.statSync(outPath).size <= 0) return null;
    let meta = null;
    try {
      meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    } catch {
      meta = null;
    }
    const head = fs.readFileSync(outPath).subarray(0, 24);
    return {
      ok: true,
      png: null,
      path: outPath,
      width: meta?.width ?? head.readUInt32BE(16),
      height: meta?.height ?? head.readUInt32BE(20),
      cols: meta?.cols ?? 0,
      rows: meta?.rows ?? 0,
      kind: meta?.kind ?? kind,
      frames: meta?.frames ?? 0,
      picked: Array.isArray(meta?.picked) ? meta.picked : [],
      durationMs: meta?.durationMs ?? 0,
      cached: true,
    };
  } catch {
    return null;
  }
}

function writeSheetCache(o, outPath, metaPath, sheet, info) {
  if (!outPath) return '';
  try {
    fs.writeFileSync(outPath, sheet.png);
    try {
      fs.writeFileSync(
        metaPath,
        JSON.stringify({
          width: sheet.width,
          height: sheet.height,
          cols: sheet.cols,
          rows: sheet.rows,
          kind: info.kind,
          frames: info.frames,
          picked: info.picked,
          durationMs: info.durationMs,
          at: Date.now(),
        }),
      );
    } catch {
      /* 元数据写不进去不影响图本身 */
    }
    pruneSheets(o.cacheDir, 200);
    return outPath;
  } catch (err) {
    o.log(`拼图落盘失败（${err?.message ?? err}），只在本轮用`);
    return '';
  }
}

/** GIF 这条路是**纯同步**的（纯 JS 解码），视频才需要异步跑 ffmpeg。 */
function sheetFromGif(buf, o) {
  let parsed;
  try {
    parsed = parseGif(buf);
  } catch (err) {
    return { ok: false, note: `GIF 解析失败（${err?.message ?? err}）`, kind: 'gif' };
  }
  const frames = parsed.frames.length;
  const durationMs = parsed.durationMs;
  if (frames <= 1) {
    // 静态 GIF：不拼图，让上层按普通图片处理
    return { ok: false, note: '只有一帧，按普通图片看就行', kind: 'gif', single: true };
  }
  const picked = pickFrameIndices(parsed, o);
  let cells;
  try {
    cells = renderGifFrames(parsed, picked);
  } catch (err) {
    return { ok: false, note: `GIF 解码失败（${err?.message ?? err}）`, kind: 'gif' };
  }
  if (!cells.length) return { ok: false, note: 'GIF 里没有能用的帧', kind: 'gif' };
  const sheet = composeSheet(cells, o);
  return { ok: true, sheet, frames, picked, durationMs, kind: 'gif' };
}

/**
 * 生成（或复用）抽帧拼图。
 *
 * 拼图按「源文件内容哈希 + 参数」命名并落盘缓存：同一张动图第二次出现、
 * 或者同一轮里视觉模型和主模型都要看，都只算一次。
 *
 * @param {string} localPath
 * @param {object} opts
 * @param {string} [opts.cacheDir]   拼图缓存目录（通常是 data/vision/sheets）
 * @param {number} [opts.cellPx]     单格边长
 * @param {number} [opts.maxSheetPx] 整张拼图长边上限
 * @param {number} [opts.maxFrames]  最多抽几帧
 * @param {number} [opts.minFrames]  短动图至少几帧
 * @param {number} [opts.intervalSec] 长动图每隔几秒补一帧
 * @param {number} [opts.maxMB]      源文件大小上限
 * @param {string} [opts.ffmpeg]     ffmpeg 路径（视频用）
 * @param {boolean}[opts.video]      视频是否也抽帧
 * @param {(m:string)=>void} [opts.log]
 * @returns {Promise<{ok:true,png:Buffer|null,path:string,width:number,height:number,cols:number,rows:number,
 *   kind:'gif'|'video',frames:number,picked:number[],durationMs:number} |
 *   {ok:false,note:string,kind:string,single?:boolean}>}
 */
export async function buildAnimSheet(localPath, opts = {}) {
  const o = normOpts(opts);
  const pre = prepareAnimFile(localPath, o);
  if (!pre.ok) return pre;
  const { buf, kind, digest, outPath, metaPath } = pre;

  const hit = readSheetCache(o, outPath, metaPath, kind);
  if (hit) return hit;

  if (kind === 'gif') {
    const r = sheetFromGif(buf, o);
    if (!r.ok) return r;
    const path2 = writeSheetCache(o, outPath, metaPath, r.sheet, r);
    return {
      ok: true,
      png: r.sheet.png,
      path: path2,
      width: r.sheet.width,
      height: r.sheet.height,
      cols: r.sheet.cols,
      rows: r.sheet.rows,
      kind: 'gif',
      frames: r.frames,
      picked: r.picked,
      durationMs: r.durationMs,
    };
  }

  // —— 视频：要 ffmpeg ——
  if (!o.video) return { ok: false, note: '视频抽帧没开', kind };
  const ff = findFfmpeg(o.ffmpeg);
  const probe = await probeVideo(ff, localPath);
  if (!probe || !probe.durationMs) {
    return {
      ok: false,
      note: `看不了视频（没找到 ffmpeg，或者读不出时长）。把 ffmpeg 放到应用目录的 tools/ 下就能看（Windows 是 ffmpeg.exe，Linux/macOS 是 ffmpeg，也可以直接装进 PATH）。`,
      kind,
    };
  }
  const durationMs = probe.durationMs;
  const cell = Math.max(64, Math.min(o.cellPx, 480));
  const total = Math.max(1, Math.round(durationMs / 1000));
  // 用「按秒的时间轴」当帧序号，pickFrameIndices 的规则照样适用
  const fake = { frames: Array.from({ length: total }, () => ({ delayMs: 1000 })) };
  const picked = pickFrameIndices(fake, o);
  const cells = [];
  for (const i of picked) {
    const rgba = await grabVideoFrame(ff, localPath, i, cell);
    if (!rgba) continue;
    cells.push({ rgba, width: cell, height: cell, index: i, atMs: i * 1000 });
  }
  if (!cells.length) return { ok: false, note: '视频一帧都没抽出来（可能是编码不受支持，或者文件坏了）', kind };
  const sheet = composeSheet(cells, o);
  const info = { kind, frames: total, picked, durationMs };
  const path2 = writeSheetCache(o, outPath, metaPath, sheet, info);
  return {
    ok: true,
    png: sheet.png,
    path: path2,
    width: sheet.width,
    height: sheet.height,
    cols: sheet.cols,
    rows: sheet.rows,
    kind,
    frames: total,
    picked,
    durationMs,
  };
}

/**
 * 同步版：**只处理 GIF**。
 *
 * 视频要跑 ffmpeg（异步），而调用它的地方（直连模式把图塞进 user 消息）
 * 是在同步的 prompt 组装里。视频那条路由异步的 `preAnalyze` 提前建好拼图，
 * 这里命中缓存即可；没命中就退回原图（至少第一帧还在）。
 */
export function buildAnimSheetSync(localPath, opts = {}) {
  const o = normOpts(opts);
  const pre = prepareAnimFile(localPath, o);
  if (!pre.ok) return pre;
  const { buf, kind, digest, outPath, metaPath } = pre;

  const hit = readSheetCache(o, outPath, metaPath, kind);
  if (hit) return hit;
  if (kind !== 'gif') return { ok: false, note: '视频要异步抽帧', kind };

  const r = sheetFromGif(buf, o);
  if (!r.ok) return r;
  const path2 = writeSheetCache(o, outPath, metaPath, r.sheet, r);
  return {
    ok: true,
    png: r.sheet.png,
    path: path2,
    width: r.sheet.width,
    height: r.sheet.height,
    cols: r.sheet.cols,
    rows: r.sheet.rows,
    kind: 'gif',
    frames: r.frames,
    picked: r.picked,
    durationMs: r.durationMs,
  };
}

/** 读文件 + 判类型 + 算缓存路径。失败时返回 {ok:false,note}。 */
function prepareAnimFile(localPath, o) {
  let stat;
  try {
    stat = fs.statSync(localPath);
  } catch (err) {
    return { ok: false, note: `读不了这个文件（${err?.message ?? err}）`, kind: '' };
  }
  if (!stat.isFile() || stat.size <= 0) return { ok: false, note: '文件是空的', kind: '' };
  if (stat.size > o.maxBytes) {
    return {
      ok: false,
      note: `动图太大（${Math.round(stat.size / 1048576)}MB，上限 ${Math.round(o.maxBytes / 1048576)}MB）`,
      kind: '',
    };
  }
  let buf;
  try {
    buf = fs.readFileSync(localPath);
  } catch (err) {
    return { ok: false, note: `读不了这个文件（${err?.message ?? err}）`, kind: '' };
  }
  const kind = animKindOf(buf);
  if (!kind) return { ok: false, note: '不是动图或视频', kind: '' };

  const digest = createHash('sha256').update(buf).digest('hex').slice(0, 16);
  const { outPath, metaPath } = sheetPaths(o, digest);
  if (outPath) {
    try {
      fs.mkdirSync(o.cacheDir, { recursive: true });
    } catch (err) {
      o.log(`拼图缓存目录不可用（${err?.message ?? err}），改为只在内存里用`);
      return { ok: true, buf, kind, digest, outPath: '', metaPath: '' };
    }
  }
  return { ok: true, buf, kind, digest, outPath, metaPath };
}

/** 拼图缓存只留最近 N 张，长期跑不会把磁盘堆满。 */
function pruneSheets(dir, keep = 200) {
  try {
    const names = fs.readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.png'));
    if (names.length <= keep) return;
    const rows = names
      .map((n) => {
        const p = path.join(dir, n);
        try {
          return { p, t: fs.statSync(p).mtimeMs };
        } catch {
          return null;
        }
      })
      .filter(Boolean)
      .sort((a, b) => a.t - b.t);
    for (const r of rows.slice(0, rows.length - keep)) {
      try {
        fs.unlinkSync(r.p);
      } catch {
        /* 删不掉无所谓 */
      }
    }
  } catch {
    /* 目录不可读就算了 */
  }
}

/**
 * 给视觉模型 / 主模型的一段说明：告诉他们这张图是拼出来的、该怎么读。
 *
 * 这段话**跟着拼图一起走**，不是写死在提示词里——普通图片不该看到它。
 */
export function sheetNote(info) {
  const kindWord = info?.kind === 'video' ? '视频' : '动图';
  const n = info?.picked?.length || 0;
  const total = info?.frames || n;
  const secs = info?.durationMs ? (info.durationMs / 1000).toFixed(1) : '';
  // GIF 说"共 N 帧、长 X 秒"；视频没有"帧数"这个概念（probe 只给时长），别硬编
  let span = '';
  if (info?.kind === 'video') span = secs ? `，原视频长 ${secs} 秒` : '';
  else span = secs ? `，共 ${total} 帧、长 ${secs} 秒` : `，共 ${total} 帧`;
  return (
    `（这是一张**从${kindWord}里按时间抽出的 ${n} 帧拼成的图**${span}。` +
    `按从左到右、从上到下的顺序看，每格左上角是帧号和时刻。` +
    `请把它们连起来理解**变化过程**：先发生了什么、中间怎么变、最后是什么样子。）`
  );
}

/** 只读文件头判断类型（比读整个文件便宜，识图管线里每次附件都要问一次）。 */
export function animKindOfFile(localPath) {
  try {
    const fd = fs.openSync(localPath, 'r');
    const head = Buffer.alloc(16);
    const n = fs.readSync(fd, head, 0, 16, 0);
    fs.closeSync(fd);
    return animKindOf(head.subarray(0, n));
  } catch {
    return '';
  }
}
