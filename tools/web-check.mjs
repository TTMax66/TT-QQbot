/**
 * 联网工具的离线自检。
 *
 *   node tools/web-check.mjs
 *
 * 为什么不真联网：真的打 `cn.bing.com` 测出来的结果取决于**对方今天是否可达**，
 * 那种测试会在网络抖动时红、在别人机器上红，最后大家都学会忽略它。
 * 这里拦 `globalThis.fetch` 喂假响应，只测自己的逻辑：
 *
 *  · Bing RSS 的解析（CDATA、HTML 片段、缺字段）
 *  · `webFetch` 遇到「HTTP 200 但是 JS 跳转桩」时跟一层 meta refresh
 *  · 四级链的降级顺序与最后的报错文案（能不能看出卡在哪）
 *  · 重定向仍然逐跳校验（防 SSRF 回归）
 *
 * 真联通的验证是另一回事：`node tools/web-live.mjs`（手动跑，不算进自检）。
 */
import { webFetch, webSearch, htmlToText } from '../src/lib/webtools.js';

let bad = 0;
let checks = 0;
const report = (ok, label, note) => {
  checks += 1;
  if (!ok) bad += 1;
  console.log(`${ok ? '✓' : '✗'} ${label}${note ? ` → ${String(note).slice(0, 110)}` : ''}`);
};

/** 按 URL 前缀排一个假响应表；没命中的一律 404，便于发现"悄悄多打了一次"。 */
function stubFetch(table) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const href = String(url);
    calls.push(href);
    for (const [match, make] of table) {
      if (href.includes(match)) return make(href, init);
    }
    return new Response('not stubbed', { status: 404, headers: { 'content-type': 'text/plain' } });
  };
  return calls;
}

const html = (body, status = 200) =>
  new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8' } });
const xml = (body, status = 200) =>
  new Response(body, { status, headers: { 'content-type': 'application/xml; charset=utf-8' } });

const realFetch = globalThis.fetch;

// ---------------------------------------------------------------- Bing RSS
{
  const rss = `<?xml version="1.0"?><rss><channel>
    <item>
      <title>DeepSeek 缓存文档</title>
      <link>https://api-docs.deepseek.com/zh-cn/guides/kv_cache</link>
      <description><![CDATA[<b>前缀缓存</b> 命中率 &amp; 计费]]></description>
    </item>
    <item>
      <title><![CDATA[第二条 <em>带标签</em>]]></title>
      <link>https://example.com/2</link>
      <description>纯文本描述 &#x4E2D;文</description>
    </item>
    <item><title>只有标题</title></item>
  </channel></rss>`;
  stubFetch([['cn.bing.com/search', () => xml(rss)]]);
  const r = await webSearch({ query: 'deepseek 缓存', limit: 5 });
  report(r.ok === true, 'Bing RSS：搜到了', r.note);
  report(r.engine === 'Bing', 'Bing RSS：engine 标记是 Bing', r.engine);
  report(r.results?.length === 3, 'Bing RSS：三条都解析出来', r.results?.length);
  report(r.results?.[0]?.title === 'DeepSeek 缓存文档', 'Bing RSS：标题原样');
  report(
    r.results?.[0]?.snippet === '前缀缓存 命中率 & 计费',
    'Bing RSS：CDATA + HTML 标签 + 实体都清掉',
    r.results?.[0]?.snippet,
  );
  report(
    r.results?.[1]?.title === '第二条 带标签',
    'Bing RSS：CDATA 里的标签也清掉',
    r.results?.[1]?.title,
  );
  report(
    r.results?.[1]?.snippet.includes('中'),
    'Bing RSS：十六进制实体 &#x4E2D; 解得出来',
    r.results?.[1]?.snippet,
  );
  report(r.results?.[2]?.url === '', 'Bing RSS：缺 link 的条目不崩，url 为空');
  report(String(r.text ?? '').includes('1. DeepSeek 缓存文档'), 'Bing RSS：渲染成编号列表', r.text?.slice(0, 40));
}

// ------------------------------------------------- 空 RSS 要降级，不能当成搜到
{
  stubFetch([
    ['cn.bing.com/search', () => xml('<?xml version="1.0"?><rss><channel></channel></rss>')],
    ['api.duckduckgo.com', () => new Response('{"AbstractText":"","RelatedTopics":[]}', { status: 200, headers: { 'content-type': 'application/json' } })],
    ['html.duckduckgo.com', () => html('<html><body>nothing</body></html>')],
  ]);
  const r = await webSearch({ query: 'x', limit: 3 });
  report(r.ok === false, 'RSS 空 + DDG 空：整体返回失败', r.ok);
  report(
    r.note.includes('Bing') && r.note.includes('DDG'),
    '**失败原因里逐层列出试过什么**',
    String(r.note).replace(/\n/g, ' '),
  );
}

// ------------------------------------------------- DDG 摘要接口作为第二级
{
  stubFetch([
    ['cn.bing.com/search', () => xml('<rss><channel></channel></rss>')],
    [
      'api.duckduckgo.com',
      () =>
        new Response(
          JSON.stringify({
            Heading: '话题',
            AbstractText: '摘要正文',
            AbstractURL: 'https://example.com/a',
            RelatedTopics: [{ Text: '相关 1', FirstURL: 'https://example.com/1' }],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        ),
    ],
  ]);
  const r = await webSearch({ query: 'x', limit: 5 });
  report(r.ok === true, 'DDG 摘要接口能兜住（Bing 空时）', r.engine);
  report(r.engine === 'DuckDuckGo', '降级到 DDG 时 engine 也要标对', r.engine);
  report(r.results?.length === 2, 'DDG：摘要 + 相关话题各一条', r.results?.length);
}

// ---------------------------------------------------------------- 自建接口优先
{
  /**
   * 主机名必须用**真能解析成公网 IP** 的：`checkUrl` 会先 `dns.lookup`，
   * 用 `searx.local` 这种假名字会先被「不允许访问内网主机」拦掉，
   * 测的就不是"优先级"而是"拦截"了。`example.com` 是稳定的公网域名。
   */
  const calls = stubFetch([
    ['example.com/search', () =>
      new Response(JSON.stringify({ results: [{ title: 'T', url: 'https://e.com', content: 'C' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    ],
    ['cn.bing.com/search', () => xml('<rss><channel><item><title>不该用到</title></item></channel></rss>')],
  ]);
  const r = await webSearch({ query: 'x', limit: 3, endpoint: 'https://example.com/search' });
  report(r.ok === true && r.engine === '自建接口', '自建接口优先', r.engine);
  report(r.results?.[0]?.title === 'T', '自建接口的结果字段映射对', r.results?.[0]?.title);
  report(!calls.some((u) => u.includes('cn.bing.com')), '自建接口成功时不该再去打 Bing');
}

// ------------------------------------------ 百度那种「200 但是 JS 跳转桩」
{
  /**
   * 真实百度的行为（`_dbg2.mjs` 实测）：
   *  · `https://www.baidu.com` → 227 字节，只有 `location.replace(...)` 桩，
   *    noscript 里的 meta 指向 **http**
   *  · `http://www.baidu.com`  → 715KB 真正的首页
   *
   * 也就是说**降级到 http 是唯一能拿到内容的路径**，不能一刀切禁止。
   * 正确的做法：先试同主机 https（多数站是桩写错了），空才退回 http 并标注降级。
   */
  const stub = `<html><head><script>location.replace(location.href.replace("https://","http://"))</script>
    <noscript><meta http-equiv="refresh" content="0;url=http://www.baidu.com/real"></noscript></head>
    <body></body></html>`;

  // 情形 A：https 版也是空（百度就是这样）→ 必须退回 http
  {
    const calls = stubFetch([
      ['https://www.baidu.com/real', () => html('<html><body><script>x()</script></body></html>')],
      ['http://www.baidu.com/real', () => html('<html><body><h1>真页面</h1><p>正文在这里</p></body></html>')],
      ['www.baidu.com', () => html(stub)],
    ]);
    const r = await webFetch({ url: 'https://www.baidu.com' });
    report(r.ok === true, '跳转桩：整体成功', r.note);
    report(String(r.text ?? '').includes('正文在这里'), '**https 空时退回 http 拿到真内容**', r.text?.slice(0, 40));
    report(String(r.note ?? '').includes('降级'), '**降级要在 note 里说明（内容没加密传输）**', r.note);
    report(r.url === 'http://www.baidu.com/real', '返回的 url 是降级后的地址', r.url);
    report(calls.some((u) => u.startsWith('https://www.baidu.com/real')), '先试过 https 版才降级');
  }

  // 情形 B：桩写错了，https 版其实有内容 → 不该降级
  {
    const calls = stubFetch([
      ['https://www.baidu.com/real', () => html('<html><body><p>https 就有内容</p></body></html>')],
      ['http://www.baidu.com/real', () => html('<html><body><p>http 版本</p></body></html>')],
      ['www.baidu.com', () => html(stub)],
    ]);
    const r = await webFetch({ url: 'https://www.baidu.com' });
    report(String(r.text ?? '').includes('https 就有内容'), '**https 有内容时不降级**', r.text?.slice(0, 40));
    report(!calls.some((u) => u.startsWith('http://')), '**没走到 http 那一步**', calls.join(' | '));
    report(!String(r.note ?? '').includes('降级'), '没降级就不该说降级', r.note);
  }

  // 情形 C：**桩的目标就是当前地址本身**（真实百度就是这种）
  {
    /**
     * 真实百度的桩写的是 `location.replace(location.href.replace("https://","http://"))`，
     * meta 里是 `http://www.baidu.com/` —— 只在末尾少一个 `/` 的差别。
     * 而「先试 https 版」会把 `http://www.baidu.com/` 又换回 `https://www.baidu.com/`，
     * 正好等于当前地址。不跳过自己就会无限递归，收到 RangeError。
     *
     * 之前这里没测，于是测试全绿、真实网络一跑就炸。
     */
    const sameUrlStub = `<html><head><script>location.replace(1)</script>
      <noscript><meta http-equiv="refresh" content="0;url=http://www.baidu.com/"></noscript></head>
      <body></body></html>`;
    const calls = stubFetch([
      ['https://www.baidu.com/', () => html(sameUrlStub)],
      ['http://www.baidu.com/', () => html('<html><body><p>http 才是真页面</p></body></html>')],
    ]);
    let r;
    let err = '';
    try {
      r = await webFetch({ url: 'https://www.baidu.com' });
    } catch (e) {
      err = `${e.name}: ${e.message}`;
    }
    report(!err, '**桩指向自己的地址时不会无限递归**', err);
    report(r?.ok === true && String(r.text ?? '').includes('http 才是真页面'), '跳到 http 拿到内容', r?.text?.slice(0, 30));
    report(r?.url === 'http://www.baidu.com/', '最终 url 是 http 版', r?.url);
    report(
      String(r?.note ?? '').includes('降级') && String(r?.note ?? '').includes('http://'),
      '**note 说的地址要和最终 url 一致**（不能自称 https）',
      r?.note,
    );
    report(calls.filter((u) => u === 'https://www.baidu.com/').length === 1, '当前地址只请求了一次（没有反复自打）', calls.join(' | '));
  }
}

// --------------------------------------- 桩后面还是空的：要如实说空，别假装成功
{
  stubFetch([['www.baidu.com', () => html('<html><body><script>x()</script></body></html>')]]);
  const r = await webFetch({ url: 'https://www.baidu.com' });
  report(r.ok === true, '纯空页：HTTP 成功就仍算 ok');
  report(String(r.text ?? '') === '', '纯空页：text 就是空', JSON.stringify(r.text));
  report(String(r.note).includes('空'), '**纯空页要给出「是空的」提示**', r.note);
}

// ------------------------------------------------ 重定向仍然逐跳校验（防 SSRF）
{
  /**
   * 起点主机名也必须真能解析（`checkUrl` 会先查 DNS）。
   * 路径写成 `/jump` 以便和上面「自建接口」那个用例区分开——
   * 桩是按 URL 子串匹配的，`example.com` 同时被两组用到，只靠路径分开。
   */
  let followed = false;
  stubFetch([
    [
      'example.com/jump',
      () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:6379/' } }),
    ],
    ['127.0.0.1', () => {
      followed = true;
      return html('secret');
    }],
  ]);
  const r = await webFetch({ url: 'https://example.com/jump' });
  report(r.ok === false, '**公网 302 到 127.0.0.1 必须拦住**', r.note);
  report(followed === false, '**被拦的重定向根本没发出去**');
  report(String(r.note).includes('跳转目标被拒'), '拦截原因是「跳转目标被拒」', r.note);
}

// ---------------------------------------------------------------- htmlToText
report(htmlToText('<p>a</p><p>b</p>') === 'a\nb', 'htmlToText 段落换行');
report(htmlToText('<script>bad()</script>ok') === 'ok', 'htmlToText 去掉 script 内容');
report(htmlToText('<noscript>n</noscript>x') === 'x', 'htmlToText 去掉 noscript');
report(htmlToText('a&amp;b&#x4E2D;') === 'a&b中', 'htmlToText 实体解码（&amp; 和 &#x）');

globalThis.fetch = realFetch;
console.log(`\n共 ${checks} 项，${bad ? `${bad} 项失败` : '全部通过'}`);
process.exit(bad ? 1 : 0);
