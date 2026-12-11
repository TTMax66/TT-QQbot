#!/usr/bin/env node
/**
 * 入口：起引擎 + 起网页后台。
 *
 * 用法：
 *   node src/main.mjs                 # 正常启动
 *   node src/main.mjs --verbose       # 多打点日志
 *   node src/main.mjs --no-console    # 只跑机器人，不开网页后台
 *   node src/main.mjs --check         # 只检查配置和依赖，不连 QQ（排查用）
 *
 * Windows 双击 `start.bat`、Linux/macOS 跑 `./start.sh` 即可。
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

import { loadConfig, saveConfig, normalize, deepMerge, APP_ROOT, resolveDirs } from './config.mjs';
import { Engine } from './engine.mjs';
import { startConsole } from './web/server.mjs';

const argv = process.argv.slice(2);
const has = (flag) => argv.includes(flag);

const verbose = has('--verbose') || has('-v');
const noConsole = has('--no-console');
const checkOnly = has('--check');

const t0 = Date.now();
const pad = (n) => String(n).padStart(2, '0');
function stamp() {
  const d = new Date();
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/**
 * 日志落盘改成"攒一会儿再写一次"。
 *
 * 以前每打一行都要 `resolveDirs()` + `mkdirSync()` + `appendFileSync()`，
 * 一次同步 IO；模型跑一轮能打几十行，全卡在主线程上（`/api/status`
 * 都跟着变慢）。现在只把行推进缓冲，200ms 后一次性 append。
 * 进程退出时 `flushLog()` 兜底，`--verbose` 下也一样落盘。
 */
let logDir = '';
let logBuf = [];
let logTimer = null;

function flushLog() {
  if (logTimer) {
    clearTimeout(logTimer);
    logTimer = null;
  }
  if (!logBuf.length) return;
  const chunk = logBuf.join('');
  logBuf = [];
  try {
    if (!logDir) return;
    fs.mkdirSync(logDir, { recursive: true });
    fs.appendFileSync(path.join(logDir, 'app.log'), chunk, 'utf8');
  } catch {
    /* 日志写不进去也不能让主流程挂 */
  }
}

function log(msg) {
  const line = `[${stamp()}] ${msg}`;
  if (verbose) console.log(line);
  else if (!/^\[debug\]/.test(msg)) console.log(line);
  try {
    if (!logDir) logDir = resolveDirs(state?.config ?? { storageDir: '', paths: {} }).logs;
    logBuf.push(`${line}\n`);
    // 缓冲太长（或日志目录还没定下来）就立刻写，免得内存里堆着
    if (logBuf.length > 200) flushLog();
    else if (!logTimer) logTimer = setTimeout(flushLog, 200).unref?.() ?? null;
  } catch {
    /* 同上 */
  }
}

const state = { config: null, engine: null, console: null };

function checkNode() {
  const major = Number(process.versions.node.split('.')[0]);
  if (major < 20) {
    console.error(`\n需要 Node.js 20 或更高版本（当前 ${process.version}）。`);
    console.error('去 https://nodejs.org/ 装一个 LTS 版，然后重开这个窗口。\n');
    return false;
  }
  return true;
}

/**
 * 扫一眼插件目录（不 import，纯看文件）：启动信息里报个数量，
 * 用户就知道"我放进去的文件夹到底被没被认出来"。
 */
function scanPlugins() {
  const dir = path.join(APP_ROOT, 'plugins');
  const ENTRY = ['plugin.mjs', 'index.mjs', 'plugin.js', 'index.js'];
  const names = [];
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return names;
  }
  for (const e of entries) {
    if (e.name.startsWith('.') || e.name.startsWith('_') || e.name === 'node_modules') continue;
    if (e.isDirectory()) {
      if (ENTRY.some((n) => fs.existsSync(path.join(dir, e.name, n)))) names.push(e.name);
    } else if (/\.(mjs|js)$/.test(e.name) && !ENTRY.includes(e.name)) {
      // 单文件插件：plugins/ 根下随便一个 xxx.mjs / xxx.js
      names.push(e.name.replace(/\.(mjs|js)$/, ''));
    }
  }
  return names;
}

function checkConfig(c) {
  const problems = [];
  if (!c.appId) problems.push('没填 AppID（QQ 开放平台 → 你的机器人 → 开发设置）');
  if (!c.appSecret) problems.push('没填 AppSecret');
  if (!c.model.baseUrl) problems.push('没填模型 Base URL');
  if (!c.model.model) problems.push('没填模型名');
  if (!c.model.apiKey) problems.push('没填模型 API Key');
  return problems;
}

async function main() {
  if (!checkNode()) process.exit(1);

  console.log('');
  /**
   * 横幅**不写死名字和人设**：昵称、人设都能在后台改，控制台不该跟着叫某个名字。
   * 有昵称就把它当运行信息打出来（改名字后一看就知道现在配的是谁）。
   */
  console.log('  QQ 机器人（独立版）');
  console.log('  ─────────────────────────────');

  const loaded = loadConfig();
  state.config = loaded.config;
  console.log(`  配置文件：${loaded.file}`);

  const dirs = resolveDirs(state.config);
  console.log(`  数据目录：${dirs.root}`);
  // 昵称是**配置**，不是程序的一部分：打出来方便确认当前配的是哪个号、哪个名字
  if (state.config.botName) console.log(`  当前昵称：${state.config.botName}`);

  const plugins = scanPlugins();
  if (plugins.length) console.log(`  插件：${plugins.length} 个（${plugins.join('、')}）`);
  else console.log('  插件：没有（往 plugins/ 里放个文件夹就能加功能，见 plugins/plugins.md）');

  const problems = checkConfig(state.config);
  if (problems.length) {
    console.log('');
    console.log('  ⚠ 还差这些没配：');
    for (const p of problems) console.log(`     · ${p}`);
    console.log('');
    console.log(`  打开后台填：http://${state.config.console.host}:${state.config.console.port}/`);
    console.log('');
  }

  if (checkOnly) {
    console.log('');
    console.log(`  检查完毕（${Date.now() - t0}ms）。配置没问题就可以直接启动。`);
    return;
  }

  const engine = new Engine({
    config: state.config,
    log,
    /**
     * 命令（`#调用追踪` / `#调用详情`）要能改开关并落盘。
     *
     * 顺序问题：引擎比后台先建，而 `saveConfig` 是由 `startConsole` 注入的，
     * 所以这里给一个**延迟解引用**的包装：后台起来后 `state.saveConfig` 才有值，
     * 在此之前（理论上不会有人发命令）就只抛一句没人看的错。
     */
    saveConfig: (patch) => {
      if (typeof state.saveConfig !== 'function') throw new Error('后台还没起来，暂时改不了配置');
      return state.saveConfig(patch);
    },
  });
  state.engine = engine;

  /**
   * 改配置并落盘、同步给运行中的引擎。后台和群内命令走**同一条**路径。
   *
   * 引擎比后台先建：构造函数里拿到的 `saveConfig` 是个延迟解引用，
   * 后台起来、这个函数赋值给 `state.saveConfig` 之后才真正可用。
   */
  const saveConfigAndApply = (patch) => {
    const merged = normalize(deepMerge(state.config, patch ?? {}));
    saveConfig(merged);
    state.config = merged;
    engine.applyConfig(merged);
    return merged;
  };
  state.saveConfig = saveConfigAndApply;

  // —— 网页后台先起来，这样即使 QQ 连不上也能进去看 ——
  if (!noConsole) {
    try {
      state.console = await startConsole({
        config: state.config,
        engine,
        log,
        saveConfig: saveConfigAndApply,
        /**
         * 自重启：**先把引擎停干净再拉起新进程**。
         *
         * 以前直接 `spawn` + `process.exit(0)`：旧进程的 QQ 网关 WebSocket
         * 与定时器都还挂着就退出了，新进程立刻用同一套 appId 建连，两个连接
         * 抢同一个事件推送——表现是"重启后偶尔收不到消息 / 发重复消息"。
         * `engine.stop()` 会 destroyAndWait 网关、清掉全部定时器。
         */
        onRestart: async () => {
          log('后台请求重启进程');
          try {
            await engine.stop();
          } catch (err) {
            log(`停止引擎时出错（继续重启）：${err?.message ?? err}`);
          }
          restartSelf();
        },
      });
      if (state.config.console.open !== false && process.stdout.isTTY) {
        openBrowser(state.console.url);
      }
    } catch (err) {
      log(`网页后台没起来（${err?.message ?? err}），机器人照常跑`);
    }
  }

  // —— 起引擎 ——
  try {
    await engine.start();
  } catch (err) {
    log(`启动失败：${err?.stack ?? err}`);
    console.log('');
    console.log('  启动失败。常见原因：');
    console.log('   · AppID / AppSecret 填错 → 返回 10004 或 100016');
    console.log('   · 网络连不上 api.sgroup.qq.com / bots.qq.com');
    console.log('   · 同一个 AppID 已经在别处登录（会被顶下线）');
    console.log('');
  }

  const where = state.console?.url || `http://${state.config.console.host}:${state.config.console.port}/`;
  console.log('');
  console.log(`  后台地址：${where}`);
  console.log('  按 Ctrl+C 退出');
  console.log('');

  // —— 退出 ——
  let closing = false;
  const shutdown = async (sig) => {
    if (closing) return;
    closing = true;
    console.log(`\n收到 ${sig}，正在退出…`);
    try {
      await engine.stop();
    } catch {
      /* 忽略 */
    }
    try {
      await state.console?.close?.();
    } catch {
      /* 忽略 */
    }
    flushLog();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('exit', () => flushLog());

  // 未捕获异常不能让进程直接死掉（QQ 长连接一断就全停）
  process.on('unhandledRejection', (err) => {
    log(`未处理的 Promise 拒绝：${err?.stack ?? err}`);
  });
  process.on('uncaughtException', (err) => {
    log(`未捕获异常：${err?.stack ?? err}`);
  });
}

function restartSelf() {
  /**
   * 从 `start.bat` / `start.sh` 启动时，**交给启动脚本重来**，不要自己 spawn。
   *
   * 以前 detach 一个新进程、老进程 exit(0)：Windows 上启动脚本会接着走到
   * `pause`，用户按任意键关掉窗口，连带把还挂在同一个控制台上的新进程一起
   * 杀掉——表现就是"点重启，程序退出了"。现在退出码 75 是给启动脚本的暗号
   * （和 npm 的 ENOENT 约定类似），脚本看到 75 就在同一窗口里重新跑 node，
   * 窗口不关、日志不断、端口也已经释放干净。
   */
  if (process.env.QQBOT_LAUNCHER === '1') {
    log('重启进程（交给启动脚本重新拉起）');
    process.exit(75);
  }
  // 直接 `node src/main.mjs` 跑（没有启动脚本）时才自己拉新进程。
  const child = spawn(process.execPath, [path.join(APP_ROOT, 'src', 'main.mjs'), ...argv], {
    detached: true,
    stdio: 'inherit',
    cwd: APP_ROOT,
  });
  child.unref();
  process.exit(0);
}

function openBrowser(url) {
  try {
    const cmd =
      process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
    const p = spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore' });
    p.on('error', () => {});
    p.unref();
  } catch {
    /* 打不开浏览器不是错误 */
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
