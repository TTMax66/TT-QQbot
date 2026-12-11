/**
 * 表情静态 PNG 缩图自检（`src/lib/png-scale.js`）。
 *
 * 覆盖：编码 → 解码 → 缩放尺寸 → 颜色抽样；已经够小的不动；
 * 非 PNG 不动（返回失败原因，由上层保持原图）；JPEG/WebP 在装了 ffmpeg 时
 * 缩到 512、没装保持原图；同内容第二次命中缓存不再转码。
 */
import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert';

import { composeSheet, encodePng } from '../src/lib/anim.js';
import { decodePng, shrinkEmotePng } from '../src/lib/png-scale.js';
import { digestOf } from '../src/lib/media.js';

const TMP = path.join(process.cwd(), 'data-emote-check');
fs.rmSync(TMP, { recursive: true, force: true });
fs.mkdirSync(TMP, { recursive: true });

function makePng(w, h, fn) {
  const rgba = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const o = (y * w + x) * 4;
      const [r, g, b, a] = fn(x, y);
      rgba[o] = r; rgba[o + 1] = g; rgba[o + 2] = b; rgba[o + 3] = a;
    }
  }
  return encodePng(w, h, rgba);
}

console.log('===== 大图缩放 =====');
const bigPath = path.join(TMP, 'big.png');
fs.writeFileSync(bigPath, makePng(900, 300, (x) => (x < 450 ? [220, 40, 40, 255] : [40, 60, 220, 255])));
const r1 = shrinkEmotePng(bigPath, { maxPx: 512, cacheDir: path.join(TMP, 'emote') });
assert.ok(r1.ok, `缩图失败：${r1.note}`);
assert.ok(r1.scaled, '应该发生缩放');
assert.equal(r1.width, 512, `宽度应为 512，实际 ${r1.width}`);
assert.equal(r1.height, 171, `高度应为 171，实际 ${r1.height}`);
assert.ok(fs.existsSync(r1.path), '缩好的文件应该存在');
console.log(`  ✓ 900×300 → ${r1.width}×${r1.height}`);

const img = decodePng(fs.readFileSync(r1.path));
assert.ok(img, '缩好的 PNG 应该能解码');
const px = (x, y) => {
  const o = (y * img.width + x) * 4;
  return [img.rgba[o], img.rgba[o + 1], img.rgba[o + 2], img.rgba[o + 3]];
};
const left = px(20, 80);
const right = px(img.width - 20, 80);
assert.ok(left[0] > 180 && left[2] < 80, `左半边应该仍偏红，实际 ${left}`);
assert.ok(right[2] > 160 && right[0] < 80, `右半边应该仍偏蓝，实际 ${right}`);
console.log('  ✓ 缩放后左右颜色仍然正确');

console.log('===== 小图不缩放 =====');
const smallPath = path.join(TMP, 'small.png');
fs.writeFileSync(smallPath, makePng(120, 120, () => [10, 200, 10, 255]));
const r2 = shrinkEmotePng(smallPath, { maxPx: 512 });
assert.ok(r2.ok, '小图应该直接返回成功');
assert.equal(r2.scaled, false, '小图不该被缩放');
assert.equal(r2.path, smallPath, '小图应返回原路径');
console.log('  ✓ 120×120 保持原图');

console.log('===== 非 PNG 保持原图 =====');
const jpgPath = path.join(TMP, 'fake.jpg');
fs.writeFileSync(jpgPath, 'not a png');
const r3 = shrinkEmotePng(jpgPath, { maxPx: 512 });
assert.equal(r3.ok, false, '非 PNG 应该返回失败原因');
console.log(`  ✓ 非 PNG：${r3.note}`);

console.log('===== 造一张像样的 JPEG / 动画 WebP =====');
/** 只造文件头（带 SOF 宽高），后面塞 padding 模拟真实体积。 */
function makeJpeg(w, h, pad) {
  const sof = Buffer.from([0xff, 0xc0, 0x00, 0x0e, 0x08, h >> 8, h & 255, w >> 8, w & 255, 0x03, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]);
  return Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00]), sof, Buffer.from([0xff, 0xd9]), Buffer.alloc(pad || 0, 0x33)]);
}
function makeWebp(w, h, pad) {
  const vp8x = Buffer.alloc(18);
  vp8x.write('VP8X', 0, 'ascii');
  vp8x.writeUInt32LE(10, 4);
  vp8x[8] = 0x02; // 动画标记
  vp8x[12] = (w - 1) & 255; vp8x[13] = ((w - 1) >> 8) & 255; vp8x[14] = ((w - 1) >> 16) & 255;
  vp8x[15] = (h - 1) & 255; vp8x[16] = ((h - 1) >> 8) & 255; vp8x[17] = ((h - 1) >> 16) & 255;
  const body = Buffer.concat([Buffer.from('WEBP', 'ascii'), vp8x, Buffer.alloc(pad || 0, 0x44)]);
  const head = Buffer.from('RIFF', 'ascii');
  const buf = Buffer.concat([head, Buffer.alloc(4), body]);
  buf.writeUInt32LE(buf.length - 8, 4);
  return buf;
}

console.log('===== JPEG/WebP：没装 ffmpeg 保持原图 =====');
const { shrinkEmoteImage } = await import('../src/lib/emote-scale.js');
const jpegEmote = path.join(TMP, 'emote.jpg');
const webpEmote = path.join(TMP, 'emote.webp');
fs.writeFileSync(jpegEmote, makeJpeg(2000, 1500, 40 * 1024)); // 40KB 低码率原图
fs.writeFileSync(webpEmote, makeWebp(2000, 1500, 40 * 1024));
const noFf = shrinkEmoteImage(jpegEmote, { maxPx: 512, cacheDir: path.join(TMP, 'emote'), lookup: () => '' });
assert.equal(noFf.ok, false, '没装 ffmpeg 时 JPEG 应该保持原图');
assert.match(noFf.note, /ffmpeg/, `提示里要写明没装 ffmpeg：${noFf.note}`);
console.log(`  ✓ JPEG：${noFf.note}`);

console.log('===== 装了 ffmpeg：JPEG 缩成 JPEG、WebP 缩成 WebP =====');
const calls = [];
const fakeRun = (_exe, args) => {
  calls.push(args);
  const out = args[args.length - 1];
  fs.mkdirSync(path.dirname(out), { recursive: true });
  if (out.endsWith('.jpg')) fs.writeFileSync(out, makeJpeg(512, 300, 200));
  else fs.writeFileSync(out, makeWebp(512, 300, 200));
};
const lookup = () => 'ffmpeg-fake';
const rj = shrinkEmoteImage(jpegEmote, { maxPx: 512, cacheDir: path.join(TMP, 'emote'), lookup, run: fakeRun });
assert.ok(rj.ok, `JPEG 缩图失败：${rj.note}`);
assert.ok(rj.scaled, 'JPEG 应该发生缩放');
assert.equal(rj.width, 512);
assert.equal(rj.height, 300);
assert.equal(rj.src, 'jpeg');
assert.ok(rj.path.endsWith('.jpg'), `JPEG 应保持 JPEG 格式，实际 ${rj.path}`);
assert.ok(calls[0].includes('-q:v'), 'JPEG 要用质量参数控制体积');
assert.ok(String(calls[0][calls[0].indexOf('-vf') + 1]).includes('force_original_aspect_ratio=decrease'), '缩放要保比例');
assert.ok(calls[0].includes('-frames:v') && calls[0].includes('1'), '动画 WebP 只取首帧');
console.log(`  ✓ JPEG → ${rj.width}×${rj.height}（${path.basename(rj.path)}，${Math.round(fs.statSync(rj.path).size / 1024)}KB）`);

const rw = shrinkEmoteImage(webpEmote, { maxPx: 512, cacheDir: path.join(TMP, 'emote'), lookup, run: fakeRun });
assert.ok(rw.ok, `WebP 缩图失败：${rw.note}`);
assert.equal(rw.src, 'webp');
assert.ok(rw.path.endsWith('.webp'), `WebP 应保持 WebP 格式，实际 ${rw.path}`);
assert.equal(calls.length, 2, 'WebP 应该单独跑一次 ffmpeg');
assert.ok(calls[1].includes('libwebp'), 'WebP 用 libwebp 编码（保留透明通道）');
console.log(`  ✓ WebP → ${rw.width}×${rw.height}（${Math.round(fs.statSync(rw.path).size / 1024)}KB）`);

console.log('===== 缩图结果缓存（同内容第二次不跑 ffmpeg） =====');
const again = shrinkEmoteImage(webpEmote, { maxPx: 512, cacheDir: path.join(TMP, 'emote'), lookup, run: fakeRun });
assert.ok(again.ok && again.cached, '第二次应该命中缓存');
assert.equal(calls.length, 2, '缓存命中后不应再调 ffmpeg');
console.log('  ✓ 同一张表情第二次复用缓存');

console.log('===== 缩完反而更大：丢弃、保持原图 =====');
const tinyJpeg = path.join(TMP, 'tiny.jpg');
fs.writeFileSync(tinyJpeg, makeJpeg(2000, 1500, 1024)); // 只有 1KB 的极低码率图
const biggerRun = (_exe, args) => {
  const out = args[args.length - 1];
  fs.mkdirSync(path.dirname(out), { recursive: true });
  fs.writeFileSync(out, makeJpeg(512, 300, 4 * 1024)); // 模拟缩完 4KB，反而比原图大
};
const over = shrinkEmoteImage(tinyJpeg, { maxPx: 512, cacheDir: path.join(TMP, 'emote'), lookup, run: biggerRun });
assert.equal(over.ok, false, '缩完更大时应放弃');
assert.match(over.note, /更大/, `提示要说明为什么保持原图：${over.note}`);
assert.ok(!fs.existsSync(path.join(TMP, 'emote', `${digestOf(tinyJpeg)}-512-ff.jpg`)), '放弃的缩图不应留在缓存里');
console.log(`  ✓ ${over.note}`);

console.log('===== 抽帧拼图：调色板 PNG，体积要小 =====');
const cells = [];
for (let k = 0; k < 4; k += 1) {
  const w = 320;
  const h = 240;
  const rgba = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const o = (y * w + x) * 4;
      rgba[o] = (x * 2 + k * 30) & 255;
      rgba[o + 1] = (y * 3 + k * 10) & 255;
      rgba[o + 2] = ((x + y) * 2) & 255;
      rgba[o + 3] = 255;
    }
  }
  cells.push({ index: k, atMs: k * 100, rgba, width: w, height: h });
}
const sheet = composeSheet(cells, { cellPx: 320, maxSheetPx: 1024 });
const decoded = decodePng(sheet.png);
assert.ok(decoded, '拼图 PNG 应该能解码');
assert.equal(decoded.width, sheet.width, '拼图宽度对得上');
assert.equal(decoded.height, sheet.height, '拼图高度对得上');
// IHDR 的 colorType 在文件第 25 字节：调色板模式是 3
assert.equal(sheet.png[25], 3, `拼图应该是调色板 PNG（colorType=3），实际 ${sheet.png[25]}`);
assert.ok(sheet.png.length < 200 * 1024, `拼图体积应小于 200KB，实际 ${Math.round(sheet.png.length / 1024)}KB`);
assert.ok(
  sheet.png.length < sheet.width * sheet.height * 4 * 0.5,
  `拼图应显著小于真彩色 RGBA 的原始大小（${Math.round(sheet.width * sheet.height * 4 / 1024)}KB）`,
);
console.log(`  ✓ ${sheet.width}×${sheet.height}，${Math.round(sheet.png.length / 1024)}KB（真彩色约 ${Math.round(sheet.width * sheet.height * 4 / 1024)}KB）`);

console.log('===== 抽帧拼图：16 格排成 4×4，仍受 1024 上限约束 =====');
const many = [];
for (let k = 0; k < 16; k += 1) {
  const w = 320;
  const h = 240;
  const rgba = Buffer.alloc(w * h * 4);
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const o = (y * w + x) * 4;
      rgba[o] = (x * 2 + k * 16) & 255;
      rgba[o + 1] = (y * 3 + k * 8) & 255;
      rgba[o + 2] = ((x + y) * 2 + k * 4) & 255;
      rgba[o + 3] = 255;
    }
  }
  many.push({ index: k, atMs: k * 120, rgba, width: w, height: h });
}
const bigSheet = composeSheet(many, { cellPx: 320, maxSheetPx: 1024 });
assert.equal(bigSheet.cols, 4, `16 格应排成 4 列，实际 ${bigSheet.cols}`);
assert.equal(bigSheet.rows, 4, `16 格应排成 4 行，实际 ${bigSheet.rows}`);
assert.ok(bigSheet.width <= 1024 && bigSheet.height <= 1024, `拼图边长不能超过 1024，实际 ${bigSheet.width}×${bigSheet.height}`);
assert.equal(decodePng(bigSheet.png).width, bigSheet.width, '16 格拼图 PNG 宽度对得上');
assert.ok(bigSheet.png[25] === 3 || bigSheet.png[25] === 2, `16 格拼图应该仍是调色板/真彩色压缩格式`);
console.log(`  ✓ 16 格 → ${bigSheet.cols}×${bigSheet.rows}，${bigSheet.width}×${bigSheet.height}，${Math.round(bigSheet.png.length / 1024)}KB`);

console.log('\n✓ 表情缩图自检通过');
