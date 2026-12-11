/**
 * 存档 / 被动配额 / 附件分类 的回归自检。
 *
 * 这三块是审计报告里"真 bug 但自带自检完全没覆盖"的盲区：
 *
 *  1. `ConversationArchive.since()/recent()` 跨分段取窗：以前 `recent(30)`
 *     只读最后一个分段，`since()` 从新往老读还会跳段 → 摘要游标一次跳过整段；
 *  2. markdown 降级到纯文本时 `msg_seq` 会 +1，被动池只 `commit` 一次 →
 *     下一个序号撞上刚用过的，40054005 把整个 msg_id 的配额作废；
 *  3. 附件没有 `content_type` 时，`.mp4/.wav` 全归 `file`，文件名带 `audio`
 *     的 txt 又反过来被当成语音。
 *
 * 全部纯本地：临时目录 + 假 API，跑完就删。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const src = (p) => pathToFileURL(path.join(DIR, '..', 'src', p)).href;

const { ConversationArchive } = await import(src('lib/archive.js'));
const { Sender, PassivePool } = await import(src('lib/reply.js'));
const { classifyAttachment } = await import(src('lib/normalize.js'));

let pass = 0;
let fail = 0;
const ok = (name, cond, detail = '') => {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${name}${detail ? `：${detail}` : ''}`);
  }
};

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'archive-check-'));

try {
  // ---------- 1) 多段存档 ----------
  console.log('\n===== 多段存档 since / recent =====');
  const arch = new ConversationArchive({ dir: path.join(tmp, 'archive'), segmentBytes: 64 * 1024 });
  const key = 'group:TESTGROUP';
  const N = 600;
  for (let i = 0; i < N; i += 1) {
    arch.append(key, {
      t: 'in',
      id: `m${i}`,
      ts: 1_700_000_000_000 + i,
      text: `m${i} ${'填充 '.repeat(120)}`,
      member: '某人',
    });
  }
  const segs = fs.readdirSync(path.join(tmp, 'archive', 'group_TESTGROUP')).filter((f) => f.startsWith('seg-')).length;
  ok(`600 条真的写了多段（${segs} 段）`, segs > 1);

  const since = arch.since(key, { sinceTs: 0, limit: 200 });
  ok('since 从最早一条开始取', String(since[0]?.text ?? '').startsWith('m0'), String(since[0]?.text ?? '').slice(0, 12));
  ok('since 取满 200 条', since.length === 200, `length=${since.length}`);
  ok('since 的第 200 条是 m199', String(since[199]?.text ?? '').startsWith('m199'), String(since[199]?.text ?? '').slice(0, 12));

  const recent = arch.recent(key, 30);
  ok('recent(30) 跨段取满 30 条', recent.length === 30, `length=${recent.length}`);
  ok('recent 从 m570 开始', String(recent[0]?.text ?? '').startsWith('m570'), String(recent[0]?.text ?? '').slice(0, 12));
  ok('recent 最后一条是 m599', String(recent[29]?.text ?? '').startsWith('m599'), String(recent[29]?.text ?? '').slice(0, 12));

  // 连续压两轮，游标只能往前走、不回退
  const arch2 = new ConversationArchive({ dir: path.join(tmp, 'archive2'), segmentBytes: 64 * 1024 });
  for (let i = 0; i < 80; i += 1) arch2.append(key, { t: 'in', id: `n${i}`, ts: 1_700_100_000_000 + i, text: `n${i}` });
  ok('游标：第一轮能取到 1..40 条', arch2.since(key, { sinceTs: 1_700_100_000_000, limit: 40 }).length === 40);

  // ---------- 2) 降级后的被动配额 ----------
  console.log('\n===== markdown 降级后的 msg_seq =====');
  const calls = [];
  const api = {
    async call(method, url, body) {
      calls.push({ type: body.msg_type, seq: body.msg_seq });
      if (body.msg_type === 2) return { ok: false, status: 400, code: 304036, hint: 'markdown 不可用' };
      return { ok: true, data: { id: 'x', timestamp: 1 } };
    },
    async uploadMedia() {
      return { ok: false, hint: 'n/a' };
    },
  };
  const pool = new PassivePool({ windowMs: 300_000, maxUses: 5 });
  pool.push(key, 'MSGID0001');
  const sender = new Sender({
    api,
    pool,
    config: { reply: { preferPassive: true, allowProactive: true, chunkChars: 5000 } },
    log: () => {},
  });
  const first = await sender.send({ scene: 'group', targetId: 'TESTGROUP', text: '**加粗** 正文', markdown: true, conversationKey: key });
  ok('降级后仍然发成功', first.ok === true, JSON.stringify(first));
  ok('实际发了 seq 1（markdown）+ seq 2（纯文本）', calls.map((c) => c.seq).join(',') === '1,2', calls.map((c) => c.seq).join(','));
  ok('池子推进到 3，不会重复用 seq 2', pool.peek(key)?.msg_seq === 3, `peek=${pool.peek(key)?.msg_seq}`);

  const second = await sender.send({ scene: 'group', targetId: 'TESTGROUP', text: '第二条', markdown: false, conversationKey: key });
  ok('下一次发送用的是 seq 3', second.ok === true && calls[calls.length - 1].seq === 3, JSON.stringify(calls[calls.length - 1]));

  // ---------- 3) 附件分类 ----------
  console.log('\n===== 附件分类（无 content_type） =====');
  ok('a.mp4 → video', classifyAttachment({ filename: 'a.mp4' }) === 'video');
  ok('a.mov → video', classifyAttachment({ filename: 'a.mov' }) === 'video');
  ok('a.wav → voice', classifyAttachment({ filename: 'a.wav' }) === 'voice');
  ok('a.m4a → voice', classifyAttachment({ filename: 'a.m4a' }) === 'voice');
  ok('audio-notes.txt 不会被当成语音', classifyAttachment({ filename: 'audio-notes.txt' }) === 'file');
  ok('content_type 优先（image/png）', classifyAttachment({ content_type: 'image/png', filename: 'x.bin' }) === 'image');
  ok('未知扩展名仍是 file', classifyAttachment({ filename: 'x.zip' }) === 'file');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}

console.log(`\n完成：通过 ${pass}，失败 ${fail}`);
if (fail) process.exitCode = 1;
