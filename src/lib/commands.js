/**
 * 机器人管理员命令（用户 m13425）。
 *
 * 设计要点：
 *  1. **只有管理员发的命令才拦**。判定是「发信人 openid 在 `admin.openids` 里」
 *     且「文本以 `admin.prefix` 开头」且「前缀后面是认识的命令名」。
 *     三者缺一，这行字就是一条普通消息，照常交给模型——
 *     所以普通人打 `#帮助` 也只是一句话，机器人该聊天还聊天。
 *  2. 命令**不交给模型**，由引擎直接执行并回一条回执。
 *  3. 中英文别名同一套：`#帮助` / `#help` / `#?` 都是帮助。
 *  4. 抽成纯函数（`parseCommand`），单测不用起宿主。
 */

/**
 * 命令表。`run` 只是名字，真正执行在引擎里（要碰 model/session/archive）。
 *
 * `aliases` 全部小写比对；中文别名原样保留，**第一个就是命令本名**。
 * `desc` / `argHint` 是**回执里的说明文字**（用户 m00136 要求压成一句话），
 * 两段都不带句号——句号由渲染层统一加，否则会出现「……接上。，参数：理由」这种双标点。
 * `groupOnly` 的命令（`mute` / `unmute`）在私聊里既不显示、也不认。
 * `defaultOff` 只影响 `#调用追踪` / `#调用详情` 的说明后缀（用户要求标明「默认关」）。
 */
export const COMMANDS = [
  {
    run: 'help',
    desc: '列出全部命令',
    aliases: ['帮助', 'help', '?', 'h', '命令', 'cmd'],
  },
  {
    run: 'mute',
    desc: '在本群闭嘴：不再交给模型',
    aliases: ['关闭', '关闭聊天', '闭嘴', '静音', 'off', 'mute', 'close'],
    groupOnly: true,
  },
  {
    run: 'unmute',
    desc: '在本群恢复说话并换一条新会话',
    aliases: ['打开', '开启', '打开聊天', '恢复', 'on', 'open', 'unmute'],
    groupOnly: true,
  },
  {
    run: 'rotate',
    desc: '立刻换一条新会话，上下文清空，靠摘要与回顾接上',
    aliases: ['换会话', '新会话', '轮转', '会话轮转', 'rotate', 'new', 'reset'],
    argHint: '可带理由',
  },
  {
    run: 'summarize',
    desc: '立刻压一次摘要',
    aliases: ['摘要', '压摘要', '立刻摘要', 'summarize', 'summary', 'compress'],
  },
  {
    run: 'trace',
    desc: '开关调用追踪状态，后台检查模型调用 bug 用',
    aliases: ['调用追踪', '数据追踪', '追踪', 'trace'],
    defaultOff: true,
  },
  {
    run: 'toolDetail',
    desc: '开关工具调用展示，开启后会发到本群',
    aliases: ['调用详情', '回复详情', '工具详情', '调用明细', 'detail', 'tools'],
    defaultOff: true,
  },
  {
    run: 'status',
    desc: '查看状态',
    aliases: ['状态', 'status', 'info', 'stat'],
  },
];

/** 别名 → 命令定义。中文不做 lower（本来就是中文），英文统一小写。 */
const LOOKUP = new Map();
for (const c of COMMANDS) {
  for (const a of c.aliases) LOOKUP.set(String(a).toLowerCase(), c);
}

/**
 * 把一个文本解析成命令。
 *
 * @param {string} text 消息原文
 * @param {object} opts
 * @param {string} [opts.prefix]   命令前缀（默认 `#`）
 * @param {string[]} [opts.admins] 管理员 openid 列表
 * @param {string} [opts.openid]   发信人 openid
 * @param {boolean} [opts.adminEnabled]
 * @param {'group'|'c2c'} [opts.scene] 场景：私聊里「关闭/打开」不认
 * @returns {{run:string, name:string, arg:string, ack?:string}|null}
 *   null = 不是管理员命令（调用方按普通消息处理）
 */
export function parseCommand(text, { prefix = '#', admins = [], openid = '', adminEnabled = true, scene = 'group' } = {}) {
  if (adminEnabled === false) return null;
  const pfx = String(prefix ?? '').trim() || '#';
  if (!admins?.length || !openid) return null;
  if (!admins.map(String).includes(String(openid))) return null;

  const raw = String(text ?? '').trim();
  if (!raw.startsWith(pfx)) return null;

  const rest = raw.slice(pfx.length).trim();
  if (!rest) return null;
  // 命令名与参数之间：空白、全角空格、冒号都算
  const m = rest.match(/^([^\s:：]+)\s*(?:[:：]\s*)?(.*)$/s);
  if (!m) return null;
  const name = String(m[1] ?? '').trim();
  const arg = String(m[2] ?? '').trim();
  const hit = LOOKUP.get(name.toLowerCase());
  if (!hit) return null;
  /**
   * 私聊里没有「本群」→ 闭嘴/恢复这两条不认，当普通消息处理。
   * 帮助回执里也把这两条剔掉（`helpText` / `helpMarkdown` 的 scene 参数）。
   */
  if (hit.groupOnly && scene === 'c2c') return null;
  return { run: hit.run, name, arg };
}

/** 这个场景能用哪几条命令。 */
function commandsFor(scene) {
  return COMMANDS.filter((c) => !(c.groupOnly === true && scene === 'c2c'));
}

/**
 * 帮助里那一串别名。
 *
 * 两种排版共用同一条规则，差别只在分隔符：
 *  · **纯文本**（`helpText`）把本名也算进去 —— `#帮助（帮助 / help / h / 命令）`，
 *    括号里那串是"完整可打的名字"，读起来自洽；
 *  · **markdown**（`helpMarkdown`）**去掉本名** —— `` - `#帮助` /help/h/命令 ``，
 *    因为行首的 `#帮助` 已经写了，再列一遍就是重复。用户 m00136 给的 md 样例
 *    正是 `/help/h/命令`、`/关闭聊天/闭嘴/静音`（都从第二个别名起）。
 *
 * `?` 永远剔掉（太容易被当成标点），最多留 3 个。
 *
 * @param {object} c 命令定义
 * @param {string} sep 分隔符：纯文本用 ` / `，markdown 用 `/`
 * @param {boolean} withSelf 是否把本名（第一个别名）也算进去
 */
function aliasText(c, sep = '/', withSelf = true) {
  const names = c.aliases.filter((x) => x !== '?').slice(withSelf ? 0 : 1, withSelf ? 4 : 4);
  return names.join(sep);
}

/**
 * 一条命令的完整说明（含「默认关」这类后缀）。
 *
 * 句号由这里统一加：`desc` 本身不带句号，否则纯文本里会出现「…接上。，参数：…」
 * 这种双标点（上一版就是，见用户 m00136 的对照）。
 */
function descOf(c) {
  return `${c.desc}${c.defaultOff ? '（默认关）' : ''}`;
}

/**
 * 帮助文本（纯文本回执）。
 *
 * 结构（照用户 m00136 给的精简版，一条不多一条不少）：
 *   标题 `机器人管理员命令：` → 每条一行 `#命令（别名 / 别名 / …）— 说明。`
 *
 * 用户样例里**没有**尾部「本群状态：正常聊天」那一行，所以这里也不加：
 * 帮助就是帮助，想看状态去发 `#状态`。
 *
 * 比上一版少了两样东西：**参数提示**（`#换会话` 的理由是可选的，写了反而让一行变长）
 * 和结尾那句「命令本身和回执都不会进对话记录」——用户要求 8 条命令一眼能扫完。
 */
export function helpText(prefix = '#', { scene = 'group' } = {}) {
  const p = String(prefix ?? '').trim() || '#';
  const rows = commandsFor(scene).map((c) => `${p}${c.aliases[0]}（${aliasText(c, ' / ')}）— ${descOf(c)}。`);
  return ['机器人管理员命令：', ...rows].join('\n');
}

/**
 * 帮助文本（markdown 版）。排版照用户 m00136 给的样例：
 *
 *   **管理命令**（管理员发才生效）
 *
 *   - `#帮助` /help/h/命令
 *   > 列出全部命令
 *
 * 群聊里发 msg_type=2；私聊不支持 md，引擎会退成 `helpText`。
 * 私聊（`scene === 'c2c'`）剔掉「关闭 / 打开」（私聊没有"本群"）。
 * 同样**不带**尾部状态行（用户样例到「》查看状态」就结束）。
 */
export function helpMarkdown(prefix = '#', { scene = 'group' } = {}) {
  const p = String(prefix ?? '').trim() || '#';
  const rows = [];
  for (const c of commandsFor(scene)) {
    rows.push(`- \`${p}${c.aliases[0]}\` /${aliasText(c, '/', false)}`);
    rows.push(`> ${descOf(c)}`);
    rows.push('');
  }
  /** 末尾多一个空串：删掉最后那条空行后，字符串以 `\n` 收尾（避免结尾多一行空白）。 */
  return ['**管理命令**（管理员发才生效）', '', ...rows].join('\n').replace(/\n\n\n+/g, '\n\n').trimEnd();
}

/**
 * `#状态` 的 markdown 版。
 *
 * @param {object} p
 * @param {string[]} p.rows        已经排好的状态行（纯文本）
 * @param {boolean} [p.group]      true=群聊（标题写「本群状态」）
 */
export function statusMarkdown({ rows = [], group = true } = {}) {
  return [`**${group ? '本群状态' : '私聊状态'}**`, '', ...rows.map((r) => `- ${r}`)].join('\n');
}
