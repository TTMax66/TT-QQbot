/**
 * 事件归一化：QQ 官方事件 → 内部 InboundMessage。
 *
 * 这里要处理的是官方协议里那些「看起来是数据、其实是坑」的地方：
 *  · 表情是正文里内嵌的标签（`<faceType=6,faceId="0",ext="…">`），不归一化模型会看到一堆 XML；
 *  · @ 的真实形态是 **`<@OPENID>`**（实测），早期文档里那种 `<qqbot-at-user id="…"/>`
 *    在群事件里并不出现——只认后者会导致 **@ 了也不回**；
 *  · 语音是 silk，浏览器放不了，直接用平台自带的 `asr_refer_text`；
 *  · 附件 URL 带 rkey 会过期，**收到就立刻下载**，绝不把 URL 往下游传。
 */

/**
 * `<faceType=6,faceId="0",ext="…">`：faceType=1 系统表情，6 超级表情（动画）。
 *
 * 渲染成 `[动画表情]`（faceType=6，超级表情）或 `[小表情]`（其余）。
 *
 * **这两类都收藏不了**：官方 API 只给标签，没有图片本体也没有 emoji 字符，
 * 第三方 bot 收到的也一样。但"会动的"和"普通小黄脸"对模型来说是两种语气，
 * 所以标签要分开——别把动画表情降级成小表情。
 */
const FACE_RE = /<faceType=(\d+),faceId="(\d+)"(?:,ext="([^"]*)")?\s*\/?>/g;
/**
 * @ 的正文形态。实测是 **`<@OPENID>`**（无斜杠），但不同客户端/版本出现过
 * `<@!OPENID>`、`<@OPENID/>`、`<@//OPENID/>` 几种变体，所以正则放宽成全部兼容。
 * 注意：判「有没有 @ 我」以 mentions[].is_you 为准，这个正则只负责把标签翻成人名。
 */
const AT_MENTION_RE = /<@\/{0,2}!?([0-9A-Za-z_-]{4,})\s*\/?>/g;
/** 文档形态：`<qqbot-at-user id="…" />` */
const AT_USER_RE = /<qqbot-at-user\s+id\s*=\s*["']([^"']+)["'][^>]*>/g;
const AT_EVERYONE_RE = /<qqbot-at-everyone\s*\/>/g;

/**
 * 把官方正文里的标签翻译成人话。
 * @param {string} content 原始 content
 * @param {(id:string)=>string} nickOf openid → 昵称
 * @param {string} [selfOpenid] 自己的 openid（翻译成「我」更有用）
 */
export function displayText(content, nickOf = null, selfOpenid = '') {
  const nameOf = (id) => {
    if (selfOpenid && id === selfOpenid) return '我';
    return nickOf ? nickOf(id) : '群友';
  };
  return String(content ?? '')
    // faceType=6 是「超级表情／动画表情」，和小表情分开——它是会动的，语义也不一样
    .replace(FACE_RE, (_, type) => (String(type) === '6' ? '[动画表情]' : '[小表情]'))
    .replace(AT_MENTION_RE, (_, id) => `@${nameOf(id)} `)
    .replace(AT_USER_RE, (_, id) => `@${nameOf(id)} `)
    .replace(AT_EVERYONE_RE, '@全体成员 ')
    .replace(/[ \t]+/g, ' ')
    .trim();
}

/**
 * 正文里有没有 @ 自己（全量模式下官方不会替你判）。
 *
 * 实测的群 @ 正文形态是 **`<@AC24DAF46FCD34EE4C7848144E97868B> 你好`**，
 * 不是文档里那个 `<qqbot-at-user id="…"/>`。只认后者会导致 **@ 了也不回**。
 * 这里把见过的形态都覆盖掉：
 *   `<@OPENID>` / `<@!OPENID>`        ← 实测（群消息）
 *   `<qqbot-at-user id="…"/>`          ← 文档/部分场景
 *   `<at id="…">`、任意 `id="…"` 标签
 * 另外 `mentions` 数组里的字段名不统一（id / member_openid / user_openid）。
 */
export function mentionsSelf(raw, selfOpenid) {
  // 0) **最可靠的一条：mentions[].is_you**。
  //    实测群里 @ 机器人时，mentions 里给的是 `is_you: true`，而它的 id 是
  //    **群内成员维度的 openid**（AC24DAF4…），跟 READY 里的机器人全局 id
  //    （1697008277…）根本不是一个值——拿 selfOpenid 去比永远不相等。
  //    所以这里必须认 is_you，而不是认 id。
  const list = Array.isArray(raw?.mentions) ? raw.mentions : [];
  if (list.some((item) => item?.is_you === true)) return true;

  if (!selfOpenid) return false;
  const text = String(raw?.content ?? '');
  const want = String(selfOpenid);

  // 1) 正文里的 @ 标签：用同一套宽松正则，兼容 `<@ID>` / `<@!ID>` / `<@//ID/>`
  for (const m of text.matchAll(AT_MENTION_RE)) {
    if (m[1] === want) return true;
  }

  // 2) 任意 `<... id="…">` 标签（文档形态，容忍引号与属性顺序）
  const tagRe = /<[^>]*\bid\s*=\s*["']([^"']+)["'][^>]*>/gi;
  let m;
  while ((m = tagRe.exec(text))) {
    if (m[1] === want) return true;
  }

  // 3) 宽松兜底：正文里直接出现自己的 openid（某些形态完全不带标签）
  if (text.includes(want)) return true;

  // 4) mentions 数组里的 id 字段（老形态兜底）
  return list.some(
    (item) => item?.id === want || item?.member_openid === want || item?.user_openid === want,
  );
}

/** 引用索引（REFIDX_…）。message_scene.ext 是字符串数组，早期按对象取永远取不到。 */
export function refIdxOf(raw) {
  const ext = raw?.message_scene?.ext;
  if (!Array.isArray(ext)) return null;
  for (const item of ext) {
    if (typeof item === 'string') {
      const m = item.match(/(?:^|[,;\s])(?:msg_idx|ref_msg_idx)=([^,;\s]+)/);
      if (m) return m[1];
    } else if (item && (item.msg_idx || item.ref_msg_idx)) {
      return item.msg_idx || item.ref_msg_idx;
    }
  }
  return null;
}

/**
 * 事件时间戳。官方给的是 **ISO 字符串**（`2026-10-29T03:15:58+08:00`），
 * `Number()` 会得到 NaN，之前所有消息的时间都退化成"收到的那一刻"，
 * 喂给模型的时间线因此是错的。
 */
export function tsOf(raw) {
  const v = raw?.timestamp;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  const t = Date.parse(String(v ?? ''));
  return Number.isFinite(t) ? t : Date.now();
}

/** 扩展名 → 附件类型（`content_type` 缺失或只有 `application/octet-stream` 时用）。 */
const KIND_BY_EXT = {
  '.jpg': 'image', '.jpeg': 'image', '.png': 'image', '.gif': 'image', '.webp': 'image',
  '.bmp': 'image', '.heic': 'image', '.avif': 'image', '.tif': 'image', '.tiff': 'image',
  '.mp4': 'video', '.mov': 'video', '.m4v': 'video', '.avi': 'video', '.mkv': 'video',
  '.webm': 'video', '.flv': 'video', '.wmv': 'video', '.3gp': 'video',
  '.mp3': 'voice', '.wav': 'voice', '.ogg': 'voice', '.oga': 'voice', '.m4a': 'voice',
  '.aac': 'voice', '.flac': 'voice', '.amr': 'voice', '.silk': 'voice', '.opus': 'voice',
  '.wma': 'voice',
};

/** 附件类型判定：content_type 优先，文件名扩展名兜底。 */
export function classifyAttachment(att) {
  const ct = String(att?.content_type ?? '').toLowerCase();
  if (ct.startsWith('image/')) return 'image';
  if (ct.startsWith('video/')) return 'video';
  if (ct.startsWith('audio/')) return 'voice';
  const ext = extOf(att);
  const byExt = KIND_BY_EXT[ext];
  if (byExt) return byExt;
  return 'file';
}

/** 扩展名：从文件名取，取不到按 content_type 推。 */
export function extOf(att) {
  const name = String(att?.filename ?? '');
  const m = name.match(/(\.[A-Za-z0-9]{1,6})$/);
  if (m) return m[1].toLowerCase();
  const ct = String(att?.content_type ?? '').toLowerCase();
  const map = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/gif': '.gif',
    'image/webp': '.webp',
    'video/mp4': '.mp4',
    'video/quicktime': '.mov',
    'audio/mpeg': '.mp3',
    'audio/wav': '.wav',
    'audio/x-wav': '.wav',
    'audio/ogg': '.ogg',
    'audio/mp4': '.m4a',
    'audio/amr': '.amr',
    'audio/silk': '.silk',
  };
  return map[ct] ?? '.bin';
}

export function attachmentsOf(raw) {
  const arr = Array.isArray(raw?.attachments) ? raw.attachments : [];
  const list = arr
    .filter((a) => a?.url)
    .map((a) => ({
      kind: classifyAttachment(a),
      url: a.url,
      name: String(a.filename ?? ''),
      size: Number(a.size ?? 0),
      width: Number(a.width ?? 0),
      height: Number(a.height ?? 0),
      asrText: String(a.asr_refer_text ?? ''),
      contentType: String(a.content_type ?? ''),
    }));
  /**
   * 超级表情（faceType=6）的真实形态：正文一个 `<faceType=6…>` 标签 **+ 一张图片附件**，
   * 那张图才是表情本体。给这几张图打上 `superFace`，渲染时才好写成
   * `[动画表情×1]`，而不是「[动画表情] [图片×1]」两截——后者会让模型（和人）
   * 以为是"发了个表情，另外又发了一张不相干的图"。
   */
  const faces = (String(raw?.content ?? '').match(/<faceType=6\b/g) ?? []).length;
  if (faces > 0) {
    let left = faces;
    for (const a of list) {
      if (left <= 0) break;
      if (a.kind === 'image') {
        a.superFace = true;
        left -= 1;
      }
    }
  }
  return list;
}

/**
 * 归一化一条群消息或私聊消息。
 * @returns {object|null} scene/targetId/msgId 齐全才返回，否则 null
 */
export function normalizeMessage(type, raw, { selfOpenid = '', nickOf = () => '群友' } = {}) {
  if (!raw?.id) return null;
  if (type === 'GROUP_MESSAGE_CREATE' || type === 'GROUP_AT_MESSAGE_CREATE') {
    const targetId = raw.group_openid;
    if (!targetId) return null;
    const senderOpenid = raw.author?.member_openid || raw.author?.id || '';
    const atMe = type === 'GROUP_AT_MESSAGE_CREATE' || mentionsSelf(raw, selfOpenid);
    // mentions 里有 id + username + is_you：把正文里的 `<@OPENID>` 翻成人名，
    // 被 @ 的是自己就翻成「我」。否则模型看到的是 `<@AC24DAF4…> 你好` 这种乱码。
    const mentionNames = new Map(
      (Array.isArray(raw.mentions) ? raw.mentions : []).map((m) => [
        String(m?.id ?? m?.member_openid ?? m?.user_openid ?? ''),
        m?.is_you ? '我' : String(m?.username ?? m?.nickname ?? ''),
      ]),
    );
    const text = displayText(
      raw.content,
      (id) => mentionNames.get(String(id)) || (id === selfOpenid ? '我' : nickOf(id)),
      selfOpenid,
    );
    return {
      scene: 'group',
      targetId,
      msgId: raw.id,
      sender: {
        openid: senderOpenid,
        // 短码统一 6 位（群里能有两千人，4 位会撞号）
        nickname:
          raw.author?.nickname ||
          raw.author?.username ||
          (senderOpenid ? `…${senderOpenid.slice(-6)}` : '群友'),
        role: raw.author?.member_role,
        /**
         * **是不是官方机器人**（用户 m00136）。
         *
         * QQ 官方的 `GroupUser` 带 `bot: boolean`（群管家、QQ 小冰这类官方号是 true；
         * 普通号不返回或 false）。拿不到就当 false —— 误标真人当机器人比反过来更糟，
         * 所以只认明确的 true。
         */
        bot: raw.author?.bot === true,
      },
      atMe,
      text,
      attachments: attachmentsOf(raw),
      refIdx: refIdxOf(raw),
      ts: tsOf(raw),
      fullAccess: type === 'GROUP_MESSAGE_CREATE',
      raw,
    };
  }
  if (type === 'C2C_MESSAGE_CREATE') {
    const targetId = raw.author?.user_openid;
    if (!targetId) return null;
    const text = displayText(raw.content, () => '对方');
    return {
      scene: 'c2c',
      targetId,
      msgId: raw.id,
      sender: {
        openid: targetId,
        // 私聊平台常常只给 openid：这里先留 6 位短码，展示层会变成「私聊#XXXXXX」
        nickname: raw.author?.username || `…${String(targetId).slice(-6)}`,
        bot: raw.author?.bot === true,
      },
      atMe: true,
      text,
      attachments: attachmentsOf(raw),
      refIdx: null,
      ts: tsOf(raw),
      fullAccess: true,
      raw,
    };
  }
  return null;
}

/** 会话 key：群用 `group:<group_openid>`，私聊 `c2c:<user_openid>`。 */
export function conversationKey(scene, targetId) {
  return `${scene === 'c2c' ? 'c2c' : 'group'}:${targetId}`;
}
