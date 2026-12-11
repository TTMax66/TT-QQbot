/**
 * 动图/视频抽帧自检。
 *
 *   node tools/anim-check.mjs
 *
 * 这里**自己造 GIF**，不依赖任何素材文件：仓库里放一张动图，
 * 以后谁都不会去维护它；而现造的数据能精确知道"第几帧应该是什么颜色"，
 * 才能验证解码、抽帧、拼图、缓存这几步是不是真的对。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  animKindOf,
  animKindOfFile,
  buildAnimSheet,
  buildAnimSheetSync,
  parseGif,
  pickFrameIndices,
  parseFfmpegProbe,
  sheetNote,
} from '../src/lib/anim.js';

let failed = 0;
const ok = (cond, msg) => {
  if (cond) console.log(`  ✓ ${msg}`);
  else {
    failed += 1;
    console.log(`  ✗ ${msg}`);
  }
};

// ---------------------------------------------------------------- 造 GIF

/**
 * 极简 GIF89a 编码器（只为自检服务）。
 *
 * LZW 用「每 126 个码就发一次 CLEAR」的写法绕开字典增长：
 * 码宽永远是 minCodeSize+1，不需要实现真正的字典。文件会大一点，
 * 但自检要的是**确定性**，不是压缩率。
 */
function lzwUncompressed(indices, minCodeSize) {
  const clear = 1 << minCodeSize;
  const end = clear + 1;
  const width = minCodeSize + 1;
  const codes = [];
  codes.push(clear);
  let n = 0;
  for (const v of indices) {
    codes.push(v);
    n += 1;
    // 再塞一个，解码端的码宽就会涨到 9 位 —— 提前清表，码宽就一直是 8 位
    if (n >= clear - 2) {
      codes.push(clear);
      n = 0;
    }
  }
  codes.push(end);

  const bytes = [];
  let acc = 0;
  let bits = 0;
  for (const c of codes) {
    acc |= c << bits;
    bits += width;
    while (bits >= 8) {
      bytes.push(acc & 0xff);
      acc >>= 8;
      bits -= 8;
    }
  }
  if (bits > 0) bytes.push(acc & 0xff);

  const out = [minCodeSize];
  for (let i = 0; i < bytes.length; i += 255) {
    const chunk = bytes.slice(i, i + 255);
    out.push(chunk.length, ...chunk);
  }
  out.push(0);
  return Buffer.from(out);
}

/**
 * @param {Array<{delayMs:number, rgb:[number,number,number]}>} frames
 * @param {number} size 边长（正方形，省得算偏移）
 */
function makeGif(frames, size = 24) {
  const minCodeSize = 7; // 128 色表
  const parts = [];
  parts.push(Buffer.from('GIF89a', 'ascii'));
  // 逻辑屏幕描述符：有全局色表、色深 8 位、色表 2^7 = 128 项（size 字段写 6，不是 7）
  parts.push(Buffer.from([size & 0xff, (size >> 8) & 0xff, size & 0xff, (size >> 8) & 0xff, 0xf6, 0, 0]));
  const table = Buffer.alloc(128 * 3);
  for (const [i, f] of frames.entries()) {
    // 调色板第 i+1 项放这一帧的主色（第 0 项留黑当背景）
    table[(i + 1) * 3] = f.rgb[0];
    table[(i + 1) * 3 + 1] = f.rgb[1];
    table[(i + 1) * 3 + 2] = f.rgb[2];
  }
  parts.push(table);
  // Netscape 循环 0 次 = 无限循环
  parts.push(Buffer.from([0x21, 0xff, 0x0b, ...Buffer.from('NETSCAPE2.0', 'ascii'), 0x03, 0x01, 0x00, 0x00, 0x00]));

  for (const [i, f] of frames.entries()) {
    const delay = Math.max(1, Math.round((f.delayMs ?? 100) / 10));
    // 图形控制扩展：不处置（disposal=1 保留），无透明
    parts.push(Buffer.from([0x21, 0xf9, 0x04, 0x04, delay & 0xff, (delay >> 8) & 0xff, 0x00, 0x00]));
    // 图像描述符
    parts.push(Buffer.from([0x2c, 0, 0, 0, 0, size & 0xff, (size >> 8) & 0xff, size & 0xff, (size >> 8) & 0xff, 0x00]));
    // 每一帧：左半边是主色、右半边是背景色，这样拼图出来能一眼看出"帧变了"
    const px = new Array(size * size);
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) px[y * size + x] = x < size / 2 ? i + 1 : 0;
    }
    parts.push(lzwUncompressed(px, minCodeSize));
  }
  parts.push(Buffer.from([0x3b]));
  return Buffer.concat(parts);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'anim-check-'));
const log = () => {};

// ---------------------------------------------------------------- 1. 解析
console.log('\n===== 解析 =====');
const gifBuf = makeGif([
  { delayMs: 100, rgb: [255, 0, 0] },
  { delayMs: 100, rgb: [0, 255, 0] },
  { delayMs: 100, rgb: [0, 0, 255] },
  { delayMs: 100, rgb: [255, 255, 0] },
]);
const gifPath = path.join(dir, 'a.gif');
fs.writeFileSync(gifPath, gifBuf);

const parsed = parseGif(gifBuf);
ok(parsed.frames.length === 4, `4 帧解析出来了（实际 ${parsed.frames.length}）`);
ok(parsed.width === 24 && parsed.height === 24, `尺寸 24×24（实际 ${parsed.width}×${parsed.height}）`);
ok(parsed.durationMs === 400, `总时长 400ms（实际 ${parsed.durationMs}）`);
ok(parsed.loops === 0, `循环标记解析到（实际 ${parsed.loops}）`);
ok(animKindOf(gifBuf) === 'gif', '文件头判成 gif');
ok(animKindOfFile(gifPath) === 'gif', '按路径也能判成 gif');
ok(animKindOfFile(path.join(dir, 'nope.png')) === '', '不存在的文件返回空（不抛）');

// ---------------------------------------------------------------- 2. 抽帧
console.log('\n===== 抽帧 =====');
const picked3 = pickFrameIndices(parsed, { minFrames: 3, maxFrames: 9, intervalSec: 1.2 });
ok(picked3.length >= 3, `短动图至少抽 3 帧（实际 ${picked3.length}）`);
ok(picked3[0] === 0, '第一帧一定是首帧');
ok(picked3[picked3.length - 1] === parsed.frames.length - 1, '最后一帧一定是尾帧');
ok(new Set(picked3).size === picked3.length, '抽出来的帧号不重复');
ok(picked3.every((i) => i >= 0 && i < parsed.frames.length), '帧号都在范围内');

const pickedAll = pickFrameIndices(parsed, { minFrames: 1, maxFrames: 99, intervalSec: 0.2 });
ok(pickedAll.length <= 99, `maxFrames 是硬上限（实际 ${pickedAll.length}）`);

/**
 * 长动图的「补帧」和「抽稀」是两条独立的路，会撞到相邻帧上。
 *
 * 30 秒 / 600 帧 / 每帧 50ms 的实测里出过 `299, 312`（相隔 0.65 秒）——
 * 两张几乎一样的格子既占位置又白花 token。这里固定造一个 600 帧的假动图来盯这条。
 */
{
  const long = { frames: Array.from({ length: 600 }, () => ({ delayMs: 50 })), durationMs: 30000 };
  const lp = pickFrameIndices(long, { minFrames: 3, maxFrames: 9, intervalSec: 1.2 });
  let minGap = Infinity;
  for (let i = 1; i < lp.length; i++) minGap = Math.min(minGap, lp[i] - lp[i - 1]);
  ok(lp.length <= 9, `长动图不超过 9 帧（实际 ${lp.length}）`);
  ok(lp[0] === 0 && lp[lp.length - 1] === 599, '长动图仍然保留首尾帧');
  ok(minGap >= 20, `相邻帧不挨太近（最小间隔 ${minGap} 帧）`);
  const short = pickFrameIndices({ frames: Array.from({ length: 5 }, () => ({ delayMs: 100 })), durationMs: 500 }, { minFrames: 3, maxFrames: 9 });
  ok(short.length === 3 && short[0] === 0 && short[2] === 4, `5 帧的短动图抽首/中/尾（${short.join(',')}）`);
}

// ---------------------------------------------------------------- 2.5 视频探针解析
console.log('\n===== 视频探针解析 =====');
{
  // 真实 ffmpeg 的 stderr（截取关键行），不同版本略有差别，两种都验
  const sample = [
    'ffmpeg version 6.1.1-full_build Copyright (c) 2000-2023 the FFmpeg developers',
    'Input #0, mov,mp4,m4a,3gp,3g2,mj2, from \'a.mp4\':',
    '  Duration: 00:00:12.34, start: 0.000000, bitrate: 1200 kb/s',
    '  Stream #0:0[0x1](und): Video: h264 (High) (avc1 / 0x31637661), yuv420p, 1080x1920, 30 fps',
    '  Stream #0:1[0x2](und): Audio: aac (LC), 48000 Hz, stereo, fltp, 128 kb/s',
  ].join('\n');
  const p1 = parseFfmpegProbe(sample);
  ok(p1 && p1.durationMs === 12340, `读得出时长（${p1?.durationMs}ms）`);
  ok(p1 && p1.width === 1080 && p1.height === 1920, `分辨率取的是 Video 流（${p1?.width}×${p1?.height}）`);

  // 音频在前的怪顺序：不能把音频流的采样率当成分辨率
  const audioFirst = [
    '  Duration: 00:01:00.00, start: 0.000000, bitrate: 64 kb/s',
    '  Stream #0:0: Audio: aac, 48000 Hz, mono',
    '  Stream #0:1: Video: h264, yuv420p, 720x1280',
  ].join('\n');
  const p2 = parseFfmpegProbe(audioFirst);
  ok(p2 && p2.width === 720 && p2.height === 1280, `音频在前也不误读分辨率（${p2?.width}×${p2?.height}）`);
  ok(p2 && p2.durationMs === 60000, `音频在前也能读时长（${p2?.durationMs}ms）`);

  ok(parseFfmpegProbe('') === null, '空输入返回 null（不抛）');
  ok(parseFfmpegProbe('随便一段没有 Duration 的输出') === null, '没有 Duration 时返回 null');
}

// ---------------------------------------------------------------- 3. 拼图
console.log('\n===== 拼图 =====');
const cacheDir = path.join(dir, 'sheets');
const r1 = await buildAnimSheet(gifPath, { cacheDir, maxMB: 30, log });
ok(r1.ok === true, `异步抽帧成功（${r1.note ?? ''}）`);
ok(r1.path && fs.existsSync(r1.path), '拼图落盘了');
ok(r1.width > 0 && r1.height > 0, `拼图有尺寸（${r1.width}×${r1.height}）`);
ok(r1.cols > 0 && r1.rows > 0, `拼图是网格（${r1.cols}×${r1.rows}）`);
ok(r1.picked.length === r1.cols * r1.rows, `格子数等于抽帧数（${r1.picked.length} vs ${r1.cols * r1.rows}）`);
ok(r1.frames === 4, `记下了原动图帧数（${r1.frames}）`);
ok(r1.durationMs === 400, `记下了原动图时长（${r1.durationMs}）`);
// PNG 魔数：确实是张图，不是空文件
const pngHead = fs.readFileSync(r1.path).subarray(0, 8);
ok(pngHead.equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])), '落盘的是合法 PNG');

const r2 = await buildAnimSheet(gifPath, { cacheDir, maxMB: 30, log });
ok(r2.cached === true, '第二次命中缓存');
ok(r2.path === r1.path, '缓存命中拿到同一张图');
ok(r2.picked.length === r1.picked.length && r2.frames === r1.frames, '缓存命中时元数据（帧数/帧号）也还原了');
ok(r2.durationMs === r1.durationMs, '缓存命中时时长也还原了');

// ---------------------------------------------------------------- 4. 同步版
console.log('\n===== 同步版（直连模式塞图用）=====');
const s1 = buildAnimSheetSync(gifPath, { cacheDir, maxMB: 30, log });
ok(s1.ok === true, '同步版能处理 GIF');
ok(s1.cached === true, '同步版也走缓存（不重复解码）');
ok(s1.path === r1.path, '同步版和异步版是同一张图');

const pngPath = path.join(dir, 'x.png');
fs.writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]));
const s2 = buildAnimSheetSync(pngPath, { cacheDir, log });
ok(s2.ok === false, '普通 PNG 不走抽帧');
ok(s2.note.includes('不是动图'), `普通 PNG 给出理由（${s2.note}）`);

// ---------------------------------------------------------------- 5. 静态 GIF
console.log('\n===== 静态 GIF =====');
const stillPath = path.join(dir, 'still.gif');
fs.writeFileSync(stillPath, makeGif([{ delayMs: 100, rgb: [10, 20, 30] }]));
const st = await buildAnimSheet(stillPath, { cacheDir, log });
ok(st.ok === false, '只有一帧的 GIF 不拼图');
ok(st.single === true, '标记成 single（上层按普通图片处理）');

// ---------------------------------------------------------------- 6. 兜底
console.log('\n===== 兜底 =====');
/**
 * 大小上限。注意 `maxMB` 会被夹到 [1, 200]（见 `normOpts`），所以这里
 * 造一个真的超过 1MB 的文件，而不是传一个 0.0001 的怪值 —— 那个值会被夹成 1MB，
 * 测的就不是"超限"而是"夹取"了。
 */
const fatPath = path.join(dir, 'fat.gif');
fs.writeFileSync(fatPath, Buffer.concat([gifBuf, Buffer.alloc(1200 * 1024)]));
const big = await buildAnimSheet(fatPath, { cacheDir, maxMB: 1, log });
ok(big.ok === false, '超过大小上限时失败');
ok(String(big.note).includes('太大'), `给出"太大"的理由（${big.note}）`);

const missing = await buildAnimSheet(path.join(dir, 'none.mp4'), { cacheDir, log });
ok(missing.ok === false, '文件不存在时失败（不抛）');
ok(missing.kind === '', '文件不存在时没有猜类型');

const videoNoFfmpeg = path.join(dir, 'v.mp4');
// 造一个只有 ftyp 头的假 mp4：类型能判成 video，但抽不出帧
fs.writeFileSync(videoNoFfmpeg, Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom', 'ascii'), Buffer.alloc(64)]));
const vd = await buildAnimSheet(videoNoFfmpeg, { cacheDir, video: true, ffmpeg: path.join(dir, 'no-such-ffmpeg.exe'), log });
ok(vd.ok === false, '视频抽不了帧时失败');
ok(vd.kind === 'video', '失败时仍然报对了类型（video）');
ok(String(vd.note).length > 0, `失败带说明（${vd.note}）`);

const vOff = await buildAnimSheet(videoNoFfmpeg, { cacheDir, video: false, log });
ok(vOff.ok === false && String(vOff.note).includes('没开'), 'anim.video=false 时直接说没开');

// ---------------------------------------------------------------- 7. 提示词
console.log('\n===== 提示词 =====');
const note = sheetNote(r1);
ok(note.includes('动图'), '说明里点明是动图');
ok(note.includes(String(r1.picked.length)), `说明里带了帧数（${r1.picked.length}）`);
ok(note.includes('变化过程'), '说明里要求理解"变化过程"');
ok(sheetNote({ ...r1, kind: 'video' }).includes('视频'), '视频的说明用"视频"这个词');

// ---------------------------------------------------------------- 8. 参数夹取
console.log('\n===== 参数夹取 =====');
const weird = await buildAnimSheet(gifPath, {
  cacheDir,
  maxMB: 30,
  cellPx: 99999,
  maxSheetPx: 1,
  maxFrames: 999,
  minFrames: 0,
  intervalSec: -5,
  log,
});
ok(weird.ok === true, '极端参数不会崩');
ok(weird.width <= 2048 && weird.height <= 2048, `拼图长边被夹住（${weird.width}×${weird.height}）`);

console.log(failed ? `\n✗ ${failed} 项失败` : '\n✓ 抽帧自检全部通过');
try {
  fs.rmSync(dir, { recursive: true, force: true });
} catch {
  /* 临时目录删不掉不影响结论 */
}
process.exit(failed ? 1 : 0);
