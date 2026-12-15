/**
 * 引擎：把 QQ 事件、会话、模型调用、工具执行、发送串起来。
 *
 * 这是原插件 `lib/index.js` 里 `apply()` 闭包的那一大坨，独立化后搬到这里。
 * 差别：
 *  · 不再有 DSH 的 agent / tools / systemPrompt 服务，改成自己维护会话 + 直接调 API；
 *  · 多了一路 trace，把每次请求体、工具调用、回复原文都留给网页后台看。
 *
 * 缓存纪律（见 `sessions.mjs` 顶部）：system[0] 永不变、system[1] 变了才替换、
 * 历史只追加。任何"每轮都变"的东西都只能进 user 消息。
 */

import fs from 'node:fs';
import path from 'node:path';

import { chat, imagePart, guessMime, isToolChoiceUnsupported } from './llm.mjs';
import { Tracer } from './trace.mjs';
import { UsageStore } from './usage.mjs';
import { SessionPool, TranscriptLog, ReplyBuffer } from './sessions.mjs';
import { buildTools } from './tools.mjs';
import { runTool } from './executor.mjs';
import { buildSystemStatic, buildSystemContext, buildTurnPrompt, roleLabel, nameOfSender, withCode, shortWho, formatLine } from './prompt.mjs';
import { describeImage } from './vision.mjs';
import { shrinkEmoteImage } from './lib/emote-scale.js';
import { animKindOfFile, buildAnimSheet, buildAnimSheetSync, sheetNote, findFfmpeg } from './lib/anim.js';
import { PluginHost } from './plugins.mjs';
import { splitMessages, toPlainText, stripAtTags, PassivePool, Sender } from './lib/reply.js';
import { normalizeMessage, conversationKey, displayText } from './lib/normalize.js';
import { QqApi, QqGateway } from './lib/qq-api.js';
import { MemoryStore } from './lib/memory.js';
import { ConversationArchive } from './lib/archive.js';
import { MediaStore, digestOf, fileTypeOf, resolveOutboundMedia, checkSendablePath } from './lib/media.js';
import { SpeakPolicy } from './lib/policy.js';
import { MemeStore } from './lib/memes.js';
import { VisionCache } from './lib/vision-cache.js';
import { ReminderStore, parseClock, statusLabel } from './lib/reminders.js';
import { SummaryStore, summaryBatchSize, buildSummaryPrompt, pickSummarySystem, splitSummaryAndFacts, buildEpochPrompt, EPOCH_SYSTEM, isEmptySummary } from './lib/summarizer.js';
import { SummaryHistory } from './lib/summary-history.js';
import { buildSessionRecap, inlineText } from './lib/recap.js';
import { voiceRecordText, voiceAttachment, hasVoiceMark } from './lib/voice.js';
import { parseCommand, helpText, helpMarkdown, statusMarkdown, COMMANDS } from './lib/commands.js';
import { getBalance, summarizeBalance } from './balance.mjs';

import { resolveDirs, APP_ROOT } from './config.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const RECALL_MAX_SEC = 100;

/**
 * md 命令回执的字数上限（用户 m00136：**不拆成多条**，超了截断）。
 *
 * QQ 的 markdown（msg_type=2）单条有长度上限，超过整条会被平台拒掉；
 * 留 4000 字的余量，帮助全文（含新增的两条命令）离这条线还很远。
 */
const COMMAND_MAX_CHARS = 4000;
/** 调用详情回执同样的上限：一条发完，超了截断并指向后台。 */
const TURN_DETAIL_MAX_CHARS = 4000;
/**
 * 私聊（纯文本）的同一上限。
 *
 * `msg_type=0` 单条也有限度，而且私聊没有 md 帮它压缩排版，4000 字塞一条
 * 容易被平台拒掉、整条发不出去。私聊就用 1000 字：够放十几条工具调用，
 * 再多反正要去后台上看。
 */
const TURN_DETAIL_MAX_CHARS_C2C = 1000;
/** 查余额时的超时：命令回执要快，不能把这一轮拖住（余额接口自带 60 秒缓存）。 */
const BALANCE_TIMEOUT_MS = 4000;

/**
 * 开关类命令的参数解析：`开/on/true/1` → true，`关/off/false/0` → false。
 *
 * @param {string} arg 命令参数
 * @param {boolean} current 当前值（没给参数时用来提示）
 * @returns {boolean|null} null = 参数看不懂，让调用方回一句用法
 */
function wantOf(arg, current) {
  const s = String(arg ?? '').trim().toLowerCase();
  if (!s) return !current; // 没给参数 = 反过来切
  if (['开', '开启', '打开', 'on', 'true', '1', 'yes', '启用'].includes(s)) return true;
  if (['关', '关闭', 'off', 'false', '0', 'no', '禁用'].includes(s)) return false;
  return null;
}

/** 摘要条数：按行数（摘要本身是「- 要点」一行一条）。 */
function summaryCountOf(text) {
  return String(text ?? '')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean).length;
}

/**
 * 「调用详情」的正文（纯文本/DM 通用）。
 *
 * 样例（用户 m00136 给的）：
 *   工具调用（1）
 *   qq_reply({"text":"2"})
 *   → 已发出：文字 1 条（该消息未被拆分成多条）。
 *   模型最后说的话：
 *   （已回复）
 *
 * 工具结果只取**首行**（和后台 `turnCard` 一致）：结果可能上千字，
 * 全贴到群里既没法看也超长，要全文去后台看。
 */
export function turnDetailText({ tools = [], text = '', sent = null } = {}) {
  const lines = [];
  lines.push(`工具调用（${tools.length}）`);
  const shown = tools.slice(0, 12);
  for (const x of shown) {
    let args = '';
    try {
      args = JSON.stringify(x.args ?? {});
    } catch {
      args = String(x.args ?? '');
    }
    lines.push(`${x.name}(${args})`);
    const result = String(x.result ?? '').trim();
    const head = result.split('\n').find((l) => l.trim()) ?? '';
    if (head) lines.push(`→ ${head.length > 300 ? `${head.slice(0, 300)}…` : head}`);
    else if (!x.ok) lines.push('→ （失败，没有输出）');
  }
  if (tools.length > shown.length) lines.push(`…… 还有 ${tools.length - shown.length} 条工具调用，全部内容请在后台查看。`);
  /**
   * `qq_reply` 的结果本身就会写「已发出：文字 N 条」，再补一行就重复了
   * （用户 m00136 给的样例里只有一行）。所以只在**没有任何工具结果提到投递**时补。
   */
  const mentioned = lines.some((l) => l.startsWith('→ ') && l.includes('已发出'));
  if (!mentioned && sent && Number(sent.sent) > 0) {
    const n = Number(sent.sent);
    lines.push(`→ 已发出：文字 ${n} 条${n === 1 ? '（该消息未被拆分成多条）。' : ''}`);
  }
  lines.push('模型最后说的话：');
  lines.push(String(text ?? '').trim() || '（已回复）');
  return lines.join('\n');
}

/**
 * 把调用详情排版成 markdown（群聊用；私聊没有 md，不走这里）。
 *
 * 用户 m00136 给的样例是：
 *
 *   工具调用（1）
 *   qq_reply({"text":"2"})
 *   → 已发出：…
 *   模型最后说的话：
 *   （已回复）
 *
 * `qq_reply({"text":"2"})` 这一行带大括号和引号，直接当正文发出去时
 * 手机上会和下面的说明糊成一片、`}` 还可能被当成排版符号。所以：
 * 把「工具调用（N）+ 每条的 名字(参数) 与 结果首行」套进代码块（等宽字体、原样显示），
 * 而**「模型最后说的话」留在代码块外面**当正常正文——它是要给人读的话，不是日志。
 *
 * 空行是必要的：markdown 里代码块前后各要空一行才能断开（QQ 客户端按 CommonMark 渲染）。
 */
export function fencedTurnDetail(body) {
  const s = String(body ?? '');
  const cut = s.indexOf('模型最后说的话：');
  const head = (cut >= 0 ? s.slice(0, cut) : s).trimEnd();
  const tail = cut >= 0 ? s.slice(cut).trimEnd() : '';
  const fenced = head ? `\`\`\`\n${head}\n\`\`\`` : '';
  return tail ? (fenced ? `${fenced}\n\n${tail}` : tail) : fenced;
}

/**
 * 按字数上限截断调用详情，**先截工具那一段、保住「模型最后说的话」**。
 *
 * 上一版是整段一刀切（`#clampCommand`）：超长时连模型最后说的话都被切掉，
 * 而且截断提示会掉进代码块里。这里分开处理：
 *   · 尾巴（模型最后说的话）优先保留，它才是这个功能要说给人听的；
 *   · 工具段按剩余额度截，尾巴上补一句「余下 N 字没发出来」。
 *
 * @returns {{body:string, clamped:boolean}}
 */
export function clampTurnDetail(body, max = TURN_DETAIL_MAX_CHARS) {
  const s = String(body ?? '');
  if (s.length <= max) return { body: s, clamped: false };
  const cut = s.indexOf('模型最后说的话：');
  const head = (cut >= 0 ? s.slice(0, cut) : s).trimEnd();
  const tail = cut >= 0 ? s.slice(cut).trimEnd() : '';
  // 尾巴再长也得留出提示语的位置；尾巴本身就超了 → 尾巴也截
  const note = '…… 余下内容没发出来，显示剩余部分请在后台查看。';
  const tailBudget = Math.max(0, Math.floor(max * 0.6));
  const tailFit = tail ? (tail.length > tailBudget ? `${tail.slice(0, tailBudget)}…` : tail) : '';
  const headBudget = Math.max(0, max - tailFit.length - note.length - 4);
  const headFit = head.length > headBudget ? `${head.slice(0, headBudget).trimEnd()}…` : head;
  const out = [headFit, note, tailFit].filter(Boolean).join('\n');
  return { body: out, clamped: true };
}

/**
 * 模型写在正文里的那段话，到底是不是"它以为已经说了"的回复。
 *
 * 兜底发正文是有代价的：模型有时候只是在正文里自言自语（「（保持沉默）」
 * 「（不回复）」「……」「好的，我已经查完了」），把这些发出去比沉默更糟。
 * 所以只认**像句话**的正文，并单独列一份明确的"沉默旁白"名单 ——
 * 名单来自实际抓到的几种写法，多一个就补一个，不做正则堆砌。
 */
const DRAFT_SILENT = /^[（(【\[]?\s*(保持沉默|不回复|不回|沉默|无需回复|不用回复|silent|no\s*reply|skip)\s*[）)】\]]?[。.!！~～…\s]*$/i;

function isRealDraft(text) {
  const t = String(text ?? '').trim();
  if (!t) return false;
  if (DRAFT_SILENT.test(t)) return false;
  // 纯标点 / 纯省略号：没有字也没有数字，发出去群里只看到一串符号
  if (!/[\p{L}\p{N}]/u.test(t)) return false;
  return true;
}

/**
 * **并行执行一批工具调用**（用户 m04394 要求）。
 *
 * 模型一次回复里可以带多个 `tool_calls`。以前是 `for ... await` 一个一个跑，
 * 三个互不相干的活（比如查天气 + 翻网页 + 读文件）会串成三倍时间；这里把
 * 互不相干的放一起跑，等它们全部回来再进入下一步请求。
 *
 * 为什么分成两条车道：
 *  · **发送类工具**（`qq_reply`，以及插件注册时标了 `serial:true` 的，比如
 *    `tts_speak`）动的是同一个东西——被动回复池的 `msg_id/msg_seq`、消息队列
 *    顺序、QQ 的投递节奏。并行发会让「先说的话后到」、msg_seq 撞车
 *    （40054005）、甚至整条被拒。所以它们排队走一条车道。
 *  · 其余工具（查资料、读文件、看图、算数……）互不影响，全速并行。
 *  两车道之间仍然并行：发送车道在发消息的同时，另一个查询已经在跑了。
 *
 * 返回值是 `Map<tool_call_id, string>`，由调用方按模型给的**原顺序**写回历史。
 * 抽成独立导出函数是为了能被 `tools/parallel-tools.mjs` 直接测。
 *
 * @param {Array<{id:string,name:string}>} calls
 * @param {{isSerial?:(call:any)=>boolean, run?:(call:any)=>Promise<string>}} opts
 * @returns {Promise<Map<string,string>>}
 */
export async function runToolCalls(calls, { isSerial = () => false, run = async () => '' } = {}) {
  const results = new Map();
  const runOne = async (call) => {
    results.set(call.id, await run(call));
  };
  const serial = calls.filter((c) => isSerial(c));
  const parallel = calls.filter((c) => !isSerial(c));
  await Promise.all([
    (async () => {
      for (const call of serial) await runOne(call);
    })(),
    parallel.length ? Promise.all(parallel.map(runOne)) : Promise.resolve(),
  ]);
  return results;
}

export class Engine {
  constructor({ config, log = () => {}, saveConfig = null }) {
    this.config = config;
    this.log = log;
    /** 后台注入的"改配置并落盘"入口；命令（#调用追踪 / #调用详情）靠它改开关。 */
    this.saveConfig = typeof saveConfig === 'function' ? saveConfig : null;
    this.dirConfig = resolveDirs(config);
    this.startedAt = Date.now();
    this.selfOpenid = '';
    this.selfName = config.botName || '';

    // —— 存储 ——
    const d = this.dirConfig;
    /**
     * `d.workspace` 是模型文件工具的**沙箱根**，不是普通数据目录。
     *
     * 它必须存在且每次启动都确保在：模型第一次 `fs{action:'write'}` 不该去猜
     * "这个目录是不是还没建"。`ensureWorkspace` 只做 mkdir，不做权限收紧 ——
     * 收紧靠 `lib/fstools.js` 的 `resolveInRoot`（真身校验 + 敏感段 + 边界）。
     */
    for (const dir of [d.root, d.memes, d.vision, d.media, d.logs, d.trace, d.workspace]) {
      try {
        fs.mkdirSync(dir, { recursive: true });
      } catch (err) {
        this.log(`建目录失败 ${dir}：${err?.message ?? err}`);
      }
    }
    this.workspace = d.workspace;
    this.memory = config.memory.enabled
      ? new MemoryStore({
          dir: d.memory,
          limit: config.memory.limit,
          perScopeLimit: config.memory.perScopeLimit,
          maxFactsPerPerson: config.memory.maxFactsPerPerson,
          log,
        })
      : null;
    // MemoryStore / ReminderStore 自身没有 `enabled` 字段（它们是"有实例就开着"），
    // 但 prompt.mjs 与 executor.mjs 一律用 `store.enabled` 判断开关 ——
    // 不补这一行，人物档案和记忆会被静默跳过（真机上表现为"模型不认识任何人"）。
    if (this.memory) this.memory.enabled = true;
    this.archive = config.archive.enabled
      ? new ConversationArchive({
          dir: d.logs,
          segmentBytes: Math.max(0.25, Number(config.archive.segmentMB) || 1) * 1024 * 1024,
          log,
        })
      : null;
    this.reminders = config.reminder.enabled
      ? new ReminderStore({
          file: path.join(d.root, 'reminders.json'),
          maxPerOwner: config.reminder.maxPerOwner,
          maxHistory: config.reminder.maxHistory,
          log,
        })
      : null;
    if (this.reminders) this.reminders.enabled = true;
    /**
     * 识图缓存的三项配置（原插件 `vision.cache` / `vision.cacheLimit` /
     * `vision.reuseOnebotCache`）。以前这里把 `limit` 和 `seed` 写死，
     * 用户在 config.json 里写这三个键完全没效果——设置页有、代码不读，
     * 正是原插件 `test/config-coverage.mjs` 专门防的那种问题。
     */
    const vcfg = config.model.vision ?? {};
    const cacheOn = vcfg.cache !== false;
    this.visionCache =
      vcfg.mode !== 'off' && cacheOn
        ? new VisionCache({
            dir: d.vision,
            limit: Math.max(1, Number(vcfg.cacheLimit) || 500),
            seed: vcfg.reuseOnebotCache === true,
            log,
          })
        : null;
    this.memes = config.memes.enabled
      ? new MemeStore({
          dir: d.memes,
          perGroup: config.memes.perGroup,
          maxPerGroup: config.memes.maxPerGroup,
          promptLimit: config.memes.promptLimit,
          recentShown: config.memes.recentShown,
          log,
        })
      : null;
    this.summaryHistory = new SummaryHistory({ dir: path.join(d.memory, 'summary-history'), log });
    this.summaries = config.summary.enabled
      ? new SummaryStore({
          file: path.join(d.memory, 'summaries.json'),
          log,
          maxChars: Number(config.summary.maxChars) || 800,
          sealAt: Number(config.summary.sealAt) || 0.6,
          maxVolumes: Number(config.summary.maxVolumes) || 30,
          maxEpochChars: Number(config.summary.epochChars) || 200,
          maxEpochs: Math.max(6, (Number(config.summary.epochMax) || 4) * 4),
          history: this.summaryHistory,
        })
      : null;
    this.media = config.media.inbound
      ? new MediaStore({ dir: d.media, maxMB: config.media.maxMB, keepFiles: config.media.keepFiles, log })
      : null;
    this.turnsStore = new JsonCounter(path.join(d.root, 'turns.json'), log);
    this.sessionStore = new JsonCounter(path.join(d.root, 'sessions.json'), log);
    /**
     * 被管理员关闭聊天的会话（`data/muted.json`）。
     *
     * 形状 `{ "group:<openid>": { off:true, ts:<关闭时刻>, by:<管理员 openid> } }`。
     * 关掉之后**照收照存**（存档、转录、人物档案都正常），只是不再交给模型、
     * 也不再触发摘要；重新打开时会轮转会话，并把沉默期间的消息作为【我记得的事】
     * 补一轮。落盘是因为"关着"这个状态跨重启必须还在。
     */
    this.mutedStore = new JsonCounter(path.join(d.root, 'muted.json'), log);
    this.muted = this.mutedStore.all;

    // —— 运行时 ——
    this.tracer = new Tracer({
      dir: d.trace,
      limit: config.console.traceLimit,
      enabled: config.console.traceEnabled === true,
      log,
      /**
       * 拿到 usage 就记一笔账。
       *
       * 用箭头函数 + 可选链：`Tracer` 先于 `UsageStore` 建好，这个回调
       * 只在真正发生请求时才会被调到，那时候 `this.usage` 早就就绪了。
       */
      onUsage: ({ key, usage, at }) => this.usage?.record({ key, usage, at }),
    });
    /**
     * 用量账本：按「会话 + 日期」累计 token 与花费。
     *
     * 和 `tracer` 分开的原因是保留期不同 —— 追踪为了排查问题只留最近 200 条、
     * 按天清理；而"这个群花了多少钱、今天花了多少"要**累加**，被清掉就等于
     * 花过的钱凭空消失。单价从配置里现取，改设置立刻生效。
     */
    this.usage = new UsageStore({
      file: path.join(d.root, 'usage.json'),
      log,
      pricing: () => config.model?.pricing ?? {},
    });
    /**
     * 先按天数清一次，再 `restore()`。
     *
     * 顺序不能反：`restore()` 会把**最新那天**整份读回内存，如果那天的文件已经
     * 攒了上万行（长时间不重启就是这样），反过来的话先读进来了也没用，
     * 而且白白占着内存。清掉陈旧文件是"越叠越多"的第一道闸。
     */
    try {
      this.tracer.pruneDays(config.console.traceKeepDays);
    } catch (err) {
      this.log(`清理旧追踪文件失败（不影响运行）：${err?.message ?? err}`);
    }
    // 重启后把当天已经落盘的轮次读回来，否则后台一开就是空的
    try {
      this.tracer.restore();
    } catch (err) {
      this.log(`追踪恢复失败（不影响运行）：${err?.message ?? err}`);
    }
    this.sessions = new SessionPool({
      maxMessages: config.session.maxMessages,
      idleDisposeMin: config.session.idleDisposeMin,
      log,
      // 会话 id 落盘：重启后同一个群/同一个人还是原来那个会话，不会"换一个"
      ids: this.sessionStore.all,
      onId: () => this.sessionStore.save(),
    });
    this.transcripts = new TranscriptLog({ perConversation: 40 });
    this.policy = new SpeakPolicy({ config, log });
    this.passive = new PassivePool({
      windowMs: Number(config.reply.passiveWindowMin) * 60_000,
      maxUses: config.reply.passiveMaxUses,
    });
    this.api = new QqApi({ appId: config.appId, appSecret: config.appSecret, sandbox: config.sandbox, log });
    this.sender = new Sender({ api: this.api, pool: this.passive, config, log });

    /** @type {Map<string, ReplyBuffer>} */
    this.buffers = new Map();
    /** 每个会话正在跑的那一轮 */
    this.running = new Map();
    /** 攒批：key -> {msgs, firstAt, timer, decision} */
    this.pending = new Map();
    /** 冷消息（没唤醒模型的），等下一轮带上 */
    this.cold = new Map();
    this.lastFlushAt = new Map();
    /** 每个群上次冷巡检的时间（`timing.coldGapMin` 靠它限流） */
    this.lastColdCheck = new Map();
    /** 重连去重 */
    this.seen = new Set();
    /** 上一轮没发出去的内容 */
    this.sendFailures = new Map();
    /** 上一轮"跑完了但一句话没说"的说明（下一轮开头提示模型） */
    this.lastSilent = new Map();
    /** 待补的识图 */
    this.pendingVision = new Map();
    /** 撤回定时器 */
    this.recallTimers = new Set();
    /** 本轮/上轮投递出去的内容（写记忆用） */
    this.turnCounts = this.turnsStore.all;
    this.pendingImages = new Map();
    /** 当前正在跑的会话 → turnId */
    this.currentTurn = new Map();
    /** 每一轮用过的图片编号 → 实际来源（qq_reply 的 images 参数靠它解析） */
    this.turnImages = new Map();
    /** 正在投递的会话（防止定时消息与模型回合并发冲同一个队列） */
    this.delivering = new Set();
    /** 失败自动重试的定时器 */
    this.retryTimers = new Map();
    /** 最近的原始事件（排查「@ 了没反应」时唯一能看清官方给了什么的东西） */
    this.rawEvents = [];
    /**
     * 哪些 `baseUrl|model` 组合不接受 `tool_choice: 'required'`。
     *
     * 试过一次被拒就记下来，以后这个组合直接走 prompt 兜底，
     * 不会每一轮都白发一次注定失败的请求（还会白扣 token）。
     */
    this.forceToolUnsupported = new Set();

    this.stats = { inbound: 0, handled: 0, wakes: 0, silent: 0, errors: 0, summaries: 0, reminders: 0 };
    this.gateway = null;
    this.timers = [];
    // 定时提醒叫醒的轮次：投递时要把这些回复标成「唤醒消息」
    this.wakeTurnIds = new Set();
    /**
     * 工具里"调用即发"的投递结果，按轮次攒着。
     *
     * `qq_reply` 现在在工具里就把消息发出去（不再等这一轮结束），
     * 但"这一轮到底说没说话"仍然要在轮末统一判断 —— 不攒的话
     * 轮末 `deliver()` 拿到的是空队列，会把明明发过话的一轮算成沉默。
     */
    this.turnSends = new Map();

    /**
     * 插件宿主：`plugins/` 目录里丢什么就多什么功能。
     *
     * 放在构造函数的最后是有意的 —— 插件构造时可能立刻要用 `sender` / `usage`
     * 这类实例，前面几步都建好了才轮到它。`reservedTools` 把主程序现有的工具名
     * 交出去，插件要是起个同名工具会当场加载失败，而不是悄悄覆盖主程序的工具。
     *
     * `plugins` 永远是个对象（不是 null），外面所有调用点都能直接
     * `this.plugins.tools()` 而不用判空；目录不存在时它自己返回空数组。
     */
    const self0 = this;
    this.plugins = new PluginHost({
      appRoot: APP_ROOT,
      dir: path.join(APP_ROOT, 'plugins'),
      // 插件自己的数据放在主程序 data 目录下的 plugins/ 里，和主程序的配置彻底分开
      dataDir: path.join(d.root, 'plugins'),
      log,
      reservedTools: buildTools(config).map((t) => t.function.name),
      findFfmpeg,
      engine: {
        get config() {
          return self0.config;
        },
        get dirs() {
          return self0.dirConfig;
        },
        get sender() {
          return self0.sender;
        },
        log: (msg) => log(msg),
      },
    });
  }

  /**
   * 后台保存设置后调用：把新配置灌进来。
   *
   * 存储类（记忆/存档/表情/摘要）在构造时就绑死了目录，改目录只能重启；
   * 这里只同步那些**每轮现读**的字段（提示词、回复参数、模型、识图、发言策略）。
   */
  applyConfig(next) {
    if (!next) return;
    this.config = next;
    if (this.sender) this.sender.config = next;
    if (this.policy) this.policy.config = next;
    if (this.passive) {
      this.passive.windowMs = Number(next.reply?.passiveWindowMin ?? 4.5) * 60_000;
      this.passive.maxUses = Number(next.reply?.passiveMaxUses ?? 5);
    }
    if (this.memes) {
      this.memes.maxPerGroup = Math.max(1, Number(next.memes?.maxPerGroup) || 200);
      this.memes.promptLimit = Math.max(1, Number(next.memes?.promptLimit) || 8);
      this.memes.forget();
    }
    /**
     * 会话池的两条上限也要跟着改：它们是在构造函数里一次性读进去的，
     * 不同步的话后台把「会话多少条后轮转」从 100 改成 30，要重启才生效——
     * 表现就是"改了没反应"，很容易被当成 bug。
     */
    if (this.sessions) {
      // 0 = 永不轮转（原插件的语义），别夹成 10
      this.sessions.maxMessages = Math.max(0, Number(next.session?.maxMessages ?? 0));
      this.sessions.idleDisposeMin = Math.max(1, Number(next.session?.idleDisposeMin) || 30);
    }
    /**
     * 追踪开关：网页上勾一下就立刻生效（不用重启）。
     * 关掉会把已有的请求体清出去——这几百条 entry 正是内存里最大的一块。
     */
    if (this.tracer) {
      const want = next.console?.traceEnabled === true;
      if (want !== this.tracer.enabled) this.tracer.setEnabled(want);
      this.tracer.limit = Math.max(20, Number(next.console?.traceLimit) || 200);
    }
    this.log('配置已更新（提示词 / 模型 / 回复参数立即生效，端口和存储目录要重启）');
  }

  // ------------------------------------------------------------ 生命周期

  async start() {
    // 后加的功能要补历史数据：不依赖 QQ 连接，配置没开也能补
    void this.backfillEpochs();
    /**
     * 插件先加载。放在 QQ 连接判断**之前**：没配好 AppID 的人打开后台也应该
     * 能看到「插件」页、能改插件配置；插件目录坏了也只是这一行多打一条日志。
     */
    try {
      await this.plugins.load();
      this.plugins.watch();
      const n = this.plugins.list().filter((p) => p.status === 'loaded').length;
      if (n > 0) this.log(`插件已加载：${n} 个`);
    } catch (err) {
      this.log(`插件加载失败（主程序继续跑）：${err?.message ?? err}`);
    }
    const c = this.config;
    if (!c.enabled) {
      this.log('配置里 enabled=false，不启动 QQ 连接（后台照常可用）');
      return;
    }
    if (!c.appId || !c.appSecret) {
      this.log('还没填 AppID / AppSecret，先不连 QQ（后台照常可用，填好保存后点重连）');
      return;
    }
    this.log(
      `数据目录：根=${this.dirConfig.root}｜存档=${this.dirConfig.logs}｜表情=${this.dirConfig.memes}｜识图=${this.dirConfig.vision}｜媒体=${this.dirConfig.media}`,
    );
    this.gateway = new QqGateway({
      api: this.api,
      onEvent: (type, d) => this.onEvent(type, d),
      onReady: (d) => {
        this.selfName = d?.user?.username || this.selfName || this.config.botName || '';
        this.selfOpenid = d?.user?.id || this.selfOpenid || '';
        this.log(`QQ 机器人已就绪：${this.selfName}`);
      },
      onStatus: (state, error) => this.log(`QQ 连接状态：${state}${error ? `｜${error}` : ''}`),
      log: this.log,
    });
    await this.gateway.start();

    // 重连会再走一遍 start()：先把旧定时器清掉，否则每重连一次就多堆一套，
    // 冷群巡检/提醒检查会被叠加执行多次
    this.#clearTickers();
    this.startColdTicker();
    this.startReminderTicker();
    this.startIdleTicker();
    this.startPassivePrune();
    this.log('引擎已启动');
  }

  #clearTickers() {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }

  /** 后台点「重连」：配置改了凭据也能不重启进程直接连上。 */
  async reconnect() {
    try {
      await this.gateway?.destroyAndWait?.({ timeoutMs: 1500 });
    } catch {
      /* 旧的连不上就算了 */
    }
    this.gateway = null;
    if (!this.config.enabled || !this.config.appId || !this.config.appSecret) {
      return { ok: false, note: '还没填 AppID / AppSecret，或者 enabled=false' };
    }
    this.api = new QqApi({
      appId: this.config.appId,
      appSecret: this.config.appSecret,
      sandbox: this.config.sandbox,
      log: this.log,
    });
    // Sender 构造时就抓住了 api 的引用，换了新 api 必须同步过去，
    // 否则重连之后所有发送还在用旧凭据（旧 token 过期就全失败）
    if (this.sender) this.sender.api = this.api;
    await this.start();
    return { ok: true, note: '正在重连 QQ 网关' };
  }

  async stop() {
    this.#clearTickers();
    for (const [, p] of this.pending) if (p.timer) clearTimeout(p.timer);
    this.pending.clear();
    // 发送失败后的自动重试也是定时器，不停的话进程关到一半还会再发一轮
    for (const [, t] of this.retryTimers) clearTimeout(t);
    this.retryTimers.clear();
    for (const t of this.recallTimers) clearTimeout(t);
    this.recallTimers.clear();
    try {
      await this.gateway?.destroyAndWait({ timeoutMs: 2000 });
    } catch {
      /* 关不掉也继续 */
    }
    this.memory?.flush?.();
    this.memory?.dispose?.();
    this.summaries?.flush?.();
    this.visionCache?.flush?.();
    this.reminders?.persist?.();
    this.log('引擎已停止');
  }

  startColdTicker() {
    /**
     * `coldCheckMin: 0` = 关掉冷群巡检（跟原插件 `lib/index.js:2531-2532` 一致）。
     * 以前写 `Math.max(1, ...||4)`，0 被夹成 1，配置项等于失效。
     */
    const everyMin = Math.max(0, Number(this.config.timing.coldCheckMin ?? 4));
    if (!everyMin) {
      this.log('冷消息巡检已关闭（timing.coldCheckMin=0）');
      return;
    }
    const t = setInterval(() => void this.coldTick(), everyMin * 60_000);
    t.unref?.();
    this.timers.push(t);
  }

  startReminderTicker() {
    const t = setInterval(() => void this.reminderTick(), 5000);
    t.unref?.();
    this.timers.push(t);
  }

  startIdleTicker() {
    const t = setInterval(() => {
      this.sessions.disposeIdle();
      if (this.media) this.media.prune();
    }, 5 * 60_000);
    t.unref?.();
    this.timers.push(t);
  }

  startPassivePrune() {
    const t = setInterval(() => this.passive.prune(), 60_000);
    t.unref?.();
    this.timers.push(t);
  }

  // -------------------------------------------------------------- 入站

  onEvent(type, d) {
    // 群级事件：原来独立版把它们整个丢掉，用户在群里加/删机器人、
    // 或者机器人被关掉"全量消息"权限时，后台一个字都看不到。
    if (type === 'GROUP_MSG_RECEIVE' || type === 'GROUP_MSG_REJECT') {
      this.log(`群 ${d?.group_openid ?? '?'} ${type === 'GROUP_MSG_RECEIVE' ? '开放了全量消息' : '关闭了全量消息/主动发言'}`);
      this.noteRawEvent(type, d, null);
      return;
    }
    if (type === 'GROUP_ADD_ROBOT') {
      this.log(`被拉进了群 ${d?.group_openid ?? '?'}`);
      this.noteRawEvent(type, d, null);
      return;
    }
    if (type === 'GROUP_DEL_ROBOT') {
      this.log(`被移出了群 ${d?.group_openid ?? '?'}`);
      this.noteRawEvent(type, d, null);
      return;
    }
    if (type !== 'GROUP_AT_MESSAGE_CREATE' && type !== 'GROUP_MESSAGE_CREATE' && type !== 'C2C_MESSAGE_CREATE') {
      return;
    }
    let msg;
    try {
      /**
       * 要传 `nickOf`：群里有人 @ 了谁，正文里就显示成 "**@某人**"。
       * 不传的话 `displayText()` 的兜底是 `'群友'`，被 @ 的人一律变成
       * "群友" —— 模型根本看不出是谁，多人同时被 @ 时全是同一个名字。
       */
      msg = normalizeMessage(type, d, {
        selfOpenid: this.selfOpenid,
        nickOf: (id) => this.memory?.getPerson?.(id)?.names?.[0] || '群友',
      });
    } catch (err) {
      this.log(`归一化事件失败：${err?.message ?? err}`);
      return;
    }
    if (!msg) {
      this.log(`事件 ${type} 归一化失败（缺 id/group_openid？）`);
      return;
    }
    msg.conversationKey = conversationKey(msg.scene, msg.targetId);
    // 留一份最近的原始事件：排查「@ 了没反应」时，这是唯一能看清官方到底给了什么的东西
    this.noteRawEvent(type, d, msg);
    void this.onMessage(msg);
  }

  /**
   * 最近若干条原始事件（给状态面板 / `qq_channel_status` 排查用）。
   *
   * `duplicate=true` 表示这条是重连重发的、会被 `onMessage` 按 msgId 丢掉——
   * 「明明 @ 了却没反应」多半就是这个，看这里一眼就知道。
   */
  noteRawEvent(type, d, msg) {
    try {
      this.rawEvents.push({
        at: Date.now(),
        type,
        atMe: msg ? msg.atMe : null,
        scene: msg?.scene ?? '',
        text: String(msg?.text ?? '').slice(0, 200),
        content: String(d?.content ?? '').slice(0, 300),
        hasMentions: Array.isArray(d?.mentions),
        mentions: Array.isArray(d?.mentions) ? d.mentions.slice(0, 3) : undefined,
        duplicate: msg ? this.seen.has(msg.msgId) : false,
      });
      if (this.rawEvents.length > 20) this.rawEvents.shift();
    } catch {
      /* 诊断信息不该影响主链路 */
    }
  }

  async onMessage(msg) {
    const key = msg.conversationKey;
    this.stats.inbound += 1;

    // ① 重连去重：同一个 msgId 只处理一次
    if (this.seen.has(msg.msgId)) return;
    this.seen.add(msg.msgId);
    if (this.seen.size > 500) {
      const keep = [...this.seen].slice(-300);
      this.seen = new Set(keep);
    }

    // ② 语音转写（存档里要带上结果）
    if (this.config.media.transcribe && (msg.attachments ?? []).some((a) => a.kind === 'voice')) {
      await this.transcribeVoice(msg);
    }

    // ③ 先落存档：不管后面回不回，都要留档
    this.noteInbound(msg, key);

    // ④ 每条都进被动池
    this.passive.push(key, msg.msgId);

    // ⑤ 人物/群档案
    this.memory?.touchPerson(msg.sender?.openid, {
      name: msg.sender?.nickname,
      groupOpenid: msg.scene === 'group' ? msg.targetId : '',
      role: msg.scene === 'group' ? roleLabel(msg.sender?.role) : '',
      // 官方机器人（群管家/小冰）：只打标记，别当成活人记账（用户 m00136）
      bot: msg.sender?.bot === true,
    });
    if (msg.scene === 'group') this.memory?.touchGroup(msg.targetId, { name: '' });

    // ⑥ 内存转录
    this.transcripts.push(key, {
      msgId: msg.msgId,
      ts: msg.ts,
      who: msg.sender?.nickname ?? '',
      openid: msg.sender?.openid ?? '',
      role: roleLabel(msg.sender?.role),
      bot: msg.sender?.bot === true,
      text: msg.text ?? '',
      media: msg.attachments ?? [],
      self: false,
    });

    // ⑦ 管理员命令（用户 m13425）
    //
    // 放在这里而不是更靠前：命令的**原文已经落档、已转录、已进被动池、已更新人物
    // 与群档案**——它确实是一句群里说过的话，这些副作用都该有；但它**不交给模型**，
    // 也不参与后续的唤醒判断。不是管理员的人用命令：`parseCommand` 返回 null，
    // 这行字原封不动往下走，当成一句普通消息。
    if (await this.tryAdminCommand(msg, key)) return;

    // ⑧ 群聊只看 @ 的开关
    if (msg.scene === 'group' && this.config.group.allMessages === false && !msg.atMe) {
      this.markArchive(msg, key, { handled: false, reason: '只收 @ 的消息（group.allMessages=false）' });
      return;
    }

    // ⑨ 访问控制
    if (!this.allowed(msg)) {
      this.markArchive(msg, key, { handled: false, reason: '访问控制拦下（不在名单 / 私聊关闭）' });
      return;
    }

    /**
     * ⑩ 本群被管理员关了聊天。
     *
     * 到这一步说明访问控制是放行的：消息照收（存档、转录、人物档案都已经写完了），
     * 只是**不再叫模型、也不再触发摘要**。把这件事记在存档上，
     * 后台对话记录里能看出"这条收下了但没交给模型"。
     */
    if (this.isMuted(key)) {
      this.markArchive(msg, key, { handled: false, reason: '本群聊天被管理员关闭' });
      return;
    }

    // ⑪ 该不该醒
    /**
     * `recent` 要**排除当前这条**：引擎在 ⑥ 已经把本条推进 transcript，
     * 直接 `recent(key, 6)` 取到的最后一条就是它自己。打分里的"话题延续"
     * 于是永远拿当前消息跟自己比（重叠度 1）→ 每条都白送 +0.2，
     * 阈值形同虚设（审查报告 B4 之外的另一处打分 bug，2026-12-11 复查）。
     */
    const decision = this.policy.decide(msg, {
      recent: this.transcripts
        .recent(key, 7)
        .filter((r) => !msg.msgId || String(r.msgId ?? '') !== String(msg.msgId))
        .map((r) => r.text)
        .filter(Boolean)
        .slice(-6),
      botNames: this.botNames(),
    });

    if (!decision.wake) {
      this.pushCold(key, msg);
      this.markArchive(msg, key, { handled: false, reason: `没叫模型：${decision.reason}` });
      // 带图的消息即使不唤醒，也先把图识别了：等下一轮真正要说话时不必干等
      if (this.config.model.vision.mode !== 'off' && (msg.attachments ?? []).some((a) => a.kind === 'image')) {
        void this.preAnalyze(key, msg);
      }
      return;
    }

    this.stats.wakes += 1;
    this.scheduleTurn(key, msg, decision);
  }

  botNames() {
    const names = new Set();
    if (this.selfName) names.add(this.selfName);
    if (this.config.botName) names.add(this.config.botName);
    return [...names].filter(Boolean);
  }

  allowed(msg) {
    const c = this.config;
    if (msg.scene === 'c2c') {
      // 原插件取值是 'open' | 'disabled'；'off' 是早期独立版写法，留着兼容
      if (c.c2c.mode === 'disabled' || c.c2c.mode === 'off') return false;
      return listOk(c.c2c.listMode, c.c2c.allow, msg.targetId);
    }
    if (c.group.mode === 'off') return false;
    return listOk(c.group.listMode, c.group.allow, msg.targetId);
  }

  markArchive(msg, key, patch) {
    if (!this.archive || !msg.archiveId) return;
    try {
      this.archive.annotate(key, msg.archiveId, patch);
    } catch (err) {
      this.log(`回写存档失败：${err?.message ?? err}`);
    }
  }

  // ------------------------------------------------------ 管理员命令

  /** 本群是不是被管理员关了聊天。 */
  isMuted(key) {
    return this.muted?.[key]?.off === true;
  }

  #saveMuted() {
    this.mutedStore.all = this.muted;
    this.mutedStore.save();
  }

  /**
   * 拦截并执行管理员命令（用户 m13425）。
   *
   * 判定全在 `parseCommand` 里（管理员 openid + 前缀 + 认识的命令名，三者齐了才算）。
   * 返回 `true` 表示"这条到此为止"：不进模型、不参与唤醒判断。
   * 不是管理员发的、或者前缀后面不是命令 → 返回 `false`，当普通消息往下走。
   */
  async tryAdminCommand(msg, key) {
    const admin = this.config.admin ?? {};
    const openid = String(msg.sender?.openid ?? '');
    const cmd = parseCommand(msg.text ?? '', {
      prefix: admin.prefix || '#',
      admins: admin.openids ?? [],
      openid,
      adminEnabled: admin.enabled !== false,
      // 私聊里没有「本群」：「关闭 / 打开」不算命令，当普通消息处理
      scene: msg.scene,
    });
    if (!cmd) return false;

    this.stats.commands = (this.stats.commands ?? 0) + 1;
    const who = msg.sender?.nickname || openid.slice(-6) || '管理员';
    this.log(`[${key}] 管理员命令 ${cmd.name}${cmd.arg ? `（${cmd.arg}）` : ''} ← ${who}`);

    let text = '';
    let md = false;
    try {
      text = await this.runAdminCommand(cmd, key, msg);
      md = this.#commandMarkdown(msg, cmd.run);
    } catch (err) {
      text = `命令执行失败：${err?.message ?? err}`;
      this.log(`[${key}] 管理员命令 ${cmd.name} 失败：${err?.message ?? err}`);
    }

    /**
     * 命令原文留在存档里（"这句话确实说过"），但标成没交给模型——
     * 后台对话记录里一眼能看出它不是模型看到的输入。
     */
    this.markArchive(msg, key, { handled: false, reason: `管理员命令：${cmd.name}` });

    /**
     * 回执也**不进对话记录、不进上下文**：走缓冲直接发，不经过模型。
     * `origin:'command'` 让网页能把回执和模型说的话分开显示。
     *
     * `split:false` = **整段一条**发出去（md 靠空行分段落，按空行拆会散成七八条）；
     * 超长仍然会在 `deliverOnce` 里按字数切，但命令侧已经先截到
     * `COMMAND_MAX_CHARS`，群里不会出现"帮助被切成两条"。
     */
    if (text) {
      const body = md ? this.#clampCommand(text) : text;
      // 有回合正在跑：等它把这一轮说完再发，否则会把它的队列一起冲掉（顺序就乱了）
      const idle = await this.waitForIdle(key, 20_000);
      if (!idle) this.log(`[${key}] 管理员回执：回合还没结束，仍按原样发出`);
      const buf = this.bufferFor(key);
      /**
       * `maxChars` 把这一条的上限抬到「回执上限」：`split:false` 只关了按空行拆，
       * 字数切块还在用 `reply.chunkChars`（默认 500）——帮助 md 一旦超过 500 字
       * 照样被切成好几条，用户在群里看到的就不是"一整块排版"了。
       * 命令回执自己已经截到 `COMMAND_MAX_CHARS`，这里就给同一个数。
       */
      buf.push({
        kind: 'text',
        text: body,
        markdown: md,
        split: md ? false : true,
        maxChars: COMMAND_MAX_CHARS,
        origin: 'command',
      });
      const r = await this.deliver(key, { scene: msg.scene, targetId: msg.targetId });
      if (r?.failed) this.log(`[${key}] 管理员回执有 ${r.failed} 条没发出去`);
    }
    return true;
  }

  /**
   * 命令回执要不要用 markdown。
   *
   * 「#帮助」看 `console.helpMarkdown`，「#状态」看 `console.statusMarkdown`，
   * 两个开关**互相独立**（用户 m00136：有人只想让帮助好看，状态保持纯文本）；
   * 其余命令（换会话/摘要/关闭…的回执是一两句话）一律纯文本，md 反而难看。
   * 私聊恒 false —— QQ 私聊不支持 msg_type=2，`Sender#send` 也会降级。
   */
  #commandMarkdown(msg, run = '') {
    if (msg?.scene === 'c2c') return false;
    if (run === 'help') return this.config.console?.helpMarkdown === true;
    if (run === 'status') return this.config.console?.statusMarkdown === true;
    return false;
  }

  /**
   * md 命令回执的字数上限。
   *
   * QQ 的 markdown（msg_type=2）单条有长度上限，超了整条发不出去；
   * 命令回执要求"不拆成多条"，所以这里先截断并明确告诉管理员去哪看全文。
   */
  #clampCommand(text, max = COMMAND_MAX_CHARS) {
    const s = String(text ?? '');
    if (s.length <= max) return s;
    return `${s.slice(0, max)}\n\n……余下 ${s.length - max} 字没发出来，显示剩余部分请在后台查看。`;
  }

  /** 真正执行命令。返回要回给管理员的那段话（空串 = 不回）。 */
  async runAdminCommand(cmd, key, msg) {
    const admin = this.config.admin ?? {};
    const prefix = admin.prefix || '#';
    const me = this.selfName || this.config.botName || '我';

    switch (cmd.run) {
      case 'help':
        /**
         * 群聊可以用 md（`console.helpMarkdown`，后台开关，默认关），私聊一律纯文本。
         *
         * 私聊的帮助里没有「关闭 / 打开」这两条（`commands.js` 的 `groupOnly`），
         * 状态行也换成「私聊状态」——见 `helpText` / `helpMarkdown` 的 scene 参数。
         */
        return this.#commandMarkdown(msg, 'help') && msg?.scene !== 'c2c'
          ? helpMarkdown(prefix, { muted: this.isMuted(key), scene: msg?.scene })
          : helpText(prefix, { muted: this.isMuted(key), scene: msg?.scene });

      case 'mute': {
        if (this.isMuted(key)) return `本来就关着（${new Date(this.muted[key].ts).toLocaleString()} 起）。`;
        this.muted[key] = { off: true, ts: Date.now(), by: msg.sender?.openid ?? '' };
        this.#saveMuted();
        return (
          `已关闭本群聊天。\n` +
          `消息照收照存（对话记录、摘要素材都还在），只是不再交给模型。\n` +
          `要恢复发 ${prefix}打开`
        );
      }

      case 'unmute': {
        if (!this.isMuted(key)) return '本群本来就是开着的。';
        const from = Number(this.muted[key]?.ts) || 0;
        delete this.muted[key];
        this.#saveMuted();
        /**
         * 恢复时**立刻换新会话**（用户要的）。
         *
         * 沉默期间攒的消息不删、也不在恢复当下一次性喂进去，
         * 而是等下一轮作为【我记得的事】交出去——`rotate()` 造出的新会话
         * `fresh=true`，下一轮的首轮回顾正是从存档里取这几条，
         * 模型看到的就是"我沉默了一段时间，这段时间里发生过这些"。
         */
        const r = this.sessions?.rotate(key);
        /**
         * 摘要标尺从"打开聊天"这一刻重新起算（用户要的）。
         *
         * 沉默那一段不压摘要：`resetCount` 只把 `turnMark` 和 `countFrom` 往前推，
         * 不删已有摘要；之后攒够 `everyMessages` 条才开始压**新的**消息。
         */
        this.summaries?.resetCount?.(key, { ts: Date.now(), turns: this.turnCounts[key] ?? 0 });
        const gap = from ? Math.round((Date.now() - from) / 60000) : 0;
        return (
          `已恢复本群聊天（关了 ${gap} 分钟）。${
            r ? `\n会话已换新：${r.old.id}（${r.old.messages.length} 条）→ ${r.fresh.id}` : ''
          }\n` +
          `沉默期间的消息没丢，下次有人说话时会作为【我记得的事】交给模型。`
        );
      }

      case 'rotate': {
        const r = this.sessions?.rotate(key);
        if (!r) return '这个会话还没建起来，没什么可换的。';
        this.summaries?.resetCount?.(key, { ts: Date.now(), turns: this.turnCounts[key] ?? 0 });
        return `会话轮转：${r.old.id}（${r.old.messages.length} 条）→ ${r.fresh.id}${cmd.arg ? `\n理由：${cmd.arg}` : ''}`;
      }

      case 'summarize': {
        const r = await this.runSummary(key, { reason: '管理员命令', force: true });
        return r?.ok
          ? `摘要${r.note ? `：${r.note}` : '完成'}。`
          : `摘要没执行：${r?.note ?? '未知原因'}`;
      }

      /**
       * `#调用追踪`：开关「模型调用追踪」（后台「模型调用追踪」页里的那个总开关）。
       *
       * 用户在 m00136 要求它能从群里切：默认关，开了才存请求体/工具结果，
       * 排查完再关掉。改的是 `console.traceEnabled`，**落盘 + 立刻生效**
       * （`applyConfig` 里会同步给 tracer）。
       */
      case 'trace': {
        const want = wantOf(cmd.arg, this.config.console?.traceEnabled === true);
        if (want === null) return `现在：调用追踪${this.config.console?.traceEnabled === true ? '开着' : '关着'}。用法：${prefix}调用追踪 开/关`;
        const on = this.#setSwitch('traceEnabled', want);
        return `调用追踪已${on ? '打开' : '关闭'}（后台「模型调用追踪」）${on ? '。注意：每轮都会存请求体，只在排查问题时开' : ''}`;
      }

      /**
       * `#调用详情`：本轮结束后把「工具调用 + 模型最后说的话」发到群里。
       *
       * 对应后台总览页最下面「最近几轮」那份内容（`turnCard` 的文本版），
       * 默认关。群聊走 md、私聊走纯文本，**整段一条、超长截断**。
       */
      case 'toolDetail': {
        const want = wantOf(cmd.arg, this.config.console?.toolDetail === true);
        if (want === null) return `现在：调用详情${this.config.console?.toolDetail === true ? '开着' : '关着'}。用法：${prefix}调用详情 开/关`;
        const on = this.#setSwitch('toolDetail', want);
        return `调用详情已${on ? '打开' : '关闭'}（开启后每轮结束会把工具调用发到${msg.scene === 'c2c' ? '私聊' : '本群'}）`;
      }

      case 'status':
        return this.statusText(key, { scene: msg.scene, md: this.#commandMarkdown(msg, 'status') });
      default:
        return this.#commandMarkdown(msg, 'help') && msg?.scene !== 'c2c'
          ? helpMarkdown(prefix, { muted: this.isMuted(key), scene: msg?.scene })
          : helpText(prefix, { muted: this.isMuted(key), scene: msg?.scene });
    }
  }

  /**
   * 改一个 `console.*` 开关并落盘。
   *
   * 没注入 `saveConfig`（比如单测里直接 new Engine）就只改内存里的 config，
   * 至少当场生效、不把命令报成失败。
   */
  #setSwitch(name, value) {
    const patch = { console: { [name]: value } };
    if (this.saveConfig) {
      const merged = this.saveConfig(patch);
      if (merged && typeof merged === 'object') this.applyConfig(merged);
    }
    if (!this.config.console || typeof this.config.console !== 'object') this.config.console = {};
    this.config.console[name] = value;
    // 追踪开关要立刻反映到 tracer 上（applyConfig 里也做了，这里兜住没注入 saveConfig 的情况）
    if (name === 'traceEnabled' && this.tracer && this.tracer.enabled !== value) this.tracer.setEnabled(value);
    return value === true;
  }

  /**
   * `#状态` 的回执：只报这个群、这一会话的，不摊全量。
   *
   * 用户 m00136 定的新格式（对方括号里是实际值）：
   *   会话 xxxx｜x 条上下文｜x 轮
   *   本群聊天：开启/关闭
   *   模型连接状态：正常/余额不足/出现错误
   *   摘要：还没有 / x 条（只显示条数，不显示内容）｜游标之后还有 xx 条没压缩
   *   本群用量：输入 x｜缓存 x｜输出 x
   *
   * 私聊（`scene === 'c2c'`）没有「本群」：第一行改成 `私聊 ...`、第二行 `私聊聊天`，
   * 用量那一行写「本私聊用量」。
   *
   * `md` 为真时返回 markdown（后台 `console.statusMarkdown` 开关，群聊才生效）。
   * 后台还可以逐项关掉（`console.statusShow.*`）：连接状态 / 用量 / 摘要 / 会话。
   */
  async statusText(key, { scene = 'group', md = false } = {}) {
    const s = this.sessions?.get(key);
    const sum = this.summaries?.get?.(key) ?? null;
    const since = this.summaries?.cursorOf?.(key) || 0;
    const pending = this.archive?.since(key, { sinceTs: since, limit: 500 }).length ?? 0;
    const muted = this.isMuted(key);
    const group = scene !== 'c2c';
    /**
     * 私聊不加前缀：`本群聊天：开启` 对得上用户样例，但私聊套成 `本私聊聊天：开启`
     * 会读成「私聊聊天」两个「聊」，所以私聊直接写 `聊天：开启` / `用量：…`。
     */
    const who = group ? '本群' : '';
    const show = this.config.console?.statusShow ?? {};
    const on = (k, def = true) => (show[k] === undefined ? def : show[k] !== false);

    const rows = [];
    if (on('session')) rows.push(`会话 ${s?.id ?? '（还没建）'}｜${s?.messages?.length ?? 0} 条上下文｜${s?.turnCount ?? 0} 轮`);
    rows.push(`${who}聊天：${muted ? '关闭' : '开启'}`);
    if (on('connection')) rows.push(`模型连接状态：${await this.connectionState()}`);
    if (on('summary')) {
      rows.push(
        `摘要：${sum?.text ? `${summaryCountOf(sum.text)} 条` : '还没有'}｜游标之后还有 ${pending} 条没压缩`,
      );
    }
    if (on('usage')) {
      const u = this.usage?.session?.(key) ?? null;
      rows.push(`${who}用量：输入 ${u?.输入 ?? 0}｜缓存 ${u?.缓存命中 ?? 0}｜输出 ${u?.输出 ?? 0}`);
    }
    return md ? statusMarkdown({ rows, group }) : rows.join('\n');
  }

  /**
   * 「模型连接状态」。
   *
   * 三种取值（用户 m00136 要的就这三个词）：
   *   · 正常       —— 最近一次请求成功，且（能查到余额时）额度够用
   *   · 余额不足   —— 余额接口明确 `available === false`
   *   · 出现错误   —— 最近一次请求失败（`stats.lastError`）
   *
   * 余额查询会发一次网络请求（模块自带 60 秒缓存），所以**只在最近一次请求
   * 成功时才查**：已经在报错的场面上不必再多打一个请求。超时给得很短，
   * 命令回执不能被它拖住；查不到余额（非 DeepSeek / 没权限）时按"正常"报，
   * 只把真实错误留给"出现错误"。
   */
  async connectionState() {
    /**
     * 最近一次请求失败且还没过去多久 → 直接报错误，不再去打余额接口
     * （错误场面下少一个网络请求，命令回执也快）。
     */
    const err = this.stats?.lastError;
    if (err && Date.now() - (Number(err.at) || 0) < 60_000) return '出现错误';
    try {
      const r = await getBalance({
        baseUrl: this.config.model?.baseUrl ?? '',
        apiKey: this.config.model?.apiKey ?? '',
        timeoutMs: BALANCE_TIMEOUT_MS,
      });
      if (r?.supported && r?.ok && r.available === false) return '余额不足';
      return '正常';
    } catch {
      return '正常';
    }
  }

  /**
   * 找到某条历史消息的第 n 张图，返回本地路径。
   *
   * 给 `qq_see{msg_id}` 用：聊到「上面那张图」时模型手里只有一个消息 id，
   * 图可能已经是几十轮之前的了（不在本轮 `imgMap` 里）。
   *
   * 三条路依次试：
   *  1. 本轮 `turnImages`（同一条消息在这一轮里刚收过）
   *  2. 存档里的附件记录（只有 url，没有本地路径）→ 拿 url 让 MediaStore 下载
   *     或命中缓存。下载失败就是失败，不假装成功。
   *  3. 都没有 → 返回 null，由调用方说"找不到"。
   *
   * `n` 从 1 开始数（模型说的"第一张"）。
   */
  /**
   * 本会话**最近**一张图（不要求模型知道任何 id）。
   *
   * 为什么需要：真机上模型被问"你还能看之前发的图吗"，它手里只有消息行括号里
   * 的发送者 openid，没有消息 id、也没有图片编号（老存档没记 `mediaStems`），
   * 于是把 openid 当 msg_id 填进去，拿到"没找到"就回一句"图没了"（2026-12-08）。
   *
   * 而 `qq_see` 的**真实意图**永远是"我要看最近提到的那张图"。
   * 所以给一个不需要任何 id 的入口：倒序扫存档，找最近一条带图的入站消息，
   * 把图取回来（`imageOfMessage` 内部会命中磁盘缓存或重新下载）。
   *
   * @returns {Promise<{localPath:string, msgId:string, who:string, when:number}|null>}
   */
  async latestImage(key) {
    let rows = [];
    try {
      rows = this.archive?.recent(key, 200) ?? [];
    } catch {
      return null;
    }
    // 倒序：最近的消息在前
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      const r = rows[i];
      if (r?.t !== 'in') continue;
      const imgs = (r.attachments ?? []).filter((a) => a?.kind === 'image');
      if (!imgs.length) continue;
      // 一条消息可能有多张图，取最后一张（"最近"语义）
      const n = imgs.length;
      const p = await this.imageOfMessage(key, r.msgId, n).catch(() => null);
      if (p) return { localPath: p, msgId: String(r.msgId ?? ''), who: String(r.who ?? ''), when: Number(r.ts) || 0 };
    }
    return null;
  }

  /**
   * 本会话最近一条**文字**消息里的图之前的那张（给"往前翻一张"用）。
   *
   * 这轮先不做：`latestImage` 覆盖了绝大多数真实意图（"看看刚才那张图"）。
   * 留这个注释是为了让后来者知道这里**故意**没做，而不是忘了。
   */

  async imageOfMessage(key, msgId, n = 1) {
    const want = String(msgId ?? '').trim();
    if (!want) return null;
    const idx = Math.max(1, Math.floor(Number(n) || 1)) - 1;

    /**
     * 1) 本轮刚收的那条消息：`imgMap` 是 `imgN → 路径`，按路径反查不可靠
     *    （同一张图可能有多个编号），所以直接走第 2 步的 `pendingImages`。
     *
     * 2) 存档里的附件记录（只有 url）。让 MediaStore 下载或命中缓存 ——
     *    `download()` 内部有 URL 指纹表 + 内容哈希去重，重发同一张不会存两份。
     */
    let rec = null;
    try {
      rec = this.archive?.all(key)?.find((r) => String(r.msgId ?? '') === want) ?? null;
    } catch (err) {
      this.log(`查存档失败：${err?.message ?? err}`);
    }
    if (!rec) return null;
    const imgs = (rec.attachments ?? []).filter((a) => a?.kind === 'image' && a?.url);
    const att = imgs[idx];
    if (!att) return null;
    /**
     * 本轮已经下载过的（`pendingImages` 只记描述不记路径），所以这里先看磁盘：
     * `download()` 命中已有文件时不发网络请求，代价只有一次 `existsSync`。
     */
    try {
      const local = await this.media.download({
        url: att.url,
        name: att.name,
        size: att.size,
        contentType: att.contentType,
      });
      return local || null;
    } catch (err) {
      this.log(`补下载历史图片失败 ${att.url}：${err?.message ?? err}`);
      return null;
    }
  }

  noteInbound(msg, key) {
    if (!this.archive) return;
    const rec = this.archive.append(key, {
      t: 'in',
      ts: msg.ts || Date.now(),
      msgId: msg.msgId,
      who: msg.sender?.nickname || '',
      openid: msg.sender?.openid || '',
      role: msg.scene === 'group' ? roleLabel(msg.sender?.role) : '',
      /**
       * 官方机器人标记（用户 m00136）：落进存档才能让后面所有渲染
       * （`renderArchiveLine`、回顾、摘要素材）都看得到，不必到处传 sender。
       */
      bot: msg.sender?.bot === true,
      text: msg.text || '',
      atMe: Boolean(msg.atMe),
      scene: msg.scene,
      targetId: msg.targetId,
      fullAccess: Boolean(msg.fullAccess),
      attachments: (msg.attachments ?? []).map((a) => ({
        kind: a.kind,
        name: a.name,
        size: a.size,
        url: a.url,
        asrText: a.asrText,
        asrVia: a.asrVia,
        asrNote: a.asrNote,
        contentType: a.contentType,
        // 表情包判定的**接口事实**（faceType=6）；AI 的判断只做补充
        superFace: a.superFace === true,
      })),
      raw: this.config.archive.raw ? msg.raw : null,
    });
    if (rec) msg.archiveId = rec.id;
  }

  /**
   * 把识图结果回写存档（网页上能看到「AI 当时看到的是什么」）。
   *
   * `annotate` 是**浅合并**，所以只补 `ai` 这一个字段；不能连带传 `attachments`，
   * 否则原附件列表会被整个换掉（url/name 就丢了）。
   * `ai` 里按 url 对齐，重复识别同一张图只更新那一条。
   */
  annotateVision(key, archiveId, url, desc, index) {
    if (!this.archive || !archiveId) return;
    try {
      const rec = this.archive.recent(key, 200).find((x) => x.id === archiveId) ?? null;
      const prev = Array.isArray(rec?.ai) ? rec.ai : [];
      /**
       * `kind` 只写**接口事实**，不写视觉模型的猜测。
       *
       * `superFace`（QQ 的 `faceType=6`）才是"这是表情包"的权威判据。
       * 以前直接写 `desc.kind`，于是视觉模型看着像表情的普通照片也被标成
       * 表情，网页上跟着打「表情」标签（原插件 `lib/index.js:3913-3915`
       * 早就把这两件事拆开了，这里又退回老 bug）。
       */
      const att = (rec?.attachments ?? []).find((a) => a?.url === url) ?? null;
      const isSuperFace = att?.superFace === true;
      const row = {
        idx: index,
        url,
        ok: desc?.ok !== false,
        text: desc?.ok ? String(desc.text ?? '') : '',
        kind: isSuperFace ? 'meme' : att ? 'image' : '',
        /** 视觉模型的判断单独放一个字段，别污染接口事实 */
        looksLikeMeme: desc?.ok ? desc.kind === 'meme' : null,
        emotion: Array.isArray(desc?.emotion) ? desc.emotion : [],
        note: desc?.ok ? '' : String(desc?.note ?? ''),
        at: Date.now(),
      };
      const next = prev.filter((x) => x?.url !== url);
      next.push(row);
      this.archive.annotate(key, archiveId, { ai: next });
    } catch (err) {
      this.log(`回写识图结果失败：${err?.message ?? err}`);
    }
  }

  async transcribeVoice(msg) {
    /**
     * 独立版**没有**内置语音识别：`transcribeWithHost()` 是原来给 DSH 宿主
     * 留的钩子，独立版调了只会拿到 null。
     *
     * 旧实现照样 `media.download(a)` 把音频整段下下来，就为了在下一行写
     * "听不了" —— 白下载、白占盘、白拖慢这一轮的批处理。现在直接给结论。
     */
    for (const a of msg.attachments ?? []) {
      if (a.kind !== 'voice') continue;
      if (a.asrText) {
        a.asrVia = 'platform';
        continue;
      }
      a.asrNote = '听不了（独立版没有内置语音识别，只能靠平台转写），别猜内容';
    }
  }

  // -------------------------------------------------------------- 攒批

  pushCold(key, msg) {
    let list = this.cold.get(key);
    if (!list) {
      list = [];
      this.cold.set(key, list);
    }
    list.push(msg);
    if (list.length > 60) list.splice(0, list.length - 60);
  }

  delayFor(msg) {
    const t = this.config.timing;
    if (msg.scene === 'c2c') return Math.max(0, Number(t.c2cDelaySec) || 0) * 1000;
    if (msg.atMe) return Math.max(0, Number(t.mentionDelaySec) || 0) * 1000;
    return Math.max(0, Number(t.groupDelaySec) || 0) * 1000;
  }

  scheduleTurn(key, msg, decision, extra = []) {
    let st = this.pending.get(key);
    if (!st) {
      st = { msgs: [], firstAt: Date.now(), timer: null, decision };
      this.pending.set(key, st);
    }
    st.msgs.push(msg);
    st.decision = decision;
    /**
     * `extra`：同批一起交给模型的其它消息（冷群巡检一次攒了十几条时用）。
     * 只传最后一条的话，同批的纯文本消息再也进不了批次——`lastFlushAt` 一推，
     * 它们就永远满足不了 `ts > since`，等于永久丢消息。
     */
    for (const m of extra) {
      if (st.msgs.some((x) => x.msgId === m.msgId)) continue;
      st.msgs.push(m);
    }

    // 冷缓冲里带附件的最近几条一起带上（纯文本不补：快照里已经有了）
    const coldList = this.cold.get(key) ?? [];
    const since = this.lastFlushAt.get(key) ?? 0;
    const attach = coldList.filter((m) => (m.ts ?? 0) > since && (m.attachments?.length ?? 0) > 0).slice(-6);
    if (attach.length) {
      const borrowed = new Set();
      for (const m of attach) {
        if (st.msgs.some((x) => x.msgId === m.msgId)) continue;
        st.msgs.push(m);
        borrowed.add(String(m.msgId ?? ''));
      }
      /**
       * 借走的必须从冷缓冲里删掉。
       *
       * 不删的话这条带附件的老消息会在冷缓冲里继续躺着，下一轮巡检又把它当"新消息"
       * 交给模型一次——同一张图被描述两遍，记忆里也重复。
       */
      if (borrowed.size) this.cold.set(key, coldList.filter((m) => !borrowed.has(String(m.msgId ?? ''))));
    }

    st.msgs.sort((a, b) => (a.ts || 0) - (b.ts || 0) || String(a.msgId).localeCompare(String(b.msgId)));

    const delay = this.delayFor(msg);
    const cap = Math.max(delay, (Number(this.config.timing.maxWaitSec) || 30) * 1000);
    const wait = Math.max(0, Math.min(delay, cap - (Date.now() - st.firstAt)));
    if (st.timer) clearTimeout(st.timer);
    st.timer = setTimeout(() => {
      void this.flushTurn(key);
    }, wait);
    st.timer.unref?.();
  }

  /**
   * 会话满了、准备转轮时，决定这次要不要先压摘要。
   *
   * 用户 m06616（2026-12-11）：**距上次摘要不满 `summary.sealMinMessages`
   * 条（默认 60）就不压**。理由：转轮后会用【我记得的事】把上一会话的消息
   * 回顾给模型，60 条以内回顾装得下，不压也不会丢内容；而且这种小轮转很勤，
   * 每次都逼一次摘要反而又慢又费钱。
   *
   * 「不摘要就不清计数」：只有**真的发起了**这次摘要才 `resetCount`；
   * 跳过时计数原样保留（下一轮接着数，攒到 60 条再压）。
   * `summary.sealBeforeRotate=false` 同理：不压、也不清计数。
   *
   * 统计口径用**摘要游标**（上次真正压到哪条），不用 `countFrom`：
   * `countFrom` 可能被手动换会话清过，但回顾要装的是游标之后的全部消息。
   *
   * 不 await 摘要（网络调用，别把用户消息卡住）；转轮本身同步完成。
   *
   * @param {string} key 会话 key
   * @returns {{sealed:boolean, pending:number, enabled:boolean}} sealed=这次真的发起了摘要
   */
  maybeSealBeforeRotate(key) {
    const c = this.config;
    const raw = c.summary?.sealMinMessages;
    const rawNum = Number(raw);
    /** 留空 / 非数字 / 负数 / 无穷 → 60（和 normalize 同口径）；0 = 每次都压。 */
    const min =
      raw === '' || raw === undefined || raw === null || !Number.isFinite(rawNum) || rawNum < 0
        ? 60
        : Math.min(2000, Math.round(rawNum));
    const enabled = Boolean(this.summaries?.enabled && c.summary?.sealBeforeRotate !== false);
    let pending = 0;
    /**
     * 极端情况兜底：存档读失败 / `cursorOf` 抛错时按 0 条处理（= 不压摘要），
     * 不能因为"数不清有多少条"把整个转轮卡死——转轮本身必须照常发生。
     */
    if (enabled && min > 0 && this.archive) {
      try {
        const since = Math.max(
          Number(this.summaries?.cursorOf?.(key)) || 0,
          parseClock(c.summary?.skipBefore),
        );
        pending = (this.archive.since(key, { sinceTs: since, limit: min }) ?? []).length;
      } catch (err) {
        pending = 0;
        this.log(`[${key}] 转轮前统计消息失败（按 0 条处理，不压摘要）：${err?.message ?? err}`);
      }
    }
    const sealed = enabled && (min === 0 || pending >= min);
    if (sealed) {
      /**
       * `runSummary` 正常是 async，但测试桩/插件可能同步抛错；同步抛错如果
       * 不兜住，会直接跳过下面的 rotate（用户消息卡在队列里）。
       */
      try {
        const job = this.runSummary(key, { reason: '轮转前', force: true });
        /**
         * 只有摘要**真的成功**才清计数（审查 2026-12-11 P1-2）。
         *
         * 以前是"一发起就 resetCount"：模型超时/余额不足时游标没推进（消息还在），
         * 计数却归零了——之后每 60 条才再试一次，失败时可以连续几次都压不动，
         * 而设置页看起来"刚压过"。失败就保留计数，下一轮接着攒、接着重试。
         */
        void Promise.resolve(job)
          .then((r) => {
            if (r && r.ok !== false) {
              try {
                this.summaries?.resetCount?.(key, { ts: Date.now(), turns: this.turnCounts[key] ?? 0 });
              } catch (err) {
                this.log(`[${key}] 清空摘要计数失败（不影响转轮）：${err?.message ?? err}`);
              }
            } else {
              this.log(`[${key}] 轮转前摘要未成功（计数保留，下次重试）：${r?.note ?? '未知原因'}`);
            }
          })
          .catch((err) => {
            this.log(`轮转前摘要失败（不影响轮转，计数保留）：${err?.message ?? err}`);
          });
      } catch (err) {
        this.log(`轮转前摘要失败（不影响轮转，计数保留）：${err?.message ?? err}`);
      }
    } else if (enabled) {
      this.log(
        `[${key}] 距上次摘要只有 ${pending} 条（不足 ${min}），轮转前不压，计数保留`,
      );
    }
    this.sessions.rotate(key);
    return { sealed, pending, enabled };
  }

  async flushTurn(key) {
    const st = this.pending.get(key);
    if (!st) return;
    this.pending.delete(key);
    if (st.timer) clearTimeout(st.timer);
    if (!st.msgs.length) return;

    /**
     * 本群被关了聊天：这一批直接丢掉（不进模型、不进冷缓冲）。
     *
     * 走到这里的情况是"排上队之后才被关"——`onMessage` 里已经拦过一次，
     * 但一个回合可能在关之前就排好了。消息本身早就在存档里，丢掉的只是
     * "要不要交给模型"这一步，所以不需要补偿。
     */
    if (this.isMuted(key)) {
      this.log(`[${key}] 本群聊天已关闭，丢弃排队中的 ${st.msgs.length} 条（存档仍在）`);
      return;
    }

    // 冷缓冲里 30 秒内的并进本批（更老的留给巡检）
    const fresh = Math.max(0, Number(this.config.timing.coldFreshSec) || 30) * 1000;
    const coldList = this.cold.get(key) ?? [];
    const now = Date.now();
    for (const m of coldList) {
      if (now - (m.ts ?? 0) > fresh) continue;
      if (st.msgs.some((x) => x.msgId === m.msgId)) continue;
      st.msgs.push(m);
    }
    this.cold.set(
      key,
      coldList.filter((m) => now - (m.ts ?? 0) > fresh),
    );
    st.msgs.sort((a, b) => (a.ts || 0) - (b.ts || 0) || String(a.msgId).localeCompare(String(b.msgId)));
    this.lastFlushAt.set(key, now);

    const last = st.msgs.at(-1);
    const turnId = `t${now.toString(36)}`;
    const buf = this.bufferFor(key);

    /**
     * 会话轮转：用户消息到上限就换一条新的。
     *
     * 不轮转的话 `session.maxMessages` 形同虚设，messages 会一路涨到几十万 token，
     * 每次都全量重发——既贵又慢，而且早晚撞模型的上下文上限。
     * 轮转后新会话 `opened=false`，下一轮自动补上【我记得的事】（回顾 + 记过的结论），
     * 回顾为空时再用【开局快照】兜底；长期摘要本来就在 system[1] 里，每轮都在。
     */
    const before = this.sessions.get(key);
    if (before && this.sessions.needsRotate(before) && !before.busy) {
      // 压不压摘要、清不清计数，见 maybeSealBeforeRotate 的注释（用户 m06616）。
      this.maybeSealBeforeRotate(key);
    }
    const session = this.sessions.ensure({ key, scene: last.scene, targetId: last.targetId });

    // 回合进行中就把这批挂到会话的插话队列上，由正在跑的那一轮取走
    if (session.busy) {
      session.steerQueue ??= [];
      const already = new Set(session.steerQueue.map((m) => String(m.msgId ?? '')));
      for (const m of st.msgs) {
        if (already.has(String(m.msgId ?? ''))) continue;
        session.steerQueue.push(m);
      }
      this.tracer.note({ turnId, text: `插话：${st.msgs.length} 条挂到正在跑的回合上（steer=${this.config.steer !== false}）` });
      /**
       * 只有真会并进当前回合的，才算"已交给模型"。
       *
       * `steer=false` 时这批会在本轮结束后另起一轮，现在标 handled 会让网页上的
       * 「已交给模型」提前涨，模型没跑成时也不会被反标回去。
       */
      if (this.config.steer !== false) {
        for (const m of st.msgs) this.markArchive(m, key, { handled: true, turn: turnId });
      }
      return;
    }

    // 到这里才真的开始一轮：`currentTurn` 代表"正在跑的那个回合"，
    // 上面插话分支不能覆盖它（否则正在跑的那轮的 id 会被一个不存在回合顶掉）
    this.currentTurn.set(key, turnId);
    session.busy = true;
    try {
      // 这批消息真的要交给模型了：先标 handled，网页上才看得出"已交给模型"。
      // 模型没跑成时 runTurn 的 catch 会反标成 false。
      for (const m of st.msgs) this.markArchive(m, key, { handled: true, turn: turnId });
      await this.prepareBatchMedia(key, st.msgs);
      await this.runTurn({ key, msgs: st.msgs, msg: last, turnId, buf, session, decision: st.decision });
    } catch (err) {
      // runTurn 内部已经记了日志与追踪，这里只兜住，别让异常冒成 unhandledRejection
      this.log(`回合异常：${err?.message ?? err}`);
    } finally {
      session.busy = false;
      this.currentTurn.delete(key);
      // 本轮没收完的插话（比如模型直接收尾、或 steer=false）另起一轮，绝不丢
      const left = session.steerQueue?.splice(0) ?? [];
      if (left.length) this.requeue(key, left, null);
    }
  }

  /**
   * 把消息放回 pending，等 `flushTurn` 再处理。
   *
   * 用在"这轮跑不成但消息不能丢"的场合（插话残留、steer=false 的合并）。
   * 不直接调用 `flushTurn`：那时 `busy` 可能还没复位，会撞成并发。
   */
  requeue(key, msgs, decision) {
    if (!msgs?.length) return;
    let st = this.pending.get(key);
    if (!st) {
      st = { msgs: [], firstAt: Date.now(), timer: null, decision };
      this.pending.set(key, st);
    }
    const have = new Set(st.msgs.map((m) => String(m.msgId ?? '')));
    for (const m of msgs) {
      if (have.has(String(m.msgId ?? ''))) continue;
      have.add(String(m.msgId ?? ''));
      st.msgs.push(m);
    }
    if (decision && !st.decision) st.decision = decision;
    st.msgs.sort((a, b) => (a.ts || 0) - (b.ts || 0) || String(a.msgId).localeCompare(String(b.msgId)));
    if (st.timer) clearTimeout(st.timer);
    st.timer = setTimeout(() => {
      void this.flushTurn(key);
    }, 200);
    st.timer.unref?.();
  }

  /**
   * 取走会话上排队的插话，拼成一条 user 消息。
   *
   * `steer=false` 时**不取**：那表示"别打断正在跑的这一轮"，
   * 消息会在本轮结束后由 `requeue` 另起一轮处理。
   */
  drainSteer(session, { key, turnId }) {
    if (this.config.steer === false) return '';
    const q = session.steerQueue;
    if (!q?.length) return '';
    const msgs = q.splice(0);
    const lines = [];
    for (const m of msgs) {
      lines.push(
        formatLine(m, {
          selfOpenid: this.selfOpenid,
          botName: this.selfName || this.config.botName,
          memory: this.memory,
        }),
      );
    }
    this.tracer.note({ turnId, text: `插话：${msgs.length} 条已并入本次调用` });
    for (const m of msgs) this.markArchive(m, key, { handled: true, turn: turnId });
    return `【插话】这几条是在你上一步思考时刚刚发出来的，一起看了再决定怎么回：\n${lines.join('\n')}`;
  }

  /**
   * 把这一批里的图先下载 + 识了，再交给模型。
   *
   * 不做这一步的话，`resolveImagesFor` 拿到的是「还没下载」的附件，
   * 只能给模型一句"还在识别中"，而下一轮那条消息已经不在批次里了——
   * 图就永远补不上。这里最多等 `model.vision.waitBeforeTurnMs`（默认 10 秒），
   * 超时的仍然走"下一轮补上"的老路。
   */
  async prepareBatchMedia(key, msgs) {
    const c = this.config;
    if (c.model.vision.mode === 'off' || !this.media) return;
    const wantVideo = c.model.vision.anim?.enabled !== false && c.model.vision.anim?.video !== false;
    const pending = [];
    for (const m of msgs) {
      /**
       * 视频也要进这条管线。
       *
       * 视频本身送不进视觉模型，但它能被抽帧拼成一张图——拼出来就是普通图片。
       * 只在 `vision.anim.video` 开着时才排队，否则白下载几十 MB 再报"看不了"。
       */
      const media = (m.attachments ?? []).filter((a) => a.kind === 'image' || (wantVideo && a.kind === 'video'));
      if (!media.length) continue;
      if (this.pendingImages.get(`${key}:${m.msgId}`)) continue;
      pending.push(this.preAnalyze(key, m));
    }
    if (!pending.length) return;
    const waitMs = Math.max(0, Number(c.model.vision.waitBeforeTurnMs) || 0);
    if (waitMs <= 0) {
      void Promise.allSettled(pending);
      return;
    }
    await Promise.race([Promise.allSettled(pending), sleep(waitMs)]);
  }

  bufferFor(key) {
    let b = this.buffers.get(key);
    if (!b) {
      b = new ReplyBuffer();
      this.buffers.set(key, b);
    }
    return b;
  }

  // -------------------------------------------------------------- 一轮

  /**
   * 带「首步强制调工具」的 chat 调用。
   *
   * `toolChoice='required'` 并不是每个上游都认，实测过的拒绝方式：
   *  · 本机 chan 网关（所有路由）：400 `only tool_choice auto and none are supported`
   *  · DeepSeek 官方思考模式：400（思考模式下不支持 required）
   *
   * 所以这里是「先试硬的，被拒就退软的」：
   *  1. 带 required 发一次，成功就结束（第一步确实调了工具）；
   *  2. 被拒 → 记住这个 baseUrl|model 组合不支持，**原样重发一次 auto**，
   *     这一轮照常跑完；之后这个组合不再白发 required。
   *
   * 重发是安全的：带 required 的请求在网关侧就已经 400 了，模型根本没跑，
   * 不会出现「同一句话被模型回了两遍」。
   */
  async #chatWithForceTool({ config: c, session, tools, key, turnId, step, toolChoice }) {
    const base = {
      baseUrl: c.model.baseUrl,
      apiKey: c.model.apiKey,
      model: c.model.model,
      messages: session.toMessages(),
      tools,
      temperature: c.model.temperature,
      maxTokens: c.model.maxTokens,
      timeoutMs: c.model.timeoutMs,
      stream: c.model.stream,
      thinking: c.model.thinking,
      extraHeaders: c.model.extraHeaders,
      extraBody: c.model.extraBody,
      trace: this.tracer,
      traceKind: 'chat',
      traceKey: key,
      turnId,
      label: `第 ${session.turnCount + 1} 轮 · 第 ${step + 1} 次`,
      onDelta: () => {},
    };

    if (!toolChoice) return chat(base);

    const label = base.label;
    let firstErr = null;
    try {
      return await chat({ ...base, toolChoice });
    } catch (err) {
      if (!isToolChoiceUnsupported(err)) throw err;
      firstErr = err;
    }

    /**
     * 上游不认 required。记住这个组合，以后不再白发一次注定失败的请求。
     */
    const sig = `${c.model.baseUrl}|${c.model.model}`;
    this.forceToolUnsupported.add(sig);
    this.log(
      `[${key}] 这个模型不接受 tool_choice=required（${firstErr?.message ?? firstErr}）。` +
        `首步强制调工具对它无效，本轮改用 prompt 兜底，后续也不再尝试（${sig}）。`,
    );

    return chat({ ...base, label: `${label}（降级 auto）` });
  }

  async runTurn({ key, msgs, msg, turnId, buf, session, decision }) {
    const c = this.config;
    const traceTurn = this.tracer.beginTurn({
      key,
      turnId,
      inbound: msgs.map((m) => ({ msgId: m.msgId, who: m.sender?.nickname, text: m.text })),
      reason: decision?.reason ?? '',
      scene: msg.scene,
    });

    buf.clear();
    this.sessions.stats.turns = (this.sessions.stats.turns ?? 0) + 1;
    // 定时提醒叫醒的轮次：投递时把回复标成「唤醒消息」
    if (msgs.some((m) => m.reminder === 'wake')) this.wakeTurnIds.add(traceTurn);

    // system[0] 永不改变；system[1] 变了才替换（替换点会让缓存从那里断开，所以只在必要时做）
    /**
     * 插件追加的提示词拼在**静态段末尾**。为什么不塞进 system[1]：
     * system[1] 每轮都重算，插件说明跟着一起变会让缓存从头断开；插件说明
     * 只在加载/改配置时变，放静态段才是"加载时付一次、之后一直命中"。
     */
    const pluginPrompt = this.plugins?.promptText({ config: c, engine: this }) ?? '';
    const staticPrompt = [buildSystemStatic(c), pluginPrompt].filter(Boolean).join('\n\n');
    session.setSystem(0, staticPrompt);
    /**
     * system[1] 整段冻结（用户 m03632）。
     *
     * 它是请求里唯一的缓存断点：摘要封卷、旧卷并进纪要、表情库增删，任何一样
     * 都会把它改掉，而它**后面**的历史消息和 tools 会全部按未命中价重算。
     * 冻结后只在会话开头写一次，中途不管底层数据怎么变都不重发；会话轮转
     * （换会话 / 静音后恢复）拿到的是新 Session 对象，自然换成新的一份。
     *
     * 代价：本会话内看不到新摘要 —— 但历史里有完整对话，细节还能 qq_lookup，
     * 默认配置下会话（100 条）通常比摘要（180 条 / 60 轮）先轮转。
     * 设置里能关（`session.freezeContext=false`），关掉就回到"变了才替换"。
     */
    const freezeCtx = c.session?.freezeContext !== false;
    if (!freezeCtx || !session.system[1]) {
      const ctxText = buildSystemContext({
        key,
        scene: msg.scene,
        botName: this.selfName || c.botName,
        summaries: this.summaries,
        memes: this.memes,
        config: c,
        memory: this.memory,
        groupOpenid: msg.scene === 'group' ? msg.targetId : '',
      });
      session.setSystem(1, ctxText);
      session.ctxBuiltAt = Date.now();
    }

    const prompt = buildTurnPrompt({
      key,
      msgs,
      msg,
      session,
      config: c,
      memory: this.memory,
      archive: this.archive,
      transcripts: this.transcripts,
      summaries: this.summaries,
      selfOpenid: this.selfOpenid,
      botName: this.selfName || c.botName,
      sendFailure: this.takeSendFailure(key),
      lastSilent: this.takeLastSilent(key),
      // 冷缓冲里待交的消息要排除出首轮快照，否则下一轮巡检会把同一句再交一次
      cold: this.cold.get(key) ?? [],
      log: (m) => this.log(m),
      vision: {
        takePending: (k, exclude) => this.takePendingVision(k, exclude),
        resolveFor: (k, m) => this.resolveImagesFor(k, m),
        /**
         * 附件 URL → 媒体文件名前缀（图片编号）。
         *
         * 老存档只存了 QQ 的原始附件名（`1C245942…jpg`）和 URL，
         * 没有媒体文件名（按内容哈希存的 `31b2b9cd…png`）。
         * 只要那张图曾经下载过，`MediaStore.byUrl` 里就有 URL → 本地路径的映射，
         * 于是能把它反查出来，让老消息在【我记得的事】里也带上可用的编号。
         */
        mediaStemOf: (url) => {
          try {
            return this.media?.stemByUrl?.({ url }) ?? '';
          } catch {
            return '';
          }
        },
      },
    });

    // —— 多模态直连模式：把本轮新图塞进 user 消息 ——
    const userContent = this.attachDirectImages(prompt, msgs);

    // 记下本轮图片编号 → 来源，供 qq_reply{images:["<编号>"]} 解析
    // （编号是文件名前缀，跨轮也能靠媒体目录找回来，见 mediaFileByStem）
    const imgMap = new Map();
    for (const b of prompt.mediaBlocks ?? []) {
      if (!b.imgId) continue;
      const src = b.localPath || b.att?.url || '';
      if (src) imgMap.set(b.imgId, src);
    }
    this.turnImages.set(turnId, imgMap);
    if (this.turnImages.size > 50) this.turnImages.delete(this.turnImages.keys().next().value);

    session.push({ role: 'user', content: userContent });

    /**
     * 插件注册的工具接在主程序工具后面，并且**按插件 id 稳定排序**（见
     * `plugins.mjs` 的 `tools()`）。顺序一变，等于整个 tools 数组换了，
     * 前缀缓存从第一个 token 起全部失效。
     */
    const tools = [...buildTools(c), ...this.plugins.tools()];

    let finalText = '';
    let delivered = false;
    /**
     * 第一步是不是必须调工具。
     *
     * 只在「被 @ / 私聊」这种**点名要它说话**的轮次里强制；群里没人叫它的轮次
     * 保持原样，模型可以完全不调工具（那就是正常沉默）。
     *
     * `qq_reply` 的 `silent:true` 是配套出口：被强制调工具但它判断这时候不该说话，
     * 调一次带 silent 的空调用即可，不会往群里发东西。
     *
     * 判「被 @ 」要看**整批消息**，不能只看 `msg`（本批最后一条）：
     * 用户 m12259 实测「先 @ 我，再连发 1/2/3/4/5/6」时，最后一条不带 @，
     * 于是这里判成"没被点名"，`tool_choice` 和提示词里的那行提醒双双失效。
     */
    /**
     * 这一轮是不是「有人点名要它说话」（@ 了它，或者私聊）。
     *
     * 单独提出来是因为它有两个用处：决定 `tool_choice`，以及**兜底**——
     * 模型把话写在正文里、一次 `qq_reply` 都没调时，把正文当回复发掉。
     */
    const pointed = msg.scene === 'c2c' || msgs.some((m) => m.atMe === true);

    let toolChoice = '';
    if (c.model.forceToolFirst && pointed) {
      const sig = `${c.model.baseUrl}|${c.model.model}`;
      if (!this.forceToolUnsupported.has(sig)) toolChoice = 'required';
    }

    try {
      /**
       * 本轮有没有调用过 `qq_reply`（不管发没发出去）。
       *
       * 下面「正文兜底」必须知道这件事：模型调了 `qq_reply{silent:true}`
       * 说明它是**故意**不说话，这时它收尾写在正文里的「好。」只是旁白，
       * 发出去就是把它明确的沉默推翻掉（`tools/force-tool-engine.mjs` 抓到的）。
       */
      let calledReply = false;
      for (let step = 0; step < Math.max(1, Number(c.model.maxSteps) || 6); step += 1) {
        // 上一步思考期间又有人说话：并进这次调用，别等到下一轮才发现
        const steer = this.drainSteer(session, { key, turnId });
        if (steer) session.push({ role: 'user', content: steer });

        const r = await this.#chatWithForceTool({
          config: c,
          session,
          tools,
          key,
          turnId,
          step,
          toolChoice: step === 0 ? toolChoice : '',
        });

        finalText = r.text || finalText;
        if (r.text) this.tracer.note({ turnId, text: `模型说：${inlineText(r.text, { max: 200 })}` });

        if (!r.toolCalls?.length) {
          session.push({ role: 'assistant', content: r.text || '' });
          break;
        }

        session.pushAssistantToolCalls({ content: r.text || '', toolCalls: r.toolCalls });

        /**
         * `qq_see` 的图走这里。
         *
         * 工具的返回值只能是**字符串**（`pushToolResult` 的 content 是 text），
         * 所以图片没法当工具结果回给模型。做法是：执行器把"要看哪张图"塞进
         * `seeQueue`，这里在**工具结果之后**另插一条临时 user 消息，里面是多模态
         * 数组（text + image_url）。顺序不能反 —— OpenAI 要求 `tool` 消息紧跟在
         * `tool_calls` 后面，中间夹一条 user 会被判 400。
         *
         * 这条消息记在 `session.ephemeral` 里，本轮 `finally` 会摘掉：
         * 图只在这一轮有效，下一轮请求里不再携带（省 token、省流量）。
         */
        const seeQueue = [];
        /**
         * 本轮是否已经有工具明确表示「到此为止」：
         * `qq_reply{silent:true}`（什么都不发）和 `qq_reply{endTurn:true}`
         * （发成功之后收尾，用户 m06298 要求）。
         *
         * 用户 m12259：模型选了沉默，这一轮就结束了 —— 没必要再请求一次、
         * 只为让它回一句「（保持沉默）」。省下来的是一整次请求的 token。
         * 见 `executor.mjs` 的 `replyTool` 与下面的 `stopTurn` 传参。
         */
        let stopTurn = false;
        let stopWhy = 'silent';
        /**
         * **并行执行这一步的工具调用**（用户 m04394 要求）。
         *
         * 模型一次回复里可以带多个 `tool_calls`。以前这里一个接一个 `await`，
         * 三个互不相干的活（比如说查天气 + 翻网页 + 读文件）会串成三倍的时间；
         * 现在把互不相干的放一起跑，结果全部回齐再进下一步请求。
         *
         * 为什么**发送类工具仍然串行**（`qq_reply`、以及插件注册时标了
         * `serial:true` 的工具）：它们改的是同一个东西——被动回复池的
         * `msg_id/msg_seq`、消息队列的顺序、QQ 的投递节奏。并行发会让
         * 「先说的话后到」、msg_seq 撞车（40054005）、甚至整条失败。
         * 所以按两条车道跑：发送车道排队走，其余车道全速并行。
         */
        const toolCtx = {
          config: c,
          key,
          msg,
          turnId,
          buf,
          engine: this,
          memory: this.memory,
          archive: this.archive,
          summaries: this.summaries,
          reminders: this.reminders,
          memes: this.memes,
          visionCache: this.visionCache,
          api: this.api,
          trace: this.tracer,
          log: this.log,
          cwd: this.dirConfig.root,
          allowedRoots: [this.dirConfig.root, this.dirConfig.media, this.dirConfig.workspace],
          workspace: this.dirConfig.workspace,
          seeQueue,
          /** 本步（这次工具调用批）的发送回执累计，由 executor 每次 flushReply 后累加 */
          stepReplySent: 0,
          stepReplyFailed: 0,
          stepReplyRetried: 0,
          stopTurn: (why) => {
            stopTurn = true;
            stopWhy = why ?? 'silent';
          },
          turnImgIds: () => [...(this.turnImages.get(turnId)?.keys() ?? [])],
          /**
           * **最近几轮**出现过的图片编号（不只是本轮）。
           *
           * `qq_see` 找不到图时要把能用的编号直接喂给模型 —— 只给本轮的话，
           * "看一下刚才那张图"这种（图在上一轮）就还是没得用。
           * 进程内 `turnImages` 保留最近 50 轮，倒序取，最新的在前。
           */
          recentImgIds: () => {
            const out = [];
            const seen = new Set();
            const turns = [...this.turnImages.keys()].reverse();
            for (const t of turns) {
              const m = this.turnImages.get(t);
              if (!m) continue;
              for (const id of [...m.keys()].reverse()) {
                if (seen.has(id)) continue;
                seen.add(id);
                out.push(id);
                if (out.length >= 8) return out;
              }
            }
            return out;
          },
          botName: this.selfName || c.botName,
          resolveImage: (raw) => this.resolveImageRef(key, raw, turnId),
          /**
           * 「调用即发」的出口：工具把消息塞进 `buf` 之后立刻调它。
           *
           * 没提供时（单测、经典模式）执行器会退回旧的"排队、轮末发"文案，
           * 所以这里保留可选，不是所有调用点都有引擎。
           */
          flushReply: () => this.flushReply(key, msg, turnId),
          /**
           * 插件：工具执行器把「不认识的名字」交给它（见 `executor.mjs` 的
           * default 分支）。不传的话插件工具名会被当成"没有这个工具"。
           */
          plugins: this.plugins,
          sender: this.sender,
          /**
           * 工具"直接发送"之后的记账钩子（语音插件调它）。
           *
           * 不传也不会报错：插件里用 `ctx.recordOutbound?.({...})`，
           * 单测/无引擎时就是"不记"，发送本身照常。
           */
          recordOutbound: (info) => this.recordToolSend(key, msg, turnId, info),
        };

        const results = await runToolCalls(r.toolCalls, {
          isSerial: (call) =>
            call.name === 'qq_reply' || this.plugins?.tool?.(call.name)?.serial === true,
          run: async (call) => {
            if (call.name === 'qq_reply') calledReply = true;
            return runTool(call.name, call.args, toolCtx);
          },
        });
        // 结果按**模型给的原顺序**补回去：tool_call 的 id 对得上，但顺序乱了模型读着别扭
        for (const call of r.toolCalls) {
          session.pushToolResult({ toolCallId: call.id, name: call.name, content: results.get(call.id) ?? '' });
        }

        if (seeQueue.length) {
          const parts = [{ type: 'text', text: '（下面是你用 qq_see 要看的图。看完把里面的关键信息记下来，下一轮这些图不会再发给你。）' }];
          for (const s of seeQueue) {
            /**
             * 模型点名要看动图/视频：这里换成抽帧拼图再挂上去。
             *
             * 直接挂原文件的话，视觉模型只会看到 GIF 的第一帧、视频干脆不认，
             * 模型会以为"这个动图就是一张静止的图"，然后照着第一帧瞎描述。
             */
            let target = s.localPath;
            const kind = animKindOfFile(s.localPath);
            if (kind) {
              const a = c.model.vision.anim ?? {};
              if (a.enabled !== false && (kind !== 'video' || a.video !== false)) {
                try {
                  const sheet = await buildAnimSheet(s.localPath, {
                    cacheDir: path.join(this.dirConfig.vision, 'sheets'),
                    cellPx: a.cellPx,
                    maxSheetPx: a.maxSheetPx,
                    maxFrames: a.maxFrames,
                    minFrames: a.minFrames,
                    intervalSec: a.intervalSec,
                    maxMB: Number(a.maxMB) || 30,
                    ffmpeg: a.ffmpeg,
                    video: a.video !== false,
                    log: this.log,
                  });
                  if (sheet?.ok && sheet.path) {
                    target = sheet.path;
                    parts.push({ type: 'text', text: sheetNote(sheet) });
                  } else if (sheet && !sheet.ok && !sheet.single) {
                    parts.push({
                      type: 'text',
                      text: `（${path.basename(s.localPath)} 是${kind === 'video' ? '视频' : '动图'}，但抽帧失败：${sheet.note}。下面只能给你第一帧，别当成全部。）`,
                    });
                  }
                } catch (err) {
                  this.log(`看图抽帧失败 ${s.localPath}：${err?.message ?? err}`);
                }
              }
            }
            try {
              parts.push(imagePartSafe(target, c.model.vision.maxBytes));
            } catch (err) {
              this.log(`看图失败 ${target}：${err?.message ?? err}`);
            }
          }
          if (parts.length > 1) session.pushEphemeral({ role: 'user', content: parts });
        }

        /**
         * 有工具喊了「到此为止」→ 立刻结束本轮。
         *
         * `silent`：沉默就是最终态度，不需要再问模型一次「你还有什么要说」
         * 再来收那句「（保持沉默）」。`endTurn`：话已经发出去了，同样没有再问一次的
         * 必要（用户 m06298）。工具结果已经进历史了，下一轮自然接上。
         * 注意这一步必须在 `pushToolResult` 之后 —— 工具结果要留在会话里，
         * 否则下一轮模型看不到自己上一轮为什么没说话。
         */
        if (stopTurn) {
          this.log(`[${key}] 工具要求结束本轮（${stopWhy === 'endTurn' ? 'qq_reply{endTurn}' : 'silent'}），不再请求下一步`);
          break;
        }

        /**
         * 发完即收尾（用户 m06036，后台 `model.stopAfterSend`，默认关）。
         *
         * 只在**这一步只调了 qq_reply**、真的发出去了、且没有失败/重试时才收尾：
         * 模型可能先发「我去查一下」再去搜，或者一条消息分两次发；有别的工具
         * 或发送失败/重试（比如 msg_seq 撞车后重发）都不算"说完了"。
         * 收尾只省掉"发完再问模型一句『还有吗』"的这次请求，不动历史与兜底。
         */
        if (c.model.stopAfterSend && r.toolCalls.every((call) => call.name === 'qq_reply')) {
          /**
           * 用**本步**回执判断，不看整轮累计：上一轮流下的自动重试可能在这一步
           * 才成功，累计差会把"没发新内容"误判成"刚发完"（审查 P2-4）。
           */
          if (
            Number(toolCtx.stepReplySent) > 0
            && !Number(toolCtx.stepReplyFailed)
            && !Number(toolCtx.stepReplyRetried)
          ) {
            this.log(`[${key}] 发完即收尾（stopAfterSend）：本步只调了 qq_reply 且已发出`);
            break;
          }
        }
      }

      session.turnCount += 1;
      this.noteTurn(key);

      /**
       * 兜底：被 @ / 私聊，模型却一条都没发，正文里却写着话。
       *
       * 用户反复撞到这个（m11520「回复1」、m13044「还是模不调用工具回复只发正文」）：
       * `tool_choice:'required'` 只保证"调了至少一个工具"，模型完全可以调个
       * `qq_channel_status` 查点东西，然后把真正的回答写在 `content` 里收尾——
       * 工具确实调了，群里一条都没收到，而界面上看着像说了话。
       *
       * 这里在**投递之前**补一刀：这一轮队列是空的、一次 `qq_reply` 都没调、
       * 模型最后一段正文不是空的，而且这段正文不是那种「（保持沉默）」的旁白，
       * 就把它当成回复发出去。
       *
       * 判据故意保守——只在"被点名"的轮次做，群里没人叫它的轮次不猜；
       * 而且**模型自己调过 `qq_reply` 的一律不兜底**：它调过 `silent:true`
       * 或调过但发送失败，都是它已经表过态了，再把收尾的「好。」发出去
       * 等于替它反悔（`tools/force-tool-engine.mjs` 的 silent 用例抓到的）。
       *
       * 为什么按行为兜底而不是继续加提示词：提示词已经写了三处（systemHint /
       * turnHint / 每条消息的提醒），模型该看都看得到；真正的问题是"它写了正文
       * 以为就算说了"，那就把它的默认假设改成真的会发，比再写一遍管用。
       */
      if (pointed && !calledReply && !buf.size && !(this.turnSends.get(String(turnId ?? ''))?.sent > 0)) {
        const draft = String(finalText ?? '').trim();
        if (draft && isRealDraft(draft)) {
          buf.push({ kind: 'text', text: draft, markdown: false, split: true, origin: 'draft' });
          this.log(`[${key}] 模型把回复写在正文里了（没调 qq_reply），按回复发出去：${inlineText(draft, { max: 60 })}`);
        }
      }

      // —— 投递 ——
      const sent = await this.deliver(key, { scene: msg.scene, targetId: msg.targetId }, turnId);
      /**
       * 把工具里已经发出去的也并进来。
       *
       * `qq_reply` 现在是调用即发，轮末队列通常是空的；只看这一次
       * `deliver()` 的返回值，会把"这一轮明明说了话"误判成沉默
       * （进而触发退避、写记忆时也不带回复）。
       */
      const sentEarly = this.turnSends.get(String(turnId ?? ''));
      if (sentEarly) {
        sent.sent += sentEarly.sent;
        sent.failed += sentEarly.failed;
        sent.duplicate += sentEarly.duplicate;
        sent.retried += sentEarly.retried;
      }
      /**
       * 说没说话，不能只看 `sent > 0`。
       *
       * 四种结果要分开算（跟原插件 `lib/index.js:2464-2479` 一致）：
       *  · `failed > 0`    发送真的失败了 → **不算沉默**，否则失败三次就把机器人退避掉
       *  · `retried > 0`   还在自动重试 → 既不算说过也不算沉默
       *  · `duplicate > 0` 只说了和上一条一样的话 → 确实说过了，**不算沉默**
       *  · `sent === 0`    一条都没发 → 这才是沉默
       */
      if (sent.failed > 0) {
        this.log(`[${key}] 发送失败 ${sent.failed} 条（不算沉默，不触发退避）`);
      } else if (sent.retried > 0) {
        this.log(`[${key}] ${sent.retried} 条进入自动重试（不算沉默）`);
      } else if (sent.duplicate > 0) {
        delivered = true;
        this.stats.spoke = (this.stats.spoke ?? 0) + 1;
        this.log(`[${key}] 这一轮只有重复内容（${sent.duplicate} 条被判与上一条相同），不算沉默`);
      } else if (!sent.sent) {
        this.stats.silent = (this.stats.silent ?? 0) + 1;
        this.policy.noteSilent(key);
        this.log(`[${key}] 这一轮没有说话（队列 ${buf.size} 条｜已交付 ${buf.delivered}）`);
        /**
         * 记下来，下一轮开头提醒模型。
         *
         * 用户 m12223 要求压成一行：长篇解释（"可能你调了 silent / 只调了别的工具 /
         * 写在正文里不会发出去"）每次沉默都整段重发，token 花在一个可以自解释的
         * 标题上不值。模型看到「上一轮你保持了沉默」+ 紧接着的【新消息】，
         * 自己就知道上一轮没开口、这一轮该不该补。
         */
        this.lastSilent.set(key, { at: Date.now(), text: '【上一轮你保持了沉默】' });
      } else {
        delivered = true;
        this.stats.spoke = (this.stats.spoke ?? 0) + 1;
      }

      // —— 写记忆（说没说都要写；`memory.writeOnTurnEnd=false` 可关）——
      if (this.memory?.enabled && c.memory?.writeOnTurnEnd !== false) {
        const lastIdx = msgs.length - 1;
        msgs.forEach((m, i) => this.rememberTurn(m, key, buf, { withReply: delivered && i === lastIdx }));
      }

      this.tracer.endTurn(traceTurn, {
        ok: true,
        text: finalText,
        delivered,
        sent: Number(sent.sent) || 0,
      });
      // 「处理了几条消息」以前从来没加过，网页上恒为 0
      this.stats.handled = (this.stats.handled ?? 0) + msgs.length;
      this.stats.lastOkAt = Date.now();
      this.tracer.delivered({ turnId, items: buf.recentDelivered });
      /**
       * `#调用详情` 开着时，本轮结束往群里/私聊再发一条「工具调用 + 模型最后说的话」。
       *
       * 放在 `tracer.delivered` 之后、`finally` 之前：这时候轮次的记录已经齐了
       * （工具、投递、最终正文都在），拼出来的内容和后台「最近几轮」一致。
       * 发失败不影响这一轮（`sendTurnDetail` 内部吞错，只记日志）。
       */
      void this.sendTurnDetail({ key, turnId, scene: msg.scene, targetId: msg.targetId, text: finalText, sent });
    } catch (err) {
      this.stats.errors += 1;
      /**
       * 记下「最近一次出错」：`#状态` 的「模型连接状态」靠它判错误态
       * （`errors` 只会涨，没法反映"现在好没好"）。
       */
      this.stats.lastError = { at: Date.now(), text: String(err?.message ?? err).slice(0, 200), key };
      const note = `上一轮模型出错（${err?.message ?? err}），${buf.size} 条已经写好的回复没发出去，已留到这一轮补发`;
      this.log(note);
      buf.keepForRetry();
      if (buf.size) this.sendFailures.set(key, note);
      this.tracer.endTurn(traceTurn, { ok: false, error: String(err?.message ?? err) });
      // 模型没跑成：把整批消息反标成"没交给模型"，网页上才看得出它们被卡住了
      for (const m of msgs) {
        this.markArchive(m, key, { handled: false, reason: `本轮模型出错：${String(err?.message ?? err).slice(0, 100)}` });
      }
    } finally {
      // 轮次结束就把标记收掉，免得 turnId 复用/堆积
      this.wakeTurnIds.delete(traceTurn);
      this.turnSends.delete(String(turnId ?? ''));
      /**
       * `qq_see` 塞进去的临时用户消息要摘掉。
       *
       * 放在 finally 而不是正常路径：模型中途报错时那条图消息会留在
       * `session.messages` 里，下一轮又会把整张图重发一遍 —— 那正是
       * 「图片只本轮有效」要避免的事。
       */
      try {
        const dropped = session.dropEphemeral?.() ?? 0;
        if (dropped) this.log(`[${key}] 摘掉 ${dropped} 条本轮临时消息（看图）`);
      } catch (err) {
        this.log(`摘临时消息失败：${err?.message ?? err}`);
      }
      /**
       * 直连识图模式：把这一轮塞进 user 消息的原图降级成文字占位。
       *
       * 用户的要求是「跨轮之后不再发原图，只有当前轮能看到」。`ephemeral` 管的是
       * `qq_see` 插进来的临时消息，管不到普通 user 消息里的 `image_url` ——
       * 不处理的话那张 base64 会跟着历史每一轮重传一次。
       */
      try {
        const stripped = session.stripImages?.() ?? 0;
        if (stripped) this.log(`[${key}] 收起 ${stripped} 张历史原图（跨轮只留文字，不再重复传图）`);
      } catch (err) {
        this.log(`收起历史原图失败：${err?.message ?? err}`);
      }
      /**
       * 网页正文折成一行（保留链接，扔掉内容）。
       *
       * 必须在**轮末**做（模型这一轮可能还要反复引用那份正文），
       * 而且是"改内容"不是"删消息" —— tool 消息要和 assistant 的
       * tool_calls 成对，删了下一轮请求直接 400。
       *
       * 同样放在 finally：模型报错时正文也会留在历史里，
       * 不折的话后面每轮都白传几十 KB。
       */
      try {
        const folded = session.collapseWeb?.() ?? 0;
        if (folded) {
          this.log(`[${key}] 收起 ${folded} 条网页正文（只留链接，省掉后续每轮的重复传输）`);
        }
      } catch (err) {
        this.log(`收起网页正文失败：${err?.message ?? err}`);
      }
    }
  }

  /** direct 模式：把本轮新图直接塞进 user 消息（多模态）。 */
  attachDirectImages(prompt, msgs) {
    const c = this.config;
    if (c.model.vision.mode !== 'direct') return prompt.text;
    const blocks = (prompt.mediaBlocks ?? []).filter((b) => b.kind === 'image' && b.localPath);
    if (!blocks.length) return prompt.text;
    const max = Math.max(1, Number(c.model.vision.maxImages) || 3);
    // 和 relay 的看图规则一致：超限时只带**最近**的几张原图（回复大多针对最新图）。
    const blocksShown = blocks.slice(-max);
    const parts = [{ type: 'text', text: prompt.text }];
    for (const b of blocksShown) {
      /**
       * 动图/视频先抽帧拼图再塞进去。
       *
       * 直连模式下模型看到的就是原图，而所有 OpenAI 兼容接口对 GIF 都只取第一帧
       * ——不抽帧的话「发个动图」在模型眼里永远是静止的。
       */
      const sheet = this.animSheetOf(b.localPath);
      if (sheet?.ok && sheet.path) {
        try {
          parts.push({ type: 'text', text: sheetNote(sheet) });
          parts.push(imagePartSafe(sheet.path, c.model.vision.maxBytes));
        } catch (err) {
          this.log(`塞动图拼图失败 ${sheet.path}：${err?.message ?? err}`);
        }
        continue;
      }
      try {
        /**
         * 表情（superFace）静态图缩小再直连塞给模型：直连按图片尺寸计费。
         * PNG 纯 JS 缩，JPEG/WebP 装了 ffmpeg 才缩（没装保持原图）。
         * 普通图片保持原样。GIF 已经走上面的拼图分支，不会到这里。
         */
        let target = b.localPath;
        if (b.superFace === true) {
          const small = shrinkEmoteImage(b.localPath, {
            maxPx: 512,
            cacheDir: path.join(this.dirConfig.vision, 'emote'),
            ffmpegHint: c.model.vision.anim?.ffmpeg,
            log: this.log,
          });
          if (small.ok && small.scaled) target = small.path;
          else if (small.note && !small.note.includes('不是 PNG')) this.log(`表情缩图跳过 ${path.basename(b.localPath)}：${small.note}`);
        }
        parts.push(imagePartSafe(target, c.model.vision.maxBytes));
      } catch (err) {
        this.log(`塞图失败 ${b.localPath}：${err?.message ?? err}`);
      }
    }
    return parts;
  }

  /**
   * 这个文件如果是动图/视频，返回它的抽帧拼图（同步返回，可能为 null）。
   *
   * 走的是同步读文件头 + 同步构建——只在本轮真正要发图时调一次，
   * 而 `preAnalyze` 早就把拼图建好落盘了，这里基本是命中缓存。
   */
  animSheetOf(localPath) {
    const a = this.config?.model?.vision?.anim;
    if (!a || a.enabled === false) return null;
    const kind = animKindOfFile(localPath);
    if (!kind) return null;
    if (kind === 'video' && a.video === false) return null;
    const key = String(localPath);
    this.animSheets ??= new Map();
    if (this.animSheets.has(key)) return this.animSheets.get(key);
    const p = buildAnimSheetSync(localPath, {
      cacheDir: path.join(this.dirConfig.vision, 'sheets'),
      cellPx: a.cellPx,
      maxSheetPx: a.maxSheetPx,
      maxFrames: a.maxFrames,
      minFrames: a.minFrames,
      intervalSec: a.intervalSec,
      maxMB: Number(a.maxMB) || 30,
      ffmpeg: a.ffmpeg,
      video: false, // 视频要异步跑 ffmpeg，这里只处理 GIF（GIF 是纯 JS，同步没问题）
      log: this.log,
    });
    if (this.animSheets.size > 100) this.animSheets.delete(this.animSheets.keys().next().value);
    this.animSheets.set(key, p);
    return p;
  }

  // ------------------------------------------------------------ 识图

  /** 这一轮里每条消息的图片/附件块。 */
  /**
   * 把一条消息的附件解析成 prompt 用的 media block。
   *
   * 动图/视频在这里**被换成抽帧拼图**，之后整条链路（编号、转述、直连塞图）
   * 都按普通图片走 —— 视觉模型只会看第一帧，不换的话「发个动图」在模型眼里永远是静止的。
   */
  resolveImagesFor(key, msg) {
    const c = this.config;
    const out = [];
    const atts = (msg.attachments ?? []).filter((a) => a.kind === 'image' || a.kind === 'voice' || a.kind === 'video' || a.kind === 'file');
    if (!atts.length) return out;
    const snap = this.pendingImages.get(`${key}:${msg.msgId}`) ?? {};
    const animCfg = c.model.vision.anim ?? {};
    const animOn = animCfg.enabled !== false && c.model.vision.mode !== 'off';

    for (const att of atts) {
      if (att.kind !== 'image' && att.kind !== 'video') {
        out.push({
          kind: att.kind,
          label: att.kind === 'voice' ? '语音' : att.kind === 'video' ? '视频' : '文件',
          localPath: att.localPath ?? '',
          size: att.size,
        });
        continue;
      }

      /**
       * 动图 / 视频 → 拼图。
       *
       * 视频只在 anim.video 开着时试（要 ffmpeg）；GIF 是纯 JS，随时能拼。
       * 拼图失败就退回原文件：GIF 还能看到第一帧，视频就只能报路径。
       */
      let sheet = null;
      if (animOn && att.localPath) {
        const wantThis = att.kind === 'image' || animCfg.video !== false;
        if (wantThis) {
          const r = this.animSheetOf(att.localPath);
          if (r?.ok && r.path) sheet = r;
        }
      }
      /**
       * relay 模式的 GIF 不换 localPath：describeImage 内部已经把拼图送去识图了，
       * 这里换掉反而会让「发原图」解析不到原文件。
       * 只有 direct 模式（图直接塞给主模型）和视频（本来就没法直送）才换。
       */
      const useSheet = sheet && (att.kind === 'video' || c.model.vision.mode === 'direct');
      const block = {
        kind: 'image',
        label: sheet ? (att.kind === 'video' ? '视频' : '动图') : att.kind === 'video' ? '视频' : '图片',
        localPath: useSheet ? sheet.path : att.localPath ?? '',
        width: useSheet ? sheet.width : att.width,
        height: useSheet ? sheet.height : att.height,
        ext: att.localPath ? path.extname(att.localPath) : '',
        superFace: att.superFace === true,
        /** 编号永远取**原文件**的文件名前缀：模型手里的 id 要能反查回原图/原视频 */
        imgStem: att.localPath ? path.basename(att.localPath, path.extname(att.localPath)) : '',
        originPath: att.localPath ?? '',
        isAnim: Boolean(sheet),
        animKind: sheet ? (att.kind === 'video' ? 'video' : 'gif') : '',
        sheet,
        att,
      };
      if (c.model.vision.mode === 'off') {
        block.desc = null;
        out.push(block);
        continue;
      }
      if (c.model.vision.mode === 'direct') {
        // 直连模式：图会原样塞进 user 消息，模型自己看，不需要转述
        block.desc = null;
        block.direct = true;
        out.push(block);
        continue;
      }
      /**
       * 转述结果按**原文件**取：describeImage 的缓存键是原文件的 sha256，
       * 拿拼图路径去查永远查不到，每轮都会重新识一遍图（白花钱）。
       */
      const cached = snap[att.url] ?? (att.localPath ? this.lookupVision(att.localPath) : null);
      if (cached) {
        block.desc = cached;
      } else {
        block.pending = true;
        /**
         * 这一轮还看不到这张图：记进「上一轮没看完的图」。
         *
         * notePendingVision() 以前**没有任何调用点**，于是 takePendingVision()
         * 永远返回空、prompt 里那段【上一轮没看完的图】是死代码。图下载/识别是异步的，
         * 这一轮交不出内容时只有留下这条记录，下一轮模型才知道"有图我还没看到"。
         */
        this.notePendingVision(key, msg);
      }
      out.push(block);
    }
    return out;
  }

  lookupVision(localPath) {
    if (!this.visionCache?.enabled) return null;
    try {
      const hit = this.visionCache.get(digestOf(localPath));
      return hit ? { ok: true, text: hit.text, kind: hit.kind, emotion: hit.emotion ?? [], cached: true } : null;
    } catch {
      return null;
    }
  }

  /** 不唤醒也要先识图：等真说话时不用干等。 */
  async preAnalyze(key, msg) {
    const c = this.config;
    const mode = c.model.vision.mode;
    if (!this.media || mode === 'off') return;
    const animCfg = c.model.vision.anim ?? {};
    /**
     * 每条消息最多识几张大图（`model.vision.maxImages`，默认 5）。
     *
     * 以前这里**没有上限**：一条消息带 20 张图就会调 20 次视觉模型，而提示词
     * 那边只展示前 `maxImages` 张——后面的钱纯白花（审查 2026-12-11 P0-3）。
     * 下载、编号、写回存档照旧做（模型要 `qq_see` 还能回看），只把"转述"截断。
     */
    const maxLook = Math.max(1, Number(c.model.vision.maxImages) || 3);
    let seenLook = 0;
    /** 这一轮成功拿到本地路径的图片前缀，循环结束后一次性写回存档（见 `annotateMediaStems`） */
    const stems = [];
    for (const att of msg.attachments ?? []) {
      if (att.kind !== 'image' && att.kind !== 'video') continue;
      if (att.kind === 'video' && (animCfg.enabled === false || animCfg.video === false)) continue;
      // direct 模式只下载不转述：图会原样塞给主模型，再调一次视觉模型纯属浪费钱
      const p = att.localPath || (await this.media.download(att).catch(() => null));
      if (!p) continue;
      att.localPath = p;
      if (att.kind === 'image') {
        stems.push({ url: att.url, stem: path.basename(p, path.extname(p)) });
      }
      // 超过本轮上限：图已经下载、编号也记了，这里只是不再花钱识别/抽帧
      if (mode !== 'direct') {
        seenLook += 1;
        if (seenLook > maxLook) {
          this.log(`识图跳过 ${path.basename(p)}：本条消息已识 ${maxLook} 张（vision.maxImages）`);
          continue;
        }
      }
      /**
       * 动图/视频先**异步**把拼图建好（视频要跑 ffmpeg，只能异步）。
       *
       * 直连模式下 `attachDirectImages` 是在同步的 prompt 组装里塞图的，
       * 那里只能读现成的拼图；不在这里预热的话，视频在直连模式下永远看不到。
       * relay 模式下 `describeImage` 自己会建，这里是命中缓存，几乎不花时间。
       */
      if (animCfg.enabled !== false && animKindOfFile(p) && (att.kind !== 'video' || animCfg.video !== false)) {
        try {
          const sheet = await buildAnimSheet(p, {
            cacheDir: path.join(this.dirConfig.vision, 'sheets'),
            cellPx: animCfg.cellPx,
            maxSheetPx: animCfg.maxSheetPx,
            maxFrames: animCfg.maxFrames,
            minFrames: animCfg.minFrames,
            intervalSec: animCfg.intervalSec,
            maxMB: Number(animCfg.maxMB) || 30,
            ffmpeg: animCfg.ffmpeg,
            video: animCfg.video !== false,
            log: this.log,
          });
          if (sheet?.ok && sheet.path) {
            this.animSheets ??= new Map();
            this.animSheets.set(p, sheet);
          } else if (sheet && !sheet.ok && !sheet.single) this.log(`抽帧跳过 ${path.basename(p)}：${sheet.note}`);
        } catch (err) {
          this.log(`抽帧失败 ${path.basename(p)}：${err?.message ?? err}`);
        }
      }
      if (mode === 'direct') continue;
      const desc = await describeImage(p, {
        config: c,
        visionCache: this.visionCache,
        log: this.log,
        trace: this.tracer,
        traceKey: key,
        dirs: this.dirConfig,
        emote: att.superFace === true,
      });
      this.storePendingImage(key, msg.msgId, att.url, desc);
      // 顺手回写存档：网页上能直接看到 AI 当时识别出了什么
      const idx = (msg.attachments ?? []).indexOf(att);
      this.annotateVision(key, msg.archiveId, att.url, desc, Math.max(0, idx));
    }
    /**
     * 图片落盘后，把**媒体文件名前缀**写回存档。
     *
     * 为什么必须存：存档里的 `attachments[].name` 是 QQ 上传时的原始名
     * （`1C245942…jpg`），而 `MediaStore` 按内容哈希存盘
     * （`31b2b9cd…png`）—— 两者毫无关系，光看存档永远推不出磁盘上叫什么的。
     * 而这个前缀正是 `qq_see{image}` / `qq_reply{images}` 认的编号。
     * 不存的话，换会话后的回顾只能写「发了1 张图」，模型手里一个 id 都没有，
     * 只能瞎猜或者回一句"图没了"（2026-12-08 真机）。
     */
    if (stems.length) this.annotateMediaStems(key, msg.archiveId, stems);
  }

  /**
   * 给存档记录补 `mediaStems`（图片编号，按 `attachments` 里图片的顺序）。
   *
   * 只写一次、只增不改：同一条消息重发/重试时拿到的是同一个内容哈希，
   * 重复写没有意义，还会把补丁链越拉越长。
   */
  annotateMediaStems(key, archiveId, stems) {
    if (!this.archive || !archiveId) return;
    try {
      const rec = this.archive.recent(key, 200).find((x) => x.id === archiveId) ?? null;
      if (!rec) return;
      if (Array.isArray(rec.mediaStems) && rec.mediaStems.length) return; // 已经写过
      const list = stems.map((s) => String(s?.stem ?? '')).filter(Boolean);
      if (!list.length) return;
      this.archive.annotate(key, archiveId, { mediaStems: list });
    } catch (err) {
      this.log(`回写图片编号失败：${err?.message ?? err}`);
    }
  }

  storePendingImage(key, msgId, url, desc) {
    const k = `${key}:${msgId}`;
    const m = this.pendingImages.get(k) ?? {};
    m[url] = desc;
    this.pendingImages.set(k, m);
    if (this.pendingImages.size > 200) {
      const first = this.pendingImages.keys().next().value;
      this.pendingImages.delete(first);
    }
  }

  notePendingVision(key, msg) {
    const rows = [];
    for (const att of msg.attachments ?? []) {
      if (att.kind !== 'image') continue;
      rows.push({
        msgId: msg.msgId,
        when: new Date(msg.ts || Date.now()).toTimeString().slice(0, 5),
        who: msg.sender?.nickname ?? '',
        url: att.url,
      });
    }
    if (!rows.length) return;
    let list = this.pendingVision.get(key);
    if (!list) {
      list = [];
      this.pendingVision.set(key, list);
    }
    for (const r of rows) {
      if (list.some((x) => x.msgId === r.msgId && x.url === r.url)) continue;
      list.push(r);
    }
    if (list.length > 20) list.splice(0, list.length - 20);
  }

  takePendingVision(key, exclude) {
    const list = this.pendingVision.get(key) ?? [];
    if (!list.length) return '';
    const out = [];
    const kept = [];
    for (const row of list) {
      // 这一轮已经把它当新消息发过了：别再重复一遍
      if (exclude instanceof Set && exclude.has(String(row.msgId ?? ''))) continue;
      const cached = this.pendingImages.get(`${key}:${row.msgId ?? ''}`)?.[row.url] ?? null;
      // 还没识别完的留着，下一轮再补（以前这里直接丢掉，图就永远补不上了）
      if (!cached) {
        kept.push(row);
        continue;
      }
      const text = cached.ok ? cached.text : `（没识别出来：${cached.note ?? '原因不明'}）`;
      out.push(`- ${row.when} ${row.who || '群友'} 发的那张图：${text}`);
    }
    if (kept.length) this.pendingVision.set(key, kept);
    else this.pendingVision.delete(key);
    return out.join('\n');
  }

  /**
   * 媒体目录里的「文件名前缀」→ 绝对路径。
   *
   * 图片编号就是文件名前缀（见 `prompt.mjs` 的 `imageIdOf`），所以**跨轮、重启后**
   * 都能靠它找回原图：媒体目录按内容哈希存盘，名字稳定。
   * 前缀里不允许出现路径分隔符/通配符，杜绝 `..\..\` 这类穿越。
   *
   * @param {string} stem
   * @returns {string} 找不到返回空串
   */
  mediaFileByStem(stem) {
    const s = String(stem ?? '').trim();
    if (!s || s.length > 80) return '';
    if (/[\\/:*?"<>|\s]/.test(s)) return '';
    const dir = this.dirConfig.media;
    if (!dir) return '';
    /**
     * 只试媒体目录里**真实会出现的扩展名**。
     *
     * 不用 `readdir` 全扫：媒体目录最多几百个文件，但这一函数在每次
     * `qq_reply`/`qq_see` 解析图片时都会调用，扫目录比几个 `existsSync` 贵得多。
     */
    for (const ext of ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.mp4', '.mp3', '.wav', '.ogg', '.silk', '.amr', '.bin']) {
      const p = path.join(dir, s + ext);
      if (fs.existsSync(p)) return p;
    }
    return '';
  }

  /** 图片编号（媒体文件名前缀）/ `imgN` / 路径 / http(s) → 可发送的来源。 */
  /**
   * 把 `qq_reply{images:[...]}` 里的引用解析成可发送的路径/URL。
   *
   * `imgN` / 模型给的绝对路径都是**模型可控输入**，必须走跟 `files` 一样的
   * 可发送路径校验（`checkSendablePath`）：只认工作目录与媒体目录之下。
   * 以前这里只做 `fs.existsSync`，等于让模型把 `~/.ssh/id_rsa` 这类任意文件
   * 当图片读出来上传到 QQ。
   */
  resolveImageRef(key, raw, turnId = '') {
    const s = String(raw ?? '').trim();
    if (!s) return null;
    const m = /^img(\d+)$/i.exec(s);
    if (m) {
      const map = this.turnImages.get(turnId || this.currentTurn.get(key) || '');
      return map?.get(`img${m[1]}`) ?? null;
    }
    if (/^https?:\/\//i.test(s)) return s;
    /**
     * 媒体文件名前缀（图片编号）：**跨轮解析**。
     *
     * 以前只认本轮的 `imgN`，模型想在下一轮把上一条图再发一次 / 再看一眼
     * 就只能靠 `qq_see{msg_id}`，而它手里往往只有图片编号。
     * 现在编号 = 文件名前缀，直接去媒体目录找，重启也不影响。
     */
    const byStem = this.mediaFileByStem(s);
    if (byStem) return byStem;
    /**
     * 相对路径先在工作区里找。
     *
     * 模型用 `fs{action:'write'}` 写出来的图落在 `data/workspace/` 下，返回的
     * 是相对工作区的名字（`图.png`）。只按数据根解析就会变成 `data/图.png` ——
     * 文件明明在，却说"没有这张图"。
     */
    let abs = '';
    if (path.isAbsolute(s)) {
      abs = s;
    } else {
      const inWs = path.resolve(this.dirConfig.workspace, s);
      abs = fs.existsSync(inWs) ? inWs : path.resolve(this.dirConfig.root, s);
    }
    const check = checkSendablePath(abs, {
      cwd: this.dirConfig.root,
      roots: [this.dirConfig.root, this.dirConfig.media, this.dirConfig.workspace],
    });
    if (!check?.ok) {
      this.log(`图片路径被拒绝（模型给的 ${s}）：${check?.note ?? '不在可发送目录里'}`);
      return null;
    }
    return check.path ?? abs;
  }

  // ------------------------------------------------------------ 投递

  takeSendFailure(key) {
    const v = this.sendFailures.get(key);
    if (!v) return '';
    this.sendFailures.delete(key);
    return `【上一轮没发出去】\n${v}`;
  }

  /**
   * 上一轮"一句话都没说"的标记。
   *
   * 两种沉默要能让模型自己看见，否则它会以为上一轮压根没发生：
   *  · 它调了工具但没说话（`qq_reply{silent:true}`，或者只调了别的工具）；
   *  · 它被 @ / 私聊了，却把答复写在正文里、一次工具都没调 —— 群里什么都没收到。
   *
   * 后者才是真问题（用户 m11520 原话：「模型直接就回了个1，工具都没调用」）。
   * 第二次醒来时必须知道"上回我以为我说了，其实没说"，否则会一直重复。
   *
   * 只在**真的跑完一轮但没发出去任何东西**时记；出错（`sendFailures`）
   * 走另一条线，两者不叠加。
   */
  takeLastSilent(key) {
    const v = this.lastSilent.get(key);
    if (!v) return '';
    this.lastSilent.delete(key);
    /**
     * 只认「上一轮」，不认「上上辈子那一轮」。
     *
     * 群里安静三天后再有人说话时，"上一轮你保持了沉默"指的是三天前那个回合，
     * 模型会拿它当刚发生的事去纠结。超过 30 分钟就当作过期，不再翻旧账。
     */
    if (Date.now() - (v.at ?? 0) > 30 * 60_000) return '';
    return v.text;
  }

  async deliver(key, conv, turnId) {
    // 同一个会话不允许两路投递并发：定时消息与模型回合同时冲队列会乱序
    if (this.delivering?.has(key)) return { sent: 0, failed: 0, duplicate: 0, retried: 0, busy: true };
    this.delivering ??= new Set();
    this.delivering.add(key);
    try {
      return await this.deliverOnce(key, conv, turnId);
    } finally {
      this.delivering.delete(key);
    }
  }

  /**
   * 工具里「调用即发」。
   *
   * 以前 `qq_reply` 只把消息塞进队列，回执写「本轮模型结束后会真正发出」——
   * 模型说完话还得等它把剩下的工具跑完、这一轮收尾，群里才看到回复；
   * 长回合（连续翻网页、写文件）能拖十几秒，用户提了要求改成调用完就发。
   *
   * 这里复用轮末同一条投递管线（去重、拆分、失败重试、撤回、归档都还在），
   * 只多做一件事：把结果按轮次攒起来，好让轮末的"说没说话"判断不失真。
   */
  async flushReply(key, msg, turnId) {
    const conv = { scene: msg.scene, targetId: msg.targetId };
    let r = await this.deliver(key, conv, turnId);
    /**
     * **等自动重试结果再回执**（用户 2026-12-15 要求）。
     *
     * 以前第一次 POST 失败就立刻返回 `retried:1`，模型看到「投递失败，
     * 已进入自动重试」会以为这条没发出去，于是又补一句「这条没发出去」，
     * 而 0.8 秒后自动重试其实已经把原消息发出去了。回执必须等重试尘埃落定。
     *
     * 只对「调用即发」的路径生效；轮末投递（`deliver`）仍保持异步重试，
     * 不拖慢一轮的收尾。
     */
    if (r && !r.busy && Number(r.retried) > 0) {
      r = await this.settleRetries(key, conv, turnId, r);
    }
    if (r && !r.busy) {
      const acc = this.sendStatsFor(turnId);
      acc.sent += Number(r.sent) || 0;
      acc.failed += Number(r.failed) || 0;
      acc.duplicate += Number(r.duplicate) || 0;
      acc.retried += Number(r.retried) || 0;
    }
    if (!r) return r;
    /**
     * 把**本轮累计**一起带回去：工具只知道"这一次发了几条"，模型是不是
     * 一句话调一次工具，要看整轮的数字（`executor` 用它决定要不要提醒一句）。
     */
    return { ...r, turn: { ...this.sendStatsFor(turnId) } };
  }

  /**
   * 把 `deliverOnce` 挂到定时器上的重试，改成**就地等**。
   *
   * 做法：清掉 `scheduleRetry` 刚挂的定时器 → 按同样的退避时间睡一觉 →
   * 再走一次 `deliver`。每次重试同样会去重、拆分、记账；失败满 2 次后
   * `failItem` 会把这条记成真失败，`retried` 归零，循环自然结束。
   *
   * 为什么不在 `deliverOnce` 里直接重试：这里能同时清掉定时器，保证一条
   * 消息不会被"就地重试"和"后台定时重试"发两遍；工具回执也只需要合并
   * 两次投递的计数。
   *
   * @param {string} key
   * @param {{scene:string,targetId:string}} conv
   * @param {string|number|null} turnId
   * @param {{sent:number,failed:number,duplicate:number,retried:number}} first
   */
  async settleRetries(key, conv, turnId, first) {
    let r = { ...first };
    // 2 次重试封顶（attempt 1 = 0.8s，attempt 2 = 1.6s），留一次余量防死循环
    for (let guard = 0; guard < 4 && Number(r.retried) > 0; guard += 1) {
      const t = this.retryTimers.get(key);
      if (t) {
        clearTimeout(t);
        this.retryTimers.delete(key);
      }
      const pending = this.bufferFor(key).items ?? [];
      const attempt = Math.max(0, ...pending.map((it) => Number(it?._retry) || 0));
      if (!attempt) break;
      const delay = Math.min(10_000, 800 * 2 ** Math.max(0, attempt - 1));
      this.log(`[${key}] 发送失败，等 ${(delay / 1000).toFixed(1)}s 的重试结果`);
      await sleep(delay);
      const rr = await this.deliver(key, conv, turnId);
      if (!rr) break;
      if (rr.busy) {
        // 另一路投递正在跑：它可能已经把这条发掉，稍等再看缓冲区
        await sleep(200);
        continue;
      }
      r = {
        sent: (Number(r.sent) || 0) + (Number(rr.sent) || 0),
        failed: (Number(r.failed) || 0) + (Number(rr.failed) || 0),
        duplicate: (Number(r.duplicate) || 0) + (Number(rr.duplicate) || 0),
        retried: Number(rr.retried) || 0,
        busy: false,
      };
    }
    return r;
  }

  sendStatsFor(turnId) {
    const k = String(turnId ?? '');
    let v = this.turnSends.get(k);
    if (!v) {
      v = { sent: 0, failed: 0, duplicate: 0, retried: 0 };
      this.turnSends.set(k, v);
      // 极端情况下轮末没清干净（异常路径），别让它无限长
      if (this.turnSends.size > 200) {
        this.turnSends.delete(this.turnSends.keys().next().value);
      }
    }
    return v;
  }

  async deliverOnce(key, conv, turnId) {
    const c = this.config;
    const buf = this.bufferFor(key);
    const items = buf.drain();
    const out = { sent: 0, failed: 0, duplicate: 0, retried: 0 };
    if (!items.length) return out;
    /**
     * 「唤醒消息」标记。
     *
     * 网页的对话记录靠 `rec.origin === 'wake'` 给消息打「唤醒消息」标签
     * （`src/web/index.html:551`），但引擎从来没写过这个值 ——
     * 定时提醒叫醒之后模型自己说的话，页面上只能看到「发出」，
     * 分不清是"到点主动说的"还是"回别人的"。
     */
    const wakeTurn = this.wakeTurnIds?.has(turnId) === true;

    const unsent = [];
    const lastSent = this.lastSentOf(key);
    const dedupeMs = Math.max(0, Number(c.reply.dedupeSec) || 0) * 1000;
    const nickOf = (id) => this.memory?.getPerson(id)?.names?.[0] ?? '群友';

    for (const item of items) {
      if (item.kind === 'text') {
        const text = String(item.text ?? '');
        const prev = lastSent.get(text);
        if (dedupeMs > 0 && prev && Date.now() - prev < dedupeMs) {
          out.duplicate += 1;
          continue;
        }
        const pieces = splitMessages(text, Number(item.maxChars) > 0 ? Number(item.maxChars) : c.reply.chunkChars, {
          byBlankLine: byBlankOf(item.markdown === true, item.split, item.demoted === true, item.mdOnlyForAt === true),
          byLine: item.byLine === true,
        });
        for (const piece of pieces) {
          const r = await this.sender.send({
            scene: conv.scene,
            targetId: conv.targetId,
            text: piece,
            markdown: item.markdown === true && item.mdOnlyForAt !== true,
            conversationKey: key,
            nickOf,
          });
          if (r.ok) {
            out.sent += 1;
            lastSent.set(text, Date.now());
            buf.noteDelivered(1, piece);
            this.archive?.append(key, {
              t: 'out',
              ts: Date.now(),
              kind: 'text',
              text: displayText(piece, nickOf, this.selfOpenid),
              rawText: piece,
              mode: r.mode,
              msgId: r.data?.id,
              ok: true,
              origin: wakeTurn ? 'wake' : item.origin,
              turn: turnId,
            });
            this.scheduleRecall(key, conv, r.data?.id, item.recallAfter);
            this.transcripts.push(key, {
              ts: Date.now(),
              who: this.selfName || c.botName || '我',
              openid: this.selfOpenid,
              text: piece,
              self: true,
            });
            this.policy.noteSpoke(key);
          } else if (this.failItem(item, unsent, r.hint, key, '文字')) {
            out.retried += 1;
          } else {
            out.failed += 1;
          }
        }
      } else if (item.kind === 'image' || item.kind === 'file') {
        if (item.kind === 'file' && c.media.outbound === false) continue;
        if (item.kind === 'image' && c.reply.sendImages === false) continue;
        const resolved = resolveOutboundMedia(item.source, { maxMB: c.media.maxMB, cwd: this.dirConfig.root });
        if (!resolved.ok) {
          if (this.failItem(item, unsent, resolved.hint, key, item.kind === 'file' ? '文件' : '图片')) out.retried += 1;
          else out.failed += 1;
          continue;
        }
        const r = await this.sender.send({
          scene: conv.scene,
          targetId: conv.targetId,
          mediaUrl: resolved.url,
          fileData: resolved.fileData,
          fileType: fileTypeOf(item.source),
          /**
           * **文件名必须传**：二进制上传不带 `file_name`，群里收到的附件叫「未命名」。
           * `resolved.name` 是 `resolveOutboundMedia` 从磁盘路径取的真名；
           * 走 URL 来源时它拿不到，交给 `Sender` 从 URL 末段兜。
           */
          fileName: resolved.name || (item.source && !/^https?:/i.test(String(item.source)) ? path.basename(String(item.source)) : ''),
          conversationKey: key,
          nickOf,
        });
        if (r.ok) {
          out.sent += 1;
          buf.noteDelivered(1, item.meme ? `[表情 ${item.meme}]` : '[图片]');
          this.archive?.append(key, {
            t: 'out',
            ts: Date.now(),
            kind: item.kind === 'file' ? 'file' : 'image',
            text: item.meme ? `[表情 ${item.meme}]` : `[${item.kind === 'file' ? '文件' : '图片'}] ${path.basename(resolved.localPath ?? resolved.name ?? '')}`,
            msgId: r.data?.id,
            ok: true,
            meme: item.meme,
            origin: item.origin,
            turn: turnId,
          });
          this.scheduleRecall(key, conv, r.data?.id, item.recallAfter);
        } else if (this.failItem(item, unsent, r.hint, key, item.kind === 'file' ? '文件' : '图片')) {
          out.retried += 1;
        } else {
          out.failed += 1;
        }
      } else if (item.kind && this.plugins?.outbound(item.kind)) {
        /**
         * 插件注册的自定义发送类型（语音就是这一种）。
         *
         * 引擎只负责"把这一条交给谁、成功失败怎么记账"，真正的发送（编码、
         * 上传、错误文案）全在插件里。插件抛错/没装/半路被删，都按"这一条
         * 没发出去"处理，不会把整轮投递打死 —— 后面的消息照发。
         */
        const handler = this.plugins.outbound(item.kind);
        let r = { ok: false, hint: `没有处理 ${item.kind} 的插件` };
        try {
          r = (await handler({ item, conv, key, turnId, engine: this, sender: this.sender, config: c, log: this.log })) || r;
        } catch (err) {
          r = { ok: false, hint: `插件发送出错：${err?.message ?? err}` };
          this.log(`插件 ${item.kind} 发送出错：${err?.stack ?? err}`);
        }
        if (r.ok) {
          out.sent += 1;
          buf.noteDelivered(1, r.brief ?? `[${item.kind}]`);
          /**
           * 自定义类型（语音等）的记账：
           * 插件把"说了什么"（`r.text`）和附件一起交回来，正文按统一语音样式写，
           * 存档/回顾/`qq_lookup`/网页才都看得见这条语音的内容。
           *
           * `sentKind`：插件兜底改发文字时返回 `'text'`，存档就按文字写 ——
           * 不能再挂一份语音附件，否则网页/回顾里会显示成一条"语音"。
           */
          const sentKind = String(r.sentKind ?? item.kind);
          const voiceText =
            sentKind === 'voice' && item.kind === 'voice' ? String(r.voiceText ?? item.text ?? '').trim() : '';
          this.archive?.append(key, {
            t: 'out',
            ts: Date.now(),
            kind: sentKind,
            text: voiceText ? voiceRecordText(voiceText) : String(r.text ?? '').trim() || `[${sentKind}]`,
            ...(voiceText
              ? {
                  attachments: [
                    voiceAttachment({
                      text: voiceText,
                      name: item.fileName ?? 'voice.silk',
                      durationMs: r.durationMs ?? item.durationMs,
                      via: r.via ?? '',
                    }),
                  ],
                }
              : {}),
            msgId: r.msgId,
            ok: true,
            origin: item.origin,
            turn: turnId,
          });
          this.scheduleRecall(key, conv, r.msgId, item.recallAfter);
          this.policy.noteSpoke(key);
        } else if (this.failItem(item, unsent, r.hint, key, r.label ?? item.kind)) {
          out.retried += 1;
        } else {
          out.failed += 1;
        }
      }
      if (c.reply.gapMs > 0) await sleep(Number(c.reply.gapMs));
    }

    if (unsent.length) {
      buf.restore(unsent);
      this.scheduleRetry(key, conv, unsent);
    }
    return out;
  }

  lastSentOf(key) {
    let m = this._lastSent?.get(key);
    if (!m) {
      m = new Map();
      this._lastSent ??= new Map();
      this._lastSent.set(key, m);
    }
    if (m.size > 200) {
      const first = m.keys().next().value;
      m.delete(first);
    }
    return m;
  }

  /**
   * 工具**直接发送**的消息，补记进对话存档 / 进程内近话记录。
   *
   * `tts_speak` 这类工具是"调完即发"：不进回复缓冲、不走轮末投递，
   * 所以 `deliverOnce` 那条记账路径根本碰不到它。以前只调
   * `buf.noteDelivered()`（表明"这一轮说过话了"），存档里**没有这条语音**，
   * 网页记录看不到、`qq_lookup{what:"chat"}` 查不到、换会话后的【我记得的事】
   * 当然也没有。这里由引擎统一记账，插件只负责把"说了什么"报上来。
   *
   * @param {string} key 会话 key
   * @param {{scene:string,targetId:string}} _msg 当前消息（本方法不用，保留签名一致性）
   * @param {string} turnId 本轮 id（网页按它分轮显示）
   * @param {{kind?:string,text?:string,msgId?:string,origin?:string,durationMs?:number,via?:string,fileName?:string}} info
   */
  recordToolSend(key, _msg, turnId, info = {}) {
    const kind = String(info.kind || 'text');
    const text = String(info.text ?? '').trim();
    const now = Date.now();
    /**
     * 直发也要计入「本轮已发多少条」。
     *
     * 轮末的「正文兜底」只在"这一轮一条都没发"时才会把模型的收尾正文发出去；
     * 而 `tts_speak` 这类插件直发不走 `deliver()`，`turnSends` 一直是 0，
     * 于是语音已经发出去了、模型收尾的「语音发好了，接下来测哪个」又被当正文
     * 发了一条（用户 m05654 的真机记录）。这里补一笔 sent 即可，同时保留
     * 原先的存档 / 近话记录逻辑。
     */
    if (typeof this.sendStatsFor === 'function') {
      const acc = this.sendStatsFor(turnId);
      acc.sent += 1;
    }
    const nickOf = (id) => this.memory?.getPerson(id)?.names?.[0] ?? '群友';
    try {
      if (kind === 'voice') {
        this.archive?.append(key, {
          t: 'out',
          ts: now,
          kind: 'voice',
          text: voiceRecordText(text),
          attachments: [
            voiceAttachment({
              text,
              name: info.fileName ?? 'voice.silk',
              durationMs: info.durationMs,
              via: info.via,
            }),
          ],
          msgId: info.msgId,
          ok: true,
          origin: info.origin,
          turn: turnId,
        });
        this.transcripts.push(key, {
          ts: now,
          who: this.selfName || this.config.botName || '我',
          openid: this.selfOpenid,
          text: `[语音消息：${text}]`,
          self: true,
        });
      } else {
        this.archive?.append(key, {
          t: 'out',
          ts: now,
          kind,
          text: kind === 'text' ? displayText(text, nickOf, this.selfOpenid) : text,
          msgId: info.msgId,
          ok: true,
          origin: info.origin,
          turn: turnId,
        });
        this.transcripts.push(key, {
          ts: now,
          who: this.selfName || this.config.botName || '我',
          openid: this.selfOpenid,
          text,
          self: true,
        });
      }
      this.policy?.noteSpoke(key);
      const conv = { scene: _msg?.scene ?? 'group', targetId: _msg?.targetId ?? '' };
      if (conv.targetId) this.scheduleRecall(key, conv, info.msgId, info.recallAfter);
    } catch (err) {
      this.log(`记录工具发送失败：${err?.message ?? err}`);
    }
  }

  /** 返回 true = 还可以重试（已放回队列）。 */
  failItem(item, unsent, hint, key, label) {
    this.log(`发送失败（${label}）：${hint}`);
    const retry = Number(item._retry ?? 0);
    if (retry < 2) {
      item._retry = retry + 1;
      unsent.push(item);
      return true;
    }
    this.archive?.append(key, {
      t: 'out',
      ts: Date.now(),
      kind: 'text',
      text: `[发送失败] ${item.text ? String(item.text).slice(0, 200) : label}`,
      ok: false,
      note: hint,
    });
    this.sendFailures.set(key, `${label}没发出去（${hint}）`);
    return false;
  }

  /**
   * 失败后**自己再试**，不等下一轮。
   *
   * 原插件（`lib/index.js:1407-1419`）的做法：以前只把消息放回队列，要等群里再来
   * 一条消息才会重发——没人说话时那条消息就一直躺着，用户看到的就是"失败了也不重试"。
   * 这里改成指数退避自己重试，并且**同一个会话只挂一个定时器**（否则每次失败都加一个，
   * 失败多了会同时冲好几次）。
   */
  scheduleRetry(key, conv, items) {
    const retryItems = items.filter((it) => Number(it._retry ?? 0) > 0);
    if (!retryItems.length) return;
    if (this.retryTimers.has(key)) return;
    const attempt = Math.max(...retryItems.map((x) => Number(x?._retry) || 1));
    const delay = Math.min(10_000, 800 * 2 ** Math.max(0, attempt - 1));
    const t = setTimeout(() => {
      this.retryTimers.delete(key);
      void this.deliver(key, conv, null).catch((err) => this.log(`重试投递异常：${err?.message ?? err}`));
    }, delay);
    t.unref?.();
    this.retryTimers.set(key, t);
    this.log(`[${key}] ${retryItems.length} 条待重发，${(delay / 1000).toFixed(1)}s 后自动重试`);
  }

  scheduleRecall(key, conv, msgId, seconds) {
    const raw = Number(seconds);
    // 先判空再钳制：反过来的话"没填"会变成 1 秒，于是每条都自动撤回
    if (!Number.isFinite(raw) || raw <= 0 || !msgId) return;
    const sec = Math.min(RECALL_MAX_SEC, Math.max(1, Math.round(raw)));
    const target = conv.scene === 'c2c' ? `/v2/users/${conv.targetId}` : `/v2/groups/${conv.targetId}`;
    const t = setTimeout(async () => {
      this.recallTimers.delete(t);
      const r = await this.api.recall(target, msgId);
      if (!r.ok) this.log(`自动撤回失败：${r.hint ?? r.status}`);
      else this.archive?.mark?.(key, [], {});
    }, sec * 1000);
    t.unref?.();
    this.recallTimers.add(t);
  }

  // ------------------------------------------------------------ 调用详情

  /**
   * 把「本轮工具调用 + 模型最后说的话」发到群里/私聊（`#调用详情` 开关）。
   *
   * 输出形如（用户 m00136 给的样例）：
   *
   *   工具调用（1）
   *   qq_reply({"text":"2"})
   *   → 已发出：文字 1 条（该消息未被拆分成多条）。
   *   模型最后说的话：
   *   （已回复）
   *
   * 规则：
   *  · **群聊**用 markdown（`msg_type=2`），**私聊**用纯文本（私聊不支持 md）；
   *  · **整段一条、不按空行拆**（`split:false`），超过 `TURN_DETAIL_MAX_CHARS` 截断并
   *    指向后台（"显示剩余部分请在后台查看"）；
   *  · 永远不交给模型、不进对话记录（`origin:'detail'`）。
   *
   * 关着追踪（`console.traceEnabled=false`）时工具记录是空壳（只有名字与耗时），
   * 这时不补发：调用详情本来就是排查用的，没有细节发一条"（无参数）"没意义。
   */
  async sendTurnDetail({ key, turnId, scene = 'group', targetId = '', text = '', sent = null }) {
    if (this.config.console?.toolDetail !== true) return null;
    if (!targetId) return null;
    try {
      const turn = this.tracer?.getTurn?.(turnId ?? '') ?? null;
      const tools = Array.isArray(turn?.tools) ? turn.tools : [];
      if (!this.tracer?.enabled) return null;
      if (!tools.length && !text) return null;
      const body = turnDetailText({
        tools,
        text,
        sent,
      });
      const md = scene !== 'c2c';
      /**
       * 截断放在**套代码块之前**：先截断再套，截断提示会掉进代码块里，
       * 而且一刀切会把「模型最后说的话」也切掉（`clampTurnDetail` 保住尾巴）。
       */
      const { body: payload, clamped } = clampTurnDetail(body, md ? TURN_DETAIL_MAX_CHARS : TURN_DETAIL_MAX_CHARS_C2C);
      const text2 = md ? fencedTurnDetail(payload) : payload;
      if (clamped) this.log(`[${key}] 调用详情超长，已截断后发出`);
      const r = await this.sender.send({
        scene,
        targetId,
        text: text2,
        markdown: md,
        onePiece: true,
        conversationKey: key,
        nickOf: (id) => this.memory?.getPerson(id)?.names?.[0] ?? '群友',
      });
      if (!r.ok) this.log(`[${key}] 调用详情没发出去：${r.hint ?? ''}`);
      return r;
    } catch (err) {
      this.log(`[${key}] 调用详情发送失败：${err?.message ?? err}`);
      return null;
    }
  }

  // ------------------------------------------------------------ 记忆

  rememberTurn(msg, key, buf, { withReply = false } = {}) {
    if (!this.memory) return;
    this.memory.touchPerson(msg.sender?.openid, {
      name: msg.sender?.nickname,
      groupOpenid: msg.scene === 'group' ? msg.targetId : '',
      role: msg.scene === 'group' ? roleLabel(msg.sender?.role) : '',
      bot: msg.sender?.bot === true,
    });

    const t = new Date(msg.ts || Date.now());
    const hhmm = `${String(t.getHours()).padStart(2, '0')}:${String(t.getMinutes()).padStart(2, '0')}:${String(t.getSeconds()).padStart(2, '0')}`;
    const said = String(msg.text ?? '').trim();
    const bits = [];
    if (said) bits.push(inlineText(said, { max: 80 }));

    const atts = Array.isArray(msg.attachments) ? msg.attachments : [];
    if (atts.length) {
      const n = { image: 0, voice: 0, video: 0, file: 0 };
      for (const a of atts) {
        if (a.kind === 'image' && a.superFace) continue;
        n[a.kind] = (n[a.kind] ?? 0) + 1;
      }
      const parts = [];
      if (n.image) parts.push(`${n.image} 张图`);
      if (n.voice) {
        const asr = atts.filter((a) => a.kind === 'voice' && a.asrText).map((a) => String(a.asrText).trim()).filter(Boolean);
        parts.push(`${n.voice} 条语音${asr.length ? `（${asr.join(' / ').slice(0, 60)}）` : ''}`);
      }
      if (n.video) parts.push(`${n.video} 段视频`);
      if (n.file) parts.push(`${n.file} 个文件`);
      if (parts.length) bits.push(`[发了${parts.join('、')}]`);
    }
    if (!bits.length) return;

    const replies = withReply ? (buf.recentDelivered?.join(' / ') ?? '') : '';
    const me = this.selfName || this.config.botName || '我';
    const line =
      `${hhmm} ${nameOfSender(msg, this.memory, { unknown: msg.scene === 'c2c' ? '私聊' : '某人' })}：${bits.join(' ')}` +
      `${replies ? `｜我(${me})：${replies.slice(0, 80)}` : ''}`;
    try {
      this.memory.add({ kind: 'event', text: line, scope: key, actor: { openid: msg.sender?.openid, name: msg.sender?.nickname } });
    } catch (err) {
      this.log(`写记忆失败：${err?.message ?? err}`);
    }
  }

  // ------------------------------------------------------------ 摘要

  noteTurn(key) {
    // 关了聊天的群不累计轮数、不触发摘要（用户 m13425：沉默期不许自动压摘要）
    if (this.isMuted(key)) return;
    const n = (this.turnCounts[key] ?? 0) + 1;
    this.turnCounts[key] = n;
    this.turnsStore.save();
    if (!this.summaries?.enabled) return;

    const every = Number(this.config.summary.everyTurns) || 0;
    const everyMsgs = Number(this.config.summary.everyMessages) || 0;
    const sinceTurn = n - this.summaries.turnMarkOf(key);
    const base = Math.max(this.summaries.cursorOf(key) || 0, this.summaries.countFromOf(key) || 0);
    const sinceMsgs = this.archive?.since(key, { sinceTs: base, limit: everyMsgs }).length ?? 0;
    const byTurns = every > 0 && sinceTurn >= every;
    const byMsgs = everyMsgs > 0 && sinceMsgs >= everyMsgs;
    if (byTurns || byMsgs) {
      void this.runSummary(key, {
        reason: byTurns ? `距上次 ${sinceTurn} 轮` : `攒了 ${sinceMsgs} 条消息`,
      });
    }
  }

  async runSummary(key, { reason = '', force = false } = {}) {
    const c = this.config;
    if (!this.summaries?.enabled) return { ok: false, note: '摘要没开' };
    const skipTs = parseClock(c.summary.skipBefore);
    const cursor = Math.max(this.summaries.cursorOf(key) || 0, skipTs);
    const batch = summaryBatchSize({
      byMessages: c.summary.byMessages !== false,
      everyMessages: c.summary.everyMessages,
      inputLines: c.summary.inputLines,
    });
    const rows = this.archive?.since(key, { sinceTs: cursor, limit: batch }) ?? [];
    if (!rows.length) {
      if (force) return { ok: true, note: '没有新消息要压缩' };
      return { ok: false, note: '上次压完之后没有新消息' };
    }

    const lines = rows
      .map((r) => {
        const hhmm = new Date(r.ts || Date.now()).toTimeString().slice(0, 5);
        if (r.t === 'out') return `${hhmm} ${this.selfName || c.botName || '我'}(我自己)：${inlineText(r.text, { max: 120 })}`;
        return `${hhmm} ${r.who || '群友'}${r.role ? `（${r.role}）` : ''}[${r.openid || ''}]：${inlineText(r.text, { max: 120 })}`;
      })
      .join('\n');

    const previous = this.summaries.get(key)?.text ?? '';
    /**
     * 本批新增字数上限（用户 m03002 的增量算法）：默认取总上限的 1/4
     * （800 → 200 字，约 3~5 条）。留空/0 时按这个默认，设成负数才关掉。
     */
    const incCfg = Number(c.summary.incrementChars);
    const inc = incCfg === 0 ? Math.round((Number(c.summary.maxChars) || 800) / 4) : incCfg;
    const prompt = buildSummaryPrompt({
      previous,
      lines,
      maxChars: c.summary.maxChars,
      incrementChars: Number.isFinite(inc) && inc > 0 ? inc : 0,
    });
    const useFacts = c.summary.extractFacts !== false;

    try {
      const { complete } = await import('./llm.mjs');
      const r = await complete({
        baseUrl: c.model.summary.baseUrl || c.model.baseUrl,
        apiKey: c.model.summary.apiKey || c.model.apiKey,
        model: c.model.summary.model || c.model.model,
        temperature: 0.3,
        maxTokens: 2000,
        timeoutMs: Number(c.summary.timeoutMs) || 60000,
        messages: [
          { role: 'system', content: pickSummarySystem(c.summary) },
          { role: 'user', content: prompt },
        ],
        trace: this.tracer,
        traceKind: 'summary',
        traceKey: key,
        label: `摘要 · ${reason || ''}`,
      });
      /**
       * 失败必须**原地返回、不推进游标**（原插件 `lib/index.js:3113-3118`）。
       *
       * 以前不看 `r.ok`：`complete()` 失败时只给 `{ok:false, note}`、没有 `text`，
       * 于是这里把 undefined 当成"模型认为没有要点"，仍然 `touch()` 把游标推到
       * 最后一条——那一段消息从此永远不再参与摘要，是**不可恢复的丢内容**。
       */
      if (!r.ok) {
        this.log(`摘要失败（游标已保留，下次重试）：${r.note ?? r.error ?? '未知原因'}`);
        return { ok: false, note: r.note ?? r.error ?? '摘要模型调用失败' };
      }
      const parsed = useFacts ? splitSummaryAndFacts(r.text) : { text: r.text, facts: [] };
      const lastTs = Number(rows.at(-1)?.ts) || 0;
      const turns = this.turnCounts[key] ?? 0;

      /**
       * 事实提炼独立于正文：
       *
       * 原插件里 FACT 行跟正文是一起解析的，就算模型把正文写成"无"，
       * 同一段里抽出来的事实也该落库。以前放在 `!parsed.text` 早退之后，
       * "没要点"时 FACT 全丢。
       */
      let added = 0;
      for (const f of parsed.facts ?? []) {
        // 事实只认已存在的人（模型会编 openid）
        if (!this.memory?.getPerson(f.openid)) continue;
        this.memory.addPersonFact(f.openid, f.text);
        added += 1;
      }

      if (isEmptySummary(parsed.text)) {
        this.summaries.touch(key, { cursor: lastTs, turnMark: turns, turns, reason });
        return { ok: false, note: '模型认为这一段没有要点', facts: added };
      }
      this.summaries.set(key, { text: parsed.text, turns, cursor: lastTs, reason, turnMark: turns });

      /**
       * 顺手维护「更早的纪要」（摘要的摘要）。
       *
       * 两个时机，都不阻塞本轮：老卷攒够 `epochEvery` 卷 → 压成一段；
       * 段数超过 `epochMax` → 把最老的几段再合并成一段。失败下次再试。
       */
      void this.runEpoch(key, { reason: '摘要后自动' }).catch(() => {});

      this.stats.summaries += 1;
      return { ok: true, text: parsed.text, facts: added, rows: rows.length };
    } catch (err) {
      this.log(`摘要失败：${err?.message ?? err}`);
      return { ok: false, note: String(err?.message ?? err) };
    }
  }

  /**
   * 「更早的纪要」：摘要的摘要。
   *
   * 长期摘要只装最近一段、封卷的老摘要又只在磁盘上，模型不查就看不见。
   * 这里把若干老卷再压成一段（进上下文），段数超限时把最老的几段再合并——
   * 于是"记得多久"从"一卷"变成"对数增长"：聊得再久，system[1] 也只多几百字。
   *
   * @returns {Promise<{ok:boolean, note?:string, text?:string, kind?:'fold'|'merge'}>}
   */
  async runEpoch(key, { reason = '' } = {}) {
    const c = this.config;
    if (!this.summaries?.enabled) return { ok: false, note: '摘要没开' };
    if (c.summary?.epochEnabled === false) return { ok: false, note: '更早的纪要没开' };

    /**
     * `epochEvery` 默认 **1**：封一卷就压一段纪要（用户 m03002）。
     * 这样"最近几段纪要 + 当前卷摘要"在时间上首尾相接，中间没有空档，
     * 也不会出现"封了卷但还没攒够几卷"那段模型看不见的内容。
     */
    const every = Math.max(1, Math.floor(Number(c.summary?.epochEvery) || 1));
    const maxEpochs = Math.max(1, Math.floor(Number(c.summary?.epochMax) || 4));
    const maxChars = Math.max(80, Math.floor(Number(c.summary?.epochChars) || 200));

    const ready = this.summaries.foldReady(key, { every });
    /** @type {{kind:'fold'|'merge', parts:string[], limit:number, volumes?:number[], consume?:number[]} | null} */
    let job = null;
    if (ready.ready) {
      job = {
        kind: 'fold',
        parts: ready.volumes.map((v) => `第 ${v.idx} 卷：\n${v.text}`),
        volumes: ready.volumes.map((v) => Number(v.idx)),
        limit: maxChars,
      };
    } else {
      const eps = this.summaries.epochsOf(key);
      const mergeCount = Math.max(2, Math.floor(Number(c.summary?.epochMerge) || 3));
      if (eps.length > maxEpochs) {
        const take = eps.slice(0, Math.min(mergeCount, eps.length - 1));
        job = {
          kind: 'merge',
          parts: take.map((e) => e.text),
          consume: take.map((e) => Number(e.idx)),
          limit: Math.round(maxChars * 1.4),
        };
      }
    }
    if (!job) return { ok: false, note: '还不用压' };

    try {
      const { complete } = await import('./llm.mjs');
      const r = await complete({
        baseUrl: c.model.summary.baseUrl || c.model.baseUrl,
        apiKey: c.model.summary.apiKey || c.model.apiKey,
        model: c.model.summary.model || c.model.model,
        temperature: 0.3,
        maxTokens: 900,
        timeoutMs: Number(c.summary.timeoutMs) || 60000,
        messages: [
          { role: 'system', content: EPOCH_SYSTEM },
          { role: 'user', content: buildEpochPrompt({ parts: job.parts, maxChars: job.limit, kind: job.kind }) },
        ],
        trace: this.tracer,
        traceKind: 'summary',
        traceKey: key,
        label: `更早的纪要 · ${reason || job.kind}`,
      });
      if (!r.ok) {
        this.log(`更早的纪要失败（下次重试）：${r.note ?? r.error ?? '未知原因'}`);
        return { ok: false, note: r.note ?? r.error ?? '模型调用失败' };
      }
      const text = String(r.text ?? '').trim();
      if (isEmptySummary(text)) {
        this.log('更早的纪要：模型认为没有值得合并的要点');
        return { ok: false, note: '模型认为没有要点' };
      }
      const done =
        job.kind === 'fold'
          ? this.summaries.addEpoch(key, { text, volumes: job.volumes, level: 1, maxChars: job.limit })
          : this.summaries.mergeEpochs(key, { text, consume: job.consume, maxChars: job.limit });
      if (!done) return { ok: false, note: '写入失败' };
      this.log(
        `更早的纪要：${job.kind === 'fold' ? `把第 ${job.volumes.join('/')} 卷压成一段` : `合并了 ${job.consume.length} 段`}（${text.length} 字）`,
      );
      return { ok: true, text, kind: job.kind };
    } catch (err) {
      this.log(`更早的纪要失败：${err?.message ?? err}`);
      return { ok: false, note: String(err?.message ?? err) };
    }
  }

  /**
   * 启动时补一遍「更早的纪要」。
   *
   * 这个功能是后加的：上线前封的旧卷没有任何纪要引用它们，而正常触发点只在
   * 「摘要刚写完」那一刻——于是老数据要等下一次封卷才补得上，后台就一直显示
   * 空的。启动时扫一遍所有会话键，够一批就压；失败只是少一段，下次启动再试。
   */
  async backfillEpochs() {
    if (!this.summaries?.enabled || this.config.summary?.epochEnabled === false) return;
    const every = Math.max(1, Math.floor(Number(this.config.summary?.epochEvery) || 1));
    for (const key of this.summaries.keys()) {
      try {
        if (this.isMuted(key)) continue;
        if (!this.summaries.foldReady(key, { every }).ready) continue;
        const r = await this.runEpoch(key, { reason: '启动补算' });
        if (r.ok) this.log(`启动补算：${key} 的【更早的纪要】补了一段`);
      } catch (err) {
        this.log(`启动补算更早的纪要失败（不影响聊天）：${err?.message ?? err}`);
      }
    }
  }

  // ---------------------------------------------------------- 定时任务

  /**
   * 到点的定时任务。
   *
   * 与原插件（`lib/index.js:5114-5174` 的 `fireReminder`）对齐的三件事：
   *
   *  1. **合并任务**：`due()` 会把窗口内的多条并进 `mergeIds` / `mergedTexts`，
   *     原来独立版只发 `item.text`，被并进来的那几条就静默消失了。
   *  2. **先等回合空闲再往缓冲里放**：`deliver()` 会 `drain()` 整个队列，把模型
   *     这一轮已经排好、还没到回合末的消息一起发掉（顺序乱、回合末又判成"沉默"）。
   *     等不到（>60s）就照发——"准点"比"不抢缓冲"更重要，只记一条日志。
   *  3. **走缓冲 + `origin:'schedule'`**：网页上才能把定时消息和模型临场发的区分开。
   */
  async reminderTick() {
    if (!this.reminders?.enabled) return;
    const due = this.reminders.due(Date.now(), {
      advanceSec: Number(this.config.reminder.advanceSec) || 0,
      mergeSec: Number(this.config.reminder.mergeSec) || 0,
    });
    if (!due?.length) return;
    // 一次性：先把表清了再执行，避免 tick 重叠时重复触发
    this.reminders.markFired(due.flatMap((r) => [r.id, ...(r.mergeIds ?? [])]));
    for (const item of due) {
      this.stats.reminders += 1;
      void this.fireReminder(item).catch((err) => this.log(`定时任务执行失败：${err?.message ?? err}`));
    }
  }

  async fireReminder(item) {
    const scene = item.key.startsWith('c2c:') ? 'c2c' : 'group';
    const targetId = item.key.replace(/^(c2c|group):/, '');
    const texts = [item.text, ...(item.mergedTexts ?? []).map((x) => x.text)].filter(Boolean);
    if (!texts.length) return;

    if (item.kind === 'send') {
      const idle = await this.waitForIdle(item.key);
      if (!idle) this.log(`[${item.key}] 定时发送：回合一直没结束（>60s），仍按原计划发出`);
      const buf = this.bufferFor(item.key);
      const { reminderSendPayload } = await import('./lib/reply.js');
      for (const t of texts) buf.push({ ...reminderSendPayload(item, scene, t), origin: 'schedule' });
      const sent = await this.deliver(item.key, { scene, targetId });
      this.log(
        `[${item.key}] 定时发送 ${texts.length} 条（成功 ${sent.sent}、失败 ${sent.failed}）` +
          `${item.mention && scene === 'group' ? `｜@ ${item.mention}` : ''}` +
          `${item.markdown && scene === 'group' ? '｜Markdown' : ''}`,
      );
      return;
    }

    // 唤醒：把正在攒的那批一起带进来（群里恰好有消息也要一起交给模型）
    const st = this.pending.get(item.key);
    const queued = st ? st.msgs.splice(0) : [];
    if (st?.timer) clearTimeout(st.timer);
    this.pending.delete(item.key);

    const now = Date.now();
    const fake = {
      scene,
      targetId,
      conversationKey: item.key,
      msgId: `reminder-${item.id}`,
      ts: now,
      // 用【定时提醒】而不是括号旁白：模型会把它当成"到点该说话了"的正式输入
      text: `【定时提醒】${texts.join('；')}`,
      atMe: true,
      sender: {
        openid: item.owner || '',
        nickname: this.memory?.getPerson(item.owner)?.names?.[0] || '定时提醒',
        role: '',
      },
      attachments: [],
      reminder: 'wake',
    };
    this.log(`[${item.key}] 定时唤醒：${texts.join('；').slice(0, 40)}`);
    // 直接把 queued + fake 塞进待发批次，然后立刻冲一轮
    const pend = { msgs: [...queued, fake], firstAt: now, timer: null, decision: { wake: true, reason: '定时唤醒', score: 1, tier: 'hot', reminder: 'wake' } };
    pend.msgs.sort((a, b) => (a.ts || 0) - (b.ts || 0) || String(a.msgId).localeCompare(String(b.msgId)));
    this.pending.set(item.key, pend);
    void this.flushTurn(item.key);
  }

  /** 等到这一轮空闲（最多 60 秒）。 */
  waitForIdle(key, timeoutMs = 60_000) {
    return new Promise((resolve) => {
      const started = Date.now();
      const step = () => {
        const s = this.sessions.get(key);
        if (!s?.busy) return resolve(true);
        if (Date.now() - started >= timeoutMs) return resolve(false);
        const t = setTimeout(step, 500);
        t.unref?.();
      };
      step();
    });
  }

  /**
   * 某个会话此刻的节奏快照（排查「为什么不回 / 怎么回这么慢」）。
   *
   * 原插件在 `snapshotForPanel().timing` 里给的是全局视角，这里按会话切一份，
   * 模型问"这个群为什么没动静"时能直接看到还差什么条件。
   */
  snapshotTiming(key = '') {
    const t = this.config.timing;
    const now = Date.now();
    const pend = key ? this.pending.get(key) : null;
    const cold = key ? (this.cold.get(key) ?? []) : [];
    const since = this.lastFlushAt.get(key) ?? 0;
    return {
      配置: t,
      正在攒的批次: pend ? { 条数: pend.msgs.length, 已等毫秒: now - pend.firstAt } : null,
      冷缓冲: { 条数: cold.length, 最近巡检: this.lastColdCheck?.get(key) ?? 0 },
      距模型上次看到这个群毫秒: since ? now - since : null,
      这轮还在跑: Boolean(this.sessions.get(key)?.busy),
    };
  }

  /** 冷消息巡检：长时间没人说话但攒了一堆，就问一次。 */
  async coldTick() {
    if (this.config.group.mode === 'mention') return;
    const t = this.config.timing;
    const now = Date.now();
    /**
     * 两个原插件有、独立版漏掉的判据（照 `lib/index.js:2523-2564` 的 `startColdTicker`）：
     *
     *  · `coldIdleMin`：**距离模型上次看到这个群**要超过这么多分钟才巡检。
     *    只看"消息够不够老"是不够的——刚聊完（模型刚看过）的群，缓冲区里
     *    可能还留着几条没被带走的旧消息，不判这一条就会立刻再叫一次模型。
     *  · `coldGapMin`：同一个群两次巡检之间至少隔这么久。
     *    巡检是每 `coldCheckMin` 分钟一轮的定时器，没有这个间隔，
     *    一个长期没人说话的群会**每一轮都被巡检一遍**，白烧 token。
     */
    const idleMs = Math.max(1, Number(t.coldIdleMin) || 10) * 60_000;
    const gapMs = Math.max(0, Number(t.coldGapMin ?? 5)) * 60_000;
    for (const [key, list] of [...this.cold]) {
      if (!list.length) continue;
      if (key.startsWith('c2c:')) continue;
      // 关了聊天的群不巡检（消息还在冷缓冲里，打开后会作为【我记得的事】补上）
      if (this.isMuted(key)) continue;
      if (this.pending.has(key)) continue;
      const s = this.sessions.get(key);
      if (s?.busy) continue;
      const since = this.lastFlushAt.get(key) ?? 0;
      const fresh = (Number(t.coldFreshSec) || 30) * 1000;
      const maxAge = (Number(t.coldMaxAgeMin) || 30) * 60_000;
      const usable = list.filter((m) => (m.ts ?? 0) > since && now - (m.ts ?? 0) > fresh && now - (m.ts ?? 0) < maxAge);
      // 过了 maxAge 的本来就不该再交给模型，直接清掉
      const alive = list.filter((m) => now - (m.ts ?? 0) < maxAge);
      if (alive.length !== list.length) this.cold.set(key, alive);
      if (!usable.length) continue;
      // 刚聊过（模型上次看到这个群还不到 coldIdleMin）：不巡检
      if (now - since < idleMs) continue;
      // 两次巡检间隔不够：跳过，但**别丢缓冲区**（下次还可能接）
      if (now - (this.lastColdCheck.get(key) ?? 0) < gapMs) continue;
      this.lastColdCheck.set(key, now);
      /**
       * 同批一起交：只交最后一条的话，这批里剩下的纯文本消息就永远进不了批次了
       * （`flushTurn` 会把 `lastFlushAt` 推到 now，它们再也满足不了 `ts > since`）。
       */
      const last = usable.at(-1);
      const extra = usable.slice(0, -1);
      const taken = new Set(usable.map((m) => String(m.msgId ?? '')));
      this.cold.set(key, alive.filter((m) => !taken.has(String(m.msgId ?? ''))));
      this.log(`冷消息巡检：${key} 攒了 ${usable.length} 条`);
      this.scheduleTurn(
        key,
        last,
        { wake: true, reason: `冷消息巡检（攒了 ${usable.length} 条）`, score: 1, tier: 'warm' },
        extra,
      );
    }
  }

  // -------------------------------------------------------------- 状态

  snapshot() {
    // 表情库的 stores 是懒加载的（没访问过的群不会出现在 snapshot 里），
    // 这里主动把磁盘上已有的群都载进来，后台才能看到真实数量。
    if (this.memes?.dir) {
      try {
        for (const ent of fs.readdirSync(this.memes.dir, { withFileTypes: true })) {
          if (!ent.isDirectory() || ent.name === 'files') continue;
          // 目录名就是 slug（`group-xxx` / `c2c-xxx` / `_all`），还原成会话键再让 store 自己载入
          if (ent.name === '_all') this.memes.list('');
          else this.memes.list(ent.name.replace(/^(group|c2c)-/, '$1:'));
        }
      } catch {
        /* 读不到就算了，不影响主流程 */
      }
    }
    return {
      startedAt: this.startedAt,
      selfName: this.selfName,
      connected: this.gateway?.connected ?? false,
      stats: this.stats,
      /**
       * 要传会话 key，否则 `policy.snapshot()` 里 `conversations` 永远是 `[]`，
       * `qq_channel_status` 的「本会话冷却 / 上一小时说了几条 / 连续沉默几次」
       * 全是 null —— 而这三项正是模型判断"现在该不该说话"的依据。
       */
      policy: this.policy.snapshot?.(
        (this.sessions.snapshot()?.sessions ?? []).map((s) => s.key),
      ) ?? null,
      sender: this.sender.stats,
      sessions: this.sessions.snapshot(),
      memory: this.memory?.stats ?? null,
      archive: this.archive?.stats?.() ?? null,
      memes: this.memes?.snapshot?.() ?? null,
      vision: this.visionCache?.snapshot?.() ?? null,
      summaries: this.summaries?.snapshot?.() ?? null,
      reminders: this.reminders
        ? {
            total: this.reminders.items?.length ?? 0,
            pending: this.reminders.items?.filter((x) => !x.firedAt && !x.deletedAt).length ?? 0,
            byKey: this.reminders.list('', { only: 'pending' }).reduce((m, x) => {
              m[x.key] = (m[x.key] ?? 0) + 1;
              return m;
            }, {}),
          }
        : null,
      tracer: this.tracer.snapshot(),
      /**
       * 用量账本（今日 / 累计 / 逐群）。网页顶部与「用量」卡片读它。
       * 面板每 30 秒轮询一次，这里只做内存求和、不碰网络，开销可以忽略。
       */
      usage: this.usage?.snapshot() ?? null,
    };
  }
}

/** 简单的 JSON 计数器（turns.json / sessions.json 这类小东西）。 */
class JsonCounter {
  constructor(file, log = () => {}) {
    this.file = file;
    this.log = log;
    this.all = {};
    try {
      this.all = JSON.parse(fs.readFileSync(file, 'utf8')) || {};
    } catch {
      this.all = {};
    }
  }
  save() {
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true });
      fs.writeFileSync(this.file, JSON.stringify(this.all), 'utf8');
    } catch (err) {
      this.log(`写 ${path.basename(this.file)} 失败：${err?.message ?? err}`);
    }
  }
}

/**
 * 名单判断。
 *
 * 取值跟原插件保持一致：`off` / `whitelist` / `blacklist`
 * （原插件 `config.js:754` 的 `Schema.union(['off','whitelist','blacklist'])`）。
 * `allow` / `deny` 是早期独立版用过的写法，留着兼容老配置文件——
 * 只认一种的后果是：后台选了"只处理名单里的群"，`mode` 却是 `'allow'`，
 * 落到最后的 `return true`，**名单整个失效**。
 */
function listOk(mode, list, id) {
  const m = String(mode ?? 'off').trim();
  if (!m || m === 'off') return true;
  const arr = Array.isArray(list) ? list.map(String) : [];
  if (!arr.length) return true; // 名单为空 = 不限制（跟原插件 listAllows 一致）
  const hit = arr.includes(String(id));
  if (m === 'whitelist' || m === 'allow') return hit;
  if (m === 'blacklist' || m === 'deny') return !hit;
  return true;
}

function byBlankOf(markdown, split, demoted, mdOnlyForAt) {
  if (split === true) return true;
  if (split === false) return false;
  if (mdOnlyForAt && !demoted) return true;
  return !(markdown === true || demoted === true);
}

/**
 * 把本地图片包成 OpenAI 多模态格式。
 *
 * 以前自己抄了一份 mime 映射表（和 `llm.guessMime()` 重复，而且漏了 bmp），
 * 也不看 `model.vision.maxBytes` —— 一张 20MB 的截图直接 base64 进去，
 * 请求体爆掉、接口回 413。现在统一走 llm 的那一份，超限就明确报错。
 */
function imagePartSafe(localPath, maxBytes = 0) {
  const bytes = fs.statSync(localPath).size;
  const cap = Number(maxBytes) || 0;
  if (cap > 0 && bytes > cap) {
    throw new Error(`图片 ${Math.round(bytes / 1024)}KB 超过上限 ${Math.round(cap / 1024)}KB（model.vision.maxBytes）`);
  }
  return imagePart(localPath, guessMime(localPath));
}
