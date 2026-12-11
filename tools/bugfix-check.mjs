#!/usr/bin/env node
/**
 * 2026-12-11 审查（qqbot2-当前版本审查.md）真 bug 的回归自检。
 *
 * 覆盖：
 *  · PNG 像素炸弹（IHDR 报 6000×6000，文件只有几十字节）必须被挡住；
 *  · 群聊纯语音（有转写）要能被 always / 打分分支看见；
 *  · `composeSheet` 的格子被 `max(64, …)` 顶回去时，最终长边仍 ≤ maxSheetPx；
 *  · `preAnalyze` 每条消息最多识 `vision.maxImages` 张（下载/编号照常）；
 *  · 回顾里没有 url 的老存档按"图片序号"对齐描述，不被附件下标带偏。
 *
 *   node tools/bugfix-check.mjs
 */
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import { decodePng } from '../src/lib/png-scale.js';
import { composeSheet, encodePng } from '../src/lib/anim.js';
import { SpeakPolicy } from '../src/lib/policy.js';
import { bodyOfRecord } from '../src/lib/recap.js';
import { Engine } from '../src/engine.mjs';

let bad = 0;
let checks = 0;
const report = (ok, label, note = '') => {
  checks += 1;
  if (!ok) bad += 1;
  console.log(`${ok ? '✓' : '✗'} ${label}${note ? ` → ${note}` : ''}`);
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-bugfix-'));

// ---------------------------------------------------------------- PNG 炸弹
/** 造一个指定宽高、IDAT 很小的 PNG（不校验 CRC，够 decodePng 解析）。 */
function pngWithSize(width, height) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 'latin1');
    data.copy(out, 8);
    return out;
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bitDepth
  ihdr[9] = 6; // RGBA
  return Buffer.concat([
    sig,
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(Buffer.from([0, 0, 0, 0]))),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

{
  const bomb = pngWithSize(6000, 6000);
  report(bomb.length < 100, '炸弹样本本身很小（几十字节）', `${bomb.length}B`);
  let r;
  const before = process.memoryUsage().rss;
  try {
    r = decodePng(bomb);
  } catch (err) {
    r = { threw: String(err?.message ?? err) };
  }
  const after = process.memoryUsage().rss;
  report(r === null, '6000×6000 像素炸弹被拒绝（返回 null）', String(r));
  report(after - before < 40 * 1024 * 1024, '没有为它分配 ~200MB 内存', `RSS +${Math.round((after - before) / 1024 / 1024)}MB`);
}

{
  // 正常小图不能被误伤
  const w = 4;
  const h = 4;
  const rgba = new Uint8Array(w * h * 4);
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = 200; rgba[i + 1] = 80; rgba[i + 2] = 40; rgba[i + 3] = 255;
  }
  const png = encodePng(w, h, rgba);
  const img = decodePng(png);
  report(img && img.width === w && img.height === h, '正常 4×4 PNG 仍能解', img ? `${img.width}×${img.height}` : 'null');
}

// ---------------------------------------------------------------- 语音转写
{
  const make = (speak, groupMode = 'assist') => ({
    group: { mode: groupMode, threshold: 0.3, mediaOnlyReply: false, cooldownEnabled: false, cooldownSec: 0, rateLimitEnabled: false, maxPerHour: 0 },
    speak: { mode: speak },
  });
  const voice = (asrText, scene = 'group') => ({
    scene,
    conversationKey: 'group:T',
    text: '',
    atMe: false,
    attachments: [{ kind: 'voice', url: 'u1', asrText }],
  });

  const always = new SpeakPolicy({ config: make('always') });
  const r1 = always.decide(voice('今天吃啥？'));
  report(r1.wake === true, 'always 模式：群聊纯语音（有转写）会醒', r1.reason);

  const rule = new SpeakPolicy({ config: make('rule') });
  const r2 = rule.decide(voice('你们在聊什么？'));
  report(r2.wake === true, 'rule 模式：语音转写照常参与打分（疑问句过阈值）', r2.reason);

  const c2c = new SpeakPolicy({ config: make('rule') });
  const r3 = c2c.decide(voice('在吗', 'c2c'));
  report(r3.wake === true, '私聊语音（有转写）照常醒', r3.reason);

  const empty = new SpeakPolicy({ config: make('always') });
  const r4 = empty.decide(voice(''));
  report(r4.wake === false, '语音没有转写 → 仍当纯媒体，等文字', r4.reason);
}

// ---------------------------------------------------------------- 拼图上限
{
  const cells = Array.from({ length: 16 }, (_, i) => ({
    rgba: new Uint8Array(2 * 2 * 4).fill(50),
    width: 2,
    height: 2,
    index: i,
    atMs: i * 100,
  }));
  const sheet = composeSheet(cells, { cellPx: 320, maxSheetPx: 256 });
  report(Math.max(sheet.width, sheet.height) <= 256, '16 帧 + cap 256：长边仍 ≤ 256', `${sheet.width}×${sheet.height}`);
  const okSheet = composeSheet(cells, { cellPx: 200, maxSheetPx: 1024 });
  report(Math.max(okSheet.width, okSheet.height) <= 1024, '正常 cap 1024 不误伤', `${okSheet.width}×${okSheet.height}`);
}

// ---------------------------------------------------------------- 识图上限
{
  let requests = 0;
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      requests += 1;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: '一张测试图' } }], usage: {} }));
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;

  const config = {
    botName: '测',
    model: {
      vision: {
        mode: 'relay',
        baseUrl: `http://127.0.0.1:${port}`,
        apiKey: 'sk-test',
        model: 'v-test',
        maxImages: 3,
        maxBytes: 10 * 1024 * 1024,
        timeoutMs: 5000,
        waitBeforeTurnMs: 0,
        anim: { enabled: false },
      },
    },
  };
  const smallPng = encodePng(2, 2, new Uint8Array(2 * 2 * 4).fill(9));
  const eng = Object.create(Engine.prototype);
  eng.config = config;
  eng.log = () => {};
  eng.dirConfig = { vision: tmp };
  eng.visionCache = { enabled: false };
  eng.pendingImages = new Map();
  eng.pendingVision = new Map();
  eng.animSheets = new Map();
  eng.archive = { recent: () => [], annotate: () => {} };
  let downloads = 0;
  eng.media = {
    download: async () => {
      downloads += 1;
      const p = path.join(tmp, `img-${downloads}.png`);
      fs.writeFileSync(p, smallPng);
      return p;
    },
  };

  const msg = {
    msgId: 'm1',
    archiveId: 'a1',
    attachments: Array.from({ length: 8 }, (_, i) => ({ kind: 'image', url: `u${i}` })),
  };
  await Engine.prototype.preAnalyze.call(eng, 'group:T', msg);
  server.close();

  report(requests === 3, '每条消息只识 maxImages=3 张', `请求 ${requests} 次`);
  report(downloads === 8, '超限的图仍照常下载（编号/qq_see 还能用）', `下载 ${downloads} 张`);
  report(msg.attachments.every((a) => a.localPath), '8 张都拿到了本地路径', '');
}

// ---------------------------------------------------------------- 回顾老存档
{
  const rec = {
    id: 'r1',
    text: '发了两张图',
    attachments: [
      { kind: 'file', name: 'a.txt' },
      { kind: 'image', url: '', name: 'imgA' },
    ],
    ai: [
      { idx: 0, text: '第一张：猫' },
      { idx: 1, text: '第二张：狗' },
    ],
  };
  const s = bodyOfRecord(rec, { descMax: 40 });
  report(s.includes('第一张：猫'), '老存档按图片序号对齐（不是附件下标）', s);
}

// ---------------------------------------------------------------- 换行/仓库约定
{
  const sh = fs.readFileSync(new URL('../start.sh', import.meta.url));
  report(!sh.includes(0x0d), 'start.sh 是 LF（Linux 能直接执行）', `CR=${(sh.toString('binary').match(/\r/g) || []).length}`);
  const ga = new URL('../.gitattributes', import.meta.url);
  report(fs.existsSync(ga), '.gitattributes 存在（固定 .sh=LF / .bat=CRLF）', '');
}

try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* 清不掉就算了 */ }

console.log(`\n${bad ? '✗' : '✓'} 共 ${checks} 项，失败 ${bad} 项`);
process.exit(bad ? 1 : 0);
