/**
 * 工具定义（OpenAI function-calling 格式）。
 *
 * ## 为什么这些文案写得这么啰嗦
 *
 * 提示词里能塞的说明是有限的，而工具描述是**每轮都在、但只算一次缓存**的位置。
 * 把"什么时候该用、参数怎么填、填错会怎样"全写在这里，比写进 system 更划算：
 *  · system 越长，每轮注入的易变内容就越容易被挤掉；
 *  · 工具描述是稳定的（缓存友好），而且模型在**要调用时**才读，注意力更集中。
 *
 * ## 缓存约束（重要）
 *
 * 工具数组的顺序、文案、schema 结构**必须恒定**。模型服务端的前缀缓存是
 * 从第一个 token 开始逐块比对的，`tools` 排在最前面——这里改一个字，
 * 后面整个对话前缀全部失效，缓存命中率直接归零。
 *
 * 所以：
 *  · 不要在描述里拼任何**随时间变化**的东西（时间、计数、随机 id）；
 *  · 不要因为某次配置变化就重排工具；
 *  · 需要按配置变化的只有「开关类工具在不在」和「几个数字上限」，
 *    这些改一次就固定下来，不会每轮变。
 */

import { WRITABLE_KINDS, KIND_LABEL } from './lib/memory.js';

/** 统一的输出 schema（我们的执行器返回纯文本）。 */
const TEXT_OUTPUT = {
  type: 'object',
  properties: { text: { type: 'string' } },
  additionalProperties: true,
};

/**
 * 生成工具列表。
 *
 * @param {object} config 归一化后的配置
 * @returns {Array<{type:'function', function:{name:string,description:string,parameters:object}}>}
 */
export function buildTools(config) {
  const list = [];

  list.push(replyTool(config));
  list.push(rememberTool());
  if (config.memory?.enabled !== false) list.push(groupTool());
  list.push(lookupTool());
  list.push(recallTool());
  if (config.memes?.enabled !== false) list.push(memeTool());
  if (config.reminder?.enabled !== false) list.push(remindTool());
  if (config.tools?.forget?.enabled !== false) list.push(forgetTool());
  if (config.tools?.see?.enabled !== false) list.push(seeTool());
  if (config.tools?.fs?.enabled !== false) list.push(fsTool(config));
  if (config.tools?.web?.enabled !== false) {
    list.push(webFetchTool(config));
    list.push(webSearchTool(config));
  }
  list.push(statusTool());

  return list.map((t) => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.parameters },
  }));
}

/**
 * `qq_reply` —— 唯一的发言出口。
 *
 * 原插件里这条规矩写死在 guidance 里，这里再在描述里强调一遍：
 * 模型最容易犯的错就是"把话写在正文里"，结果群里什么都没收到。
 */
function replyTool(config) {
  const properties = {
    text: {
      type: 'string',
      description:
        '要说的话，原样发出。消息之间用 blank line（空行，即 `\\n\\n`）= 两条独立消息；单个 newline（换行，即 `\\n`）只是同一段里的换行。' +
        '想「一句一条」又懒得留空行，就传 `splitLines:true`（按 newline 拆）。超字数自动切块。留空=只发图片。别写「（不回复）」这类旁白。',
    },
    at: {
      type: 'string',
      description:
        '@ 谁的 openid（不是昵称/QQ 号）：从【这几条消息里的人】抄那串字母数字。' +
        '点名回答、道谢、提醒、消息飞快时说清对象用；日常闲聊别 @。多个用英文逗号隔开，最多 5 个。' +
        '@ 会拼在正文最前、同一条发出；text 里自己写「@某某」不是真 @。',
    },
    markdown: {
      type: 'boolean',
      description:
        '用 Markdown 排版（仅群聊；私聊自动降级纯文本）。适合清单/表格/代码块，闲聊别用。空行处理见 split。',
    },
    split: {
      type: 'boolean',
      description:
        'text 里的 blank line（空行，即 `\\n\\n`）要不要拆成多条。不填=自动（普通文本拆；markdown:true 不拆，md 靠空行分段）；true/false 强制。' +
        '超单条上限仍按字数切。',
    },
    splitLines: {
      type: 'boolean',
      description:
        'true=**每个 newline（换行 `\\n`）都拆成一条**（一行一条），单个 `\\n` 不再算同一段里的换行。' +
        '想连发几条、又怕空行写错时用它；与 split 互斥，传了它就不看 blank line 规则。',
    },
    silent: {
      type: 'boolean',
      description:
        'true = **这条不发**，用来表达"我看到了，但这时候不该开口"。' +
        '被强制调工具、可你又判断不该说话时用它：工具算调过了，群里什么也不会收到。' +
        '调了它就等于**本轮到此结束**（不用再补一句"保持沉默"）。其它参数都会被忽略。不填=正常发言。',
    },
  };

  if (config.reply?.sendImages !== false) {
    properties.images = {
      type: 'array',
      items: { type: 'string' },
      description:
        `要发的图：写【图片编号】id（图片文件名前缀，跨轮有效），或本地路径 / http(s) URL。` +
        `每张各发一条，最多 ${Number(config.reply?.maxImages ?? 3)} 张。`,
    };
  }
  if (config.memes?.enabled !== false) {
    properties.memes = {
      type: 'array',
      items: { type: 'string' },
      description:
        '表情 id（如 "m3"），只能从「表情包库（本群…）」清单里挑、别编；每个各发一条，和文字分开。',
    };
  }
  if (config.media?.outbound !== false) {
    properties.files = {
      type: 'array',
      items: { type: 'string' },
      description:
        '本地文件路径，只能发工作区里的：先用 `fs{action:"write"}` 写成文件（如 `清单.md`），再填**同一路径**。' +
        '适合 >900 字的长文案/清单/代码，短消息直接写 text。每个各发一条，' +
        `最多 ${Number(config.reply?.maxFiles ?? 3)} 个，单文件 ≤${Number(config.media?.maxMB ?? 50)}MB。`,
    };
  }

  properties.recallAfter = {
    type: 'number',
    description:
      '发出后多少秒自动撤回（1~100）。适合临时内容、马上要改口的话；从发送成功起算，官方撤回时限 2 分钟。不填=不撤回。',
  };

  properties.endTurn = {
    type: 'boolean',
    description:
      '发完这一条就结束本轮（可选，省一次请求）：消息照常发出，发成功后本轮立刻收尾，不用再写「（已回复）」之类的正文。' +
      '和要发的话**放在同一次调用**里；如果只是想收尾、不再发东西，可以单独调 qq_reply{endTurn:true}（不会发出任何内容）。' +
      '只在本条确实发出后生效；没发出去（失败/重试）时不会结束。不填=false。',
  };

  return {
    name: 'qq_reply',
    description:
      '发言的唯一出口：群友只看得见这里发出去的内容，正文里写的字不会发出。\n' +
      '· 想说：调它，text 填要说的话；**说完了可以传 endTurn:true 直接收尾（可选，省一次请求）**，和要发的话放在同一次调用里；\n' +
      '· 不想说：不调，直接结束（沉默是允许的）；只想显式收尾可单独调 qq_reply{endTurn:true}，不会发出内容；\n' +
      '· 一轮可多次，但同一句话只调一次；\n' +
      '· 要连说几句就放进同一次调用：用 blank line（空行）隔开，或传 `splitLines:true` 按 newline 拆——别一句一次调用，每多调一次工具，整段上下文都要重发一遍；\n' +
      '· 调完立刻发出，发错只能撤回，说之前想清楚；网络抖动第一次失败时会等自动重试结果再回执（最多几秒），别急着判断"没发出去"。\n' +
      '图片/表情/文件见各参数。',
    parameters: { type: 'object', properties, additionalProperties: false },
  };
}

function rememberTool() {
  return {
    name: 'qq_remember',
    description:
      '记一件值得长期记住的事（跨会话有效，重启也在）。\n' +
      '该记：群友的身份/偏好/近况（"阿杰住杭州"）、群规、你答应过的事。\n' +
      '不该记：一次性闲聊、对话里直接能看出来的、别人隐私。\n' +
      '记之前先在【我记得的事】/档案里扫一眼，别把同一件事换个说法再记一遍（意思一样会被挡回来）。\n' +
      '按群隔离——这里记的别的群看不到；填了 about 的人物档案跨群通用。',
    parameters: {
      type: 'object',
      properties: {
        text: {
          type: 'string',
          description: '要记的事，一句话，第三人称。例如「阿杰说他住杭州，养了只橘猫」。',
        },
        kind: {
          type: 'string',
          enum: [...WRITABLE_KINDS],
          description:
            '类型：' +
            WRITABLE_KINDS.map((k) => `${k}（${KIND_LABEL[k] ?? k}）`).join('、') +
            '。拿不准填 fact。',
        },
        about: {
          type: 'string',
          description: '关于谁的 openid（可选）：填了同时写进那人档案，任何群聊到都记得。',
        },
      },
      required: ['text'],
      additionalProperties: false,
    },
  };
}

function groupTool() {
  return {
    name: 'qq_group',
    description:
      '写本群档案（长期设定，重启也在，群友看不到）。\n' +
      'name 群名/称呼；culture 风气、黑话、梗；notice 规矩、公告、长期约定。\n' +
      '只改传的项，传空串=清掉。只写群里明确说过/反复出现的设定，别凭一两次闲聊给人设。\n' +
      '写的内容下一轮出现在【本群档案】，不用重复口述。私聊调用会报错。',
    parameters: {
      type: 'object',
      properties: {
        name: { type: 'string', description: '群名 / 称呼（≤60 字）' },
        culture: { type: 'string', description: '群的风气、黑话、梗（≤300 字，一句话写完）' },
        notice: { type: 'string', description: '群规矩 / 公告 / 长期约定（≤500 字）' },
      },
      additionalProperties: false,
    },
  };
}

function lookupTool() {
  return {
    name: 'qq_lookup',
    description:
      '查：想不起更早的对话、忘了记过什么、这人是谁、之前的摘要。别凭印象编。\n' +
      'what：chat 本会话对话记录（关键词/序号区间/时间段/前后文）；memory 记过的事；' +
      'people 人（本群有谁/某人是谁）；remind 自己的提醒；summary 长期摘要。',
    parameters: {
      type: 'object',
      properties: {
        what: {
          type: 'string',
          enum: ['chat', 'memory', 'people', 'remind', 'summary'],
          description: '查什么',
        },
        query: { type: 'string', description: '关键词（chat/memory/people/summary）；留空=最近的' },
        limit: { type: 'number', description: '最多几条（默认 8，最多 30）' },
        from: { type: 'string', description: 'chat：起始序号（消息行 #N）或时间点 `MM-DD HH:MM` / `HH:MM`' },
        to: { type: 'string', description: 'chat：结束序号；from 填时间时这里也填时间' },
        fromTs: { type: 'string', description: 'chat：起始时间（毫秒时间戳，或 `MM-DD HH:MM` / `HH:MM`）' },
        toTs: { type: 'string', description: 'chat：结束时间（同 fromTs）' },
        who: { type: 'string', description: 'chat：只看这个 openid 说的' },
        context: { type: 'boolean', description: 'chat：命中时把前后文一起带出来' },
        around: { type: 'number', description: 'chat：前后各几条（默认 3，最多 10）' },
        volume: { type: 'number', description: 'summary：第几卷旧摘要（从 1 开始）' },
        chat: { type: 'boolean', description: 'summary：连带那段的原始对话' },
        history: { type: 'boolean', description: 'summary：连旧版本一起列' },
        seq: { type: 'number', description: 'chat：从某序号往后翻页' },
      },
      required: ['what'],
      additionalProperties: false,
    },
  };
}

function recallTool() {
  return {
    name: 'qq_recall',
    description:
      '撤回我自己刚发的消息（说错话、答错人、发错图时补救）。\n' +
      '不填 n：列出我最近发的几条（带序号时间）；填 n（1=最近一条）或 msg_id：真撤掉。\n' +
      '官方限制：超过 2 分钟撤不了；只能撤我自己的。',
    parameters: {
      type: 'object',
      properties: {
        n: { type: 'number', description: '撤回倒数第 n 条我发的（1=最近）。不填只列出。' },
        msg_id: { type: 'string', description: '备用：直接给消息 id（一般用 n）。' },
        limit: { type: 'number', description: '不填 n 时列几条（默认 8，最多 20）。' },
      },
      additionalProperties: false,
    },
  };
}

function memeTool() {
  return {
    name: 'qq_meme',
    description:
      '本群表情包库。add 收录（需 image+brief+keywords）；list 清单；get 看详情；' +
      'send 发一个；update 改简介/关键词；remove 删。收藏只影响本群。',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['add', 'list', 'get', 'send', 'update', 'remove'],
          description: '要做的事',
        },
        image: { type: 'string', description: 'add：图片编号（【图片编号】id，跨轮有效）或本地路径' },
        id: { type: 'string', description: '表情 id，形如 "m3"（get/send/update/remove 用）' },
        brief: {
          type: 'string',
          description: '一行简介，写"长什么样"，进模型清单（如"蓝发女仆举着刀叉一脸饿"）',
        },
        keywords: { type: 'string', description: '情绪/场景词，顿号分隔（如"饿、暴躁、想吃"）' },
        description: { type: 'string', description: '完整描述（可选，不进清单，get 时看）' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  };
}

function remindTool() {
  return {
    name: 'qq_remind',
    description:
      '给自己定提醒（到点叫醒我，或直接替你发话）。\n' +
      'add：at 填时间，kind=wake（到点叫我）或 send（到点直接发 text）；list 看未到点的；remove 取消。\n' +
      '适合「明早提醒我」「十分钟后叫我」「到点发生日快乐」。别当 cron 轮询用。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'list', 'remove'], description: '要做的事' },
        at: {
          type: 'string',
          description:
            'add 必填：具体时间「2026-10-31 06:00」、今天某点「06:00」（过了算明天）、或 N 秒后「+600」。',
        },
        kind: { type: 'string', enum: ['wake', 'send'], description: 'wake=到点叫我再说；send=到点直接发 text。默认 wake。' },
        text: { type: 'string', description: 'send 要发的话，或 wake 的备注（≤500 字）' },
        markdown: { type: 'boolean', description: 'send+群聊：用 Markdown 发' },
        mention: { type: 'string', description: 'send+群聊：@ 谁的 openid' },
        id: { type: 'string', description: 'remove：提醒 id' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  };
}

/**
 * `qq_channel_status` —— 排查用（原插件 `lib/index.js:6088-6110`）。
 *
 * 原插件里它注册在**宿主会话**上（全局），独立版没有"宿主会话"这个概念，
 * 所以直接给聊天模型：群里有人问"你怎么不说话""刚才那条为什么没回"，
 * 模型自己就能查到连接状态、被动池余量、发言决策原因，不用猜。
 *
 * 无参数工具也必须给 `type:'object'` 的空 schema，否则接口报 4027。
 */
function statusTool() {
  return {
    name: 'qq_channel_status',
    description:
      '看机器人实时状态：连接、收发计数、被动池余量、各会话冷却/小时配额、记忆规模、' +
      '最近一次为什么醒/没醒、最近原始事件；还带用量（本会话/今日的输入输出 token 与缓存命中率）' +
      '和 API Key 余额。有人问"你怎么不说话/刚才为什么不回/是不是掉线/你花了多少钱/还剩多少余额"时查，别猜。只读。',
    parameters: { type: 'object', properties: {}, additionalProperties: false },
  };
}

/**
 * `qq_forget` —— 删记忆。
 *
 * 有这个工具的直接原因：记忆库只进不出的时候，一次压测灌进去的垃圾会永久占着
 * `memory.limit` / `perScopeLimit` 的配额，把后来真正有用的记忆挤掉；而且模型
 * 发现自己记错了（"他住杭州"→ 其实早搬走了）也没法纠正，只能再记一条相反的，
 * 两条并存反而更乱。
 *
 * 三种删法都收在一个工具里，因为它们的区别只是"删的对象"：
 *  · `entry`   删本会话的一条记忆（流水 / 事件 / 事实 / 偏好 / 自我设定都能删）；
 *  · `fact`    删人物档案里的一条事实（跨群通用的那份）；
 *  · `person`  把整个人的档案删掉（连带事实与备注）；
 *  · `eventAll` 把本会话的**流水**一次清掉（压测垃圾、早期自动记录）。
 *
 * **只删本会话能看见的东西**：别的群的记忆不给删，也不给看 —— 记忆隔离是硬规矩。
 */
function forgetTool() {
  return {
    name: 'qq_forget',
    description:
      '删记错/没用的记忆（删了找不回，删前先 qq_lookup 确认）。\n' +
      'what=entry（默认）id 删一条，也可给 text 片段（唯一匹配才删）；eventAll 清本会话流水；' +
      'fact：openid+fact 删一条事实；person：openid 删整个档案。\n' +
      '该删：记错了、群友说别记、压测垃圾。不该删：只是旧但没错。',
    parameters: {
      type: 'object',
      properties: {
        what: {
          type: 'string',
          enum: ['entry', 'eventAll', 'fact', 'person'],
          description: '删什么，默认 entry',
        },
        id: { type: 'string', description: 'entry：记忆 id（从 qq_lookup{what:"memory"} 每行开头的方括号里抄）' },
        text: { type: 'string', description: 'entry 备用：正文片段（唯一匹配才删）' },
        openid: { type: 'string', description: 'fact/person：那人的 openid（不是昵称）' },
        fact: { type: 'string', description: 'fact：要删的事实原文（逐字抄）' },
      },
      additionalProperties: false,
    },
  };
}

/**
 * `qq_see` —— 本轮亲眼看图。
 *
 * 副模型转述会丢细节（"图里写了什么字""这个报错是哪一行"），只有主模型自己看
 * 才答得准。所以给一个"临时把图挂到眼前"的工具：
 *
 *  · 图只在这一轮有效 —— 执行器把图作为一条**临时 user 消息**塞进上下文，
 *    轮次结束时引擎会把这条消息从历史里摘掉（见 `Session.dropEphemeral`），
 *    下一轮不会再发一遍，省 token 也省流量；
 *  · 能看的来源：**任意一轮**收到的图（用【图片编号】里的 id —— 它就是图片
 *    文件名前缀，跨轮有效）、本会话更早消息里的图（`msg_id` + `n`）、
 *    工作区里的图片文件（直接给路径）。
 */
function seeTool() {
  return {
    name: 'qq_see',
    description:
      '亲眼看图。转述够用就别用；要读字、辨细节时用。\n' +
      '不知道是哪张就别填参数：直接 qq_see{} = 看本会话**最近一张**图（最常用）。\n' +
      'image 填【图片编号】id（跨轮有效）或工作区图片路径；msg_id+n 看指定消息的第 n 张图。\n' +
      '图只在这一轮有效，下一轮不再发——这轮该记的信息（字、数字、结论）写进 qq_reply 或 qq_remember。',
    parameters: {
      type: 'object',
      properties: {
        image: { type: 'string', description: '图片编号（跨轮有效）或工作区里的图片路径' },
        msg_id: { type: 'string', description: '看指定消息里的图时填它（**不是**发送者 openid）' },
        n: { type: 'number', description: '配合 msg_id：第几张（从 1 开始）' },
      },
      additionalProperties: false,
    },
  };
}

/**
 * `fs` —— 文件读写。
 *
 * 原插件靠宿主给 `read/write/edit/glob/grep`，独立版没宿主，这几件事就断了
 * （最直接的后果：`qq_reply{files:[...]}` 要求"先写成 .txt 再发"，模型却没有写文件的工具）。
 *
 * 边界：**只能在 `<数据目录>/workspace` 一个目录里活动**，理由与实现见
 * `lib/fstools.js` 顶部。没有 shell、没有 `cd`、删不掉目录 —— 群友要不到的东西
 * 就真的拿不到。
 */
function fsTool(config) {
  const maxRead = Number(config.tools?.fs?.maxReadKB ?? 512);
  const maxWrite = Number(config.tools?.fs?.maxWriteKB ?? 512);
  return {
    name: 'fs',
    description:
      '读写文件，只能动工作区（数据目录下 workspace/，相对路径=工作区）。\n' +
      'read 按行读带行号/给目录列目录；write 写文件（mode:create 已存在拒绝、append 追加）；' +
      'edit 把 old 精确替换成 new（old 逐字抄，多次出现要 all:true）；list/glob/grep 浏览/通配/正则；delete 删文件（不删目录）。\n' +
      '典型：发长清单——先 write 成 清单.md，再 qq_reply{files:["清单.md"]}。\n' +
      `单次读 ≤${maxRead}KB、写 ≤${maxWrite}KB，超出分段。不能执行命令、不能出工作区（连配置密钥也不行）。`,
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['read', 'write', 'edit', 'list', 'glob', 'grep', 'delete'],
          description: '要做的事',
        },
        path: { type: 'string', description: '文件/目录路径（相对工作区，或工作区内绝对路径）' },
        content: { type: 'string', description: 'write 的内容' },
        mode: { type: 'string', enum: ['overwrite', 'create', 'append'], description: 'write 模式，默认 overwrite' },
        old: { type: 'string', description: 'edit：被替换的原文（逐字）' },
        new: { type: 'string', description: 'edit：替换成什么（空串=删除）' },
        all: { type: 'boolean', description: 'edit：替换所有出现（默认 false，多次出现会拒绝）' },
        pattern: { type: 'string', description: 'glob 通配符（如 `**/*.md`）或 grep 正则' },
        glob: { type: 'string', description: 'grep：只在这个通配范围找（如 `*.txt`）' },
        offset: { type: 'number', description: 'read 起始行（默认 1）' },
        limit: { type: 'number', description: 'read 行数（默认 300）/ list/glob/grep 条数' },
        ignoreCase: { type: 'boolean', description: 'grep 忽略大小写' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  };
}

function webFetchTool(config) {
  const maxKB = Number(config.tools?.web?.maxKB ?? 1024);
  return {
    name: 'web_fetch',
    description:
      '打开网页/接口拿正文（HTML 转纯文本）。需要最新信息、看链接内容时用。\n' +
      '只能公网：内网/localhost/云元数据地址一律拒绝。单次最多 ' + `${maxKB}KB` + '，超出截断。读不了就说读不了，别编。',
    parameters: {
      type: 'object',
      properties: {
        url: { type: 'string', description: '完整网址（http/https）' },
        raw: { type: 'boolean', description: '要原文不转纯文本，默认 false' },
      },
      required: ['url'],
      additionalProperties: false,
    },
  };
}

function webSearchTool() {
  return {
    name: 'web_search',
    description:
      '搜网上的东西。不知道网址、只知道查什么时先用它，拿链接再 web_fetch 看细节。\n' +
      '结果摘要可能很旧，关键结论用 web_fetch 打开确认。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索词（≤200 字）' },
        limit: { type: 'number', description: '几条结果（默认 6，最多 10）' },
      },
      required: ['query'],
      additionalProperties: false,
    },
  };
}

export { TEXT_OUTPUT };
export { statusTool };
