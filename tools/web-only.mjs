/**
 * 只开网页后台、不连 QQ，用来肉眼检查页面渲染。
 * 跑法：node tools/web-only.mjs [端口] [--defaults]
 *
 * `--defaults`：用**出厂设置**起服务，而不是用户正在用的 `config/config.json`。
 * 自检脚本必须带这个 —— 否则「开关默认是关」这类断言实际测的是
 * 用户自己改过的值，在别人机器上（或用户手动开过之后）就会莫名其妙红。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadConfig, normalize, deepMerge } from '../src/config.mjs';
import { Engine } from '../src/engine.mjs';
import { startConsole } from '../src/web/server.mjs';

const port = Number(process.argv[2]) || 7791;
const useDefaults = process.argv.includes('--defaults');
const loaded = useDefaults
  ? loadConfig({ configFile: path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'qb-defaults-')), 'config.json') })
  : loadConfig();
const config = normalize(
  deepMerge(loaded.config, {
    enabled: false,
    console: { enabled: true, port, open: false, token: '' },
  }),
);

const log = (m) => console.log('  ' + m);
const engine = new Engine({ config, log });
const con = await startConsole({ config, engine, log, saveConfig: () => ({}) });

console.log(`\n后台已启动：${con.url}`);
console.log('这个实例不连 QQ，只看页面。Ctrl+C 退出。\n');
