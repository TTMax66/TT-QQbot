/**
 * 冒烟测试：不连 QQ，只验证引擎能装配起来、后台能开、各接口能返回。
 * 跑法：node tools/smoke.mjs
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, normalize, deepMerge, resolveDirs, APP_ROOT, DATA_DIR } from '../src/config.mjs';
import { Engine } from '../src/engine.mjs';
import { SummaryStore, incrementalTail } from '../src/lib/summarizer.js';
import { startConsole } from '../src/web/server.mjs';

// 用临时目录当数据根：下面要测「删摘要 / 改提醒」这类会落盘的动作，
// 不能写到用户真的 data/ 里（第一次写这个脚本时就差点把真摘要删掉）。
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-smoke-'));
const loaded = loadConfig();
const config = normalize(
  deepMerge(loaded.config, {
    enabled: false,
    storageDir: tmpRoot,
    console: { port: 7799, open: false, token: '' },
    model: { apiKey: 'sk-test' },
  }),
);
console.log('  临时数据目录:', tmpRoot);

const log = (m) => console.log('  ' + m);
const engine = new Engine({ config, log });

console.log('\n== 引擎装配 ==');
console.log('  sessions:', typeof engine.sessions);
console.log('  memory:', typeof engine.memory);
console.log('  archive:', typeof engine.archive);
console.log('  tracer:', typeof engine.tracer);

const con = await startConsole({
  config,
  engine,
  log,
  saveConfig: () => ({}),
});

console.log('\n== 后台接口 ==');
// 只取 origin：配了 console.token 时 url 会带 `?token=`，直接拼路径会拼坏
const base = new URL(con.url).origin;
// 真机配置里可能填了 console.token，接口全要带鉴权头
const AUTH = String(config.console?.token ?? '').trim()
  ? { authorization: `Bearer ${String(config.console.token).trim()}` }
  : {};
const getJson = async (p) => (await fetch(base + p, { headers: AUTH })).json();
const postJson = async (p, body) =>
  (
    await fetch(base + p, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...AUTH },
      body: JSON.stringify(body ?? {}),
    })
  ).json();
const paths = [
  '/',
  '/api/status',
  '/api/config',
  '/api/conversations',
  '/api/turns?limit=5',
  '/api/traces?limit=5',
  '/api/memory?limit=5',
  '/api/people?limit=5',
];
let bad = 0;
for (const p of paths) {
  try {
    const r = await fetch(base + p);
    const text = await r.text();
    if (r.status !== 200) bad += 1;
    console.log(`  ${r.status}  ${p}  (${text.length}B)`);
  } catch (err) {
    bad += 1;
    console.log(`  ERR ${p}: ${err?.message ?? err}`);
  }
}

/**
 * 插件页「重新扫描」（用户 m06298）：前端曾经不带 body 调 `api('pluginsReload')`，
 * 于是走 GET，而服务端只认 POST → 报「没有这个接口：/api/pluginsReload」。
 * 这里断言 POST 路由确实存在（本进程没装插件宿主，返回「引擎还没启动」是对的，
 * 但绝不能是 404/「没有这个接口」）。
 */
console.log('\n== 插件重新扫描接口 ==');
{
  const r = await postJson('/api/pluginsReload', {});
  const okRoute = r && typeof r.ok === 'boolean' && !String(r.error ?? '').includes('没有这个接口');
  if (!okRoute) bad += 1;
  console.log(`  ${okRoute ? '✓' : '✗'} POST /api/pluginsReload 路由存在（${r?.error || r?.note || 'ok'}）`);
}

/**
 * 语义断言：光看"接口 200"是不够的——以前摘要接口 200 但 `text` 永远
 * 是"[object Object]"、`reset` 调了个不会后倒退的 `touch()` 也是 200。
 * 这里挑几个"返回值形状必须对"的检查一下。
 */
console.log('\n== 更早的纪要 ==');
/**
 * 这一层是**越聊越久还进上下文**的记忆：存了没读出来、或者读回来重复算卷，
 * 模型就会永远只知道最近一卷，几百轮前的事全忘。所以单独测一遍存取与合并。
 */
{
  const epDir = path.join(tmpRoot, 'memory');
  fs.mkdirSync(epDir, { recursive: true });
  const epFile = path.join(epDir, 'summaries-ep.json');
  const store = new SummaryStore({ file: epFile, maxChars: 800, maxEpochChars: 200 });
  const epKey = 'group:EP';
  for (let i = 1; i <= 5; i += 1) {
    const v = {
      idx: i,
      text: `第 ${i} 卷：测过文件发送。`,
      chars: 12,
      from: i * 100,
      cursor: i * 10,
      at: Date.now(),
      turns: 5,
      reason: 'test',
      deprecated: false,
    };
    store.volumes.set(epKey, [...(store.volumes.get(epKey) ?? []), v]);
  }
  store.addEpoch(epKey, { text: '- 很久以前测过文件发送。', volumes: [1, 2, 3, 4], maxChars: 200 });
  store.flush();
  const again = new SummaryStore({ file: epFile, maxChars: 800, maxEpochChars: 200 });
  const eps = again.epochsOf(epKey);
  const merged = again.mergeEpochs(epKey, { text: '- 合并后的远古纪要', consume: [eps[0]?.idx].filter(Boolean), maxChars: 200 });
  const epChecks = [
    ['压出的纪要落盘并读得回来', eps.length === 1 && eps[0].text.includes('很久以前')],
    ['纪要记下了覆盖的卷', JSON.stringify(eps[0]?.volumes ?? []) === '[1,2,3,4]'],
    ['压过的卷不会再凑一批', again.foldReady(epKey, { every: 4 }).ready === false],
    ['还没压的卷在等着（等攒够）', again.foldReady(epKey, { every: 4 }).pending === 1],
    ['旧纪要能合并成一段（层级+1）', merged === true && again.epochsOf(epKey).length === 1 && again.epochsOf(epKey)[0].level === 2],
    ['启动补算能枚举到会话键', again.keys().includes(epKey)],
  ];
  for (const [label, ok] of epChecks) {
    if (!ok) bad += 1;
    console.log(`  ${ok ? '✓' : '✗'} ${label}`);
  }
}

console.log('\n== 增量摘要（封卷后新卷只接新增）==');
/**
 * 用户 m03002 的算法：一卷攒满才封，封完新卷**只从本批新增**起步。
 *
 * 这里钉住三件事：
 *  1. `incrementalTail` 能把"模型抄回来的老要点"剥掉；
 *  2. 连续喂同一批又一批，正文长度是**锯齿**（涨→封→回落），不是一路涨到上限；
 *  3. 卷与卷之间没有大段重复（旧版 bug：新卷里还留着全部老要点）。
 */
{
  const incDir = path.join(tmpRoot, 'memory');
  fs.mkdirSync(incDir, { recursive: true });
  const incStore = new SummaryStore({ file: path.join(incDir, 'summaries-inc.json'), maxChars: 400, sealAt: 0.9 });
  const incKey = 'group:INC';
  const lens = [];
  let prev = '';
  for (let b = 1; b <= 20; b += 1) {
    const row = `- 第${b}批：群里聊了原神新角色的强度，还约了周末联机打深渊，顺便吐槽了显卡价格`;
    incStore.set(incKey, { text: prev ? `${prev}\n${row}` : row, turns: b, cursor: b * 10 });
    prev = incStore.get(incKey)?.text ?? '';
    lens.push(prev.length);
  }
  const vols = incStore.volumesOf(incKey);
  const v1 = (incStore.volumeAt(incKey, 1)?.text ?? '').split('\n').map((x) => x.trim()).filter(Boolean);
  const v2 = (incStore.volumeAt(incKey, 2)?.text ?? '').split('\n').map((x) => x.trim()).filter(Boolean);
  const dup = v1.filter((r) => v2.includes(r)).length;
  const incChecks = [
    ['老要点被剥掉、只留新增', incrementalTail('- A\n- B', '- A\n- B\n- C') === '- C'],
    ['整体重写时退化成保留结尾', incrementalTail('- A\n- B\n- C\n- D', '- X\n- Y') === '- X\n- Y'],
    ['攒满才封、一共封了 2 卷（20 批 / 400 字）', vols.length === 2],
    ['正文不长到上限就封（锯齿而非一路涨）', lens.every((n) => n < 400)],
    ['卷 1 与卷 2 没有整行重复', dup === 0],
  ];
  for (const [label, ok] of incChecks) {
    if (!ok) bad += 1;
    console.log(`  ${ok ? '✓' : '✗'} ${label}`);
  }
}

console.log('\n== 语义断言 ==');
const rot = await postJson('/api/action', { action: 'rotateSession', key: 'group:SMOKE-ROTATE' });
const sem = [];
sem.push(['换新会话可用', rot.ok === true]);

const conv = await getJson('/api/conversations');
sem.push(['会话列表是数组', Array.isArray(conv.conversations)]);
// 这个接口读的是磁盘存档，临时数据目录里当然是空的；真有存档时不该是空
sem.push(['临时目录下存档列表为空（读的是磁盘，不是内存会话）', (conv.conversations ?? []).length === 0]);
// 临时数据目录里没有真存档，摘要相关的断言用这个固定 key
const anyKey = (conv.conversations ?? [])[0]?.key ?? 'group:SMOKE-ROTATE';
const sum = await getJson(`/api/summaries?key=${encodeURIComponent(anyKey)}`);
sem.push(['摘要接口 ok', sum.ok === true]);
sem.push(['摘要 text 是字符串（不是 [object Object]）', typeof sum.text === 'string' && !sum.text.includes('[object Object]')]);
sem.push(['摘要有 progress 面板', Boolean(sum.progress) && typeof sum.progress.total === 'number']);
sem.push(['progress 有游标/轮数/待压条数', ['cursor', 'turns', 'pending', 'total'].every((k) => k in (sum.progress ?? {}))]);
sem.push(['摘要有 history 数组', Array.isArray(sum.history)]);

const rem = await getJson('/api/reminders');
sem.push(['提醒接口不传 key 返回全部', rem.ok === true && Array.isArray(rem.items)]);
sem.push(['提醒带状态文字', (rem.items ?? []).every((x) => typeof x.status === 'string')]);

const rot2 = await postJson('/api/action', { action: 'rotateSession', key: 'group:SMOKE-ROTATE' });
sem.push(['同一个会话能再换一次（旧上下文丢掉、不报错）', rot2.ok === true]);

// 摘要空文本必须被拒（以前 `set()` 直接 return false，接口却回 ok:true）
const empty = await postJson('/api/summaries', { action: 'save', key: anyKey, text: '   ' });
sem.push(['空摘要被拒', empty.ok === false]);

// 摘要的四个动作都要能用（以前 reset 调了个只前进不后退的 touch()，等于没重置）
const smKey = 'group:SMOKE-SUMMARY';
for (const [name, body] of [
  ['保存摘要可用', { action: 'save', key: smKey, text: '冒烟用的摘要' }],
  ['废弃摘要可用', { action: 'deprecate', key: smKey, on: true }],
  ['恢复废弃可用', { action: 'revive', key: smKey }],
  ['清空计数可用', { action: 'reset', key: smKey }],
  ['删除摘要可用', { action: 'delete', key: smKey }],
]) {
  const r = await postJson('/api/summaries', { key: smKey, ...body });
  sem.push([name, r.ok === true]);
}
const dep = await postJson('/api/summaries', { action: 'deprecate', key: smKey, on: true });
sem.push(['废弃之后读回来是废的', dep.ok === true && (await getJson(`/api/summaries?key=${encodeURIComponent(smKey)}`)).deprecated === true]);
await postJson('/api/summaries', { action: 'revive', key: smKey });
const afterReset = await postJson('/api/summaries', { action: 'reset', key: smKey });
sem.push(['清空计数会说明游标没动', String(afterReset.note ?? '').includes('游标')]);
/**
 * 删除 = 正文真的清空（游标保留）。
 *
 * 旧断言写反了：要求 `text !== ''`，也就是"留一个『无』当占位"——而 `get()`
 * 只把空串当"没有摘要"，那个「无」会被每轮注入成 `【长期摘要】… 无`，
 * 下次摘要还会把它当「已有摘要」喂回去（2026-12-10 实测）。
 */
const afterDelete = await getJson(`/api/summaries?key=${encodeURIComponent(smKey)}`);
sem.push(['删除后正文是空的（不是「无」占位）', String(afterDelete.text ?? '') === '']);

// 提醒：加 → 改（连时间一起改，以前只能改文字）→ 删
const rkey = 'group:SMOKE-REMIND';
const radd = await postJson('/api/reminders', {
  action: 'add',
  key: rkey,
  at: Date.now() + 3_600_000,
  kind: 'wake',
  text: '冒烟提醒',
});
const rid = radd.result?.id ?? radd.result?.item?.id ?? '';
sem.push(['加提醒可用', radd.ok === true && Boolean(rid)]);
if (rid) {
  const rupd = await postJson('/api/reminders', {
    action: 'update',
    id: rid,
    at: Date.now() + 7_200_000,
    kind: 'send',
    text: '冒烟提醒（改过）',
  });
  sem.push(['改提醒（时间+类型+内容一起改）可用', rupd.ok === true && rupd.result?.ok !== false]);
  const list = await getJson(`/api/reminders?key=${encodeURIComponent(rkey)}`);
  const item = (list.items ?? []).find((x) => x.id === rid);
  sem.push(['改完之后读回来是新的类型和时间', item?.kind === 'send' && Number(item?.at) > Date.now() + 6_000_000]);
  const rdel = await postJson('/api/reminders', { action: 'remove', id: rid });
  sem.push(['删提醒可用', rdel.ok === true]);
}

// 全局搜索：不传 key 只带 q
const gs = await getJson('/api/messages?q=%E5%86%92%E7%83%9F&limit=5');
sem.push(['跨会话搜索不报错', gs.ok !== false]);

// 脱敏值原样提交不能把真 key 写坏
const cfgNow = await getJson('/api/config');
const maskedKey = String(cfgNow.config?.model?.apiKey ?? '');
sem.push(['配置接口给的是脱敏 key', maskedKey.includes('****')]);
const saveMasked = await postJson('/api/config', { config: { model: { apiKey: maskedKey } } });
sem.push(['原样提交脱敏 key 不会 500', saveMasked.ok === true]);
/**
 * 光"不 500"不够：真正要防的是**真 key 被脱敏串覆盖**。
 * 「完整配置（JSON）」那个框里装的就是脱敏后的整份配置，用户只改了别处、
 * 原样点保存，就会把 `sk-xxx****yyy` 写进配置文件，之后所有请求 401 ——
 * 而且页面上看着一切正常。所以这里回读一遍，确认还是原来那个真值。
 */
const cfgAfter = await getJson('/api/config');
sem.push(['脱敏 key 原样保存后真 key 没被覆盖', String(cfgAfter.config?.model?.apiKey ?? '') === maskedKey]);

/**
 * 回归：出厂设置（default.json）里的平铺键不能把用户存的新键覆盖回去。
 *
 * 真机踩过的坑：用户在设置页把「识图方式」改成模型直接看，保存、重启又变回转述。
 * 原因是 default.json 里带着老插件的 `model.visionMode:"relay"`，`loadConfig()`
 * 每次启动都把它并进来，旧代码在合并**之后**才迁移平铺键，于是覆盖了用户的值。
 */
{
  const tmpCfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-cfg-'));
  const defFile = path.join(tmpCfgDir, 'default.json');
  const cfgFile = path.join(tmpCfgDir, 'config.json');
  fs.writeFileSync(
    defFile,
    JSON.stringify({ model: { visionMode: 'relay', visionModel: 'deepseek-chat' } }),
    'utf8',
  );
  fs.writeFileSync(
    cfgFile,
    JSON.stringify({ model: { vision: { mode: 'direct', model: 'deepseek-flash' } } }),
    'utf8',
  );
  const reloaded = loadConfig({ configFile: cfgFile, defaultFile: defFile }).config;
  sem.push(['出厂平铺键 visionMode 不会覆盖用户存的 vision.mode', reloaded.model.vision.mode === 'direct']);
  sem.push(['出厂 visionModel 不会覆盖用户存的 vision.model', reloaded.model.vision.model === 'deepseek-flash']);
  // 用户没设过新键时，平铺键仍要生效（老配置搬过来能用）
  fs.writeFileSync(cfgFile, JSON.stringify({ model: {} }), 'utf8');
  const fallback = loadConfig({ configFile: cfgFile, defaultFile: defFile }).config;
  sem.push(['用户没设过时，出厂平铺键仍然生效', fallback.model.vision.mode === 'relay']);
  fs.rmSync(tmpCfgDir, { recursive: true, force: true });
}

/**
 * 便携性：整个文件夹换位置/换电脑还能用。
 *
 * 三个约定：①没填 storageDir 就用应用目录下的 data/；
 * ②相对路径按应用目录（子目录按数据根）算，跟"从哪个目录启动"无关；
 * ③绝对路径但这台机器上不存在（配置从别的电脑拷来的）→ 回落到应用目录的 data/。
 */
{
  const dirs = resolveDirs({ storageDir: '', paths: {} });
  sem.push(['没填数据目录时用应用目录下的 data/', dirs.root === DATA_DIR]);

  const rel = resolveDirs({ storageDir: 'data-moved', paths: {} });
  sem.push([
    '相对数据目录按应用目录解析',
    path.isAbsolute(rel.root) && rel.root === path.resolve(APP_ROOT, 'data-moved'),
  ]);

  const missing = path.join(os.tmpdir(), `qqbot-no-such-${Date.now()}`, 'data');
  const fallback = resolveDirs({ storageDir: missing, paths: {} });
  sem.push(['绝对路径不存在时回落到应用目录的 data/', fallback.root === DATA_DIR]);

  const sub = resolveDirs({ storageDir: 'data-moved', paths: { media: 'media-x' } });
  sem.push(['数据子目录的相对路径按数据根解析', sub.media === path.join(sub.root, 'media-x')]);
}

for (const [name, ok] of sem) {
  if (!ok) bad += 1;
  console.log(`  ${ok ? '✓' : '✗'} ${name}`);
}

await con.close();
try {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
} catch {
  /* 删不掉也不影响结论，别再抛个错把示例输出搅乱 */
}
if (bad) {
  console.log(`\n冒烟测试失败：${bad} 个接口有问题\n`);
  // 以前这里恒 exit(0)，脚本永远"成功"，CI 里等于没测
  process.exit(1);
}
console.log('\n冒烟测试完成\n');
process.exit(0);
