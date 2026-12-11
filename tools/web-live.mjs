/**
 * 真实联网冒烟（手动跑，不进自检）。
 *
 *   node tools/web-live.mjs
 *
 * 自检 `web-check.mjs` 是拦 fetch 的离线测试，证明逻辑对；
 * 这个脚本证明**今天这张网**能通。网络抖动时它红是正常的，不要进 CI。
 */
import { webSearch, webFetch } from '../src/lib/webtools.js';

let bad = 0;
const say = (ok, label, note) => {
  if (!ok) bad += 1;
  console.log(`${ok ? '✓' : '✗'} ${label}${note ? ` → ${String(note).replace(/\n/g, ' ').slice(0, 130)}` : ''}`);
};

for (const q of ['今天新闻', 'deepseek 缓存', 'python asyncio 教程']) {
  const r = await webSearch({ query: q, limit: 3 });
  say(r.ok && (r.results?.length ?? 0) > 0, `搜索「${q}」`, r.ok ? `${r.engine} × ${r.results.length}｜${r.results[0]?.title}` : r.note);
}

const b = await webFetch({ url: 'https://www.baidu.com' });
say(b.ok && String(b.text).trim().length > 0, '抓百度首页能拿到正文', b.ok ? `${b.text.length} 字｜${b.note || '直接命中'}` : b.note);
say(b.ok && String(b.url) === String(b.url) && /降级/.test(String(b.note)) === String(b.url).startsWith('http://'), 'note 里的说法和最终 url 一致', `${b.url} ｜ ${b.note}`);

const d = await webFetch({ url: 'https://api-docs.deepseek.com/zh-cn/guides/kv_cache' });
say(d.ok && String(d.text).includes('缓存'), '抓 DeepSeek 缓存文档', d.ok ? `${d.text.length} 字` : d.note);

console.log(`\n${bad ? `${bad} 项失败` : '真实网络全部通过'}`);
process.exit(bad ? 1 : 0);
