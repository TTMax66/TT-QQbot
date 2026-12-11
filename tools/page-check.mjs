/**
 * 设置页自检：把 index.html 里的 selectField 抽出来真跑一遍，
 * 确认每个下拉框的选项文字正常、当前值能对上某一项。
 *
 * 背景：2026-12-05 用户报「设置里很多配置都显示 r」——
 * 因为部分调用把选项写成 selectField(..., ['true','开'], ['false','关'])，
 * 被 ...options 摊平后对字符串 'true' 做 `const [v,t] = 'true'`，
 * 得到 v='t'、t='r'，于是每个选项都渲染成「r」。
 *
 * 跑法：node tools/page-check.mjs
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const pagePath = path.join(here, '..', 'src', 'web', 'index.html');
const src = fs.readFileSync(pagePath, 'utf8');

/** 配平花括号，从 `function xxx(` 起截出完整函数体。 */
function sliceFunction(code, name) {
  const start = code.indexOf(`function ${name}(`);
  if (start < 0) throw new Error(`源码里找不到 function ${name}`);
  let depth = 0;
  let seen = false;
  for (let i = start; i < code.length; i++) {
    if (code[i] === '{') {
      depth++;
      seen = true;
    } else if (code[i] === '}') {
      depth--;
      if (seen && depth === 0) return code.slice(start, i + 1);
    }
  }
  throw new Error(`function ${name} 的花括号没配平`);
}

/** 最小的 DOM 桩，只够 selectField 用。 */
class StubNode {
  constructor(tag) {
    this.tag = tag;
    this.children = [];
    this.attrs = {};
  }
  append(...kids) {
    for (const k of kids.flat()) {
      if (k === null || k === undefined) continue;
      this.children.push(k instanceof StubNode ? k : { text: String(k) });
    }
  }
  /** `box.innerHTML = ''` 在真实 DOM 里是清空，这里也要清空，否则重渲染会叠加。 */
  set innerHTML(v) {
    this.children = [];
    this._html = v;
  }
  get innerHTML() {
    return this._html ?? '';
  }
  /** 递归收集子树里的所有文字，用来断言"页面到底显示出什么"。 */
  allText() {
    return this.children.map((c) => (c instanceof StubNode ? c.allText() : c.text)).join('');
  }
  /** 递归找第一个满足条件的节点。 */
  find(pred) {
    for (const c of this.children) {
      if (!(c instanceof StubNode)) continue;
      if (pred(c)) return c;
      const d = c.find(pred);
      if (d) return d;
    }
    return null;
  }
  findAll(pred, out = []) {
    for (const c of this.children) {
      if (!(c instanceof StubNode)) continue;
      if (pred(c)) out.push(c);
      c.findAll(pred, out);
    }
    return out;
  }
}
function el(tag, attrs = {}, ...kids) {
  const n = new StubNode(tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== undefined && v !== null) n.attrs[k] = v;
  n.append(...kids);
  return n;
}

const selectField = new Function('el', `${sliceFunction(src, 'selectField')}; return selectField;`)(el);

/** 把调用点渲染出来，返回 [{index, options: [{value, text, selected}], selectedCount}] */
function render(node) {
  const sel = node.children.find((c) => c.tag === 'select');
  if (!sel) return null;
  const options = sel.children.map((o) => ({
    value: o.attrs?.value,
    text: (o.children ?? []).map((x) => x.text ?? '').join(''),
    selected: o.attrs?.selected === '',
  }));
  return { options, selectedCount: options.filter((o) => o.selected).length };
}

/** 逐行找出所有 selectField 调用，配平括号取出完整调用文本。 */
function findCalls(code) {
  const lines = code.split('\n');
  const calls = [];
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].includes('selectField(') || lines[i].includes('function selectField')) continue;
    let depth = 0;
    let started = false;
    let buf = '';
    for (let j = i; j < lines.length; j++) {
      for (const ch of lines[j]) {
        if (ch === '(') {
          depth++;
          started = true;
        } else if (ch === ')') depth--;
        buf += ch;
        if (started && depth === 0) break;
      }
      if (started && depth === 0) break;
      buf += '\n';
    }
    calls.push({ line: i + 1, text: buf });
  }
  return calls;
}

const fails = [];
const warns = [];
const calls = findCalls(src);
console.log(`\n== 设置页下拉框自检（共 ${calls.length} 处）==\n`);

for (const call of calls) {
  // 取出 (label, id, value, ...options) 四段
  const body = call.text.slice(call.text.indexOf('(') + 1, call.text.lastIndexOf(')'));
  const labelMatch = body.match(/^\s*'([^']*)'/);
  const label = labelMatch ? labelMatch[1] : '(无名)';

  // 用真实函数跑：把调用改造成不引用外部变量——value 用字面量替代
  // 直接 eval 会依赖 c.xxx，所以这里改用「解析参数 + 手工构造」的方式。
  // 参数分段：先按顶层逗号切开。
  const parts = [];
  let depth = 0;
  let cur = '';
  let quote = null;
  for (const ch of body) {
    if (quote) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '[' || ch === '(' || ch === '{') depth++;
    if (ch === ']' || ch === ')' || ch === '}') depth--;
    if (ch === ',' && depth === 0) {
      parts.push(cur.trim());
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) parts.push(cur.trim());

  let optionParts = parts.slice(3);
  if (!optionParts.length) {
    fails.push(`第 ${call.line} 行「${label}」：没有选项`);
    continue;
  }

  // 只有一段且是二维数组时（正规写法 [[a,b],[c,d]]），把外层拆开
  if (optionParts.length === 1) {
    const only = optionParts[0];
    if (only.startsWith('[') && only.endsWith(']')) {
      const inner = only.slice(1, -1).trim();
      const split = [];
      let d = 0;
      let q = null;
      let c2 = '';
      for (const ch of inner) {
        if (q) {
          c2 += ch;
          if (ch === q) q = null;
          continue;
        }
        if (ch === "'" || ch === '"') {
          q = ch;
          c2 += ch;
          continue;
        }
        if (ch === '[' || ch === '(' || ch === '{') d++;
        if (ch === ']' || ch === ')' || ch === '}') d--;
        if (ch === ',' && d === 0) {
          split.push(c2.trim());
          c2 = '';
          continue;
        }
        c2 += ch;
      }
      if (c2.trim()) split.push(c2.trim());
      optionParts = split.filter(Boolean);
    }
  }

  // 把每个选项参数还原成 [value, text]（值/文字允许是标识符，boolField 里就是 on/off）
  const pairs = [];
  for (const p of optionParts) {
    const m = p.match(/^\[\s*('[^']*'|[A-Za-z_$][\w$]*)\s*,\s*('[^']*'|[A-Za-z_$][\w$]*)\s*\]$/);
    if (!m) {
      fails.push(`第 ${call.line} 行「${label}」：选项不是 [值, 文字] 形态 → ${p.slice(0, 60)}`);
      continue;
    }
    const unq = (x) => (x.startsWith("'") ? x.slice(1, -1) : x);
    pairs.push([unq(m[1]), unq(m[2])]);
  }
  if (!pairs.length) continue;

  // 用真实 selectField 渲染（value 传第一项，只看选项文字）
  const node = selectField(label, 'x', pairs[0][0], pairs);
  const out = render(node);
  if (!out) {
    fails.push(`第 ${call.line} 行「${label}」：渲染不出 select`);
    continue;
  }
  if (out.options.length !== pairs.length) {
    fails.push(`第 ${call.line} 行「${label}」：${pairs.length} 个选项只渲染出 ${out.options.length} 个`);
    continue;
  }
  // 文字不能是「参数被摊平」的残留：'true' 摊平后每个字符一个参数，典型产物是 'r'/'t'
  for (const o of out.options) {
    const t = String(o.text ?? '');
    if (!t) fails.push(`第 ${call.line} 行「${label}」：选项 ${o.value} 文字是空的`);
    else if (t === 'r' || t === 't' || t === 'u' || t === 'e') {
      fails.push(`第 ${call.line} 行「${label}」：选项 ${o.value} 渲染成「${t}」，参数被摊平了`);
    }
  }
  // 每个选项的值要和文字对得上（不能全是同一个字）
  const texts = new Set(out.options.map((o) => o.text));
  if (texts.size === 1 && out.options.length > 1) {
    fails.push(`第 ${call.line} 行「${label}」：${out.options.length} 个选项文字全都一样（「${[...texts][0]}」）`);
  }
  // 选中项必须恰好一个
  if (out.selectedCount !== 1) {
    warns.push(`第 ${call.line} 行「${label}」：渲染时选中项 ${out.selectedCount} 个（应为 1）`);
  }
}

/* ────────────────────────────────────────────────────────────────
 * 第二段：追踪页的消息折叠。
 *
 * 用户的原话（m06008）：「模型访问网页后，模型调用追踪页面和最近几轮
 * 界面，会有网页的文本内容，然后会特别占地方超级长，建议改成用户这边
 * 只显示链接，而不是链接后面跟着整个网页内容」。
 *
 * 这段逻辑在 `renderMessageBlock()` 里，之前没有任何自动化覆盖 ——
 * 折叠写错（比如正文漏出来、或者链接本身被折掉）只能等用户肉眼发现。
 * ──────────────────────────────────────────────────────────────── */

const previewConst = /const TOOL_PREVIEW_CHARS = (\d+);/.exec(src);
if (!previewConst) {
  fails.push('源码里找不到 TOOL_PREVIEW_CHARS');
} else {
  const renderBlock = new Function(
    'el',
    `const TOOL_PREVIEW_CHARS = ${previewConst[1]};
     ${sliceFunction(src, 'renderMessageBlock')};
     return renderMessageBlock;`,
  )(el);

  const LONG_WEB = '【https://news.cctv.com/china/】HTTP 200｜text/html｜8123 字\n'
    + '央视新闻正文第一段，这里本来会是很长很长的一整页网页内容。\n'.repeat(60);

  const checks = [
    {
      name: '网页正文折叠：只留首行（带链接）',
      run: () => renderBlock({ role: 'tool', name: 'web_fetch', content: LONG_WEB }, 27),
      want: (r) => r.text.includes('https://news.cctv.com/china/')
        && !r.text.includes('央视新闻正文第一段')
        && r.folded === LONG_WEB,
    },
    {
      name: '网页正文折叠：标出「已折叠」并给字数',
      run: () => renderBlock({ role: 'tool', name: 'web_fetch', content: LONG_WEB }, 27),
      want: (r) => /正文 \d+ 字已折叠/.test(r.text),
    },
    {
      name: '网页搜索结果同样折叠',
      run: () => renderBlock({ role: 'tool', name: 'web_search', content: LONG_WEB }, 3),
      want: (r) => r.folded === LONG_WEB && !r.text.includes('央视新闻正文第一段'),
    },
    {
      name: '短网页结果不折（省得为了看两条链接多按一次）',
      run: () => renderBlock({ role: 'tool', name: 'web_fetch', content: '【https://a.cn/】HTTP 200｜3 字\n你好' }, 5),
      want: (r) => r.folded === '' && r.text.includes('你好'),
    },
    {
      name: 'fs 读文件不折（读文件要反复引用，折了反而更贵）',
      run: () => renderBlock({ role: 'tool', name: 'fs', content: 'x'.repeat(5000) }, 8),
      want: (r) => r.folded === '' && r.text.includes('只显示前'),
    },
    {
      name: 'system / user 消息一律不折',
      run: () => renderBlock({ role: 'system', content: 'y'.repeat(5000) }, 0),
      want: (r) => r.folded === '' && r.text.includes('yyyy'),
    },
  ];

  for (const c of checks) {
    let got;
    try {
      got = c.run();
    } catch (e) {
      fails.push(`追踪页渲染「${c.name}」：抛异常 ${e.message}`);
      continue;
    }
    if (!c.want(got)) fails.push(`追踪页渲染「${c.name}」：结果不对 → ${String(got.text).slice(0, 120)}`);
  }
  if (!fails.length) console.log(`✓ 追踪页消息折叠 ${checks.length} 项正常（网页只留链接，fs/system 不受影响）`);
}

/* ────────────────────────────────────────────────────────────────
 * 第三段：人物档案「关于 TA 的事实」。
 *
 * 用户报（m06905）：「人物档案里"关于 TA 的事实"显示有条数但是不显示具体
 * 内容，内容那一张行是空的后面有个删除但没用处，旧版对话记录里能正常显示」。
 *
 * 根因：`memory.people()` 返回的 `facts` 是**纯字符串数组**，页面按 `f.text`
 * 读，于是每行空白、删除按钮回传 undefined。
 *
 * 这段必须真跑 `loadPeople()`（拉数据→渲染），光查源码里有没有 `f.text`
 * 是不够的：写成 `String(raw?.text ?? '')` 或 `raw.text || raw` 都能过文本
 * 检查，但只有真渲染才能证明"表格里真的有那行字"。
 * ──────────────────────────────────────────────────────────────── */

const PEOPLE_FACTS = [
  '在群里让我测试过很多次接口和工具。',
  '喜欢让人叫他群主，不接受"肥鱼"以外的称呼。',
];

/** 把 `async function xxx(){}` 取出来，保留 async 关键字（否则 await 语法错）。 */
function sliceAsyncFn(code, name) {
  const body = sliceFunction(code, name);
  return `async ${body}`;
}

const peopleSrc = sliceAsyncFn(src, 'loadPeople');

/**
 * 造一个能跑 loadPeople 的环境。
 * @param people 服务端 `people` 接口会返回的数组（原样喂给页面）
 */
async function runLoadPeople(people) {
  const box = el('div', { id: 'peopleBox' });
  const search = el('input', { id: 'pQ', value: '' });
  const document = {
    getElementById: (id) => (id === 'peopleBox' ? box : id === 'pQ' ? search : null),
  };
  const calls = []; // 记录页面发出去的请求，用来断言删除按钮真的传了文字
  const api = async (path, opts) => {
    calls.push({ path, body: opts?.body ?? null });
    if (path.startsWith('people?')) return { ok: true, people };
    return { ok: true };
  };
  const fn = new Function('el', 'document', 'api', `${peopleSrc}; return loadPeople;`)(el, document, api);
  await fn();
  return { box, calls };
}

const peopleChecks = [
  {
    name: '字符串数组形态：表格里真显示事实正文',
    run: async () => {
      const { box } = await runLoadPeople([
        { openid: 'u1', names: ['阿鱼'], note: '', facts: PEOPLE_FACTS, groups: [] },
      ]);
      const text = box.allText();
      return { ok: text.includes(PEOPLE_FACTS[0]) && text.includes(PEOPLE_FACTS[1]), text };
    },
    why: '事实正文没渲染出来（这正是「有条数没内容」的表现）',
  },
  {
    name: '条数与实际行数一致（有条数就必须有内容）',
    run: async () => {
      const { box } = await runLoadPeople([
        { openid: 'u1', names: ['阿鱼'], note: '', facts: PEOPLE_FACTS, groups: [] },
      ]);
      const title = box.allText().match(/关于 TA 的事实（(\d+)）/);
      const rows = box.findAll((n) => n.tag === 'tr');
      return { ok: Boolean(title) && Number(title[1]) === rows.length && rows.length === PEOPLE_FACTS.length, text: `${title?.[1]}条 / ${rows.length}行` };
    },
    why: '条数和渲染出来的行数对不上',
  },
  {
    name: '删除按钮传的是事实原文（不是 undefined）',
    run: async () => {
      const { box, calls } = await runLoadPeople([
        { openid: 'u1', names: ['阿鱼'], note: '', facts: PEOPLE_FACTS, groups: [] },
      ]);
      const btns = box.findAll((n) => n.tag === 'button' && n.allText() === '删');
      if (!btns.length) return { ok: false, text: '找不到删除按钮' };
      await btns[0].attrs.onclick();
      const post = calls.find((c) => c.body?.action === 'removeFact');
      return {
        ok: post?.body?.text === PEOPLE_FACTS[0] && post?.body?.openid === 'u1',
        text: JSON.stringify(post?.body ?? null),
      };
    },
    why: '删除时没把事实原文发给服务端（点删除自然没反应）',
  },
  {
    name: '对象形态 {text} 也能渲染（向后兼容）',
    run: async () => {
      const { box } = await runLoadPeople([
        { openid: 'u2', names: ['阿猫'], note: '', facts: [{ text: '养了两只猫。' }], groups: [] },
      ]);
      return { ok: box.allText().includes('养了两只猫。'), text: box.allText().slice(0, 80) };
    },
    why: '数据换成对象形态后页面就崩',
  },
  {
    name: 'facts 为空时不留空壳标题',
    run: async () => {
      const { box } = await runLoadPeople([{ openid: 'u3', names: ['阿狗'], note: '没备注', facts: [], groups: [] }]);
      return { ok: !box.allText().includes('关于 TA 的事实'), text: box.allText().slice(0, 80) };
    },
    why: '没有事实却渲染了「关于 TA 的事实（0）」',
  },
  {
    name: '备注与事实同时存在时都在',
    run: async () => {
      const { box } = await runLoadPeople([
        { openid: 'u4', names: ['阿鸟'], note: '老熟人', facts: ['会写代码。'], groups: ['g1'] },
      ]);
      const t = box.allText();
      return { ok: t.includes('备注：老熟人') && t.includes('会写代码。') && t.includes('出现过的群：g1'), text: t.slice(0, 100) };
    },
    why: '备注或群列表被事实渲染挤掉了',
  },
];

for (const c of peopleChecks) {
  let got;
  try {
    got = await c.run();
  } catch (e) {
    fails.push(`人物档案「${c.name}」：抛异常 ${e.message}`);
    continue;
  }
  if (!got.ok) fails.push(`人物档案「${c.name}」：${c.why} → ${got.text}`);
}
if (!fails.length) console.log(`✓ 人物档案事实 ${peopleChecks.length} 项正常（有内容、行数对得上、删除传原文）`);

/**
 * 第三段：设置页的搜索过滤。
 *
 * 用户诉求：设置项太多，记不住在哪一页，要能搜。搜索是纯前端逻辑，
 * 这里直接抽出 `cfgFieldHit` 跑几组用例 —— 关键是**别把不该命中的算命中**：
 * 如果它去匹配 input 的 value，搜「1」就会命中所有填了 1 的项，等于没过滤。
 */
{
  const hit = new Function(`${sliceFunction(src, 'cfgFieldHit')}; return cfgFieldHit;`)();
  const cases = [
    ['空关键词全放行', '', { label: '温度' }, true],
    ['按 label 命中', '温度', { label: '温度' }, true],
    ['按 label 大小写不敏感', 'base url', { label: 'Base URL' }, true],
    ['按 placeholder 命中', 'sk-', { label: 'API Key', placeholder: 'sk-...' }, true],
    ['按下拉选项文案命中', '原图直接', { label: '模式', options: '副模型转述 把原图直接塞给聊天模型看' }, true],
    ['不相关的字段被过滤掉', '识图', { label: '温度', placeholder: '1.0', options: '开 关' }, false],
  ];
  let bad = 0;
  for (const [name, q, hay, want] of cases) {
    const got = hit(q, hay);
    if (got !== want) {
      fails.push(`设置搜索「${name}」：期望 ${want}，实际 ${got}`);
      bad += 1;
    }
  }
  // value 不参与匹配（filterCfg 从没把 value 传进来，这里钉住这条约定）
  if (/cfgFieldHit\(q, \{[^}]*value:/.test(src)) {
    fails.push('设置搜索：cfgFieldHit 被传了 value，搜「1」会命中所有填了 1 的项');
    bad += 1;
  }
  if (!bad) console.log(`✓ 设置搜索 ${cases.length} 项正常（label/placeholder/选项命中，不匹配 value）`);
}

/**
 * 页面内联脚本语法自检。
 *
 * 血泪教训（2026-12-10）：往插件页加一个按钮时括号少写了一个，`node --check`
 * 没人跑过，浏览器整页白屏——连设置页都打不开，而静态检查（page-check）
 * 却因为只解析模板字符串而全绿。这里直接把 `<script>` 段落盘交给 node --check，
 * 让这种错误在服务器上就能红。
 */
{
  const scripts = [...src.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]);
  const tmp = path.join(os.tmpdir(), `qb-page-syntax-${process.pid}.mjs`);
  try {
    for (const body of scripts) {
      fs.writeFileSync(tmp, body);
      execFileSync(process.execPath, ['--check', tmp], { stdio: 'pipe' });
    }
    console.log(`✓ 页面内联脚本 ${scripts.length} 段语法正常（不会整页白屏）`);
  } catch (err) {
    const text = String(err?.stderr ?? err?.message ?? err).trim().split('\n').slice(0, 6).join('\n');
    fails.push('页面内联脚本有语法错误（浏览器会整页白屏）：' + text);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

if (warns.length) {
  console.log('提醒：');
  for (const w of warns) console.log('  · ' + w);
  console.log('');
}

if (fails.length) {
  console.log('发现的问题：');
  for (const f of fails) console.log('  ✗ ' + f);
  console.log(`\n自检失败：${fails.length} 处\n`);
  process.exit(1);
}

console.log(`✓ ${calls.length} 处下拉框全部正常（选项文字无「r」、无重复、选中项唯一）\n`);
