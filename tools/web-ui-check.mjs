/**
 * 用真实浏览器（Edge headless + CDP）验设置页的搜索过滤与常驻保存条。
 *
 *   node tools/web-live-check.mjs [端口]
 *
 * 为什么要真浏览器：`filterCfg()` 全靠 DOM 的 querySelector 选字段，
 * 用桩子测等于测我自己写的桩子。这里起一个只有网页后台的实例，
 * 再开 Edge headless，通过 CDP 往页面里真的打字、真的读计算样式。
 *
 * 只在本机跑、找不到 Edge 就跳过（不算失败）—— 别的机器上没装 Edge 不该红。
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PORT = Number(process.argv[2]) || 7795;
const CDP = 9333;
/**
 * Edge 的用户目录放系统临时目录里，**不要**放到应用目录下。
 * 前一版写成 `.shots/cdp-profile`，跑一次自检就在应用里留下上百 MB
 * 的浏览器缓存 —— 而应用是要拷给别人用的。
 */
const PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'qb-cdp-'));

const EDGES = [
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  '/usr/bin/microsoft-edge',
  '/usr/bin/google-chrome',
];

const edge = EDGES.find((p) => { try { return fs.existsSync(p); } catch { return false; } });
if (!edge) {
  console.log('· 没找到 Edge/Chrome，跳过（这不是失败）');
  process.exit(0);
}

let bad = 0;
let checks = 0;
const report = (ok, label, note) => {
  checks += 1;
  if (!ok) bad += 1;
  console.log(`${ok ? '✓' : '✗'} ${label}${note ? ` → ${String(note).slice(0, 200)}` : ''}`);
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 1) 起只有网页后台的实例。
//    必须带 --defaults：这个脚本要验的是「出厂默认值」（md 关、状态四项全开），
//    不带就等于去读用户正在跑的 config.json —— 用户一开过 md 开关，这里就假红。
const server = spawn(process.execPath, ['tools/web-only.mjs', String(PORT), '--defaults'], {
  cwd: path.join(process.cwd()),
  stdio: ['ignore', 'pipe', 'pipe'],
});
let serverUp = '';
server.stdout.on('data', (b) => { serverUp += b; });
server.stderr.on('data', (b) => { serverUp += b; });

const cleanup = () => {
  try { server.kill(); } catch { /* 已经退了 */ }
  try { cdp?.kill(); } catch { /* 已经退了 */ }
  try { fs.rmSync(PROFILE, { recursive: true, force: true }); } catch { /* 还被占用，下次再说 */ }
};
process.on('exit', cleanup);

for (let i = 0; i < 60 && !serverUp.includes('后台已启动'); i++) await sleep(200);
if (!serverUp.includes('后台已启动')) {
  console.log('✗ 网页后台没起来：\n' + serverUp);
  process.exit(1);
}

// 2) 起 Edge headless
const cdp = spawn(edge, [
  '--headless=new',
  '--disable-gpu',
  '--no-sandbox',
  '--no-first-run',
  `--remote-debugging-port=${CDP}`,
  `--user-data-dir=${PROFILE}`,
  'about:blank',
], { stdio: 'ignore' });

let target = null;
for (let i = 0; i < 100; i++) {
  await sleep(150);
  try {
    const list = await (await fetch(`http://127.0.0.1:${CDP}/json/list`)).json();
    target = list.find((t) => t.type === 'page');
    if (target) break;
  } catch { /* 还没起来 */ }
}
if (!target) {
  console.log('✗ 连不上 Edge 的调试端口');
  process.exit(1);
}

// 3) 最小 CDP 客户端（Node 自带的 WebSocket，不用装包）
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((res, rej) => {
  ws.onopen = res;
  ws.onerror = () => rej(new Error('CDP 连接失败'));
});
let seq = 0;
const waiting = new Map();
ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  if (msg.id && waiting.has(msg.id)) {
    const { resolve, reject } = waiting.get(msg.id);
    waiting.delete(msg.id);
    if (msg.error) reject(new Error(msg.error.message));
    else resolve(msg.result);
  }
};
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = ++seq;
    waiting.set(id, { resolve, reject });
    ws.send(JSON.stringify({ id, method, params }));
  });

/** 在页面里跑一段表达式，返回值（异常变成字符串）。 */
async function evalJS(expr) {
  const r = await send('Runtime.evaluate', {
    expression: `(async () => { ${expr} })()`,
    awaitPromise: true,
    returnByValue: true,
  });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description ?? 'eval 失败');
  return r.result.value;
}

await send('Page.enable');
await send('Runtime.enable');
await send('Page.navigate', { url: `http://127.0.0.1:${PORT}/#config` });

// 等页面把「模型 API」卡片渲染出来
let ready = false;
for (let i = 0; i < 80; i++) {
  await sleep(150);
  try {
    ready = await evalJS(`return !!document.getElementById('cfgSearch') && !!document.querySelector('.cfgbar');`);
    if (ready) break;
  } catch { /* 还在加载 */ }
}
report(ready, '设置页能打开，搜索框和保存条都在');
if (!ready) {
  process.exit(1);
}

// ---- 常驻保存条：滚动之后仍然贴在视口顶部
{
  const geo = await evalJS(`
    window.scrollTo(0, 1200);
    await new Promise(r => setTimeout(r, 250));
    const bar = document.querySelector('.cfgbar');
    const r = bar.getBoundingClientRect();
    const head = document.querySelector('header').getBoundingClientRect();
    return { top: Math.round(r.top), headBottom: Math.round(head.bottom), y: window.scrollY };
  `);
  report(geo.y > 0, '页面确实滚下去了', `scrollY=${geo.y}`);
  report(
    Math.abs(geo.top - geo.headBottom) <= 3,
    '保存条滚动后仍钉在顶栏下方（不用滑到最底就能点「保存」）',
    `bar.top=${geo.top} header.bottom=${geo.headBottom}`,
  );
}

// ---- 搜索过滤
{
  const res = await evalJS(`
    window.scrollTo(0, 0);
    const inp = document.getElementById('cfgSearch');
    inp.value = '余额';
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise(r => setTimeout(r, 200));
    const cards = [...document.querySelectorAll('#main .card')];
    const shown = cards.filter(c => !c.classList.contains('hid'));
    const titleOf = (c) => c.querySelector('h2')?.textContent ?? '';
    return {
      total: cards.length,
      shown: shown.length,
      titles: shown.map(titleOf),
      tip: document.getElementById('cfgTip')?.textContent ?? '',
    };
  `);
  report(res.shown > 0 && res.shown < res.total, '搜「余额」后只剩相关卡片', `${res.shown}/${res.total}：${res.titles.join(' / ')}`);
  report(res.titles.some((t) => t.includes('计费') || t.includes('用量')), '命中「用量与计费」卡片', res.titles.join(' / '));
  report(/匹配 \d+ 张卡片/.test(res.tip), '顶部提示了匹配数量', res.tip);
}

{
  // 搜一个只在某个下拉选项里出现的词：应该只留下那一张卡片
  const res = await evalJS(`
    const inp = document.getElementById('cfgSearch');
    inp.value = '长动图';
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise(r => setTimeout(r, 200));
    const cards = [...document.querySelectorAll('#main .card')].filter(c => !c.classList.contains('hid'));
    return cards.map(c => c.querySelector('h2')?.textContent ?? '');
  `);
  report(res.length === 1 && res[0].includes('识图'), '搜「长动图」（只出现在某字段的 label 里）只留识图卡片', res.join(' / '));
}

{
  // JSON 原文卡片不能"搜什么都命中"
  const res = await evalJS(`
    const inp = document.getElementById('cfgSearch');
    inp.value = '长动图';
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise(r => setTimeout(r, 200));
    return [...document.querySelectorAll('#main .card')].filter(c => !c.classList.contains('hid')).length;
  `);
  report(res === 1, '搜索时「完整配置（JSON）」卡片被收起（它什么都能命中）', `还剩 ${res} 张`);
}

{
  // 清空后全部回来
  const res = await evalJS(`
    const inp = document.getElementById('cfgSearch');
    inp.value = '';
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise(r => setTimeout(r, 200));
    const cards = [...document.querySelectorAll('#main .card')];
    return { total: cards.length, hidden: cards.filter(c => c.classList.contains('hid')).length };
  `);
  report(res.hidden === 0, '清空搜索后所有卡片都回来', `${res.total} 张，隐藏 ${res.hidden}`);
}

// ---- 搜「1」不该把整页都点亮（value 不参与匹配）
{
  const res = await evalJS(`
    const inp = document.getElementById('cfgSearch');
    inp.value = '1';
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise(r => setTimeout(r, 200));
    const cards = [...document.querySelectorAll('#main .card')];
    return { total: cards.length, shown: cards.filter(c => !c.classList.contains('hid')).length };
  `);
  report(res.shown < res.total, '搜「1」不会命中所有填了 1 的设置项', `${res.shown}/${res.total} 张`);
}

// ---- hash 深链接
{
  /**
   * 验的是「切页之后 hash 自己变了」，不是我们手动设一个再读回来
   * （后者永远为真、等于没测）。
   */
  await evalJS(`typeof goTab === 'function' ? goTab('chat') : null;`);
  await sleep(300);
  const h1 = await evalJS(`return location.hash;`);
  report(h1.includes('chat'), '切页后 hash 自己更新成了 #chat', h1);
  await evalJS(`typeof goTab === 'function' ? goTab('config') : null;`);
  await sleep(300);
  const h2 = await evalJS(`return location.hash;`);
  report(h2.includes('config'), '再切回设置页 hash 也跟着变', h2);
}

/**
 * 追踪页的开关（用户 m00136：「记录追踪」那个 checkbox 太小、周围文本太乱）。
 *
 * 验的是**排版**，不是 CSS 写没写：开关要是被全局 `input{width:100%}` 撑满一行，
 * 它的宽度就会接近容器；滑动开关应该是 44px 左右。
 */
{
  /**
   * 路由只认 `#tab`，且只在 boot 时读一次；运行中切页要走 `goTab`。
   * （`goTab` 是页面里的全局函数，从 CDP 里直接调得到。）
   */
  await evalJS(`typeof goTab === 'function' ? goTab('traces') : (location.hash = '#traces');`);
  await sleep(500);
  const res = await evalJS(`
    const box = document.getElementById('traceToggle');
    if (!box) return { found: false };
    const r = box.getBoundingClientRect();
    const row = box.closest('.switch-row');
    const rowR = row?.getBoundingClientRect();
    const title = row?.querySelector('.sw-title');
    const hint = row?.querySelector('.sw-hint');
    const actions = row?.querySelector('.sw-actions');
    const tr = title?.getBoundingClientRect();
    const hr = hint?.getBoundingClientRect();
    const ar = actions?.getBoundingClientRect();
    return {
      found: true,
      w: Math.round(r.width), h: Math.round(r.height),
      rowW: rowR ? Math.round(rowR.width) : 0,
      hasRow: !!row,
      insideRow: Boolean(rowR) && r.left >= rowR.left && r.right <= rowR.right,
      // 开关在左、标题在右：标题左边缘必须真的在开关右边缘的右边
      boxRight: Math.round(r.right),
      titleLeft: tr ? Math.round(tr.left) : -1,
      titleTop: tr ? Math.round(tr.top) : -1,
      titleBottom: tr ? Math.round(tr.bottom) : -1,
      // 保存按钮那组必须在标题右边（同一行右对齐），不能掉到下一行
      actionsLeft: ar ? Math.round(ar.left) : -1,
      actionsTop: ar ? Math.round(ar.top) : -1,
      rowH: rowR ? Math.round(rowR.height) : 0,
      rowTop: rowR ? Math.round(rowR.top) : -1,
      // 卡片高度：开关 24px + 上下各 12px padding ≈ 48；说明文字两行也塞得下
      hintBottom: hr ? Math.round(hr.bottom) : -1,
      hintTop: hr ? Math.round(hr.top) : -1,
      rowBottom: rowR ? Math.round(rowR.bottom) : -1,
    };
  `);
  report(res.found, '追踪页有「记录追踪」开关', JSON.stringify(res));
  if (res.found) {
    report(res.w >= 36 && res.w <= 60, '开关是滑动开关尺寸（没有被全局 input 撑满行）', `宽 ${res.w}px 高 ${res.h}px`);
    report(res.hasRow && res.insideRow, '开关包在独立卡片里、且在卡片范围内', `行宽 ${res.rowW}px`);
    /**
     * 旧断言写反了：`titleRight > boxLeft` 恰恰说明**重叠**（标题伸到了开关上面）。
     * 真正要验的是「标题在开关右边」——标题左边缘 > 开关右边缘，两者不交叉。
     */
    report(res.titleLeft >= res.boxRight, '标题排在开关右边、没压住开关', `开关右 ${res.boxRight} / 标题左 ${res.titleLeft}`);
    report(res.actionsLeft >= res.titleLeft, '保存按钮那组在标题右边、没掉行', `标题左 ${res.titleLeft} / 按钮左 ${res.actionsLeft}`);
    /**
     * 同一行：右侧那一组（徽章+保存）要跟**卡片垂直中心**对齐。
     * 不能拿标题的 top 比 —— 中间是「标题 + 说明」两行，标题本来就偏上；
     * 拿它比会把正确的排版判成"掉行"（上一版就是这么误报的）。
     */
    const rowCenter = res.rowTop + res.rowH / 2;
    const actionsCenter = res.actionsTop + 15;
    report(Math.abs(actionsCenter - rowCenter) <= 10, '右侧按钮组和卡片垂直居中对齐、没掉行',
      `卡片中心 ${Math.round(rowCenter)} / 按钮中心 ${actionsCenter}`);
    report(res.titleBottom <= res.hintTop + 2, '标题在说明上面、两行没叠', `标题底 ${res.titleBottom} / 说明顶 ${res.hintTop}`);
    report(res.rowH >= 48 && res.rowH <= 90, '卡片高度没被说明文字撑歪', `行高 ${res.rowH}px（提示底部 ${res.hintBottom} / 卡片底 ${res.rowBottom}）`);
  }
  await evalJS(`typeof goTab === 'function' ? goTab('config') : null;`);
  await sleep(200);
}

/**
 * 设置页新增的四组控件（用户 m00136）：两个 md 开关、调用详情、状态显示四项。
 *
 * 只验「能渲染、能读回」：DOM 上真的存在，`collectCfg` 真的把它们收进 payload。
 * 勾选状态与默认值（md 关、状态四项全开）也要对，否则一保存就把默认值改了。
 */
{
  const res = await evalJS(`
    const q = (id) => document.getElementById(id);
    const has = {
      helpMarkdown: !!q('cfg.helpMarkdown'),
      statusMarkdown: !!q('cfg.statusMarkdown'),
      toolDetail: !!q('cfg.toolDetail'),
    };
    for (const k of ['session', 'connection', 'summary', 'usage']) has['show_' + k] = !!q('cfg.statusShow.' + k);
    const defaults = {
      helpMarkdown: q('cfg.helpMarkdown')?.value,
      statusMarkdown: q('cfg.statusMarkdown')?.value,
      toolDetail: q('cfg.toolDetail')?.value,
      session: q('cfg.statusShow.session')?.checked,
      connection: q('cfg.statusShow.connection')?.checked,
      summary: q('cfg.statusShow.summary')?.checked,
      usage: q('cfg.statusShow.usage')?.checked,
    };
    return { has, defaults };
  `);
  const keys = Object.keys(res.has);
  report(keys.every((k) => res.has[k]), '设置页有 7 个新控件', keys.filter((k) => !res.has[k]).join(' / ') || '全在');
  report(
    res.defaults.helpMarkdown === 'true' && res.defaults.statusMarkdown === 'true' && res.defaults.toolDetail === 'false',
    '两个 md 开关默认开、调用详情默认关',
    JSON.stringify(res.defaults),
  );
  report(
    res.defaults.session && res.defaults.connection && res.defaults.summary && res.defaults.usage,
    '状态四项默认全勾选',
    '',
  );

  // 勾上「群内帮助 md」+ 取消「用量」→ 保存条能收集成 payload
  const out = await evalJS(`
    const set = (id, v) => {
      const x = document.getElementById(id);
      if (!x) return;
      if (x.type === 'checkbox') x.checked = v; else x.value = v;
      x.dispatchEvent(new Event('change', { bubbles: true }));
    };
    set('cfg.helpMarkdown', 'false');
    set('cfg.statusShow.usage', false);
    return typeof collectCfg === 'function' ? collectCfg() : null;
  `);
  report(out?.console?.helpMarkdown === false, 'collectCfg 收到「群内帮助 md」= false（关掉也能收集）', JSON.stringify(out?.console?.helpMarkdown));
  report(out?.console?.statusShow?.usage === false, 'collectCfg 收到「用量」= false（显式 false，不是缺省）', JSON.stringify(out?.console?.statusShow));
  // 复原，别把页面状态留给后面的用例
  await evalJS(`
    const set = (id, v) => {
      const x = document.getElementById(id);
      if (!x) return;
      if (x.type === 'checkbox') x.checked = v; else x.value = v;
      x.dispatchEvent(new Event('change', { bubbles: true }));
    };
    set('cfg.helpMarkdown', 'true');
    set('cfg.statusShow.usage', true);
  `);
}

console.log(`\n${bad ? `✗ ${bad}/${checks} 项失败` : `✓ 全部通过（${checks} 项）`}`);
try { ws.close(); } catch { /* 已经断了 */ }
cleanup();
process.exit(bad ? 1 : 0);
