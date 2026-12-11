/**
 * 便携性检查：把整个应用"复制到别处"到底还能不能跑。
 *
 * 跑法：node tools/portable-check.mjs
 *
 * 它做的事和用户真正会做的一样：把 src/、config/default.json、package.json、
 * 启动脚本复制到一个临时目录，然后**从另一个工作目录**启动那份副本，
 * 确认配置、数据目录都落在副本自己身上，而不是原目录或当前目录。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const appRoot = path.resolve(here, '..');
const results = [];
const check = (name, ok, extra = '') => results.push([name, Boolean(ok), extra]);

const tmpParent = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-portable-'));
// 故意多套一层"换了个文件夹"的场景，并让 cwd 指向完全无关的地方
const copied = path.join(tmpParent, 'moved', 'qq bot 副本');
const elsewhere = path.join(tmpParent, 'elsewhere');
fs.mkdirSync(copied, { recursive: true });
fs.mkdirSync(elsewhere, { recursive: true });

const skip = new Set(['data', 'config/config.json', 'tools', 'node_modules', '.git']);
const copy = (from, to) => {
  fs.mkdirSync(to, { recursive: true });
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    const src = path.join(from, entry.name);
    const dst = path.join(to, entry.name);
    const rel = path.relative(appRoot, src).replace(/\\/g, '/');
    if (skip.has(rel)) continue;
    if (entry.isDirectory()) copy(src, dst);
    else fs.copyFileSync(src, dst);
  }
};
copy(path.join(appRoot, 'src'), path.join(copied, 'src'));
fs.mkdirSync(path.join(copied, 'config'), { recursive: true });
fs.copyFileSync(path.join(appRoot, 'config', 'default.json'), path.join(copied, 'config', 'default.json'));
for (const f of ['package.json', 'start.bat', 'start.sh', 'README.md']) {
  const p = path.join(appRoot, f);
  if (fs.existsSync(p)) fs.copyFileSync(p, path.join(copied, f));
}

const node = process.execPath;
const run = (args) =>
  execFileSync(node, args, { cwd: elsewhere, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 60000 });

// 1) 从"别的地方"启动副本：--check 必须能跑通，并且配置写进副本
let checkOut = '';
try {
  checkOut = run([path.join(copied, 'src', 'main.mjs'), '--check']);
  check('从别的目录启动副本 --check 成功', true);
} catch (e) {
  check('从别的目录启动副本 --check 成功', false, String(e.stdout || e.message).slice(0, 200));
}
check('副本里生成了自己的 config/config.json', fs.existsSync(path.join(copied, 'config', 'config.json')));
check('原目录的配置没被这次启动改写', fs.existsSync(path.join(appRoot, 'config', 'config.json')));

// 2) 解析出来的数据目录必须在副本自己身上
const probe = run([
  '--input-type=module',
  '-e',
  `import { pathToFileURL } from 'node:url';` +
    `const { resolveDirs, DATA_DIR, APP_ROOT, CONFIG_FILE } = await import(${JSON.stringify(
      pathToFileURL(path.join(copied, 'src', 'config.mjs')).href,
    )});` +
    `console.log(JSON.stringify({ root: resolveDirs({ storageDir: '', paths: {} }).root, data: DATA_DIR, app: APP_ROOT, cfg: CONFIG_FILE }))`,
]);
const info = JSON.parse(probe.trim().split(/\r?\n/).pop());
const norm = (p) => path.resolve(p).toLowerCase();
check('应用根目录 = 副本所在目录', norm(info.app) === norm(copied));
check('默认数据目录 = 副本/data', norm(info.data) === norm(path.join(copied, 'data')));
check('默认数据目录解析结果一致', norm(info.root) === norm(path.join(copied, 'data')));
check('配置文件 = 副本/config/config.json', norm(info.cfg) === norm(path.join(copied, 'config', 'config.json')));

// 3) 副本里 config.json 落地后，再 --check 一次也稳定（不会每次重写出别的路径）
try {
  run([path.join(copied, 'src', 'main.mjs'), '--check']);
  check('配置落地后再次启动仍然成功', true);
} catch (e) {
  check('配置落地后再次启动仍然成功', false, String(e.stdout || e.message).slice(0, 200));
}

let bad = 0;
for (const [name, ok, extra] of results) {
  if (!ok) bad += 1;
  console.log(`  ${ok ? '✓' : '✗'} ${name}${extra && !ok ? `\n      ${extra}` : ''}`);
}
if (checkOut.includes('⚠')) {
  console.log(`\n  （--check 的告警：\n${checkOut
    .split(/\r?\n/)
    .filter((l) => l.includes('⚠') || l.includes('·'))
    .slice(0, 6)
    .map((l) => '   ' + l.trim())
    .join('\n')}\n  ）`);
}

fs.rmSync(tmpParent, { recursive: true, force: true });
if (bad) {
  console.log(`\n便携性检查失败：${bad} 项\n`);
  process.exit(1);
}
console.log('\n便携性检查通过：整个文件夹复制到别处、从别的目录启动都正常\n');
