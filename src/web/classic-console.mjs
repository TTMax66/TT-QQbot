/**
 * 「对话记录」页 —— 原插件那套 UI 的独立版实现。
 *
 * ## 为什么要搬这一套
 *
 * 新版后台的「对话」页是自己重写的：消息按表格排，看数据方便，但**看聊天不像聊天**。
 * 原插件那个页面是用户自己长期用惯的：用户在左、模型在右，一眼就是 QQ 的样子。
 * 用户明确要求「从新版控制台网页界面里能进原版查看对话记录」，所以这里把原版
 * `_extract/dsh-qq-channel/lib/console-route.js`（750 行）+ `console/page.html`（86KB）
 * 原样搬过来，只把**挂载方式**换掉。
 *
 * ## 与插件的差异
 *
 * 插件靠 `ctx.webServer.register({kind:'exact', path, handler})` 挂到 DSH 宿主上；
 * 独立版没有宿主，直接挂进自己的 `http.Server`。所以 `installConsoleRoutes` 的签名
 * 统一成"给我一个 `mux.route(path, handler)`"，两种环境都能用。
 *
 * 页面里写死了 `var API = '/qq-channel/console/api'`，**这不是笔误**：
 * 保持完全一致的路径，页面文件可以继续和插件那份 diff，改 bug 时一眼能看出差在哪。
 *
 * ## 端点（与插件完全一致）
 *
 *   GET  /qq-channel/console             页面
 *   GET  /qq-channel/console/api/overview    会话清单 + 统计
 *   GET  /qq-channel/console/api/messages    某会话一页消息（分段/游标）
 *   GET  /qq-channel/console/api/search      搜对话 / 记忆 / 人物
 *   GET  /qq-channel/console/api/summary     当前摘要 + 历史版本 + 旧卷
 *   POST /qq-channel/console/api/summary     save / revive / deprecate / deprecateVolume / seal / delete / resetProgress
 *   GET  /qq-channel/console/api/memory      记忆
 *   POST /qq-channel/console/api/memory      add / update / delete
 *   GET  /qq-channel/console/api/people      人物档案
 *   POST /qq-channel/console/api/people      note / addFact / removeFact / delete
 *   GET  /qq-channel/console/api/members     群成员（定时 @ 下拉）
 *   GET  /qq-channel/console/api/reminders   定时任务
 *   POST /qq-channel/console/api/reminders   add / update / remove
 *   POST /qq-channel/console/api/rename      改会话显示名
 *   GET  /qq-channel/console/api/link        浏览器能直接打开的 http 地址
 *
 * **没有发送端点**：这个页面只能看和改记忆，不能借它往群里说话。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseWhen, stampOf, statusOf, statusLabel } from '../lib/reminders.js';
import { pickName } from '../lib/memory.js';
import { summaryBatchSize } from '../lib/summarizer.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const CONSOLE_PATH = '/qq-channel/console';
export const CONSOLE_API = '/qq-channel/console/api';

const MAX_BODY = 64 * 1024;
const clip = (v, n = 200) => String(v ?? '').slice(0, n);

let cachedPage = null;
function pageHtml() {
  if (cachedPage) return cachedPage;
  try {
    cachedPage = fs.readFileSync(path.join(HERE, 'classic', 'page.html'), 'utf8');
  } catch (err) {
    cachedPage =
      '<!doctype html><meta charset="utf-8"><title>QQ 对话记录</title>' +
      `<body style="font:14px system-ui;padding:24px">页面文件读不到：${String(err?.message ?? err)}</body>`;
  }
  return cachedPage;
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        resolve({});
      }
    };
    try {
      req.on('data', (c) => {
        raw += c;
        if (raw.length > MAX_BODY) {
          raw = raw.slice(0, MAX_BODY);
          finish();
        }
      });
      req.on('end', finish);
      req.on('error', finish);
      const timer = setTimeout(finish, 1500);
      timer.unref?.();
    } catch {
      resolve({});
    }
  });
}

/**
 * 安装「对话记录」页。
 *
 * @param {object} mux  `{ route(path, handler) }` —— 把一条精确路径挂到 HTTP 服务上
 * @param {object} deps
 * @param {object} [deps.archive]      `Archive` 实例（`archive.enabled=false` 时为 null）
 * @param {object} [deps.memory]       `MemoryStore`
 * @param {object} [deps.reminders]    `ReminderStore`
 * @param {object} [deps.summaries]    `SummaryStore`
 * @param {object} [deps.summaryHistory] `SummaryHistory`
 * @param {(key:string)=>Array} [deps.summaryVolumes] 该会话封存的旧卷
 * @param {(key:string)=>object} [deps.summaryProgress] 摘要进度（距上次多少轮/多少条）
 * @param {(key:string)=>boolean} [deps.summaryReset] 清空该会话的摘要计数
 * @param {number} [deps.pageSize]     每页条数
 * @param {Function} [deps.log]
 * @param {number} [deps.port]         本机端口（`/api/link` 用）
 */
export function installConsoleRoutes(mux, deps = {}) {
  const {
    archive = null,
    memory = null,
    reminders = null,
    summaries = null,
    summaryHistory = null,
    summaryVolumes = null,
    summaryProgress = null,
    summaryReset = null,
    pageSize = 300,
    log = () => {},
    port = 0,
  } = deps;

  const out = { available: false, path: CONSOLE_PATH, api: CONSOLE_API, note: '', port, url: '' };

  if (!archive && !memory) {
    out.note = '对话存档和记忆都没开：对话记录页不可用';
    return out;
  }
  if (typeof mux?.route !== 'function') {
    out.note = '没有可用的 HTTP 路由容器：对话记录页不可用';
    return out;
  }

  const sendJson = (res, status, body) => {
    try {
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(body));
    } catch {
      /* 客户端已断开 */
    }
  };
  const sendHtml = (res, html) => {
    try {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(html);
    } catch {
      /* 忽略 */
    }
  };
  const qsOf = (req) => {
    try {
      return new URL(String(req.url || ''), 'http://127.0.0.1').searchParams;
    } catch {
      return new URLSearchParams();
    }
  };
  const num = (v, fallback) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  };
  /**
   * 网页上改完立刻落盘。
   *
   * 记忆平时是节流写的（聊天高频写盘没必要），但**用户点的编辑**必须马上生效：
   * 他不改了直接关进程，也该留着。
   */
  const commit = () => {
    try {
      memory?.flush?.();
    } catch {
      /* 落盘失败不该让接口报错 */
    }
  };

  /** 会话显示名：别名 → 群档案/人物昵称 → openid 后 6 位。 */
  function titleOf(c) {
    if (c.alias) return c.alias;
    if (c.scene === 'c2c') {
      const p = memory?.getPerson(c.targetId);
      const n = pickName(p?.names);
      return n ? `私聊 · ${n}` : `私聊 ${c.targetId.slice(-6)}`;
    }
    const g = memory?.getGroup(c.targetId);
    if (g?.name) return g.name;
    return `群 ${c.targetId.slice(-6)}`;
  }

  const register = (p, handler) => mux.route(p, handler);

  // ---- 页面 ----
  register(CONSOLE_PATH, (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, note: '只接受 GET' });
    sendHtml(res, pageHtml());
  });

  // ---- 概览 ----
  register(`${CONSOLE_API}/overview`, (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, note: '只接受 GET' });
    if (!archive) {
      return sendJson(res, 200, {
        ok: true,
        conversations: [],
        stats: { enabled: false },
        archive: { enabled: false },
        memory: memory?.stats ?? { enabled: false },
        people: { total: memory?.stats?.people ?? 0 },
        note: '对话存档没开（设置里「对话记录 → 启用」是关的），只能看和改记忆。',
      });
    }
    try {
      const counts = memory?.scopeCounts?.() ?? {};
      const conversations = archive.list().map((c) => ({
        ...c,
        title: titleOf(c),
        memoryCount: counts[c.key] ?? 0,
      }));
      const s = archive.stats();
      sendJson(res, 200, {
        ok: true,
        conversations,
        stats: s,
        archive: s,
        memory: memory?.stats ?? { enabled: false },
        people: { total: memory?.stats?.people ?? 0 },
        note: conversations.length ? '' : '还没有任何记录：群里说句话、或让机器人回一句，就会出现在这里。',
      });
    } catch (err) {
      sendJson(res, 500, { ok: false, note: `读概览失败：${clip(err?.message ?? err)}` });
    }
  });

  // ---- 消息分页 ----
  register(`${CONSOLE_API}/messages`, (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, note: '只接受 GET' });
    if (!archive) return sendJson(res, 501, { ok: false, note: '对话存档没开（archive.enabled=false）' });
    try {
      const q = qsOf(req);
      const key = String(q.get('key') ?? '');
      if (!key) return sendJson(res, 400, { ok: false, note: '缺少 key' });
      const beforeRaw = q.get('before');
      const aroundRaw = q.get('around');
      const page = archive.page(key, {
        seg: String(q.get('seg') ?? ''),
        before: beforeRaw === null ? Number.POSITIVE_INFINITY : num(beforeRaw, Number.POSITIVE_INFINITY),
        around: aroundRaw === null ? null : num(aroundRaw, null),
        limit: Math.max(20, Math.min(1000, num(q.get('limit'), Math.max(20, Number(pageSize) || 300)))),
      });
      sendJson(res, page.ok ? 200 : 400, page);
    } catch (err) {
      sendJson(res, 500, { ok: false, note: `读对话失败：${clip(err?.message ?? err)}` });
    }
  });

  // ---- 搜索（对话 + 记忆 + 人物） ----
  register(`${CONSOLE_API}/search`, (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, note: '只接受 GET' });
    try {
      const q = qsOf(req);
      const needle = String(q.get('q') ?? '').trim();
      const key = String(q.get('key') ?? '');
      if (!needle) return sendJson(res, 200, { ok: true, hits: [], memories: [], people: [] });
      const hits = archive ? archive.search({ q: needle, key, limit: Math.min(300, num(q.get('limit'), 120)) }).hits : [];
      const mem = memory ? memory.list({ q: needle, scope: key, limit: 30 }) : { entries: [], total: 0 };
      const ppl = memory ? memory.people({ q: needle, limit: 20 }) : [];
      sendJson(res, 200, {
        ok: true,
        hits,
        memories: mem.entries,
        memoryTotal: mem.total,
        people: ppl,
      });
    } catch (err) {
      sendJson(res, 500, { ok: false, note: `搜索失败：${clip(err?.message ?? err)}` });
    }
  });

  // ---- 摘要 ----
  register(`${CONSOLE_API}/summary`, async (req, res) => {
    if (!summaries?.enabled) return sendJson(res, 501, { ok: false, note: '摘要没开（summary.enabled=false）' });
    try {
      if (req.method === 'GET') {
        const q = qsOf(req);
        const key = String(q.get('key') ?? '');
        if (!key) return sendJson(res, 400, { ok: false, note: '缺 key' });
        const cur = summaries.rawEntry(key);
        const hist = summaryHistory?.enabled ? summaryHistory.list(key, { limit: 100 }) : [];
        return sendJson(res, 200, {
          ok: true,
          key,
          progress: typeof summaryProgress === 'function' ? summaryProgress(key) : null,
          current: cur
            ? {
                text: cur.text,
                at: cur.at,
                cursor: cur.cursor,
                from: cur.from,
                turns: cur.turns,
                reason: cur.reason || '',
                by: cur.by || 'auto',
                deprecated: Boolean(cur.deprecated),
                chars: cur.text.length,
                maxChars: summaries.maxChars,
              }
            : null,
          history: hist,
          volumes: (summaryVolumes?.(key) ?? summaries.allVolumesOf?.(key) ?? []).map((v) => ({
            idx: v.idx,
            text: v.text,
            from: v.from,
            cursor: v.cursor,
            at: v.at,
            /**
             * 原插件在产出侧就算好 `chars`（`_extract/dsh-qq-channel/lib/summarizer.js:651`），
             * 独立版漏了 → 每卷都显示「0 字」。这里按文本长度兜底，老数据也对得上。
             */
            chars: Number.isFinite(v.chars) ? v.chars : String(v.text ?? '').length,
            deprecated: Boolean(v.deprecated),
          })),
          sealAt: summaries.sealAt,
          note: cur ? '' : '这个会话还没有摘要（聊够轮数才会生成）',
        });
      }
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, note: '只接受 GET / POST' });
      const body = await readBody(req);
      const action = String(body.action ?? '');
      const key = String(body.key ?? '');
      if (!key) return sendJson(res, 400, { ok: false, note: '缺 key' });

      if (action === 'resetProgress') {
        if (typeof summaryReset !== 'function') {
          return sendJson(res, 501, { ok: false, note: '这个版本没有接入计数重置' });
        }
        const done = summaryReset(key);
        return sendJson(res, 200, {
          ok: Boolean(done),
          note: done ? '计数已清零（从下一轮/下一条重新数起，摘要内容不受影响）' : '这个会话还没有计数记录',
        });
      }

      if (action === 'save') {
        const text = String(body.text ?? '').trim();
        if (!text) return sendJson(res, 400, { ok: false, note: '摘要不能为空（要清空请用 delete）' });
        summaries.set(key, {
          text,
          turns: summaries.rawEntry(key)?.turns ?? 0,
          reason: '网页手动编辑',
          by: 'manual',
        });
        return sendJson(res, 200, { ok: true, note: '已保存（旧版本已归档，可在历史里找回）' });
      }

      if (action === 'revive') {
        const ts = Number(body.ts) || 0;
        const rows = summaryHistory?.enabled ? summaryHistory.list(key, { limit: 500 }) : [];
        const hit = rows.find((r) => Number(r.ts) === ts);
        if (!hit) return sendJson(res, 404, { ok: false, note: '找不到这一版历史' });
        summaries.set(key, {
          text: hit.text,
          turns: summaries.rawEntry(key)?.turns ?? 0,
          reason: `恢复历史版本（${new Date(ts).toLocaleString('zh-CN', { hour12: false })}）`,
          by: 'manual',
        });
        return sendJson(res, 200, { ok: true, note: '已恢复成这一版（之前那版也归档了，随时能换回来）' });
      }

      if (action === 'deprecate') {
        const cur = summaries.rawEntry(key);
        if (!cur) return sendJson(res, 404, { ok: false, note: '本来就没有摘要' });
        const on = body.on !== false;
        summaries.setDeprecated(key, on);
        return sendJson(res, 200, {
          ok: true,
          note: on ? '已废弃：模型看不到、也搜不到这条摘要了（网页上仍然留着）' : '已恢复：模型重新能看到这条摘要',
        });
      }

      if (action === 'deprecateVolume') {
        const idx = Number(body.idx);
        if (!Number.isFinite(idx)) return sendJson(res, 400, { ok: false, note: '缺 idx（卷号）' });
        const on = body.on !== false;
        const ok = summaries.setVolumeDeprecated(key, idx, on);
        if (!ok) return sendJson(res, 404, { ok: false, note: `没有第 ${idx} 卷` });
        return sendJson(res, 200, {
          ok: true,
          note: on ? `卷 ${idx} 已废弃：模型查不到这一卷了（网页上仍留档）` : `卷 ${idx} 已恢复：模型又能查到它了`,
        });
      }

      if (action === 'seal') {
        const cur = summaries.rawEntry(key);
        if (!cur) return sendJson(res, 404, { ok: false, note: '本来就没有摘要' });
        const ok = summaries.sealNow(key, { reason: '网页手动封卷' });
        if (!ok) return sendJson(res, 400, { ok: false, note: '没有可封的内容' });
        return sendJson(res, 200, { ok: true, note: '已封成一卷，下一段摘要从头开始' });
      }

      if (action === 'delete') {
        const cur = summaries.rawEntry(key);
        if (!cur) return sendJson(res, 404, { ok: false, note: '本来就没有摘要' });
        summaryHistory?.push?.(key, {
          text: cur.text,
          at: cur.at,
          cursor: cur.cursor,
          from: cur.from,
          turns: cur.turns,
          reason: '（删除前归档）',
          by: 'manual',
        });
        summaries.map.delete(key);
        summaries.flush();
        return sendJson(res, 200, { ok: true, note: '已清空当前摘要（旧版本仍在历史里）' });
      }

      return sendJson(res, 400, { ok: false, note: `不认识的 action：${action}` });
    } catch (err) {
      sendJson(res, 500, { ok: false, note: `摘要操作失败：${clip(err?.message ?? err)}` });
    }
  });

  // ---- 记忆 ----
  register(`${CONSOLE_API}/memory`, async (req, res) => {
    if (!memory) return sendJson(res, 501, { ok: false, note: '记忆功能没开（memory.enabled=false）' });
    try {
      if (req.method === 'GET') {
        const q = qsOf(req);
        const data = memory.list({
          scope: String(q.get('scope') ?? ''),
          q: String(q.get('q') ?? ''),
          kind: String(q.get('kind') ?? ''),
          limit: Math.max(1, Math.min(1000, num(q.get('limit'), 200))),
          offset: Math.max(0, num(q.get('offset'), 0)),
        });
        return sendJson(res, 200, { ok: true, ...data, scopeCounts: memory.scopeCounts() });
      }
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, note: '只接受 GET / POST' });
      const body = await readBody(req);
      const action = String(body.action ?? '');
      if (action === 'add') {
        const r = memory.add({
          kind: String(body.kind ?? 'fact'),
          text: String(body.text ?? ''),
          scope: String(body.scope ?? ''),
          ts: Date.now(),
        });
        if (r.rejected) return sendJson(res, 400, { ok: false, note: r.rejected });
        commit();
        return sendJson(res, 200, { ok: true, added: r.added, id: r.id, note: r.added ? '已添加' : '这条之前记过，没有重复写' });
      }
      if (action === 'update') {
        const r = memory.update(String(body.id ?? ''), {
          text: body.text,
          kind: body.kind === undefined ? undefined : String(body.kind),
        });
        if (r.ok) commit();
        return sendJson(res, r.ok ? 200 : 400, r);
      }
      if (action === 'delete') {
        const ok = memory.remove(String(body.id ?? ''));
        if (ok) commit();
        return sendJson(res, ok ? 200 : 404, { ok, note: ok ? '已删除' : '这条记忆不在了' });
      }
      return sendJson(res, 400, { ok: false, note: `不认识的 action：${action}` });
    } catch (err) {
      sendJson(res, 500, { ok: false, note: `记忆操作失败：${clip(err?.message ?? err)}` });
    }
  });

  // ---- 人物档案 ----
  register(`${CONSOLE_API}/people`, async (req, res) => {
    if (!memory) return sendJson(res, 501, { ok: false, note: '记忆功能没开（memory.enabled=false）' });
    try {
      if (req.method === 'GET') {
        const q = qsOf(req);
        const people = memory.people({ q: String(q.get('q') ?? ''), limit: Math.min(2000, num(q.get('limit'), 500)) });
        return sendJson(res, 200, { ok: true, people, total: people.length });
      }
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, note: '只接受 GET / POST' });
      const body = await readBody(req);
      const openid = String(body.openid ?? '').trim();
      if (!openid) return sendJson(res, 400, { ok: false, note: '缺少 openid' });
      const action = String(body.action ?? '');
      if (action === 'note') {
        if (!memory.getPerson(openid)) return sendJson(res, 404, { ok: false, note: '没有这个人的档案' });
        memory.notePerson(openid, clip(body.note, 300));
        commit();
        return sendJson(res, 200, { ok: true, note: '已保存备注' });
      }
      if (action === 'addFact') {
        const fact = clip(body.fact, 200).trim();
        if (!fact) return sendJson(res, 400, { ok: false, note: '事实不能为空' });
        memory.addPersonFact(openid, fact);
        commit();
        return sendJson(res, 200, { ok: true, note: '已添加' });
      }
      if (action === 'removeFact') {
        const ok = memory.removePersonFact(openid, clip(body.fact, 200));
        if (ok) commit();
        return sendJson(res, ok ? 200 : 404, { ok, note: ok ? '已删除' : '没有这条事实' });
      }
      if (action === 'delete') {
        const ok = memory.removePerson(openid);
        if (ok) commit();
        return sendJson(res, ok ? 200 : 404, { ok, note: ok ? '已删除人物档案' : '没有这个人的档案' });
      }
      return sendJson(res, 400, { ok: false, note: `不认识的 action：${action}` });
    } catch (err) {
      sendJson(res, 500, { ok: false, note: `人物操作失败：${clip(err?.message ?? err)}` });
    }
  });

  // ---- 群成员（定时 @ 下拉） ----
  register(`${CONSOLE_API}/members`, (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, note: '只接受 GET' });
    if (!memory) return sendJson(res, 200, { ok: true, members: [] });
    try {
      const q = qsOf(req);
      const key = String(q.get('key') ?? '');
      const i = key.indexOf(':');
      const scene = i > 0 ? key.slice(0, i) : 'group';
      const targetId = i > 0 ? key.slice(i + 1) : key;
      if (scene !== 'group' || !targetId) return sendJson(res, 200, { ok: true, members: [] });
      const members = memory.rosterFor(targetId, Math.max(1, Math.min(200, num(q.get('limit'), 100)))).map((p) => ({
        openid: p.openid,
        name: pickName(p.names) || '',
        role: (p.roles ?? {})[targetId] ?? '',
      }));
      sendJson(res, 200, { ok: true, members });
    } catch (err) {
      sendJson(res, 500, { ok: false, note: `读群成员失败：${clip(err?.message ?? err)}` });
    }
  });

  // ---- 重命名 ----
  register(`${CONSOLE_API}/rename`, async (req, res) => {
    if (req.method !== 'POST') return sendJson(res, 405, { ok: false, note: '只接受 POST' });
    if (!archive) return sendJson(res, 501, { ok: false, note: '对话存档没开（archive.enabled=false）' });
    try {
      const body = await readBody(req);
      const r = archive.rename(String(body.key ?? ''), clip(body.alias, 40));
      sendJson(res, r.ok ? 200 : 400, r);
    } catch (err) {
      sendJson(res, 500, { ok: false, note: `改名失败：${clip(err?.message ?? err)}` });
    }
  });

  // ---- 定时任务 ----
  register(`${CONSOLE_API}/reminders`, async (req, res) => {
    if (!reminders) return sendJson(res, 501, { ok: false, note: '定时功能没开（reminder.enabled=false）' });
    try {
      const shape = (x) => ({
        ...x,
        markdown: x.markdown === true,
        mention: x.mention || '',
        status: statusOf(x),
        statusLabel: statusLabel(x),
        when: stampOf(x.at),
        firedWhen: x.firedAt ? stampOf(x.firedAt) : '',
        deletedWhen: x.deletedAt ? stampOf(x.deletedAt) : '',
        pending: statusOf(x) === 'pending',
      });

      if (req.method === 'GET') {
        const q = qsOf(req);
        const items = reminders.list(String(q.get('key') ?? '')).map(shape);
        return sendJson(res, 200, {
          ok: true,
          items,
          total: items.length,
          pending: items.filter((x) => x.pending).length,
        });
      }
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, note: '只接受 GET / POST' });
      const body = await readBody(req);
      const action = String(body.action ?? '');

      if (action === 'remove') {
        const r = reminders.remove(String(body.id ?? ''), { by: 'web' });
        return sendJson(res, r.ok ? 200 : 404, r.ok ? { ok: true, item: shape(r.item) } : r);
      }

      if (action === 'update') {
        const patch = {};
        if (body.at !== undefined) {
          const parsed = parseWhen(body.at);
          if (!parsed.ok) return sendJson(res, 400, parsed);
          patch.at = parsed.at;
        }
        if (body.kind !== undefined) patch.kind = String(body.kind);
        if (body.text !== undefined) patch.text = body.text;
        if (body.markdown !== undefined) patch.markdown = body.markdown === true;
        if (body.mention !== undefined) patch.mention = String(body.mention ?? '');
        const r = reminders.update(String(body.id ?? ''), patch);
        return sendJson(res, r.ok ? 200 : 400, r.ok ? { ok: true, item: shape(r.item) } : r);
      }

      if (action === 'add') {
        const parsed = parseWhen(body.at);
        if (!parsed.ok) return sendJson(res, 400, parsed);
        const r = reminders.add({
          key: String(body.key ?? ''),
          owner: String(body.owner ?? ''),
          at: parsed.at,
          kind: String(body.kind ?? 'wake'),
          text: body.text,
          markdown: body.markdown === true,
          mention: String(body.mention ?? ''),
        });
        return sendJson(res, r.ok ? 200 : 400, r.ok ? { ok: true, item: shape(r.item) } : r);
      }

      return sendJson(res, 400, { ok: false, note: `不认识的 action：${action}` });
    } catch (err) {
      sendJson(res, 500, { ok: false, note: `定时任务操作失败：${clip(err?.message ?? err)}` });
    }
  });

  register(`${CONSOLE_API}/link`, (req, res) => {
    if (req.method !== 'GET') return sendJson(res, 405, { ok: false, note: '只接受 GET' });
    const p = Number(port) || num(/^.*:(\d+)$/.exec(String(req?.headers?.host ?? ''))?.[1], 0);
    if (!p) return sendJson(res, 200, { ok: false, note: '拿不到本机端口' });
    out.url = `http://127.0.0.1:${p}${CONSOLE_PATH}`;
    sendJson(res, 200, { ok: true, port: p, host: '127.0.0.1', url: out.url });
  });

  out.available = true;
  log(`对话记录页已装：GET ${CONSOLE_PATH}（API ${CONSOLE_API}）`);
  return out;
}

/**
 * 摘要进度（网页「摘要」页顶部那个条）。
 *
 * 口径必须和引擎里 `noteTurn` 的触发判断**完全一致**，否则网页上显示"59/60 轮了"
 * 但实际早该触发（或反过来），用户会以为计数坏了。所以两边共用 `countBaseOf()`。
 */
export function makeSummaryProgress({ config, summaries, archive, turnCounts }) {
  const countBaseOf = (key) => Math.max(summaries.cursorOf(key) || 0, summaries.countFromOf(key) || 0);
  return function summaryProgressOf(key) {
    if (!summaries?.enabled) return null;
    const everyTurns = Math.max(0, Number(config.summary?.everyTurns) || 0);
    const everyMessages = Math.max(0, Number(config.summary?.everyMessages) || 0);
    const turns = turnCounts?.[key] ?? 0;
    const turnMark = summaries.turnMarkOf(key);
    let sinceMessages = 0;
    let moreMessages = false;
    if (everyMessages > 0 && archive?.enabled) {
      try {
        // 多取一条用来判断"到没到上限"，网页显示 300+ 而不是一个假的精确值
        const rows = archive.since(key, { sinceTs: countBaseOf(key), limit: everyMessages + 1 });
        moreMessages = rows.length > everyMessages;
        sinceMessages = Math.min(rows.length, everyMessages);
      } catch {
        sinceMessages = 0;
      }
    }
    const entry = summaries.rawEntry(key);
    const byMsg = config.summary?.byMessages !== false;
    const batch = summaryBatchSize({
      byMessages: byMsg,
      everyMessages: config.summary?.everyMessages,
      inputLines: config.summary?.inputLines,
    });
    return {
      turns,
      turnMark,
      sinceTurns: Math.max(0, turns - turnMark),
      everyTurns,
      sinceMessages,
      moreMessages,
      everyMessages,
      batch,
      byMessages: byMsg,
      lastAt: Number(entry?.at) || 0,
      cursor: Number(entry?.cursor) || 0,
      countFrom: Number(entry?.countFrom) || 0,
    };
  };
}
