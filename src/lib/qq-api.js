/**
 * QQ 开放平台 API v2 客户端：凭证、REST、网关。
 *
 * 这一层的所有结论都来自 `../../official-bridge/console.mjs`（真机验证过的参考实现）
 * 和 `../QQ官方机器人-踩坑笔记.md`。关键几条刻在这里，别再试错：
 *
 *  · token 走 `POST https://bots.qq.com/app/getAppAccessToken`，有效期按响应里的
 *    `expires_in` 提前刷新（不要写死 7200）；
 *  · 鉴权头是 `Authorization: QQBot <token>`（不是 Bearer）；
 *  · 网关 `wss://api.sgroup.qq.com/websocket`，op:10 里给 heartbeat_interval，
 *    断线要用 op:6 Resume（session_id + 最后一条 s），op:9 必须清 session 重新 Identify；
 *  · **群聊正文里带 `<qqbot-at-user>` 时必须走 msg_type=2 markdown**，纯文本会把标签原样发出去；
 *  · **媒体消息 `media` 对象里只能有 `file_info`**，多塞 `file_uuid` 直接 40011000。
 */

const BASE_PROD = 'https://api.sgroup.qq.com';
const BASE_SANDBOX = 'https://sandbox.api.sgroup.qq.com';
const WS_PROD = 'wss://api.sgroup.qq.com/websocket';
const WS_SANDBOX = 'wss://sandbox.api.sgroup.qq.com/websocket';
const TOKEN_URL = 'https://bots.qq.com/app/getAppAccessToken';

/** intents：1<<25 = GROUP_AND_C2C_EVENT，全量群消息也在这个位里。 */
export const INTENTS_GROUP_AND_C2C = 1 << 25;

/** 复制粘贴很容易带上零宽字符/BOM/换行，官方会直接 10004「机器人不存在」。 */
export function cleanCredential(raw) {
  return String(raw ?? '').replace(/[\u200b-\u200f\u202a-\u202e\ufeff\u00a0\s]/g, '');
}

/** 官方错误码 -> 人话。 */
const ERROR_HINTS = {
  100001: '请求过于频繁，等几十秒再试',
  10004: 'AppID 对应的机器人不存在。到 q.qq.com → 机器人管理 →「开发设置」重抄 AppID，注意不要带零宽字符',
  100007: 'AppID 无效或机器人状态异常（可能已删除/封禁）',
  100016: 'AppID 与 AppSecret 不匹配；重置过 Secret 的话旧值已失效',
  40034102: '主动消息发送失败：群管关闭了「主动在群聊内发言」，或主动额度用尽',
  40034128: '被动回复超时/超次数：池里没有新鲜的 msg_id',
  40034005: 'msg_id 已过期',
  40054005: '消息被去重（同一 msg_id + msg_seq 重复发）',
  40054007: '消息长度超限，需要切块',
  40054010: '群聊正文里不允许带 http(s) 链接',
  40011000: '请求数据异常：发媒体时最常见的原因是 media 里塞了 file_uuid，只留 file_info',
  /**
   * 媒体上传（尤其语音）的平台侧拒绝码。
   * 2026-12-10 真机：语音上传返回 11001「不支持的调用」，文档没列，客户端只能拿到这句
   * ——插件已经把 SILK 降级成 WAV、再降级成文字，这里至少把码翻译成人话。
   */
  11001: '平台不支持这次媒体调用（11001）：语音常见于机器人没有语音能力，或该文件格式被拒；已自动降级',
  850018: '群被禁言或机器人被禁言（850018）',
  850019: '平台不支持该文件格式（850019）：语音要 SILK，图片要 png/jpg',
  850026: '平台下载媒体 URL 失败（850026），可改成本地文件直传',
  850031: '文件超过大小限制（850031）',
  850027: '上传超时（850027），稍后重试',
  40093001: '文件上传失败（40093001），可重试',
  40093002: '今天的文件发送容量用完了（40093002）',
  22006: 'msg_type 与内容不匹配（例如 msg_type=2 却没给 markdown）',
  304036: 'markdown 权限/参数问题，应降级成纯文本',
  40034124: 'markdown 参数问题，应降级成纯文本',
  40034006: '内容审核拦截，换措辞重试没有意义',
  // 撤回相关（2026-11-03 查文档补）
  40064004: '已超过 2 分钟撤回时限：官方规定超过 2 分钟的消息不能撤回',
  40062003: '无撤回权限：普通成员只能撤回自己发的消息，别人的消息要群管理员才行',
  40061002: 'msgid 无效：检查要撤回的是不是这条消息真实返回的 id',
  306009: '用户 openid 无效（私聊撤回时 user_openid 不对）',
  50065001: '撤回失败，官方说"请稍后重试"',
};

export function explainError(code, message) {
  const hint = ERROR_HINTS[Number(code)];
  const raw = `code=${code}${message ? ` message=${message}` : ''}`;
  return hint ? `${hint}｜${raw}` : raw;
}

/**
 * 把 fetch 的 "fetch failed" 展开成人话。
 *
 * Undici 抛出来的 TypeError 只有 `message: 'fetch failed'`，真正原因在 `cause`
 * 里（`ENOTFOUND`=DNS 没解析、`ECONNRESET`=连接被重置、`UND_ERR_CONNECT_TIMEOUT`
 * =连接超时……）。网络刚恢复/电脑刚唤醒时最常见的就是这类一次性抖动，
 * 不把 cause 写出来，日志里只剩一句 "fetch failed"，根本猜不到是哪一种。
 *
 * @param {any} err
 * @returns {string}
 */
export function netHint(err) {
  const cause = err?.cause?.code || err?.cause?.message;
  const msg = String(err?.message ?? err);
  const body = /^网络错误/.test(msg) ? msg : `网络错误：${msg}`;
  return cause ? `${body}（${cause}）` : body;
}

/**
 * 从 QQ 的错误响应体里取码。**两套字段都认**（2026-12 用户提醒）：
 *  · 网关/老接口常见 `{ code, message }` —— `11001 不支持的调用` 就是从这来的；
 *  · 官方「API 调用指南」写的是 `{ err_code, message, trace_id }`。
 * 只读 `code` 碰到第二种会拿到 undefined，错误提示退化成 HTTP 状态码。
 *
 * `message` 也可能是 `msg`（个别接口这么写）。
 *
 * @param {any} data 响应体
 * @returns {{code:any, message:(string|undefined), errCode:any, traceId:(string|undefined)}}
 */
export function pickErrorBody(data) {
  const o = data && typeof data === 'object' ? data : {};
  return {
    code: o.code ?? o.err_code ?? o.errCode,
    message: o.message ?? o.msg,
    errCode: o.err_code ?? o.errCode,
    traceId: o.trace_id,
  };
}

/**
 * 上传时给 `file_name` 兜一个安全值。
 *
 * 为什么非要有：`file_data`（二进制上传）时官方要求 `file_name` 必填，
 * 不传的后果不是报错，而是**群里收到一个叫「未命名」的附件** —— 静默降级最难查。
 *
 * 清洗规则：
 *  · 去掉路径和控制字符（`\` `/` `:` 之类在对方系统上是非法字符）；
 *  · 长度截到 80 字符（官方没写明上限，太长没意义还可能被拒）；
 *  · 空值按 file_type 给个兜底名，**保留扩展名**，否则对方点开不知道该用什么程序。
 */
export function safeFileName(name, fileType = 1) {
  const fallbackExt = { 1: '.png', 2: '.mp4', 3: '.silk', 4: '.bin' }[Number(fileType) || 1] ?? '.bin';
  let n = String(name ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[\\/:*?"<>|]/g, '_')
    .replace(/^\.+/, '')
    .trim();
  if (!n) return `file${fallbackExt}`;
  if (n.length > 80) {
    const ext = /\.[A-Za-z0-9]{1,8}$/.exec(n)?.[0] ?? '';
    n = `${n.slice(0, 80 - ext.length)}${ext}`;
  }
  // 有扩展名才叫"看起来正常"；纯文件类型（file_type=1）补图片扩展
  if (!/\.[A-Za-z0-9]{1,8}$/.test(n)) n = `${n}${fallbackExt}`;
  return n;
}

export class QqApi {
  constructor({ appId, appSecret, sandbox = false, log = () => {} }) {
    this.appId = cleanCredential(appId);
    this.appSecret = cleanCredential(appSecret);
    this.sandbox = Boolean(sandbox);
    this.log = log;
    this.token = '';
    this.tokenAt = 0;
    this.tokenTtl = 7200_000;
    /** 刷新 token 的并发去重：同一时刻只发一次 `fetch`（审查报告 B7）。 */
    this.tokenInflight = null;
  }

  get base() {
    return this.sandbox ? BASE_SANDBOX : BASE_PROD;
  }

  get wsUrl() {
    return this.sandbox ? WS_SANDBOX : WS_PROD;
  }

  get configured() {
    return Boolean(this.appId && this.appSecret);
  }

  /**
   * 取（或复用）access_token。
   * 提前 5 分钟刷新：过期瞬间正好在发消息，会白丢一条。
   */
  async getToken(force = false) {
    if (!this.configured) throw new Error('还没填 AppID / AppSecret');
    const fresh = Boolean(this.token) && Date.now() - this.tokenAt < this.tokenTtl - 300_000;
    if (!force && fresh) return this.token;
    /**
     * 并发去重（审查报告 B7）：并行工具调用 / 定时消息同时发现 token 过期时，
     * 以前每个请求各发一次 token 接口，后拿到的还会把先拿到的顶掉。
     * 现在在飞的那次刷新由所有调用方共享，只发一次 `fetch`。
     */
    if (this.tokenInflight) return this.tokenInflight;
    this.tokenInflight = (async () => {
      const res = await fetch(TOKEN_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ appId: this.appId, clientSecret: this.appSecret }),
        signal: AbortSignal.timeout(20_000),
      });
      const text = await res.text();
      let json = null;
      try {
        json = text ? JSON.parse(text) : null;
      } catch {
        json = { raw: text };
      }
      if (!json?.access_token) throw new Error(explainError(json?.code ?? res.status, json?.message));
      this.token = json.access_token;
      this.tokenAt = Date.now();
      this.tokenTtl = Number(json.expires_in || 7200) * 1000;
      return this.token;
    })().finally(() => {
      this.tokenInflight = null;
    });
    return this.tokenInflight;
  }

  /**
   * 调 REST。**不抛异常**，统一返回 `{ ok, status, code, data, hint }`：
   * 被动回复池要在 40034128 时换 msg_id 重试、markdown 要在 304036 时降级，
   * 这些分支需要看得到错误码而不是一个异常。
   */
  async call(method, path, body, { signal } = {}) {
    let token;
    try {
      token = await this.getToken();
    } catch (err) {
      /**
       * token 接口的错分两类：网络层（fetch failed）要走 netHint 展开 cause；
       * AppID/Secret 错这种业务错误则保留 explainError 的原文，别硬套"网络错误"。
       */
      const isNetwork = err?.name === 'TypeError' || String(err?.message ?? '') === 'fetch failed';
      return {
        ok: false,
        status: 0,
        code: err?.message ?? 'token',
        data: null,
        hint: isNetwork ? netHint(err) : String(err?.message ?? err),
      };
    }
    const send = () =>
      fetch(this.base + path, {
        method,
        headers: { Authorization: `QQBot ${token}`, 'Content-Type': 'application/json' },
        body: body ? JSON.stringify(body) : undefined,
        signal: signal ?? AbortSignal.timeout(30_000),
      });

    let res;
    try {
      res = await send();
    } catch (err) {
      /**
       * fetch 失败时 `err.message` 只有一句没头没尾的 "fetch failed"，
       * 真正原因（DNS 没解析、连接被重置、代理挂掉、超时）在 `err.cause` 里。
       * 排查"过一会儿又自己好了"这种网络抖动时，必须把 cause 一起写出来。
       */
      return { ok: false, status: 0, code: 'network', data: null, hint: netHint(err) };
    }
    /**
     * 401：token 被提前撤销/重置 Secret 之后最常见。
     * 不重试的话，接下来的每一条消息都会失败到下次插件重启（最长 2 小时）。
     * 强制换一次 token 再试一遍，还不行就如实返回。
     */
    if (res.status === 401) {
      try {
        /**
         * 别的并发请求可能已经刷新过了：`this.token` 和这次用的不同就直接用新
         * token，不要再强制刷一次（连续强刷会把对方刚拿到的 token 顶掉）。
         */
        const freshOther =
          this.token &&
          this.token !== token &&
          Date.now() - this.tokenAt < this.tokenTtl - 300_000;
        if (!freshOther) token = await this.getToken(true);
        else token = this.token;
        res = await send();
      } catch (err) {
        return { ok: false, status: 401, code: 'unauthorized', data: null, hint: `token 失效且刷新失败：${err?.message ?? err}` };
      }
    }
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { raw: text };
    }
    /**
     * 两种错误体都要认（2026-12 用户提醒）：
     *  · 老接口/网关常见 `{ code, message }`（11001 这类就是从这里来的）；
     *  · 官方「API 调用指南」写的是 `{ err_code, message, trace_id }`。
     * 只读 `code` 的话，遇到第二种会拿到 undefined，错误提示退化成 HTTP 状态码，
     * 排查时看不出真正原因。所以三个字段都兜，谁有值用谁。
     */
    const { code, message, errCode, traceId } = pickErrorBody(data);
    let hint = res.ok ? undefined : explainError(code ?? res.status, message);
    // 平台给了细码/链路号就一并留在提示里：真机出问题时这两串是唯一能对上平台日志的东西
    if (!res.ok && (errCode !== undefined || traceId)) {
      hint += `｜${errCode !== undefined ? `err_code=${errCode}` : ''}${traceId ? `${errCode !== undefined ? ' ' : ''}trace_id=${traceId}` : ''}`;
    }
    return {
      ok: res.ok,
      status: res.status,
      code,
      data,
      hint,
    };
  }

  /**
   * 上传媒体，返回 `file_info`（发送时 `media` 里只认这个字段）。
   *
   * **`file_name` 必须传**：官方文档里它标着「分片上传或者二进制上传时必填」。
   * 只传 `file_data` 不传名字，上传本身会成功、消息也能发出去，但群里收到的
   * 附件显示成「未命名」——真机踩过，现象就是这么钝。所以这里不用调用方保证，
   * 拿不到名字就给一个带扩展名的兜底名（扩展名仍尽量从 source 猜）。
   */
  async uploadMedia(target, { url, fileType = 1, fileData, fileName = '' }) {
    const body = { file_type: Number(fileType) || 1 };
    if (fileData) {
      // 再兜一层：`file_data` 只认裸 base64，带 data URI 前缀直接 400
      body.file_data = String(fileData).replace(/^data:[^;]+;base64,/i, '');
      body.file_name = safeFileName(fileName, fileType);
    } else body.url = url;
    const r = await this.call('POST', `${target}/files`, body);
    if (!r.ok) return { ok: false, hint: `上传失败 ${r.hint ?? r.status}`, raw: r.data };
    const info = r.data?.file_info || r.data?.file_uuid;
    if (!info) return { ok: false, hint: '上传成功但没拿到 file_info', raw: r.data };
    return { ok: true, fileInfo: info, raw: r.data };
  }

  /**
   * 撤回一条**自己发的**消息。
   *
   * 官方两个接口（2026-11-03 查文档确认）：
   *   · 群聊：`DELETE /v2/groups/{group_openid}/messages/{message_id}`
   *   · 单聊：`DELETE /v2/users/{user_openid}/messages/{message_id}`
   *
   * 两者路径形状一样，只有第一段是 `groups` / `users`，所以由调用方传入 `target`
   * （`Sender#path()` 已经在算这个前缀，不在这里重算一遍）。
   *
   * **硬限制**：官方规定**发送超过 2 分钟的消息不可撤回**。这条由服务端判定，
   * 插件拦不住也不该假装能拦——超时返回 40064004，这里把它翻译成人话交给模型。
   *
   * 成功时接口**没有响应体**（HTTP 200 + `{}`），所以只看 `ok`。
   */
  async recall(target, messageId, { signal } = {}) {
    const id = String(messageId ?? '').trim();
    if (!id) return { ok: false, hint: '缺少 message_id' };
    const r = await this.call('DELETE', `${target}/messages/${encodeURIComponent(id)}`, undefined, { signal });
    if (!r.ok) return { ok: false, hint: r.hint ?? `撤回失败 ${r.status}`, status: r.status, code: r.code };
    return { ok: true };
  }
}

/**
 * 网关客户端：连接、心跳、重连、事件分发。
 *
 * 状态机就三条：
 *  - 收到 op:10（HELLO）→ 起心跳；有 session_id 就 Resume，否则 Identify；
 *  - 收到 op:9（INVALID_SESSION）→ 清 session，重连后重新 Identify；
 *  - 收到 op:7（RECONNECT）→ 清 session，走断线重连。
 */
/**
 * 网关关闭码 → 人话。
 * 这些码是排查「连不上」最直接的线索：4013/4014 这两类重连也没用，必须改配置。
 */
const CLOSE_HINTS = {
  4004: 'token 无效（4004）：检查 AppID / AppSecret',
  4006: 'session 失效（4006），会重新鉴权',
  4007: 'seq 错误（4007），会重新鉴权',
  4008: '发送过快被限流（4008）',
  4009: 'session 超时（4009），会重新鉴权',
  4010: '分片配置无效（4010）',
  4011: '连接数超限（4011）：同一个机器人不要同时开多个客户端',
  4012: '版本不匹配（4012）',
  4013: 'intents 无效（4013）：检查你在开放平台申请了哪些权限',
  4014: 'intents 无权限（4014）：机器人还没有群聊能力，或该权限未审批通过',
  4900: '内部错误（4900），稍后重连',
  4902: 'session 无效（4902）：会重新鉴权建立新会话',
  4903: '发送 payload 不合法（4903）',
  4914: 'intents 不足（4914）：确认开放平台已开通群聊与私聊事件',
  4915: 'intents 被禁止（4915）：该机器人不允许使用这些事件',
};

function explainClose(code) {
  if (code === undefined || code === null) return 'WS 关闭（没有关闭码）';
  const hint = CLOSE_HINTS[Number(code)];
  return hint ? `${hint}｜code=${code}` : `WS 关闭 code=${code}，稍后自动重连`;
}

export class QqGateway {
  #ws = null;
  #heartbeat = null;
  #reconnectTimer = null;
  #seq = null;
  #sessionId = null;
  /**
   * **最近一次收到心跳 ACK（op:11）的时刻**。
   *
   * 和 `lastBeat`（最后一次*发出*心跳）是两件事：只看发出时间，连接假死
   * （TCP 还在、服务端不再回包）时永远发现不了——状态一直显示"在线"，
   * 但一条事件都收不到，只能重启 DSH（2026-11-02 审计）。
   */
  #lastAck = 0;
  #closed = false;
  #destroyed = false;
  #attempt = 0;

  constructor({ api, intents = INTENTS_GROUP_AND_C2C, onEvent, onReady, onStatus, log = () => {} }) {
    this.api = api;
    this.intents = intents;
    this.onEvent = onEvent ?? (() => {});
    this.onReady = onReady ?? (() => {});
    this.onStatus = onStatus ?? (() => {});
    this.log = log;
    this.state = 'idle';
    this.lastError = '';
    this.lastBeat = 0;
  }

  get connected() {
    return this.state === 'online';
  }

  /**
   * 更新连接状态。
   *
   * `error` 的语义是「**当前**这次错误的说明」：传空字符串表示清除。
   * 早先只在非空时才写入，于是连上之后上一次的错误文本还留在面板上——
   * 用户看到「已连接」和「最近错误：4902」同时出现，误以为没连上。
   */
  #setState(next, error = '') {
    this.state = next;
    this.lastError = error;
    try {
      this.onStatus(next, this.lastError);
    } catch {
      /* 状态回调不该影响链路 */
    }
  }

  /**
   * 开始连接。
   *
   * 注意 `#closed` 与 `#destroyed` 是两件事：
   *  · `#closed` = "当前不想要连接"（stop() 会置上，start() 会清掉）；
   *  · `#destroyed` = "这个实例永远不再用了"（插件 dispose 时置上）。
   * 第一版把两者混成一个标志，导致 **stop() 之后再 start() 永远 return** ——
   * 表现就是「点重连后一直未连接」。
   */
  async start() {
    if (this.#destroyed) return;
    this.#closed = false;
    if (!this.api.configured) {
      this.#setState('idle', '还没填 AppID / AppSecret');
      return;
    }
    this.#setState('connecting');
    let token;
    try {
      token = await this.api.getToken(true);
    } catch (err) {
      this.#setState('error', String(err?.message ?? err));
      this.#scheduleReconnect();
      return;
    }
    if (this.#closed || this.#destroyed) return;
    this.#open(token);
  }

  /** 手动重连：先彻底断开，再重新开始（凭据改过之后不用重启整个 DSH）。 */
  async reconnect() {
    this.log('手动重连');
    this.stop();
    this.#attempt = 0;
    await this.start();
  }

  #open(token) {
    let ws;
    try {
      ws = new WebSocket(this.api.wsUrl);
    } catch (err) {
      this.#setState('error', `无法建立 WebSocket：${err?.message ?? err}`);
      this.#scheduleReconnect();
      return;
    }
    this.#ws = ws;
    const selfToken = () => `QQBot ${this.api.token || token}`;

    ws.onopen = () => {
      this.log('WS 已连接');
      // 从"刚连上"开始算：第一个心跳周期内不该被判超时
      this.#lastAck = Date.now();
    };
    ws.onerror = () => {
      /* onclose 会紧跟着来，错误细节在那里处理 */
    };
    ws.onclose = (ev) => {
      this.#clearHeartbeat();
      if (this.#closed || this.#destroyed) return;
      const code = Number(ev?.code) || 0;
      /**
       * 这些码说明 **session 已经不能续了**，下次必须重新 Identify（op:2）。
       * 尤其是 4902（INVALID_SESSION）：如果我们留着 sessionId 再发 Resume，
       * 服务端会再次 4902，形成「错误 → 重连 → 再次错误」的活锁。
       * 4004 是 token 无效，也顺带清掉、下次换新 token 重新鉴权。
       */
      if ([4004, 4006, 4007, 4009, 4902, 4914, 4915].includes(code) || (code >= 4900 && code <= 4913)) {
        this.#sessionId = null;
        this.#seq = null;
      }
      this.#setState('error', explainClose(code));
      this.#scheduleReconnect();
    };
    ws.onmessage = (ev) => {
      let payload;
      try {
        payload = JSON.parse(ev.data);
      } catch {
        return;
      }
      const op = payload?.op;
      if (op === 10) {
        const interval = payload?.d?.heartbeat_interval || 30000;
        this.#startHeartbeat(interval, ws);
        if (this.#sessionId) {
          // Resume：只有断线重连才走这条。session 失效时服务端会用 4902 关掉连接，
          // 下一次进来 #sessionId 已被 onclose 清掉，于是自动落到下面的 Identify。
          ws.send(JSON.stringify({ op: 6, d: { token: selfToken(), session_id: this.#sessionId, seq: this.#seq } }));
        } else {
          ws.send(
            JSON.stringify({ op: 2, d: { token: selfToken(), intents: this.intents, shard: [0, 1], properties: {} } }),
          );
        }
        return;
      }
      if (op === 11) {
        this.#lastAck = Date.now();
        this.lastBeat = Date.now();
        return;
      }
      if (op === 9) {
        this.#sessionId = null;
        this.#seq = null;
        this.#setState('error', '鉴权被拒（op:9）：intents 可能没有权限');
        try {
          ws.close();
        } catch {}
        return;
      }
      if (op === 7) {
        this.#sessionId = null;
        try {
          ws.close();
        } catch {}
        return;
      }
      if (op !== 0) return;

      if (typeof payload.s === 'number') this.#seq = payload.s;
      const type = payload.t;
      if (type === 'READY') {
        this.#sessionId = payload.d?.session_id ?? null;
        this.#attempt = 0;
        this.#setState('online');
        try {
          this.onReady(payload.d ?? {});
        } catch (err) {
          this.log(`onReady 抛错：${err?.message ?? err}`);
        }
        return;
      }
      try {
        this.onEvent(type, payload.d ?? {}, payload);
      } catch (err) {
        this.log(`事件 ${type} 处理抛错：${err?.message ?? err}`);
      }
    };
  }

  #startHeartbeat(interval, ws) {
    this.#clearHeartbeat();
    const beat = () => {
      if (ws.readyState !== 1) return;
      const now = Date.now();
      /**
       * **看门狗**：连续 2.5 个周期没收到 ACK 就主动断开，交给 onclose 重连。
       *
       * 为什么需要：官方要求每次 op:1 之后回 op:11。网络半死（NAT 超时、服务端静默丢包）
       * 时 socket 仍是 OPEN，`send()` 也不报错——不主动判死就会一直"在线但收不到事件"，
       * 用户看到的是"机器人突然不理人了，得重启 DSH"。
       * 阈值取 2.5 个周期：偶发一次丢包不误杀，真死了最多多等一个半周期。
       */
      if (this.#lastAck && now - this.#lastAck > interval * 2.5) {
        const silentMs = now - this.#lastAck;
        this.log(`心跳超时：${Math.round(silentMs / 1000)}s 没收到 ACK，主动断开重连`);
        this.#setState('error', `心跳超时（${Math.round(silentMs / 1000)}s 没有 ACK），正在重连`);
        try {
          ws.close();
        } catch {
          /* onclose 会兜底 */
        }
        return;
      }
      this.lastBeat = now;
      try {
        ws.send(JSON.stringify({ op: 1, d: this.#seq }));
      } catch {
        /* 下一次 onclose 处理 */
      }
    };
    this.#heartbeat = setInterval(beat, interval);
    this.#heartbeat.unref?.();
  }

  #clearHeartbeat() {
    if (this.#heartbeat) {
      clearInterval(this.#heartbeat);
      this.#heartbeat = null;
    }
  }

  /** 指数退避，上限 30 秒；成功 READY 时归零。 */
  #scheduleReconnect() {
    if (this.#closed) return;
    if (this.#reconnectTimer) return;
    const delay = Math.min(30_000, 1000 * 2 ** Math.min(this.#attempt, 5));
    this.#attempt += 1;
    this.log(`${Math.round(delay / 1000)}s 后重连（第 ${this.#attempt} 次）`);
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null;
      void this.start();
    }, delay);
    this.#reconnectTimer.unref?.();
  }

  /**
   * 停止连接（之后还可以 start()）。
   *
   * **必须清 session**：我们主动关掉 socket 之后，服务端那一侧的 session 就作废了。
   * 如果还留着 `#sessionId`，下一次 start() 会发 op:6 Resume 去接一个已经不存在的会话，
   * 服务端直接回 `4902 INVALID_SESSION` —— 表现就是「点重连 → 连接出错 code=4902 → 死循环」。
   * 主动断开的语义本来就是"下次重新鉴权"，所以这里把 Resume 状态一并清空。
   */
  stop() {
    this.#closed = true;
    this.#clearHeartbeat();
    if (this.#reconnectTimer) {
      clearTimeout(this.#reconnectTimer);
      this.#reconnectTimer = null;
    }
    // 主动断开 = 放弃这个 session，下次走 Identify 而不是 Resume
    this.#sessionId = null;
    this.#seq = null;
    try {
      this.#ws?.close();
    } catch {}
    this.#ws = null;
    this.#setState('idle');
  }

  /** 永久销毁（插件卸载时用；之后 start() 不再生效）。 */
  destroy() {
    this.stop();
    this.#destroyed = true;
  }

  /**
   * 销毁并**等连接真的断开**（热重载用）。
   *
   * 为什么不能只用 `destroy()`：`stop()` 里的 `ws.close()` 是异步的，
   * 不等它真的关闭，插件重载时**新旧两个实例会短暂并存**——
   * 旧连接还在收事件、还占着 QQ 侧的 session，新实例 Identify 一上来就撞冲突，
   * 表现为"重载后要好一会儿才恢复，或者干脆要重启 DSH"。
   *
   * 这里给 close 事件最多等 `timeoutMs`，超时就照常放行（不能因为关不掉就卡死）。
   */
  async destroyAndWait({ timeoutMs = 2000 } = {}) {
    const ws = this.#ws;
    this.#destroyed = true;
    if (!ws || typeof ws.addEventListener !== 'function') {
      this.stop();
      return { closed: true, waited: false };
    }
    await new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolve();
      };
      const timer = setTimeout(finish, Math.max(200, Number(timeoutMs) || 2000));
      try {
        ws.addEventListener('close', () => {
          clearTimeout(timer);
          finish();
        }, { once: true });
      } catch {
        clearTimeout(timer);
        finish();
      }
      // 先挂监听再关，避免 close 事件在挂之前就触发
      try {
        this.stop();
      } catch {
        clearTimeout(timer);
        finish();
      }
    });
    return { closed: true, waited: true };
  }
}
