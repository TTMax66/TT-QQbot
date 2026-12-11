/**
 * 边界自检：外部自检脚本报过的问题，固化在这里防止回归。
 *
 * 每一项都对应过一次**真机可复现**的 bug，注释里写清了"坏在哪、为什么坏"。
 * 与其它 check 一样：`✓` / `✗` + 预期 vs 实际，退出码非 0 表示有回归。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';

const DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(DIR, '..');
/** 真实文件路径，给 `readFileSync` 用。 */
const src = (p) => path.join(ROOT, 'src', p);
/**
 * 给 `import()` 用。
 *
 * Windows 上 `import('F:\\…')` 会被当成 `f:` 协议，直接
 * `ERR_UNSUPPORTED_ESM_URL_SCHEME` —— 必须转成 `file://` URL。
 */
const srcUrl = (p) => pathToFileURL(src(p)).href;

const results = [];
const report = (name, expected, actual, pass) => {
  results.push({ name, pass });
  console.log(`${pass ? '✓' : '✗'} ${name}`);
  if (!pass) {
    console.log(`    预期：${expected}`);
    console.log(`    实际：${actual}`);
  }
};

const { checkUrl } = await import(srcUrl('lib/webtools.js'));
const { parseWhen, parseClock } = await import(srcUrl('lib/reminders.js'));
const { unescapeLiteralNewlines } = await import(srcUrl('lib/reply.js'));
const { resolveInRoot, writeText } = await import(srcUrl('lib/fstools.js'));
const { loadConfig } = await import(srcUrl('config.mjs'));
const { imageIdOf } = await import(srcUrl('prompt.mjs'));
const { JsonStore } = await import(srcUrl('lib/storage.js'));
const { UsageStore } = await import(srcUrl('usage.mjs'));

const BS = String.fromCharCode(92);

// ── 1. 后台「表情→从网址添加」不能当 SSRF 跳板 ────────────────────
/**
 * 定位**必须**用 `只接受 http(s) 直链`——`indexOf("action === 'add'")` 会先命中
 * `memory` 接口的同名分支（server.mjs 里 memory 比 meme 更早），把检查对象搞错，
 * 于是代码明明修好了、这条仍然报红。外部自检脚本就是栽在这个锚点上。
 */
{
  const PORT = 19731;
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end(`SECRET-${req.url}`);
  });
  await new Promise((r) => srv.listen(PORT, '127.0.0.1', r));

  const target = `http://127.0.0.1:${PORT}/internal-only`;
  const guarded = await checkUrl(target);
  let directFetch = '';
  try {
    const r = await fetch(target, { signal: AbortSignal.timeout(3000) });
    directFetch = await r.text();
  } catch (e) {
    directFetch = `失败：${e.message}`;
  }

  const code = fs.readFileSync(src('web/server.mjs'), 'utf8');
  const at = code.indexOf('只接受 http(s) 直链');
  const block = at >= 0 ? code.slice(Math.max(0, at - 900), at + 1600) : '';
  const callsCheckUrl = /checkUrl\s*\(/.test(block);
  const fetchAfterGate = /fetch\(\s*gate\.url/.test(block);
  const rawFetchOfInput = /fetch\(\s*url\s*,/.test(block);

  report(
    '表情「从网址添加」先过 checkUrl 内网校验再下载',
    'checkUrl 拒绝 127.0.0.1；接口调用 checkUrl、fetch 用 gate.url、不再裸 fetch 用户传的 url',
    `checkUrl=${guarded.ok ? '放行(坏)' : '拒绝'}；裸 fetch 内网=${JSON.stringify(directFetch)}；调用 checkUrl=${callsCheckUrl}；fetch(gate.url)=${fetchAfterGate}；fetch(url)=${rawFetchOfInput}`,
    guarded.ok === false && callsCheckUrl && fetchAfterGate && rawFetchOfInput === false,
  );
  srv.close();
}

// ── 2. 不存在的日期必须拒绝，不能被 Date 静默滚到次月 ─────────────
/**
 * `new Date(2026, 1, 30)` 不报错，会滚成 3 月 2 日。旧实现只拦 `mo>12 || d>31`，
 * 于是 `2026-02-30` / `2026-04-31` / 平年 `2026-02-29` 都会"成功"排进一个不存在的日子。
 */
{
  const bad = ['2026-02-30 06:00', '2026-04-31 06:00', '2026-02-29 06:00', '2026-00-01 06:00', '2026-01-00 06:00'];
  for (const s of bad) {
    const w = parseWhen(s);
    const c = parseClock(s);
    report(
      `parseWhen 拒绝不存在的日期 ${s}`,
      'ok:false',
      w.ok ? `ok:true → ${new Date(w.at).toDateString()}` : 'ok:false',
      w.ok === false,
    );
    report(`parseClock 拒绝不存在的日期 ${s}`, '返回 0', `返回 ${c}`, c === 0);
  }
  // 合法日期不能被误伤（闰年 2028-02-29 真实存在）
  const okCases = ['2028-02-29 06:00', '2026-12-31 23:59', '2026-01-01 00:00'];
  for (const s of okCases) {
    const w = parseWhen(s);
    report(`parseWhen 接受合法日期 ${s}`, 'ok:true', `ok:${w.ok}`, w.ok === true);
  }
}

// ── 3. 老配置能平滑迁移，不能一读就崩 ─────────────────────────────
/**
 * 原插件某版把 `summary` 放在顶级、没有 `model` 对象。迁移代码先 `if (isObj(m))`
 * 跳过所有 `m.*` 写入，随后又写 `m.summary` —— 在 undefined 上取属性，
 * **读配置阶段**就抛 `TypeError`，用户连后台都进不去。
 */
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-edge-cfg-'));
  const defaultFile = path.join(dir, 'default.json');
  const configFile = path.join(dir, 'config.json');
  fs.writeFileSync(defaultFile, JSON.stringify({ botName: '鱼鱼', summary: { model: 'deepseek-chat' } }));
  let err = '';
  let migrated = '';
  try {
    const r = loadConfig({ configFile, defaultFile });
    migrated = String(r.config?.model?.summary?.model ?? '');
  } catch (e) {
    err = `${e.name}: ${e.message}`;
  }
  report(
    '带旧 summary.model、无 model 对象的配置能正常启动',
    '不抛异常，且值迁移到 model.summary.model',
    err || `不抛异常，model.summary.model=${JSON.stringify(migrated)}`,
    !err && migrated === 'deepseek-chat',
  );
  fs.rmSync(dir, { recursive: true, force: true });
}

// ── 4. 保存配置时不能把含 **** 的正常文本当脱敏值丢掉 ─────────────
/**
 * 旧实现 `if (typeof v === 'string' && v.includes('****')) continue;` 一刀切：
 * 昵称 `鱼****鱼`、人设里"喜欢用 **** 强调"都会被当成密钥抹掉 —— 保存成功、
 * 重启后值又变回去，页面上完全看不出发生了什么。
 */
{
  const code = fs.readFileSync(src('web/server.mjs'), 'utf8');
  const start = code.indexOf('function stripMasked');
  const end = code.indexOf('\nfunction sendJson', start);
  const stripMasked = new Function(`${code.slice(start, end)}\nreturn stripMasked;`)();
  const out = stripMasked({
    botName: '鱼****鱼',
    persona: '喜欢用 **** 强调',
    model: { apiKey: 'sk-realkey1234' },
  });
  const maskedKey = stripMasked({ model: { apiKey: 'sk-0****b7' } });
  report(
    '保存配置时不误删含 **** 的合法文本',
    'botName / persona 保留，真 key 保留',
    `botName=${JSON.stringify(out.botName)} persona=${JSON.stringify(out.persona)} key=${JSON.stringify(out.model?.apiKey)}`,
    out.botName === '鱼****鱼' && out.persona === '喜欢用 **** 强调' && out.model?.apiKey === 'sk-realkey1234',
  );
  report(
    '保存配置时仍然丢掉密钥字段里的脱敏串',
    'model.apiKey 被剔除（保留原值）',
    JSON.stringify(maskedKey),
    maskedKey.model?.apiKey === undefined,
  );
}

// ── 5. 字面量 \n 转义：只跳过真正的路径片段 ───────────────────────
/**
 * 上一版 `if (/[A-Za-z]:\\/.test(s)) return s;` 只要整段里出现盘符就**整段放弃**，
 * 于是"文件在 C:\temp，然后\n换行"里那个明明是换行的 `\n` 也被保住，
 * 群友收到的正文里就夹着一个字母 n。
 */
{
  const cases = [
    [`文件在 C:${BS}temp，然后${BS}n换行`, '路径保留 + 后面的 \\n 变真换行', (o) => o.includes(`C:${BS}temp`) && o.includes('\n') && !o.endsWith(`${BS}n换行`)],
    [`C:${BS}new${BS}test.txt`, '纯路径原样保留', (o) => o === `C:${BS}new${BS}test.txt`],
    [`C:${BS}new${BS}node_modules${BS}x`, '路径里的 \\n 段原样保留', (o) => o === `C:${BS}new${BS}node_modules${BS}x`],
    [`第一行${BS}n第二行`, '普通 \\n 变真换行', (o) => o === '第一行\n第二行'],
    ['第一行\n第二行', '真换行不被改动', (o) => o === '第一行\n第二行'],
    [`a${BS}${BS}n b`, '双反斜杠不是转义，保持原样', (o) => o.includes(`${BS}${BS}n`)],
  ];
  for (const [input, label, check] of cases) {
    const out = unescapeLiteralNewlines(input);
    report(`unescapeLiteralNewlines：${label}`, '符合预期', JSON.stringify(out), check(out));
  }
}

// ── 6. Windows 路径形式的目录穿越必须拒绝 ─────────────────────────
{
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-edge-ws-'));
  const p = `..${BS}逃逸.txt`;
  const r = resolveInRoot(ws, p);
  report(
    'resolveInRoot 拒绝 ..\\\\逃逸.txt（跨平台一致）',
    'ok:false',
    r.ok ? `ok:true → ${r.abs}` : `ok:false（${r.note}）`,
    r.ok === false,
  );
  const w = await writeText(ws, { path: p, content: 'x' });
  report('fs write 拒绝 ..\\\\逃逸.txt', '不写成功', `ok:${w.ok}`, w.ok !== true);
  fs.rmSync(ws, { recursive: true, force: true });
}

// ── 7. 图片编号从 Windows 路径提取 ───────────────────────────────
{
  const id = imageIdOf({ localPath: `F:${BS}qqbot-data${BS}media${BS}abcdef1234567890.png` });
  report('imageIdOf 跨平台提取文件名前缀', 'abcdef1234567890', id ?? '(空)', id === 'abcdef1234567890');
}

// ── 8. 落盘类存储重启后不丢 ───────────────────────────────────────
{
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-edge-js-'));
  const store = new JsonStore(dir, 'state.json', { delay: 30 });
  store.save(() => ({ a: 1 }));
  store.save(() => ({ a: 1, b: 2 }));
  await new Promise((r) => setTimeout(r, 150));
  const got = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  report(
    'JsonStore 同一节流窗口内以最后一次 save 的产出为准',
    '包含 a:1 与 b:2',
    JSON.stringify(got),
    got.a === 1 && got.b === 2,
  );
  store.dispose();
  fs.rmSync(dir, { recursive: true, force: true });

  const uDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-edge-usage-'));
  const file = path.join(uDir, 'usage.json');
  const a = new UsageStore({ file });
  a.record({ key: 'group:X', usage: { prompt_tokens: 100, completion_tokens: 20 } });
  a.save();
  const b = new UsageStore({ file });
  report(
    'UsageStore 重启后账本还在',
    '输入 100 / 输出 20',
    `输入 ${b.session('group:X').输入} / 输出 ${b.session('group:X').输出}`,
    b.session('group:X').输入 === 100 && b.session('group:X').输出 === 20,
  );
  fs.rmSync(uDir, { recursive: true, force: true });
}

// ── 9. 错误码解析：`code` 与 `err_code` 两套字段都要认 ─────────────
/**
 * 真机踩过：上传语音报 `11001 不支持的调用`，日志里能看到手写的 `code=`，
 * 但官方文档写的是 `err_code`，如果只读 `code`，换成官方错误体就会读成
 * undefined、提示退化成 HTTP 状态码。两种形状都测，避免以后再犯。
 */
{
  const { pickErrorBody } = await import(srcUrl('lib/qq-api.js'));
  const a = pickErrorBody({ code: 11001, message: '不支持的调用', err_code: 40011002 });
  report(
    '网关错误体：code 与 err_code 都取到',
    '11001 / 40011002 / 不支持的调用',
    `${a.code} / ${a.errCode} / ${a.message}`,
    a.code === 11001 && a.errCode === 40011002 && a.message === '不支持的调用',
  );
  const b = pickErrorBody({ err_code: 22001, message: '参数错误', trace_id: 'T-1' });
  report(
    '官方错误体只有 err_code 时也取到码与链路号',
    '22001 / T-1',
    `${b.code} / ${b.traceId}`,
    b.code === 22001 && b.traceId === 'T-1',
  );
  const c = pickErrorBody({ msg: '参数不对', errCode: 40054005 });
  report(
    'msg / errCode 变体也认',
    '参数不对 / 40054005',
    `${c.message} / ${c.code}`,
    c.message === '参数不对' && c.code === 40054005,
  );
  const d = pickErrorBody(null);
  report('空响应体不炸', 'undefined', String(d.code), d.code === undefined && d.message === undefined);
}

const failed = results.filter((r) => !r.pass);
console.log(`\n共 ${results.length} 项，${failed.length} 项不符合预期`);
process.exit(failed.length ? 1 : 0);
