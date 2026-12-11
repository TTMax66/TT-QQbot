/**
 * 发言决策：这条消息到底要不要叫醒 agent。
 *
 * 这是 onebot-hub 的 `agent.mode` 之外最关键的一块，也是官方插件（dsh-qqbot）缺的那块——
 * 它只处理 @，群里正常聊天完全看不见。全量模式下消息量很大，**每一条都叫模型 token 会炸**，
 * 所以必须先本地筛一遍。
 *
 * 三档：
 *  · mention：只在被 @ / 私聊时醒。最省 token。
 *  · assist：@ 必醒；疑问句、被叫名字、话题延续会加分，过阈值才醒。
 *  · active：阈值降低、冷却变短，更愿意插话。
 *
 * 保护：
 *  · 单群冷却（cooldownSec）
 *  · 单群每小时发言上限（maxPerHour）
 *  · 连续几轮「醒了但没说话」就退避，免得一直空转烧 token
 */

/** 疑问句信号：出现这些就当「有人在问问题」。 */
const QUESTION_RE = /(\?|？|吗|呢|怎么|为啥|为什么|是不是|能不能|要不要|有没有|多少|哪里|谁|啥|如何)/;
/** 不值得接的话：纯表情、纯单字、复读。 */
const LOW_VALUE_RE = /^(\s|\[小表情\]|\[动画表情\]|\[表情\]|哈+|呵+|嗯+|哦+|啊+|好+|顶+|赞+|[0-9]{1,2})$/;

function overlapScore(a, b) {
  const A = new Set(String(a ?? '').replace(/\s+/g, '').split(''));
  const B = new Set(String(b ?? '').replace(/\s+/g, '').split(''));
  if (!A.size || !B.size) return 0;
  let hit = 0;
  for (const ch of A) if (B.has(ch)) hit += 1;
  return hit / Math.max(A.size, B.size);
}

export class SpeakPolicy {
  #lastSpokeAt = new Map(); // conversationKey -> ts
  #hourly = new Map(); // conversationKey -> number[]（最近一小时的发言时间戳）
  #silentStreak = new Map(); // conversationKey -> 连续「醒了但没说话」次数
  #backoffUntil = new Map(); // conversationKey -> ts

  constructor({ config, log = () => {} }) {
    this.config = config;
    this.log = log;
    this.lastDecision = null;
  }

  /** 记一次真的发出去了（冷却与限额都靠这个）。 */
  noteSpoke(conversationKey) {
    const now = Date.now();
    this.#lastSpokeAt.set(conversationKey, now);
    const list = this.#hourly.get(conversationKey) ?? [];
    list.push(now);
    this.#hourly.set(conversationKey, list);
    this.#silentStreak.set(conversationKey, 0);
  }

  /**
   * 回合结束但一个字没说：连续几次就开始退避。
   *
   * 只在**模型真的跑完了一轮**之后调用。如果回合本身失败（消息没送进去、
   * 模型没跑），那是故障不是"它选择沉默"——把它算进沉默计数会导致
   * 「越问越不理人」：连续 3 次故障就退避 5 分钟，看起来像机器人傻了。
   */
  noteSilent(conversationKey) {
    const n = (this.#silentStreak.get(conversationKey) ?? 0) + 1;
    this.#silentStreak.set(conversationKey, n);
    if (n >= 3) {
      this.#backoffUntil.set(conversationKey, Date.now() + 5 * 60_000);
      this.#silentStreak.set(conversationKey, 0);
      this.log(`${conversationKey} 连续 ${n} 轮没说话，退避 5 分钟`);
    }
  }

  #hourCount(conversationKey) {
    const cutoff = Date.now() - 3_600_000;
    const list = (this.#hourly.get(conversationKey) ?? []).filter((t) => t >= cutoff);
    this.#hourly.set(conversationKey, list);
    return list.length;
  }

  /**
   * 决定要不要醒。
   * @param {object} msg 归一化后的 InboundMessage
   * @param {object} ctxs { conversationKey, recent: 最近几条文本, botNames: [] }
   * @returns {{wake:boolean, reason:string, score:number, tier:'hot'|'warm'|'cold'|'skip'}}
   */
  decide(msg, { recent = [], botNames = [] } = {}) {
    const key = msg.conversationKey ?? msg.targetId;
    const mode = msg.scene === 'c2c' ? 'mention' : this.config.group.mode;
    /**
     * 语音的转写文字也算「说了话」。
     *
     * 以前只在私聊的"纯媒体"判断里看过 `asrText`，后面的 always 分支和打分分支
     * 都只读 `msg.text` —— 群里发一条转写清楚的语音，会被当成"只有媒体"：
     * always 模式不醒，rule 模式按纯图底分算，直接漏消息（审查 2026-12-11 P1-1）。
     */
    const typedText = String(msg.text ?? '').trim();
    const asrText = (msg.attachments ?? [])
      .filter((a) => a && a.kind === 'voice' && a.asrText)
      .map((a) => String(a.asrText).trim())
      .filter(Boolean)
      .join(' ');
    const hasText = Boolean(typedText || asrText);
    const text = typedText || asrText;

    // ---- 硬短路：私聊一律醒；@ 一律醒 ----
    if (msg.scene === 'c2c') {
      /**
       * 私聊里的**纯图/表情**不立刻叫模型。
       *
       * 以前这里无条件 wake，于是"发一张图 → 模型马上回一句"，连发三样（图、表情、文字）
       * 会变成三轮，模型看到的顺序还乱。现在跟群聊一致：先识图，等一句文字再一起处理；
       * 语音有转写文字，不算"纯媒体"。
       * 开关共用 `group.mediaOnlyReply`（打开就恢复"见图就回"）。
       */
      const text0 = String(msg.text ?? '').trim();
      const hasMedia = (msg.attachments?.length ?? 0) > 0;
      if (!text0 && !asrText && hasMedia && !this.config.group.mediaOnlyReply) {
        return this.#record(key, {
          wake: false,
          reason: '只有图片/表情（私聊），等一句文字再一起处理',
          score: 0,
          tier: 'warm',
        });
      }
      return this.#record(key, { wake: true, reason: '私聊', score: 1, tier: 'hot' });
    }
    if (msg.atMe) return this.#record(key, { wake: true, reason: '被 @', score: 1, tier: 'hot' });
    if (mode === 'mention') return this.#record(key, { wake: false, reason: 'mention 模式只回 @', score: 0, tier: 'skip' });

    // ---- 冷却 / 限额 / 退避 ----
    // 两个开关各自独立：关掉就等于「无限制」，不做任何拦截。
    const backoff = this.#backoffUntil.get(key) ?? 0;
    if (Date.now() < backoff) {
      return this.#record(key, { wake: false, reason: '退避中（连续多轮没说话）', score: 0, tier: 'skip' });
    }
    if (Boolean(this.config.group.cooldownEnabled)) {
      const cooldownMs = this.config.group.cooldownSec * 1000;
      const last = this.#lastSpokeAt.get(key) ?? 0;
      if (cooldownMs > 0 && Date.now() - last < cooldownMs) {
        return this.#record(key, { wake: false, reason: `冷却中（${this.config.group.cooldownSec}s）`, score: 0, tier: 'warm' });
      }
    }
    if (Boolean(this.config.group.rateLimitEnabled)) {
      const limit = Number(this.config.group.maxPerHour);
      if (Number.isFinite(limit) && limit > 0 && this.#hourCount(key) >= limit) {
        return this.#record(key, { wake: false, reason: `已达每小时 ${limit} 条上限`, score: 0, tier: 'warm' });
      }
    }

    /**
     * `speak.mode=always`：**不看打分**，够格（有内容）就直接叫模型。
     *
     * 以前这个配置项只在设置页和 schema 里存在，逻辑层一次都没读过 —— 填了等于没填。
     * 冷却 / 每小时限额仍然在这之前生效，所以它不会变成刷屏开关。
     */
    if (String(this.config.speak?.mode ?? 'rule') === 'always') {
      const hasMedia = (msg.attachments?.length ?? 0) > 0;
      if (!hasText && !hasMedia) {
        return this.#record(key, { wake: false, reason: '空消息', score: 0, tier: 'warm' });
      }
      /**
       * always 也**不把「只有图片/表情」当一句话**：图和识图结果会先入档，
       * 等群友补一句文字时一起交给模型（`mediaOnlyReply` 打开才「见图就回」）。
       * 否则默认 always 下，谁发一个表情都会让模型自顾自回一句。
       */
      if (!hasText && hasMedia && !this.config.group.mediaOnlyReply) {
        return this.#record(key, {
          wake: false,
          reason: '只有图片/表情，等一句文字再一起处理（always 模式）',
          score: 0,
          tier: 'warm',
        });
      }
      return this.#record(key, { wake: true, reason: 'always 模式（不筛打分）', score: 1, tier: 'hot' });
    }

    // ---- 打分 ----
    if (!text.trim()) {
      /**
       * 只有图片/文件、没有文字的消息。
       *
       * 早先是无条件跳过（reason: 空消息），于是**纯图片永远不会叫醒模型**——
       * 群友发张图再 @ 一下，AI 也跟没看见一样。现在：
       *  · 带 @ 的早就走了上面的硬短路；
       *  · 这里给一个不低的底分（图片本身是有信息量的），仍然要过阈值，
       *    active/低阈值时才更容易接，不会变成"见图就回"。
       */
      const hasMedia = Array.isArray(msg.attachments) && msg.attachments.length > 0;
      if (!hasMedia) {
        return this.#record(key, { wake: false, reason: '空消息', score: 0, tier: 'warm' });
      }
      /**
       * 只有图片/表情、没有文字：**默认不叫模型**。
       *
       * 图不会丢——入站时会先下载 + 识图（`preAnalyze`），等群友补一句文字时，
       * 图和它的描述会跟那句话一起交给模型（带附件的冷消息会被补进同一轮）。
       * 以前这里给了 0.3 的底分，active 模式下阈值会被压到 0.25，于是
       * **单发一张图就会让模型自顾自回一句**（真机 21:06 就是这样）。
       * 想要"见图就回"的，把 `group.mediaOnlyReply` 打开。
       */
      if (!this.config.group.mediaOnlyReply) {
        return this.#record(key, {
          wake: false,
          reason: '只有图片/表情，等一句文字再一起处理（group.mediaOnlyReply=false）',
          score: 0,
          tier: 'warm',
        });
      }
      let mediaScore = 0.3;
      const bits = ['base 0.3（只有媒体）'];
      if (recent.length >= 4) {
        mediaScore += 0.15;
        bits.push('+0.15 群里在热聊');
      }
      let mediaThreshold = this.config.group.threshold;
      if (mode === 'active') mediaThreshold = Math.max(0.25, mediaThreshold - 0.2);
      const mediaWake = mediaScore >= mediaThreshold;
      return this.#record(key, {
        wake: mediaWake,
        reason: mediaWake
          ? `媒体消息 ${mediaScore.toFixed(2)} ≥ ${mediaThreshold}（${bits.join(' ')}）`
          : `媒体消息 ${mediaScore.toFixed(2)} < ${mediaThreshold}`,
        score: mediaScore,
        tier: mediaWake ? 'cold' : 'warm',
      });
    }
    if (LOW_VALUE_RE.test(text.trim())) {
      return this.#record(key, { wake: false, reason: '低价值消息（纯表情/单字）', score: 0, tier: 'skip' });
    }

    let score = 0.2;
    const bits = ['base 0.2'];
    if (QUESTION_RE.test(text)) {
      score += 0.25;
      bits.push('+0.25 疑问句');
    }
    // 提到机器人名字（模糊：任一名字片段出现在正文里）
    const named = (botNames.length ? botNames : []).some((n) => n && n.length >= 2 && text.includes(n));
    if (named) {
      score += 0.25;
      bits.push('+0.25 提到我');
    }
    // 话题延续：和前一条有字面重叠
    const prev = recent.at(-1);
    if (prev && overlapScore(text, prev) > 0.25) {
      score += 0.2;
      bits.push('+0.2 话题延续');
    }
    // 群正热闹
    if (recent.length >= 4) {
      score += 0.15;
      bits.push('+0.15 群里在热聊');
    }
    if (text.length < 4) {
      score -= 0.3;
      bits.push('-0.3 太短');
    }

    let threshold = this.config.group.threshold;
    /**
     * 两种模式调阈值（原插件 `group.mode` 的三个取值）：
     *  · assist：@ 必醒，其余靠打分（推荐值，阈值不调）
     *  · active：更愿意主动插话，阈值降 0.2（下限 0.25）
     */
    if (mode === 'active') threshold = Math.max(0.25, threshold - 0.2);
    const wake = score >= threshold;
    return this.#record(key, {
      wake,
      reason: wake ? `打分 ${score.toFixed(2)} ≥ ${threshold}（${bits.join(' ')}）` : `打分 ${score.toFixed(2)} < ${threshold}`,
      score,
      tier: wake ? 'cold' : 'warm',
    });
  }

  #record(key, decision) {
    this.lastDecision = { at: Date.now(), key, ...decision };
    return decision;
  }

  /** 状态面板用。 */
  snapshot(conversationKeys = []) {
    const cooldownOn = Boolean(this.config.group.cooldownEnabled);
    const rateOn = Boolean(this.config.group.rateLimitEnabled);
    return {
      last: this.lastDecision,
      cooldownEnabled: cooldownOn,
      rateLimitEnabled: rateOn,
      conversations: conversationKeys.map((k) => ({
        key: k,
        cooldownLeftMs: cooldownOn
          ? Math.max(0, (this.#lastSpokeAt.get(k) ?? 0) + this.config.group.cooldownSec * 1000 - Date.now())
          : 0,
        spokeLastHour: this.#hourCount(k),
        silentStreak: this.#silentStreak.get(k) ?? 0,
      })),
    };
  }
}
