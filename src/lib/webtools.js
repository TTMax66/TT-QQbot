/**
 * 联网工具：`web_fetch` / `web_search`。
 *
 * 原插件靠宿主的 `@deepseek-ai/dsh-tool-web` 提供这两个工具（白名单里带着
 * `web_search` / `web_fetch`）。独立版自己实现，重点是**别让群友把机器人
 * 变成内网探针**：
 *
 *  1. 只允许 http/https；
 *  2. **每一跳**都做地址检查（重定向要手动跟随，`fetch` 自动跟随会绕过检查）；
 *  3. 私有网段、回环、链路本地、元数据地址（169.254.169.254）一律拒绝 ——
 *     这是 SSRF 的标准入口，`http://127.0.0.1:63460/...` 就是宿主自己的后台；
 *  4. 主机名先解析成 IP 再判，挡住 `http://localhost.some-domain/` 这类技巧
 *     （解析出来要是公网地址才放行）；
 *  5. 响应体限流（默认 1MB）、超时（默认 20 秒），HTML 去标签后截断。
 */

import dns from 'node:dns/promises';
import net from 'node:net';

export const MAX_BODY_BYTES = 1024 * 1024;
export const MAX_TEXT_CHARS = 20000;

/** 私有 / 保留网段（IPv4 + IPv6）。 */
function isPrivateIp(ip) {
  const v = String(ip ?? '');
  if (!v) return true;
  if (net.isIPv6(v)) {
    const s = v.toLowerCase();
    if (s === '::1' || s === '::') return true;
    if (s.startsWith('fc') || s.startsWith('fd')) return true; // fc00::/7
    if (/^fe[89ab]/.test(s)) return true; // fe80::/10
    if (s.startsWith('::ffff:')) return isPrivateIp(s.slice(7));
    return false;
  }
  if (!net.isIPv4(v)) return true;
  const parts = v.split('.').map(Number);
  const [a, b] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true; // 链路本地 + 云元数据
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // 组播 / 保留
  return false;
}

/** 回环地址（本机）：只有"管理员自己配的接口"才允许（见 `allowLoopback`）。 */
function isLoopbackIp(ip) {
  const v = String(ip ?? '');
  if (!v) return false;
  if (v === '::1') return true;
  if (!net.isIPv4(v)) return false;
  return v.split('.')[0] === '127';
}

const BLOCK_HOSTS = new Set([
  'localhost',
  'localhost.localdomain',
  'metadata',
  'metadata.google.internal',
  'instance-data',
  'kubernetes.default.svc',
]);

/**
 * 校验一个 URL 能不能出去。
 *
 * @param {string} raw
 * @param {object} [o]
 * @param {boolean} [o.allowLoopback] 只放行**回环地址**（127.x / ::1 / localhost）。
 *   给"后台里管理员自己填的搜索接口"用：自建 SearxNG 通常就在本机
 *   `http://127.0.0.1:8888`，一律拦掉的话自建搜索永远不可用。群友在对话里
 *   让模型访问的地址不会带这个选项，SSRF 防护不受影响。
 * @returns {Promise<{ok:true,url:URL} | {ok:false, note:string}>}
 */
export async function checkUrl(raw, { allowLoopback = false } = {}) {
  let u;
  try {
    u = new URL(String(raw ?? '').trim());
  } catch {
    return { ok: false, note: `不是合法的网址：${raw}` };
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    return { ok: false, note: `只支持 http/https，不支持 ${u.protocol}` };
  }
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return { ok: false, note: '网址里没有主机名' };
  const localHost = host === 'localhost' || host === 'localhost.localdomain';
  if (BLOCK_HOSTS.has(host) || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.localhost')) {
    if (!(allowLoopback && localHost)) return { ok: false, note: `不允许访问内网主机：${host}` };
  }
  // 直接写 IP 的情况
  if (net.isIP(host)) {
    if (isPrivateIp(host)) {
      if (allowLoopback && isLoopbackIp(host)) return { ok: true, url: u };
      return { ok: false, note: `不允许访问内网地址：${host}` };
    }
    return { ok: true, url: u };
  }
  // 域名：解析后每个地址都必须是公网
  let addrs;
  try {
    addrs = await dns.lookup(host, { all: true, verbatim: true });
  } catch (err) {
    return { ok: false, note: `域名解析失败：${host}（${err?.code ?? err?.message ?? err}）` };
  }
  if (!addrs?.length) return { ok: false, note: `域名解析不出地址：${host}` };
  for (const a of addrs) {
    if (isPrivateIp(a.address)) {
      if (allowLoopback && isLoopbackIp(a.address)) continue;
      return { ok: false, note: `域名 ${host} 指向了内网地址 ${a.address}，拒绝访问` };
    }
  }
  return { ok: true, url: u };
}

function decodeEntities(s) {
  return String(s ?? '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(Number(d)))
    .replace(/&#x([0-9a-f]+);/gi, (_, h) => String.fromCharCode(Number.parseInt(h, 16)));
}

/**
 * 找出 HTML 里的 `<meta http-equiv="refresh" content="0;url=...">` 跳转目标。
 *
 * 为什么需要：不少中文站点（百度首页就是）对非浏览器 UA 返回的是**一段 JS 跳转桩**，
 * 正文只有 `location.replace(...)`，去掉标签后一个字都不剩。这种「HTTP 200 但内容是空的」
 * 会让模型误判成"网络坏了"。桩里的 noscript 通常还带着 meta refresh，跟着走一步
 * 就能拿到真页面——只跟一层，避免跳转链把这里变成爬虫。
 */
/**
 * 取一个标签里某个属性的值。
 *
 * **不能写成 `content\s*=\s*["']([^"']+)["']`**：属性值里的引号可能和外面的不同，
 * 比如 `content="0; URL='https://…'"` 外层是双引号、里面套单引号，
 * 用「非引号字符」去截就会在内层单引号处断掉，只剩 `0; URL=`，
 * 跳转目标永远解析不出来 —— 百度那种 JS 跳转桩就正好是这个形状。
 * 所以按**实际用的那种引号**截断，没引号才取到空白为止。
 */
function attrValue(tag, name) {
  const re = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i');
  const m = re.exec(String(tag ?? ''));
  if (!m) return '';
  return m[1] ?? m[2] ?? m[3] ?? '';
}

function metaRefreshTarget(html, base) {
  const tags = String(html ?? '').match(/<meta\b[^>]*>/gi) ?? [];
  for (const tag of tags) {
    if (!/http-equiv\s*=\s*["']?refresh/i.test(tag)) continue;
    const content = attrValue(tag, 'content');
    if (!content) continue;
    const m = /url\s*=\s*(.+)$/i.exec(content);
    if (!m) continue;
    const u = m[1].trim().replace(/^['"]|['"]$/g, '');
    if (!u) continue;
    try {
      return new URL(u, base).href;
    } catch {
      /* 这个 meta 不合法，看下一个 */
    }
  }
  return '';
}

/** 粗暴但够用的 HTML → 文本。 */
export function htmlToText(html) {
  return decodeEntities(
    String(html ?? '')
      .replace(/<script[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style[\s\S]*?<\/style>/gi, ' ')
      .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
      .replace(/<!--[\s\S]*?-->/g, ' ')
      .replace(/<(br|\/p|\/div|\/li|\/tr|\/h\d)[^>]*>/gi, '\n')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/[ \t\u00a0]+/g, ' ')
    // 行首行尾的空格要去掉：`<p>a</p><p>b</p>` 会变成 "a\n b"，
    // 平白多个前导空格，拼进提示词里就是脏数据
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

async function readLimited(res, maxBytes) {
  const chunks = [];
  let total = 0;
  if (!res.body) return { buf: Buffer.alloc(0), truncated: false };
  const reader = res.body.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      chunks.push(Buffer.from(value.subarray(0, Math.max(0, maxBytes - (total - value.byteLength)))));
      try {
        await reader.cancel();
      } catch {
        /* 忽略 */
      }
      return { buf: Buffer.concat(chunks), truncated: true };
    }
    chunks.push(Buffer.from(value));
  }
  return { buf: Buffer.concat(chunks), truncated: false };
}

/**
 * 取一个网页。
 *
 * @param {object} opts
 * @param {string} opts.url
 * @param {number} [opts.timeoutMs]
 * @param {number} [opts.maxBytes]
 * @param {boolean} [opts.raw] 要原文（不转文本）
 * @param {number} [opts.depth] 内部用：JS 跳转桩跟了几层（上限 2，防自我递归）
 */
export async function webFetch({ url, timeoutMs = 20000, maxBytes = MAX_BODY_BYTES, raw = false, depth = 0, allowLoopback = false } = {}) {
  const first = await checkUrl(url, { allowLoopback });
  if (!first.ok) return first;

  const seen = new Set();
  let cur = first.url;
  let res = null;
  for (let hop = 0; hop <= 5; hop += 1) {
    seen.add(cur.href);
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), Math.max(1000, Number(timeoutMs) || 20000));
    try {
      res = await fetch(cur.href, {
        redirect: 'manual',
        signal: ac.signal,
        headers: {
          'user-agent': 'Mozilla/5.0 (compatible; qqbot-standalone/1.0)',
          accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
          'accept-language': 'zh-CN,zh;q=0.9,en;q=0.8',
        },
      });
    } catch (err) {
      clearTimeout(timer);
      const why = err?.name === 'AbortError' ? `超时（${timeoutMs}ms）` : err?.message ?? String(err);
      return { ok: false, note: `请求失败：${why}` };
    }
    clearTimeout(timer);

    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get('location');
      if (!loc) return { ok: false, note: `服务器返回 ${res.status} 却没有跳转地址` };
      let next;
      try {
        next = new URL(loc, cur);
      } catch {
        return { ok: false, note: `跳转地址不合法：${loc}` };
      }
      if (seen.has(next.href)) return { ok: false, note: '重定向绕回同一个地址，已停止' };
      const chk = await checkUrl(next.href, { allowLoopback });
      if (!chk.ok) return { ok: false, note: `跳转目标被拒：${chk.note}` };
      cur = chk.url;
      continue;
    }

    if (!res.ok) {
      return { ok: false, note: `目标站点返回 HTTP ${res.status}` };
    }

    const ctype = String(res.headers.get('content-type') ?? '');
    const { buf, truncated } = await readLimited(res, Math.max(1024, Math.min(MAX_BODY_BYTES, Number(maxBytes) || MAX_BODY_BYTES)));
    const isText = /text\/|json|xml|javascript|html/i.test(ctype) || /charset=/i.test(ctype);
    if (!isText) {
      return { ok: false, note: `这个地址返回的是 ${ctype || '二进制'}，不是网页/文本，读不了` };
    }
    const body = buf.toString('utf8');
    const text = raw || /json|xml|javascript/i.test(ctype) ? body : htmlToText(body);
    /**
     * 「HTTP 200 但正文是空壳」：跟着 meta refresh 再取一次（只跟一层）。
     *
     * 百度这类站对非浏览器 UA 返回的全是 `<script>location.replace(...)</script>`，
     * 正文为空。以前会如实回一句"（页面是空的）"，模型只能得出"联网挂了"的错误结论。
     */
    if (!raw && !text.trim() && /html/i.test(ctype)) {
      const next = metaRefreshTarget(body, cur);
      if (next && !seen.has(next)) {
        /**
         * 百度这类站有个很别扭的行为：`https://www.baidu.com` 永远只回一段
         * `location.replace(location.href.replace("https://","http://"))` 的桩，
         * 真页面**只有 http 才有**（实测：https 227 字节，http 715KB）。
         *
         * 所以分两步：
         *  1. 桩要降到 http 时，**先试同主机的 https**——多数站是反过来的，
         *     降级只是桩写错了，这时候我们不该跟着降。
         *  2. https 还是空，才退回桩本来给的 http，并在 note 里写明已降级，
         *     让模型和用户都知道这段内容不是走加密传输拿到的。
         */
        const candidates = [];
        if (cur.protocol === 'https:' && next.startsWith('http://')) {
          candidates.push(`https://${next.slice('http://'.length)}`, next);
        } else {
          candidates.push(next);
        }
        for (const target of candidates) {
          const chk = await checkUrl(target, { allowLoopback });
          if (!chk.ok) continue;
          /**
           * **跳过自己**：桩里的目标常常就是当前地址（百度 https 版把
           * `https://www.baidu.com` 换成 `http://www.baidu.com`，而"先试 https"
           * 又会把它换回原样）。不跳过的话 `webFetch` 会自我递归，
           * 一路把栈耗到底——`seen` 是每次调用各自的，拦不住跨调用。
           */
          if (chk.url.href === cur.href) continue;
          if (depth >= 2) continue;
          const inner = await webFetch({ url: chk.url.href, timeoutMs, maxBytes, raw: false, depth: depth + 1, allowLoopback });
          if (!(inner.ok && String(inner.text ?? '').trim())) continue;
          const downgraded = cur.protocol === 'https:' && chk.url.protocol === 'http:';
          return {
            ...inner,
            /**
             * note 必须和**最终**的 url 一致：`inner` 自己可能又跟了一层，
             * 它的 note 已经在描述更里层的事。降级与否按最终地址算，
             * 不然会出现"note 说 https、url 其实是 http"这种自相矛盾。
             */
            note: inner.url?.startsWith('http://') && cur.protocol === 'https:'
              ? `（原文是 JS 跳转桩，该站只在 http 上有正文，已降级跟随到 ${inner.url} ——这段内容没有加密传输）`
              : `（原文是 JS 跳转桩，已跟随到 ${inner.url}）`,
          };
        }
      }
    }
    return {
      ok: true,
      url: cur.href,
      status: res.status,
      contentType: ctype,
      bytes: buf.byteLength,
      truncated,
      /**
       * 空正文要说清楚**为什么是空的**。
       *
       * 只回一句「（页面是空的）」，模型会当成"网络坏了"——真机上就这么回了一句
       * 「联网挂了吧」。实际原因通常三种：整页是 JS 渲染的、是跳转桩没跟到、
       * 或者对方返回了极简的占位页。把字数、是否像脚本页都说出来，模型才好判断
       * 该换网址还是该告诉用户"这站得用浏览器开"。
       */
      note: text.trim()
        ? ''
        : (() => {
            const looksScript = /<script/i.test(body) && !/<body[^>]*>[\s\S]{200,}/i.test(body);
            return looksScript
              ? '（页面是空的：整页只有脚本，内容靠 JS 渲染或跳转，纯下载拿不到。换个地址，或直接让用户自己打开）'
              : '（页面是空的：对方返回了 HTTP 200，但正文一个字都没有。换个地址试试）';
          })(),
      text: text.length > MAX_TEXT_CHARS ? `${text.slice(0, MAX_TEXT_CHARS)}\n…（后面还有 ${text.length - MAX_TEXT_CHARS} 字，已截断）` : text,
    };
  }
  return { ok: false, note: '跳转次数太多（超过 5 次）' };
}

/**
 * 搜索。
 *
 * 默认走 **Bing 的 RSS 出口**（`?format=rss`）：
 *  · 返回的是干净的 XML，不像 HTML 结果页那样埋在几百 KB 脚本里；
 *  · 中文结果质量正常，`pubDate` 还能顺带给出时效性；
 *  · **不需要 API key**，不用注册、不会被额度卡住。
 *
 * 为什么不再优先 DuckDuckGo：真机上 `api.duckduckgo.com` / `html.duckduckgo.com`
 * 都是 `UND_ERR_CONNECT_TIMEOUT`（被墙），表现就是用户看到的「搜索直接 fetch failed」。
 * DDG 仍保留在链尾作为兜底——它在有代理的环境里是好的，而 Bing 在国际网络下更稳。
 *
 * 顺序：自建实例（`endpoint`）→ Bing RSS → DDG Instant Answer → DDG HTML。
 * 每一层失败都继续往下试，最后一层才把错误抛给模型。
 */
export async function webSearch({ query, limit = 6, endpoint = '', timeoutMs = 20000 } = {}) {
  const q = String(query ?? '').trim();
  if (!q) return { ok: false, note: '搜索词是空的' };
  if (q.length > 200) return { ok: false, note: '搜索词太长了（上限 200 字符）' };
  const take = Math.max(1, Math.min(10, Number(limit) || 6));
  /** 每层的失败原因都留着：最后一条报错要能让用户看出"卡在哪"。 */
  const tried = [];

  if (endpoint) {
    let u;
    try {
      u = new URL(endpoint);
    } catch {
      return { ok: false, note: `搜索接口地址不合法：${endpoint}` };
    }
    u.searchParams.set('q', q);
    u.searchParams.set('format', 'json');
    const r = await webFetch({ url: u.href, timeoutMs, raw: true, allowLoopback: true });
    if (r.ok) {
      let data = null;
      try {
        data = JSON.parse(r.text);
      } catch {
        tried.push('自建接口返回的不是 JSON');
      }
      const rows = (data?.results ?? data?.items ?? []).slice(0, take).map((it) => ({
        title: String(it.title ?? it.name ?? ''),
        url: String(it.url ?? it.link ?? ''),
        snippet: String(it.content ?? it.snippet ?? it.description ?? ''),
      }));
      if (rows.length) return { ok: true, query: q, engine: '自建接口', results: rows, text: renderRows(rows) };
      if (!tried.length) tried.push('自建接口没返回结果');
    } else {
      tried.push(`自建接口：${r.note}`);
    }
  }

  // ---- 1) Bing RSS ----
  const bing = await bingRss(q, { take, timeoutMs });
  if (bing.ok) return { ok: true, query: q, engine: 'Bing', results: bing.results, text: renderRows(bing.results) };
  tried.push(`Bing：${bing.note}`);

  // ---- 2) DDG Instant Answer ----
  const ia = await webFetch({
    url: `https://api.duckduckgo.com/?q=${encodeURIComponent(q)}&format=json&no_html=1&no_redirect=1&skip_disambig=1`,
    timeoutMs,
    raw: true,
  });
  const rows = [];
  if (ia.ok) {
    try {
      const d = JSON.parse(ia.text);
      if (d.AbstractText) rows.push({ title: d.Heading || q, url: d.AbstractURL || '', snippet: d.AbstractText });
      for (const t of d.RelatedTopics ?? []) {
        if (rows.length >= take) break;
        if (t.Text && t.FirstURL) rows.push({ title: t.Text.slice(0, 80), url: t.FirstURL, snippet: t.Text });
      }
      if (!rows.length && d.Answer) rows.push({ title: q, url: '', snippet: String(d.Answer) });
    } catch {
      /* 落到 html 兜底 */
    }
  } else {
    tried.push(`DDG 摘要接口：${ia.note}`);
  }
  if (rows.length) {
    return { ok: true, query: q, engine: 'DuckDuckGo', results: rows.slice(0, take), text: renderRows(rows.slice(0, take)) };
  }
  // 接口通了但一条都没有，也算"这一层没结果"——不记下来的话，最后的报错里
  // 只剩 Bing 的原因，看不出 DDG 其实试过了
  if (ia.ok) tried.push('DDG 摘要接口：通了但没给出结果');

  // ---- 3) DDG HTML 兜底 ----
  const hp = await webFetch({ url: `https://html.duckduckgo.com/html/?q=${encodeURIComponent(q)}`, timeoutMs });
  if (!hp.ok) {
    tried.push(`DDG 网页：${hp.note}`);
    return { ok: false, note: `没搜到结果。\n试过：${tried.join('；')}\n可以改用 web_fetch 直接打开某个具体网址。` };
  }
  const parsed = [];
  const re = /<a[^>]+class="[^"]*result__a[^"]*"[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi;
  let m;
  while ((m = re.exec(hp.text)) && parsed.length < take) {
    parsed.push({ url: decodeEntities(m[1]), title: htmlToText(m[2]).slice(0, 120), snippet: '' });
  }
  if (!parsed.length) {
    return { ok: false, note: `搜索引擎没给出结果（可能被限流了）。\n试过：${tried.join('；')}` };
  }
  return { ok: true, query: q, engine: 'DuckDuckGo', results: parsed, text: renderRows(parsed) };
}

/**
 * Bing 的 RSS 搜索出口。
 *
 * 解析用正则而不是 XML 库：这个格式是固定的 `<item><title/><link/><description/><pubDate/>`，
 * 上 XML 解析器只会多一个依赖和一堆实体转义问题。描述里偶尔有 CDATA 和 HTML 片段，
 * 统一过 `htmlToText` 清一遍。
 */
async function bingRss(q, { take = 6, timeoutMs = 20000 } = {}) {
  const r = await webFetch({
    url: `https://cn.bing.com/search?format=rss&q=${encodeURIComponent(q)}`,
    timeoutMs,
    raw: true,
  });
  if (!r.ok) return { ok: false, note: r.note };
  const items = String(r.text ?? '').match(/<item>[\s\S]*?<\/item>/gi) ?? [];
  if (!items.length) return { ok: false, note: 'RSS 里没有结果条目' };
  const pick = (xml, tag) => {
    const m = new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'i').exec(xml);
    if (!m) return '';
    const v = m[1].replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, '$1');
    return decodeEntities(v).trim();
  };
  const rows = items
    .slice(0, take)
    .map((xml) => ({
      title: htmlToText(pick(xml, 'title')).slice(0, 120),
      url: pick(xml, 'link'),
      snippet: htmlToText(pick(xml, 'description')).slice(0, 240),
    }))
    .filter((x) => x.title || x.snippet);
  if (!rows.length) return { ok: false, note: 'RSS 条目全部为空' };
  return { ok: true, results: rows };
}

function renderRows(rows) {
  return rows
    .map((r, i) => `${i + 1}. ${r.title || '(无标题)'}\n   ${r.url}\n   ${String(r.snippet ?? '').replace(/\s+/g, ' ').slice(0, 200)}`)
    .join('\n');
}
