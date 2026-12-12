# QQ 机器人独立版 · 交接文档

> 写于 2026-12-10。给"接手的人/AI 新会话"看的：现状、代码在哪、改东西怎么改、还剩什么。
> 细节功能说明在 `qqbot/README.md`（606 行，是本项目的长文档），本文只讲**接手要点**。

---

## 0. 一句话现状

`F:\游戏\dsh1\qqbot` 是一个**从 dsh-qq-channel 插件独立出来的、不依赖 DSH 的 QQ 官方机器人应用**，
解压即用（`start.bat` / `start.sh`），网页后台带完整请求体级追踪，模型侧做了 DeepSeek 前缀缓存优化。
截至本文，全部自检通过、发布包已打好。

---

## 1. 目录与入口

```
F:\游戏\dsh1\qqbot\
├─ start.bat / start.sh         Windows / Linux 启动（优先用本目录 node\node.exe）
├─ package.json                 "type":"module"，无第三方依赖（只用 Node 内置）
├─ 安装依赖\                    ★装 node / ffmpeg 的脚本（依赖安装.bat / 依赖安装.sh / deps.ps1），
│                               装到上一层的 node\、bin\；插件额外依赖也放这里
├─ config\
│   ├─ config.json              ★运行配置（含 appId/appSecret/apiKey，本机真实值）
│   └─ default.json             ★出厂默认 = 当前配置去掉三项凭据（已按用户要求对齐）
├─ data\                        运行数据（当前**不存在**，首次启动自动建；见 §7 注意）
├─ src\                         主程序代码
├─ plugins\                     ★外挂功能（`tts\` 是内置的语音示例；`plugins.md` 是开发文档）
├─ 安装依赖\                    ★装 node / ffmpeg（依赖安装.bat / .sh / deps.ps1），插件依赖脚本也放这里
├─ tools\                       自检/打包脚本（`node tools/check.mjs` 跑全部）
├─ README.md                    使用教程（装 / 配 / 命令 / 语音 / 插件 / 排错）
├─ qqbot.zip                    发布包（node tools/pack.mjs 重新生成，已包含 plugins\ 与 安装依赖\）
```

上一层（`F:\游戏\dsh1\`）：`HANDOFF.md`、`design-notes.md`（原 README 的设计细节，2026-12-11 从 qqbot\docs\ 移上来）
```

启动：

```bat
start.bat                 :: 双击即可；等价 node src/main.mjs
node src/main.mjs --check :: 只查配置缺什么，不连 QQ
node src/main.mjs --verbose
node src/main.mjs --no-console
```

后台默认 `http://127.0.0.1:7788`（`console.open:true` 会自动开浏览器；改端口要重启）。

---

## 2. 代码地图（按"我要改 X 就去改 Y"）

| 文件 | 行数 | 职责 |
| --- | --- | --- |
| `src/main.mjs` | 252 | 入口：loadConfig → Engine.start() → startConsole；日志 200ms 批量落盘 |
| `src/config.mjs` | 729 | `builtinDefaults()`(41)、`loadConfig()`(471)、**`migrateLegacyKeys()`(437)**、`normalize()`(486)、`saveConfig()`(654)、`resolveDirs()`(708) |
| `src/engine.mjs` | 3064 | 引擎核心（消息表、唤醒、轮次、发送、摘要、提醒、管理员命令）——**改动最集中在这里** |
| `src/prompt.mjs` | 940 | 提示词三段式：`buildSystemStatic`(58) / `buildSystemContext`(118) / `buildTurnPrompt`(594)、`CORE_RULES`(27)、`renderTurnBlocks`(203) |
| `src/llm.mjs` | 410 | 上游调用 `chat()`(74)、`complete()`(363)、SSE 解析、`isToolChoiceUnsupported`(195) |
| `src/executor.mjs` | 1571 | 工具执行 `runTool(name,args,ctx)`(84)，13 个 case |
| `src/tools.mjs` | 505 | 工具 schema（13 个，`qq_reply` 在 146 行），`qq_group` 在 196 行 |
| `src/sessions.mjs` | 566 | `Session`(54) / `SessionPool`(315) / `TranscriptLog`(434) / `ReplyBuffer`(490)，**per-session `ledger`** 在 70 行 |
| `src/trace.mjs` | 718 | 追踪：`Tracer`、`beginTurn`、`setEnabled`、落盘 jsonl、`stats` |
| `src/plugins.mjs` | 540 | `PluginHost`：扫 `plugins/`、热重载、`tools()/promptText()/outbound()/web()`、配置隔离 |
| `src/usage.mjs` | 265 | `UsageStore`：`record/session/today/total/byKey/recentDays/snapshot` |
| `src/balance.mjs` | 127 | DeepSeek 余额查询（别家 supported:false） |
| `src/vision.mjs` | 201 | 识图：relay（副模型转述）/ direct（塞给主模型）/ off；按内容 sha256 缓存 |
| `src/lib/memory.js` | 1150 | 记忆库 + 人物档案 + 群档案；`isNearDuplicate`(248)、`sweepNearDuplicates`(新增)、`rosterFor`(1046) |
| `src/lib/summarizer.js` | 1116 | 摘要卷：压卷、封卷、更早的纪要（epoch） |
| `src/lib/commands.js` | 106 | **管理员命令表**：`COMMANDS`、`parseCommand`、`helpText` |
| `src/lib/archive.js` | 766 | 对话存档（按天分段、`t/in/out`、`annotate`、`search`） |
| `src/lib/reply.js` | 535 | `unescapeLiteralNewlines`(155)、`splitMessages`、`toPlainText`、`chunkText` |
| `src/lib/recap.js` | 369 | 新会话首轮回顾（**一行一条、不再用｜把回复贴到入站后面**） |
| `src/lib/voice.js` | — | 语音条的统一写法：`[语音消息：…]` / `voiceRecordText` / `hasVoiceMark`（提示词、回顾、`qq_lookup`、存档共用） |
| `src/lib/media.js` | 427 | 下载/落盘（文件名 = 内容哈希前缀 = 图片编号） |
| `src/lib/anim.js` | 1089 | 动图/视频抽帧拼图（ffmpeg 可选） |
| `src/web/server.mjs` | — | `startConsole`(44)，全部 `/api/*` 路由 |
| `src/web/index.html` | — | 整个新后台（单文件：样式+页面+请求，PAGES.* 共 10 页） |
| `src/web/classic-console.mjs` | — | 原版"左人右机"对话记录页（`/qq-channel/console`） |

### 一轮消息的调用链（改行为先看这条）

```
onMessage(535)
 ├─ 去重 / 允许名单 allowed(640) / 唤醒打分 (#shouldWake)
 ├─ preAnalyze(1972)         下载图 + 抽帧 + relay 转述（direct 模式只下载）
 │    └─ annotateMediaStems(2051) 把"文件名前缀"写回存档 → 以后 qq_see/qq_reply{images} 认它
 ├─ noteInbound → scheduleTurn(1016) 攒批（timing.groupDelaySec=8 等）
 └─ flushTurn(1066)
      └─ runTurn(1339)
           ├─ buildSystemStatic + buildSystemContext + buildTurnPrompt
           ├─ chat() 循环（工具调用多步，maxSteps=10；首步 forceToolFirst 决定 tool_choice）
           ├─ runTool → executor.runTool
           └─ deliver(2239) → qq-api 发送 → rememberTurn → 触发摘要
```

### 提示词三段式（**缓存命中率的关键，别乱动**）

```
system[0]  静态：CORE_RULES + 人设 + 指导        —— 会话内一字不变
system[1]  半静态：会话id/身份/长期摘要/更早纪要/表情库 —— 只在摘要或表情库变时整块换
user       每轮：动态块（发言人档案/记忆/回顾/新消息）—— 只追加，不回改
```
动态块**绝不能塞进 system**（每轮变 → 前缀缓存每轮断）。历史 append-only，
`ledger`（`Session.ledger`，`sessions.mjs:70`）保证同一份档案/记忆只给一次。

---

## 3. 当前配置的"实际值"（默认值就是它，改默认请看 §5）

来源 `config/default.json`（= config.json 去掉 appId/appSecret/model.apiKey）：

| 组 | 关键值 |
| --- | --- |
| model | baseUrl `https://api.deepseek.com`、model `deepseek-chat`、temperature 1、maxTokens 2048、stream true、thinking `disabled`、maxSteps 10、forceToolFirst true、selfStatus true |
| model.vision | mode `relay`（可改 direct）、model `deepseek-chat`、maxImages 3、maxBytes 10MB、waitBeforeTurnMs 10000、cache true、cacheLimit 500、anim 开（4~9 帧、1.2s、cell 320px、video true、maxMB 30） |
| model.summary | baseUrl ""、model ""（= 跟随主模型） |
| model.pricing | CNY、cacheHitPerM 0.04、cacheMissPerM 2、outputPerM 8 |
| console | enabled true、host 127.0.0.1、port 7788、open true、traceLimit 200、traceKeepDays 7、**traceEnabled false**、classic true |
| admin | enabled true、openids []、prefix "#"、quietAck false |
| group | allMessages true、mode active、listMode off、threshold 0.2、cooldown 2s、maxPerHour 200 |
| c2c | mode open、listMode off |
| reply | preferPassive true、allowProactive true、chunkChars 500 |
| timing | groupDelaySec 8、mentionDelaySec 2、c2cDelaySec 3、coldCheckMin 4、coldIdleMin 4、coldMaxAgeMin 30、maxWaitSec 24 |
| memory | enabled true、limit 5000、perScopeLimit 800、recallLimit 16、maxInjectPerScope 8、recallSkipMin 5、unansweredEnabled true（limit 40 / recapLimit 60 / scan 200）、maxFactsPerPerson 40、personFactInject 8、rosterLimit 50、rosterInject 8、**rosterEnabled false**、writeOnTurnEnd false |
| summary | enabled true、**everyMessages 180**（byMessages true）、everyTurns 60、sealBeforeRotate true、inputLines 200、maxChars 800、extractFacts true、sealAt 0.9、maxVolumes 500、epochEnabled true（every 3 / max 8 / merge 3 / chars 150）、firstTurn true |
| session | maxMessages 60、reviveGraceSec 15、idleDisposeMin 30、snapshotCount 8 |
| archive | enabled true、segmentMB 1、pageSize 300、raw true |
| memes | enabled true、perGroup true、maxPerGroup 200、promptLimit 15、recentShown 8 |
| reminder | enabled true、advanceSec 10、mergeSec 60、maxPerOwner 3、maxHistory 500 |
| tools | fs.enabled true（workspace ""=data/workspace）、web.enabled、see.enabled、forget.enabled |
| vision(顶层) | 见 model.vision |

**凭据三项为空（这是给别人的发布默认）；本机 `config/config.json` 里有真实 appId/appSecret/apiKey。**

---

## 4. 本轮会话做完的事（都已验证）

0. **边界自检 `tools/edge-check.mjs`（32 项，本轮新增）**——外部自检脚本报的问题固化在这里，
   全部是真机可复现的 bug，不是"风格建议"。已挂进 `tools/check.mjs` 的清单（排在 `usage-check` 后）。
   - **后台「表情→从网址添加」SSRF**（`src/web/server.mjs` 的 meme `action==='add'`）：原来只校验
     `^https?://` 前缀就 `fetch(url)`，`http://127.0.0.1:/内网/元数据地址` 可直接被服务端代取。
     现在先 `checkUrl(url)`（拒私网 IP / localhost / 解析到内网的域名），再用 `gate.url` 下载。
     **测试定位必须用锚点 `只接受 http(s) 直链`**：`indexOf("action === 'add'")` 会先命中
     `memory` 的同名分支（更早），代码修好了照样报红——外部脚本就是栽在这。
   - **不存在的日期**（`src/lib/reminders.js`）：`new Date(2026,1,30)` 不报错、静默滚到 3 月 2 日；
     旧代码只拦 `mo>12||d>31`。新增 `validYmd()`（`setFullYear` 后比对三个分量），
     `parseWhen` 与 `parseClock` 的三处日期分支全部接上；并补 `inRange` 到 `parseClock` 的时分秒。
     `2026-02-30 / 2026-04-31 / 平年 2026-02-29 / 2026-00-01 / 2026-01-00` 全部拒绝，
     `2028-02-29` 等合法闰年正常通过。
   - **老配置一读就崩**（`src/config.mjs` 的 `migrateLegacyKeys`）：顶级 `summary.model`、无 `model` 对象时，
     先 `if (isObj(m))` 跳过所有 `m.*` 写入，随后又写 `m.summary` → `TypeError` 在读配置阶段抛出，
     用户连后台都进不去。现在先补出 `c.model` 再迁移。
   - **保存配置误删合法文本**（`src/web/server.mjs` 的 `stripMasked`）：原来任何含 `****` 的字符串
     一律丢弃，`botName:'鱼****鱼'`、`persona:'喜欢用 **** 强调'` 都会被当脱敏值抹掉（保存成功、
     重启后值变回去，页面上看不出原因）。现在**只按字段名**判定（`apikey/appsecret/token/secret/password`），
     真正密钥字段里的 `****` 照旧剔除。
   - **字面量 `\n` 转义只该跳过路径片段**（`src/lib/reply.js` 的 `unescapeLiteralNewlines`）：
     上一版 `if (/[A-Za-z]:\\/.test(s)) return s;` 只要整段出现盘符就整段放弃，
     "文件在 `C:\temp`，然后`\n`换行" 里那个明明是换行的 `\n` 也被保住，群友正文里夹字母 n。
     现在先把盘符路径片段挖成占位符（`WIN_PATH_RE = /[A-Za-z]:\\[A-Za-z0-9._-]+(?:\\[A-Za-z0-9._-]*)*/g`，
     段内只允许 ASCII 路径字符——**把汉字也算进路径字符就会复发**，因为 `\n换行` 的 `n` 后面正好是汉字），
     转完再放回。
   - 顺带修掉的**自检脚本自身**问题：Windows 上 `await import('F:\\…')` 会被当 `f:` 协议
     （`ERR_UNSUPPORTED_ESM_URL_SCHEME`），必须 `pathToFileURL().href`；`mkdtemp` 的 TEMP 要传
     Windows 形式路径（`F:\游戏\dsh1\qqbot\.tmpcheck`），MSYS 的 `/f/…` 会让 `mkdtemp` ENOENT。

0.5 **摘要系统第二轮修订（2026-12-10，用户 m02611/m02728/m02751）**
   - `summarizer.js` 的 `SUMMARY_SYSTEM` 重写：明确「越早在前、越新在后」；要保留里加
     「群友**明说过**的长期情况（住哪/做什么/养了什么/明确喜好忌讳）」；不要写里只留寒暄、
     一次性玩笑、测试记录、以及「姓名+openid+身份」这种档案行；结尾要求"确实没值得记的只输出一个「无」"。
     旧的禁写理由（"这些每轮都会以【这几条消息里的人】给你"）是**假的**：那段只给本批发言人 +
     已有档案 + 档案有变化的人，`memory.rosterEnabled` 默认 false、`personFactInject` 最多 8 条。
   - `buildSummaryPrompt` 末尾加「按时间顺序，越早在前、越新在后（超字数优先保留**后面**更新的内容）」
     与「如果整段都没有值得记的，只输出「无」一个字」。
   - `SummaryStore.set()` 超 `maxChars` 的截断改为**从末尾往前收**（旧版从开头收，丢的恰好是最新的要点，
     结尾提示还写反成"更早的要点见历史版本"）；note 改放开头并指明用 `qq_lookup{what:"summary"}` 查。
   - **`pickSummarySystem` 修静默失效**：事实提炼开着而用户只填了「通用」时，旧版整段顶掉 FACT 段
     → `splitSummaryAndFacts` 永远拿不到 FACT 行且无任何报错。现在用户文本当"正文规矩"，
     FACT 段由 `SUMMARY_FACTS_PART` 常量补在后面；`promptWithFacts`/用户文本自带 `FACT|` 时整段照用。
   - **`isEmptySummary(text)`**（新增导出，`engine.mjs:3038` 摘要、`:3126` 纪要两处都用它）：
     宽松认「无/无。/`- 无`/`**无**`/（无）/无（本段没有新信息）/无要点（重复闲聊）」，
     旧的正则 `/^无\s*$/` 只认单字，其它写法会被当成一条真摘要存下来顶掉正文。
   - **`touch()` 新增 `text` 参数**：默认保留原正文（"没要点"不该抹掉旧摘要），传 `text:''` 才真清空。
     后台「删除摘要」改用 `touch({..., text:''})`；旧版写 `text:'无'` 当墓碑，而 `get()` 只把**空串**
     当没有摘要，于是 `【长期摘要】… 无` 会被每轮注入、还被当「已有摘要」喂回去。`tools/smoke.mjs`
     那条「删除后内容是占位而不是空串」的断言也一并改正。
   - **【待归并的旧卷】补上中间卷的空档**（用户 m02728 实测的核心问题）：
     `runEpoch` 要攒够 `epochEvery`（当前配置 **3**）卷才压一段纪要，而封卷后上一卷正文就从 `get()`
     里消失——刚封过卷又没攒够的那几卷，既不在【更早的纪要】也不在【长期摘要】，模型完全看不见。
     新增 `SummaryStore.pendingVolumesOf(key)`（未进任何 epoch 的卷），`foldReady()` 复用它；
     `prompt.mjs` 在【更早的纪要】之后、【长期摘要】之前渲染【待归并的旧卷】，
     按 `PENDING_CHARS_PER_VOLUME=240` / `PENDING_TOTAL_CHARS=900` 的预算**从最近的卷往前**给，
     超长补 `…`、漏列的卷补「另有 N 卷更早的没列出」，细节指向 `qq_lookup{what:"summary",volume:N}`
     （注意**不是** `what:"volume"`，`src/tools.mjs:238` 的 schema 是 `what:"summary"` + `volume`）。
   - **增量摘要 + 封卷后立刻压纪要**（用户 m03002 的算法，2026-12-10）：
     · `buildSummaryPrompt` 新增 `incrementChars`，末尾改为「完整摘要最多 `maxChars`」「其中**本批新增**最多
       `incrementChars` 字（约 3~5 条）」「本批没值得记的就把【已有摘要】原样输出」。原因：旧版只说总上限 800，
       模型一批就填满 800 → 第二次摘要立刻封卷，180 条就换一卷，完全没有连续性。配置 `summary.incrementChars`
       （`config.json` = **200**；`0`/缺省 = `maxChars/4`；负数 = 关掉增量约束）。
     · `epochEvery` 默认 **1**（原来是 4、配置里 3）：封一卷立刻压一段纪要，「封卷→纪要→进上下文」没有空档。
     · **`SummaryStore.incrementalTail(previousText, nextText, keepChars)`**（新增导出）：
       旧 `set()` 自动封卷后把模型输出的**完整摘要**（老要点+新增）直接当新卷正文，于是卷 1/卷 2 重叠一大半、
       800 字几乎立刻又填满。现在逐行取**公共前缀**，前缀之后才算新卷；模型整体重写（前缀覆盖不到一半行）时
       退化成 `carryOver()`。实测 maxChars=800、每批 4 行：正文 155→311→467→623→封卷回 155，16 批后卷间
       **完全重复 0 行**（修复前大量重叠）。
     · **顺序重排**（同日第二处修）：先算增量、再截断。旧顺序先 `clamp`（超 800 从末尾收），而封卷存的是
       `prev.text`，被截掉的老行对不上公共前缀 → 新卷又重复一遍老内容。现 `willSeal` 用**未截断的 `body` 长度**
       判断（用截断后的 `finalText` 判断会永远封不了卷），`incText = incrementalTail(prev.text, body)`，再 `clamp`。
     · `prompt.mjs` 的【更早的纪要】**只带最近 `summary.epochInject`（默认 4）段**，滑出的补一行
       「另有 N 段更早的纪要没带出来，要查用 qq_lookup{what:"summary"}」——即用户举的"有 5 就是 1~5 的纪要、
       有 6 就是 2~6"。实测 7 段：inject=2 → 带 6/7 段 + "另有 5 段"；=4 → 带 4~7 段 + "另有 3 段"。
     · 三处默认值对齐：`config.mjs` 的 `sealAt: 0.9`、`epochEvery: 1`、`epochMax: 6`、`epochInject: 4`、
       `epochChars: 150`；`config/default.json` 与 `config/config.json` 已同步（`epochMax` 8→6、`epochChars` 200→150、`sealAt` 0.9）。
       后台摘要设置卡新增「更早的纪要：上下文带最近几段」「摘要每批最多新增几字」两个输入。
     · `tools/smoke.mjs` 新增「增量摘要（封卷后新卷只接新增）」5 条断言（`incrementalTail` 两例、20 批封 2 卷、
       正文不到上限、卷间 0 重复）。
   - 控制台/网页去写死名字（用户 m02751）：`main.mjs` 横幅改「QQ 机器人（独立版）」并新打一行
     `当前昵称：<botName>`；`web/index.html` 的 `<title>`/`<h1>` 改「QQ 机器人后台」，
     昵称占位符改「例如：小猫」。`config/config.json` 的 `botName:"鱼鱼"` 是用户真实数据，**没动**。

1. **管理员命令**（`src/lib/commands.js` + `engine.tryAdminCommand`/`runAdminCommand`/`statusText`）
   - 判定：发信人 openid ∈ `admin.openids` **且** 文本以 `admin.prefix` 开头 **且** 名字认识；三者缺一 → 当普通消息。
   - 命令（用户 m00136 重排版）：
     `#帮助|help|h|命令`、`#关闭|关闭聊天|闭嘴|静音`（群内专用）、`#打开|开启|打开聊天|恢复`（群内专用）、
     `#换会话|新会话|轮转|会话轮转`（可带理由）、`#摘要|压摘要|立刻摘要|summarize`、
     `#调用追踪|数据追踪|追踪`（新增，开关 `console.traceEnabled`）、
     `#调用详情|回复详情|工具详情`（新增，开关 `console.toolDetail`，每轮结束发工具调用）、
     `#状态|status|info|stat`。
   - 命令**不进模型**，回执直接发；回执与命令本身都不写对话记录（`markArchive{handled:false}`）。
   - `#关闭` 后：照收照存（存档/记忆照常），**不唤醒、不发模型请求、不摘要**；`flushTurn`/`noteTurn`/`coldTick` 全部早退。
   - `#打开`：立刻换新会话 + 摘要标尺 `countFrom` 从开启时刻起算；沉默期消息下轮作【我记得的事】补上；回执格式 `会话轮转：<旧id>（N 条）→ <新id>`。
   - **私聊**：不认 `#关闭/#打开`（`groupOnly`，`parseCommand` 按 `scene` 过滤），`#帮助` 也不列它们，
     帮助里不多也不少：`#帮助` 只列命令（**不夹带状态行**，用户样例到「查看状态」就结束，
     `#状态` 的说明是场景无关的「查看状态」，私聊里也不会冒出「本群」二字）；
     私聊**永远纯文本**（QQ 私聊不支持 `msg_type=2`，`Sender#send` 也会降级）。
   - **群内 md**（两个独立开关，**默认都开** —— 用户 m02276 明确；只有 `#调用追踪` /
     `#调用详情` 默认关）：`console.helpMarkdown`（帮助用列表+引用）、
     `console.statusMarkdown`（状态用标题+列表）。回执**整段一条**（`split:false`），超 `4000` 字截断并提示去后台看。
   - **`#调用详情` 的 md 排版**：群聊时工具那几行套进代码块（等宽、原样显示 `qq_reply({"text":"2"})`），
     「模型最后说的话」留在代码块**外面**当正常正文；先截断再套（`clampTurnDetail` 优先保住尾巴，
     超长时工具段截断 + 一句「…… 余下内容没发出来，显示剩余部分请在后台查看。」），
     这样截断提示不会掉进代码块、模型最后说的话也不会被切掉。私聊没 md，原样发。
   - **帮助别名的两套写法**（`commands.js` 的 `aliasText` 新增 `withSelf` 参数，钉在 `admin-check` 里）：
     md 里**跳过本名**（`` - `#帮助` /help/h/命令 ``，用户 m00136 的样例就是这个），
     纯文本里**列全**（`#帮助（帮助 / help / h / 命令）`）。
   - **「整段一条」的两个坑（都踩过）**：
     `split:false` 只关了「按空行拆条」，**字数切块仍在用 `reply.chunkChars`（默认 500）**，
     md 帮助或调用详情超过 500 字就会被切成好几条。修法两处：命令回执的缓冲项带
     `maxChars: COMMAND_MAX_CHARS`（`deliverOnce` 读 `item.maxChars`）；`Sender#send` 新增
     `onePiece: true`（调用方已保证不超上限，整段不切——`#调用详情` 走的就是这条）。
     私聊没有 md，同一份调用详情用 `TURN_DETAIL_MAX_CHARS_C2C = 1000` 截，避免整条被平台拒掉。
   - `#状态` 行序：`会话 x｜x 条上下文｜x 轮` / `本群(私聊)聊天：开启|关闭` / `模型连接状态：正常|余额不足|出现错误` /
     `摘要：还没有|x 条｜游标之后还有 N 条没压缩` / `本群(私聊)用量：输入|缓存|输出`。
     哪些行显示由 `console.statusShow{session,connection,summary,usage}` 控制（后台四个 checkbox，默认全开）。
2. **官方机器人标记**（用户 m00136）
   - 来源是 QQ `author.bot === true`（`lib/normalize.js` 归一成 `msg.sender.bot`，只认明确 true）。
   - 三条渲染路径都标了「机器人」：存档行 `renderArchiveLine`（`（openid｜机器人）`）、
     新消息行 `formatLine`（首现行 tag）、人物档案行 `personRow`（`（openid｜机器人）`）。
   - `MemoryStore.touchPerson` 收 `bot` 参数并永久打标；`CORE_RULES` 第 12 条告诉模型「别当真人回、别写人物档案，回不回由你判断」。
   - **注意**：QQ 官方群消息接口目前只有这一个 bot 标志位；没有"查某个 QQ 号是不是官方机器人"的独立接口。
3. **历史和近义去重**（`memory.js`）
   - 写入口：`#nearInScope` + `isNearDuplicate`（骨架相同 / 虚词差异 ≤3 / 二元组 Jaccard ≥0.85）。
   - **老数据**：新增 `sweepNearDuplicates()`，`MemoryStore` 载入后自动跑一遍；`event` 流水**不合并**；人物档案 facts 也清；保留更全的那条、热度（hits）累加。
4. **提示词硬规矩第 1 条**已按用户给的文案替换（`prompt.mjs:30`）。
5. **后台**：总览顺序 运行状态→用量与花费→模型→存储；余额 `.bal-big` 19px/700；追踪**默认关**，追踪页 `traceToggle` 勾上即时生效（POST `/api/config` → `Tracer.setEnabled`）。
   追踪页那个开关已重排成独立开关卡片（`.switch-row` + `.sw` 滑动开关 + 状态徽章，用户 m00136）；
   设置页「机器人管理员」卡新增：群内帮助用 md / 群内状态用 md / 调用详情 / 状态显示四项。
6. **发布包** `qqbot.zip`（约 501KB，`node tools/pack.mjs` 重新生成），config 凭据自动清空。

7. **插件化 + 语音（2026-12-10，用户 m03262/m03733）**
   - **新目录 `qqbot/plugins/`，拖入即生效**：`src/plugins.mjs` 的 `PluginHost` 扫目录
     （入口 `plugin.mjs`/`index.mjs`/`plugin.js`/`index.js`，`.`/`_` 开头跳过，单文件插件也认），
     `fs.watch(dir,{recursive:true})` 防抖 1.2 秒热重载（`engine.mjs:523-525` 启动时 `load()+watch()`）。
     单个插件抛错只让它自己 `status=error`，不影响主程序与别的插件。
   - **插件能注册什么**：`registerTool`（工具）、`registerOutbound(kind)`（新发送类型）、
     `registerPrompt`（拼在 **system[0] 静态段末尾**，`engine.mjs:1728-1729`）、`registerWeb`
     （`POST /api/plugin/<id>/<route>`）、`onConfig`、`dispose`；工具接在主程序工具**后面**并按插件 id
     稳定排序（`engine.mjs:1818`），顺序一变缓存全废。
   - **配置隔离**：默认值来自 `<插件目录>/default.json`，运行配置写 `data/plugins/<id>/config.json`；
     后台保存走 `stripMasked`（密钥字段名匹配 `apikey/api_key/secret/token/password/bearer`）。
     主程序 `config/config.json` 里没有任何插件键。
   - **模型侧可控**：`system[0]` 末尾有插件说明；`enabled=false` 时插件不注册工具也不拼提示词。
   - **`plugins/tts` 语音插件**（唯一内置示例，304K，其中 `vendor/silk-wasm` 264K MIT）：
     OpenAI 兼容 `/audio/speech` 三种预设（`local`/`openrouter`/`openai`/`custom`），
     后台「插件」页有「试听」（合成→SILK→解回 WAV 播）与「探测」（只校验地址/Key）；
     工具 `tts_speak`（`ctx.buf.push({kind:'voice'})`）→ `registerOutbound('voice')` 上传并发送；
     转码 wav→SILK 用 `silk-wasm`（不需要 ffmpeg），只有服务返回 mp3 时才找 ffmpeg；
     合成失败自动退回文字，不卡这一轮。
   - **本机系统语音（离线、免费）**：`plugins/tts/lib/local.mjs`，`mode='system'` 时不走 HTTP，
     Windows 用 `System.Speech`（SAPI，中文要装中文语音包）、macOS `say`、Linux `espeak-ng`；
     正文一律写 UTF-8 临时文件再从文件念，避免 PowerShell/shell 转义把中文或引号搞坏；
     产出 WAV → 现有 `toSilk` 链路，**不需要 ffmpeg**。后台「探测」会列本机音色名。
     实测本机（Microsoft Huihui/Zira）：252KB wav → 18.9KB SILK（5.7 秒），合成约 1.2 秒。
   - **插件页加了「检查配置」**：`src/web/index.html` 的 `pluginProbe()` 调插件的
     `probe` 接口，摊开"会连哪里 / 哪个模型 / 本机哪些音色"，不发请求不花钱。
     加这个按钮时少写一个右括号 → 整页白屏；现在 `tools/page-check.mjs` 会把
     `<script>` 段落盘 `node --check`，这类错误在自检里就红（已实测能抓）。
   - **`plugins/tts/default.json` 修了个坑**：原来写的是 `autoVoice`，代码读的却是 `jumpOnSend`
     （`plugin.mjs:96,278` 的「自动语音」开关），配置项对不上等于开关永远 false。已改名。
   - **语音被平台拒收时的三层退路**（用户 m04220，真机 `11001 不支持的调用`）：
     `sendVoice` 先发 SILK，被拒就解回 WAV 再传（官方文档语音支持 silk/mp3/wav），
     还被拒且 `fallbackText`（默认开）时**自动把同一句用文字发出去**，并在工具回执里
     写明「语音没发出去，已改成文字」；关掉开关则老实返回失败。`Sender.send` 失败时
     把 `raw`（平台 code/message）带回去，`qq-api.js` 补了 11001/850018/850019/850026/
     850031/40093001/40093002 的人话；`plugin-check` 用假发送器钉住「SILK→WAV→文字」
     顺序与关开关后的失败行为。
   - **语音 11001 的真因（用户 m04394）**：不是平台没开语音能力、也不是平台审核。
     引擎给工具的 `ctx` 里**没有 `conv`**，而 `tts_speak` 的发送代码写的是
     `ctx.conv?.targetId ?? ''` → 空串 → 请求发到 `/v2/groups//files`、`/v2/groups//messages`，
     平台统一回 `11001 不支持的调用`，所以 SILK / WAV / 文字兜底三次全挂（同一轮 `qq_reply` 文字能发）。
     修法：`plugins/tts/plugin.mjs` 的 `sendVoice` 用
     `ctx.conv?.scene ?? ctx.msg?.scene ?? 'group'` 和 `ctx.conv?.targetId ?? ctx.msg?.targetId ?? ''`，
     空 id 直接回「拿不到这个群/这个人的 id」；`plugin-check` 加了「conv 缺失、只能从 msg 取号」用例。
     **教训**：工具 ctx 只有 `msg`，要群号/用户号看 `ctx.msg.scene/targetId`（`plugins/plugins.md` 已写明）。
   - **一步里多个工具并行（用户 m04394：省 token、等齐再回传）**：
     `engine.mjs` 抽出导出函数 `runToolCalls(calls, { isSerial, run })` 并改工具循环用它。
     两条车道：会发消息的（`qq_reply` 硬编码 + 插件注册了 `serial:true` 的，如 `tts_speak`）
     排队串行，避免抢被动池 `msg_id/msg_seq`、消息乱序；其余工具 `Promise.all` 全速并行。
     结果按模型给的**原顺序**写回历史。`plugins.mjs` 的 `registerTool` 收 `serial`；
     提示词 CORE_RULES 加了 `6b.`（一步要用的工具放同一次回复里调）。
     新自检 `tools/parallel-tools.mjs`（已进 `tools/check.mjs`）覆盖：并行区间重叠、
     串行严格一前一后、混批两车道互不等待、结果按 id、空批/默认值。
   - **错误响应体两种形状都认**（用户 m04522 提醒）：`qq-api.js` 新增导出
     `pickErrorBody(data)`，码取 `code ?? err_code ?? errCode`、提示取 `message ?? msg`，
     并把 `err_code` / `trace_id` 拼进 hint；`tools/edge-check.mjs` 第 9 节钉住四种形状。
     实测日志里的 `code=11001` 是响应体本身带 `code` 字段（网关错误体），不是我们编的；
     以后换成 `{err_code,...}` 的接口也不会退化成 HTTP 状态码。
   - **【更早的纪要】标题瘦身**（用户 m04151）：标题后面直接接要点，删掉
     「比下面的长期摘要更久以前，只留大概；细节用 qq_lookup 查」这类重复解释；
     真正需要指路的只有"旧卷没带出来"，由尾部「（另有 N 段更早的纪要没带出来…）」负责。
     `tools/prompt-check.mjs` 钉住标题形状与"只列最近 N 段 + 另有 N 段"两件事。
   - **`session.freezeContext`**（用户 m03632）：system[1] 在会话开头写一次后**整段冻结**，
     中途摘要封卷/旧卷并进纪要/表情库增删都不再替换（代价是本会话内看不到新摘要，
     靠 `qq_lookup` 补；默认开，关掉回旧行为）。`tools/freeze-check.mjs` 覆盖。
   - **文档重构**：`qqbot/README.md` 改写成**使用教程**（装/配/命令/语音/插件/排错/文档地图）；
     设计细节原样搬进 `design-notes.md`（原 README 全文，只换了标题和导语；**该文件在 qqbot 的上一层**，
     与本文放在一起）；新增 `plugins/plugins.md`（插件开发文档：目录规则、声明字段、settings 表单、配置隔离、
     api 全表、工具/发送类型/提示词/后台接口契约、删插件行为、参考实现、常见坑、自检）。
     2026-12-11 按用户要求整理目录（详见 §4.8）。
   - **`tools/pack.mjs` 带上 `plugins/` 与 `安装依赖/`**（否则发布包里既没语音也没文档、也没安装器，README 链接全断）；
     新增**非 ASCII 文件名检查**（bsdtar 不设 zip 的 UTF-8 标志位，中文名解到 Linux 会变乱码，
     `docs/*.md` 因此改用英文名；`依赖安装.bat/.sh` 是历史遗留，允许清单里放行）。
     实测包 102 个条目、反斜杠 0、约 700KB。

    - **语音在「我记得的事」/存档/`qq_lookup` 里看不见**（用户 m04616）：主程序新增
      `src/lib/voice.js`（`[语音消息：转写]` / `[语音消息（没转写）]` / `voiceRecordText` /
      `hasVoiceMark`），提示词消息行（`prompt.mjs` 的 `formatLine`）不再只写 `语音×N`；
      回顾 `recap.js` 的 `bodyOfRecord`、`executor.mjs` 的 `bodyOf` 统一走它；
      `archive.js` 的 `search()` 把附件 `asrText` 拼进检索文本、命中摘要退回转写
      （以前纯语音消息按内容搜不到、搜到也只显示 `[语音]`）。
      机器人**工具直发**的语音（`tts_speak` 不走轮末投递）以前根本没进存档：引擎新增
      `recordToolSend()` 与工具 ctx 的 `ctx.recordOutbound(info)`，tts 插件发成功后回报
      `{kind:'voice', text, msgId, durationMs, via}`，存档里落成 `kind:'voice'` +
      带 `asrText` 的附件，网页/搜索/回顾/近话记录都查得到。
      新自检 `tools/voice-check.mjs`（21 项，已进 `tools/check.mjs`），
      `plugin-check` 钉住「直发要报账」「文字兜底也报账」。
    - **插件提示词的 `config` 参数是主程序配置**（2026-12 修，外部排查发现）：
      引擎调 `promptText({ config: 主配置 })`，`plugins/tts` 以前写
      `config ? resolveEndpoint(config) : resolveEndpoint(cfg())` → `c.url` 恒空 →
      明明配好了语音服务，模型每轮仍收到「后台还没配语音服务」的劝退句。
      现在插件提示词只认 `cfg()`（插件自己的 `default.json ← config.json`）。
      `plugin-check` 增加断言：传入主配置时提示词里**不得**出现「还没配语音服务」；
      `plugins/plugins.md` 第 8 节写明契约。

8. **目录整理（2026-12-11，用户 m04951/m04953）**
   - `qqbot/docs/plugins.md` → `qqbot/plugins/plugins.md`（文档跟着插件走）；文档开头注明
     「路径相对程序目录」。README、`src/main.mjs`、后台插件页提示里的引用全部改成新路径。
   - `docs/design-notes.md` → `F:\游戏\dsh1\design-notes.md`（和 HANDOFF 放一起），
     `docs/` 目录已删除；README 里改指上一层的 `../design-notes.md`。
   - 新增 `qqbot/安装依赖/`：`依赖安装.bat`、`依赖安装.sh`、`deps.ps1` 移进去，外加 `说明.txt`。
     **脚本语义改成「装到上一层」**：bat `cd /d "%~dp0.."`、sh `cd "$(dirname "$0")/.."`、
     deps.ps1 `Set-Location (Split-Path -Parent $PSScriptRoot)`，所以 node/ bin/ 仍落在程序目录，
     `start.bat` 照旧能找到 `node\node.exe`。
   - 插件依赖约定：新插件要装依赖就在 `安装依赖/` 里放 `xxx插件依赖安装.bat/.sh`（`xxx` = 插件 id），
     不自动执行、由用户按需运行；写进了 `plugins/plugins.md` §12 与 `安装依赖/说明.txt`。
   - `tools/pack.mjs` 改带 `plugins/`（含 plugins.md）与 `安装依赖/`；非 ASCII 检查对
     `安装依赖/` 整棵子树放行（该目录全是用户指定的中文脚本名）。

9. **插件开关 + 外部审计真 bug 修复（2026-12-11，用户 m05132 / m05164）**
   另一半模型交来审计包（`F:\游戏\dsh1\.tmp-audit\QQBot独立版-审计包\`，带复现脚本），
   逐条分诊后**只修真 bug、有意为之的一律不动**。下面按审计编号记录：

   - **插件可以关了**（用户 m05132）：
     - 后台插件卡片新增「打开插件 / 关闭插件」，走 `POST /api/plugins?action=enable`；
       开关存在插件自己的 `config.json` 的 `enabled` 键（**代码默认关，`plugins/tts/default.json` 出厂开**）。
     - `PluginHost.alive(rec)` = `enabled===true && status==='loaded'`；`tools()/tool()/outbound()/promptText()`
       全部按它过滤，关掉的插件不再占 `tools` 数组的位置（保护前缀缓存），也不会被调用。
     - 关→开重跑 `setup`；关掉时 `clearRegistrations` 清注册（保住磁盘上的插件 config）。
     - `plugins/plugins.md` §4 补「开关」，§10 补「关掉/删掉之后」；`tools/plugin-check.mjs` 补断言。
   - **P1-2 被动消息配额被降级重发打穿**（`src/lib/reply.js`）：markdown/媒体降级会带 `msg_seq+1`
     重发，旧池子只 `commit()` 1 次 → 下一轮撞 40054005 并 `invalidate` 整段配额。新增
     `commitThrough(ticket, seq)`（成功时按实际用到的 seq 前推 `used`），三处降级返回值都带
     `usedSeq`。复现脚本输出「池子认为已用 3 / 下一次 msg_seq 3」。
   - **P1-3 网址工具 SSRF 规则误伤自己的搜索服务**（`src/lib/webtools.js`）：只对**自建搜索 endpoint**
     开回环（`allowLoopback:true`，含重定向与 meta refresh、子请求递归），模型对话里的 URL 仍然拦私网。
   - **P1-4 附件类型猜错**（`src/lib/normalize.js`）：content-type 前缀 + 扩展名兜底表（图片/视频/语音/文件），
     删掉 `audio-notes.txt` 这种文件名正则误判；审计脚本 27/28 → **28/28**。
   - **T2 语音服务返回错误页被当音频**（`plugins/tts/lib/synth.mjs`）：非 JSON 分支嗅探 + content-type
     双校验，HTML/JSON 错误包/402/空体/超时全部明确报错，不把错误页丢进 ffmpeg 编成噪音。
   - **T3/T4 文字兜底被重复计数、存档记成语音**（`plugins/tts/plugin.mjs` + `src/engine.mjs`）：
     删掉兜底分支里的 `noteDelivered`，返回 `sentKind:'text'`；引擎按 `sentKind` 落档
     （kind=text、无假语音附件，`recordOutbound` 一条）。
   - **T5 插件配置里的密钥外露**（`src/plugins.mjs`）：`apikey/api_key/secret/token/password/...` 与
     `extraHeaders.authorization` 在后台列表里脱敏。
   - **T7~T12**：`joinUrl` 不再被 `?token` 拼坏；1 秒超时真的生效；TTS 截断按码点、不切半个 emoji；
     响应体上限 16MB；缓存键含 url/model/voice/speed/fmt/body/text；
     本地 SAPI 音色找不到时报错退出而不是静默换音色。
   - **P2-13 跨平台路径**（Linux 跑审计会红的那 6 条）：`src/lib/fstools.js` 先把 `\` 归一成 `/`
     （`..\逃逸.txt` 在 POSIX 上也被正确拦下），`src/prompt.mjs` 的 `imageIdOf` 用归一化路径取 basename。
   - **新增自检**：`tools/tts-check.mjs`（18 项，joinUrl/错误页/超时/截断/兜底/关插件）、
     `tools/archive-check.mjs`（19 项，分卷边界/区间读取/降级 seq/附件分类），都挂进 `tools/check.mjs`。
   - **有意为之、不修的**（审计里标成"异常"但属于设计）：人物档案跨群共享（§8 用户已拍板）、
     `probe` 探测不发真实请求、识图缓存不落盘（进程内）、`memory.recall` 不持久化。
   - 全量自检 `node tools/check.mjs` 目前 **24 个脚本全 ✓**。
   - 备注：`F:\游戏\dsh1\dsh-qq-channel` 是独立前的插件源码，查旧设计/旧实现去那里找（用户 m05493）。

10. **真机反馈两处修复（2026-12-11，用户 m05654）**
   - **参数坏掉时不再误报「text 是空的」**（`src/executor.mjs` 的 `runTool`）：模型把 JSON 写坏
     （少个值、被 max_tokens 截断）时 `llm.mjs` 会塞 `{__raw}`，原样进入工具 → `qq_reply` 回
     「什么都没给」；模型以为是话丢了，去掉参数再发一次。现在统一先识别 `__raw`，直接回
     「工具参数不是合法 JSON，这次调用没执行」，并把模型给的原文（最多 400 字）还给它。
     `tools/tools-check.mjs` 新增两条断言（坏 JSON 明确报错、正常参数不受影响）。
   - **工具直发之后不再触发「正文兜底」**（`src/engine.mjs` 的 `recordToolSend`）：`tts_speak` 这类
     插件直发不走 `deliver()`，`turnSends` 一直是 0 → 轮末兜底把模型收尾的
     「语音发好了，接下来测哪个」又当正文发了一条。现在 `recordToolSend` 也给
     `sendStatsFor(turnId).sent` 记一笔；`tools/voice-check.mjs` 新增断言钉住。
   - `fetch failed`（同次真机、单轮失败但后续正常）是模型请求的网络/上游瞬时错误，
     `setTimeout` 超时/中断之外没有自动重试；不影响会话，暂按环境问题处理。

11. **语音插件改成出厂关闭（2026-12-11，用户 m05742）**
   - `plugins/tts/default.json` 的 `"enabled"` 由 `true` 改为 **`false`**：没有
     `data/plugins/tts/config.json` 时（全新机器、或把 data 目录删了），启动只把插件
     识别成 `disabled`，不跑 `setup`、不注册 `tts_speak`/语音发送类型/提示词，
     要去后台「插件 → 语音合成」点「打开插件」才生效。
   - 老安装的 `config.json` 里如果已经是 `enabled:true`（上次默认开时落盘的），
     升级后不会自动关——那可能是用户自己开过/配过，只能手动点一次「关闭插件」。
   - 文档：`README.md` 语音开头写明"插件默认关闭，先打开再配"；`plugins/plugins.md`
     §4 补"不写 enabled 默认开，内置语音示例写死 false"。
   - `tools/plugin-check.mjs` 先写一份 `enabled:true` 的临时配置测开关流程，
     再新增一组"没有 data 目录时默认关闭 / 手动打开才加载"的断言。

12. **审查报告真 bug 修复（2026-12-11，用户 m05806；报告 `qqbot-代码审查与省token建议.md`）**
   - B1 `src/lib/recap.js bodyOfRecord`：图片描述原来按"第几张图"去对
     `ai.idx`（实际是附件下标），图片前有文件/语音就错位丢描述。现在先按
     `a.url` 匹配，再按附件下标，最后按图片序号兜底。
   - B2 `src/executor.mjs replyTool`：`p.names` 是数组，原来
     `Object.keys()` 拿到 `"0"/"1"` 当别名；改成按数组（兼容对象）取，
     避免把正文里的 `@0` 当名字删掉。
   - B3+B9 `src/lib/media.js checkSendablePath`：新增 `realpath` 真身校验
     （软链接指向允许目录外/敏感目录一律拒）与存在性/普通文件检查；
     `resolveImageRef`/`qq_meme` 的"图片路径不存在"现在在工具层直接报，
     不等投递。
   - B5 `src/lib/recap.js buildSessionRecap`：配额装不下最新一组的
     `break` 改成 `continue`，更老的组还能进回顾。
   - B6 `src/sessions.mjs`：`estimateTokens()` 支持多模态 content（图片按
     ~800 token 粗估），不再把数组 `String()` 成 15 字符；
     `pushEphemeral()` 不再把临时图消息算进 `userMessageCount`。
   - B7 `src/lib/qq-api.js getToken`：并发去重（`tokenInflight`），401
     重试时若别的请求已刷新过就直接复用新 token，不再互相顶掉。
   - B8 `src/executor.mjs`：`at` 里的短 id（<16 字符）只有通讯录里查得到
     才放行，避免拼出 `<qqbot-at-user id="ok">` 把整条消息带废。
   - **加分打分 bug（用户问"打分机制有没有问题"）**：`src/engine.mjs`
     唤醒判断的 `recent` 直接取 transcript 最后 6 条，而当前消息在 ⑥ 已
     推进去——"话题延续"永远拿自己和自己比，每条白送 +0.2，阈值形同虚设。
     改为 `recent(key,7)` 按 `msgId` 过滤后再 `slice(-6)`。
   - 有意不改：B4 recall `newest:true`（2026-11-03 用户明确要"最新优先"）、
     B10 `uncaughtException` 只记日志（长连接有意不退出）、C1 默认
     `speak.mode:"always"`（用户 m05806 明确要默认每句都给模型）；T1~T10
     属于省 token 优化，见第二轮文档，本轮未动。
   - 测试：`tools/tools-check.mjs` 新增 5 项（回顾下标、不存在图片路径、
     短 at 拒绝、多模态 token、rule 打分 5 例），共 126 项；`node tools/check.mjs`
     全部通过。

13. **发完即收尾 / 表情省尺寸 / 缓存健康提醒（2026-12-11，用户 m05806 + m06036）**
   - `model.stopAfterSend`（默认 **false**）：`src/config.mjs` 默认 + normalize；
     `src/web/index.html` 模型高级里加开关和「可能出现的问题」说明；`engine.mjs`
     工具循环里只在本步**只调了 `qq_reply`**、`sendStats.sent` 增加、且
     failed/retried 没变时 `break`，并记一条日志。`tools/stop-after-send.mjs`
     模拟「一直发」的模型：关着 3 次请求/2 条，开着 1 次/1 条。
   - 识图省尺寸：`model.vision.anim.maxSheetPx` 默认 **1536 → 1024**
     （`src/config.mjs`、`config/default.json`、`config/config.json`、
     网页字段、`src/lib/anim.js` 各处 fallback）。
   - 新增 `src/lib/png-scale.js`：零依赖 PNG 解码 + 双线性缩放（预乘 alpha），
     `describeImage({emote:true})` 与 direct 模式的 `attachDirectImages`
     会把 **superFace（faceType=6）的静态 PNG** 缩到最长边 **512** 再送模型，
     缓存落在 `data/vision/emote/`。普通图片、普通 GIF 不改；JPEG/WebP 表情
     没有解码器，保持原图。`tools/emote-check.mjs` 覆盖 900×300→512×171、
     小图不动、非 PNG 不动。
   - `src/lib/policy.js`：修了打分「话题延续」拿当前消息跟自己比恒 +0.2 的 bug
     （`engine.mjs` 里 `transcripts.recent(key,7)` 按 msgId 过滤本条后 slice(-6)）。
   - `speak.mode` 内置默认从 `rule` 改为 **`always`**（用户要求默认每句都给模型，
     先在后台确认模型能用再改回按打分）；网页选项文案同步。always 下**纯图片/表情
     仍先等一句文字**（`group.mediaOnlyReply` 打开才「见图就回」），避免默认状态下
     发个表情就让模型自顾自回一句。
   - 网页「追踪」页缓存命中率卡加**健康提醒**：≥95 健康、85–95 少量未命中、
     50–85 提示检查人设/摘要/记忆是否每轮变，<50 先怀疑线路不支持前缀缓存。
   - 测试：`tools/stop-after-send.mjs`、`tools/emote-check.mjs` 加入
     `tools/check.mjs`；全量自检全绿。

14. **重启链路 / 插件重扫 / 冷补交文案 / 摘要计数 / endTurn（2026-12-11，用户 m06298）**
   - **网页「重启进程」不再把窗口关掉**：以前 `restartSelf()` detach 一个新进程后
     老进程 `exit(0)`，`start.bat` 接着走到 `pause`；用户按任意键关窗口，挂在同一控制台上的
     新进程一起被杀（还和旧进程抢端口）。现在启动脚本导出 `QQBOT_LAUNCHER=1`，主程序
     有脚本时 `exit(75)`，`start.bat` / `start.sh` 看到 75 就在**同一窗口**里重新跑 node
     （`goto run` / `while` 循环），没有脚本时才自己 spawn。网页重启改成轮询
     `/api/status` 的 `startedAt`，变了才 reload（不再固定 3 秒刷出「无法连接」）。
     `tools/restart-check.mjs` 用假 node 真跑一遍 start.sh 断言拉起两次。
   - **插件页「重新扫描」报没有 `api/pluginsReload`**：服务端只认 POST，前端
     `api('pluginsReload')` 没带 opts 走了 GET。改成 `api('pluginsReload', { body: {} })`；
     `tools/smoke.mjs` 断言 POST 路由存在（不是「没有这个接口」）。
   - **冷群巡检不主动找话说**：引擎 `coldTick()` 从来只把「当时没叫醒模型」的消息
     （打分筛掉/纯图等）在群安静后**补交**一次，没有自己找话的逻辑。被 @ 由 policy
     硬短路立刻醒。误导来自后台标题「没人理的时候自己找话说」，已改成
     「冷消息补交（之前没交给模型的消息）」，字段文案也从「巡检」改成「补交」；
     `coldCheckMin=0` 可关。想彻底不用可以直接填 0。
   - **摘要计数**：自动轮转（`needsRotate` 分支）以前只 `sessions.rotate()`，漏了
     `summaries.resetCount()`；补上后转轮/满 N 条/手动摘要都会把「距上次摘要攒了多少」
     清零。只清计数：游标不动、摘要不删、没压过的消息下次照样压（`noteTurn` 用
     `max(cursor, countFrom)` 取起点）。`resetCount` 的 `turnMark` 改成只前进不后退，
     防止自动摘要与轮转并发时把标尺拉回去。轮数压缩参数保留（默认可不用）。
     `tools/summary-check.mjs`（14 项）钉住这些口径。
   - **发言延迟确认生效**（未改代码）：`delayFor()` 按 私聊 `c2cDelaySec` /
     @ `mentionDelaySec` / 群 `groupDelaySec` 计时，`scheduleTurn` 以**本批第一条**
     为基准、新消息只重算 `min(delay, maxWaitSec 剩余)`——所以"等多久再回"确实在起作用。
   - **`qq_reply` 新增 `endTurn`**（用户要求，推荐模型用）：schema/描述、`CORE_RULES`
     第 1 条都写明「话说完传 `endTurn:true` 直接收尾」；`executor.mjs` 只在
     **本条真的发出**（sent>0 且无 failed/busy）时 `ctx.stopTurn('endTurn')`，
     `engine.mjs` 在工具结果入历史后 `break`，省掉"再问一遍『还有吗』"的整次请求。
     发送失败/重试/去重时不结束，让模型看到回执。单独的空调用
     `qq_reply{endTurn:true}` 也直接收尾、不发送、不报错（用户 m06826 现场遇到：
     模型发完上一句后又补了一次空 endTurn，旧版返回「什么都没给」）。
     `tools/tools-check.mjs` 补 5 条（schema/描述/成功结束/失败不结束/空调用结束），共 132 项。
   - 全量 `node tools/check.mjs` **28 个脚本全 ✓**（新增 summary-check、restart-check）。

15. **转轮前摘要门槛 60 条（2026-12-11，用户 m06616）**
   - 新配置 `summary.sealMinMessages`（默认 **60**，`config.mjs` 内置默认 + normalize +
     `config/default.json` + `config/config.json`；网页「摘要」卡片新增
     「轮转前至少攒够（条）」，填 **0** = 每次转轮都压）。
   - `engine.mjs` 新增 `maybeSealBeforeRotate(key)`，`flushTurn()` 轮转分支改为调它：
     按**摘要游标**（`cursorOf`，不是 `countFrom`）数距上次摘要的消息条数；
     `< 60` 条 → 跳过摘要、**不 resetCount**（计数保留，下一轮接着数），照常
     `sessions.rotate()`；`>= 60` 条 → 后台压一次摘要并清计数。
     `summary.sealBeforeRotate=false` 或摘要总开关关 => 不压、也不清计数。
   - 为什么这不算丢内容：转轮后【我记得的事】会回顾上一会话；即使回顾只列一部分，
     没压的消息仍在存档、游标没动，攒够后下一次摘要会把它们一起压进去。
   - `tools/rotate-seal-check.mjs`（22 项）覆盖：30/59 条跳过且不清计数、正好 60 条压+清、
     按游标而非 countFrom、开关关闭不压不清、门槛 0 每次都压、摘要关不压不清、
     normalize 对空/0/45/负数/缺省的取值。
   - 全量 `node tools/check.mjs` **31 个脚本全 ✓**（新增 rotate-seal-check；
     后来又补了下面第 16 条的两个极端脚本）。
   - 注：这替代了 §4 第 14 条里"自动轮转一律 resetCount"的说法——现在只有
     **真的发起摘要**才清计数。

16. **极端条件自检 + 两处截断加固（2026-12-11，用户 m06752）**
   - 新脚本 `tools/rotate-seal-extreme.mjs`（22 项）：`archive.since` 抛错 /
     `cursorOf` 抛错 / `summary.since` 抛异常 / `runSummary` 同步抛或异步 reject /
     `resetCount` 抛错，转轮都必须照常发生且不崩；配置 `'abc'`、负数、`Infinity`
     回落 60；10 万条数据只取前 60 条；连续 100 次转轮交替 59/60（压 50 次、清 50 次）；
     `summaries=null` 不崩且不压。
   - 新脚本 `tools/summary-extreme-check.mjs`（39 项）：坏 JSON/entries 数组/volumes
     字符串、字段类型全错（text 42、cursor "100"、turnMark "abc"…）、空 key、纯空白正文、
     200 字上限下 20 行长文、cursor 只进不退、touch 不传 text 保留正文、resetCount 防倒退、
     maxVolumes 上限、纪要覆盖的卷不算待归并、**500 次随机操作模糊测试**，以及落盘重读后
     cursor/countFrom/turnMark ≥ 0、正文 ≤ maxChars、卷数 ≤ maxVolumes、文件仍是合法 JSON。
   - 加固 `engine.mjs maybeSealBeforeRotate`：统计（cursorOf/archive.since）、摘要调用、
     resetCount 三步各自 try/catch；统计失败按 0 条处理（不压但**照常转轮**），摘要失败
     （同步 throw / Promise reject）只记日志，resetCount 失败不阻断；不会有
     unhandledRejection。
   - 修 `summarizer.js` 两处真 bug（模糊测试撞出来的）：
     - `clamp()`：先算固定提示行的长度，`budget = maxChars - note - 1` 再按行从末尾收，
       保证**连提示行一起 ≤ maxChars**（旧版按 `maxChars-30` 留预算，末尾可能超）；
     - `set()` 封卷分支：`nextTextForVolume = clamp(incText)`，避免极端长批次把新卷正文
       撑破上限（旧版只 clamp `finalText`）。
   - 全量 `node tools/check.mjs` **31 个脚本全 ✓**。

17. **出厂配置与当前配置对齐（2026-12-11，用户 m06870）**
   - 逐项比对 `config/default.json`（出厂）与 `config/config.json`（正在使用）：
     **键完全一致，没有“默认有、现用没有”或反向的遗漏**；只有 4 个数值不同
     （`model.vision.anim.maxFrames` 9→16、`summary.epochMax` 8→10、
     `summary.epochInject` 4→6、`summary.incrementChars` 200→240），
     已按当前配置为准同步进 `default.json`，现在除凭据外逐项相同。
   - `default.json` 里的 `appId` / `appSecret` / `model.apiKey` 保持空串；
     `pack.mjs` 生成的 `config/config.json` 也照旧清空三样凭据，所以别人解压
     不会带着号跑。**你正在跑的 `config/config.json` 保留你自己的凭据**，不影响使用。
   - 验证：实打了一个发布包（`node tools/pack.mjs`），解出 `config/default.json`
     与 `config/config.json`，两者 `appId/appSecret/apiKey` 都是 `""`，且
     16/10/6/240 这些值已带上；全量 `node tools/check.mjs` 31 个脚本全 ✓。

18. **审查文件 `qqbot2-当前版本审查.md` 真 bug 修复（2026-12-11，用户 m06920）**
   - **P0 Linux 跑不起来**：`start.sh` 曾带 88 个 CRLF（bash 报 `$'\r': command not found`）。
     已转纯 LF（`bash -n` 通过），并新增 `.gitattributes` 固定 `*.sh eol=lf`、`*.bat/*.cmd eol=crlf`，
     防止 Windows 上再次被转回去。
   - **P0 PNG 炸弹**：`png-scale.js` 先用 inflate 给一块由 IHDR 声明的大 buffer，几百字节的图能炸 4GB。
     现在 inflate 前校验 `宽×高 ≤ 4096×4096` 且为安全整数，`inflateSync` 带 `maxOutputLength`，
     解压失败保持原图。实测 6000×6000/69B 样本返回 null、RSS 不涨。
   - **P0 识图上限**：relay 模式原先把**每条**消息的**所有**图片都送去识图，`maxImages` 从没生效。
     现在 `preAnalyze` 每条消息只识前 `model.vision.maxImages` 张（超出的照旧下载、写路径），
     实测 8 张图只发 3 次视觉请求。
   - **P1 纯语音不叫醒 bot**：判断"有没有说话"只看 `msg.text`，语音转写 `asrText` 没算。
     现在 `policy.js` 统一用 `typedText || asrText`，私聊纯媒/always/rule 三个分支都认语音文字
     （仍可用 `speech.listen.enabled=false` 让语音不算数）。
   - **P1 摘要失败也清计数**：`maybeSealBeforeRotate` 原先是"先清计数再跑摘要"，接口 500 时
     下一轮要重新攒 60 条。现在摘要 `ok:false`（含抛错）时保留计数、只记日志「下次重试」；
     成功才清（异步 `.then` 里做，`resetCount` 抛错也不会炸转轮）。
   - **P2 顺手**：拼图 `composeSheet` 二次夹紧（长边不再超 cap）；回顾 `recap.js` 先按 url，无 url 时
     看 `idx` 是否全落在图片的附件下标上——是则按附件下标，否则按旧版图片序号；两边都匹配不到就
     不写描述（宁缺勿错）；`sealMinMessages` normalize 夹 `[0,2000]`；
     `endTurn` 文案由「推荐」改「可选（省一次请求）」；`stopAfterSend` 改用**本轮工具计数**
     （`qq_reply` 实际发出几条），不再被中途 `qq_lookup` 等全局发送量误判。
   - 回归：新增 `tools/bugfix-check.mjs`（16 项：炸弹、语音、拼图/识图上限、老存档、换行约定），
     `rotate-seal-check` 补 3 项失败口径，`rotate-seal-extreme` 改异步清计数断言；
     `node tools/check.mjs` **32 个脚本全 ✓**。

19. **JPEG/WebP 表情也能缩到 512（2026-12-11，用户 m07321）**
   - 原来只有 PNG 表情缩（`png-scale.js`，纯 JS 解码），JPEG/WebP 表情原样上传：一张 2000×2000
     的 WebP 表情，识图和直连都要按尺寸计费、按流量上传。
   - 新增 `src/lib/emote-scale.js::shrinkEmoteImage`：PNG 仍走纯 JS；JPEG/WebP 用 **ffmpeg**
     **按原格式重编码**（JPEG→`-q:v 5`、WebP→`libwebp -quality 80`，libwebp 不可用才退回 PNG），
     最长边 512（`force_original_aspect_ratio=decrease`，小图不放大、比例不变，动画 WebP 只取首帧）。
     **装了 ffmpeg 才缩，没装返回「没装 ffmpeg（保持原图）」**，功能不降级。
   - **缩完字节反而变大就放弃**（低码率原图缩尺寸后码率升高，PNG 路径同样有这道保护）：
     删除缩图、保持原图，绝不为了省 token 反而让请求/流量变大。
   - ffmpeg 探测是「真跑 `-version`」：配置 hint → 应用目录 `tools/`、`bin/`、根目录 → PATH；
     正好复用依赖安装脚本装的 `bin/ffmpeg.exe`（Linux/macOS 是 `bin/ffmpeg`）。结果按内容哈希
     落 `data/vision/emote/<digest>-512-ff.<原扩展名>`，同一张表情第二次直接复用，不重复转码。
   - 接线：`vision.mjs` 的 relay 识图（表情走这里，动画 WebP 取首帧——视觉接口本来也只能看首帧；
     GIF/视频仍走拼图，不受影响）；`engine.mjs` 的直连 attach（`superFace` 表情同样缩）。
     识图的大小上限检查改为：普通图片原样先拒，表情先缩再看缩后大小（超大表情缩完可能就合格了）。
   - 设置页 `ffmpeg 路径` 提示改为「视频抽帧与表情缩图共用」，视觉说明补一句 JPEG/WebP 缩图。
   - 自检：`tools/emote-check.mjs` 增 5 组（没装 ffmpeg 保持原图 / JPEG 缩到 512 / WebP 缩到 512 /
     同内容第二次命中缓存、不再调 ffmpeg / 缩完更大放弃），另加了一组「抽帧拼图必须是调色板 PNG 且
     体积明显下降」；`node tools/check.mjs` 32 个脚本全 ✓。

20. **抽帧拼图降码率 + 超限只给最近几张（2026-12-11，用户 m07481）**
   - `anim.js::encodePngPalette`：拼图从 8bit RGBA（1024×1024 真彩色几百 KB）改成 **256 色中位切分
     调色板 PNG**（5bit/通道直方图 + 加权中位切分；colorType 3、每像素 1 字节索引，deflate level 9）。
     固定 6×6×6 色阶在中位切分面前会出色带（用户 m07666 反馈），已淘汰；`composeSheet` 先算 PSNR，
     **PSNR < 36dB 就用 Floyd–Steinberg 抖动版**（把量化误差摊到邻近像素，渐变不再分层），
     再与真彩色比大小、永远取最小的那个。实测用户这张 5 帧 GIF（976×652）：非抖动 231KB
     （PSNR 33.7）、抖动 301KB（最终采用，肉眼接近原图）、真彩色 361KB；24 帧以上会更大。
     16 格拼图（1024×1024，4×4）实测 580KB、真彩色 694KB。视觉模型看动作/画面足够，
     接口按图收费、按流量上传都省。
   - 网格列数规则：`≤3 帧 n 列、4 帧 2 列、5~9 帧 3 列、>9 帧 4 列`；16 帧正好 4×4，
     边长仍由 `maxSheetPx`（默认 1024）夹住（cell ≈ 251px）。
   - 拼图缓存签名带 `SHEET_ENCODER_VERSION='2-median'`，换编码器后旧缓存自动失效。
   - 图片超限的取舍从「最早 N 张」改成「**最近 N 张**」：回复通常针对最新图片；先发的只给
     `【图片编号】`，模型用 `qq_see{image:"id"}` 回看（描述早已识别并缓存，命中不重新上传）。
     对应 `src/prompt.mjs` 的 `picked = described.slice(-maxLook)`，说明行同时点明“用 qq_see 查”。
     直连模式的 `engine.mjs` attach 也改成 `blocks.slice(-max)`，两种模式规则一致。
   - 设置页「每轮最多看几张」提示补一句：超出只给编号，可 qq_see 查。

更早几轮做完且仍在的（别再重做）：`\n` 字面量还原、回顾不再用`｜`拼接、图片编号=文件名前缀（跨轮有效、跨轮不传原图）、
识图 relay/direct 两种模式 + 结果末尾"拿不准就 qq_see"提示、`qq_group` 群档案写入、三块记录分开显示、
`migrateLegacyKeys` 修"设置重启变回去"、便携化（配置全在应用目录）、长期摘要只放 system[1]、
提示词/工具描述瘦身（合计约 5500 tok/轮）、`qq_channel_status` 自查用量与余额。

---

## 5. 怎么改（约定 + 坑）

- **纯 JS，ESM，零第三方依赖**，`src/lib/*` 一律 `.js`，`src/*` 一律 `.mjs`。别引 npm 包（解压即用就废了）。
- **改默认配置**：`builtinDefaults()`（config.mjs:41）+ `config/default.json` 两处；`normalize()` 要能兜住新字段。
  用户明确要求：**默认值以当前配置实际值为准**，只有 appId/appSecret/apiKey 留空。
- **改前端**：只改 `src/web/index.html`。表单字段名是 `cfg.xxx`，`collectCfg()`（约 1870 行起）负责组装；
  新字段记得三处：渲染控件、`collectCfg`、`config.mjs normalize`。
- **改工具**：`src/tools.mjs`（schema）+ `src/executor.mjs`（`runTool` 的 case）。
  工具描述压缩过，**参数名/枚举/必填一个都不能删**；改描述 = 改请求前缀 = 当轮缓存全废，改一次到位。
- **不要动 system[0]/system[1] 的结构**，也别把动态内容塞进 system。
- **Windows 的 .bat 必须纯 ASCII**（cmd 按 ANSI 解析，中文会乱）；中文提示一律由 main.mjs 打印。
- 历史教训（README「出问题了看哪里」里也有）：
  - 设置"重启又变回去" = 平铺旧键覆盖 → 已由 `migrateLegacyKeys` 修；**不要再新增平铺键**。
  - QQ 会把"图片"和紧随的"@我 看这张图"打成同一毫秒 → 排序必须按 (ts, 入档顺序)，见 `recap.js` 的 `sortStable`。
  - `chunkText` 的 maxChars 必须有下限（填 0 会死循环）。

---

## 6. 验证与发布（改完必跑）

```bat
node tools/check.mjs            :: 全部 22 个脚本，全绿才算完
node tools/check.mjs admin-check usage-check   :: 只跑几个
node tools/pack.mjs             :: 重新打 qqbot.zip（会清空 config 凭据）
```

各脚本用途：`smoke`(装配+接口)、`prompt-check`(打印真实一轮提示词)、`voice-check`(21，语音标记/回顾/存档搜索/直发记账)、`anim-check`(抽帧)、
`tools-check`(115 项，每个工具真调)、`parallel-tools`(15，工具并行/串行车道)、`force-tool-check`/`force-tool-engine`、`silent-hint-check`、
`silent-stop-check`、`at-batch-check`、`trace-check`、`usage-check`(22)、**`edge-check`(32，边界/安全回归：
SSRF、不存在的日期、旧配置迁移、stripMasked 误删、`\n` 转义、错误体两套字段)**、**`admin-check`(16，含管理命令/md 排版/调用详情/去重)**、
`page-check`(51，设置页下拉框)、`web-ui-check`(25)、`web-check`(40 接口)、`classic-check`(63)、
`portable-check`(复制到别处仍能跑)、`plugin-check`(语音插件/删插件)、`freeze-check`(上下文冻结)、
`e2e`(假 QQ + 假模型跑一整轮)。

> `edge-check` 里的断言**都对应过一次真机 bug**。改 `reminders.js` / `stripMasked` /
> `unescapeLiteralNewlines` / meme 的 `add` 分支前先跑它，改完再跑一遍——这几处都出现过
> "改 A 复发 B"，且共同特征是**修错了锚点或改得太宽**（例如把汉字算进 Windows 路径字符、
> 用 `indexOf("action === 'add'")` 定位到 memory 分支）。

---

## 7. 现在需要你知道的两件事

1. **`qqbot/data/` 目前不存在**（2026-12-10 检查）。`config/config.json` 在、zip 在、代码在，
   但运行数据（memory.json / sessions.json / archive / trace / logs）不在这个目录。

   `config.json` 里 `storageDir:""`、`paths.*` 全为空，所以 `resolveDirs()` 解析出来就是应用目录下的
   `data\`：`root = F:\游戏\dsh1\qqbot\data`（memory 同、memes\vision\media 在其下、logs 同 data、
   trace=data\trace、archive=data\logs、workspace=data\workspace）。也就是说**程序找的就是这个已不存在的目录**，
   不是指向了别处。

   → 要么数据被删了/从没在这台机器上跑过，要么是复制过来的只有代码+配置。
   启动会重建空数据（记忆/存档/摘要/对话记录从零开始，**配置不受影响**，appId/key 也还在 config 里）。
   **下次启动前先确认这一点，别以为是代码问题。**
2. **发布包与源码的差异**：`pack.mjs` 带 `src/ tools/ package.json README.md start.* deps.ps1 依赖安装.*` +
   `config/default.json`，**并会重新生成一份 `config/config.json`**（当前设置照搬、`appId/appSecret/`
   `model.apiKey/model.vision.apiKey` 清空，见 `tools/pack.mjs:47-60`）。`node/`、`bin/`、`data/` 实体、
   `.zip` 自身都不进包（`data/` 只建空子目录）。

3. **依赖安装脚本 2026-12 修掉的真 bug（以后别改回去）**：
   - `deps.ps1` 的 `$urls = @('a'+$x, 'b'+$x, 'c'+$x)`：**PowerShell 逗号比 `+` 结合得紧**，
     整段被算成一个空格连接的字符串（`Count==1`），于是 Windows 上 Node **永远装不上**
     （报「所有镜像都失败」）。每条 URL 必须自带括号。
   - 同一文件 `Test-Node` 原本用 `& $p -p 'process...split(".")[0]'`：PS 5.1 传给原生命令时**丢掉内嵌双引号**，
     node 收到 `split(.)[0]` → SyntaxError；再叠加 `$ErrorActionPreference='Stop'`（stderr 变异常）→
     永远判定"node 坏了"。现在改用 `-v` + PS 侧正则解析，不让引号跨边界。
   - `依赖安装.sh` 里 ffmpeg 的 `@ffmpeg-installer` 版本号**各平台不一致**（linux-x64 4.1.0 /
     linux-arm64 4.1.4 / darwin-arm64 4.1.5），写死 4.1.0 会让 arm64 必 404。改成先查 registry 的
     `dist-tags.latest`（用 `fetch_text`，复用探测到的 curl/wget，不硬用 curl）。
   - `.sh` 原本优先下 `.tar.xz`：精简镜像没 xz 时 `tar` 直接报「解压失败」。改为一律 `.tar.gz`
     （各架构都有、无需额外依赖）。
   - `uname -m` 为 `armv7l`（树莓派）原本落进 default 按 x64 下载 → 装错架构。已补映射；
     `i686` 直接明确拒绝（Node 20+ 无 linux-x86 构建，实测 404 而不是装完才报错）。
   - `deps.ps1` 强制 TLS 1.2/1.3：PS 5.1 默认可能停在 SSL3/TLS1.0，而 npmmirror / 腾讯都要求 1.2+。
   - `Get-Download` 单镜像超时 600s→90s（三镜像全挂时原本会静默卡 30 分钟）、失败即删掉半截文件、
     并打印失败原因。`deps.ps1` / `依赖安装.bat` 保持**纯 ASCII**（PS 5.1 按 ANSI 码页读无 BOM 的 .ps1，
     中文注释和全角引号会直接导致语法错误——实测踩过）。

4. **`config/default.json` 与代码默认值曾不一致**：`helpMarkdown`/`statusMarkdown` 在 json 里是 `true`，
   而 `builtinDefaults()` 和文档都写"默认关"。**用户 m02276 纠正：默认就是该开**，只有
   `#调用追踪`（`traceEnabled`）和 `#调用详情`（`toolDetail`）默认关。现已三处统一为
   `true`：`config/default.json:79-80`、`src/config.mjs` 的 `builtinDefaults()`、设置页文案，
   自检 `tools/web-ui-check.mjs` 的断言也跟着改成「两个 md 开关默认开、调用详情默认关」。
   （另：该文件里 `traceEnabled` 出现过**两次**（JSON 重复键，后者静默覆盖前者），已清成一个。）

5. **自检要跑出厂设置**：`tools/web-only.mjs` 新增 `--defaults`（用临时目录里的空 config，而不是
   用户正在跑的 `config/config.json`）；`web-ui-check.mjs` 起实例时必须带上它，否则「三个开关默认是关」
   这条断言实际测的是用户自己改过的值，在别人机器上会假红（本轮真实踩到）。

6. **`tools/pack.mjs` 两个真缺陷**：
   - 原来用 `Compress-Archive`，它（PS 5.1）写出的 zip 用**反斜杠**作路径分隔符，违反 ZIP 规范。
     Windows 解压能忍，Linux 的 `unzip`/`bsdtar` 会把 `config\config.json` **当成一个文件名**，
     解出来一堆垃圾 —— 而这个包主打「解压即用、三平台都跑」。已实测确认（旧包有反斜杠形态、
     没有正斜杠形态）。现改用 Windows 自带 `bsdtar`：`tar -a -c -f out -C stage qqbot`，
     产物全是 `/`（python zipfile 交叉验证 backslash entries = 0）。
   - 打包失败不上报：原来不检查 `execFileSync` 返回值，归档没生成也继续跑到
     `statSync` 才炸出「ENOENT qqbot.zip」。现在失败即明确报错 + `exit 1`。
   （顺带：`Compress-Archive` 在无控制台环境会因 `Write-Progress` 抛
   `Win32 internal error Access is denied`，bsdtar 没有这个问题。）

7. **本会话环境限制（不是产品 bug）**：该沙箱禁止写 `%TEMP%`，`mkdtemp` 会 EPERM，
   导致 smoke 等 8 个脚本假红。跑自检前把 TEMP/TMP 指到工作区内即可：
   `mkdir -p .tmpcheck && TEMP="$PWD/.tmpcheck" TMP="$PWD/.tmpcheck" node tools/check.mjs`。

---

## 8. 还可以做/待用户拍板的（未做，别当成 bug）

- **模块化骨架**已于 2026-12-10 落地（见 §4.7）：`plugins/` 拖入即用、语音插件内置。
  待用户拍板的只剩「图片生成」这类新插件要不要做、以及语音默认走哪家（现在默认 `custom` 空地址，
  等于没配，模型会退回文字）。
- 群记忆 vs 人物档案的边界（用户说"先提意见，后面说修再修"）：目前 群记忆按 scope 隔离、人物档案全局共享，
  群档案（`qq_group`）按群。要不要把"群内某人"的事实也按群隔离，等用户定。
- 自动抽取记忆：摘要里已支持 `FACT|openid|内容` 行（`summarizer.js` 解析，`engine.mjs:2634` 写进人物档案），
  但**没有**独立的"从对话自动抽记忆"开关；用户当时说"后面再决定"。
- 免费加分项候选：把 `memory.rosterEnabled` 打开（消息一多模型记不住谁是谁的应对方案）；
  识图 relay 的提示词再细化（用户反馈"转述太糊"）——`model.vision.prompt` 可直接改。
- 模型侧：用户当前可用 `deepseek-v4.1-flash`（支持图片）与 `v4pro`（不支持图片）；
  若要 direct 识图，把 `model.vision.mode=direct` 或用 `model.baseUrl/model` 指向 flash。
