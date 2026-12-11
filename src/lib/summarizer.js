/**
 * 上下文摘要：把聊过的东西压缩成"以后还用得上"的要点。
 *
 * 为什么需要：会话日志只增不减，聊到几百条之后每轮都要把越来越长的历史喂给模型——
 * 又慢又贵，而且模型会开始"记混"。但直接截断又会把"谁的外号是什么""他家里什么情况"
 * 这类真正有用的东西一起丢掉。
 *
 * 做法：
 *  · 每 N 轮把最近的转录交给模型，产出一份**要点式摘要**（人物/偏好/事件/梗）；
 *  · 摘要存盘，注入 system prompt 的【长期摘要】段；
 *  · 和会话轮转配合：换新会话时上下文从零开始，但摘要跟着走——这就是
 *    「太久远的只让它知道发生过什么」。
 *
 * 摘要刻意**不记**：寒暄、一次性玩笑、重复内容、机器人自己的客套话。
 */

import fs from 'node:fs';
import path from 'node:path';

/** 老版本「没有值得记的要点」时写进 text 的占位符：它不是摘要内容，加载时清掉。 */
export const EMPTY_SUMMARY_TEXT = '（这一段没有值得记的要点）';

/** 摘要最多保留多少条（按会话算，超出淘汰最久没更新的）。 */
const DEFAULT_LIMIT = 200;
/** 换行符常量：这个文件里有大量拼接，直接写字面量容易在编辑时被当成真换行。 */
const NL = '\n';


/**
 * 摘要的提示词。
 *
 * 要求写得具体（"人物的外号"而不是"重要信息"）：越抽象，模型越会把整段聊天
 * 抄一遍，摘要就失去了压缩的意义。
 */
/**
 * 摘要的提示词。
 *
 * 2026-12-10 重写。旧版有三个硬伤：
 *
 *  1. **自相矛盾**：正文说「不要写个人偏好、家庭/工作背景」，后面的 FACT 段
 *     又要求「只写明说过的：住在哪、做什么工作、养了什么、喜好忌讳」——
 *     同一件事一段禁一段写，模型只能猜。
 *  2. **禁写的理由是假的**：旧版写「这些每轮都会以【这几条消息里的人】直接给你」，
 *     而那段实际只给「本批发言人 + 已有档案 + 档案有变化」的人（`prompt.mjs:252-263`），
 *     名册默认关（`memory.rosterEnabled=false`）、事实最多 8 条。
 *     拿一个不成立的前提去删真正有用的长期信息，等于主动丢记忆。
 *  3. **没规定顺序**：`carryOver()` 取末尾当"最近"、`set()` 截断取开头当"越早"，
 *     两处假设相反。于是超限被截掉的恰好是最新的几条。
 *     现在提示词**明确规定**「越早的在前、越新的在后」，代码统一按这个来。
 *
 * 所以现在的写法是：只禁"重复的身份标签"（姓名/openid/群主这类系统每轮确实会给），
 * 明说过的长期情况**要留**；顺序写死。
 */
export const SUMMARY_SYSTEM = [
  '你把群聊压缩成「以后还用得上」的要点。**按时间顺序写：越早的事在前，越新的事在后。**',
  '',
  '要保留：',
  '· 发生过的事、约定、承诺、矛盾（谁说的、后来怎么了）',
  '· 群里特有的梗和黑话',
  '· 只有这里才知道的背景（讨论过的选型、踩过的坑、结论）',
  '· 群友**明说过**的长期情况：住在哪、做什么工作、养了什么、明确的喜好/忌讳',
  '',
  '不要写：',
  '· 寒暄、一次性玩笑、重复内容、机器人自己的客套话、「已验证功能正常」这类测试记录',
  '· 人物档案式的行（姓名 + openid + 群主/管理员身份）——这些系统每轮会另外给出，写进来只是重复',
  '',
  '用「- 」开头的要点，每条一行；同一件事合并成一条，不要按时间流水账。',
  '每一条都要能回答「以后什么时候会用到它」；回答不了就删掉。',
  '如果这批确实没什么值得记的，**只输出一个「无」字**：不加标点、不加「- 」、不解释。',
].join('\n');

/**
 * 摘要生成：把「已有摘要 + 最近聊天」合并成新摘要。
 *
 * 两句硬要求都写在**最后**（模型对末尾指令最敏感）：
 *  · 顺序：越早在前、越新在后 —— 与 `set()` 截断、`carryOver()` 取末尾保持一致；
 *  · 「无」只认单字 —— `runSummary` 用的是 `/^无\s*$/`，写成「无。」「- 无」
 *    「（无）」都会被当成一条真摘要存下来（2026-12-10 实测）。
 */
export function buildSummaryPrompt({ previous = '', lines = '', maxChars = 800, incrementChars = 0 } = {}) {
  /**
   * **增量摘要**（用户 m03002 提的算法）。
   *
   * 关键点不是"总上限 800 字"，而是**这一批只准新增多少**：
   * 以前只说「最多 800 字」，模型往往一批就把 800 字填满，于是第二三次摘要
   * 立刻触发封卷——180 条对话就换一卷，等于没有连续性。
   *
   * 现在明确：老要点**原样抄回来**（可以删过时的、可以合并近义的），
   * 这一批新增最多 `incrementChars` 字（约 3~5 条）。这样 800 字的卷
   * 要攒好几批（几百上千条消息）才封，模型记得住连续的一段事。
   */
  const inc = Math.max(0, Math.floor(Number(incrementChars) || 0));
  return [
    previous ? `【已有摘要】（老要点原样保留；过时/被推翻的删掉，近义的合并）\n${previous}` : '【已有摘要】（还没有）',
    '',
    '【本批新聊天】',
    lines || '（没有内容）',
    '',
    `请输出更新后的完整摘要：最多 ${maxChars} 字。`,
    inc > 0
      ? `其中**本批新增**最多 ${inc} 字（约 3~5 条）：只写这批里新冒出来的事，别把老的改写成另一种说法。`
      : '只写这批里新冒出来的事，老要点不要改写成另一种说法。',
    '按时间顺序，越早的事在前、越新的事在后（超字数时优先保留**后面**更新的内容）。',
    '如果本批没有值得记的，把【已有摘要】原样输出（什么都没有时才输出「无」）。',
  ].join('\n');
}

/**
 * 摘要 + 事实提炼的系统提示词（一次调用同时产出两样）。
 *
 * 为什么合并：单独为事实再发一次请求，等于把同一段聊天重新喂一遍。
 * 合并后输入不变、输出多几行，成本几乎一样。
 *
 * **宁可漏，不要错**：误判断的事实会躺在档案里误导后面每一轮，比漏记严重得多。
 *
 * 与正文摘要的分工（2026-12-10 重写时理清）：
 *  · 正文保留「群友明说过的长期情况」——模型每轮都会看到，能用来回答；
 *  · FACT 行进**人物档案**（`memory.addPersonFact`），按 openid 挂到具体的人身上。
 * 两者内容可能重叠，但格式不同、用途不同：正文给"这段时间"用，FACT 给"这个人"用。
 * 旧版没讲清这一点，还顺手在正文里禁掉了同一批信息，等于两头都丢。
 */
export const SUMMARY_FACTS_PART = [
  '【另外】如果这批聊天里有人**明确说出**了关于某个群友的长期事实',
  '（不是玩笑、不是假设、不是"如果/假如"、不是机器人自己说的），在要点之后另起一行写：',
  'FACT|openid|一句话事实',
  '· openid 必须是聊天里真实出现过的那个 id，**抄不准就不要写**；',
  '· 只写**明说过**的：住在哪、做什么工作、养了什么、明确的喜好/忌讳/约定；',
  '· 拿不准、开玩笑、反讽、角色扮演、推测——**一律不写**。漏掉没关系，记错会一直错。',
  '· 没有就**完全不要**写 FACT 行。一次最多 3 条，宁少勿多。',
].join('\n');

export const SUMMARY_AND_FACTS_SYSTEM = [SUMMARY_SYSTEM, SUMMARY_FACTS_PART].join(NL + NL);

/**
 * 「更早的纪要」的系统提示词 —— 摘要的摘要。
 *
 * 为什么需要：长期摘要只装得下最近一段（`maxChars`），封存的老卷又只在磁盘上、
 * 模型不主动查就看不见。聊上几百轮之后，模型对"很久以前发生过什么"完全没有概念。
 * 把几卷老摘要再压成一段「更早的纪要」，每轮带进 system[1]，它就能知道
 * "这 180 条之外还聊过什么"——而且体积是收敛的。
 *
 * 原则和摘要一致：宁可少写，不要编。
 */
export const EPOCH_SYSTEM = [
  '你把几段「时期纪要」合并成一段更早的长期纪要。只保留：',
  '· 发生过的大事件、约定、承诺、矛盾（后来怎么了）',
  '· 群里特有的梗和黑话',
  '· 只有这里才知道的背景（选型、踩过的坑、结论）',
  '',
  '不要写人物档案（姓名/openid/身份/偏好/家庭背景）——这些每轮都会另行给你。',
  '不要写寒暄、一次性玩笑、测试记录。',
  '',
  '用「- 」开头，2~5 条，每条一行；越久远的事越靠前，最近的放最后。',
  '只写以后真会用到的；宁可少写，不要编。',
].join('\n');

/**
 * 合并提示词：给几段已有的纪要（老卷或更早的纪要），让模型压成一段。
 *
 * @param {{parts?:string[], maxChars?:number, kind?:'fold'|'merge'}} [opts]
 */
export function buildEpochPrompt({ parts = [], maxChars = 200, kind = 'fold' } = {}) {
  const head = kind === 'merge' ? '【要合并的几段更早的纪要】' : '【要合并的几封存的旧摘要】';
  return [
    head,
    ...parts.map((p, i) => `—— 第 ${i + 1} 段 ——\n${String(p ?? '').trim() || '（空）'}`),
    '',
    `请输出合并后的一段纪要：最多 ${maxChars} 字，2~5 条要点。`,
  ].join('\n');
}

/**
 * 这一次摘要最多喂多少条消息。
 *
 * 为什么需要它（2026-11-03 用户提出）：
 * 摘要有两个触发条件——"聊够 N 轮"和"攒够 M 条消息"，但它们**压缩的粒度**以前不是同一个：
 * 轮数到了也按 `inputLines`（默认 200）切，条数到了也按 200 切，而阈值是 300。
 * 于是"300 条到了"实际只压了 200 条，剩下 100 条要等下一次触发；
 * 从网页上看就是"计数到了、摘要却只覆盖了一部分"，像是压到了别的地方。
 *
 * `byMessages`（默认开）就是统一口径：**不管谁先到，每次都按 `everyMessages` 条切**。
 * 这样两个触发条件压的完全是同一套切法——从游标往后、按存档顺序取 M 条，
 * 压过的不会再被取到，没压过的也不会漏。
 *
 * 退回 `inputLines` 的两种情况：开关关掉（旧行为），或者 `everyMessages: 0`（关掉了按条数触发，
 * 没有"每次多少条"这个概念）。
 *
 * @param {{byMessages?:boolean, everyMessages?:number, inputLines?:number}} [cfg]
 * @returns {number} 本次最多取几条（至少 1）
 */
export function summaryBatchSize(cfg = {}) {
  const lines = Math.max(1, Math.floor(Number(cfg.inputLines) || 200));
  const every = Math.max(0, Math.floor(Number(cfg.everyMessages) || 0));
  if (cfg.byMessages !== false && every > 0) return every;
  return lines;
}

/**
 * 模型说「这一批没有值得记的」时的判定。
 *
 * `runSummary` 以前用 `/^无\s*$/`，只认一个孤零零的「无」字；实测模型
 * 会写成 `无。`、`- 无`、`**无**`、`（无）`、`无（本段没有新信息）`，
 * 这些全部被当成**一条真摘要**存下来，覆盖掉原来的正文。更糟的是它会顺着
 * 「已有摘要」继续往后滚，旧内容被一句"无"顶掉且不可恢复。
 *
 * 判定放宽成：去掉 Markdown 装饰和标点后，剩下的只有「无 / 没有 / 暂无」
 * （允许后面跟一个括号解释）。宁可把一句废话当空，也别把空当成摘要。
 *
 * @param {string} text
 * @returns {boolean}
 */
export function isEmptySummary(text) {
  let t = String(text ?? '').trim();
  if (!t) return true;
  // ① 去掉 Markdown 装饰和标点
  t = t
    .replace(/[*_`#>·•\-]/g, '')
    .replace(/[。．.!！?？,，;；、\s]/g, '')
    .trim();
  // ② 去掉**整个尾巴**上包着的括号解释：「无（本段没有新信息）」「无要点（重复闲聊）」
  //    只吃包住结尾的那种；「无聊的玩笑（真的）」中间的正文不受影响。
  while (/（[^（）]*）$|\([^()]*\)$/.test(t)) {
    t = t.replace(/（[^（）]*）$|\([^()]*\)$/, '').trim();
  }
  if (!t) return true;
  return /^(无|没有|暂无|无内容|没有内容|无要点|没有要点|无值得记的)$/.test(t);
}

/**
 * 封卷后留给新卷的「接续」：从旧卷正文里取最近几条要点。
 *
 * 为什么需要（2026-12-06 实测）：封卷时旧版这里是 `text: ''`，
 * 于是 `get()` 返回 null，`buildSystemContext()` 里那段 `【长期摘要】`
 * **整块消失**——system[1] 从 1313 字掉到 508 字，DeepSeek 的前缀缓存
 * 从第 1 条消息之后全部作废（一次丢 3609 token）。
 * 更糟的是模型在那之后真的不记得任何更早的事了。
 *
 * 取**末尾**几条而不是开头：摘要按「越久远越靠前」写，最近的事在最后。
 * 加一句出处说明，模型才知道更早的内容要去卷里查。
 *
 * @param {string} text 旧卷正文
 * @param {number} [keepChars] 大致保留多少字（默认 200）
 * @returns {string} 可直接当新卷正文用的接续文本（旧卷为空时返回 ''）
 */
/**
 * **封卷后新卷的起点**：从"模型输出的完整摘要"里，把**老要点已经说过的那部分**去掉。
 *
 * 为什么必须有（2026-12-10 实测）：
 *   摘要模型每次都返回**完整摘要**（老要点 + 本批新增），而封卷存的是 `prev.text`。
 *   旧代码封完卷直接把 `finalText`（完整摘要）当新卷正文，于是新卷里**仍然有全部旧要点**——
 *   卷 1 和卷 2 内容重叠一大半，800 字几乎立刻又被填满，第二三次摘要马上再封一卷。
 *   实测 12 批、maxChars=200：卷 1..10 全是"老要点 + 一批新"，卷间重复度极高。
 *
 * 现在：按行找**公共前缀**（顺序规则保证老要点在前、新增在后），
 * 取公共前缀之后的行作为新卷起点；一行都对不上（模型整体重写了）就退化成
 * `carryOver()` —— 保留最近 `keepChars` 字，至少不会把整卷抄进去。
 *
 * @param {string} previousText 封卷前那一版（已经原样存进卷里）
 * @param {string} nextText     模型给出的完整摘要
 * @param {number} [keepChars]  退化时保留多少字
 * @returns {string} 新卷正文（可能为空 → 调用方用 carryOver 兜底）
 */
export function incrementalTail(previousText, nextText, keepChars = 200) {
  const prevRows = String(previousText ?? '')
    .split(NL)
    .map((x) => x.trim())
    .filter(Boolean);
  const nextRows = String(nextText ?? '')
    .split(NL)
    .map((x) => x.trim())
    .filter(Boolean);
  if (!nextRows.length) return '';
  if (!prevRows.length) return String(nextText ?? '').trim();

  /** 逐行找公共前缀：模型按"越早在前"写，老要点通常原样抄回来。 */
  let k = 0;
  while (k < prevRows.length && k < nextRows.length && prevRows[k] === nextRows[k]) k += 1;
  /**
   * 允许模型把老要点**合并/改写**几条：只要前缀覆盖了老内容的大部分（≥一半行数），
   * 就认为前缀之后是新增。覆盖不到一半说明它整体重写了，退回 carryOver。
   */
  if (k >= Math.ceil(prevRows.length / 2)) {
    const tail = nextRows.slice(k);
    if (tail.length) return tail.join(NL);
  }
  return carryOver(nextText, keepChars);
}

export function carryOver(text, keepChars = 200) {
  const rows = String(text ?? '')
    .split(NL)
    .map((s) => s.trim())
    .filter(Boolean);
  if (!rows.length) return '';
  const budget = Math.max(60, Math.floor(Number(keepChars) || 200));
  const picked = [];
  let used = 0;
  // 从后往前收，凑够预算就停——最近的事最有用
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i];
    if (used + row.length > budget && picked.length) break;
    picked.unshift(row);
    used += row.length + 1;
    if (used >= budget) break;
  }
  const more = picked.length < rows.length;
  return [
    ...picked,
    more ? `（以上是更早那段的结尾；再往前的内容已封进旧卷，用 qq_lookup{what:"summary", volume:N} 查）` : '',
  ].filter(Boolean).join(NL);
}

/**
 * 把「提炼人物事实」那一段从提示词里剥掉。
 *
 * 用在哪：用户关掉 `summary.extractFacts` 时，"通用"提示词里可能还带着 FACT 段的
 * 输出格式说明——留着它，模型会照格式吐 `FACT|...` 行，而这条路径**不解析**事实，
 * 那些行就会当成摘要正文被存进去。
 *
 * 只认内置那段的起始标记（`【另外】`），自己写的提示词不受影响。
 */
export function stripFactsSection(text) {
  const s = String(text ?? '');
  const i = s.indexOf('【另外】');
  return (i >= 0 ? s.slice(0, i) : s).trim();
}

/**
 * 这一轮摘要该用哪份 system 提示词。
 *
 * 优先级（2026-11-02 定稿）：
 *  · 提炼事实时：`promptWithFacts` > `prompt`（通用）> 内置带 FACT 版；
 *  · 关掉提炼时：`promptPlain` > `prompt`（通用，**剥掉 FACT 段**）> 内置无 FACT 版。
 *
 * 为什么"通用"是基线：配置默认只填这一份（另外两份是空串），
 * 用户改"通用"就一定要生效。以前三份都填了默认值，而专用两份优先级更高，
 * 于是"通用"那一栏改了永远没用。
 *
 * @param {object} cfg `config.summary`
 * @returns {string} 非空提示词
 */

export function pickSummarySystem(cfg = {}) {
  const extract = cfg?.extractFacts !== false;
  const general = String(cfg?.prompt ?? '').trim();
  const withFacts = String(cfg?.promptWithFacts ?? '').trim();
  const plain = String(cfg?.promptPlain ?? '').trim();

  if (extract) {
    /**
     * 开事实提炼——必须保证系统提示词**说出 FACT 格式**，否则
     * `splitSummaryAndFacts()` 永远拿不到 FACT 行，事实提炼静默失效。
     *
     * 2026-12-10 实测的坑：用户只在「通用」里填了自己的摘要要求（非常合理，
     * 那一栏看着就是通用的），旧代码 `withFacts || general || …` 直接拿它当整份
     * 系统提示词 → 不含 FACT 段 → 一条事实都提炼不出来，而且**没有任何报错**。
     *
     * 现在的规则：用户的自定义文本是「正文规矩」，FACT 段由这里补齐：
     *  · 填了「摘要+事实」就整段照用（用户已经自己写全了）；
     *  · 否则把 FACT 段**追加**在用户文本后面；
     *  · 用户文本里自己带了 FACT 规格（含 `FACT|openid|` 字样）就不追加，
     *    否则两段规格打架。这类文本里同样**不**解析 FACT —— 见下面的说明。
     */
    if (withFacts && withFacts.includes('FACT|')) return withFacts;
    const body = withFacts || general;
    if (!body) return SUMMARY_AND_FACTS_SYSTEM;
    if (body.includes('FACT|')) return body;
    return [body, SUMMARY_FACTS_PART].join(NL + NL);
  }

  /**
   * 关掉事实提炼：通用那份里可能带着 FACT 输出格式，
   * 留着会让模型照格式吐 `FACT|…` 行，而这条路径**不解析**事实，
   * 那些行会被当成摘要正文存下来。
   */
  if (plain) return stripFactsSection(plain);
  return stripFactsSection(general) || SUMMARY_SYSTEM;
}

/**
 * 从模型输出里切出「摘要正文」和「事实行」。
 *
 * 模型不一定严格按格式来（FACT 混在要点中间、少个竖线都可能），所以这里宽松解析：
 * 认得出来就收，认不出来就当摘要留着——**绝不能因为格式不对就把摘要丢掉**。
 *
 * @param {string} raw 模型原始输出
 * @returns {{ text: string, facts: Array<{openid:string, text:string}> }}
 */
export function splitSummaryAndFacts(raw = '') {
  const facts = [];
  const keep = [];
  for (const line of String(raw ?? '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    /**
     * 两种写法都认：`FACT|openid|事实` 和 `FACT：openid｜事实`。
     * 做法是**先剥掉 FACT 前缀**，再按竖线切——比堆正则稳，
     * 也避免「冒号后面还要再跟一个竖线」这种过严的模式把正常行判错。
     */
    const body = trimmed.replace(/^[-*\s]*FACT\s*[:：]?\s*/i, '');
    if (body !== trimmed) {
      // 去掉开头的竖线，然后按竖线切字段
      const fields = body.replace(/^[|｜]\s*/, '').split(/[|｜]/);
      if (fields.length >= 2) {
        const openid = String(fields[0]).trim();
        const text = fields.slice(1).join('|').replace(/\s+/g, ' ').trim();
        // openid 形状校验：模型偶尔会写人名而不是 id
        const looksLikeId = /^[A-Za-z0-9_-]{4,80}$/.test(openid);
        // 事实要够长才有信息量；「他很友好」这种废话不要
        if (looksLikeId && text.length >= 4 && text.length <= 200) facts.push({ openid, text });
        continue;
      }
      // 只有 FACT 没有字段：丢掉，不要当摘要正文
      continue;
    }
    // 只写了 FACT 但格式不对：不要当摘要正文（会污染摘要），也不收
    if (/^[-*\s]*FACT\b/i.test(trimmed)) continue;
    keep.push(trimmed);
  }
  return { text: keep.join('\n').trim(), facts: facts.slice(0, 3) };
}

/**
 * 调一次纯文本模型（摘要用）。
 *
 * 不用视觉链路那套：这里只发文本、只要文本，出错就返回 ok:false 让上层跳过
 * ——摘要失败不该影响聊天。
 */
export async function completeText({ llm, provider = '', model = '', system = '', prompt = '', timeoutMs = 60_000, signal } = {}) {
  if (!llm || typeof llm.stream !== 'function') return { ok: false, note: '宿主没有 llm 服务' };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(2000, timeoutMs));
  if (signal) signal.addEventListener('abort', () => controller.abort(), { once: true });
  try {
    const messages = [];
    if (system) messages.push({ role: 'system', content: [{ type: 'text', text: String(system) }] });
    messages.push({ role: 'user', content: [{ type: 'text', text: String(prompt) }] });
    const iterator = llm.stream({ provider, model, messages, signal: controller.signal });
    let text = '';
    for await (const chunk of iterator) {
      if (chunk?.type === 'text-delta') text += String(chunk.text ?? '');
      else if (chunk?.type === 'finish' && chunk.reason?.kind === 'error') {
        return { ok: false, note: `模型报错：${chunk.reason.failure?.message ?? '未知'}` };
      } else if (chunk?.type === 'finish' && chunk.reason?.kind === 'aborted') {
        return { ok: false, note: '摘要超时或被取消' };
      }
    }
    const clean = text.trim();
    return clean ? { ok: true, text: clean } : { ok: false, note: '模型返回空内容' };
  } catch (err) {
    return { ok: false, note: `摘要调用失败：${err?.message ?? err}` };
  } finally {
    clearTimeout(timer);
  }
}

export class SummaryStore {
  /**
   * @param {object} opts
   * @param {string} opts.file   `summaries.json` 的完整路径
   * @param {number} [opts.limit]
   * @param {(m:string)=>void} [opts.log]
   */
  constructor({ file = '', limit = DEFAULT_LIMIT, log = () => {}, maxChars = 800, history = null, sealAt = 0.6, maxVolumes = 30, maxEpochChars = 260, maxEpochs = 24 } = {}) {
    this.file = file || '';
    this.limit = Math.max(1, Math.floor(Number(limit) || DEFAULT_LIMIT));
    /**
     * **硬上限**。以前 `maxChars` 只是提示词里的一句请求，模型不听话就一路涨——
     * 摘要是要**每轮**塞进上下文的，涨一倍就是每轮多烧一倍 token。
     * 现在写入时就切：超了留前面（越新的越靠后？不，摘要按"越久远越靠前"写，
     * 所以截断留**前面**会丢掉最近的，这里改成留前面 + 明确标一句"已截断"）。
     */
    this.maxChars = Math.max(200, Math.floor(Number(maxChars) || 800));
    this.log = log;
    /** 版本归档（可选）：每次覆盖前把旧版追加进历史文件。 */
    this.history = history;
    /**
     * **分卷阈值**：当前摘要涨到这个比例就"封卷"，另起一卷。
     *
     * 为什么需要：摘要只有一条、又受 `maxChars` 压着，聊得越久早期内容就被挤得越狠——
     * 到最后只剩"最近发生的"，很久以前的人和事全被挤掉了（用户 2026-11-02 指出）。
     * 封卷后：老的那一卷**原文保留**（不进上下文，模型需要时用工具查），
     * 新的一卷从零开始只装新内容，密度就一直是健康的。
     */
    this.sealAt = Math.max(0.3, Math.min(1, Number(sealAt) || 0.6));
    /** 每个会话最多留几卷（封得太老的先丢，防止无限增长）。 */
    this.maxVolumes = Math.max(1, Math.floor(Number(maxVolumes) || 30));
    /** @type {Map<string, {text:string, at:number, turns:number, cursor:number}>} */
    this.map = new Map();
    /**
     * 封存的历史卷：key → [{ idx, text, from, cursor, at, turns, reason }]
     * 只落盘、**不进上下文**，模型用 `qq_lookup{what:'summary', volume:N}` 查。
     */
    this.volumes = new Map();
    /**
     * 「更早的纪要」（摘要的摘要）：key → [{ idx, text, chars, from, cursor, at, volumes, level }]
     *
     * 由 `engine.runEpoch()` 把几卷老摘要（或几段旧纪要）再压一次得到，
     * **进上下文**（system[1] 的【更早的纪要】），所以体积必须收敛：
     * 引擎会在段数超过 `summary.epochMax` 时把最老的几段再合并。
     */
    this.epochs = new Map();
    /** 每段纪要的硬上限（引擎按配置传进来；这里兜底防止模型不听话）。 */
    this.maxEpochChars = Math.max(80, Math.floor(Number(maxEpochChars) || 260));
    /** 每个会话最多留几段（引擎正常合并时远到不了；这里只防失控）。 */
    this.maxEpochs = Math.max(1, Math.floor(Number(maxEpochs) || 24));
    this.stats = { generated: 0, failed: 0, skipped: 0, trimmed: 0, lastError: null };
    this.load();
  }

  get enabled() {
    return Boolean(this.file);
  }

  load() {
    this.map = new Map();
    if (!this.file) return this;
    try {
      if (!fs.existsSync(this.file)) return this;
      const raw = JSON.parse(fs.readFileSync(this.file, 'utf8'));
      const rows = raw && typeof raw === 'object' && raw.entries && typeof raw.entries === 'object' ? raw.entries : {};
      const vols = raw && typeof raw === 'object' && raw.volumes && typeof raw.volumes === 'object' ? raw.volumes : {};
      for (const [key, list] of Object.entries(vols)) {
        if (!Array.isArray(list)) continue;
        this.volumes.set(
          String(key),
          list.filter((v) => v && typeof v === 'object' && v.text).map((v) => ({
            idx: Number(v.idx) || 0,
            text: String(v.text),
            /**
             * 字数。原插件在产出侧就带 `chars`，独立版漏了 → 网页「摘要」页
             * 每一卷都显示 `0 字`。老数据没有这个字段，按 text 长度补。
             */
            chars: Number.isFinite(v.chars) ? Number(v.chars) : String(v.text).length,
            from: Number(v.from) || 0,
            cursor: Number(v.cursor) || 0,
            at: Number(v.at) || 0,
            turns: Number(v.turns) || 0,
            reason: String(v.reason ?? ''),
            deprecated: Boolean(v.deprecated),
          })),
        );
      }
      /**
       * 「更早的纪要」也一起读回：它们是**进上下文**的长期记忆，
       * 丢了等于模型把几百轮前的事全忘了。
       */
      const eps = raw && typeof raw === 'object' && raw.epochs && typeof raw.epochs === 'object' ? raw.epochs : {};
      for (const [key, list] of Object.entries(eps)) {
        if (!Array.isArray(list)) continue;
        this.epochs.set(
          String(key),
          list
            .filter((v) => v && typeof v === 'object' && v.text)
            .map((v) => ({
              idx: Number(v.idx) || 0,
              text: String(v.text),
              chars: Number.isFinite(v.chars) ? Number(v.chars) : String(v.text).length,
              from: Number(v.from) || 0,
              cursor: Number(v.cursor) || 0,
              at: Number(v.at) || 0,
              volumes: Array.isArray(v.volumes) ? v.volumes.map(Number).filter(Boolean) : [],
              level: Math.max(1, Number(v.level) || 1),
              deprecated: Boolean(v.deprecated),
            })),
        );
      }
      for (const [key, entry] of Object.entries(rows)) {
        if (!entry || typeof entry !== 'object') continue;
        let text = String(entry.text ?? '').trim();
        /**
         * **空正文的条目也要留**：`cursor` / `turnMark` 存在这里，丢了就等于
         * "从没压过"——下次按阈值又压一遍同一段，或者永远不再触发。
         * （`touch()` 只推进游标、不写正文时就是这种条目。）
         */
        if (text === EMPTY_SUMMARY_TEXT) text = '';
        this.map.set(String(key), {
          text,
          at: Number(entry.at) || 0,
          turns: Number(entry.turns) || 0,
          // 老文件没有 cursor：当作 0（下次会把最近一段重新压一遍，只会多一次开销，不会漏）
          cursor: Number(entry.cursor) || 0,
          from: Number(entry.from) || 0,
          reason: String(entry.reason ?? ''),
          by: entry.by === 'manual' ? 'manual' : 'auto',
          deprecated: Boolean(entry.deprecated),
          turnMark: Number(entry.turnMark) || 0,
          /**
           * **计数基准**（网页上「清空计数」用）。
           *
           * 和 `cursor` 是两件事：`cursor` 决定"下次摘要压哪一段"，
           * `countFrom` 只决定"从现在起攒够多少条才触发"。
           * 分开的好处：清空计数**不会让中间那些消息漏出摘要**——
           * 它们没被压过，游标还在原处，下次照常压进去。
           */
          countFrom: Number(entry.countFrom) || 0,
        });
      }
    } catch (err) {
      this.log(`读摘要失败（当作没有）：${err?.message ?? err}`);
    }
    return this;
  }

  /**
   * 取当前摘要。**废弃的当作没有**（对模型完全不可见）。
   *
   * 在这里统一拦住，而不是让每个调用方各自 `if (!x.deprecated)`——
   * 漏一处就会把废弃的内容又注入回上下文。
   */
  get(key) {
    const hit = this.map.get(String(key ?? ''));
    if (!hit || hit.deprecated) return null;
    // 封卷后正文为空（但存在，为了保留游标）：对外当作“没有摘要”
    return hit.text ? hit : null;
  }

  /** 原始条目（含废弃的）：网页审核用，**不要**给模型。 */
  rawEntry(key) {
    return this.map.get(String(key ?? '')) ?? null;
  }

  set(key, { text, turns = 0, cursor = 0, reason = '', by = 'auto', turnMark = 0 } = {}) {
    const k = String(key ?? '');
    const body = String(text ?? '').trim();
    if (!k || !body) return false;
    const prev = this.map.get(k);
    const nextCursor = Math.max(Number(cursor) || 0, Number(prev?.cursor) || 0);
    /**
     * **旧版先归档再覆盖**。用户要求"过期/被推翻的不要删，留着能审"——
     * 而摘要是会被人手动改的（比如"以后不在这聊了"这种过时结论），
     * 覆盖掉就再也找不回来了。
     */
    if (prev?.text && this.history?.enabled && prev.text !== body) {
      this.history.push(k, {
        text: prev.text,
        at: prev.at,
        cursor: prev.cursor,
        from: Number(prev.from) || 0,
        turns: prev.turns,
        reason: prev.reason || '',
        by: prev.by || 'auto',
      });
    }
    /**
     * **先算"封卷之后新卷该接什么"，再做截断**（2026-12-10 重排）。
     *
     * 顺序很重要：旧版先截 `finalText`（超 800 就从末尾收、丢最旧的），
     * 而封卷存的是 `prev.text`。于是模型抄回来的老要点在**截断后**的正文里
     * 还占着位置，`incrementalTail(prev.text, finalText)` 只能剥掉"原样相同的行"，
     * 已被截断掉的老行对不上，新卷里就重复了一遍老内容。
     * 现在：先用**未截断的原文**算出增量，再对"要存进新卷的那段"截断。
     *
     * `sealed` 的判断在下面（要看 `prev.text`），这里先按同样条件预判一次——
     * 两处条件必须一致，所以抽成 `willSeal`。
     */
    const willSeal = by !== 'manual' && String(body).length >= this.maxChars * this.sealAt && Boolean(prev?.text);
    const incText = willSeal ? incrementalTail(prev?.text ?? '', body) || carryOver(body) : body;

    /**
     * 硬截断：超上限就切，并**明确标出来**（模型看到才知道后面还有、可以查）。
     *
     * **从末尾往前收、丢掉最旧的**（2026-12-10 修）。摘要按「越早在前、越新在后」写，
     * 旧版却从头收——超限时把**最新的要点**全切了，留下的全是早该淘汰的旧事。
     */
    const clamp = (raw) => {
      if (raw.length <= this.maxChars) return raw;
      /**
       * 截断后**连同提示行一起**不能超过 `maxChars`：旧版按 `maxChars-30`
       * 给正文留预算，但提示行本身就有三四十字，极端情况下截断反而更长。
       * 这里先算提示行长度，再给正文留预算。
       */
      const note = `（摘要超过 ${this.maxChars} 字，更早的要点已省略；旧内容用 qq_lookup{what:"summary"} 查）`;
      const budget = Math.max(1, this.maxChars - note.length - 1);
      const rows = raw.split(NL);
      const kept = [];
      let used = 0;
      for (let i = rows.length - 1; i >= 0; i -= 1) {
        const row = rows[i];
        if (used + row.length + 1 > budget) break;
        kept.unshift(row);
        used += row.length + 1;
      }
      this.stats.trimmed += 1;
      return kept.length ? `${note}${NL}${kept.join(NL)}` : `${note}${NL}${raw.slice(-budget)}`;
    };
    const finalText = clamp(willSeal ? incText : body);
    /** 新卷正文：封卷时从"本批新增"起步（已经裁好，不再重复 clamp）。 */
    /** 封卷时新卷也从**截断后**的增量起步：极端长批次不能把新卷撑破上限。 */
    const nextTextForVolume = willSeal ? clamp(incText) : finalText;
    /**
     * **封卷**：当前摘要涨到 `maxChars * sealAt` 就把它原文存成一卷，
     * 然后**从空开始**接新的。
     *
     * 解决的问题：只有一条摘要、又有字数上限，聊得越久早期内容被挤得越狠，
     * 最后只剩“最近发生的”。分卷后每卷都是**密度健康**的一段，
     * 而老那几卷只在磁盘上（不进上下文、不烧 token），模型要核对时才查。
     *
     * 只在**自动生成**时封卷：手动编辑是人在改错，不该因为改长了就把它封掉。
     *
     * `willSeal` 用的是**未截断的 `body` 长度**（模型给的原样），不是截断后的
     * `finalText`：截断会把长度压回上限以下，用它判断就永远封不了卷。
     */
    let sealed = null;
    if (willSeal) {
      sealed = {
        idx: this.#nextVolumeIdx(k),
        text: prev.text,
        chars: prev.text.length,
        from: Number(prev.from) || 0,
        cursor: Number(prev.cursor) || 0,
        at: prev.at || Date.now(),
        turns: Number(prev.turns) || 0,
        reason: prev.reason || '',
      };
      const list = this.volumes.get(k) ?? [];
      list.push(sealed);
      // 卷数上限：保留最近的
      while (list.length > this.maxVolumes) list.shift();
      this.volumes.set(k, list);
      /** 封卷后新一卷从这里开始。 */
    }
    this.map.set(k, {
      text: nextTextForVolume,
      at: Date.now(),
      turns: Number(turns) || 0,
      /**
       * **上次摘要时的总轮数**（`turnCounts` 的值）。
       * `noteTurn` 用它算"距上次摘要过了几轮"，触发后自然归零。
       * 没有它就只能用全局取模，导致条数先到之后轮数还在数、又触发一次。
       */
      turnMark: Math.max(Number(turnMark) || 0, Number(prev?.turnMark) || 0),
      // 压缩到哪条消息为止（ts）。下次只喂它之后的，压过的不再重复喂。
      cursor: nextCursor,
      /** 这一版从哪条消息开始压（上一版的 cursor）——用于"这段摘要对应哪段对话"。 */
      from: Number(prev?.cursor) || 0,
      reason: String(reason ?? '').slice(0, 120),
      by: by === 'manual' ? 'manual' : 'auto',
      /**
       * 被人工废弃：模型看不到也搜不到，只在网页上留记录。
       *
       * **自动生成的新版本不继承这个标记**：废弃的是"那一版内容"，
       * 新压出来的内容跟它无关。以前无条件继承，于是用户点过一次「废弃」之后，
       * 之后每一版摘要都自动带着 deprecated —— 模型永远看不到摘要，
       * 只能手动「恢复」才解开（2026-11-02 审计）。
       * 手动编辑（人在改这一版）保持原标记，避免"改一下就把废弃解除了"。
       */
      deprecated: by === 'manual' ? Boolean(prev?.deprecated) : false,
      /**
       * 自动摘要跑完 = 计数自然归零（游标已经推进到 `nextCursor`，比 countFrom 新）。
       *
       * **手动编辑（网页改摘要）不能清**：那只是改错别字，游标没动；
       * 清了会把"用户刚清空的计数"又还原回去（`since` 从游标算起，一下子跳回几百条）。
       */
      countFrom: by === 'manual' ? Number(prev?.countFrom) || 0 : 0,
    });
    while (this.map.size > this.limit) {
      let oldestKey = null;
      let oldest = Infinity;
      for (const [kk, v] of this.map) {
        if (v.at < oldest) {
          oldest = v.at;
          oldestKey = kk;
        }
      }
      if (oldestKey == null) break;
      this.map.delete(oldestKey);
    }
    this.flush();
    return true;
  }

  /**
   * 只推进元数据（游标 / 轮数标记），**不写正文**。
   *
   * 用在"这一段没什么值得记的"的分支：以前会写一句占位文本
   * 「（这一段没有值得记的要点）」，而 `renderContext` 拿到非空 text 就注入，
   * 模型每轮都看到一行假摘要、`qq_lookup summary` 也把它当真摘要报出去
   * （2026-11-02 真机）。正确做法是"游标照常前进，但没有摘要就是没有"。
   *
   * 条目本身要留着：`cursor` / `turnMark` 存在这里，丢了会重复压缩或永不触发。
   * `get()` 对空正文返回 null，所以模型侧看不到它；`rawEntry()` 仍能读游标。
   *
   * @returns {boolean} 是否写入（key 为空则 false）
   */
  touch(key, { cursor = 0, turnMark = 0, turns = 0, reason = '', text } = {}) {
    const k = String(key ?? '');
    if (!k) return false;
    const prev = this.map.get(k);
    this.map.set(k, {
      /**
       * 默认**保留原正文**：「这一段没有要点」只是说这次没压出东西，旧摘要仍然有效。
       * 传 `text: ''` 才是真的清空（后台「删除摘要」用），游标照旧保留。
       */
      text: text === undefined ? String(prev?.text ?? '') : String(text ?? ''),
      at: Date.now(),
      turns: Number(turns) || Number(prev?.turns) || 0,
      // 游标 / 轮数标记只前进不后退：并发或乱序时不能把进度打回去
      cursor: Math.max(Number(cursor) || 0, Number(prev?.cursor) || 0),
      turnMark: Math.max(Number(turnMark) || 0, Number(prev?.turnMark) || 0),
      from: Number(prev?.cursor) || 0,
      reason: String(reason ?? '').slice(0, 120),
      by: 'auto',
      // 只推进游标不算"新版本内容"：原有废弃标记保持不动
      deprecated: Boolean(prev?.deprecated),
      // 同 set()：游标前进即计数归零
      countFrom: 0,
    });
    this.flush();
    return true;
  }

  /** 下一卷的编号（从 1 开始）。 */
  #nextVolumeIdx(key) {
    const list = this.volumes.get(String(key ?? '')) ?? [];
    return list.length ? Math.max(...list.map((v) => Number(v.idx) || 0)) + 1 : 1;
  }

  /** 某个会话封存了哪几卷（最新的在后）。 */
  /** 网页审核用：**含废弃卷**的完整列表。 */
  allVolumesOf(key) {
    return this.volumes.get(String(key ?? '')) ?? [];
  }

  /**
   * 模型侧可见的卷：**已废弃的不在其中**。
   *
   * 网页审核要用全部（含废弃）→ 用 `allVolumesOf`。
   * 这两个名字要分清：`volumesOf` = 模型能看到的，`allVolumesOf` = 全部留档。
   */
  volumesOf(key) {
    return (this.volumes.get(String(key ?? '')) ?? []).filter((v) => !v.deprecated);
  }

  /** 按序号取一卷封存的摘要（idx 从 1 开始）。 */
  volumeAt(key, idx) {
    const n = Number(idx) || 0;
    return (this.volumes.get(String(key ?? '')) ?? []).find((v) => Number(v.idx) === n) ?? null;
  }

  /**
   * 所有有记录的会话键（摘要 / 封存卷 / 更早的纪要，任一存在即可）。
   *
   * 给引擎启动补算用：功能上线前封的老卷没有纪要引用它们，得能从磁盘
   * 反推出"哪些会话该补一段"。
   */
  keys() {
    const all = new Set([...this.map.keys(), ...this.volumes.keys(), ...this.epochs.keys()]);
    return [...all].filter(Boolean).sort();
  }

  /**
   * 模型能看到的「更早的纪要」（废弃的不在其中），按时间从早到晚。
   */
  epochsOf(key) {
    return (this.epochs.get(String(key ?? '')) ?? [])
      .filter((e) => !e.deprecated && e.text)
      .sort((a, b) => (Number(a.cursor) || 0) - (Number(b.cursor) || 0) || (Number(a.idx) || 0) - (Number(b.idx) || 0));
  }

  /**
   * 有没有"够一批"的老卷可以压成一段更早的纪要。
   *
   * 只取**还没被任何一段纪要收进去**的卷：已经压过的卷再压一遍，
   * 内容会重复、纪要越滚越胖，而且白烧一次模型调用。
   *
   * @param {string} key
   * @param {{every?:number}} [opts] 攒够几卷压一次（默认 4）
   * @returns {{ready:boolean, volumes:Array<object>, pending:number, every:number}}
   */
  foldReady(key, { every = 1 } = {}) {
    /**
     * `every` 默认 **1**（用户 m03002）：封一卷就立刻压成一段纪要，
     * 这样"当前摘要 + 更早的纪要"能接成连续的流水，封卷后的空档不再存在。
     * 旧默认 4 是怕"每封一卷就请模型压一次"太贵，但摘要调用本来就是
     * 每 180 条一次的量级，压纪要只多一次短调用，换来的是连续记忆。
     */
    const n = Math.max(1, Math.floor(Number(every) || 1));
    /**
     * **已经能压成一段纪要的卷**：必须凑满 `every` 卷，否则每封一卷就请模型压一次，
     * 摘要调用会跟正常对话抢预算。凑不满的卷由 `pendingVolumesOf()` 直接进上下文
     * （见 `prompt.mjs` 的【待归并的旧卷】），信息不会凭空消失。
     */
    const left = this.pendingVolumesOf(key);
    return { ready: left.length >= n, volumes: left.slice(0, n), pending: left.length, every: n };
  }

  /**
   * **还没压成纪要的旧卷**——上下文里必须让模型看见它们。
   *
   * 为什么需要（2026-12-10 用户实测）：
   *   `runEpoch` 要攒够 `epochEvery`（当前配置是 3）卷才压一段纪要，
   *   而每封一卷，**上一卷的正文就从 `get()` 里消失了**（`set()` 封卷后新卷重新长）。
   *   于是刚封过卷、又没攒够 3 卷的那段时间里，中间那几卷：
   *     · 不在【更早的纪要】里（还没压）
   *     · 也不在【长期摘要】里（已经不是当前卷了）
   *   模型对这几卷的内容**完全看不见**，只能靠主动 qq_lookup 查。
   *   实测：种卷 1 → 压成纪要 E1 → 又封卷 2、3 → `foldReady` 只剩 2 卷（<3），
   *   上下文里只有 E1 和"第 3 卷尾部"，第 2 卷和第 3 卷前半凭空消失。
   *
   * 返回按时间从早到晚；不含已废弃的、已压进纪要的。
   *
   * @param {string} key
   * @returns {Array<{idx:number, text:string, cursor:number, from:number, at:number}>}
   */
  pendingVolumesOf(key) {
    const k = String(key ?? '');
    const used = new Set();
    for (const e of this.epochs.get(k) ?? []) for (const idx of e.volumes ?? []) used.add(Number(idx));
    return (this.volumes.get(k) ?? [])
      .filter((v) => v && v.text && !v.deprecated && !used.has(Number(v.idx)))
      .sort((a, b) => (Number(a.cursor) || 0) - (Number(b.cursor) || 0) || (Number(a.idx) || 0) - (Number(b.idx) || 0));
  }

  /** 下一段纪要的编号（从 1 开始）。 */
  #nextEpochIdx(key) {
    const list = this.epochs.get(String(key ?? '')) ?? [];
    return list.length ? Math.max(...list.map((e) => Number(e.idx) || 0)) + 1 : 1;
  }

  /** 按长度硬截断（优先切在整行，实在不行才硬切）。 */
  #fitEpoch(text, maxChars) {
    const cap = Math.max(80, Math.floor(Number(maxChars) || this.maxEpochChars));
    let body = String(text ?? '').trim();
    if (body.length <= cap) return body;
    const rows = body.split('\n').map((s) => s.trim()).filter(Boolean);
    const kept = [];
    let used = 0;
    for (const row of rows) {
      if (used + row.length + 1 > cap - 1) break;
      kept.push(row);
      used += row.length + 1;
    }
    if (kept.length) return `${kept.join('\n')}…`;
    return `${body.slice(0, cap - 1)}…`;
  }

  /**
   * 新增一段「更早的纪要」。
   *
   * @param {string} key
   * @param {{text:string, volumes?:number[], level?:number, maxChars?:number}} opts
   * @returns {boolean}
   */
  addEpoch(key, { text, volumes = [], level = 1, maxChars = 0 } = {}) {
    const k = String(key ?? '');
    const body = this.#fitEpoch(text, maxChars || this.maxEpochChars);
    if (!k || !body) return false;
    const idx = this.#nextEpochIdx(k);
    const vols = (this.volumes.get(k) ?? []).filter((v) => volumes.map(Number).includes(Number(v.idx)));
    const cursors = vols.map((v) => Number(v.cursor) || 0);
    const froms = vols.map((v) => Number(v.from) || 0);
    const list = this.epochs.get(k) ?? [];
    list.push({
      idx,
      text: body,
      chars: body.length,
      from: froms.length ? Math.min(...froms) : 0,
      cursor: cursors.length ? Math.max(...cursors) : 0,
      at: Date.now(),
      volumes: vols.map((v) => Number(v.idx)),
      level: Math.max(1, Number(level) || 1),
      deprecated: false,
    });
    // 只防失控：引擎按配置合并之后正常不会到 24 段
    while (list.length > this.maxEpochs) list.shift();
    this.epochs.set(k, list);
    this.flush();
    return true;
  }

  /**
   * 把几段旧纪要合并成一段（数量超过上限时调用）。
   *
   * @param {string} key
   * @param {{text:string, consume?:number[], maxChars?:number}} opts
   * @returns {boolean}
   */
  mergeEpochs(key, { text, consume = [], maxChars = 0 } = {}) {
    const k = String(key ?? '');
    const body = this.#fitEpoch(text, maxChars || this.maxEpochChars);
    if (!k || !body) return false;
    const eat = new Set(consume.map(Number));
    const list = this.epochs.get(k) ?? [];
    const eaten = list.filter((e) => eat.has(Number(e.idx)));
    if (!eaten.length) return false;
    const rest = list.filter((e) => !eat.has(Number(e.idx)));
    const froms = eaten.map((e) => Number(e.from) || 0);
    const cursors = eaten.map((e) => Number(e.cursor) || 0);
    rest.push({
      idx: this.#nextEpochIdx(k),
      text: body,
      chars: body.length,
      from: froms.length ? Math.min(...froms) : 0,
      cursor: cursors.length ? Math.max(...cursors) : 0,
      at: Date.now(),
      volumes: [...new Set(eaten.flatMap((e) => e.volumes ?? []).map(Number))],
      level: Math.max(1, ...eaten.map((e) => Number(e.level) || 1)) + 1,
      deprecated: false,
    });
    rest.sort((a, b) => (Number(a.cursor) || 0) - (Number(b.cursor) || 0) || (Number(a.idx) || 0) - (Number(b.idx) || 0));
    while (rest.length > this.maxEpochs) rest.shift();
    this.epochs.set(k, rest);
    this.flush();
    return true;
  }

  /**
   * 把当前摘要标成「废弃」或取消废弃。
   *
   * 用户要求（2026-11-02）：手动编辑出来的摘要不想用时，能直接「废弃」——
   * **模型看不到也搜不到**，但网页上留着记录供审核。
   * 和「删除」的区别：删除是不要了，废弃是「留档但不用」。
   *
   * 废弃不影响游标：消息照旧往前压，只是不再给模型看。
   */
  setDeprecated(key, on = true) {
    const k = String(key ?? '');
    const cur = this.map.get(k);
    if (!cur) return false;
    cur.deprecated = Boolean(on);
    this.flush();
    return true;
  }

  /** 这个会话的摘要是否被废弃（模型应该完全看不到）。 */
  /**
   * 废弃 / 恢复某一卷。
   *
   * 用户要求（2026-11-02）：旧卷也要能被废弃——废弃后模型既看不到这一卷，
   * 关键词搜索也搜不到它（但仍留在网页上供审核）。
   */
  setVolumeDeprecated(key, idx, on = true) {
    const list = this.volumes.get(String(key ?? '')) ?? [];
    const hit = list.find((v) => Number(v.idx) === Number(idx));
    if (!hit) return false;
    hit.deprecated = Boolean(on);
    this.flush();
    return true;
  }

  isDeprecated(key) {
    return Boolean(this.map.get(String(key ?? ''))?.deprecated);
  }

  /**
   * 按关键词搜摘要（当前卷 + 旧卷 + 历史版本）。
   *
   * 为什么是「搜」而不是「列全部」：卷一多，把每一卷的正文都列出来就是又一个“越聊越烨”。
   * 这里只回「命中的那一行」+ 出处编号，模型先看命中再决定要不要展开全文
   * （`volume:N` / `history:true`）——展开是第二步，不是默认。
   *
   * @returns {{hits: Array<{where:string, idx:number|null, line:string, at:number, from:number, cursor:number}>, total:number}}
   */
  search(key, { q = '', limit = 30 } = {}) {
    const k = String(key ?? '');
    const want = String(q ?? '').trim();
    if (!want) return { hits: [], total: 0 };
    // 多个关键词用空格分开，**全部命中**才算（和建索索引的习惯一致）
    const terms = want.toLowerCase().split(/\s+/).filter(Boolean);
    const hit = (text) => {
      const low = String(text ?? '').toLowerCase();
      return terms.every((t) => low.includes(t));
    };

    /** @type {Array<any>} */
    const hits = [];
    const push = (where, idx, text, meta) => {
      for (const line of String(text ?? '').split('\n')) {
        const trimmed = line.trim();
        if (!trimmed || !hit(trimmed)) continue;
        hits.push({ where, idx, line: trimmed, at: meta.at, from: meta.from, cursor: meta.cursor });
      }
    };

    // 1) 当前卷：每天都在用，放最前（废弃的不算）
    const cur = this.map.get(k);
    if (cur && !cur.deprecated) push('当前摘要', null, cur.text, cur);

    // 2) 封存的旧卷（越新越靠前）
    for (const v of [...(this.volumes.get(k) ?? [])].reverse()) {
      if (v.deprecated) continue; // 废弃的卷不参与搜索
      push('旧卷', Number(v.idx) || 0, v.text, v);
    }

    // 3) 更早的纪要（比旧卷再往前）：也参与搜索，否则"远古"内容只能靠运气
    for (const e of [...this.epochsOf(k)].reverse()) {
      push('更早的纪要', Number(e.idx) || 0, e.text, e);
    }

    // 4) 历史版本（被覆盖的那些写法）：只在前几类都没命中时才查，避免重复
    if (!hits.length && this.history?.enabled) {
      for (const h of this.history.list(k, { limit: 200 })) {
        push('历史版本', null, h.text, h);
      }
    }

    return { hits: hits.slice(0, Math.max(1, Number(limit) || 30)), total: hits.length };
  }

  /**
   * 给展示用的「关键词摘要」：每卷取前几行当关键词。
   *
   * 模型没给关键词时，`qq_lookup{what:'summary'}` 就用这个——
   * 当前卷给全文（它本来就在上下文里），老卷只给前几行。
   */
  outline(key, { perVolume = 3, maxVolumes = 8 } = {}) {
    const k = String(key ?? '');
    const vols = this.volumes.get(k) ?? [];
    // 模型侧概览**不列**废弃的卷（网页另走 rawVolumes）
    const visible = vols.filter((v) => !v.deprecated);
    const recent = visible.slice(-Math.max(1, Number(maxVolumes) || 8));
    return {
      current: (() => {
        const c = this.map.get(k);
        return c && !c.deprecated ? c : null;
      })(),
      volumes: recent.map((v) => ({
        idx: v.idx,
        at: v.at,
        from: v.from,
        cursor: v.cursor,
        chars: String(v.text ?? '').length,
        /**
         * 只给**短关键词**，不是整行照搬**。
         *
         * 葅若直接取前几行，行一长就等于变相把全文又给了一遍，
         * 那「老卷只给关键词」就白做了。所以每条截到 40 字。
         */
        keywords: String(v.text ?? '')
          .split('\n')
          .map((x) => x.trim().replace(/^[-*·•]\s*/, ''))
          .filter(Boolean)
          .slice(0, Math.max(1, Number(perVolume) || 3))
          .map((x) => (x.length > 40 ? `${x.slice(0, 40)}…` : x)),
      })),
      /** 还有多少卷没列出来（模型知道「还有更多」才会去查）。 */
      hidden: Math.max(0, visible.length - recent.length),
      totalVolumes: visible.length,
      /**
       * 更早的纪要也列一下（只有编号和开头），模型才知道"更久之前"还有东西可查。
       * 不列全文：它每轮已经在 system[1] 里看过一遍了。
       */
      epochs: this.epochsOf(k).map((e) => ({
        idx: e.idx,
        from: e.from,
        cursor: e.cursor,
        at: e.at,
        chars: String(e.text ?? '').length,
        level: e.level,
        head: String(e.text ?? '').split('\n')[0].slice(0, 60),
      })),
      totalEpochs: this.epochsOf(k).length,
    };
  }

  /**
   * **立即封卷**（网页上的手动封卷按钮）。
   *
   * 和自动封卷的区别：自动是“涨到阈值才封”，这个是“你说封就封”。
   * 用途：一段事情告一段落了（比如一个项目测完了），希望后面的摘要
   * 从头开始、不被前面的旧结论拖累。
   *
   * @returns {boolean} 没有可封的内容时返回 false
   */
  sealNow(key, { reason = '手动封卷' } = {}) {
    const k = String(key ?? '');
    const cur = this.map.get(k);
    if (!cur?.text) return false;
    const list = this.volumes.get(k) ?? [];
    list.push({
      idx: this.#nextVolumeIdx(k),
      text: cur.text,
      chars: cur.text.length,
      from: Number(cur.from) || 0,
      cursor: Number(cur.cursor) || 0,
      at: cur.at || Date.now(),
      turns: Number(cur.turns) || 0,
      reason: String(reason ?? ''),
    });
    while (list.length > this.maxVolumes) list.shift();
    this.volumes.set(k, list);
    /**
     * 当前卷**不是清空，而是留一小段接续**。
     *
     * 曾经这里写 `text: ''`，后果有三层：
     *  1. `get()` 对空正文返回 null → `buildSystemContext()` 里那段
     *     `【长期摘要】` **整块消失**，system[1] 从 1313 字掉到 508 字；
     *  2. system[1] 一变，DeepSeek 的前缀缓存**从第 1 条消息之后全部失效**
     *     （实测一次丢 3609 token，2026-12-06 用 `/api/traces` 逐对差分确认）；
     *  3. 更要命的是模型**真的什么都不记得了** —— 刚封完卷那几十轮，
     *     上下文里没有任何更早的对话，只能靠工具现查。
     *
     * 现在保留**最近两条要点**当接续：新一轮摘要从"最近发生的事"起步，
     * 不会从零开始，system[1] 也一直是"有内容"的稳定形状。
     *
     * 游标必须保留：已经压过的消息不能因为封卷就被重新压一遍。
     * （内存版本曾经直接 `delete`，于是 `cursorOf()` 变回 0，
     * 下一次摘要把整个会话从头压一遍——白烧一次大调用。）
     */
    const carry = carryOver(cur.text);
    this.map.set(k, {
      text: carry,
      at: Date.now(),
      turns: Number(cur.turns) || 0,
      cursor: Number(cur.cursor) || 0,
      from: Number(cur.cursor) || 0,
      reason: '封卷后新开一卷',
      by: 'auto',
      turnMark: Number(cur.turnMark) || 0,
      // 封卷不动游标，也不该把"已攒了多少"清零
      countFrom: Number(cur.countFrom) || 0,
    });
    this.flush();
    this.log(`已手动封卷（${k}）：${cur.text.length} 字 → 第 ${list.length} 卷`);
    return true;
  }

  /**
   * 上次摘要时的**总轮数**（0 = 还没压过）。
   *
   * `noteTurn` 用它算"距上次摘要过了几轮"——这样轮数和条数两个触发条件
   * 都是"自上次摘要以来的增量"，触发后一起清零。
   */
  turnMarkOf(key) {
    return Number(this.map.get(String(key ?? ''))?.turnMark) || 0;
  }

  /** 这个会话压到哪条消息为止了（0 = 还没压过）。 */
  cursorOf(key) {
    return Number(this.map.get(String(key ?? ''))?.cursor) || 0;
  }

  /**
   * 「清空计数」后的消息计数起点（0 = 没清过，按游标算）。
   *
   * 触发判断要用 `max(cursor, countFrom)`：清过计数就只数清空之后的消息，
   * 没清过就从上次摘要压到的地方数起。
   */
  countFromOf(key) {
    return Number(this.map.get(String(key ?? ''))?.countFrom) || 0;
  }

  /**
   * 清空"距上次摘要攒了多少"的计数（网页上的按钮）。
   *
   * **只动计数，不动摘要、也不动游标**：
   *  · `turnMark` 设成当前总轮数 → 轮数从 0 开始数；
   *  · `countFrom` 设成现在 → 消息从此刻开始数。
   * 中间那些没压过的消息仍然会被下一次摘要压进去（游标没动），
   * 所以这个按钮**不会造成内容丢失**，只是把下一次摘要往后推。
   *
   * @param {string} key
   * @param {{ts?:number, turns?:number}} [opts] turns = 该会话当前的总轮数
   * @returns {boolean}
   */
  resetCount(key, { ts = Date.now(), turns = 0 } = {}) {
    const k = String(key ?? '');
    if (!k) return false;
    const prev = this.map.get(k);
    const stamp = Number(ts) || Date.now();
    this.map.set(k, {
      ...(prev ?? {
        text: '',
        at: 0,
        turns: 0,
        cursor: 0,
        from: 0,
        reason: '',
        by: 'auto',
        deprecated: false,
      }),
      // 只前进不后退：清空计数不该把已有进度"倒退"到更早
      // （自动轮转/后台摘要可能并发，晚完成的那次不能把标尺拉回去）
      turnMark: Math.max(Number(turns) || 0, Number(prev?.turnMark) || 0),
      countFrom: Math.max(stamp, Number(prev?.countFrom) || 0),
      at: Date.now(),
    });
    this.flush();
    return true;
  }

  flush() {
    if (!this.file) return;
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(
        this.file,
        JSON.stringify(
          { version: 2, entries: Object.fromEntries(this.map), volumes: Object.fromEntries(this.volumes), epochs: Object.fromEntries(this.epochs) },
          null,
          1,
        ),
        'utf8',
      );
    } catch (err) {
      this.log(`写摘要失败：${err?.message ?? err}`);
    }
  }

  snapshot() {
    return {
      enabled: this.enabled,
      count: this.map.size,
      /** 封卷设置：涨到 maxChars*sealAt 就封卷。面板上能看出是不是在按设计走。 */
      sealAt: this.sealAt,
      maxVolumes: this.maxVolumes,
      /** 已封存的卷数（只落盘、不进上下文）。 */
      sealedVolumes: [...this.volumes.values()].reduce((n, list) => n + (list?.length ?? 0), 0),
      /** 已压成的「更早的纪要」段数（进上下文）。 */
      epochs: [...this.epochs.values()].reduce((n, list) => n + (list?.length ?? 0), 0),
      ...this.stats,
      // 最近更新的几条，看长度就能判断摘要是不是在压缩（太长说明没压住）
      recent: [...this.map.entries()]
        .sort((a, b) => b[1].at - a[1].at)
        .slice(0, 5)
        .map(([key, v]) => ({
          key,
          chars: v.text.length,
          at: v.at,
          turns: v.turns,
          cursor: v.cursor,
          from: v.from,
          by: v.by,
          maxChars: this.maxChars,
          volumes: this.volumesOf(key).length,
        })),
    };
  }
}
