/**
 * 打发布包：把整个应用压成 `qqbot.zip`（解压即用的那种）。
 *
 * 跑法：node tools/pack.mjs [输出路径]
 *
 * 为什么要有这个脚本：发布包是手工在文件管理器里"选中压缩"出来的，
 * 漏了 `src/usage.mjs`、`src/balance.mjs` 这类新文件都看不出来 —— 解压的人
 * 一启动就是 `Cannot find module`。这里把「该带哪些文件」写成代码，
 * 并且**重新生成 config/config.json**（凭据留空、其余与当前设置一致），
 * 免得把用户自己的 appId / apiKey 打进包里发出去。
 *
 * 不带进去的：data/ 下的运行数据（只建空目录）、node/ 和 bin/（体积大、
 * 用 安装依赖/依赖安装.bat 现装）、tools/ 里的临时产物。`plugins/`（含自带的语音插件
 * 和 plugins.md）和 `安装依赖/` 都要带上，否则解压出来既没有语音、也没有插件说明、
 * 也没有依赖安装器。
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { loadConfig } from '../src/config.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.resolve(process.argv[2] || path.join(root, 'qqbot.zip'));

const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'qb-pack-'));
const app = path.join(stage, 'qqbot');
fs.mkdirSync(app, { recursive: true });

const copyTree = (from, to) => {
  fs.mkdirSync(to, { recursive: true });
  for (const e of fs.readdirSync(from, { withFileTypes: true })) {
    const s = path.join(from, e.name);
    const d = path.join(to, e.name);
    if (e.isDirectory()) copyTree(s, d);
    else fs.copyFileSync(s, d);
  }
};

// plugins 是"拖进去就能用"的那一层，plugins.md 是 README 里链过去的说明；
// 安装依赖/ 是装 Node / ffmpeg（以及将来插件依赖）的脚本，三样都得带
for (const dir of ['src', 'tools', 'plugins', '安装依赖']) {
  copyTree(path.join(root, dir), path.join(app, dir));
}
for (const f of ['package.json', 'README.md', 'start.bat', 'start.sh']) {
  const p = path.join(root, f);
  if (fs.existsSync(p)) fs.copyFileSync(p, path.join(app, f));
}

/**
 * 出厂配置 = 当前设置，但凭据清空。
 *
 * 用户要求"以插件配置里的数据实际值作为默认设置" —— 所以人设、提示词、
 * 各种行为参数都照搬现在这份；只有 appId / appSecret / apiKey 属于个人的东西，
 * 打给别人之前必须抹掉（否则别人解压就带着你的号跑）。
 */
fs.mkdirSync(path.join(app, 'config'), { recursive: true });
fs.copyFileSync(path.join(root, 'config', 'default.json'), path.join(app, 'config', 'default.json'));
const { config } = loadConfig({ configFile: path.join(stage, 'seed.json') });
config.appId = '';
config.appSecret = '';
if (config.model) config.model.apiKey = '';
if (config.model?.vision) config.model.vision.apiKey = '';
fs.writeFileSync(path.join(app, 'config', 'config.json'), JSON.stringify(config, null, 2), 'utf8');
fs.rmSync(path.join(stage, 'seed.json'), { force: true });

// 空的数据目录：解压后开箱就能跑，不用等它自己建
for (const d of ['logs', 'media', 'memes', 'summary-history', 'trace', 'vision', 'workspace']) {
  fs.mkdirSync(path.join(app, 'data', d), { recursive: true });
}

fs.rmSync(out, { force: true });
/**
 * 自己写 zip，**不要**用 bsdtar / Compress-Archive。
 *
 * - `Compress-Archive`（PowerShell 5.1）用反斜杠分隔路径（`config\config.json`），
 *   违反 ZIP 规范，Linux 的 unzip 会把整串当成一个文件名。
 * - `bsdtar` 走正斜杠，但**不设 UTF-8 标志位**（general purpose bit 11）：文件名是
 *   UTF-8 字节却按本地代码页声明，`安装依赖/依赖安装.bat` 到了别的系统会解成乱码
 *   （实测 Python zipfile 读出来是 `░▓╫░╥└└╡`）。`plugins.md` 当初躲进英文名就是为了这个。
 * - 这里用 Node 内置 `zlib` 直接写：正斜杠 + 显式 UTF-8（bit 11）+ CRC32，
 *   三种系统解出来文件名都原样。零第三方依赖，`node tools/pack.mjs` 照旧一条命令。
 */
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[i] = c;
  }
  return t;
})();
const crc32 = (buf) => {
  let c = -1;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ -1) >>> 0;
};
const dosTime = (date) => ({
  time: ((date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2)) & 0xffff,
  date: (((date.getFullYear() - 1980) << 9) | ((date.getMonth() + 1) << 5) | date.getDate()) & 0xffff,
});

const zipEntries = [];
const addZipEntry = (diskPath, name) => {
  const stat = fs.statSync(diskPath);
  const isDir = stat.isDirectory();
  const data = isDir ? Buffer.alloc(0) : fs.readFileSync(diskPath);
  const deflated = isDir ? data : zlib.deflateRawSync(data, { level: 9 });
  const useDeflate = !isDir && deflated.length < data.length;
  const body = useDeflate ? deflated : data;
  const t = dosTime(stat.mtime);
  const utf8 = /[^\x20-\x7e]/.test(name);
  zipEntries.push({
    name: isDir ? `${name}/` : name,
    flags: utf8 ? 0x800 : 0,
    method: useDeflate ? 8 : 0,
    time: t.time,
    date: t.date,
    crc: crc32(data),
    csize: body.length,
    usize: data.length,
    body,
    extAttr: isDir ? ((0o40755 << 16) | 0x10) >>> 0 : (0o100644 << 16) >>> 0,
  });
};
const collectZip = (dir, rel = '') => {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, e.name);
    const r = rel ? `${rel}/${e.name}` : e.name;
    if (e.isDirectory()) {
      addZipEntry(abs, r);
      collectZip(abs, r);
    } else {
      addZipEntry(abs, r);
    }
  }
};
collectZip(stage);

const localParts = [];
const centralParts = [];
let offset = 0;
for (const e of zipEntries) {
  const nameBuf = Buffer.from(e.name, 'utf8');
  const local = Buffer.alloc(30);
  local.writeUInt32LE(0x04034b50, 0);
  local.writeUInt16LE(20, 4); // version needed
  local.writeUInt16LE(e.flags, 6);
  local.writeUInt16LE(e.method, 8);
  local.writeUInt16LE(e.time, 10);
  local.writeUInt16LE(e.date, 12);
  local.writeUInt32LE(e.crc, 14);
  local.writeUInt32LE(e.csize, 18);
  local.writeUInt32LE(e.usize, 22);
  local.writeUInt16LE(nameBuf.length, 26);
  local.writeUInt16LE(0, 28);
  localParts.push(local, nameBuf, e.body);

  const cd = Buffer.alloc(46);
  cd.writeUInt32LE(0x02014b50, 0);
  cd.writeUInt16LE(0x031e, 4); // made by: unix + 3.0
  cd.writeUInt16LE(20, 6);
  cd.writeUInt16LE(e.flags, 8);
  cd.writeUInt16LE(e.method, 10);
  cd.writeUInt16LE(e.time, 12);
  cd.writeUInt16LE(e.date, 14);
  cd.writeUInt32LE(e.crc, 16);
  cd.writeUInt32LE(e.csize, 20);
  cd.writeUInt32LE(e.usize, 24);
  cd.writeUInt16LE(nameBuf.length, 28);
  cd.writeUInt16LE(0, 30); // extra len
  cd.writeUInt16LE(0, 32); // comment len
  cd.writeUInt16LE(0, 34); // disk
  cd.writeUInt16LE(0, 36); // internal attrs
  cd.writeUInt32LE(e.extAttr, 38);
  cd.writeUInt32LE(offset, 42);
  centralParts.push(cd, nameBuf);

  offset += local.length + nameBuf.length + e.body.length;
}
const cdBuf = Buffer.concat(centralParts);
const eocd = Buffer.alloc(22);
eocd.writeUInt32LE(0x06054b50, 0);
eocd.writeUInt16LE(0, 4);
eocd.writeUInt16LE(0, 6);
eocd.writeUInt16LE(zipEntries.length, 8);
eocd.writeUInt16LE(zipEntries.length, 10);
eocd.writeUInt32LE(cdBuf.length, 12);
eocd.writeUInt32LE(offset, 16);
eocd.writeUInt16LE(0, 20);
fs.writeFileSync(out, Buffer.concat([...localParts, cdBuf, eocd]));
if (!fs.existsSync(out)) {
  fs.rmSync(stage, { recursive: true, force: true });
  console.error(`\n打包失败：tar 报告成功，但 ${out} 不存在。`);
  process.exit(1);
}
fs.rmSync(stage, { recursive: true, force: true });
console.log(`已打包：${out}（${(fs.statSync(out).size / 1024).toFixed(0)}KB）`);
