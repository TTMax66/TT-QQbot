/**
 * 提示词实况：用**真实 data/** 造一轮，把最终发给模型的 user 消息原样打出来。
 *
 *   node tools/prompt-check.mjs [group:<id>|c2c:<id>]
 *
 * 用户报过「模型不认识任何人」「没给它近期聊天记录」—— 这个脚本就是把
 * 那一轮的真实提示词摊开看，不用连 QQ、不用真调模型。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { loadConfig, normalize, deepMerge } from '../src/config.mjs';
import { Engine } from '../src/engine.mjs';
import { buildSystemStatic, buildSystemContext, buildTurnPrompt } from '../src/prompt.mjs';
import { roleIn } from '../src/lib/memory.js';
import { buildSessionRecap } from '../src/lib/recap.js';

const loaded = loadConfig();
const config = loaded.config;
config.enabled = false;

/**
 * 两套引擎：先拿**真实 data/** 的，什么都没有就换成一个临时装的。
 *
 * 用户 m10202 要把整个文件夹发别人"解压即用"——那时 `data/` 是空的，
 * 这个脚本原来直接 `exit 1`，`check.mjs` 就把整套自检报成红色，
 * 看起来像代码坏了。现在改成**自己造测试数据**，全新解压也能全绿。
 */
const FIXTURE_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data-check');

const probe = new Engine({ config, log: () => {} });
/** 默认取样会话：**记忆里有条目的那个**优先，其次存档里有消息的。 */
const autoKeyOf = (eng) => {
  const fromMemory = Object.keys(eng.memory.scopeCounts())[0] ?? '';
  if (fromMemory) return fromMemory;
  try {
    return eng.archive.list?.()?.[0]?.key ?? '';
  } catch {
    return '';
  }
};

const explicitKey = process.argv[2] || '';
const realKey = explicitKey || autoKeyOf(probe);

/** 真实数据里没有会话 → 造一份临时数据（跑完不删，方便`ls data-check/`看提示词长什么样） */
function seedFixture() {
  fs.rmSync(FIXTURE_DIR, { recursive: true, force: true });
  // 必须先建目录：`resolvePortableDir()` 对「绝对路径但不存在」的 storageDir 会
  // 判定为"这台机器上没有"，回退到真实的 data/ —— 那样种子数据就写脏真数据了。
  fs.mkdirSync(FIXTURE_DIR, { recursive: true });
  const seeded = normalize(deepMerge(config, { enabled: false, storageDir: FIXTURE_DIR }));
  const eng = new Engine({ config: seeded, log: () => {} });
  const k = 'group:CHECKGROUP';
  eng.memory.touchPerson('OPENID-CHECK', { name: '阿杰', groupOpenid: 'CHECKGROUP', role: 'owner' });
  eng.memory.addPersonFact('OPENID-CHECK', '喜欢猫');
  eng.memory.addPersonFact('OPENID-CHECK', '这个机器人测试过很多次');
  for (const [i, text] of ['你在吗', '帮我看看这个'].entries()) {
    eng.archive.append(k, {
      t: 'in',
      ts: Date.now() - (2 - i) * 60000,
      msgId: `CHECK-SEED-${i}`,
      who: '阿杰',
      openid: 'OPENID-CHECK',
      role: '群主',
      text,
      atMe: true,
      scene: 'group',
      targetId: 'CHECKGROUP',
    });
  }
  return { eng, k };
}

const fixture = realKey ? null : seedFixture();
const engine = fixture ? fixture.eng : probe;
const key = explicitKey || (fixture ? fixture.k : realKey);

const gid = key.startsWith('group:') ? key.slice(6) : '';
const scene = gid ? 'group' : 'c2c';
const targetId = gid || key.slice(4);

const session = engine.sessions.ensure({ key, scene, targetId });
/**
 * 必须取一条**入站**记录：`out`（机器人自己发的）没有 openid，
 * 拿它当发言人就会查不到任何档案，看起来像"人物档案没注入"，其实是自检取样取错了。
 */
const recent = engine.archive.all(key).filter((r) => r.t === 'in').at(-1);
if (!recent) {
  console.error(`${key} 里没有入站消息，换一个会话再试`);
  process.exit(1);
}
const sender = { openid: recent.openid, nickname: recent.who || '群友' };

const msg = {
  scene,
  targetId,
  msgId: 'CHECK-' + Date.now().toString(36),
  sender,
  text: '你在吗',
  ts: Date.now(),
  attachments: [],
  atMe: true,
};

const out = buildTurnPrompt({
  key,
  msgs: [msg],
  msg,
  session,
  config,
  memory: engine.memory,
  archive: engine.archive,
  transcripts: engine.transcripts,
  summaries: engine.summaries,
  selfOpenid: '',
  botName: config.botName || '鱼鱼',
  /**
   * `mediaStemOf` 必须接**真实的**反查，不能打桩。
   *
   * 它决定【我记得的事】里那张图带不带编号（模型能不能 `qq_see` 回去看）。
   * 以前这里写成 `() => ''`，于是自检永远看不到编号、也永远不报错 ——
   * 真机 bug 就是这么漏过去的（2026-12-08）。
   */
  vision: {
    takePending: () => '',
    resolveFor: () => [],
    mediaStemOf: (url) => {
      try {
        return engine.media?.stemByUrl?.({ url }) ?? '';
      } catch {
        return '';
      }
    },
  },
});

/**
 * 「档案里有具体事实」这条只在**种子数据**下断言。
 *
 * 种子 fixture 会硬塞两条人物事实（`喜欢猫` / `测试过很多次`）；
 * 而脚本优先拿真实 `data/` 取样 —— 用户的真实会话里那个人身上
 * 未必有事实记录，于是这条检查会在**代码完全正常**的情况下报红
 * （2026-12-08：清理 data/ 后首次出现真数据，整套自检突然变红）。
 * 用真实数据时改成「档案块渲染出了这个人」，同样能守住"档案没丢"。
 */
const factCheck = fixture
  ? ['档案里有具体事实', /喜欢猫|测试过很多次|备注：/.test(out.text)]
  : ['档案里渲染出了发言人', /【这几条消息里的人】[\s\S]*#/.test(out.text)];

/**
 * 「人物档案块」这两条只在**这个人确实有东西可写**时才断言。
 *
 * `personRow` 的设计是：既没有事实、也没有备注、也不是这群的成员（拿不到身份）
 * → 返回 `row: null`，整块不出现。私聊场景下 `groupOpenid` 恒为空，
 * 身份一定是空；这时如果那个人又恰好一条事实都没记过，档案块**本来就不该出现**。
 * 拿真实 data 取样很容易撞上这种人（2026-12-09 就是），于是两条检查在
 * 代码完全正常时报红，白误导。
 *
 * 判据直接问 memory：这个人在这个群里有身份，或者有 facts/备注 —— 有其一才断言。
 */
const recentPerson = engine.memory.getPerson(recent.openid);
const hasProfile =
  Boolean(recentPerson) &&
  (Boolean(recentPerson.note) ||
    (recentPerson.facts?.length ?? 0) > 0 ||
    Boolean(roleIn(recentPerson, gid)));

const profileChecks = hasProfile
  ? [
      ['人物档案块', /【这几条消息里的人】/.test(out.text)],
      factCheck,
    ]
  : [
      [
        '人物档案块（这个人没档案内容，块不出现是对的）',
        !/【这几条消息里的人】/.test(out.text) || /#/.test(out.text),
      ],
    ];

const checks = [
  ...profileChecks,
  ['近期对话回顾', /【我记得的事】|【开局快照】/.test(out.text)],
  ['新消息块', /【新消息 \d+ 条】/.test(out.text)],
  [
    'systemHint 进 system[0]（## 发言提醒，吃前缀缓存）',
    buildSystemStatic(config).includes('## 发言提醒') && buildSystemStatic(config).includes('别一句一次调用'),
  ],
];

/**
 * 记忆时序标记：行首 `MM-DD`，30 天以上的带「可能过时」并附一句提醒。
 * 用假 memory 固定返回，避免依赖真存档里的时间。
 */
{
  const oldTs = Date.now() - 40 * 86400000;
  const freshTs = Date.now();
  const oldMd = (() => {
    const d = new Date(oldTs);
    return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  })();
  const fixedMemory = {
    enabled: true,
    getPerson: () => null,
    recall: () => [
      { id: 'm-old', kind: 'fact', text: '很久以前的群规：周末静音', scope: key, ts: oldTs },
      { id: 'm-new', kind: 'fact', text: '刚记的：周五发公告', scope: key, ts: freshTs },
    ],
    rosterFor: () => [],
  };
  const dated = buildTurnPrompt({
    key,
    msgs: [msg],
    msg,
    session,
    config,
    memory: fixedMemory,
    archive: engine.archive,
    transcripts: engine.transcripts,
    summaries: engine.summaries,
    selfOpenid: '',
    botName: config.botName || '鱼鱼',
    vision: { takePending: () => '', resolveFor: () => [] },
  });
  checks.push(['【我记得的事】行首带 MM-DD 日期', dated.text.includes(`- ${oldMd} [事实] 很久以前的群规`)]);
  checks.push(['30 天以上的记忆带「可能过时」', dated.text.includes('（可能过时）')]);
  checks.push(['过时记忆附「确认现状」提醒', dated.text.includes('确认现状')]);
  checks.push(['新鲜记忆不带过时标签', !/刚记的：周五发公告（/.test(dated.text)]);
}

/**
 * 两个开关互不影响：`turnHintEnabled=false` 只关"每条消息末尾"，`systemHint=''`
 * 只关 system[0] 里那份——用户要的是"turnHint 保留原功能、另给一个静态提醒可关"。
 */
{
  const base = {
    key,
    msgs: [msg],
    msg,
    session,
    memory: engine.memory,
    archive: engine.archive,
    transcripts: engine.transcripts,
    summaries: engine.summaries,
    selfOpenid: '',
    botName: config.botName || '鱼鱼',
    vision: { takePending: () => '', resolveFor: () => [] },
  };
  const offHint = buildTurnPrompt({ ...base, config: { ...config, turnHintEnabled: false } });
  const onHint = buildTurnPrompt({ ...base, config: { ...config, turnHintEnabled: true } });
  checks.push([
    'turnHintEnabled=true：回到每条 user 消息末尾',
    onHint.text.trimEnd().endsWith(String(config.turnHint || '').trim()),
  ]);
  checks.push(['turnHintEnabled=false：末尾不再带提醒', !offHint.text.includes('直接写正文不会发出')]);
  checks.push([
    'systemHint 留空：不拼空壳「## 发言提醒」',
    !buildSystemStatic({ ...config, systemHint: '' }).includes('## 发言提醒'),
  ]);
  checks.push([
    '关 turnHint 不影响 systemHint',
    offHint.text !== onHint.text && buildSystemStatic(config).includes('## 发言提醒'),
  ]);
}

/**
 * 回顾格式：**一条消息一行，各自带自己的时间**（用户 m07123 提的）。
 *
 * 以前是「入站｜我(bot)：第一条回复」合并成一行，多轮以后模型会把
 * `｜` 后面那句当成"最后那个人说的"，正式群里消息一多就串台。
 */
{
  const base = new Date(2026, 11, 6, 7, 41, 28).getTime();
  const recs = [
    { t: 'in', msgId: 'a', ts: base, openid: 'U1', who: '某甲', text: '先发个文件' },
    { t: 'out', msgId: 'b', ts: base + 9000, text: '[文件] 测试.txt' },
    { t: 'out', msgId: 'c', ts: base + 11000, text: '接着测啥' },
    { t: 'in', msgId: 'd', ts: base + 25000, openid: 'U1', who: '某甲', text: '联网' },
    { t: 'out', msgId: 'e', ts: base + 31000, text: '@某甲 联网通了，搜出来了' },
  ];
  const rec = buildSessionRecap(recs, { botName: '鱼鱼bot', nameOf: (x) => `${x.who || x.openid}#AB12` });
  const lines = rec.rows.map((r) => r.text);
  checks.push(
    ['回顾：一条消息一行（不是「入站｜回复」合成一行）', !lines.some((l) => l.includes('｜我(')) && lines.length === 5],
    ['回顾：每行都带自己的时间', lines.every((l) => /^\d{2}:\d{2}:\d{2} /.test(l))],
    ['回顾：回复挂在入站之后、各自成行', lines[1]?.startsWith('07:41:37 我(鱼鱼bot)：') && lines[2]?.startsWith('07:41:39 我(鱼鱼bot)：')],
    ['回顾：第二条入站和新回复都在时间线上', lines[3]?.includes('联网') && lines[4]?.startsWith('07:41:59 我(鱼鱼bot)：')],
  );
  const tiny = buildSessionRecap(recs, { botName: '鱼鱼bot', recapLimit: 2, nameOf: (x) => `${x.who || x.openid}#AB12` });
  checks.push(
    ['回顾：容量按「行」算（limit 2 就只留 2 行）', tiny.rows.length === 2 && tiny.truncated === true],
    ['回顾：截断提示只挂在最上面那一行', tiny.rows[0]?.hintBefore === true && tiny.rows[1]?.hintBefore === false],
  );
}

/**
 * 同毫秒消息的排序（2026-12-08 真机 bug）。
 *
 * QQ 会把「图片」和紧随其后的「@我 看一下这张图片」打成**同一个毫秒**。
 * 回顾分两趟组装（先"回答过的"、再追加"没回复的"）最后按 ts 合排；
 * 两个 ts 相等时 `sort` 保留传入顺序，于是没回复的那条图片消息被排到
 * 它**后面的回复**下面，时间线看起来像"图是隔了 6 秒才发的"。
 */
{
  const ts = new Date(2026, 11, 8, 20, 45, 7).getTime();
  const same = [
    // 带图的入站：因为"纯表情/低价值"没被回复 → 归入 unanswered
    { t: 'in', msgId: 'p1', ts, openid: 'U1', who: '群主', text: '[动画表情]', attachments: [{ kind: 'image', name: '1C24.jpg', url: 'u1' }], mediaStems: ['31b2b9cdc62d8a29'], ai: [{ idx: 0, ok: true, text: '橘猫头上包着纸巾，前方两个空蛋筒' }] },
    // 同一毫秒的入站：被回复了 → 归入 answered
    { t: 'in', msgId: 'p2', ts, openid: 'U1', who: '群主', text: '@我 看一下这张图片' },
    { t: 'out', msgId: 'p3', ts: ts + 3000, text: '@群主 这是被冰淇淋骗了吧' },
  ];
  const r = buildSessionRecap(same, { botName: '鱼鱼bot', unansweredLimit: 10, recapLimit: 30, nameOf: (x) => `${x.who || x.openid}#DFA` });
  const ls = r.rows.map((x) => x.text);
  checks.push(
    ['回顾：同毫秒的消息按入档顺序排（图在前、引用它的话在后）', ls[0]?.includes('1 张图') && ls[1]?.includes('看一下这张图片')],
    ['回顾：图片行带可用编号（媒体文件名前缀）', ls[0]?.includes('31b2b9cdc62d8a29')],
    ['回顾：图片行带识图描述，模型不用瞎猜', ls[0]?.includes('空蛋筒')],
    ['回顾：回复仍在两条入站之后', ls[2]?.startsWith('20:45:10 我(鱼鱼bot)：')],
  );

  /**
   * `idOf` 兜底：存档里**没有** `mediaStems` 的老消息，要靠 URL 反查编号。
   *
   * 这条覆盖的是"这一版之前的存档"——真机上就存在（2026-12-08 的
   * `data/logs/group_290E…/seg-0001.jsonl` 里那条橘猫就没有 `mediaStems`）。
   * 反查不到时必须优雅退化（不带编号，而不是写出 `undefined`）。
   */
  const oldRecs = [
    {
      t: 'in',
      msgId: 'old1',
      ts,
      openid: 'U1',
      who: '群主',
      text: '[动画表情]',
      // 故意不给 mediaStems，只有 URL —— 模拟老存档
      attachments: [{ kind: 'image', name: '1C24.jpg', url: 'u-old' }],
    },
  ];
  const withStem = buildSessionRecap(oldRecs, {
    botName: '鱼鱼bot',
    nameOf: (x) => `${x.who || x.openid}#DFA`,
    idOf: () => 'deadbeefdeadbeef',
  });
  const withoutStem = buildSessionRecap(oldRecs, {
    botName: '鱼鱼bot',
    nameOf: (x) => `${x.who || x.openid}#DFA`,
    idOf: () => '',
  });
  checks.push(
    ['回顾：老存档靠 idOf 反查出编号', withStem.rows[0]?.text.includes('deadbeefdeadbeef')],
    [
      '回顾：反查不到时不写出 undefined（优雅退化）',
      !withoutStem.rows[0]?.text.includes('undefined') && withoutStem.rows[0]?.text.includes('1 张图'),
    ],
  );
}

/**
 * system[1] 里各块的**先后顺序**（缓存断点靠后 = 命中率高）。
 *
 * 前缀缓存按字节比对，一块变了，它后面的全部作废。所以顺序必须是
 * 「变化频率从低到高」：会话/身份（永不改）→ 表情库（收藏/删除才变）→ 长期摘要（每几十轮变）。
 * 这里用一个假的摘要对象把两块都撑出来，直接比 indexOf。
 */
const fakeSummaries = { enabled: true, get: () => ({ text: '很久以前聊过缓存\n还有命中率', deprecated: false, at: new Date(2026, 11, 6, 12, 29, 50).getTime() }) };
const fakeMemes = { enabled: true, renderForPrompt: () => '表情包库（本群 2 个）：m2 猫卖萌｜m3 大笑' };
const ordered = buildSystemContext({
  key,
  scene: gid ? 'group' : 'c2c',
  botName: config.botName,
  summaries: fakeSummaries,
  memes: fakeMemes,
  config,
});
const iMeme = ordered.indexOf('表情包库');
const iSum = ordered.indexOf('【长期摘要】');
checks.push(
  ['system[1] 表情库在摘要前（变化小的在前）', iMeme >= 0 && iSum > iMeme],
  ['system[1] 表情库与摘要都真的渲染出来了', iMeme >= 0 && iSum > 0],
  ['system[1] 长期摘要带「｜更新于」', ordered.includes('｜更新于 2026/12/6 12:29:50')],
  ['user 消息里不再重复长期摘要', !out.text.includes('【长期摘要】')],
  ['system[1] 摘要为空时不留空壳标题', !buildSystemContext({ key, scene: 'group', botName: config.botName, summaries: { enabled: true, get: () => ({ text: '', deprecated: false }) }, memes: fakeMemes, config }).includes('【长期摘要】')],
);

/**
 * 群档案（qq_group）要真的进 system[1]，而且**全空时不留空壳标题**。
 *
 * 这两条以前没有：工具写进去了，提示词却没渲染，模型永远看不见自己写的群名/规矩，
 * 会以为没写成功、反复重写。
 */
{
  const fakeMemory = {
    getGroup: (id) => (id === 'TESTG' ? { name: '测试群', culture: '爱用梗、说话短', notice: '' } : null),
  };
  const withGroup = (extra = {}) => buildSystemContext({
    key: 'group:TESTG',
    scene: 'group',
    botName: config.botName,
    summaries: fakeSummaries,
    memes: fakeMemes,
    config,
    memory: fakeMemory,
    groupOpenid: 'TESTG',
    ...extra,
  });
  const g = withGroup();
  checks.push(
    ['system[1] 群档案写进【本群档案】', g.includes('【本群档案】') && g.includes('爱用梗、说话短')],
    ['system[1] 群档案在表情库之前（变化更少）', g.indexOf('【本群档案】') >= 0 && g.indexOf('【本群档案】') < g.indexOf('表情包库')],
    ['system[1] 群档案三项全空时不留空壳标题', !withGroup({ memory: { getGroup: () => ({ name: '', culture: '', notice: '' }) } }).includes('【本群档案】')],
  );

  /**
   * 「更早的纪要」（摘要的摘要）要进 system[1]，而且**排在长期摘要前面**：
   * 它几十卷才变一次，是更稳定的前缀；顺序反了会让每几十轮就动的摘要挡在它前面。
   */
  const epochSummaries = {
    enabled: true,
    epochsOf: () => [{ idx: 1, text: '- 很久以前测过文件发送\n- 还测试过联网' }],
    get: () => ({ text: '- 最近测试了白饭 Token', at: 0, deprecated: false }),
  };
  const withEpoch = withGroup({ summaries: epochSummaries });
  const offConfig = { ...config, summary: { ...config.summary, epochEnabled: false } };
  checks.push(
    ['system[1] 更早的纪要写在【长期摘要】前面', withEpoch.indexOf('【更早的纪要】') >= 0 && withEpoch.indexOf('【更早的纪要】') < withEpoch.indexOf('【长期摘要】')],
    ['system[1] 更早的纪要一段一行（要点用；连）', withEpoch.includes('- 很久以前测过文件发送；还测试过联网')],
    ['epochEnabled=false 时不含【更早的纪要】', !withGroup({ summaries: epochSummaries, config: offConfig }).includes('【更早的纪要】')],
    /**
     * 标题后面只接要点，不要再跟一句解释（用户 m04151）：
     * 「比下面的长期摘要更久以前，只留大概；细节用 qq_lookup 查」这种话
     * 既占 token，又和下面「【长期摘要】更早的对话…」的说明重复。
     * 真正需要指路的是"有旧卷没带出来"那一种，由尾部那句（另有 N 段…）负责。
     */
    ['【更早的纪要】标题后面直接是要点（没有多余解释）', withEpoch.includes('【更早的纪要】\n- 很久以前测过文件发送')],
    ['【更早的纪要】不再带"只留大概"那句解释', !withEpoch.includes('只留大概') && !withEpoch.includes('比下面的长期摘要')],
  );

  // 旧卷带不全时：只列最近 N 段，尾部补一句"另有 N 段"，并且不重复标题解释
  const manyEpochs = { ...epochSummaries, epochsOf: () => [1, 2, 3, 4, 5].map((i) => ({ idx: i, text: `- 第 ${i} 段纪要` })) };
  const trimmed = withGroup({ summaries: manyEpochs, config: { ...config, summary: { ...config.summary, epochInject: 2 } } });
  checks.push(
    ['epochInject=2 只列最后 2 段', trimmed.includes('- 第 4 段纪要') && trimmed.includes('- 第 5 段纪要') && !trimmed.includes('- 第 1 段纪要')],
    ['丢掉的段数用"（另有 N 段更早的纪要没带出来…）"指路', trimmed.includes('（另有 3 段更早的纪要没带出来，要查用 qq_lookup{what:"summary"}）')],
  );
}

/**
 * 【看图结果】末尾那句"拿不准就 qq_see 亲眼看"。
 *
 * 副模型的转述一定漏细节，主模型手里有 `qq_see`。这句只加一行，
 * 每行都加会把【看图结果】的 token 翻倍，所以只断言"有且只有一行"。
 */
{
  const stubVision = {
    takePending: () => '',
    resolveFor: () => [{
      kind: 'image',
      label: '图片',
      localPath: 'F:\\qqbot-data\\media\\abcdef1234567890.png',
      width: 1080,
      height: 1080,
      ext: '.png',
      superFace: false,
      desc: { ok: true, text: '一只橘猫趴在床单上', emotion: ['委屈'] },
    }],
  };
  const imgMsg = { ...msg, msgId: 'CHECK-IMG', attachments: [] };
  const imgPrompt = buildTurnPrompt({
    key,
    msgs: [imgMsg],
    msg: imgMsg,
    session,
    config,
    memory: engine.memory,
    archive: engine.archive,
    transcripts: engine.transcripts,
    summaries: engine.summaries,
    selfOpenid: '',
    botName: config.botName || '鱼鱼',
    vision: stubVision,
  });
  const hits = (imgPrompt.text.match(/亲眼看原图/g) || []).length;
  checks.push(
    ['【看图结果】带「qq_see 亲眼看」提示', hits === 1],
    ['【看图结果】编号用文件名前缀', imgPrompt.text.includes('- abcdef1234567890｜图片：一只橘猫趴在床单上')],
  );
}

/**
 * 动图/视频抽帧在提示词里长什么样。
 *
 * 关键不是"有没有多几个字"，而是：
 *  · 编号必须还是**原文件**的前缀（拼图路径是哈希名，模型拿它反查不回原图）；
 *  · 标签得说清是「动图/视频」而不是「图片」——否则模型会把一张抽帧网格图
 *    当成"一张奇怪的图"来罗列元素，而不是理解成动作过程；
 *  · 要告诉模型"抽了几帧、左→右是时间顺序"。
 */
{
  const animBlock = (kind) => ({
    kind: 'image',
    label: kind === 'video' ? '视频' : '动图',
    localPath: 'F:\\qqbot-data\\vision\\sheets\\aabbccdd11223344-99ff.png',
    imgStem: 'b4efc35919ac39a4',
    originPath: kind === 'video' ? 'F:\\qqbot-data\\media\\b4efc35919ac39a4.mp4' : 'F:\\qqbot-data\\media\\b4efc35919ac39a4.gif',
    width: 652,
    height: 652,
    ext: kind === 'video' ? '.mp4' : '.gif',
    superFace: false,
    isAnim: true,
    animKind: kind,
    sheet: { ok: true, picked: [0, 22, 29, 44] },
    desc: { ok: true, text: '粉猪被揉脑袋，四帧动作连贯', emotion: [] },
  });
  for (const kind of ['gif', 'video']) {
    const stub = {
      takePending: () => '',
      resolveFor: () => [animBlock(kind)],
    };
    const m2 = { ...msg, msgId: `CHECK-ANIM-${kind}`, attachments: [] };
    const p2 = buildTurnPrompt({
      key,
      msgs: [m2],
      msg: m2,
      session,
      config,
      memory: engine.memory,
      archive: engine.archive,
      transcripts: engine.transcripts,
      summaries: engine.summaries,
      selfOpenid: '',
      botName: config.botName || '鱼鱼',
      vision: stub,
    });
    const word = kind === 'video' ? '视频' : '动图';
    checks.push(
      [`抽帧（${word}）编号用原文件前缀，不是拼图哈希名`, p2.text.includes('- b4efc35919ac39a4｜') && !p2.text.includes('aabbccdd11223344')],
      [`抽帧（${word}）标签写成「${word}」`, p2.text.includes(`｜${word}：粉猪被揉脑袋`)],
      [`抽帧（${word}）说明里带帧数和时间顺序`, p2.text.includes('按时间抽了 4 帧') && p2.text.includes('时间顺序')],
    );
  }
}

console.log('=== system[0]（静态，前 3 行）===');
console.log(buildSystemStatic(config).split('\n').slice(0, 3).join('\n'));
console.log('\n=== system[1]（上下文，前 6 行）===');
console.log(buildSystemContext({ key, msg, config, memory: engine.memory, summaries: engine.summaries, memes: engine.memes, botName: config.botName }).split('\n').slice(0, 6).join('\n'));
console.log('\n=== 本轮 user 消息（前 40 行）===');
console.log(out.text.split('\n').slice(0, 40).join('\n'));
console.log('\n=== 自检 ===');
let bad = 0;
for (const [name, ok] of checks) {
  if (!ok) bad += 1;
  console.log(`${ok ? '✓' : '✗'} ${name}`);
}
console.log(bad ? `\n有 ${bad} 项缺失` : '\n上下文注入正常');
// 临时夹具用完就删：这个脚本会被整套自检反复调用，留着 data-check/ 是垃圾
if (fixture) {
  try {
    fs.rmSync(FIXTURE_DIR, { recursive: true, force: true });
  } catch {
    /* 删不掉也不影响结论 */
  }
}
process.exit(bad ? 1 : 0);
