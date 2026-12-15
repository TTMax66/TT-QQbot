/**
 * 一键跑全部自检脚本。
 *
 * 每个脚本都是独立进程：任一非零退出就记下来，全部跑完再汇总，
 * 这样一次就能看到"哪几个挂了"，不用一个个手动跑。
 *
 *   node tools/check.mjs            # 全部
 *   node tools/check.mjs e2e smoke  # 只跑其中几个
 */
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const DIR = path.dirname(fileURLToPath(import.meta.url));

/** 顺序有讲究：轻的先跑，重的（e2e 要起临时服务）放最后 */
const ALL = [
  ['smoke', 'smoke.mjs'],
  ['prompt-check', 'prompt-check.mjs'],
  ['voice-check', 'voice-check.mjs'],
  ['anim-check', 'anim-check.mjs'],
  ['emote-check', 'emote-check.mjs'],
  ['tools-check', 'tools-check.mjs'],
  ['parallel-tools', 'parallel-tools.mjs'],
  ['force-tool-check', 'force-tool-check.mjs'],
  ['silent-hint-check', 'silent-hint-check.mjs'],
  ['silent-stop-check', 'silent-stop-check.mjs'],
  ['stop-after-send', 'stop-after-send.mjs'],
  ['at-batch-check', 'at-batch-check.mjs'],
  ['trace-check', 'trace-check.mjs'],
  ['usage-check', 'usage-check.mjs'],
  ['edge-check', 'edge-check.mjs'],
  ['retry-wait-check', 'retry-wait-check.mjs'],
  ['archive-check', 'archive-check.mjs'],
  ['summary-check', 'summary-check.mjs'],
  ['summary-extreme-check', 'summary-extreme-check.mjs'],
  ['rotate-seal-check', 'rotate-seal-check.mjs'],
  ['rotate-seal-extreme', 'rotate-seal-extreme.mjs'],
  ['bugfix-check', 'bugfix-check.mjs'],
  ['restart-check', 'restart-check.mjs'],
  ['admin-check', 'admin-check.mjs'],
  ['page-check', 'page-check.mjs'],
  ['web-ui-check', 'web-ui-check.mjs'],
  ['web-check', 'web-check.mjs'],
  ['classic-check', 'classic-check.mjs'],
  ['portable-check', 'portable-check.mjs'],
  ['plugin-check', 'plugin-check.mjs'],
  ['tts-check', 'tts-check.mjs'],
  ['freeze-check', 'freeze-check.mjs'],
  ['e2e', 'e2e.mjs'],
];

const want = process.argv.slice(2);
const todo = want.length ? ALL.filter(([name]) => want.includes(name)) : ALL;
if (!todo.length) {
  console.error(`没有匹配的脚本。可选：${ALL.map(([n]) => n).join(' / ')}`);
  process.exit(2);
}

const failed = [];
for (const [name, file] of todo) {
  console.log(`\n━━━ ${name} ━━━`);
  const started = Date.now();
  const r = spawnSync(process.execPath, [path.join(DIR, file)], {
    stdio: 'inherit',
    env: { ...process.env, NO_COLOR: '1' },
  });
  const ms = Date.now() - started;
  if (r.status === 0) {
    console.log(`  ✓ ${name} 通过（${ms}ms）`);
  } else {
    console.log(`  ✗ ${name} 失败（exit ${r.status ?? 'signal'}，${ms}ms）`);
    failed.push(name);
  }
}

console.log(`\n${failed.length ? '✗ 失败：' + failed.join(', ') : '✓ 全部通过'}`);
process.exit(failed.length ? 1 : 0);
