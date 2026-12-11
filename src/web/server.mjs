/**
 * 网页后台。
 *
 * 零依赖：只用 node:http，页面是一个自包含的 HTML（内联 CSS/JS），
 * 不需要构建步骤，也不需要联网拉前端资源。
 *
 * 路由（都在 /api/ 下，前端用 fetch）：
 *   GET  /api/status              总览
 *   GET  /api/config              当前配置
 *   POST /api/config              保存配置（浅合并到 config.json）
 *   GET  /api/turns?key=&limit=   最近的回合列表（后台的"模型在干什么"）
 *   GET  /api/turn?id=            一个回合的完整明细（请求体/工具/回复）
 *   GET  /api/traces?kind=&limit= 原始请求列表
 *   GET  /api/trace?id=           单条请求的完整请求体与响应
 *   GET  /api/conversations       会话列表（存档）
 *   GET  /api/messages?key=&...   某个会话的消息（分页/搜索/窗口）
 *   GET  /api/memory?...          记忆
 *   POST /api/memory              记忆增删改
 *   GET  /api/people              人物档案
 *   POST /api/people              人物档案操作
 *   GET  /api/groups              群档案（name/culture/notice）
 *   POST /api/groups              群档案保存/删除
 *   GET  /api/memes?key=          表情库
 *   POST /api/memes               表情增删改
 *   GET  /api/summaries?key=      摘要
 *   POST /api/summaries           摘要操作
 *   GET  /api/reminders?key=      提醒
 *   POST /api/reminders           提醒操作
 *   POST /api/action              杂项动作（重启连接、清空某会话等）
 */

import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { pickName } from '../lib/memory.js';
import { installConsoleRoutes, makeSummaryProgress, CONSOLE_PATH } from './classic-console.mjs';

/** 群成员下拉用：取一个像样的名字（跟 prompt 里同一套取法）。 */
const pickNameOf = (p) => pickName(p?.names);

const HERE = path.dirname(fileURLToPath(import.meta.url));

export function startConsole({ config, engine, saveConfig, log = () => {}, onRestart = null }) {
  const c = config.console ?? {};
  if (c.enabled === false) {
    log('网页后台已关闭（console.enabled=false）');
    return { close: async () => {}, url: '' };
  }
  const host = c.host || '127.0.0.1';
  /**
   * 监听非回环地址却**没设 token** 时，默认给一个。
   *
   * `console.token` 一直是可选的：本机看后台不设 token 很正常。但把 host 改成
   * `0.0.0.0` 之后，同局域网的任何设备都能直接打开后台、调用所有写接口——
   * 等于把整台机器交出去。做法是自动生成一枚写回配置，并明确告诉用户，
   * 而不是硬拒绝（拒绝会让"我就是想在局域网看"的人以为程序坏了）。
   */
  const loopback =
    ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(host) || /^127\./.test(host);
  if (!loopback && !String(c.token ?? '').trim()) {
    const token = randomBytes(16).toString('hex');
    c.token = token;
    try {
      saveConfig?.({ console: { token } });
    } catch (err) {
      log(`自动生成的 token 没能写回配置（重启后需要重新生成）：${err?.message ?? err}`);
    }
    log(`后台监听在 ${host} 且没配 token：已自动生成并写回配置。想固定就自己改 console.token`);
  }

  /**
   * `port: 0` 是**有意义的**——让系统随便挑一个空闲端口（自检脚本并发跑时用）。
   * `Number(0) || 7788` 会把 0 当成"没配"，于是三份自检抢同一个 7788，
   * 后起的那个 EADDRINUSE、先起的那个被后一个的请求打进来。所以 0 要放过。
   */
  const port = c.port === 0 ? 0 : Number(c.port) || 7788;

  /** 「对话记录（原版）」页的精确路径表：path → handler。 */
  const classicRoutes = new Map();

  const server = http.createServer((req, res) => {
    void handle(req, res).catch((err) => {
      log(`后台请求出错：${err?.stack ?? err}`);
      if (!res.headersSent) sendJson(res, 500, { ok: false, error: String(err?.message ?? err) });
    });
  });

  /**
   * 「对话记录（原版）」页：把插件那套 UI + 接口原样挂到这个 server 上。
   *
   * 用户要的是"新版后台里点一下能进原版看对话记录"。原版页面写死了同源
   * `/qq-channel/console/api/*`，所以这里直接在本服务的 pathname 上精确匹配，
   * **不需要反代，也不需要改页面**。
   *
   * 它自己带 token 校验（见下面的 `handle`），所以挂在鉴权之前也行——
   * 但为了口径统一，还是让主流程统一鉴权，这里只负责分发。
   */
  /**
   * `console.classic === false` → 不装原版页。
   *
   * 这是给"只想要新版后台"的人准备的开关：原版页会把记忆/摘要/定时都暴露成
   * 可写接口，不想多一个写入口的话可以关掉。关掉后新版必须继续正常工作，
   * `/api/status` 里标明不可用及原因，前端那行链接自动变成灰字说明。
   */
  const classicOn = c.classic !== false;
  const classic = classicOn
    ? installConsoleRoutes(
        {
          route: (p, handler) => {
            classicRoutes.set(p, handler);
            return () => classicRoutes.delete(p);
          },
        },
        {
          archive: engine.archive,
          memory: engine.memory,
          reminders: engine.reminders,
          summaries: engine.summaries,
          summaryHistory: engine.summaryHistory,
          summaryVolumes: (key) => engine.summaries?.allVolumesOf?.(key) ?? [],
          summaryProgress: makeSummaryProgress({
            config: engine.config,
            summaries: engine.summaries,
            archive: engine.archive,
            turnCounts: engine.turnCounts,
          }),
          summaryReset: (key) =>
            engine.summaries?.resetCount?.(key, { ts: Date.now(), turns: engine.turnCounts?.[key] ?? 0 }),
          pageSize: Number(engine.config?.archive?.pageSize) || 300,
          port,
          log,
        },
      )
    : { available: false, note: '已在设置里关掉（console.classic = false）' };
  if (!classic.available) log(`对话记录（原版）页不可用：${classic.note}`);

  async function handle(req, res) {
    const url = new URL(String(req.url || '/'), `http://${req.headers.host || '127.0.0.1'}`);
    const p = url.pathname;

    /**
     * `console.token` 鉴权。
     *
     * 配置里写着"填了就要求 `?token=` 或 Bearer"，但以前**全项目没有任何一处
     * 真的检查它**——把 host 改成 `0.0.0.0` 又填了 token，等于门户大开。
     * 现在只要 token 非空，页面与接口都要求带上（页面走 `?token=`，前端会把它
     * 记进 sessionStorage 并自动加到后续接口请求上）。
     */
    const needToken = String(c.token ?? '').trim();
    if (needToken) {
      const auth = String(req.headers.authorization ?? '');
      const given = url.searchParams.get('token') || (/^Bearer\s+/i.test(auth) ? auth.replace(/^Bearer\s+/i, '') : '');
      if (given !== needToken) {
        res.writeHead(401, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
        res.end('需要 token：在地址后面加 ?token=你的token（在 config.json 的 console.token 里）');
        return;
      }
    }

    // ---- 对话记录（原版）：精确路径先查，命中就交给插件那套路由 ----
    const classicHandler = classicRoutes.get(p);
    if (classicHandler) {
      try {
        await classicHandler(req, res);
      } catch (err) {
        if (!res.headersSent) sendJson(res, 500, { ok: false, note: String(err?.message ?? err) });
      }
      return;
    }

    if (p === '/' || p === '/index.html') {
      const html = fs.readFileSync(path.join(HERE, 'index.html'));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(html);
      return;
    }
    if (p.startsWith('/api/')) {
      const body = await readBody(req);
      const out = await route(p.slice(5), url, body, req);
      if (out === undefined) {
        sendJson(res, 404, { ok: false, error: `没有这个接口：${p}` });
        return;
      }
      if (out && out.__file) {
        sendFile(res, out.__file);
        return;
      }
      sendJson(res, 200, out);
      return;
    }
    sendJson(res, 404, { ok: false, error: 'Not Found' });
  }

  async function route(name, url, body, req) {
    const q = url.searchParams;
    const method = req.method || 'GET';

    if (name === 'status' && method === 'GET') {
      return {
        ok: true,
        status: engine.snapshot(),
        config: publicConfig(),
        /**
         * 「对话记录（原版）」入口。前端在「对话」页顶部放一个按钮跳过去。
         *
         * `url` 带上当前页面的 token（如果有），否则点过去会 401 ——
         * 用户只会觉得"原版页坏了"。
         */
        classic: {
          available: classic.available,
          note: classic.note,
          url: (() => {
            if (!classic.available) return '';
            const t = String(url.searchParams.get('token') ?? '').trim();
            return `${CONSOLE_PATH}${t ? `?token=${encodeURIComponent(t)}` : ''}`;
          })(),
        },
      };
    }

    if (name === 'testModel' && method === 'POST') {
      const { chat } = await import('../llm.mjs');
      const c = engine.config;
      const baseUrl = String(body?.baseUrl ?? '') || c.model.baseUrl;
      const apiKey = String(body?.apiKey ?? '') || c.model.apiKey;
      const model = String(body?.model ?? '') || c.model.model;
      if (String(body?.apiKey ?? '').includes('****')) return { ok: false, error: '请重新输入 API Key（脱敏显示的值不能用）' };
      const started = Date.now();
      try {
        const r = await chat({
          baseUrl,
          apiKey,
          model,
          messages: [{ role: 'user', content: '用一句中文回答：你好' }],
          temperature: 0,
          maxTokens: 32,
          stream: false,
          timeoutMs: 30000,
        });
        return {
          ok: true,
          ms: Date.now() - started,
          text: r.text,
          usage: r.usage,
          note: r.text ? `通了（${Date.now() - started}ms）` : '通了，但模型没返回文字',
        };
      } catch (err) {
        return { ok: false, ms: Date.now() - started, error: String(err?.message ?? err), status: err?.status ?? 0 };
      }
    }

    if (name === 'config' && method === 'GET') {
      return { ok: true, config: publicConfig() };
    }

    /**
     * 用量（今日 / 累计 / 逐群 / 逐日）与余额。
     *
     * 余额要联网，单独一个路由，前端可以先渲染用量、余额晚一点到；
     * `?force=1` 跳过 60 秒缓存（用户点「刷新余额」时用）。
     */
    if (name === 'usage' && method === 'GET') {
      const u = engine.usage;
      if (!u) return { ok: false, error: '用量账本没就绪' };
      return {
        ok: true,
        snapshot: u.snapshot(),
        byKey: u.byKey(Number(q.get('keys')) || 30),
        days: u.recentDays(Number(q.get('days')) || 14),
        pricing: engine.config?.model?.pricing ?? null,
      };
    }

    if (name === 'balance' && method === 'GET') {
      const { getBalance, summarizeBalance } = await import('../balance.mjs');
      const c0 = engine.config;
      const r = await getBalance({
        baseUrl: c0.model?.baseUrl ?? '',
        apiKey: c0.model?.apiKey ?? '',
        force: q.get('force') === '1',
      });
      return { ok: true, balance: r, text: summarizeBalance(r) };
    }

    if (name === 'config' && method === 'POST') {
      /**
       * 「完整配置（JSON）」那个框里装的是**脱敏后**的配置（`sk-0****b7`）。
       * 用户原样点保存、只改了别的地方，就会把密钥整条写成脱敏串，
       * 之后所有请求都 401 —— 而且从页面上看不出是怎么坏的。
       *
       * 这里在服务端兜底：任何含 `****` 的值一律**丢弃**，
       * 等于"这一项没改，保留原值"。
       */
      const patch = stripMasked(body?.config ?? body ?? {});
      const merged = saveConfig(patch);
      return { ok: true, config: publicConfig(), restartNeeded: true, note: '已保存。改连接/端口类设置需要重启进程。', merged: Boolean(merged) };
    }

    if (name === 'turns' && method === 'GET') {
      const turns = engine.tracer.listTurns({ key: q.get('key') || '', limit: Number(q.get('limit')) || 50 });
      return { ok: true, turns };
    }

    if (name === 'turn' && method === 'GET') {
      const t = engine.tracer.getTurn(q.get('id') || '');
      if (!t) return { ok: false, error: '没有这一轮' };
      return { ok: true, turn: t };
    }

    if (name === 'traces' && method === 'GET') {
      const list = engine.tracer.list({
        key: q.get('key') || '',
        kind: q.get('kind') || '',
        limit: Number(q.get('limit')) || 80,
      });
      /**
       * 同时告诉页面"还有多少没显示、磁盘上留了几天"，这样列表顶部能写
       * 「显示最近 80 条，共 1200 条」而不是让用户以为早就只有 80 条。
       */
      return {
        ok: true,
        traces: list,
        total: engine.tracer.entries.length,
        shown: list.length,
        turns: engine.tracer.turns.size,
        days: engine.tracer.listDays().length,
        keepDays: engine.config?.console?.traceKeepDays ?? 7,
        /**
         * 命中率汇总按**同一过滤条件**算，但统计的是内存里保留的全部请求，
         * 不是当前这一页 —— 只看 20 条算出来的百分比会随翻页跳，
         * 那种数字没法用来判断"这次改动到底有没有让命中率上去"。
         */
        agg: engine.tracer.aggregate({ key: q.get('key') || '', kind: q.get('kind') || '' }),
      };
    }

    if (name === 'clearTraces' && method === 'POST') {
      // 只清当天文件也算清；`disk:true` 连所有历史 jsonl 一起删
      const cleared = engine.tracer.clear({ disk: body?.disk === true });
      return { ok: true, cleared, note: '追踪已清空' };
    }

    if (name === 'trace' && method === 'GET') {
      const t = engine.tracer.get(q.get('id') || '');
      if (!t) return { ok: false, error: '没有这条请求' };
      return { ok: true, trace: t };
    }

    if (name === 'days' && method === 'GET') {
      return { ok: true, days: engine.tracer.listDays() };
    }

    if (name === 'loadDay' && method === 'POST') {
      const day = String(body?.day ?? '');
      engine.tracer.loadDay(day);
      return { ok: true, day };
    }

    if (name === 'conversations' && method === 'GET') {
      return { ok: true, conversations: engine.archive?.list?.() ?? [] };
    }

    if (name === 'messages' && method === 'GET') {
      const key = q.get('key') || '';
      const around = q.get('around');
      const from = q.get('from');
      const to = q.get('to');
      const qs = q.get('q');
      /**
       * 不带 key、只带 `q` = **跨全部会话搜**。
       *
       * `archive.search()` 本来就支持 `key:''`（内部 `keys = this.list()`），
       * 是这层接口先挡了「缺 key」。以前想在一堆群里找一句话，只能一个个
       * 会话切过去搜。命中里自带 `key`，前端能显示是哪个会话。
       */
      if (!key && !qs) return { ok: false, error: '缺 key（或者给 q 做全局搜索）' };
      if (qs) {
        return { ok: true, result: engine.archive?.search({ q: qs, key, limit: Number(q.get('limit')) || 60 }) ?? { hits: [] } };
      }
      if (around || from || to) {
        return {
          ok: true,
          result:
            engine.archive?.window(key, {
              around: around ? Number(around) : undefined,
              from: from ? Number(from) : undefined,
              to: to ? Number(to) : undefined,
              limit: Number(q.get('limit')) || 200,
              who: q.get('who') || '',
            }) ?? { records: [] },
        };
      }
      const before = q.get('before');
      return {
        ok: true,
        result:
          engine.archive?.page(key, {
            seg: q.get('seg') || '',
            before: before ? Number(before) : undefined,
            // 每页条数跟 `archive.pageSize` 走（原来这里写死 300，配置项是空的）
            limit: Number(q.get('limit')) || Math.max(20, Number(engine.config?.archive?.pageSize) || 300),
          }) ?? { records: [] },
      };
    }

    if (name === 'memory' && method === 'GET') {
      const m = engine.memory;
      if (!m) return { ok: false, error: '记忆没开' };
      const r = m.list({
        scope: q.get('scope') || '',
        q: q.get('q') || '',
        kind: q.get('kind') || '',
        limit: Number(q.get('limit')) || 200,
        offset: Number(q.get('offset')) || 0,
      });
      return { ok: true, entries: r.entries ?? [], total: r.total ?? 0, stats: m.stats, scopeCounts: m.scopeCounts() };
    }

    if (name === 'memory' && method === 'POST') {
      const m = engine.memory;
      if (!m) return { ok: false, error: '记忆没开' };
      const action = String(body?.action ?? '');
      if (action === 'add') return { ok: true, result: m.add({ kind: body.kind || 'fact', text: body.text, scope: body.scope || '', actor: { openid: '', name: '后台' } }) };
      if (action === 'update') return { ok: true, result: m.update(body.id, { text: body.text, kind: body.kind }) };
      if (action === 'remove') return { ok: true, result: m.remove(body.id) };
      return { ok: false, error: `未知 action：${action}` };
    }

    if (name === 'people' && method === 'GET') {
      const m = engine.memory;
      if (!m) return { ok: false, error: '记忆没开' };
      return { ok: true, people: m.people({ q: q.get('q') || '', limit: Number(q.get('limit')) || 100 }) };
    }

    if (name === 'groups' && method === 'GET') {
      const m = engine.memory;
      if (!m) return { ok: false, error: '记忆没开' };
      return { ok: true, groups: m.groups({ q: q.get('q') || '', limit: Number(q.get('limit')) || 100 }) };
    }

    /**
     * 群成员（定时任务的「@ 某人」下拉用）。
     *
     * 私聊没有 @ 这回事，直接返回空数组，前端据此禁用下拉。
     * 对应原插件 `console-route.js:608` 的 `/members`。
     */
    if (name === 'members' && method === 'GET') {
      const m = engine.memory;
      if (!m) return { ok: true, members: [] };
      const key = String(q.get('key') ?? '');
      const i = key.indexOf(':');
      const scene = i > 0 ? key.slice(0, i) : 'group';
      const targetId = i > 0 ? key.slice(i + 1) : key;
      if (scene !== 'group' || !targetId) return { ok: true, members: [] };
      const limit = Math.max(1, Math.min(200, Number(q.get('limit')) || 100));
      const members = (m.rosterFor?.(targetId, limit) ?? []).map((p) => ({
        openid: p.openid,
        name: pickNameOf(p) || '',
        role: (p.roles ?? {})[targetId] ?? '',
      }));
      return { ok: true, members };
    }

    /** 会话改名（对应原插件 `console-route.js:632` 的 `/rename`）。 */
    if (name === 'rename' && method === 'POST') {
      if (!engine.archive) return { ok: false, error: '对话存档没开（archive.enabled=false）' };
      const r = engine.archive.rename(String(body?.key ?? ''), String(body?.alias ?? '').slice(0, 40));
      return r?.ok ? { ok: true, result: r } : { ok: false, error: r?.note || '改名失败' };
    }

    if (name === 'people' && method === 'POST') {
      const m = engine.memory;
      if (!m) return { ok: false, error: '记忆没开' };
      const action = String(body?.action ?? '');
      const openid = String(body?.openid ?? '');
      if (action === 'note') return { ok: true, result: m.notePerson(openid, body.note ?? '') };
      if (action === 'addFact') return { ok: true, result: m.addPersonFact(openid, body.text ?? '') };
      if (action === 'removeFact') return { ok: true, result: m.removePersonFact(openid, body.text ?? '') };
      if (action === 'remove') return { ok: true, result: m.removePerson(openid) };
      return { ok: false, error: `未知 action：${action}` };
    }

    if (name === 'groups' && method === 'POST') {
      const m = engine.memory;
      if (!m) return { ok: false, error: '记忆没开' };
      const action = String(body?.action ?? 'save');
      const openid = String(body?.openid ?? '').trim();
      if (!openid) return { ok: false, error: '缺 openid' };
      if (action === 'save') {
        const patch = {};
        for (const k of ['name', 'culture', 'notice']) if (body[k] !== undefined) patch[k] = body[k];
        return { ok: true, result: m.updateGroup(openid, patch) };
      }
      if (action === 'remove') return { ok: true, result: { ok: m.removeGroup(openid) } };
      return { ok: false, error: `未知 action：${action}` };
    }

    if (name === 'memes' && method === 'GET') {
      const ms = engine.memes;
      if (!ms) return { ok: false, error: '表情库没开' };
      const key = q.get('key') || '';
      return { ok: true, entries: ms.list(key), snapshot: ms.snapshot() };
    }

    if (name === 'memes' && method === 'POST') {
      const ms = engine.memes;
      if (!ms) return { ok: false, error: '表情库没开' };
      const action = String(body?.action ?? '');
      const key = String(body?.key ?? '');
      if (action === 'delete') return { ok: true, result: ms.remove(key, body.id) };
      if (action === 'update') return { ok: true, result: ms.update(key, body.id, { brief: body.brief, keywords: body.keywords, description: body.description }) };
      /**
       * 从网址加一张表情（网页上手动补充表情库）。
       *
       * 只收 http(s) 直链，不读本地文件——这个页面是给"贴个图床地址"用的，
       * 让它能读任意本地路径等于把整台机器暴露给浏览器。
       */
      if (action === 'add') {
        const url = String(body.url ?? '').trim();
        if (!/^https?:\/\//i.test(url)) return { ok: false, error: '只接受 http(s) 直链' };
        if (!key) return { ok: false, error: '缺会话 key' };
        /**
         * 必须过内网校验再下载（`checkUrl` 会拒掉私网 IP、localhost、解析到内网的域名）。
         *
         * 这是个**管理员页面**，但它监听在本机；不加这一层，任何人拿到后台 token（或
         * 后台没设 token 时，本机任何进程/浏览器）都能把 `http://127.0.0.1:7788/api/…`
         * 或云厂商 metadata 地址喂进来，让服务端替它取回内容再存成表情——典型的 SSRF。
         * 只做协议前缀正则是不够的：`http://127.0.0.1/x` 完全符合那个正则。
         */
        const { checkUrl } = await import('../lib/webtools.js');
        const gate = await checkUrl(url);
        if (!gate.ok) return { ok: false, error: gate.note };
        try {
          const res = await fetch(gate.url ?? url, {
            headers: { 'User-Agent': 'Mozilla/5.0' },
            signal: AbortSignal.timeout(20_000),
          });
          if (!res.ok) return { ok: false, error: `下载失败：HTTP ${res.status}` };
          const buf = Buffer.from(await res.arrayBuffer());
          const cap = Math.max(1, Number(engine.config?.media?.maxMB) || 10) * 1048576;
          if (buf.length > cap) return { ok: false, error: `图片太大（${Math.round(buf.length / 1024)}KB），上限 ${Math.round(cap / 1048576)}MB` };
          const { sniffExt } = await import('../lib/media.js');
          const ext = sniffExt(buf) || '.jpg';
          const mediaType =
            ext === '.png' ? 'image/png' : ext === '.gif' ? 'image/gif' : ext === '.webp' ? 'image/webp' : 'image/jpeg';
          const r = await ms.collect({
            groupKey: key,
            bytes: buf,
            mediaType,
            keywords: String(body.keywords ?? '')
              .split(/[,，、\s]+/)
              .filter(Boolean),
            brief: String(body.brief ?? '').trim(),
            description: String(body.description ?? '').trim(),
            source: 'console',
          });
          return { ok: true, result: r, duplicated: r?.duplicated === true };
        } catch (err) {
          return { ok: false, error: `加表情失败：${err?.message ?? err}` };
        }
      }
      return { ok: false, error: `未知 action：${action}` };
    }

    if (name === 'memeFile' && method === 'GET') {
      const ms = engine.memes;
      const p = ms?.pathOf?.(q.get('key') || '', q.get('id') || '');
      if (!p || !fs.existsSync(p)) return { ok: false, error: '没有这个表情文件' };
      // 直接返回图片字节（网页 <img src> 用），不是 JSON
      return { __file: p };
    }

    if (name === 'summaries' && method === 'GET') {
      const s = engine.summaries;
      if (!s) return { ok: false, error: '摘要没开' };
      const key = q.get('key') || '';
      const cur = s.get(key);
      const total = engine.archive?.all?.(key)?.length ?? 0;
      /**
       * 进度面板（原插件控制台有，这里以前完全没返回）。
       * 只看游标与轮数标记是看不出"还差多少没压"的，得配上存档总条数。
       */
      const progress = {
        total,
        cursor: Number(cur?.cursor) || 0,
        turnMark: Number(cur?.turnMark) || 0,
        turns: Number(cur?.turns) || 0,
        engineTurns: engine.turnCounts?.[key] ?? 0,
        at: Number(cur?.at) || 0,
        countFrom: Number(cur?.countFrom) || 0,
        // 游标之后还有多少条没进摘要
        pending: Math.max(
          0,
          (engine.archive?.all?.(key) ?? []).filter((r) => !cur?.cursor || r.ts > cur.cursor).length,
        ),
      };
      return {
        ok: true,
        current: s.rawEntry(key),
        // get() 返回的是整条记录，不是字符串 —— 直接塞进 textarea 会显示 [object Object]
        text: cur?.text ?? '',
        volumes: s.allVolumesOf(key).map((v) => ({
          ...v,
          /**
           * `chars` 原来是页面自己算的，但卷对象里没有这个字段 → 永远显示 `0 字`。
           * 原插件在产出侧（`_extract/dsh-qq-channel/lib/summarizer.js:651`）就写了 `chars`，
           * 独立版的 summarizer 漏了。这里兜底补上，历史数据（磁盘里已有的旧卷）也能对上。
           */
          chars: Number.isFinite(v.chars) ? v.chars : String(v.text ?? '').length,
        })),
        deprecated: s.isDeprecated(key),
        /**
         * 更早的纪要（摘要的摘要）：它进 system 上下文、每轮都占 token，
         * 所以后台要能看见"压了几段、每段多长、合并过几次"。
         */
        epochs: s.epochsOf(key),
        progress,
        // 被覆盖过的旧版摘要（只留档，模型看不到）
        history: s.history?.enabled ? s.history.list(key, { limit: 50 }) : [],
      };
    }

    if (name === 'summaries' && method === 'POST') {
      const s = engine.summaries;
      if (!s) return { ok: false, error: '摘要没开' };
      const action = String(body?.action ?? '');
      const key = String(body?.key ?? '');
      if (action === 'save') {
        /**
         * 空文本不能保存（原插件 `lib/console-route.js:414-429` 同语义）。
         *
         * `set()` 里 `if (!body) return false`，所以旧代码把 textarea 清空后点保存
         * 看起来"保存成功"，实际什么都没写进去；而模型那边还以为摘要被清掉了。
         * 要清空应该走「废弃」或「删除」，不是留一个空白摘要。
         */
        const text = String(body?.text ?? '').trim();
        if (!text) return { ok: false, error: '摘要不能为空（要清空请用「废弃」或「删除」）' };
        const e = s.rawEntry(key) ?? {};
        const ok = s.set(key, {
          text,
          turns: e.turns ?? 0,
          cursor: e.cursor ?? 0,
          reason: '后台手改',
          turnMark: e.turnMark ?? 0,
          by: 'manual',
        });
        return ok ? { ok: true } : { ok: false, error: '保存失败' };
      }
      if (action === 'seal') return { ok: true, result: s.sealNow(key, { reason: '后台封卷' }) };
      if (action === 'deprecate') return { ok: true, result: s.setDeprecated(key, Boolean(body.on)) };
      if (action === 'deprecateVolume') return { ok: true, result: s.setVolumeDeprecated(key, Number(body.idx), Boolean(body.on)) };
      if (action === 'reset') {
        /**
         * 「清空计数」只动计数，**不动摘要内容、也不动游标**。
         *
         * 以前调 `touch(key, {cursor: 0, ...})`，而 `touch()` 的游标是
         * `Math.max(新值, 旧值)` 只前进不后退——传 0 完全没效果；就算有效果，
         * 把游标归零也会让下一轮从存档头部重新取消息，计数口径全乱。
         * 正确入口是 `resetCount()`（`lib/summarizer.js:758-781`），以前全项目零调用。
         */
        const ok = s.resetCount(key, { ts: Date.now(), turns: engine.turnCounts?.[key] ?? 0 });
        return ok ? { ok: true, note: '已清空计数（摘要内容与游标都没动）' } : { ok: false, error: '重置失败' };
      }
      if (action === 'revive') return { ok: true, result: s.setDeprecated(key, false) };
      if (action === 'delete') {
        /**
         * 彻底不要这条摘要（不是废弃）：游标保留，消息不会重复压。
         *
         * 旧版写的是 `text: '无'`，想用"无"当墓碑；但 `get()` 只把**空串**
         * 当作"没有摘要"，`'无'` 是真文本——于是模型每轮都能看到
         * `【长期摘要】… 无`，还会在下次摘要时作为「已有摘要」喂回去。
         * 这里跟 `touch()` 走同一套：正文清空、游标和轮数保留。
         */
        const e = s.rawEntry(key) ?? {};
        const ok = s.touch(key, { cursor: e.cursor ?? 0, turnMark: e.turnMark ?? 0, turns: e.turns ?? 0, reason: '后台删除', text: '' });
        return ok ? { ok: true, note: '已删除（游标保留，消息不会重复压）' } : { ok: false, error: '删除失败' };
      }
      return { ok: false, error: `未知 action：${action}` };
    }

    if (name === 'reminders' && method === 'GET') {
      const r = engine.reminders;
      if (!r) return { ok: false, error: '提醒没开' };
      const { statusOf, statusLabel } = await import('../lib/reminders.js');
      /**
       * `key` 留空 = 看**所有会话**的定时任务（原插件 `page.html:420-444` 的
       * `remindShowAll()`）。以前强制按 key 过滤，用户没法一次看到全部。
       */
      const key = q.get('key') || '';
      const items = r.list(key, { only: q.get('only') || '' });
      return {
        ok: true,
        key,
        items: items.map((x) => ({ ...x, status: statusLabel(x), statusCode: statusOf(x) })),
      };
    }

    if (name === 'reminders' && method === 'POST') {
      const r = engine.reminders;
      if (!r) return { ok: false, error: '提醒没开' };
      const action = String(body?.action ?? '');
      if (action === 'add') {
        const res = r.add({
          key: String(body.key ?? ''),
          owner: '',
          at: Number(body.at) || 0,
          kind: String(body.kind ?? 'wake'),
          text: String(body.text ?? ''),
          markdown: body.markdown === true,
          mention: String(body.mention ?? ''),
        });
        return res?.ok ? { ok: true, result: res } : { ok: false, error: res?.note || '加不上' };
      }
      if (action === 'remove') return { ok: true, result: r.remove(body.id, { by: 'manual' }) };
      if (action === 'update') return { ok: true, result: r.update(body.id, { text: body.text, at: body.at, kind: body.kind }, { by: 'manual' }) };
      return { ok: false, error: `未知 action：${action}` };
    }

    if (name === 'action' && method === 'POST') {
      const action = String(body?.action ?? '');
      if (action === 'reconnect') {
        const r = await engine.reconnect?.();
        return r ?? { ok: true, note: '正在重连 QQ 网关' };
      }
      if (action === 'resetSession') {
        const key = String(body?.key ?? '');
        engine.sessions.dispose(key);
        engine.buffers.delete(key);
        return { ok: true, note: `已丢弃会话 ${key}（下一轮从空上下文开始）` };
      }
      /**
       * 「换新会话」（原插件 `lib/client.js:1118-1144` 的按钮）。
       *
       * 和 `resetSession` 的区别：这里走 `sessions.rotate()`，会先把当前会话
       * 归档成旧会话（`stats.rotated` +1），下一轮 `ensure()` 拿到的是新 id，
       * 首轮自动补【我记得的事】/【开局快照】。直接 dispose 是"把上下文扔了"，
       * 模型会觉得"刚才聊的突然全忘了"，没有任何过渡。
       */
      if (action === 'rotateSession') {
        const key = String(body?.key ?? '');
        if (!key) return { ok: false, error: '缺少会话 key' };
        const before = engine.sessions.get(key);
        if (before?.busy) return { ok: false, error: '这个会话正在跑一轮，等它结束再换' };
        const r = engine.sessions.rotate(key);
        if (!r) {
          // 没有存活会话（空闲已回收 / 还没开始聊）：建一条新的就行
          engine.sessions.ensure({
            key,
            scene: key.startsWith('c2c:') ? 'c2c' : 'group',
            targetId: key.replace(/^(c2c|group):/, ''),
          });
          return { ok: true, note: '当前没有存活会话，已新建一条' };
        }
        return { ok: true, note: `已换新会话：${r.old.id} → ${r.fresh.id}` };
      }
      if (action === 'summarizeNow') {
        const key = String(body?.key ?? '');
        const r = await engine.runSummary(key, { reason: '后台手动', force: true });
        return { ok: true, result: r };
      }
      if (action === 'restart') {
        if (onRestart) {
          setTimeout(() => onRestart(), 200);
          return { ok: true, note: '进程即将重启' };
        }
        return { ok: false, error: '不支持自重启' };
      }
      /**
       * 清空某个会话的流水记忆（`kind:'event'`）。
       *
       * 为什么不做成"删全部"：网页后台本来就能一条一条删，这里补的是批量清
       * 压测垃圾的入口。只动 `event` 一类，fact/pref/episode/persona 一条不碰 ——
       * 手滑点一下不至于把有用的记忆全清掉。
       */
      if (action === 'purgeEvents') {
        const key = String(body?.key ?? '').trim();
        if (!key) return { ok: false, error: '必须指定会话（不能一次清掉所有会话的流水）' };
        if (!engine.memory) return { ok: false, error: '记忆功能没开' };
        const n = engine.memory.removeByKind(key, 'event');
        return { ok: true, removed: n, note: n ? `清掉了 ${n} 条流水记忆` : '这个会话没有流水记忆' };
      }
      return { ok: false, error: `未知 action：${action}` };
    }

    /**
     * ---- 插件（`plugins/` 目录里那些功能）----
     *
     * 约定：`/api/plugins` 读列表、`/api/pluginConfig` 改配置、
     * `/api/pluginsReload` 重新扫描；插件自己的接口挂在
     * `/api/plugin/<插件id>/<路由>`，由插件 `registerWeb()` 注册。
     *
     * 这些接口全部走可选的 `engine.plugins` —— 引擎没起来时后台照样能开，
     * 只是列表是空的。
     */
    if (name === 'plugins' && method === 'GET') {
      const host = engine?.plugins;
      return {
        ok: true,
        dir: host?.dir ?? '',
        dataDir: host?.dataRoot ?? '',
        list: host?.list?.() ?? [],
        note: host ? '' : '引擎还没启动，插件状态暂不可用',
      };
    }
    if (name === 'pluginConfig' && method === 'POST') {
      const host = engine?.plugins;
      if (!host) return { ok: false, error: '引擎还没启动' };
      const id = String(body?.id ?? '').trim();
      const r = host.setConfigOf(id, body?.config ?? {});
      if (!r.ok) return r;
      return { ok: true, config: r.config, enabled: r.enabled, status: r.status, error: r.error ?? '' };
    }
    if (name === 'pluginEnable' && method === 'POST') {
      const host = engine?.plugins;
      if (!host) return { ok: false, error: '引擎还没启动' };
      const id = String(body?.id ?? '').trim();
      const on = body?.enabled === true;
      const r = host.setEnabled(id, on);
      if (r?.ok && !on) return { ok: true, enabled: false, status: r.status, note: `已关闭 <${id}>（工具、提示词、后台接口都不再生效，随时可以再打开）` };
      if (r?.ok) return { ok: true, enabled: true, status: r.status, error: r.error ?? '', note: `已打开 <${id}>` };
      return r ?? { ok: false, error: '开关失败' };
    }
    if (name === 'pluginsReload' && method === 'POST') {
      const host = engine?.plugins;
      if (!host) return { ok: false, error: '引擎还没启动' };
      await host.reload();
      return { ok: true, list: host.list(), note: '已重新扫描' };
    }
    if (name.startsWith('plugin/')) {
      const host = engine?.plugins;
      const key = name.slice('plugin/'.length);
      const hit = host?.web?.().get(key);
      if (!hit) return { ok: false, error: `插件接口没找到：${key}` };
      const out = await hit.handler(body ?? {}, { engine, config: engine?.config ?? config, plugin: hit.rec.config });
      return out ?? { ok: true };
    }

    return undefined;
  }

  function publicConfig() {
    /**
     * 读**引擎当前**的配置，不要读 `startConsole` 启动时捕获的那个引用。
     *
     * `saveConfig` 的做法是 `state.config = normalize(deepMerge(...))`——换了个新对象，
     * 捕获的 `config` 就永远停在启动那一刻。症状：后台保存成功、引擎也真的热生效了，
     * 但页面一刷新又显示旧值，用户以为"改了没保存上"。
     */
    const c2 = JSON.parse(JSON.stringify(engine?.config ?? config));
    // 密钥脱敏：前端只看得到"有没有填"
    if (c2.appSecret) c2.appSecret = mask(c2.appSecret);
    if (c2.model?.apiKey) c2.model.apiKey = mask(c2.model.apiKey);
    if (c2.model?.vision?.apiKey) c2.model.vision.apiKey = mask(c2.model.vision.apiKey);
    if (c2.model?.summary?.apiKey) c2.model.summary.apiKey = mask(c2.model.summary.apiKey);
    if (c2.console?.token) c2.console.token = mask(c2.console.token);
    /**
     * 工作区路径不是配置项，是**算出来的**（数据目录下的 `workspace/`）。
     * 设置页要显示它（"模型写出来的文件到底落在哪"），所以单独带一个字段；
     * 用 `__` 前缀标出"只读、不是配置键"，免得被保存逻辑当成真配置写回去。
     */
    c2.__workspace = engine?.dirConfig?.workspace ?? '';
    return c2;
  }

  return new Promise((resolve, reject) => {
    server.once('error', (err) => {
      log(`网页后台启动失败：${err?.message ?? err}`);
      reject(err);
    });
    server.listen(port, host, () => {
      // `port: 0` 时真实端口由系统分配，只能从 address() 拿
      const actual = server.address()?.port ?? port;
      const base = `http://${host === '0.0.0.0' ? '127.0.0.1' : host}:${actual}/`;
      if (host === '0.0.0.0') log(`后台监听 0.0.0.0:${actual}：本机用下面的地址，局域网用 http://<本机IP>:${actual}/`);
      /**
       * 日志和"自动打开浏览器"要用**带 token 的**地址。
       *
       * 配了 `console.token` 之后页面本身也要鉴权，不带 token 打开就是 401；
       * 用户看到日志里那个地址点进去打不开，只会以为后台坏了。
       */
      const tk = String(c.token ?? '').trim();
      const url = tk ? `${base}?token=${encodeURIComponent(tk)}` : base;
      log(`网页后台：${url}`);
      resolve({
        url,
        server,
        close: () =>
          new Promise((done) => {
            /**
             * 先掐掉 keep-alive 连接再关。
             *
             * `server.close()` 只是"不再接受新连接"，已建立的空闲连接会一直挂着；
             * 客户端（undici / fetch）会把这条连接留在池里，等我们关了 server
             * 之后再拿它发请求，就得到 `ECONNRESET` —— 自检脚本连着起停三个实例时
             * 就是这么炸的，看起来像"服务端崩了"，其实是复用了已死的套接字。
             */
            try {
              server.closeAllConnections?.();
            } catch {
              /* 老版本 Node 没有这个方法 */
            }
            server.close(() => done());
          }),
      });
    });
  });
}

function mask(s) {
  const str = String(s);
  if (str.length <= 8) return '****';
  return `${str.slice(0, 4)}****${str.slice(-4)}`;
}

/**
 * 把请求里的脱敏值剔掉（见 `POST /api/config` 的注释）。
 *
 * 只处理"值"，不动数组；对象里某一项被剔掉就等于"这次不改它"，
 * `deepMerge()` 会保留原值。
 *
 * **只认密钥字段，不要按 `****` 一刀切**：
 * 上一版是 `if (typeof v === 'string' && v.includes('****')) continue;`，
 * 于是 `botName: '鱼****鱼'`、`persona: '喜欢用 **** 强调'` 这类**正常文本**也会被
 * 当成脱敏值丢掉——用户改完昵称点保存，保存成功、重启后昵称又变回原来的，
 * 页面上完全看不出来发生了什么。脱敏串只会出现在这几个密钥位置
 * （`mask()` 的调用点见 `publicConfig()`），所以只按**字段名**判定。
 */
function stripMasked(input) {
  // 密钥字段名表：`mask()` 只用在 apiKey / appSecret / token 这几类位置
  const SECRET_KEYS = new Set(['apikey', 'appsecret', 'token', 'secret', 'password']);
  /** 这个字段名是不是存放密钥的。大小写不敏感，覆盖 `apiKey` / `appSecret` / `token`。 */
  const isSecretKey = (k) => SECRET_KEYS.has(String(k ?? '').toLowerCase());

  const walk = (node) => {
    if (Array.isArray(node)) return node.map(walk);
    if (!node || typeof node !== 'object') return node;
    const out = {};
    for (const [k, v] of Object.entries(node)) {
      if (typeof v === 'string' && v.includes('****') && isSecretKey(k)) continue;
      if (v && typeof v === 'object') {
        const sub = walk(v);
        // 子对象被整个剔空时也丢掉，避免把 `{qq:{}}` 这种空壳并进去
        if (sub && typeof sub === 'object' && !Array.isArray(sub) && !Object.keys(sub).length) continue;
        out[k] = sub;
        continue;
      }
      out[k] = v;
    }
    return out;
  };
  return walk(input);
}

function sendJson(res, code, obj) {
  if (!res || res.headersSent) return;
  const text = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(text);
}

function sendFile(res, file) {
  if (!res || res.headersSent) return;
  try {
    const buf = fs.readFileSync(file);
    const ext = path.extname(file).toLowerCase();
    const mime =
      { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp' }[ext] ||
      'application/octet-stream';
    res.writeHead(200, { 'content-type': mime, 'cache-control': 'max-age=3600' });
    res.end(buf);
  } catch {
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('not found');
  }
}

function readBody(req) {
  return new Promise((resolve) => {
    if (req.method === 'GET' || req.method === 'HEAD') return resolve(null);
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > 4 * 1024 * 1024) {
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve(null);
      try {
        resolve(JSON.parse(raw));
      } catch {
        resolve({ __raw: raw });
      }
    });
    req.on('error', () => resolve(null));
  });
}
