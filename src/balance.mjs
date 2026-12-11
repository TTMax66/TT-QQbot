/**
 * 查 API Key 的余额。
 *
 * 目前只有 DeepSeek 官方有公开的余额接口：
 *   `GET https://api.deepseek.com/user/balance` → `{ is_available, balance_infos:[{currency,total_balance,...}] }`
 * （https://api-docs.deepseek.com/zh-cn/api/get-user-balance ）
 *
 * 其它家（OpenAI、各种中转网关）没有统一接口，硬去猜一个只会得到 404。
 * 所以这里按**地址是否指向 DeepSeek 官方**来决定支不支持，不支持就明确说
 * 「该提供商不支持查询余额」，而不是报一个看不懂的错误。
 */

const DEEPSEEK_HOSTS = ['api.deepseek.com', 'api.deepseek.ai'];

/** 这个 baseUrl 是不是 DeepSeek 官方。 */
export function isDeepSeek(baseUrl) {
  try {
    const u = new URL(String(baseUrl ?? '').trim());
    return DEEPSEEK_HOSTS.includes(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

/** `https://api.deepseek.com/v1` → `https://api.deepseek.com/user/balance` */
function balanceUrl(baseUrl) {
  const base = String(baseUrl ?? '').trim().replace(/\/+$/, '');
  try {
    const u = new URL(base);
    // 去掉类比 `/v1`、`/v1/chat/completions` 这种尾巴：余额接口挂在根上
    u.pathname = '/user/balance';
    u.search = '';
    return u.toString();
  } catch {
    return '';
  }
}

const cache = new Map();
const CACHE_MS = 60_000;

/**
 * 查一次余额（带 60 秒缓存，网页每 30 秒刷一次也不会把接口打爆）。
 *
 * @param {object} opts
 * @param {string} opts.baseUrl
 * @param {string} opts.apiKey
 * @param {boolean} [opts.force] 忽略缓存
 * @param {number} [opts.timeoutMs] 超时（默认 15 秒；模型查状态时给短一点，别拖住这一轮）
 * @returns {Promise<{ok:boolean, supported:boolean, note?:string, available?:boolean, balances?:Array, at?:number}>}
 */
export async function getBalance({ baseUrl = '', apiKey = '', force = false, timeoutMs = 15000 } = {}) {
  const key = String(apiKey ?? '').trim();
  const base = String(baseUrl ?? '').trim();
  const ck = `${base}|${key.slice(-8)}`;

  if (!isDeepSeek(base)) {
    return {
      ok: false,
      supported: false,
      note: '该提供商不支持查询余额（目前只有 DeepSeek 官方开放了余额接口）',
    };
  }
  if (!key) {
    return { ok: false, supported: true, note: '还没填 API Key' };
  }

  const hit = cache.get(ck);
  if (!force && hit && Date.now() - hit.at < CACHE_MS) return hit;

  const url = balanceUrl(base);
  const ctrl = new AbortController();
  const wait = Math.max(1000, Math.min(60000, Number(timeoutMs) || 15000));
  const timer = setTimeout(() => ctrl.abort(), wait);
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
      signal: ctrl.signal,
    });
    const text = await res.text();
    if (!res.ok) {
      // 401 是 key 错，429 是打太快，别都笼统说"查不到"
      const hint =
        res.status === 401
          ? 'API Key 无效'
          : res.status === 403
            ? '这个 Key 没有查余额的权限'
            : res.status === 429
              ? '查得太频繁，稍后再试'
              : `接口返回 ${res.status}`;
      return { ok: false, supported: true, note: `查不到余额：${hint}`, at: Date.now() };
    }
    const json = JSON.parse(text);
    const infos = Array.isArray(json?.balance_infos) ? json.balance_infos : [];
    const balances = infos.map((x) => ({
      currency: String(x?.currency ?? ''),
      total: Number(x?.total_balance ?? 0),
      granted: Number(x?.granted_balance ?? 0),
      toppedUp: Number(x?.topped_up_balance ?? 0),
    }));
    const out = {
      ok: true,
      supported: true,
      available: json?.is_available !== false,
      balances,
      at: Date.now(),
    };
    cache.set(ck, out);
    return out;
  } catch (err) {
    const msg = err?.name === 'AbortError' ? `超时（${Math.round(wait / 1000)} 秒没响应）` : String(err?.message ?? err);
    return { ok: false, supported: true, note: `查不到余额：${msg}`, at: Date.now() };
  } finally {
    clearTimeout(timer);
  }
}

/** 给页面/模型看的一行字：`¥12.34` 或「该提供商不支持查询余额」。 */
export function summarizeBalance(r) {
  if (!r) return '（没查）';
  if (!r.supported) return r.note ?? '该提供商不支持查询余额';
  if (!r.ok) return r.note ?? '查不到余额';
  if (!r.balances?.length) return '接口没返回余额明细';
  const txt = r.balances.map((b) => `${b.currency === 'CNY' ? '¥' : '$'}${b.total.toFixed(2)}`).join(' / ');
  return r.available === false ? `${txt}（余额不足，调用会被拒）` : txt;
}
