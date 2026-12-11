/**
 * 新功能（插件）加载器 —— `plugins/` 目录就是"外挂功能"的地盘。
 *
 * 目标很单纯：**把一个文件或文件夹丢进 `plugins/`，它就能用；删掉它，主程序
 * 一点事都没有。**
 *
 * 所以这里的每一条路径都按"插件是坏的/不存在/写错了"设计：
 *
 * 1. 单个插件加载失败只影响它自己：记一条 error 状态，后台能看到，主程序照跑。
 * 2. 插件注册的东西（工具 / 提示词 / 发送类型 / 路由）都带"这是谁注册的"标记，
 *    卸载时按标记整片摘掉，不会留下半截。
 * 3. 插件配置存在 `data/plugins/<id>/config.json`，和主程序的 `config/config.json`
 *    **完全分开**：主程序读配置时不会去碰它，它写坏了也不会污染主程序。
 * 4. 整个 `plugins/` 目录不存在时，`load()` 直接返回，`tools()` 返回空数组 ——
 *    所有调用点都不需要判空，也不需要 try/catch。
 *
 * 另一个容易踩的坑是**工具定义要恒定**。主程序的前缀缓存从第一个 token 开始
 * 比对，`tools` 数组排在最前面，所以插件注册的工具必须按 id 稳定排序（见
 * `tools()`），且不能每轮变来变去。
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

/** 文件夹插件按这个顺序找入口 */
const ENTRY_NAMES = ['plugin.mjs', 'index.mjs', 'plugin.js', 'index.js'];

/** 密钥类字段名：后台显示时脱敏，保存时带 `****` 的值一律当"没改" */
const SECRET_KEY = /(apikey|api_key|secret|token|password|bearer|authorization|credential)/i;

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function readJson(p) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

/** 深合并：对象逐层并进去，数组/标量直接替换 */
function deepMerge(base, over) {
  if (!plain(over)) return plain(base) ? { ...base } : base;
  const out = plain(base) ? { ...base } : {};
  for (const [k, v] of Object.entries(over)) {
    if (plain(v) && plain(out[k])) out[k] = deepMerge(out[k], v);
    else out[k] = v;
  }
  return out;
}

function plain(v) {
  return v && typeof v === 'object' && !Array.isArray(v);
}

function mask(v) {
  const str = String(v ?? '');
  if (!str) return str;
  if (str.length <= 8) return '****';
  return `${str.slice(0, 4)}****${str.slice(-4)}`;
}

/**
 * 把配置里的密钥字段脱敏（后台显示用）。
 *
 * 只认**字段名**，不按 `****` 一刀切 —— 插件配置里的普通文本（比如音色名里
 * 恰好有星号）不该被当成密钥丢掉。
 */
function maskSecrets(obj) {
  if (!plain(obj)) return obj;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    if (SECRET_KEY.test(k) && typeof v === 'string' && v) out[k] = mask(v);
    else if (plain(v)) out[k] = maskSecrets(v);
    else out[k] = v;
  }
  return out;
}

/**
 * 后台保存时把"脱敏占位值"换回旧的真值。
 *
 * 后台编辑框里显示的是 `sk-0****b7`，用户只改了别的字段就点保存 —— 直接覆盖
 * 会把密钥写成一串星号，插件从此连不上。凡是密钥字段且含 `****` 的，一律沿用
 * 上一次的值。
 */
function keepSecrets(next, prev) {
  if (!plain(next)) return next;
  const out = {};
  for (const [k, v] of Object.entries(next)) {
    if (SECRET_KEY.test(k) && typeof v === 'string' && v.includes('****')) {
      out[k] = prev?.[k] ?? '';
      continue;
    }
    if (plain(v)) out[k] = keepSecrets(v, plain(prev?.[k]) ? prev[k] : {});
    else out[k] = v;
  }
  return out;
}

/**
 * 一个插件 = 一个文件夹（`plugin.mjs`）或一个单文件（`xxx.mjs`）。
 */
function entryOf(p) {
  if (!isDir(p)) {
    return /\.(mjs|js|cjs)$/i.test(p) ? p : null;
  }
  for (const name of ENTRY_NAMES) {
    const f = path.join(p, name);
    if (fs.existsSync(f)) return f;
  }
  return null;
}

export class PluginHost {
  /**
   * @param {{appRoot:string, dir:string, dataDir:string, log?:Function, reservedTools?:string[], findFfmpeg?:Function}} opts
   */
  constructor(opts = {}) {
    this.appRoot = opts.appRoot ?? process.cwd();
    /** 插件目录：默认 `<appRoot>/plugins` */
    this.dir = opts.dir ?? path.join(this.appRoot, 'plugins');
    /** 插件私有数据目录：`<主程序 data>/plugins` */
    this.dataRoot = opts.dataDir ?? path.join(this.appRoot, 'data', 'plugins');
    this.log = opts.log ?? (() => {});
    /** 主程序现有的工具名，插件的工具不能撞 */
    this.reserved = new Set(opts.reservedTools ?? []);
    this.findFfmpeg = opts.findFfmpeg ?? null;
    /** 给插件用的只读门面 */
    this.engineFacade = opts.engine ?? null;

    /** @type {Map<string, any>} */
    this.records = new Map();
    /** 工具名 → { rec, run } */
    this.toolMap = new Map();
    /** 发送类型 → { rec, handler } */
    this.outMap = new Map();
    /** 路由 → { rec, handler } */
    this.webMap = new Map();
    this.loadedAt = 0;
    this.watcher = null;
    this.reloadTimer = null;
    this.reloading = false;
  }

  /** 插件状态列表（后台用） */
  list() {
    return [...this.records.values()].map((rec) => ({
      id: rec.id,
      name: rec.name,
      version: rec.version,
      description: rec.description,
      status: rec.status,
      error: rec.error,
      enabled: rec.enabled,
      dir: rec.dir,
      hasWeb: rec.webs.length > 0,
      webs: rec.webs.map((w) => w.route),
      tools: rec.tools.map((t) => t.name),
      outbounds: rec.outbounds.map((o) => o.kind),
      settings: rec.settings,
      config: maskSecrets(rec.config),
    }));
  }

  /**
   * 插件是不是"活着"：开关打开、状态正常、注册项还在。
   *
   * `enabled` 是宿主的开关（存在插件自己的 config 里，键名固定 `enabled`），
   * `status` 是它有没有真的 setup 成功。两个都满足才算数 —— 关闭时下面
   * `tools()` / `tool()` / `outbound()` / `promptText()` 一律把它当不存在。
   */
  alive(rec) {
    return Boolean(rec) && rec.enabled === true && rec.status === 'loaded';
  }

  /** 用的全是 try/catch —— 插件坏了不能连累这一轮 */
  tools() {
    try {
      const list = [];
      for (const [name, t] of this.toolMap) {
        // 关了开关的插件不该继续占 tools 数组（每轮都要付费），调用了也不该生效
        if (!this.alive(t.rec)) continue;
        list.push({ name, ...t });
      }
      // 按 id 排稳定序：tools 数组排在最前面，顺序一变整个前缀缓存作废
      list.sort((a, b) => (a.rec.id + a.name).localeCompare(b.rec.id + b.name));
      return list.map((t) => ({
        type: 'function',
        function: { name: t.name, description: t.description, parameters: t.parameters },
      }));
    } catch (err) {
      this.log(`插件工具列表出错（本轮不带插件工具）：${err?.message ?? err}`);
      return [];
    }
  }

  /** 插件要做的工具调用；不是插件的工具（或插件已关闭）返回 null */
  tool(name) {
    try {
      const hit = this.toolMap.get(name) ?? null;
      return hit && this.alive(hit.rec) ? hit : null;
    } catch {
      return null;
    }
  }

  /** 插件追加的提示词（拼接后放在系统提示词末尾） */
  promptText(ctx = {}) {
    try {
      const parts = [];
      for (const rec of this.records.values()) {
        if (!this.alive(rec)) continue;
        for (const p of rec.prompts) {
          const text = typeof p === 'function' ? p(ctx) : p;
          const s = String(text ?? '').trim();
          if (s) parts.push(s);
        }
      }
      return parts.join('\n\n');
    } catch (err) {
      this.log(`插件提示词出错（忽略）：${err?.message ?? err}`);
      return '';
    }
  }

  /** 插件注册的发送类型处理器（比如语音）；插件关闭时等价于不存在 */
  outbound(kind) {
    const hit = this.outMap.get(kind);
    return hit && this.alive(hit.rec) ? hit.handler : null;
  }

  /** 路由：后台 `POST /api/plugin/<id>/<route>` 走这里 */
  web() {
    return this.webMap;
  }

  /** 某个插件的当前配置（真实值，不脱敏） */
  configOf(id) {
    return this.records.get(id)?.config ?? null;
  }

  /**
   * 后台改插件配置：脱敏占位值换回真值 → 合并 → 落盘 → 通知插件。
   * 插件自己的 `onConfig` 抛错也只记日志，不影响保存本身。
   *
   * 配置里的 `enabled` 是宿主的开关（见 `setEnabled`）。改它时不能只存文件：
   * 关掉要马上摘掉注册项，打开要马上重新 `setup()`，否则"改了配置没生效"。
   */
  setConfigOf(id, patch) {
    const rec = this.records.get(id);
    if (!rec) return { ok: false, error: '没有这个插件' };
    if (!patch || typeof patch !== 'object') return { ok: false, error: '配置必须是对象' };
    const wasEnabled = rec.enabled !== false;
    rec.config = deepMerge(rec.config, keepSecrets(patch, rec.config));
    try {
      this.saveConfig(rec);
    } catch (err) {
      return { ok: false, error: `写配置失败：${err?.message ?? err}` };
    }
    const wantEnabled = rec.config.enabled !== false;
    if (!wantEnabled) {
      this.deactivate(rec);
      return { ok: true, config: maskSecrets(rec.config), enabled: false, status: rec.status };
    }
    if (!wasEnabled) {
      this.activate(rec);
      return { ok: true, config: maskSecrets(rec.config), enabled: rec.enabled, status: rec.status, error: rec.error || '' };
    }
    rec.enabled = true;
    this.notifyConfig(rec);
    return { ok: true, config: maskSecrets(rec.config), enabled: true, status: rec.status, error: rec.error || '' };
  }

  /**
   * 打开/关闭一个插件（后台插件页的开关）。
   *
   * 关闭 = 把注册项全部摘掉（工具、提示词、发送类型、后台路由、dispose 回调），
   * 引擎那边就彻底当它不存在（见 `alive()` 与 `tools()/tool()/outbound()`）。
   * **元数据数组保留不清**，后台还要显示"这个插件提供什么"，方便用户重新打开。
   */
  setEnabled(id, on) {
    const rec = this.records.get(id);
    if (!rec) return { ok: false, error: '没有这个插件' };
    const want = on === true;
    if (rec.enabled === want && (want ? rec.status === 'loaded' : rec.status === 'disabled')) {
      return { ok: true, enabled: want, status: rec.status, error: rec.error || '' };
    }
    try {
      rec.config.enabled = want;
      this.saveConfig(rec);
    } catch (err) {
      return { ok: false, error: `写配置失败：${err?.message ?? err}` };
    }
    if (want) this.activate(rec);
    else this.deactivate(rec);
    return { ok: true, enabled: want, status: rec.status, error: rec.error || '' };
  }

  /** 摘注册项但不改状态（deactivate 与启用失败回滚共用） */
  clearRegistrations(rec) {
    for (const fn of rec.disposers.splice(0)) {
      try {
        fn();
      } catch (err) {
        this.log(`插件 ${rec.id} 卸载回调出错（忽略）：${err?.message ?? err}`);
      }
    }
    for (const t of rec.tools) this.toolMap.delete(t.name);
    for (const o of rec.outbounds) this.outMap.delete(o.kind);
    for (const w of rec.webs) this.webMap.delete(w.route);
    rec.prompts.length = 0;
    rec.onConfigs.length = 0;
  }

  /** 关闭插件：摘注册项 + 标记 disabled，元数据留着后台展示 */
  deactivate(rec) {
    this.clearRegistrations(rec);
    rec.enabled = false;
    rec.status = 'disabled';
    rec.error = '';
  }

  /** 重新打开：清掉旧的注册痕迹，再跑一遍 setup（插件不用重启程序） */
  activate(rec) {
    if (!rec.def || typeof rec.def.setup !== 'function') {
      rec.enabled = true;
      rec.status = 'error';
      rec.error = '没有记录到插件的入口对象，无法打开，请点「重新扫描」';
      return;
    }
    // 先把可能残留的注册项清掉，再清空数组，避免 setup 时重复注册撞名
    this.clearRegistrations(rec);
    rec.tools.length = 0;
    rec.outbounds.length = 0;
    rec.webs.length = 0;
    rec.enabled = true;
    rec.error = '';
    try {
      rec.def.setup(this.apiFor(rec));
      rec.status = 'loaded';
    } catch (err) {
      this.clearRegistrations(rec);
      rec.tools.length = 0;
      rec.outbounds.length = 0;
      rec.webs.length = 0;
      rec.status = 'error';
      rec.error = `setup() 出错：${err?.message ?? err}`;
    }
  }

  /** 重新扫描并加载全部插件（后台按钮 / 文件变化都走它） */
  async reload() {
    if (this.reloading) return;
    this.reloading = true;
    try {
      this.unloadAll();
      await this.load();
      this.log(`插件已重新扫描：${this.list().filter((p) => p.status === 'loaded').length} 个已加载`);
    } catch (err) {
      this.log(`插件重新扫描失败（主程序继续跑）：${err?.message ?? err}`);
    } finally {
      this.reloading = false;
    }
  }

  /**
   * 扫描目录 → 逐个加载。
   *
   * 目录不存在就当场建一个空目录（用户说"拖进去就能用"，总得有个能拖的地方），
   * 建失败也不报错 —— 那是只读盘，插件功能只是不可用而程序正常。
   */
  async load() {
    this.loadedAt = Date.now();
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      fs.mkdirSync(this.dataRoot, { recursive: true });
    } catch (err) {
      this.log(`插件目录不可用（插件功能停用，主程序照跑）：${err?.message ?? err}`);
      return;
    }
    let items = [];
    try {
      items = fs.readdirSync(this.dir, { withFileTypes: true });
    } catch (err) {
      this.log(`读不到插件目录（插件功能停用）：${err?.message ?? err}`);
      return;
    }
    for (const item of items) {
      const full = path.join(this.dir, item.name);
      if (item.name.startsWith('.') || item.name.startsWith('_')) continue;
      if (item.name === 'node_modules' || item.name === 'vendor') continue;
      if (item.name.endsWith('.md') || item.name.endsWith('.json') || item.name.endsWith('.txt')) continue;
      const entry = entryOf(full);
      if (!entry) continue;
      try {
        await this.loadOne(full, entry);
      } catch (err) {
        this.log(`插件加载失败 ${item.name}：${err?.message ?? err}`);
      }
    }
  }

  /**
   * 加载一个插件。任何一步出错都把已注册的东西回滚掉，只留一条 error 状态。
   */
  async loadOne(target, entry) {
    const base = path.basename(entry, path.extname(entry));
    const fallbackId = isDir(target) ? path.basename(target) : base;
    let mod;
    try {
      // 带时间戳的查询串：改完文件点"重新扫描"能拿到新代码（子模块仍可能缓存）
      const url = pathToFileURL(entry).href + `?t=${Date.now()}`;
      mod = await import(url);
    } catch (err) {
      const rec = this.makeRecord(fallbackId, target, entry, null);
      rec.status = 'error';
      rec.error = `入口文件导入失败：${err?.message ?? err}`;
      this.records.set(rec.id, rec);
      return rec;
    }
    const def = mod?.default ?? mod?.plugin ?? null;
    if (!def || typeof def !== 'object') {
      const rec = this.makeRecord(fallbackId, target, entry, null);
      rec.status = 'error';
      rec.error = '入口文件没有默认导出插件对象（export default { id, setup }）';
      this.records.set(rec.id, rec);
      return rec;
    }
    const id = String(def.id || fallbackId).trim() || fallbackId;
    const rec = this.makeRecord(id, target, entry, def);
    this.records.set(id, rec);

    // 配置：先读 `<插件目录>/default.json`，再叠 `data/plugins/<id>/config.json`
    rec.defaults = readJson(path.join(isDir(target) ? target : path.dirname(entry), 'default.json')) ?? {};
    const savedExisted = fs.existsSync(rec.configPath);
    const saved = readJson(rec.configPath) ?? {};
    rec.config = deepMerge(rec.defaults, saved);
    /**
     * 第一次加载时把默认配置落盘：用户能在后台/文件里直接看到有哪些项可改，
     * 也方便"把整个 data/plugins/<id>/ 删掉"这种彻底的恢复方式。
     */
    if (!savedExisted) this.saveConfig(rec);
    rec.enabled = rec.config.enabled !== false;
    if (!rec.enabled) {
      rec.status = 'disabled';
      return rec;
    }

    try {
      def.setup(this.apiFor(rec));
      rec.status = 'loaded';
    } catch (err) {
      rec.error = `setup() 出错：${err?.message ?? err}`;
      this.unloadOne(rec);
      rec.status = 'error';
      // unloadOne 已经把 rec 从 records 里摘了，再放回去显示错误
      this.records.set(id, rec);
    }
    return rec;
  }

  /** 卸载一个插件：先让它自己收尾，再按标记把注册项摘干净 */
  unloadOne(rec) {
    for (const fn of rec.disposers.splice(0)) {
      try {
        fn();
      } catch (err) {
        this.log(`插件 ${rec.id} 卸载回调出错（忽略）：${err?.message ?? err}`);
      }
    }
    for (const t of rec.tools) this.toolMap.delete(t.name);
    for (const o of rec.outbounds) this.outMap.delete(o.kind);
    for (const w of rec.webs) this.webMap.delete(w.route);
    rec.tools.length = 0;
    rec.outbounds.length = 0;
    rec.webs.length = 0;
    rec.prompts.length = 0;
    rec.onConfigs.length = 0;
    this.records.delete(rec.id);
  }

  unloadAll() {
    for (const rec of [...this.records.values()]) this.unloadOne(rec);
  }

  makeRecord(id, target, entry, def) {
    return {
      id,
      name: String(def?.name || id),
      version: String(def?.version || '0.0.0'),
      description: String(def?.description || ''),
      settings: Array.isArray(def?.settings) ? def.settings : [],
      dir: isDir(target) ? target : path.dirname(entry),
      entry,
      /** 入口对象与来源，留着"关闭后重新打开"用（不重新 import，避免缓存） */
      def: def && typeof def === 'object' ? def : null,
      target,
      configPath: path.join(this.dataRoot, id, 'config.json'),
      dataDir: path.join(this.dataRoot, id),
      config: {},
      defaults: {},
      enabled: true,
      status: 'loaded',
      error: '',
      /** @type {string[]} */
      tools: [],
      outbounds: [],
      webs: [],
      prompts: [],
      onConfigs: [],
      disposers: [],
    };
  }

  saveConfig(rec) {
    fs.mkdirSync(path.dirname(rec.configPath), { recursive: true });
    fs.writeFileSync(rec.configPath, JSON.stringify(rec.config, null, 2), 'utf8');
  }

  notifyConfig(rec) {
    rec.enabled = rec.config.enabled !== false;
    for (const fn of rec.onConfigs) {
      try {
        fn(rec.config);
      } catch (err) {
        this.log(`插件 ${rec.id} 的 onConfig 出错（忽略）：${err?.message ?? err}`);
      }
    }
  }

  /**
   * 插件拿到的 `api`。所有注册函数都会检查重名：
   * 撞了主程序的工具名、或撞了别的插件，就当场抛错让这个插件加载失败，
   * 而不是悄悄覆盖 —— 覆盖会让主程序某个工具突然"消失"，非常难查。
   */
  apiFor(rec) {
    const host = this;
    const fail = (msg) => {
      throw new Error(msg);
    };
    return {
      id: rec.id,
      dir: rec.dir,
      dataDir: rec.dataDir,
      appRoot: this.appRoot,
      get config() {
        return rec.config;
      },
      /** 合并式保存（`{voice:'x'}` 只改这一项，不会把别的项清空） */
      setConfig(patch) {
        return host.setConfigOf(rec.id, patch);
      },
      /** 注册工具：`{name, description, parameters, run(args, ctx), serial?}` */
      registerTool(def) {
        const name = String(def?.name ?? '').trim();
        if (!name) fail('registerTool 缺 name');
        if (host.reserved.has(name)) fail(`工具名 ${name} 和主程序的重了`);
        if (host.toolMap.has(name)) fail(`工具名 ${name} 已经被 ${host.toolMap.get(name).rec.id} 占了`);
        if (typeof def.run !== 'function') fail(`工具 ${name} 缺 run()`);
        const item = {
          name,
          description: String(def.description ?? ''),
          parameters: def.parameters ?? { type: 'object', properties: {}, additionalProperties: false },
          run: def.run,
          /**
           * `serial: true` = 这个工具会**发消息**，必须和别的发送工具排队执行。
           *
           * 引擎会把同一批工具调用并行跑（互不相干的省时间），但发送类工具并行
           * 会抢被动回复池的 `msg_id/msg_seq`、打乱消息顺序（见 `engine.mjs`）。
           * 插件自己知道自己的工具会不会发东西，所以由它声明，而不是猜名字。
           */
          serial: def.serial === true,
        };
        rec.tools.push(item);
        host.toolMap.set(name, { rec, ...item });
      },
      /** 追加提示词：字符串，或 `(ctx) => string`（ctx 每轮现算） */
      registerPrompt(text) {
        rec.prompts.push(text);
      },
      /** 注册一种发送类型（比如 `voice`），引擎投递时按 kind 找它 */
      registerOutbound(kind, handler) {
        const k = String(kind ?? '').trim();
        if (!k) fail('registerOutbound 缺 kind');
        if (typeof handler !== 'function') fail(`发送类型 ${k} 缺 handler`);
        if (host.outMap.has(k)) fail(`发送类型 ${k} 已经被 ${host.outMap.get(k).rec.id} 占了`);
        rec.outbounds.push({ kind: k });
        host.outMap.set(k, { rec, handler });
      },
      /**
       * 注册后台路由：`POST /api/plugin/<id>/<route>`。
       * handler(body, ctx) 的返回值原样 JSON 出去；`ctx` 带主程序配置与引擎。
       */
      registerWeb(route, handler) {
        const r = String(route ?? '').trim();
        if (!r) fail('registerWeb 缺 route');
        const full = `${rec.id}/${r}`;
        if (host.webMap.has(full)) fail(`路由 ${full} 重复`);
        rec.webs.push({ route: full });
        host.webMap.set(full, { rec, handler });
      },
      /** 配置被后台改过时回调（插件不用自己轮询） */
      onConfig(fn) {
        if (typeof fn === 'function') rec.onConfigs.push(fn);
      },
      /** 卸载时要做的收尾（关定时器、清临时文件…） */
      dispose(fn) {
        if (typeof fn === 'function') rec.disposers.push(fn);
      },
      log(msg) {
        host.log(`[${rec.id}] ${msg}`);
      },
      /** 主程序找到的 ffmpeg（可能为 null），省得插件各写一套查找逻辑 */
      findFfmpeg: this.findFfmpeg,
      /** 只读门面：拿主程序配置/目录/发送器。**不要改它** */
      engine: this.engineFacade,
    };
  }

  /** 开始监听 `plugins/` 目录（拖文件进去自动生效）。监听失败不影响加载结果 */
  watch() {
    if (this.watcher) return;
    try {
      this.watcher = fs.watch(this.dir, { recursive: true }, () => {
        clearTimeout(this.reloadTimer);
        // 拖进整个文件夹会连发几十个事件，攒一下
        this.reloadTimer = setTimeout(() => this.reload(), 1200);
        this.reloadTimer.unref?.();
      });
    } catch (err) {
      this.log(`插件目录监听没开起来（不影响加载）：${err?.message ?? err}`);
    }
  }

  close() {
    try {
      this.watcher?.close();
    } catch {
      /* ignore */
    }
    this.watcher = null;
    clearTimeout(this.reloadTimer);
    this.unloadAll();
  }
}
