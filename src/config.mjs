/**
 * 配置：默认值 + 读写 + 归一化。
 *
 * 独立化改造要点：
 *  · 原插件的默认值全部来自 `lib/config.js` 的 `withDefaults()`，这里原样搬过来；
 *  · 用户实际在跑的那份配置已经内联进 `config/default.json`（人设 / 引导 / turnHint /
 *    AppID / AppSecret 都是真机实际值），启动时 `config.json` 不存在就复制它；
 *  · 新增 `model` 段（自定义 API）与 `console` 段（网页后台），原插件没有。
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_CONFIG_FILE = path.join(APP_ROOT, 'config', 'default.json');
export const CONFIG_FILE = path.join(APP_ROOT, 'config', 'config.json');
export const DATA_DIR = path.join(APP_ROOT, 'data');

/** 原插件 `DEFAULT_TURN_HINT` 的原文（真机在用的那一句）。 */
export const DEFAULT_TURN_HINT =
  '（发言只用 qq_reply：直接写正文不会发出。要连说几句就放进同一次调用、用 blank line（空行）隔开（一次调用发多条），别一句一次调用——每调一次工具，前面整段上下文都要重发一遍。不是所有对话都是对你说的，不感兴趣不想说就不调，沉默是允许的，但别写「（不回复）」这类旁白。）';

/**
 * `systemHint`：拼进 `messages[0]`（静态 system 段）末尾的一段话。
 *
 * 和 `turnHint` 的区别是**位置**：turnHint 跟在每条用户消息后面（每轮都在眼前，
 * 但不在缓存前缀里）；systemHint 在静态段里（从第一轮起就吃前缀缓存，但只有一份）。
 */
export const DEFAULT_SYSTEM_HINT =
  '（发言只用 qq_reply；要连说几句就放进同一次调用、用 blank line（空行）隔开，别一句一次调用——每多调一次工具，前面整段上下文都要重发一遍。）';

/**
 * 内置默认值。
 *
 * 结构刻意和原插件 `withDefaults()` 对齐，方便对照；差异只有两处：
 *  · `model` / `console` 是新加的；
 *  · `persona` / `guidance` / `turnHint` / `appId` / `appSecret` 的兜底值取自
 *    `config/default.json`（用户真机数据），这里留空表示"以那个文件为准"。
 */
export function builtinDefaults() {
  return {
    enabled: true,
    appId: '',
    appSecret: '',
    sandbox: false,
    storageDir: '',
    paths: { memory: '', memes: '', vision: '', media: '', logs: '' },
    botName: '',
    persona: '',
    guidance: '',
    turnHint: DEFAULT_TURN_HINT,
    /** 每条用户消息末尾都带 turnHint（关掉后模型只在 system 段看到 systemHint） */
    turnHintEnabled: true,
    /** 拼进 system[0] 末尾的静态提醒（留空=不拼） */
    systemHint: DEFAULT_SYSTEM_HINT,

    // —— 新增：模型 API ——
    model: {
      baseUrl: 'https://api.deepseek.com',
      apiKey: '',
      model: 'deepseek-chat',
      temperature: 1.0,
      maxTokens: 2048,
      timeoutMs: 120000,
      stream: true,
      /** DeepSeek 思考模式：'disabled' | 'enabled'（其它家填 disabled 即可） */
      thinking: 'disabled',
      /** 自定义请求头 / 请求体附加字段（有些中转需要） */
      extraHeaders: {},
      extraBody: {},
      /** 最大工具循环步数：模型连着调工具时最多跑几轮 */
      maxSteps: 6,
      /**
       * 发完即收尾：这一步的 `qq_reply` 真的发出去了，就结束本轮，不再请求下一步。
       *
       * 默认 **关**。模型有时会先发一句「我去查一下」再调搜索，或者先发一条
       * 再发第二条；开了会在第一条发出去后直接收尾，后面的内容就丢了。
       * 什么时候能开：确认这个模型（或提示词）习惯「查完再一次性回复」之后，
       * 再在后台打开，能省掉「发完还要再问模型一句『还有吗』」的那次请求。
       * 只在本步**只调了 qq_reply**、发送成功、且没有失败/重试时收尾；
       * 调了别的工具（搜索、看图、表情……）不会停。
       */
      stopAfterSend: false,
      /**
       * 首步强制调工具。
       *
       * 用户实测（m11520）：@ 了机器人说「回复1」，模型直接在正文里写了个 `1`
       * 就结束，从头到尾没调 `qq_reply` —— 群里什么也没收到，还得去后台看才知道。
       *
       * 打开后在「被 @ / 私聊」的轮次里，**第一步**请求带上
       * `tool_choice: 'required'`，模型必须先调一次工具；第二步起才回到 `auto`，
       * 这时它可以选择继续调工具、也可以直接说完收尾。群聊里没 @ 机器人的轮次
       * 不受影响，仍然可以完全不调工具（正常的沉默）。
       *
       * 不是每个上游都认 `required`（DeepSeek 官方在思考模式下会 400，
       * 本机 chan 网关所有路由都只支持 auto/none）。认不了的组合会被记下来，
       * 之后不再白发 `required`，改为靠每条消息末尾的 prompt 提醒兜底
       * ——所以这个开关即使上游不认，也是有效的。
       *
       * 默认开：不加这句提醒时，模型很容易把答复直接写进正文（界面上看着像
       * 说了话，群里却一个字都没有）。想完全不管的可以关掉。
       */
      forceToolFirst: true,
      /**
       * 用量与花费的**计费单价**（元 / 百万 tokens）。
       *
       * 不写死：各家价格不同、同一家还会调价、中转站更是随便定。
       * 默认按 DeepSeek 官方 `deepseek-flash` 的**高峰时段**价
       * （https://api-docs.deepseek.com/zh-cn/quick_start/pricing ）：
       * 缓存命中 0.04、未命中 2、输出 8。
       *
       * 全填 0 = 不算钱（页面上显示"未设置单价"），只统计 token。
       */
      pricing: {
        currency: 'CNY',
        cacheHitPerM: 0.04,
        cacheMissPerM: 2,
        outputPerM: 8,
      },
      /**
       * 允不允许**模型自己**查用量/余额（`qq_channel_status` 工具）。
       *
       * 默认开：群里问「你今天花了多少」「你记得住我吗」时，模型能自己回答，
       * 不用人去翻后台。关掉后工具里这两块直接不出现。
       *
       * 注意这不影响网页后台 —— 后台是给人看的，永远能查。
       */
      selfStatus: true,
      /**
       * 识图。mode：
       *  · 'relay'  副模型先转述成文字，再把文字交给聊天模型（省 token，主模型不必支持视觉）
       *  · 'direct' 把图片直接塞进聊天模型的多模态消息（要主模型支持看图）
       *  · 'off'    不看图
       */
      vision: {
        mode: 'relay',
        baseUrl: '',
        apiKey: '',
        model: 'deepseek-chat',
        prompt:
          '请用中文客观描述这张图片的内容，包括画面主体、文字、以及能看出的上下文。不要评价，不要推测情绪。',
        maxImages: 3,
        maxBytes: 10485760,
        timeoutMs: 60000,
        /**
         * 这一轮最多等识图多久（毫秒）。
         *
         * 图要下载 + 调一次视觉模型，通常 1~3 秒。设 0 就是不等待、
         * 结果下一轮再补（但下一轮那条消息已经不在批次里了，很可能永远补不上）。
         */
        waitBeforeTurnMs: 10000,
        /**
         * 识图缓存（原插件 `vision.cache / vision.cacheLimit / vision.reuseOnebotCache`）。
         *
         * `cache:false` 每次都会重新调一遍视觉模型；`cacheLimit` 是按内容 sha256
         * 存的条目上限；`reuseOnebotCache:true` 会把老 onebot 的识图结果当种子借过来
         * ——那批描述是上一套 bot 识的图，可能带着用户不想带过来的内容，所以默认关。
         */
        cache: true,
        cacheLimit: 500,
        reuseOnebotCache: false,
        /**
         * 动图 / 视频抽帧。
         *
         * 视觉模型和绝大多数 OpenAI 兼容接口对 GIF 只取**第一帧**，视频干脆不认。
         * 打开后会把动图按时间抽几帧拼成一张网格图再送去识图，模型就能看懂"先这样、再那样"。
         *
         * `minFrames` 短动图至少看几帧（默认首/中/尾 3 帧）；
         * `maxFrames` 一张拼图最多几格（格子越多，单格越小、越糊，9 格是分辨率与信息量的平衡点）；
         * `intervalSec` 长动图每隔几秒再补一帧；
         * `video` 视频要不要也这么处理（需要 ffmpeg，没有就自动跳过，不会假装看过）；
         * `ffmpeg` ffmpeg 路径，留空 = 自动找 应用目录/tools、bin、PATH。
         */
        anim: {
          enabled: true,
          minFrames: 3,
          maxFrames: 9,
          intervalSec: 1.2,
          cellPx: 320,
          maxSheetPx: 1024,
          video: true,
          maxMB: 30,
          ffmpeg: '',
        },
      },
      /** 摘要 / 事实提炼用哪套（留空 = 跟主模型一致） */
      summary: { baseUrl: '', apiKey: '', model: '' },
    },

    // —— 新增：网页后台 ——
    console: {
      enabled: true,
      host: '127.0.0.1',
      port: 7788,
      /** 打开页面时自动跳转；关掉就只监听不弹窗 */
      open: true,
      /** 留空 = 不鉴权（只监听 127.0.0.1 时够用）；填了就要求 ?token= 或 Bearer */
      token: '',
      /** 调试追踪保留多少轮（内存 + 落盘） */
      traceLimit: 200,
      /**
       * 追踪文件保留几天（`data/trace/YYYY-MM-DD.jsonl`）。
       *
       * 按天分文件只是方便翻，不代表能无限攒。以前**永不删除**，
       * 跑一周就是几 MB 全在盘上 —— 而且启动时会整份读回内存，
       * 越跑越慢。启动时按这个天数清一次，0/负数按 7 天算。
       */
      traceKeepDays: 7,
      /**
       * 是否记录「模型调用追踪」（逐条看请求体 / 返回 / 工具结果）。
       *
       * **默认关**（用户 m13425）：每轮都会在内存留一条 entry、追加写一份 jsonl，
       * 一个群上千条消息就是几千条，内存和磁盘都跟着涨，而排查问题是偶发的。
       * 关掉后仍保留**轮次骨架**（收到几条、发了几条、失败与否）和用量记账
       * （token / 花费照常算），只是不存请求体、不写追踪文件。
       * 网页上随时可以打开，立刻生效、不用重启。
       */
      traceEnabled: false,
      /**
       * 群内的命令回执用 md 还是纯文本（用户 m00136）。
       *
       *  · `helpMarkdown`   —— 「#帮助」用 markdown（列表 + 引用，一条发完不拆）
       *  · `statusMarkdown` —— 「#状态」用 markdown
       *
       * **私聊永远纯文本**（QQ 私聊不支持 msg_type=2）。
       * 默认开（用户 m02276 明确）：回执排版本来就是照 md 样例定的，
       * 默认纯文本等于把定好的版式藏起来，要纯文本的人自己关。
       */
      helpMarkdown: true,
      statusMarkdown: true,
      /**
       * 「#状态」显示哪几项（用户 m00136：后台可以选择显示内容）。
       *
       * 全 false 就只剩「会话 / 本群聊天」两行；`summary` 只报**条数**，
       * 不把摘要正文贴出来。
       */
      statusShow: { session: true, connection: true, summary: true, usage: true },
      /**
       * 「#调用详情」：每轮结束把「工具调用 + 模型最后说的话」发到群里（默认关）。
       *
       * 群聊走 md、私聊走纯文本，整段一条、超长截断。内容和后台总览页
       * 「最近几轮」一致，排查"模型到底调了什么工具"用。
       */
      toolDetail: false,
      /**
       * 是否挂上「对话记录（原版）」页。
       *
       * 那个页面把记忆/摘要/定时都暴露成可写接口。不想多一个写入口就关掉，
       * 新版后台不受影响，只把入口显示成不可用。
       */
      classic: true,
    },

    /**
     * 机器人管理员（用户 m13425）。
     *
     * 管理员在群里发**命令**（前缀 `commandPrefix`），引擎直接执行并回执，
     * **不交给模型**；非管理员发同样的话就是一条普通消息，照常进模型。
     * 这样群里谁都能乱打字，但只有管理员能真让机器人闭嘴/换会话。
     *
     * `openids` 填 fill_openid（群主/群员的 openid 都能填），多个用逗号或换行分隔。
     * 留空 = 没人能用命令（功能等于关闭）。
     */
    admin: {
      enabled: true,
      openids: [],
      /**
       * 命令前缀。默认 `#`，可以改成 `/`、`!` 等单字符（多字符也支持）。
       * 中英文命令名都认：`#帮助` = `#help`。
       */
      prefix: '#',
      /**
       * 命令回执是否以「（仅管理员可见）」这类字样开头。默认 false，只回一句正常的确认。
       */
      quietAck: false,
    },

    group: {
      allMessages: true,
      mode: 'active',
      listMode: 'off',
      cooldownEnabled: false,
      cooldownSec: 2,
      rateLimitEnabled: false,
      maxPerHour: 200,
      threshold: 0.2,
      mediaOnlyReply: false,
      allow: [],
    },
    c2c: { mode: 'open', listMode: 'off', allow: [] },
    /** 默认每句都给模型（用户 m05806：先保证装上就能说话），熟了再改 rule。 */
    speak: { mode: 'always' },
    reply: {
      preferPassive: true,
      allowProactive: true,
      chunkChars: 500,
      maxPerTurn: 3,
      gapMs: 450,
      dedupeSec: 90,
      passiveWindowMin: 4.5,
      passiveMaxUses: 5,
      sendImages: true,
      maxImages: 3,
      maxFiles: 3,
    },
    media: { inbound: true, outbound: true, transcribe: true, maxMB: 50, keepFiles: 600 },
    timing: {
      c2cDelaySec: 3,
      groupDelaySec: 5,
      mentionDelaySec: 2,
      coldCheckMin: 4,
      coldIdleMin: 4,
      coldMaxAgeMin: 30,
      coldGapMin: 5,
      coldFreshSec: 30,
      maxWaitSec: 30,
    },
    steer: true,
    memes: {
      enabled: true,
      perGroup: true,
      maxPerGroup: 200,
      promptLimit: 8,
      recentShown: 4,
    },
    memory: {
      enabled: true,
      limit: 5000,
      perScopeLimit: 800,
      recallLimit: 12,
      maxInjectPerScope: 6,
      recallSkipMin: 5,
      unansweredEnabled: true,
      unansweredLimit: 10,
      recapLimit: 30,
      unansweredScan: 60,
      maxFactsPerPerson: 40,
      personFactInject: 4,
      rosterLimit: 50,
      rosterInject: 8,
      rosterEnabled: false,
      /**
       * 每轮结束把这一批消息原样记成「流水」（`kind:'event'`）。
       *
       * **默认关**。原因：有了 `qq_lookup{what:'chat'}` 之后，再记一份流水是重复的
       * —— 存档里本来就有原话、时间、说话人，而流水只能记个摘要（80 字截断），
       * 搜起来反而更累，还会挤占记忆库配额（`limit` / `perScopeLimit`），
       * 把真正有用的 fact/pref 挤出去。真机上表现就是"记忆里全是流水账"。
       * 需要的老行为把这项打开即可（原插件的默认值是 true）。
       */
      writeOnTurnEnd: false,
    },
    archive: { enabled: true, segmentMB: 1, pageSize: 300, raw: true },
    reminder: { enabled: true, advanceSec: 10, mergeSec: 60, maxPerOwner: 3, maxHistory: 200 },
    session: {
      maxMessages: 100,
      reviveGraceSec: 15,
      idleDisposeMin: 30,
      snapshotCount: 8,
      /**
       * 冻结 system[1]（用户 m03632）。
       *
       * system[1]（会话上下文快照）是整段请求里**唯一的缓存断点**：摘要一封卷、
       * 表情库多一张、旧卷并进纪要，它就会变，而它后面的历史消息和 tools 全部
       * 要按未命中价重算一遍。实测一次摘要更新能把命中率从 ~100% 打到 34.5%。
       *
       * 打开后：system[1] 只在会话开头写一次，之后整段冻结，直到会话轮转
       * （换会话/静音后恢复）才重建。代价是本会话内模型看不到中途更新的摘要 ——
       * 但历史里有完整对话，细节还能用 qq_lookup 查，默认配置下会话轮转
       * （100 条）常常比摘要（180 条 / 60 轮）还勤，所以这个代价很少真正发生。
       */
      freezeContext: true,
    },
    summary: {
      enabled: true,
      // 真机跑下来的实际触发值：180 条对话或 60 轮对话，满足其一就压
      everyTurns: 60,
      everyMessages: 180,
      byMessages: true,
      sealBeforeRotate: true,
      /**
       * 转轮前至少攒够这么多条才压摘要（用户 m06616：不足 60 条不压）。
       * 0 = 每次转轮都压。
       */
      sealMinMessages: 60,
      inputLines: 200,
      maxChars: 800,
      extractFacts: true,
      // firstTurn 已废弃（2026-12-06）：长期摘要只放 system[1]，首轮不再往 user 里重复。
      // 配置里留着这个键也不影响（不读）。
      sealAt: 0.9,
      maxVolumes: 500,
      /**
       * **封卷阈值**（用户 m03002 的算法要它和 `maxChars` 一起看）。
       *
       * 0.9 表示 800 字涨到 720 字才封；配合「每批新增最多 200 字」，
       * 一卷要攒 4 批（`everyMessages=180` → 约 720 条消息）才封，
       * 而不是像旧版那样第一批就写满 800。
       */
      // ——「更早的纪要」（摘要的摘要）——
      // 长期摘要只装最近一段；老卷攒够 epochEvery 卷，就再压成一段"更早的纪要"进上下文。
      // 段数超过 epochMax 时，把最老的 epochMerge 段再合并成一段（对数增长，聊多久都不会爆）。
      epochEnabled: true,
      /**
       * **封一卷立刻压一段纪要**（用户 m03002 的算法）。
       *
       * 以前是 4（配置里 3）：要攒够几卷才压，中间那几卷既不在纪要、也不在
       * 当前摘要里，模型完全看不见。改成 1 之后，封卷 → 压纪要 → 进上下文
       * 是一条连续的流水，没有空档。
       */
      epochEvery: 1,
      /** 最多保留几段纪要（超出时把最老的几段再合并，见 epochMerge）。 */
      epochMax: 6,
      /** **上下文里只带最近几段纪要**（用户 m03002：最多发几条最近的，设置里能改）。 */
      epochInject: 4,
      epochMerge: 3,
      epochChars: 150,
      skipBefore: '',
      prompt: '',
      promptPlain: '',
      promptWithFacts: '',
      timeoutMs: 60000,
    },
    recall: { scan: 30 },
    /**
     * 模型能用的「手」。
     *
     * 原插件靠宿主 DSH 提供 `read/write/read_image/grep/glob/web_search/web_fetch`
     * （见 `_extract/dsh-qq-channel/lib/agent-tools.js` 的 `DEFAULT_KEEP_TOOLS`），
     * 独立版没有宿主，所以自己实现这几个，并且自己把边界划死：
     *
     *  · `fs`   —— 只能碰 `<数据目录>/workspace` 这一个目录，软链接逃逸也会被挡；
     *  · `web`  —— 只放行公网，内网/回环/云元数据地址一律拒绝（防止被群友当探针）；
     *  · `see`  —— 让聊天模型**本轮**亲眼看指定的图，轮次结束就从上下文里摘掉；
     *  · `forget` —— 删记忆、删人物档案里的事实。
     *
     * 默认全开但只给最小权限：`fs` 不能执行命令、不能改 workspace 之外的东西。
     */
    tools: {
      fs: {
        enabled: true,
        /** 空 = `<数据目录>/workspace` */
        workspace: '',
        /** 单次读多少字节（超出按行截断） */
        maxReadKB: 512,
        /** 单次写多少字节 */
        maxWriteKB: 512,
        /** glob/grep 最多扫多少个文件 */
        maxScan: 400,
      },
      web: {
        enabled: true,
        /** 留空 = 内置 DuckDuckGo；填了就当 SearXNG 之类的 JSON 接口用 */
        searchEndpoint: '',
        timeoutMs: 20000,
        maxKB: 1024,
      },
      see: { enabled: true },
      forget: { enabled: true },
    },
  };
}

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

/** 深合并：`base` 打底，`over` 覆盖；数组整体替换（不逐项合并）。 */
export function deepMerge(base, over) {
  if (!isObj(base) || !isObj(over)) return over === undefined ? base : over;
  const out = { ...base };
  for (const [k, v] of Object.entries(over)) {
    if (v === undefined) continue;
    out[k] = isObj(v) && isObj(base[k]) ? deepMerge(base[k], v) : v;
  }
  return out;
}

function readJson(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

/**
 * 原插件的平铺键 → 独立版的新位置。
 *
 * `model.visionMode` / `model.visionModel` / `summary.model` 在原插件里是真实生效的键，
 * 独立版把它们收进了 `model.vision.*` / `model.summary.model`。问题在于用户搬过来的
 * `config/default.json` 里**还带着**这几个平铺键：
 *
 *   · 保存时 `normalize()` 把平铺键删掉，写进 `config.json` 的只有新键；
 *   · 下次 `loadConfig()` 又把 `default.json` 并进来，平铺键又回来了；
 *   · 于是 `visionMode:"relay"` 把用户刚存的 `vision.mode:"direct"` 覆盖回 relay
 *     —— 表现就是「设置页改成模型直接看，保存、重启，又变回转述」。
 *
 * 所以平铺键必须在**合并之前**、在每一层（出厂设置 / 用户配置）里各自迁移掉，
 * 合并顺序才有意义：用户配置 > 出厂设置 > 内置默认值。
 *
 * `modeWins` 保留旧行为：`normalize()` 直接收到带平铺键的配置时，平铺值优先。
 */
function migrateLegacyKeys(c, { modeWins = false } = {}) {
  if (!isObj(c)) return c;
  const m = c.model;
  if (isObj(m)) {
    if (m.visionMode !== undefined) {
      if (!isObj(m.vision)) m.vision = {};
      const mode = String(m.visionMode);
      const cur = String(m.vision.mode ?? '');
      if (['relay', 'direct', 'off'].includes(mode) && (modeWins || !cur)) m.vision.mode = mode;
      delete m.visionMode;
    }
    if (m.visionModel !== undefined) {
      if (!isObj(m.vision)) m.vision = {};
      if (!String(m.vision.model ?? '').trim() && String(m.visionModel ?? '').trim()) {
        m.vision.model = String(m.visionModel);
      }
      delete m.visionModel;
    }
  }
  if (isObj(c.summary) && c.summary.model !== undefined) {
    const legacy = c.summary.model;
    /**
     * `m` 可能是 undefined：老配置里 `summary` 是顶级对象、而 `model` 整个没有
     * （原插件某个版本就是这样），`isObj(m)` 为 false，上面所有 `m.*` 的写入都被跳过。
     * 这里必须先补出 `c.model`，否则 `m.summary` 直接在 undefined 上取属性 ——
     * 启动即 `TypeError: Cannot read properties of undefined (reading 'summary')`，
     * 而且是在**读配置**阶段炸，用户连后台都进不去。
     */
    if (!isObj(c.model)) c.model = {};
    const m2 = c.model;
    if (!isObj(m2.summary)) m2.summary = {};
    if (!String(m2.summary.model ?? '').trim()) m2.summary.model = String(legacy ?? '');
    delete c.summary.model;
  }
  return c;
}

/**
 * 载入配置。
 *
 * 首次启动：把 `config/default.json`（用户真机数据）复制成 `config/config.json`，
 * 之后所有修改都写 `config.json`，`default.json` 只当"出厂设置"。
 */
export function loadConfig({ configFile = CONFIG_FILE, defaultFile = DEFAULT_CONFIG_FILE } = {}) {
  fs.mkdirSync(path.dirname(configFile), { recursive: true });
  let seed = readJson(defaultFile, null);
  if (!seed) seed = {};
  // 平铺键先迁移成新键，合并之后 `normalize()` 就不会再被它们覆盖（见上）
  seed = migrateLegacyKeys(seed);
  if (!fs.existsSync(configFile)) {
    writeJsonAtomic(configFile, deepMerge(builtinDefaults(), seed));
  }
  const raw = migrateLegacyKeys(readJson(configFile, {}) ?? {});
  const merged = deepMerge(deepMerge(builtinDefaults(), seed), raw);
  return { config: normalize(merged), file: configFile };
}

/** 归一化：把能确定类型的东西钉死，避免后面每处都要 Number()/Boolean()。 */
export function normalize(c) {
  const n = deepMerge(builtinDefaults(), c);
  n.enabled = n.enabled !== false;
  n.sandbox = n.sandbox === true;
  n.appId = String(n.appId ?? '').replace(/[\u200b-\u200f\u202a-\u202e\ufeff\u00a0\s]/g, '');
  n.appSecret = String(n.appSecret ?? '').replace(/[\u200b-\u200f\u202a-\u202e\ufeff\u00a0\s]/g, '');
  n.botName = String(n.botName ?? '').trim();

  const m = n.model;
  m.baseUrl = String(m.baseUrl ?? '').trim().replace(/\/+$/, '');
  m.apiKey = String(m.apiKey ?? '').trim();
  m.model = String(m.model ?? '').trim();
  m.temperature = Number(m.temperature);
  if (!Number.isFinite(m.temperature)) m.temperature = 1;
  m.maxTokens = Math.max(1, Number(m.maxTokens) || 2048);
  m.timeoutMs = Math.max(5000, Number(m.timeoutMs) || 120000);
  m.stream = m.stream !== false;
  m.maxSteps = Math.max(1, Math.min(20, Number(m.maxSteps) || 6));
  m.stopAfterSend = m.stopAfterSend === true;
  m.forceToolFirst = m.forceToolFirst === true;
  m.thinking = m.thinking === 'enabled' ? 'enabled' : 'disabled';
  /**
   * 计费单价：允许 0（= 不算钱），但必须是有效数字。
   * `currency` 只认 CNY/USD，别家的币种走 CNY 的符号会误导，所以锁死这两个。
   */
  if (!m.pricing || typeof m.pricing !== 'object') m.pricing = {};
  for (const k of ['cacheHitPerM', 'cacheMissPerM', 'outputPerM']) {
    const v = Number(m.pricing[k]);
    m.pricing[k] = Number.isFinite(v) && v >= 0 ? v : 0;
  }
  m.pricing.currency = m.pricing.currency === 'USD' ? 'USD' : 'CNY';
  m.selfStatus = m.selfStatus !== false;

  const v = m.vision;
  /**
   * 老插件留下的平铺键兜底。
   *
   * 正常路径在 `loadConfig()` 里已经迁移过了（而且是在合并**之前**迁移的，
   * 否则 default.json 里的 `visionMode` 会每次启动都把用户改的值覆盖回去）。
   * 这里保留一份，是为了 `normalize()` 被单独调用时行为不变。
   */
  migrateLegacyKeys(n, { modeWins: true });
  v.mode = ['relay', 'direct', 'off'].includes(v.mode) ? v.mode : 'relay';
  v.baseUrl = String(v.baseUrl ?? '').trim().replace(/\/+$/, '');
  v.apiKey = String(v.apiKey ?? '').trim();
  v.model = String(v.model ?? '').trim();
  v.maxImages = Math.max(1, Number(v.maxImages) || 3);
  v.maxBytes = Math.max(1024, Number(v.maxBytes) || 10485760);
  v.timeoutMs = Math.max(5000, Number(v.timeoutMs) || 60000);
  v.waitBeforeTurnMs = Math.max(0, Number(v.waitBeforeTurnMs ?? 10000));
  /**
   * 动图抽帧。`enabled:false` 就完全退回"只认第一帧"的老行为。
   * 帧数是**硬上限**：接口对单张图有大小限制，9 格以上单格就糊到看不出动作了。
   */
  if (!v.anim || typeof v.anim !== 'object') v.anim = {};
  v.anim.enabled = v.anim.enabled !== false;
  v.anim.minFrames = Math.max(1, Math.min(12, Number(v.anim.minFrames) || 3));
  v.anim.maxFrames = Math.max(2, Math.min(16, Number(v.anim.maxFrames) || 9));
  if (v.anim.maxFrames < v.anim.minFrames) v.anim.maxFrames = v.anim.minFrames;
  v.anim.intervalSec = Math.max(0.2, Math.min(30, Number(v.anim.intervalSec) || 1.2));
  v.anim.cellPx = Math.max(64, Math.min(512, Number(v.anim.cellPx) || 320));
  v.anim.maxSheetPx = Math.max(256, Math.min(2048, Number(v.anim.maxSheetPx) || 1024));
  v.anim.video = v.anim.video !== false;
  v.anim.maxMB = Math.max(1, Math.min(200, Number(v.anim.maxMB) || 30));
  v.anim.ffmpeg = String(v.anim.ffmpeg ?? '').trim();

  /**
   * `0` 表示"随便挑一个空闲端口"，要原样留着。
   * 写成 `Number(port) || 7788` 会把 0 吃掉，于是自检脚本想用随机端口却全挤到 7788。
   */
  n.console.port = n.console.port === 0 ? 0 : Math.max(1, Math.min(65535, Number(n.console.port) || 7788));
  n.console.host = String(n.console.host || '127.0.0.1');
  n.console.traceLimit = Math.max(20, Number(n.console.traceLimit) || 200);
  n.console.traceKeepDays = Math.max(1, Number(n.console.traceKeepDays) || 7);
  n.console.traceEnabled = n.console.traceEnabled === true;
  n.console.helpMarkdown = n.console.helpMarkdown === true;
  n.console.statusMarkdown = n.console.statusMarkdown === true;
  n.console.toolDetail = n.console.toolDetail === true;
  /**
   * `#状态` 显示项。缺省全开；显式 `false` 才关。
   * （外来配置里这一块可能整个缺失，也不能是 null/数组。）
   */
  if (!n.console.statusShow || typeof n.console.statusShow !== 'object' || Array.isArray(n.console.statusShow)) {
    n.console.statusShow = {};
  }
  for (const k of ['session', 'connection', 'summary', 'usage']) {
    n.console.statusShow[k] = n.console.statusShow[k] !== false;
  }

  /**
   * 管理员段。`openids` 允许逗号/空白/换行分隔——用户从网页复制一串 id 进来
   * 是最常见的用法，要求他逐个加引号不现实。
   */
  if (!n.admin || typeof n.admin !== 'object') n.admin = {};
  n.admin.enabled = n.admin.enabled !== false;
  const adminRaw = n.admin.openids;
  n.admin.openids = (Array.isArray(adminRaw) ? adminRaw : String(adminRaw ?? '').split(/[\s,，、;；]+/))
    .map((x) => String(x ?? '').replace(/[\u200b-\u200f\u202a-\u202e\ufeff\u00a0\s]/g, ''))
    .filter(Boolean);
  n.admin.prefix = String(n.admin.prefix ?? '#').trim() || '#';
  n.admin.quietAck = n.admin.quietAck === true;

  n.reply.chunkChars = Math.max(1, Number(n.reply.chunkChars) || 500);
  n.reply.maxPerTurn = Math.max(1, Number(n.reply.maxPerTurn) || 3);
  n.reply.gapMs = Math.max(0, Number(n.reply.gapMs) || 0);
  n.reply.maxImages = Math.max(0, Number(n.reply.maxImages) || 0);
  n.reply.maxFiles = Math.max(0, Number(n.reply.maxFiles) || 0);
  n.session.snapshotCount = Math.max(1, Number(n.session.snapshotCount) || 8);
  // system[1] 冻结默认开；显式写 false 才关（旧配置里没这项 → 保持开启）
  n.session.freezeContext = n.session.freezeContext !== false;
  /**
   * 0 = 永不轮转（原插件 `lib/index.js:1096-1097` 的语义）。
   * 以前写 `Math.max(10, ...||100)`，0 被夹成 10，配置项等于失效。
   * 空串/非数字仍然回落到默认 100，别让手滑变成"永不轮转"。
   */
  const maxMsgRaw = n.session?.maxMessages;
  n.session.maxMessages =
    maxMsgRaw === '' || maxMsgRaw === null || maxMsgRaw === undefined || !Number.isFinite(Number(maxMsgRaw))
      ? 100
      : Math.max(0, Math.floor(Number(maxMsgRaw)));
  // 新会话首轮的回顾参数：负数夹到 0（0 = 不限）；空串/非数字回落到默认值，别让手滑把回顾整段吞掉
  const clampCount = (v, fallback) => {
    if (v === '' || v === null || v === undefined) return fallback;
    const num = Number(v);
    return Number.isFinite(num) ? Math.max(0, Math.floor(num)) : fallback;
  };
  n.memory.unansweredEnabled = n.memory.unansweredEnabled !== false;
  n.memory.unansweredLimit = clampCount(n.memory.unansweredLimit, 10);
  n.memory.recapLimit = clampCount(n.memory.recapLimit, 30);
  n.memory.unansweredScan = Math.max(2, clampCount(n.memory.unansweredScan, 60));

  // —— 模型自带工具（文件 / 联网 / 看图 / 删记忆）——
  const t = n.tools;
  t.fs.enabled = t.fs.enabled !== false;
  t.fs.workspace = String(t.fs.workspace ?? '').trim();
  t.fs.maxReadKB = Math.max(16, Math.min(8192, Number(t.fs.maxReadKB) || 512));
  t.fs.maxWriteKB = Math.max(16, Math.min(8192, Number(t.fs.maxWriteKB) || 512));
  t.fs.maxScan = Math.max(20, Math.min(5000, Number(t.fs.maxScan) || 400));
  t.web.enabled = t.web.enabled !== false;
  t.web.searchEndpoint = String(t.web.searchEndpoint ?? '').trim();
  t.web.timeoutMs = Math.max(2000, Math.min(120000, Number(t.web.timeoutMs) || 20000));
  t.web.maxKB = Math.max(64, Math.min(8192, Number(t.web.maxKB) || 1024));
  t.see.enabled = t.see.enabled !== false;
  t.forget.enabled = t.forget.enabled !== false;

  n.timing.maxWaitSec = Math.max(1, Number(n.timing.maxWaitSec) || 30);
  n.summary.maxChars = Math.max(80, Number(n.summary.maxChars) || 800);
  /**
   * 转轮前至少攒够多少条才压摘要（用户 m06616）。
   * 留空 / 非法 / 负数 → 60；0 = 每次转轮都压（想关就用 sealBeforeRotate）。
   */
  {
    const raw = n.summary.sealMinMessages;
    const num = Number(raw);
    n.summary.sealMinMessages =
      raw === '' || raw === undefined || raw === null || !Number.isFinite(num) || num < 0
        ? 60
        : Math.min(2000, Math.round(num));
  }
  /**
   * 本批新增字数上限（用户 m03002 的增量摘要）。
   * `0` / 缺省 = 总上限的 1/4（800 → 200 字）；负数 = 不限（关掉增量约束）。
   */
  const incRaw = Number(n.summary.incrementChars);
  n.summary.incrementChars =
    Number.isFinite(incRaw) && incRaw < 0 ? -1 : Math.max(1, incRaw || Math.round(n.summary.maxChars / 4));
  n.summary.epochEvery = Math.max(1, Number(n.summary.epochEvery) || 1);
  n.summary.epochMax = Math.max(1, Number(n.summary.epochMax) || 6);
  n.summary.epochInject = Math.max(1, Number(n.summary.epochInject) || 4);
  n.summary.epochMerge = Math.max(2, Number(n.summary.epochMerge) || 3);
  n.summary.epochChars = Math.max(80, Number(n.summary.epochChars) || 150);

  /**
   * 枚举值钉死，防止手改配置/老配置写进不认识的取值。
   *
   * 取值全部照原插件 `_extract\dsh-qq-channel\lib\config.js`：
   *  · `group.mode`     : 'mention' | 'assist' | 'active'  (:747，默认 active)
   *  · `listMode`       : 'off' | 'whitelist' | 'blacklist' (:754 / :779)
   *  · `c2c.mode`       : 'open' | 'disabled'              (:776)
   *  · `speak.mode`     : 'rule' | 'always'                (:790)
   * 早期独立版用过 `off`(c2c) / `allow`+`deny`(listMode)，这里一并接住。
   */
  const pickEnum = (value, allowed, fallback) => {
    const v = String(value ?? '').trim();
    return allowed.includes(v) ? v : fallback;
  };
  // `off` 不在原插件枚举里，但早期独立版设置页给过这个选项；
  // 用户选了"关闭"就该真的关闭，所以保留它（engine.allowed() 里有对应分支），
  // 其余不认识的值才回落到原插件默认值。
  n.group.mode = pickEnum(n.group.mode, ['mention', 'assist', 'active', 'off'], 'active');
  n.group.listMode = pickEnum(
    { allow: 'whitelist', deny: 'blacklist' }[n.group.listMode] ?? n.group.listMode,
    ['off', 'whitelist', 'blacklist'],
    'off',
  );
  n.c2c.mode = pickEnum(n.c2c.mode === 'off' ? 'disabled' : n.c2c.mode, ['open', 'disabled'], 'open');
  n.c2c.listMode = pickEnum(
    { allow: 'whitelist', deny: 'blacklist' }[n.c2c.listMode] ?? n.c2c.listMode,
    ['off', 'whitelist', 'blacklist'],
    'off',
  );
  n.speak.mode = pickEnum(n.speak.mode, ['rule', 'always'], 'always');
  n.group.allow = Array.isArray(n.group.allow) ? n.group.allow.map(String) : [];
  n.c2c.allow = Array.isArray(n.c2c.allow) ? n.c2c.allow.map(String) : [];

  return n;
}

export function saveConfig(config, file = CONFIG_FILE) {
  writeJsonAtomic(file, config);
  return file;
}

/**
 * 名单判断（原插件 `listAllows`）。
 *
 * 取值跟原插件保持一致：`off` / `whitelist` / `blacklist`
 * （原插件 `config.js:754` 的 `Schema.union(['off','whitelist','blacklist'])`）。
 * `allow` / `deny` 是早期独立版用过的写法，留着兼容老配置文件。
 * 名单为空 = 不限制（跟原插件一致）。
 */
export function listAllows(mode, list, id) {
  const m = String(mode ?? 'off').trim();
  if (!m || m === 'off') return true;
  const arr = Array.isArray(list) ? list.map((x) => String(x)) : [];
  if (!arr.length) return true;
  const hit = arr.includes(String(id));
  if (m === 'whitelist' || m === 'allow') return hit;
  if (m === 'blacklist' || m === 'deny') return !hit;
  return true;
}

/**
 * 把一个"配置里写的目录"解析成绝对路径，保证整个文件夹换位置/换电脑还能用：
 *
 *  · 空 = 用默认（应用目录下的 data/…）；
 *  · 相对路径 = 相对 `base`（数据根目录 / 应用目录），**不判断是否存在**，
 *    因为首次启动时目录本来就还没建；
 *  · 绝对路径 = 原样用；但这台机器上不存在时（多半是配置从别的电脑拷来的），
 *    回落到默认目录并提示一次，而不是把新数据写到别处或直接崩掉。
 */
const warnedDirs = new Set();
function resolvePortableDir(configured, fallback, label, base = APP_ROOT) {
  const raw = String(configured ?? '').trim();
  if (!raw) return fallback;
  const isAbs = path.isAbsolute(raw);
  const target = isAbs ? path.resolve(raw) : path.resolve(base, raw);
  if (!isAbs) return target;
  if (fs.existsSync(target)) return target;
  if (!warnedDirs.has(target)) {
    warnedDirs.add(target);
    console.log(`  ⚠ 配置里的${label} ${raw} 在这台机器上不存在，改用 ${fallback}`);
  }
  return fallback;
}

/**
 * 数据目录下的各个分项（原插件 `pickDir` 的等价物）。
 *
 * 注意 `memory` 的默认值是**数据根目录本身**（老数据就放在根上的 `memory.json`），
 * 不是 `data/memory/` 子目录——这样把原插件的 `data/` 整个拷过来就能直接读。
 */
export function resolveDirs(config) {
  const root = resolvePortableDir(config.storageDir, DATA_DIR, '数据目录');
  const pick = (configured, fallback, label = '数据子目录') =>
    // 子目录的相对路径按**数据根目录**算：整份 data/ 拷走时它们跟着走
    resolvePortableDir(configured, fallback, label, root);
  return {
    root,
    /** MemoryStore 的 dir（它在里面放 memory.json / summaries.json / summary-history/） */
    memory: pick(config.paths?.memory, root),
    memes: pick(config.paths?.memes, path.join(root, 'memes')),
    vision: pick(config.paths?.vision, path.join(root, 'vision')),
    media: pick(config.paths?.media, path.join(root, 'media')),
    logs: pick(config.paths?.logs, path.join(root, 'logs')),
    trace: path.join(root, 'trace'),
    archive: pick(config.paths?.logs, path.join(root, 'logs')),
    /**
     * 模型的「手」能碰的地方。**只有这一个目录**，不能配到别处去：
     * 它是沙箱根，不是普通路径。想让它读别的文件，就让人把文件放到这里。
     */
    workspace: path.join(root, 'workspace'),
  };
}
