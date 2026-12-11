/**
 * 把「表情」类的静态 PNG 缩到最长边 512，再送给识图模型。
 *
 * 为什么单独写这个：视觉接口大多按图片尺寸计费，一张 2400×2400 的表情
 * 和缩到 512×512 的表情，模型看到的内容几乎一样，钱却差好几倍。
 * 项目零依赖，不能引 sharp/canvas，所以这里只支持 PNG（表情里最常见）；
 * JPEG/WebP 交给 `emote-scale.js`：装了 ffmpeg 才缩，没装就保持原图。
 *
 * 只处理**接口明确标成表情（faceType=6 / superFace）且是静态图**的文件；
 * 普通图片、动图（会走抽帧拼图路径）不经过这里。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

import { digestOf } from './media.js';
import { encodePng } from './anim.js';

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function isPng(buf) {
  return buf.length >= 8 && buf.subarray(0, 8).equals(PNG_MAGIC);
}

/**
 * 解析 PNG（bitDepth 8、非隔行；调色板支持 PLTE/tRNS）。
 *
 * 返回 `{width,height,rgba}`；任何不认识的形态返回 null，由上层保持原图。
 */
export function decodePng(buf) {
  if (!isPng(buf)) return null;
  let off = 8;
  let ihdr = null;
  const idat = [];
  let palette = null;
  let trns = null;
  while (off + 12 <= buf.length) {
    const len = buf.readUInt32BE(off);
    const type = buf.toString('latin1', off + 4, off + 8);
    const data = buf.subarray(off + 8, off + 8 + len);
    off += 12 + len;
    if (type === 'IHDR') {
      ihdr = {
        width: data.readUInt32BE(0),
        height: data.readUInt32BE(4),
        bitDepth: data[8],
        colorType: data[9],
        compression: data[10],
        filter: data[11],
        interlace: data[12],
      };
    } else if (type === 'PLTE') palette = Buffer.from(data);
    else if (type === 'tRNS') trns = Buffer.from(data);
    else if (type === 'IDAT') idat.push(Buffer.from(data));
    else if (type === 'IEND') break;
  }
  if (!ihdr || !idat.length || ihdr.interlace !== 0 || ihdr.compression !== 0 || ihdr.filter !== 0) return null;
  const { width, height, bitDepth, colorType } = ihdr;
  if (bitDepth !== 8 || width <= 0 || height <= 0) return null;
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType];
  if (!channels) return null;
  /**
   * 先挡「像素炸弹」：IHDR 里的宽高是图片自己说了算的，34KB 的文件完全可以
   * 声明 6000×6000——下面 inflate/alloc 之前不挡，一张表情就能把进程内存
   * 顶上去（审查 2026-12-11 P0-2：6000×6000 实测 +209MB）。
   *
   * 4096×4096 ≈ 1678 万像素，是 QQ 头像/表情的几十倍，正常图片碰不到；
   * 超过就当作"不认识的 PNG"返回 null，调用方原样发原图，不影响功能。
   */
  const MAX_PIXELS = 4096 * 4096;
  const total = width * height;
  if (!Number.isSafeInteger(total) || total <= 0 || total > MAX_PIXELS) return null;
  const stride = width * channels;
  if (!Number.isSafeInteger(stride) || stride <= 0) return null;
  // 解压输出也必须有上限：IDAT 可以解出远超声明的数据，不能任由它分配
  const raw = zlib.inflateSync(Buffer.concat(idat), { maxOutputLength: (stride + 1) * height });
  if (raw.length < (stride + 1) * height) return null;

  // 逐行反滤波（filter byte + 前一行重建）
  const pixels = Buffer.alloc(stride * height);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, y * (stride + 1) + 1 + stride);
    const out = Buffer.alloc(stride);
    for (let x = 0; x < stride; x += 1) {
      const a = x >= channels ? out[x - channels] : 0;
      const b = prev[x];
      const c = x >= channels ? prev[x - channels] : 0;
      let v = line[x];
      if (filter === 1) v += a;
      else if (filter === 2) v += b;
      else if (filter === 3) v += Math.floor((a + b) / 2);
      else if (filter === 4) v += paeth(a, b, c);
      out[x] = v & 0xff;
    }
    out.copy(pixels, y * stride);
    prev = out;
  }

  // 展开成 RGBA
  const rgba = Buffer.alloc(width * height * 4);
  const p = (x, y) => pixels[y * stride + x * channels];
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const o = (y * width + x) * 4;
      if (colorType === 0) {
        const g = p(x, y);
        rgba[o] = g; rgba[o + 1] = g; rgba[o + 2] = g; rgba[o + 3] = 255;
      } else if (colorType === 4) {
        const g = p(x, y);
        rgba[o] = g; rgba[o + 1] = g; rgba[o + 2] = g; rgba[o + 3] = pixels[y * stride + x * channels + 1];
      } else if (colorType === 2) {
        rgba[o] = pixels[y * stride + x * channels];
        rgba[o + 1] = pixels[y * stride + x * channels + 1];
        rgba[o + 2] = pixels[y * stride + x * channels + 2];
        rgba[o + 3] = 255;
      } else if (colorType === 6) {
        const i = y * stride + x * channels;
        rgba[o] = pixels[i]; rgba[o + 1] = pixels[i + 1]; rgba[o + 2] = pixels[i + 2]; rgba[o + 3] = pixels[i + 3];
      } else {
        // 调色板：PLTE 里是 RGB，tRNS 里按索引给 alpha
        const idx = p(x, y);
        const pi = idx * 3;
        if (palette && pi + 2 < palette.length) {
          rgba[o] = palette[pi]; rgba[o + 1] = palette[pi + 1]; rgba[o + 2] = palette[pi + 2];
          rgba[o + 3] = trns && idx < trns.length ? trns[idx] : 255;
        } else {
          rgba[o + 3] = 0;
        }
      }
    }
  }
  return { width, height, rgba };
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * 双线性缩放（预乘 alpha，避免透明边缘发黑）。
 */
function resizeRgba(src, width, height, dw, dh) {
  const out = Buffer.alloc(dw * dh * 4);
  const sx = width / dw;
  const sy = height / dh;
  for (let y = 0; y < dh; y += 1) {
    const fy = (y + 0.5) * sy - 0.5;
    const y0 = Math.max(0, Math.min(height - 1, Math.floor(fy)));
    const y1 = Math.max(0, Math.min(height - 1, y0 + 1));
    const wy = fy - y0;
    for (let x = 0; x < dw; x += 1) {
      const fx = (x + 0.5) * sx - 0.5;
      const x0 = Math.max(0, Math.min(width - 1, Math.floor(fx)));
      const x1 = Math.max(0, Math.min(width - 1, x0 + 1));
      const wx = fx - x0;
      const o = (y * dw + x) * 4;
      let r = 0; let g = 0; let b = 0; let a = 0;
      for (const [cx, cy, w] of [
        [x0, y0, (1 - wx) * (1 - wy)],
        [x1, y0, wx * (1 - wy)],
        [x0, y1, (1 - wx) * wy],
        [x1, y1, wx * wy],
      ]) {
        const i = (cy * width + cx) * 4;
        const al = src[i + 3] / 255;
        r += src[i] * al * w;
        g += src[i + 1] * al * w;
        b += src[i + 2] * al * w;
        a += src[i + 3] * w;
      }
      const alpha = a > 0 ? a : 0;
      out[o] = alpha > 0 ? Math.round((r / (a / 255 || 1))) : 0;
      out[o + 1] = alpha > 0 ? Math.round((g / (a / 255 || 1))) : 0;
      out[o + 2] = alpha > 0 ? Math.round((b / (a / 255 || 1))) : 0;
      out[o + 3] = Math.round(alpha);
    }
  }
  return out;
}

/**
 * 把表情 PNG 缩到最长边 `maxPx`。
 *
 * @returns {{ok:true,path:string,width:number,height:number,scaled:boolean}|{ok:false,note:string}}
 *   `path` 可能还是原文件（已经够小、或不是 PNG）：调用方直接拿去用即可。
 */
export function shrinkEmotePng(localPath, { maxPx = 512, cacheDir = '' } = {}) {
  const cap = Math.max(64, Number(maxPx) || 512);
  try {
    const st = fs.statSync(localPath);
    if (!st.isFile()) return { ok: false, note: '不是文件' };
  } catch (err) {
    return { ok: false, note: String(err?.message ?? err) };
  }
  const buf = fs.readFileSync(localPath);
  if (!isPng(buf)) return { ok: false, note: '不是 PNG（保持原图）' };
  const img = (() => {
    try {
      return decodePng(buf);
    } catch (err) {
      // 解压超上限（像素炸弹的另一种形态）会抛；当成"不支持"保持原图
      return null;
    }
  })();
  if (!img) return { ok: false, note: 'PNG 形态不支持（保持原图）' };
  const longest = Math.max(img.width, img.height);
  if (longest <= cap) return { ok: true, path: localPath, width: img.width, height: img.height, scaled: false };
  const scale = cap / longest;
  const dw = Math.max(1, Math.round(img.width * scale));
  const dh = Math.max(1, Math.round(img.height * scale));
  const rgba = resizeRgba(img.rgba, img.width, img.height, dw, dh);
  const out = encodePng(dw, dh, rgba);
  // 尺寸小了，字节未必小：原图若码率极低（调色板/纯色小图），重编码成 RGBA 反而更大。
  // 这种情况保持原图，别为了省 token 反而让请求和流量涨上去。
  if (out.length >= buf.length) {
    return { ok: false, note: `缩图后反而更大（${Math.round(out.length / 1024)}KB ≥ ${Math.round(buf.length / 1024)}KB），保持原图` };
  }
  let dir = cacheDir;
  if (!dir) dir = path.dirname(localPath);
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch {
    /* 目录建不了就退回临时目录旁边 */
  }
  const digest = digestOf(localPath);
  const file = path.join(dir, `${digest}-${cap}.png`);
  try {
    fs.writeFileSync(file, out);
  } catch (err) {
    return { ok: false, note: String(err?.message ?? err) };
  }
  return { ok: true, path: file, width: dw, height: dh, scaled: true };
}
