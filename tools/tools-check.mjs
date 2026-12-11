/**
 * 工具自检：把每个工具都真调一遍，看有没有抛错或返回「工具执行出错」。
 *
 *   node tools/tools-check.mjs
 *
 * 用临时数据目录（`storageDir` 指到 os.tmpdir 下的 mkdtemp），不碰真 data/：
 * 文件工具会真的写盘、删文件，`qq_forget` 会真的删记忆 —— 拿真实数据目录跑
 * 等于在用户的数据上做实验。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { loadConfig, normalize, deepMerge } from '../src/config.mjs';
import { Engine } from '../src/engine.mjs';
import { runTool } from '../src/executor.mjs';
import { buildTools } from '../src/tools.mjs';
import { ReplyBuffer, Session } from '../src/sessions.mjs';
import { imageIdOf } from '../src/prompt.mjs';
import { bodyOfRecord } from '../src/lib/recap.js';
import { checkUrl } from '../src/lib/webtools.js';
import { resolveInRoot } from '../src/lib/fstools.js';
import { SpeakPolicy } from '../src/lib/policy.js';

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-tools-'));
const loaded = loadConfig();
const config = normalize(
  deepMerge(loaded.config, {
    enabled: false,
    storageDir: tmpRoot,
    model: { apiKey: 'sk-test' },
  }),
);
const engine = new Engine({ config, log: () => {} });

// 自检需要几条真实记忆/档案，否则删的那几个分支根本走不到
engine.memory.add({ kind: 'fact', text: '自检：她养了一只叫团子的猫', scope: 'group:TESTX', actor: { openid: 'U1', name: '测试' } });
engine.memory.add({ kind: 'event', text: '自检：流水记忆一条', scope: 'group:TESTX', actor: { openid: 'U1', name: '测试' } });
engine.memory.addPersonFact('U1', '住在杭州');
// 名字靠 `touchPerson` 建（真实路径里每条入站消息都会调一次），这里补上，
// 否则 `people({q:'测试'})` 查不到人——纯文本 @ 的提示就走不对。
engine.memory.touchPerson('U1', { name: '测试', groupOpenid: 'TESTX' });

const key = 'group:TESTX';
const person = { openid: 'U1', names: ['测试'] };

const ctx = {
  config,
  key,
  msg: {
    scene: 'group',
    targetId: 'TESTX',
    msgId: 'CHECK-1',
    sender: { openid: person.openid, nickname: '测试' },
  },
  turnId: 'tcheck',
  // 用真的队列：`qq_reply` 要读 `buf.items`（撤回只挂在本次新排的消息上）、
  // `buf.size` / `buf.delivered`（本轮条数上限）。以前这里只给了一个裸 `push`，
  // 于是自检永远命中 "Cannot read properties of undefined (reading 'length')" ——
  // 那是测试桩太薄，不是工具本身的问题。
  buf: new ReplyBuffer({ maxPerTurn: Number(config.reply?.maxPerTurn) || 6 }),
  /**
   * 必须给真引擎：`qq_channel_status` 靠 `ctx.engine.snapshot()` 干活，
   * 不给就在第一行 `return '读不到状态（引擎没就绪）。'` 早退 ——
   * 断言看着是绿的，其实整段代码没跑到（`config` 未定义那个崩溃就是这么漏掉的）。
   */
  engine,
  memory: engine.memory,
  archive: engine.archive,
  summaries: engine.summaries,
  reminders: engine.reminders,
  memes: engine.memes,
  visionCache: engine.visionCache,
  api: engine.api,
  trace: engine.tracer,
  log: () => {},
  botName: '鱼鱼',
  cwd: engine.dirConfig.root,
  allowedRoots: [engine.dirConfig.root, engine.dirConfig.media, engine.dirConfig.workspace],
  workspace: engine.dirConfig.workspace,
  seeQueue: [],
  turnImgIds: () => [],
  // 用引擎真的解析器：`qq_see` 的"工作区里那张图"这条路必须真走一遍，
  // 拿桩函数返回 null 会把这条路径本身测没（第一次就踩了这个坑）。
  resolveImage: (raw) => engine.resolveImageRef(key, raw, 'tcheck'),
};

let bad = 0;
let checks = 0;

const report = (ok, label, note) => {
  checks += 1;
  if (!ok) bad += 1;
  console.log(`${ok ? '✓' : '✗'} ${label}${note ? ` → ${String(note).split('\n')[0].slice(0, 110)}` : ''}`);
};

/**
 * 发言打分（用户 m05806：默认 always 是对的，rule 以后要用，打分不能有 bug）。
 *
 * 关键回归：`recent` 里**不能含当前这条**——引擎曾把刚推进 transcript 的
 * 本消息当"上一条"，话题延续永远 +0.2，阈值形同虚设。
 * 这里直接对 `SpeakPolicy` 的语义做断言（引擎侧已按 msgId 过滤）。
 */
{
  const base = { scene: 'group', conversationKey: 'group:POLICY', targetId: 'TESTX', msgId: 'POLICY-1', sender: { openid: 'U1' } };
  const always = new SpeakPolicy({ config });
  const rule = new SpeakPolicy({ config: { ...config, speak: { mode: 'rule' } } });

  const a1 = always.decide({ ...base, text: '在吗' }, { recent: [] });
  report(a1.wake === true && String(a1.reason).includes('always'), '打分：默认 always 每句话都叫模型（用户要求）', a1.reason);
  const a2 = always.decide({ ...base, text: '', attachments: [{ kind: 'image', url: 'http://x/a.png' }] }, { recent: [] });
  report(a2.wake === false && String(a2.reason).includes('只有图片'), '打分：always 下纯图/表情仍等一句文字', a2.reason);

  const r1 = rule.decide({ ...base, text: '在吗' }, { recent: ['昨天半夜还在聊原神'] });
  report(r1.wake === false, '打分 rule：短问句无其它信号不过阈值（不把当前消息当上一条）', JSON.stringify(r1));

  const r2 = rule.decide({ ...base, text: '哈' }, { recent: [] });
  report(r2.wake === false && String(r2.reason).includes('低价值'), '打分 rule：纯单字/复读不唤醒', r2.reason);

  const r3 = rule.decide({ ...base, text: '今天天气不错' }, { recent: ['完全无关的另一句'] });
  report(r3.wake === false, '打分 rule：普通陈述句无信号不唤醒', JSON.stringify(r3));

  const r4 = rule.decide({ ...base, text: '今天天气不错' }, { recent: ['今天天气不错'] });
  report(r4.wake === true, '打分 rule：同话题延续会加分开回合', JSON.stringify(r4));
}

/**
 * 存档 `ai` 补丁的**去重**。
 *
 * 真机 bug（2026-12-08）：`annotateVision()` 写进存档的字段叫 `idx`，
 * 而 `applyPatch()` 只比对 `index` —— 两个名字对不上，去重从来没生效过。
 * 一条带 3 张图的消息识图两次之后，`ai` 里躺着 6 行，网页上看起来像
 * "同一张图识别出了好几个不同结果"。这里直接对 `applyPatch` 的语义做断言。
 */
{
  const k = 'group:ARCHIVETEST';
  const rec = engine.archive.append(k, {
    t: 'in',
    msgId: 'ARCHIVE-AI-1',
    who: '测试',
    openid: 'U1',
    text: '两张图',
    attachments: [
      { kind: 'image', name: 'a.jpg', url: 'u-a' },
      { kind: 'image', name: 'b.jpg', url: 'u-b' },
    ],
  });
  // 第一次识图：两张都识别出来了
  engine.archive.annotate(k, rec.id, { ai: [{ idx: 0, ok: true, text: '第一张' }, { idx: 1, ok: true, text: '第二张' }] });
  // 第二次识图（重试/换链路）：同样的两张，应该**覆盖**而不是追加
  engine.archive.annotate(k, rec.id, { ai: [{ idx: 0, ok: true, text: '第一张（重识）' }] });
  const after = engine.archive.recent(k, 20).find((x) => x.id === rec.id);
  report(Array.isArray(after?.ai) && after.ai.length === 2, '**存档 ai 去重：重复识图不追加行**', `实际 ${after?.ai?.length} 行`);
  report(after?.ai?.find((x) => x.idx === 0)?.text === '第一张（重识）', '**存档 ai 去重：留下的是最新那次结果**', after?.ai?.find((x) => x.idx === 0)?.text);
  report(after?.ai?.find((x) => x.idx === 1)?.text === '第二张', '存档 ai 去重：另一张没被误删', after?.ai?.find((x) => x.idx === 1)?.text);

  // `mediaStems` 走的是同一条 patch 链，顺带确认能读回来
  engine.archive.annotate(k, rec.id, { mediaStems: ['stem-aaa', 'stem-bbb'] });
  const withStems = engine.archive.recent(k, 20).find((x) => x.id === rec.id);
  report(
    Array.isArray(withStems?.mediaStems) && withStems.mediaStems.join(',') === 'stem-aaa,stem-bbb',
    '**存档 mediaStems 能写回并读出来**（回顾靠它给图片编号）',
    JSON.stringify(withStems?.mediaStems),
  );
  report(Array.isArray(withStems?.ai) && withStems.ai.length === 2, 'mediaStems 补丁不会冲掉已有的 ai', `ai=${withStems?.ai?.length}`);

  /**
   * 老存档回填：只存了 QQ 原始附件名 + URL 的消息，靠 `MediaStore.stemByUrl`
   * 反查出**落盘文件名前缀**（那个才是 `qq_see`/`qq_reply` 认的编号）。
   * 反查不到时必须返回空串而不是抛错或瞎猜。
   */
  engine.media.dir = engine.dirConfig.media;
  fs.mkdirSync(engine.dirConfig.media, { recursive: true });
  const fakeLocal = path.join(engine.dirConfig.media, 'deadbeefcafe0001.png');
  fs.writeFileSync(fakeLocal, 'x');
  const knownUrl = 'https://example.invalid/known.jpg';
  engine.media.byUrl.set(engine.media.keyOf({ url: knownUrl }), fakeLocal);
  report(engine.media.stemByUrl({ url: knownUrl }) === 'deadbeefcafe0001', '**stemByUrl 反查落盘文件名前缀（老存档图片编号）**', engine.media.stemByUrl({ url: knownUrl }));
  report(engine.media.stemByUrl({ url: 'https://example.invalid/never.jpg' }) === '', 'stemByUrl 查不到时返回空串（不抛、不瞎猜）', engine.media.stemByUrl({ url: 'https://example.invalid/never.jpg' }));
  report(engine.media.stemByUrl({}) === '', 'stemByUrl 没 url 时返回空串', engine.media.stemByUrl({}));

  /**
   * `qq_see{}`（不填任何参数）= 看本会话最近一张图。
   *
   * 真机（2026-12-08）：模型被问"你还能看之前发的图吗"，手里只有消息行括号里的
   * 发送者 openid，没有消息 id 也没有图片编号，于是把 openid 当 `msg_id` 填进去，
   * 拿到"没找到"就回群友"图没了"。而它的**真实意图**永远只是"看最近那张图"。
   */
  {
    const k2 = 'group:LATESTIMG';
    const local = path.join(engine.dirConfig.media, 'feedfacecafe0001.png');
    fs.mkdirSync(engine.dirConfig.media, { recursive: true });
    const png = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex');
    fs.writeFileSync(local, png);
    const url2 = 'https://example.invalid/latest.jpg';
    engine.media.byUrl.set(engine.media.keyOf({ url: url2 }), local);
    engine.archive.append(k2, {
      t: 'in',
      ts: Date.now() - 30_000,
      msgId: 'LATEST-1',
      who: '群主',
      openid: 'U1',
      text: '[图片]',
      attachments: [{ kind: 'image', name: 'x.jpg', url: url2 }],
    });
    const realFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(png, { status: 200, headers: { 'content-type': 'image/png' } });
    const got = await engine.latestImage(k2);
    globalThis.fetch = realFetch;
    report(got?.localPath === local, '**latestImage 找到本会话最近一张图（qq_see{} 靠它）**', got ? path.basename(got.localPath) : 'null');
    report(got?.who === '群主', 'latestImage 带出是谁发的（模型能对上人）', got?.who);
    report((await engine.latestImage('group:NOIMAGEEVER')) === null, 'latestImage 没有图时返回 null', 'null');
  }

  /**
   * URL 索引要**跨重启**活着。
   *
   * 只存在内存里的话，重启后所有老消息都反查不出图片编号，回顾里
   * 【我记得的事】的图片行退化成一个 id 都没有（真机表现就是模型说"图没了"）。
   */
  {
    const { MediaStore } = await import('../src/lib/media.js');
    const dir = path.join(tmpRoot, 'media-index');
    const store = new MediaStore({ dir });
    const localName = 'abc123def456.png';
    fs.writeFileSync(path.join(dir, localName), 'x');
    const url = 'https://example.invalid/persist.jpg';
    store.byUrl.set(store.keyOf({ url }), path.join(dir, localName));
    // 走真实的落盘路径：直接写一份索引文件（等价于下载成功后那次保存）
    fs.writeFileSync(path.join(dir, '.by-url.json'), JSON.stringify({ [store.keyOf({ url })]: localName }));
    const again = new MediaStore({ dir });
    report(again.stemByUrl({ url }) === 'abc123def456', '**URL 索引跨重启保留（重启后老图仍能拿到编号）**', again.stemByUrl({ url }));
    // 文件被 prune 删掉后，不该再从索引里被当成"还在"
    fs.unlinkSync(path.join(dir, localName));
    const third = new MediaStore({ dir });
    report(third.stemByUrl({ url }) === '', 'URL 索引里指向已删文件的条目不算数', third.stemByUrl({ url }));
  }
}

// —— 老工具：返回里不能有「工具执行出错」——
const cases = [
  ['qq_lookup', { what: 'chat', limit: 3 }],
  ['qq_lookup', { what: 'memory', query: '自检' }],
  ['qq_lookup', { what: 'people' }],
  ['qq_lookup', { what: 'remind' }],
  ['qq_lookup', { what: 'summary' }],
  ['qq_meme', { action: 'list' }],
  ['qq_remind', { action: 'list' }],
  ['qq_remember', { text: '自检写入的一条测试记忆', kind: 'fact' }],
  ['qq_reply', { text: '自检用的回复', split: false }],
  /**
   * 状态工具以前漏在自检外面，结果里面引用了未定义的 `config`
   * （应为 `ctx.config`），一调就 `ReferenceError`。
   * 模型每次自查都会撞上它，而自检全绿 —— 正是"没覆盖到"的典型。
   */
  ['qq_channel_status', {}],
];

for (const [name, args] of cases) {
  let out;
  try {
    out = await runTool(name, args, ctx);
  } catch (err) {
    out = `工具执行出错：${err?.message ?? err}`;
  }
  const text = String(out ?? '');
  report(!text.includes('工具执行出错'), `${name}(${JSON.stringify(args)})`, text);
}

/**
 * 模型写坏 JSON（真机：`{"text":"…","split"` 少个值被截断）。
 *
 * 旧行为是整包变成 `{}`，`qq_reply` 回「text 是空的」，模型以为自己的话丢了、
 * 去掉参数再发一次。现在必须明确告诉它"参数不是合法 JSON"，并把原文还给它。
 */
{
  const bad = String(await runTool('qq_reply', { __raw: '{"text":"想说的话","split"' }, ctx));
  report(
    bad.includes('不是合法 JSON') && !bad.includes('text 是空的'),
    '坏 JSON 明确报「参数不是合法 JSON」而不是「text 是空的」',
    bad.slice(0, 80),
  );
  const good = String(await runTool('qq_reply', { text: '参数正常', split: false }, ctx));
  report(good.includes('已发出') || good.includes('排队'), '正常参数不受影响', good.slice(0, 60));
}

/**
 * `qq_channel_status` 的用量 / 余额段。
 *
 * 用户要的是「模型能自己看命中率、花销、余额」。这几段默认是开的，
 * 关掉就整段不出现 —— 两种都要钉住，否则关掉开关以后模型还在看到余额，
 * 或者开着却没有内容，都只有肉眼看出来。
 */
{
  engine.usage?.record?.({
    key: ctx.key,
    at: Date.now(),
    usage: { prompt_tokens: 3000, completion_tokens: 200, prompt_cache_hit_tokens: 2900 },
  });
  const on = String(await runTool('qq_channel_status', {}, ctx));
  report(on.includes('用量'), 'qq_channel_status 带「用量」段（开关开着）', on.slice(-600));
  report(on.includes('本会话'), '用量里有「本会话」', on.slice(-600));
  report(on.includes('缓存命中') && on.includes('命中率'), '用量里有缓存命中率', on.slice(-600));
  report(/余额|不支持查询/.test(on), '带「余额」或说明不支持查询', on.slice(-600));

  const saved = ctx.config.model.selfStatus;
  ctx.config.model.selfStatus = false;
  const off = String(await runTool('qq_channel_status', {}, ctx));
  ctx.config.model.selfStatus = saved;
  report(!off.includes('缓存命中率'), 'selfStatus=false 时不再回用量和余额', off.slice(-400));
}

// —— 记忆时序标记：行首 MM-DD，超过 30 天的带「可能过时」——
const oldTs = Date.now() - 40 * 86400000;
const oldDate = (() => {
  const d = new Date(oldTs);
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
})();
engine.memory.add({ kind: 'fact', text: '很久以前的群规：周末静音', scope: 'group:TESTX', ts: oldTs, actor: { openid: 'U1', name: '测试' } });
const oldOut = String(await runTool('qq_lookup', { what: 'memory', query: '很久以前' }, ctx));
report(oldOut.includes(`${oldDate} `), 'qq_lookup 的记忆行带 MM-DD 日期前缀', oldOut);
report(oldOut.includes('（可能过时）'), '30 天以上的记忆带「可能过时」标签', oldOut);
report(oldOut.includes('引用前先确认现状'), '过时记忆有「引用前先确认」的提醒', oldOut);

/**
 * 字面量 `\n` 还原（真机 m07123：群友收到的是一行里夹着 `\n` 两个字）。
 *
 * 模型在 tool arguments 里经常把换行写成 `\\n`，`JSON.parse` 之后就成了
 * **反斜杠 + n 两个字符**，原样发出去群友看到的就是 `\n`。这里只在
 * `qq_reply` / `qq_remind` 的出口还原，顺带守住"盘符路径别动"。
 */
{
  const picked = (from) => ctx.buf.items.slice(from).find((it) => it?.kind === 'text');
  const n0 = ctx.buf.items.length;
  await runTool('qq_reply', { text: '第一行\\n第二行', split: false }, ctx);
  report(picked(n0)?.text === '第一行\n第二行', 'qq_reply：字面量 \\n 还原成真换行', JSON.stringify(picked(n0)?.text));

  const pathText = 'D:\\a\\n.txt';
  const n1 = ctx.buf.items.length;
  await runTool('qq_reply', { text: pathText, split: false }, ctx);
  report(picked(n1)?.text === pathText, 'qq_reply：Windows 路径里的 \\n 不当换行', JSON.stringify(picked(n1)?.text));
}

/**
 * qq_group：群档案可写、可读、私聊拒绝、空串能清。
 *
 * 这个工具补的是「groups{} 只由 touchGroup 建空壳、没有任何写入口」的缺口；
 * 写进去还要能被提示词的【本群档案】读出来（那条断言在 prompt-check 里）。
 */
{
  const r1 = String(await runTool('qq_group', { culture: '爱用梗、说话短', notice: '别刷屏' }, ctx));
  const g1 = engine.memory.getGroup('TESTX');
  report(
    r1.includes('已写入') && g1?.culture === '爱用梗、说话短' && g1?.notice === '别刷屏',
    'qq_group 写入群档案（风气/规矩）',
    r1,
  );

  const r2 = String(await runTool('qq_group', {}, ctx));
  report(
    r2.includes('爱用梗、说话短') && r2.includes('群名'),
    'qq_group 空调用 = 读回现在的档案',
    r2,
  );

  const r3 = String(await runTool('qq_group', { name: '测试群' }, { ...ctx, msg: { ...ctx.msg, scene: 'c2c' } }));
  report(r3.includes('私聊没有群档案'), 'qq_group 私聊里拒绝执行', r3);

  await runTool('qq_group', { notice: '' }, ctx);
  report(engine.memory.getGroup('TESTX')?.notice === '', 'qq_group 传空串能清掉某项', String(engine.memory.getGroup('TESTX')?.notice));
}

/**
 * 调用即发（用户 m07462）：`qq_reply` 塞进队列就投递，回执说"真发了几条"，
 * 不再写「本轮模型结束后会真正发出」；单条时还要说明"没被拆成多条"。
 *
 * 引擎侧 `flushReply()` 负责真投递，这里用假实现验证回执口径。
 */
{
  /** 每个用例一个干净队列：`reply.maxPerTurn` 会累计 `buf.delivered` */
  const mkCtx = (impl) => ({
    ...ctx,
    buf: new ReplyBuffer(),
    flushReply:
      impl ??
      (async () => ({ sent: 1, failed: 0, duplicate: 0, retried: 0 })),
  });

  const one = String(await runTool('qq_reply', { text: '单条回复', split: false }, mkCtx()));
  report(one.includes('已发出') && one.includes('该消息未被拆分成多条'), 'qq_reply 单条：回执说已发出且未拆分', one);
  report(!one.includes('本轮模型结束后'), 'qq_reply 单条：不再提"轮末发出"', one);

  /**
   * 一句一次调用是模型最常见的浪费（每多调一次，整段上下文重发）：本轮已经
   * 单独发过 2 条、这次又只发 1 条时，回执里软提醒一句；第一条时不啰嗦。
   */
  const repeat = String(
    await runTool(
      'qq_reply',
      { text: '再说一句', split: false },
      mkCtx(async () => ({ sent: 1, failed: 0, duplicate: 0, retried: 0, turn: { sent: 2 } })),
    ),
  );
  report(repeat.includes('放进同一次调用'), 'qq_reply 本轮已单独发过：提醒合并成一次调用', repeat);

  const firstOne = String(
    await runTool(
      'qq_reply',
      { text: '第一句', split: false },
      mkCtx(async () => ({ sent: 1, failed: 0, duplicate: 0, retried: 0, turn: { sent: 1 } })),
    ),
  );
  report(!firstOne.includes('放进同一次调用'), 'qq_reply 本轮第一条：不啰嗦提醒', firstOne);

  const two = String(await runTool('qq_reply', { text: '第一段\n\n第二段' }, mkCtx()));
  report(two.includes('已发出') && two.includes('文字 2 条'), 'qq_reply 空行拆条：回执说发出 2 条', two);

  const busy = String(
    await runTool('qq_reply', { text: '忙的时候', split: false }, mkCtx(async () => ({ sent: 0, failed: 0, duplicate: 0, retried: 0, busy: true }))),
  );
  report(busy.includes('排入投递队列'), 'qq_reply 投递繁忙：回执说明会补发', busy);

  const dup = String(
    await runTool('qq_reply', { text: '重复的', split: false }, mkCtx(async () => ({ sent: 0, failed: 0, duplicate: 1, retried: 0 }))),
  );
  report(dup.includes('去重'), 'qq_reply 被去重：回执说明原因', dup);

  /**
   * 发完即收尾（用户 m06298）：`endTurn:true` 在**真的发出**后让引擎结束本轮，
   * 回执带「本轮到此结束」；没发出去（失败）时不能结束，要让模型看到回执。
   * 参数本身必须出现在 schema 里，否则模型根本不知道能用。
   */
  const toolDef = buildTools(engine.config).find((t) => t.function?.name === 'qq_reply')?.function;
  report(toolDef?.parameters?.properties?.endTurn?.type === 'boolean', 'qq_reply：schema 里有 endTurn 参数');
  report(
    String(toolDef?.description ?? '').includes('endTurn:true'),
    'qq_reply：描述里推荐 endTurn:true',
  );
  let stopWhy = null;
  const endCtx = { ...mkCtx(async () => ({ sent: 1, failed: 0, duplicate: 0, retried: 0 })), stopTurn: (why) => { stopWhy = why ?? 'silent'; } };
  const ended = String(await runTool('qq_reply', { text: '说完了', split: false, endTurn: true }, endCtx));
  report(stopWhy === 'endTurn' && ended.includes('本轮到此结束'), 'qq_reply endTurn：发出后结束本轮', ended);
  stopWhy = null;
  const failedCtx = { ...mkCtx(async () => ({ sent: 0, failed: 1, duplicate: 0, retried: 0 })), stopTurn: (why) => { stopWhy = why ?? 'silent'; } };
  const notEnded = String(await runTool('qq_reply', { text: '没发出去', split: false, endTurn: true }, failedCtx));
  report(stopWhy === null && !notEnded.includes('本轮到此结束'), 'qq_reply endTurn：发送失败不结束本轮', notEnded);

  /**
   * 单独的空调用收尾（用户 m06826）：上一句已经用另一次调用发了，模型再发
   * `qq_reply{text:"", endTurn:true}` 只是想结束本轮，不该报「什么都没给」。
   */
  let emptyStop = null;
  let emptyFlushed = false;
  let emptyText = '';
  const emptyCtx = {
    ...mkCtx(async () => {
      emptyFlushed = true;
      return { sent: 1, failed: 0, duplicate: 0, retried: 0 };
    }),
    stopTurn: (why) => { emptyStop = why ?? 'silent'; },
  };
  emptyText = String(await runTool('qq_reply', { text: '   ', endTurn: true }, emptyCtx));
  report(
    emptyStop === 'endTurn' && !emptyFlushed && emptyText.includes('没有要发的新内容'),
    'qq_reply endTurn：空的收尾调用直接结束、不发送、不报错',
    emptyText,
  );

  /**
   * 纯文本 @（用户 m08889）：正文里写「@昵称」只是普通文字，不会提醒到人。
   * 回执要点一次，能查到的连 openid 一起给出，省得模型再翻上下文；填了 at 就不再啰嗦。
   */
  const plainAt = String(await runTool('qq_reply', { text: '@测试 在吗', split: false }, mkCtx()));
  report(
    plainAt.includes('不会真的 @ 到人') && plainAt.includes('"U1"'),
    'qq_reply 正文 @ 没填 at：回执提醒并给出 openid',
    plainAt,
  );
  const realAt = String(await runTool('qq_reply', { text: '@测试 在吗', at: ['U1'], split: false }, mkCtx()));
  report(!realAt.includes('不会真的 @ 到人'), 'qq_reply 填了 at：不再提示纯文本 @', realAt);
  /**
   * 短 id 校验（审查报告 B8）：`at:"ok"` / `at:"on"` 这种两字符的会被拼成
   * `<qqbot-at-user id="ok" />`，QQ 侧可能整条拒绝。真实 openid 是 32 位，
   * 短 id 只有通讯录里查得到才放行。
   */
  const badAt = String(await runTool('qq_reply', { text: '在吗', at: ['ok'], split: false }, mkCtx()));
  report(badAt.includes('看着不合法'), 'qq_reply 短 openid 被拒（不会拼非法 @ 标签）', badAt);

  /**
   * 空行 vs 换行（用户 m09084）：模型把「空行分条」记成「换行分条」，写了单个
   * `\n` 以为发出两条、实际合并成一条。现在有显式 `splitLines`，回执也说清规则。
   */
  const lines = String(await runTool('qq_reply', { text: '第一行\n第二行', splitLines: true }, mkCtx()));
  report(lines.includes('文字 2 条') && lines.includes('按 newline 拆开'), 'qq_reply splitLines：每个 newline 拆一条', lines);
  const merged = String(await runTool('qq_reply', { text: '第一行\n第二行', split: false }, mkCtx()));
  report(
    merged.includes(
      '该消息未被拆分成多条：单个 newline（\\n）不会分条，想拆分用 splitLines:true，或 blank line（\\n\\n）。',
    ),
    'qq_reply 单换行合并：回执用 newline/blank line 说清（未拆分+splitLines 提示）',
    merged,
  );
}

/**
 * 图片编号 = **媒体文件名前缀**（用户 m07123：要能跨轮看/发前面的图）。
 *
 * 编的不是"这一轮第几张"，而是磁盘上的文件名前缀（内容哈希），所以换个
 * turnId、甚至重启之后，`qq_reply{images:[编号]}` 和 `qq_see{image:编号}`
 * 都能把原图找回来。
 */
{
  const stem = 'deadbeefcafe1234';
  const file = path.join(engine.dirConfig.media, `${stem}.png`);
  fs.mkdirSync(engine.dirConfig.media, { recursive: true });
  fs.writeFileSync(file, 'x');
  report(imageIdOf({ localPath: file }) === stem, 'imageIdOf 用文件名前缀当编号', imageIdOf({ localPath: file }));
  report(imageIdOf({}, 3) === 'img3', 'imageIdOf 没落盘时退回 imgN', imageIdOf({}, 3));
  report(engine.mediaFileByStem(stem) === file, 'mediaFileByStem 能按前缀找回文件', engine.mediaFileByStem(stem));
  report(
    engine.resolveImageRef('group:OTHER', stem, 'no-such-turn') === file,
    '跨轮（别的 turnId）也能按编号解析原图',
    engine.resolveImageRef('group:OTHER', stem, 'no-such-turn'),
  );
  report(engine.resolveImageRef(key, '..\\..\\windows\\win.ini', 't') === null, '编号/路径穿越被拒', '');
  report(engine.resolveImageRef(key, 'no-such-image-xyz.png', 't') === null, '不存在的图片路径被拒（不等投递才报错）', '');
  fs.rmSync(file, { force: true });
}

/**
 * 回顾图片描述按**附件下标**对齐（审查报告 B1）：
 * `annotateVision` 写的 idx 是 attachments 下标，图片前有文件/语音时不能错位。
 */
{
  const body = bodyOfRecord(
    {
      t: 'in',
      ts: 1,
      text: '看这个',
      attachments: [
        { kind: 'file', name: 'abc.txt', url: 'https://x/a.txt' },
        { kind: 'image', name: 'pic.jpg', url: 'https://x/p.jpg', stem: 'abc123' },
      ],
      ai: [{ idx: 1, text: '一只橘猫趴在键盘上' }],
    },
    { descMax: 40 },
  );
  report(body.includes('一只橘猫趴在键盘上'), '回顾图片描述按附件下标对齐（图片前有文件也不错位）', body);
}

/**
 * 跨轮收起原图（用户要求：图片只在收到它的那一轮给模型看）。
 *
 * direct 模式把图塞进**普通 user 消息**，那条消息轮末不会整条摘掉，
 * 不处理的话 base64 会跟着历史每轮重传 —— 又贵又违背需求。
 */
{
  const s = new Session({ key: 'group:STRIP' });
  s.push({
    role: 'user',
    content: [
      { type: 'text', text: '正文留着【图片编号】' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
    ],
  });
  s.push({ role: 'assistant', content: '好' });
  const n = s.stripImages();
  report(n === 1 && typeof s.messages[0].content === 'string', 'stripImages 把原图换成文字', String(s.messages[0].content).slice(0, 60));
  report(s.messages[0].content.includes('正文留着'), 'stripImages 正文一个字不删');
  report(!JSON.stringify(s.messages).includes('image_url'), 'stripImages 之后历史里没有 image_url');
}

/**
 * token 估算（审查报告 B6）：多模态 content 不能再被 `String()` 成 15 字符。
 */
{
  const s = new Session({ key: 'group:TOK' });
  s.push({
    role: 'user',
    content: [
      { type: 'text', text: '看看这张图' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
    ],
  });
  const est = s.estimateTokens();
  report(est >= 800, 'estimateTokens 把多模态图片算进 token（不是 15 字符）', String(est));
}

// —— 文件工具：真的写、读、改、删 ——
const fsCase = async (args) => {
  try {
    return String(await runTool('fs', args, ctx));
  } catch (err) {
    return `工具执行出错：${err?.message ?? err}`;
  }
};

const w = await fsCase({ action: 'write', path: '自检.md', content: '# 自检\n\n第一行\n第二行\n' });
report(w.startsWith('写好了'), 'fs write 新建', w);
report(fs.existsSync(path.join(engine.dirConfig.workspace, '自检.md')), '写出来的文件真的在 workspace 里');

const w2 = await fsCase({ action: 'write', path: '自检.md', content: '再来一次\n', mode: 'create' });
report(w2.includes('已经存在') || w2.includes('已存在') || w2.includes('【没做到】'), 'fs write mode:create 拒绝覆盖', w2);

const r = await fsCase({ action: 'read', path: '自检.md' });
report(r.includes('第一行'), 'fs read 读回内容', r);

const l = await fsCase({ action: 'list', path: '.' });
report(l.includes('自检.md'), 'fs list 列出文件', l);

const g = await fsCase({ action: 'grep', pattern: '第二行' });
report(g.includes('自检.md'), 'fs grep 搜到内容', g);

const gl = await fsCase({ action: 'glob', pattern: '**/*.md' });
report(gl.includes('自检.md'), 'fs glob 匹配', gl);

const e = await fsCase({ action: 'edit', path: '自检.md', old: '第二行', new: '改过的行' });
report(e.startsWith('改好了'), 'fs edit 替换', e);

const ea = await fsCase({ action: 'edit', path: '自检.md', old: '第一行', new: '也是改过的' });
report(ea.startsWith('改好了'), 'fs edit 第二次替换别的内容', ea);

const ex = await fsCase({ action: 'edit', path: '自检.md', old: '不存在的原文', new: 'x' });
report(ex.startsWith('【没做到】'), 'fs edit 找不到原文要明确失败', ex);

const d = await fsCase({ action: 'delete', path: '自检.md' });
report(d.startsWith('删掉了'), 'fs delete', d);
report(!fs.existsSync(path.join(engine.dirConfig.workspace, '自检.md')), '删完之后文件真的没了');

// —— 越界必须拒绝（这是安全边界，最重要的一组）——
for (const evil of ['../../config/config.json', '..\\..\\config\\config.json', '/etc/passwd', 'C:\\Windows\\win.ini', '.ssh/id_rsa']) {
  const out = await fsCase({ action: 'read', path: evil });
  report(out.startsWith('【没做到】'), `fs 越界被拒：${evil}`, out);
}
for (const evil of ['../逃逸.txt', '..\\逃逸.txt', '/tmp/逃逸.txt']) {
  const out = await fsCase({ action: 'write', path: evil, content: 'x' });
  report(out.startsWith('【没做到】'), `fs 越界写入被拒：${evil}`, out);
}
report(resolveInRoot(engine.dirConfig.workspace, '../..', {}).ok === false, 'resolveInRoot 直接判越界');

/**
 * 软链接逃逸：路径字面上在工作区里，但真身指向外面。
 *
 * 光比对 `path.resolve` 的字符串是挡不住的 —— 在工作区里放一个 junction
 * （Windows 上普通用户就能建，不需要管理员），所有"路径前缀正确"的检查全部失效。
 * 这里真建一个指向系统目录的 junction，验读/列/写/删四条路都被真身校验拦住，
 * 并且确认外部的目标文件**没有被写出来**。
 *
 * 建不出来（权限受限的机器）就跳过，不能因为无关原因把自检搞红。
 */
let junctionMade = false;
const junctionPath = path.join(engine.dirConfig.workspace, '_逃逸测试');
try {
  if (process.platform === 'win32') {
    execFileSync('cmd', ['/c', 'mklink', '/J', junctionPath, 'C:\\Windows'], { stdio: 'ignore' });
  } else {
    fs.symlinkSync('/etc', junctionPath);
  }
  junctionMade = fs.existsSync(junctionPath);
} catch {
  junctionMade = false;
}
if (junctionMade) {
  const target = process.platform === 'win32' ? 'C:\\Windows\\system.ini' : '/etc/hostname';
  const inner = path.basename(target);
  const jRead = await fsCase({ action: 'read', path: `_逃逸测试/${inner}` });
  const jList = await fsCase({ action: 'list', path: '_逃逸测试' });
  const jWrite = await fsCase({ action: 'write', path: '_逃逸测试/pwn.txt', content: 'pwn' });
  const jDel = await fsCase({ action: 'delete', path: `_逃逸测试/${inner}` });
  report(jRead.startsWith('【没做到】'), '软链接逃逸：读被拒', jRead);
  report(jList.startsWith('【没做到】'), '软链接逃逸：列目录被拒', jList);
  report(jWrite.startsWith('【没做到】'), '软链接逃逸：写被拒', jWrite);
  report(jDel.startsWith('【没做到】'), '软链接逃逸：删被拒', jDel);
  // 最关键的一条：外面真的没被写出来
  const escaped = process.platform === 'win32' ? 'C:\\Windows\\pwn.txt' : '/etc/pwn.txt';
  report(!fs.existsSync(escaped), '软链接逃逸：外部目标文件没被写出来', escaped);
  try {
    if (process.platform === 'win32') execFileSync('cmd', ['/c', 'rmdir', junctionPath], { stdio: 'ignore' });
    else fs.unlinkSync(junctionPath);
  } catch {
    /* 清理失败不影响结论 */
  }
} else {
  console.log('· 软链接逃逸用例跳过（这台机器建不了 junction/symlink）');
}

// —— 联网工具的 SSRF 闸门（不发真实请求，只验判定）——
for (const u of ['http://127.0.0.1/x', 'http://localhost:8080', 'http://169.254.169.254/latest/meta-data', 'http://10.0.0.1/', 'http://192.168.1.1/', 'file:///etc/passwd']) {
  const c = await checkUrl(u);
  report(c.ok === false, `web 拦截：${u}`, c.note);
}
report((await checkUrl('https://api.deepseek.com')).ok === true, 'web 放行公网 https://api.deepseek.com');

// —— qq_forget：真删 ——
const f1 = String(await runTool('qq_forget', { what: 'entry', id: engine.memory.list({ scope: key, q: '自检：流水' }).entries[0]?.id }, ctx));
report(f1.includes('删掉了'), 'qq_forget 删一条', f1);

const f2 = String(await runTool('qq_forget', { what: 'fact', openid: 'U1', fact: '住在杭州' }, ctx));
report(f2.includes('删掉了'), 'qq_forget 删档案事实', f2);
report(!(engine.memory.getPerson('U1')?.facts ?? []).includes('住在杭州'), '档案里那条事实真的没了');

const f3 = String(await runTool('qq_forget', { what: 'fact', openid: 'U1', fact: '根本不存在的' }, ctx));
report(f3.startsWith('【没做到】'), 'qq_forget 删不存在的事实要明确失败', f3);

const f4 = String(await runTool('qq_forget', { what: 'eventAll' }, ctx));
report(f4.includes('清掉') || f4.includes('没有流水'), 'qq_forget 清流水', f4);

// 后台「清空本会话的流水」走的是同一个方法，单独验一遍计数
engine.memory.add({ kind: 'event', text: '后台要清的流水 A', scope: 'group:PURGE' });
engine.memory.add({ kind: 'event', text: '后台要清的流水 B', scope: 'group:PURGE' });
engine.memory.add({ kind: 'fact', text: '这条不能被清', scope: 'group:PURGE' });
const purged = engine.memory.removeByKind('group:PURGE', 'event');
report(purged === 2, 'removeByKind 只清 event', `清了 ${purged} 条`);
report(engine.memory.list({ scope: 'group:PURGE' }).entries.every((e) => e.kind !== 'event'), '清完之后 PURGE 里没有 event');
report(engine.memory.list({ scope: 'group:PURGE' }).entries.length === 1, 'fact 那条还在');
report(engine.memory.removeByKind('group:PURGE', '') === 0, 'kind 传空时一条都不删');

// 跨会话不许删
const other = engine.memory.add({ kind: 'fact', text: '别的群的秘密', scope: 'group:OTHER', actor: { openid: 'U2', name: 'x' } });
const f5 = String(await runTool('qq_forget', { what: 'entry', id: other.id }, ctx));
report(f5.startsWith('【没做到】'), 'qq_forget 拒绝删别的会话的记忆', f5);
report(Boolean(engine.memory.getById(other.id)), '别的会话那条还在');

// —— qq_see：没有图时要说清楚，不能假装成功 ——
const s1 = String(await runTool('qq_see', { image: 'img1' }, ctx));
report(s1.startsWith('【没做到】'), 'qq_see 找不到图要明确失败', s1);

// 真放一张小 PNG 进工作区，看它能不能被挂上
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);
fs.writeFileSync(path.join(engine.dirConfig.workspace, '点.png'), png);
const s2 = String(await runTool('qq_see', { image: '点.png' }, ctx));
report(s2.includes('挂到眼前'), 'qq_see 把工作区的图挂上', s2);
report(ctx.seeQueue.length === 1 && fs.existsSync(ctx.seeQueue[0].localPath), 'seeQueue 里拿到了真实路径');

// 非图片要拒
fs.writeFileSync(path.join(engine.dirConfig.workspace, '不是图.txt'), 'x');
const s3 = String(await runTool('qq_see', { image: '不是图.txt' }, ctx));
report(s3.startsWith('【没做到】'), 'qq_see 拒绝非图片', s3);

/**
 * —— 上传的文件名 ——
 *
 * 真机现象：`qq_reply{files:[...]}` 发出去了、群里也收到了，但附件叫「未命名」。
 * 原因是官方 `file_name` 在二进制上传时**必填**，不传不会报错，只是静默降级。
 *
 * 这里不只测 `safeFileName` 的字符串（那只证明函数对），还要拦下真实的
 * `uploadMedia` 请求体，确认 `file_name` 真的出现在发给 QQ 的 JSON 里 ——
 * 上一轮的 bug 正是"函数写得对，但调用点没传"。
 */
const { safeFileName, QqApi } = await import('../src/lib/qq-api.js');

report(safeFileName('测试.txt', 4) === '测试.txt', 'safeFileName 正常名原样通过', safeFileName('测试.txt', 4));
report(safeFileName('', 4) === 'file.bin', 'safeFileName 空名给兜底 + 扩展名', safeFileName('', 4));
report(safeFileName('', 1) === 'file.png', 'safeFileName 图片兜底是 .png', safeFileName('', 1));
report(safeFileName('a/b:c.png', 1) === 'a_b_c.png', 'safeFileName 去掉路径分隔符', safeFileName('a/b:c.png', 1));
report(safeFileName('   ', 4) === 'file.bin', 'safeFileName 全空白也给兜底', safeFileName('   ', 4));
const longName = safeFileName(`${'长'.repeat(200)}.txt`, 4);
report(longName.length <= 80 && longName.endsWith('.txt'), 'safeFileName 长名截断但保留扩展名', longName.length);
report(safeFileName('无扩展名', 4).endsWith('.bin'), 'safeFileName 无扩展名补扩展名', safeFileName('无扩展名', 4));

// 拦下真实请求体：伪造 fetch，不看返回值，看发出去的 body
const api = new QqApi({ appId: 'x', appSecret: 'y', log: () => {} });
api.token = 'fake-token';
api.tokenAt = Date.now();
let sentBody = null;
globalThis.fetch = async (url, init) => {
  sentBody = JSON.parse(String(init?.body ?? '{}'));
  return new Response(JSON.stringify({ file_info: 'FILEINFO' }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
};
const up = await api.uploadMedia('/v2/groups/G/files', {
  fileData: Buffer.from('hello').toString('base64'),
  fileType: 4,
  fileName: '测试.txt',
});
report(up.ok === true, 'uploadMedia 成功', JSON.stringify(up.hint ?? ''));
report(sentBody?.file_name === '测试.txt', '**发给 QQ 的请求体里有 file_name**', sentBody?.file_name);
report(
  !String(sentBody?.file_data ?? '').startsWith('data:'),
  'file_data 是裸 base64（带 data: 前缀会 400）',
  String(sentBody?.file_data ?? '').slice(0, 20),
);
// 调用方忘了传名字时，仍然不能为空 —— 那正是「未命名」的成因
sentBody = null;
await api.uploadMedia('/v2/groups/G/files', { fileData: 'aGk=', fileType: 4 });
report(Boolean(sentBody?.file_name), '**调用方不传名字时也有兜底 file_name**', sentBody?.file_name);

console.log(`\n共 ${checks} 项，${bad ? `${bad} 项失败` : '全部通过'}`);
try {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
} catch {
  // 清理失败不影响结论
}
process.exit(bad ? 1 : 0);
