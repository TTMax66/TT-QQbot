/**
 * 重启自检（用户 m06298）。
 *
 * 现象：网页点「重启进程」→ 窗口「Process exited with code 0 / Press any key」→ 退出。
 * 原因：主程序 detach 一个新进程后老进程 exit(0)，启动脚本接着 pause，用户按任意键
 * 关窗口，挂在同一个控制台上的新进程一起被杀。
 *
 * 现在的约定：有启动脚本时（QQBOT_LAUNCHER=1）主程序 exit(75)，脚本看到 75 在
 * **同一个窗口**里重新跑；没有脚本时才自己 spawn。这里用一个假 node 把 start.sh
 * 的循环真跑一遍：第一次 exit 75，第二次 exit 0，断言脚本确实拉起了两次、且
 * 每次都带 QQBOT_LAUNCHER=1。
 *
 *   node tools/restart-check.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

let bad = 0;
let checks = 0;
const report = (ok, label, note) => {
  checks += 1;
  if (!ok) bad += 1;
  console.log(`${ok ? '✓' : '✗'} ${label}${note ? ` → ${note}` : ''}`);
};

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mainSrc = fs.readFileSync(path.join(root, 'src', 'main.mjs'), 'utf8');
const sh = fs.readFileSync(path.join(root, 'start.sh'), 'utf8');
const bat = fs.readFileSync(path.join(root, 'start.bat'), 'utf8');

report(mainSrc.includes("process.env.QQBOT_LAUNCHER === '1'"), 'main.mjs：启动脚本模式下走 exit 75');
report(/process\.exit\(75\)/.test(mainSrc), 'main.mjs：重启用 exit 75（不是 exit 0）');
report(sh.includes('QQBOT_LAUNCHER=1') && sh.includes('-eq 75'), 'start.sh：导出标记并识别 exit 75');
report(bat.includes('QQBOT_LAUNCHER=1') && bat.includes('=="75"'), 'start.bat：导出标记并识别 exit 75');

/** 真跑一遍 start.sh（假 node 第一次 75、第二次 0）。 */
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qqbot-restart-'));
const fakeBin = path.join(tmp, 'bin');
fs.mkdirSync(fakeBin, { recursive: true });
const state = path.join(tmp, 'state.txt');
const fake = path.join(fakeBin, 'node');
fs.writeFileSync(
  fake,
  [
    '#!/usr/bin/env bash',
    'case "$1" in',
    '  -v) echo v20.11.0; exit 0;;',
    "  -p) echo 20; exit 0;;",
    'esac',
    'echo "run launcher=${QQBOT_LAUNCHER:-none}" >> "$FAKE_STATE"',
    'n=$(grep -c "run launcher" "$FAKE_STATE")',
    '[ "$n" -eq 1 ] && exit 75',
    'exit 0',
    '',
  ].join('\n'),
);
fs.chmodSync(fake, 0o755);

const sep = process.platform === 'win32' ? ';' : ':';
const env = { ...process.env, PATH: `${fakeBin}${sep}${process.env.PATH ?? ''}`, FAKE_STATE: state };
const r = spawnSync('bash', [path.join(root, 'start.sh')], { cwd: root, env, encoding: 'utf8', timeout: 30_000 });
const runs = fs.existsSync(state) ? fs.readFileSync(state, 'utf8').trim().split('\n').filter(Boolean) : [];
report(r.status === 0, 'start.sh 在两次运行后正常退出', String(r.status ?? r.error?.message));
report(runs.length === 2, 'start.sh 看到 exit 75 后重新拉起了一次（共 2 次）', runs.join(' / '));
report(runs.every((l) => l.includes('launcher=1')), '每次拉起都带 QQBOT_LAUNCHER=1', runs.join(' / '));
report(!fs.readFileSync(path.join(root, 'start.bat'), 'utf8').includes('\u4e2d'), 'start.bat 仍是纯 ASCII（cmd 按 ANSI 解析）');

console.log(`\n共 ${checks} 项，${bad ? `${bad} 项失败` : '全部通过'}`);
try {
  fs.rmSync(tmp, { recursive: true, force: true });
} catch {}
process.exit(bad ? 1 : 0);
