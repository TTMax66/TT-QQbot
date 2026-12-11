/**
 * 落盘小工具：原子写 + 合并写节流 + 简单 JSON 存储。
 *
 * 为什么不用数据库：这套东西的写入频率跟着聊天走（每题一条记忆、每条消息一行记录），
 * 真上 SQLite 反而要处理 WAL/锁/迁移。用「内存是真相 + 节流落盘 + 原子 rename」就够了，
 * 一个进程独写一个目录，崩了最多丢最后几秒。
 */

import fs from 'node:fs';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

/** 原子写：先写 .tmp 再 rename，避免半份文件。 */
export function writeJsonAtomic(file, value) {
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2));
  fs.renameSync(tmp, file);
}

export function readJson(file, fallback = null) {
  try {
    const text = fs.readFileSync(file, 'utf8');
    if (!text.trim()) return fallback;
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

/**
 * 带节流的 JSON 存储。
 *
 * `save()` 只标脏并排一次 flush（默认 800ms），避免"每条消息都同步写盘"。
 * `flush()` 立即落盘（进程退出、插件 dispose、用户点保存时用）。
 */
export class JsonStore {
  #timer = null;
  #dirty = false;
  #disposed = false;

  constructor(dir, name, { delay = 800, log = () => {} } = {}) {
    this.dir = dir;
    this.file = dir ? path.join(dir, name) : '';
    this.delay = delay;
    this.log = log;
    this.enabled = Boolean(dir);
    if (this.enabled) {
      try {
        fs.mkdirSync(path.dirname(this.file), { recursive: true });
      } catch (err) {
        this.log(`创建目录失败 ${path.dirname(this.file)}：${err?.message ?? err}`);
        this.enabled = false;
      }
    }
  }

  read(fallback = null) {
    if (!this.enabled) return fallback;
    return readJson(this.file, fallback);
  }

  /** 标脏；真正的写在 delay 之后（同一窗口内多次调用只写一次）。 */
  save(produce) {
    if (!this.enabled) return;
    this.pending = produce;
    this.#dirty = true;
    if (this.#timer || this.#disposed) return;
    this.#timer = setTimeout(() => {
      this.#timer = null;
      this.flush();
    }, this.delay);
    this.#timer.unref?.();
  }

  flush() {
    if (!this.enabled || !this.#dirty) return;
    this.#dirty = false;
    try {
      const value = typeof this.pending === 'function' ? this.pending() : this.pending;
      if (value !== undefined) writeJsonAtomic(this.file, value);
    } catch (err) {
      this.log(`落盘失败 ${this.file}：${err?.message ?? err}`);
    }
  }

  dispose() {
    this.flush();
    this.#disposed = true;
    if (this.#timer) {
      clearTimeout(this.#timer);
      this.#timer = null;
    }
  }
}

/** DSH 的数据根目录（跟 profile 放一起，不会被误删）。 */
/**
 * 插件自带的 data 目录：`<插件根>/data`。
 *
 * 为什么默认放这里：**跟着插件走**。整个插件目录拷走、打包、换机器，数据一起搬，
 * 不会散落在用户主目录里找不到。云端部署时这个目录可能只读，那时会自动退回下面的 fallback。
 */
export function pluginDataDir() {
  try {
    return path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'data');
  } catch {
    return '';
  }
}

/**
 * 插件目录不可写时的退路：`$DSH_HOME/qq-channel` 或 `~/.dsh/qq-channel`。
 *
 * 这两个位置是宿主的常规数据区，容器里一般也是可写的挂载点。
 */
export function fallbackDataDir() {
  const env = process.env;
  if (env.DSH_HOME) return path.join(env.DSH_HOME, 'qq-channel');
  const home = env.USERPROFILE || env.HOME || os.homedir();
  return path.join(home, '.dsh', 'qq-channel');
}

/** 文件名安全化（openid 里有 '-' 和 '_'，但别的地方可能带别的字符）。 */
export function safeName(raw) {
  return String(raw ?? '')
    .replace(/[^A-Za-z0-9._-]/g, '_')
    .slice(0, 120) || 'unknown';
}
