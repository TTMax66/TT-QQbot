/**
 * 语音（语音条）在**主程序**里的可见性自检。
 *
 * 盯的是一件事：群友/机器人发了一条语音，模型、存档、`qq_lookup` 里
 * 看到的不能只是「语音×1」，得带内容和来源标记：
 *
 *   - 提示词：`[语音消息：转写内容]`（没转写 → `[语音消息（没转写）]`）
 *   - 回顾 bodyOfRecord：同样样式，多条合并
 *   - 存档搜索：按**转写内容**能搜到（以前只搜 `kind/name`）
 *   - 工具直发的语音（tts_speak）：`recordToolSend` 补记进存档
 *
 * 纯函数为主，不用起宿主；存档用临时目录，跑完就删。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));

/** Windows 上 `import('F:\\…')` 会被当成 `f:` 协议，用 file URL 最稳 */
const src = (p) => pathToFileURL(path.join(DIR, '..', 'src', p)).href;

const { voiceLabelOf, voiceMarkOf, hasVoiceMark, voiceRecordText } = await import(
  src('lib/voice.js')
);
const { bodyOfRecord } = await import(src('lib/recap.js'));
const { formatLine } = await import(src('prompt.mjs'));
const { ConversationArchive } = await import(src('lib/archive.js'));
const { Engine } = await import(src('engine.mjs'));

let pass = 0;
let fail = 0;
const ok = (name, cond, detail = '') => {
  if (cond) {
    pass += 1;
    console.log(`  ✓ ${name}`);
  } else {
    fail += 1;
    console.log(`  ✗ ${name}${detail ? ` —— ${detail}` : ''}`);
  }
};

console.log('\n[1] voice.js 基本样式');
ok('有转写 → [语音消息：你好]', voiceLabelOf({ kind: 'voice', asrText: '你好' }) === '[语音消息：你好]');
ok(
  '没转写 → [语音消息（没转写）]',
  voiceLabelOf({ kind: 'voice' }) === '[语音消息（没转写）]',
  voiceLabelOf({ kind: 'voice' }),
);
ok(
  '多条合并 + 计数',
  voiceMarkOf([
    { kind: 'voice', asrText: '第一句' },
    { kind: 'voice', asrText: '第二句' },
  ]) === '[语音消息×2：第一句 / 第二句]',
  voiceMarkOf([
    { kind: 'voice', asrText: '第一句' },
    { kind: 'voice', asrText: '第二句' },
  ]),
);
ok('没有语音 → 空串', voiceMarkOf([{ kind: 'image' }]) === '');
ok(
  '多行转写压成一行',
  voiceLabelOf({ kind: 'voice', asrText: '第一行\n第二行' }) === '[语音消息：第一行 第二行]',
  voiceLabelOf({ kind: 'voice', asrText: '第一行\n第二行' }),
);
ok('超长截断带省略号', voiceLabelOf({ kind: 'voice', asrText: '啊'.repeat(200) }, { max: 10 }).endsWith('…]'));
ok('hasVoiceMark 认标记', hasVoiceMark('说了句 [语音消息：好]') && !hasVoiceMark('普通文字'));
ok('voiceRecordText → 存档正文', voiceRecordText('晚安') === '[语音消息：晚安]');

console.log('\n[2] 提示词消息行');
const voiceMsg = {
  ts: 1_700_000_000_000,
  scene: 'group',
  sender: { openid: 'u1', nickname: '群友' },
  text: '',
  attachments: [{ kind: 'voice', asrText: '明天带伞', url: 'http://x/v.silk' }],
};
const line = formatLine(voiceMsg, { botName: '鱼鱼' });
ok('纯语音消息带转写', line.includes('[语音消息：明天带伞]'), line);
ok('不再出现「语音×1」', !line.includes('语音×1'), line);
ok('模型能看出是语音（不是打字）', line.includes('语音消息'), line);

const noAsr = formatLine(
  { ...voiceMsg, attachments: [{ kind: 'voice' }] },
  { botName: '鱼鱼' },
);
ok('没转写时明说「没转写」', noAsr.includes('[语音消息（没转写）]'), noAsr);

console.log('\n[3] 回顾 bodyOfRecord');
const recap = bodyOfRecord({
  t: 'in',
  ts: 1_700_000_000_000,
  text: '',
  attachments: [{ kind: 'voice', asrText: '到了到了' }],
});
ok('回顾里带语音内容', recap.includes('[语音消息：到了到了]'), recap);
ok('回顾不再只剩「1 条语音」', !recap.includes('1 条语音'), recap);
const outRecap = bodyOfRecord({
  t: 'out',
  ts: 1_700_000_000_000,
  text: '[语音消息：我先睡了]',
  attachments: [{ kind: 'voice', asrText: '我先睡了' }],
});
ok(
  '出站语音不重复拼两遍',
  outRecap === '[语音消息：我先睡了]',
  outRecap,
);

console.log('\n[4] 存档：语音内容能搜到、结果带转写');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-voice-check-'));
const archive = new ConversationArchive({ dir: path.join(tmp, 'archive') });
archive.append('group:g123', {
  t: 'in',
  ts: 1_700_000_000_000,
  who: '群友',
  openid: 'u1',
  text: '',
  attachments: [{ kind: 'voice', name: 'v.silk', asrText: '链接在群公告里' }],
});
const found = archive.search({ q: '群公告', key: 'group:g123', limit: 5 });
ok('按语音转写能搜到', found.hits.length === 1, JSON.stringify(found.hits));
ok('命中摘要直接是转写内容', found.hits[0]?.text === '链接在群公告里', found.hits[0]?.text);

console.log('\n[5] 工具直发的语音补记（recordToolSend）');
const events = [];
const stub = {
  archive: {
    append: (key, rec) => {
      events.push({ key, rec });
      return rec;
    },
  },
  transcripts: { push: (key, entry) => events.push({ key, transcript: entry }) },
  memory: null,
  policy: { noteSpoke: () => {} },
  log: () => {},
  config: { botName: '鱼鱼' },
  selfName: '鱼鱼',
  selfOpenid: 'bot-openid',
  scheduleRecall: () => {},
  // 轮末「正文兜底」靠 turnSends 判断这一轮有没有发过东西；直发也要记一笔
  turnSends: new Map(),
  sendStatsFor: Engine.prototype.sendStatsFor,
};
Engine.prototype.recordToolSend.call(stub, 'group:g123', { scene: 'group', targetId: 'g1' }, 'turn-1', {
  kind: 'voice',
  text: '晚安啦',
  msgId: 'm1',
  origin: 'tool',
  durationMs: 1500,
  via: 'SILK',
  fileName: 'voice.silk',
});
const rec = events.find((x) => x.rec)?.rec;
ok('存档记了 kind=voice', rec?.kind === 'voice', JSON.stringify(rec));
ok('存档正文是 [语音消息：晚安啦]', rec?.text === '[语音消息：晚安啦]', rec?.text);
ok(
  '存档附件带转写与时长',
  rec?.attachments?.[0]?.asrText === '晚安啦' && rec?.attachments?.[0]?.durationMs === 1500,
  JSON.stringify(rec?.attachments),
);
ok('近话记录里也写明了是语音', events.find((x) => x.transcript)?.transcript.text === '[语音消息：晚安啦]');
ok(
  '直发语音计入「本轮已发」，轮末不再触发正文兜底',
  stub.sendStatsFor('turn-1').sent === 1,
  JSON.stringify(stub.sendStatsFor('turn-1')),
);

fs.rmSync(tmp, { recursive: true, force: true });

console.log(`\n${fail ? '✗' : '✓'} voice-check：${pass} 项通过${fail ? `，${fail} 项失败` : ''}`);
if (fail) process.exitCode = 1;
