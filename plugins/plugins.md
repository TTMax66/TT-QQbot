# 插件开发

> 一个文件夹拖进 `plugins/`，机器人就多一项功能；把它删掉，主程序一点都不受影响。
> 这份文档讲清楚"怎么放、能注册什么、删了会怎样"。
>
> 本文自己也放在 `plugins/` 里；**下面写的所有路径都相对程序目录**（`plugins/` 的
> 上一级，也就是 `start.bat` 所在的那层），不是相对本文所在目录。

---

## 1. 先跑通一个最小的

`plugins/ping/plugin.mjs`：

```js
export default {
  id: 'ping',
  name: '乒乓球',
  version: '0.1.0',
  description: '模型可以调 ping 工具',

  setup(api) {
    api.registerTool({
      name: 'ping',
      description: '拍一下，返回 pong',
      parameters: { type: 'object', properties: {}, additionalProperties: false },
      async run(args, ctx) {
        return `pong（群：${ctx.key}，第 ${ctx.turnId} 轮）`;
      },
    });
  },
};
```

保存后**不用重启**：主程序监听着 `plugins/`，文件一变就重新扫描。
想确认加载成功，看后台「插件」页，或者日志里那行 `[ping] ...`。

---

## 2. 目录与加载规则

```
程序目录/                ← start.bat / start.sh / 安装依赖/ 都在这一层
├── plugins/             ← 外挂功能都放这里
│   ├── plugins.md       ← 本文
│   ├── ping/
│   │   ├── plugin.mjs   ← 入口（也可以是 index.mjs / plugin.js / index.js）
│   │   └── default.json ← 默认配置（可选，会被合并进"当前配置"）
│   └── tts/             ← 内置示例：语音合成
│       ├── plugin.mjs
│       ├── default.json
│       ├── lib/         ← 自己拆的模块，随便怎么放
│       └── vendor/      ← 依赖的第三方包也可以直接放进来
└── 安装依赖/            ← 依赖安装脚本（插件要额外依赖也放这里，见 §12）
```

- **文件夹插件**：入口依次找 `plugin.mjs` → `index.mjs` → `plugin.js` → `index.js`。
- **单文件插件**：直接把 `xxx.mjs` 丢进 `plugins/` 也行（不建子目录）。
- 以 `.` 或 `_` 开头的目录/文件会被跳过（放草稿、放备份用）。
- `node_modules` / `vendor` 这类目录不会被当成插件，放心往里放依赖。

**加载是隔离的**：某个插件 import 报错、`setup()` 抛错、写错语法，都只让它自己变成
`error` 状态（后台能看到原因），其余插件和主程序照常工作。

---

## 3. 插件声明

```js
export default {
  id: 'my-plugin',      // 必填。配置目录名、日志前缀、后台路由前缀都用它
  name: '我的功能',      // 后台显示的名字
  version: '1.0.0',     // 随便写，仅供参考
  description: '一句话说明',
  settings: [...],      // 可选：告诉后台怎么给你画设置表单
  setup(api) { ... },   // 必填（除非你只想要配置，不注册任何东西）
};
```

`settings` 是可选的"表单描述"，没写进来的配置项仍然可以在后台的「原始 JSON」里改。

```js
settings: [
  { key: 'enabled',  label: '启用',     type: 'switch' },
  { key: 'mode',     label: '模式',     type: 'select', options: [{ value: 'a', label: '模式 A' }] },
  { key: 'endpoint.url',      label: '接口地址', type: 'text', hint: '支持点号嵌套' },
  { key: 'endpoint.apiKey',   label: 'API Key',  type: 'secret' },
  { key: 'maxChars',          label: '最多字数', type: 'number' },
]
```

| type | 控件 | 存下来的值 |
| --- | --- | --- |
| `text` | 单行输入 | 字符串 |
| `secret` | 密码框（显示时打码） | 字符串 |
| `number` | 数字输入 | 数字（空着是 `null`） |
| `switch` | 开关 | `true` / `false` |
| `select` | 下拉 | `options` 里某个 `value` |

`key` 支持点号：`endpoint.url` 就是 `config.endpoint.url`。

---

## 4. 配置：和主程序完全隔离

- 默认值：你自己的 `<插件目录>/default.json`
- 运行期配置：`data/plugins/<id>/config.json`（后台改的就是这个）
- 合并方式：`config = default.json ← config.json`（后者优先，对象逐层合并）

```js
api.config            // 当前配置（只读用）
api.setConfig({ voice: 'x' })   // 合并式保存：只改这一项，别的不动
api.onConfig(() => { ... })     // 配置被后台改过时回调（不用自己轮询）
```

主程序的 `config/config.json` 里**没有你的任何键**，你写坏了也不会污染它；
反过来主程序读配置时也不会碰你的文件。整个 `plugins/` 目录不存在时，
主程序一切照旧。

**密钥脱敏**：字段名里带 `apikey` / `api_key` / `secret` / `token` / `password` /
`bearer` 的字符串，后台显示时会打码成 `abcd****wxyz`。保存时如果传回来的值里
带 `****`，主程序当"没改"，不会把真 key 覆盖成星号。

### 开关：`enabled`

`enabled` 这个键**主程序占用了**，别拿它当别的意思。后台插件页右上角的
「关闭插件 / 打开插件」写的就是它：

- **关掉**：你的工具、提示词、发送类型、后台路由、`dispose()` 回调马上全部摘掉，
  引擎彻底当插件不存在（`tools()` 里没有、模型也调不到）；
- **打开**：主程序用缓存的入口对象重新跑一遍 `setup()`，**不用重启程序**；
- 状态存在你自己的 `config.json` 里（`"enabled": false`），重启后还是关着。
- **不写 `enabled` 时默认是开**；内置的语音示例 `plugins/tts/default.json` 写的是
  `"enabled": false`——装好不会自动跑，先去后台插件页点「打开插件」才生效。

所以 `setup(api)` 要能**重复跑**：同名注册没问题（关掉时已经删干净了），
但定时器、临时文件这类副作用要做成幂等（`dispose()` 里收尾干净）。
配置表单里再放一个 `enabled` 开关也没关系，它和右上角开关是同一个东西。

---

## 5. `api` 全表

| 成员 | 说明 |
| --- | --- |
| `api.id` | 自己的 id |
| `api.dir` | 插件目录（绝对路径） |
| `api.dataDir` | `data/plugins/<id>/`，放缓存、状态文件 |
| `api.appRoot` | 程序根目录 |
| `api.config` | 当前配置对象 |
| `api.setConfig(patch)` | 合并保存配置，返回最新配置 |
| `api.registerTool(def)` | 注册一个模型可调用的工具 |
| `api.registerPrompt(text \| fn)` | 往系统提示词末尾追加一段（`fn` 每轮现算） |
| `api.registerOutbound(kind, fn)` | 注册一种发送类型（比如 `voice`） |
| `api.registerWeb(route, fn)` | 注册后台接口 `POST /api/plugin/<id>/<route>` |
| `api.onConfig(fn)` | 配置变更回调 |
| `api.dispose(fn)` | 卸载收尾（关定时器、清临时文件） |
| `api.log(msg)` | 带 `[<id>]` 前缀写主程序日志 |
| `api.findFfmpeg()` | 主程序找到的 ffmpeg 路径（可能 `null`），省得自己找 |
| `api.engine` | 只读门面：主程序配置 / 目录 / 发送器。**不要改它** |

同一时间只能有一个插件注册某个工具名 / 发送类型 / 路由，重名会直接抛错
（报给你看，而不是悄悄覆盖主程序的工具）。

---

## 6. 工具：`registerTool`

```js
api.registerTool({
  name: 'qq_translate',                     // 必填，全程序唯一
  description: '把一段话翻译成目标语言',        // 模型看这段决定要不要调
  parameters: {                             // JSON Schema
    type: 'object',
    properties: {
      text: { type: 'string', description: '要翻译的话' },
      to:   { type: 'string', enum: ['en', 'ja'] },
    },
    required: ['text'],
    additionalProperties: false,
  },
  serial: false,                            // 可选：这个工具会不会发消息（见下）
  async run(args, ctx) {
    return '翻译结果……';                    // 字符串，或者任何能 JSON 化的值
  },
});
```

`run()` 的返回值就是工具结果，会原样进上下文。**限制在 12000 字以内**
（超了主程序会截断），因为这条结果会跟着后面每一轮重复付费。

### 并行执行与 `serial`

模型一步里可能同时调几个工具，主程序会**并行跑**它们（结果全部回齐再进下一步），
省时间也省 token。但**会发消息的工具必须排队**，否则会抢被动回复池的
`msg_id/msg_seq`、打乱消息顺序，甚至整条被平台拒（`40054005`）。

所以：

| `serial` | 什么工具 | 怎么执行 |
| --- | --- | --- |
| `true` | 会调用 `sender.send` / `ctx.buf.push` 发东西的（如 `tts_speak`） | 排进"发送车道"，和其它发送类一个接一个 |
| 省略 / `false` | 查资料、读文件、看图、算数等 | 全速并行 |

`qq_reply` 由主程序硬编码为串行，插件工具请自己声明。声明错了的后果是：语音和文字
可能倒着到，或者同一条消息的 `msg_seq` 撞车。

`ctx` 里常用的东西：

| 字段 | 是什么 |
| --- | --- |
| `ctx.key` | 会话 key（`group:<群id>` / `c2c:<openid>`） |
| `ctx.msg` | 触发这一轮的那条消息（`scene` / `targetId` / `sender`…） |
| `ctx.config` | 主程序配置（只读） |
| `ctx.turnId` | 本轮 id，排查问题用 |
| `ctx.memory` / `ctx.summaries` / `ctx.memes` / `ctx.archive` / `ctx.reminders` | 主程序的记忆 / 摘要 / 表情库 / 存档 / 定时提醒（只读用，别乱写） |
| `ctx.api` | QQ 接口客户端（`recall` / `uploadMedia` …） |
| `ctx.sender` | 发送器，`sender.send({...})` |
| `ctx.log(msg)` | 写日志 |
| `ctx.cwd` / `ctx.workspace` | 可写目录（平台目录 / 插件工作区） |
| `ctx.plugins` | 插件宿主的只读入口 |
| `ctx.recordOutbound(info)` | **工具直接发送**（没走 `ctx.buf`）之后补记一笔，见下面「直接发送也要记账」 |

> **`ctx` 里没有 `conv`。** 工具要发消息时，群/人 id 从 `ctx.msg.scene` 和
> `ctx.msg.targetId` 拿（或 `sender.send({ scene, targetId, ... })` 里显式传）。
> 写成 `ctx.conv?.targetId ?? ''` 会得到空串，请求会发到 `/v2/groups//files`，
> 平台统一回 `11001 不支持的调用` —— 这是 2026-12 语音发不出去那次的真因。

> 别在 `run()` 里 `import` 主程序的 `src/*.mjs`：插件要能单独删掉，
> 依赖主程序内部结构的话，主程序一升级你就碎。要用什么就走 `api` / `ctx`。

---

## 7. 发送类型：`registerOutbound`

模型调用工具时，工具把"要发的东西"塞进待发缓冲区（`ctx.buf.push(...)`）。主程序
内置了文字 / 图片 / 文件 / 表情几种，**其它类型交给插件**：

```js
api.registerOutbound('voice', async ({ item, conv, key, turnId, sender, config, engine, log }) => {
  // item 是工具塞进缓冲区的那个对象，item.kind === 'voice'
  const silk = await 合成(item.text);
  const r = await sender.send({
    kind: 'voice',
    scene: conv.scene,
    targetId: conv.targetId,
    file: silk,          // 本地路径 / Buffer 都行，看发送器要求
    durationMs,
  });
  return { ok: r.ok, msgId: r.data?.id, text: '[语音]', brief: `语音 ${秒数} 秒` };
});
```

`handler` 的返回：

| 字段 | 用途 |
| --- | --- |
| `ok` | 成功与否。`false` 会把这条放回待发队列重试（和内置类型一样） |
| `text` | 写进存档 / 后台"发出去的内容"里显示的文本 |
| `brief` | 写进模型上下文里的**一行回执**（例如 `[语音 3.2 秒]`），越短越好 |
| `msgId` | QQ 返回的消息 id（用于撤回） |
| `hint` | 失败时给模型看的提示 |
| `label` | 失败时日志里的类型名 |

插件抛错、没装、半路被删，都按"这一条没发出去"处理，后面的消息照发。

模型要"发语音"就得让它调你的工具，工具里 `ctx.buf.push({ kind: 'voice', text })`
（`qq_reply` 的 `buf` 也是同一个对象）。

### 直接发送也要记账（`ctx.recordOutbound`）

工具如果是**调完就自己发**（比如 `tts_speak` 直接调 `sender.send`），那条消息
不会经过轮末投递，主程序也就不可能自己记账。结果是网页记录、`qq_lookup{what:"chat"}`、
换会话后的【我记得的事】里都没有这条语音——用户在真机上会说"我记得的事里没有语音"。

发完调一下：

```js
ctx.recordOutbound?.({
  kind: 'voice',
  text: spoken,            // 念出来的原文；主程序会写成 `[语音消息：…]`
  msgId: r.data?.id,
  durationMs,
  via: 'SILK',
});
```

主程序会写进对话存档（`kind: voice` + 带 `asrText` 的附件）和进程内近话记录，
存档搜索、`qq_lookup`、回顾就都能查到这句话。**语音标记的排版由主程序统一处理**
（`src/lib/voice.js`），插件不要再自己拼 `[语音：…]`。

---

## 8. 提示词：`registerPrompt`

```js
api.registerPrompt('要发语音就用 tts_speak 工具，别把话写进 qq_reply。');
// 或者每轮现算（参数里的是**主程序配置**，不是你的插件配置）
api.registerPrompt(({ config }) => (config.promptExtra ? '……' : ''));
```

> **参数里的 `config` 是主程序的 `config/config.json`**（引擎调
> `promptText({ config: 主配置 })`）。插件自己的配置不在里面——请用
> `default.json ← config.json` 合并后的那份（插件里通常就是 `cfg()` /
> `api.config`）。拿主配置去判断"我这里配没配 URL"会恒为假，模型每轮都会
> 看到一条错误的劝退提示（2026-12 修过一次：语音明明配好了，提示词还在说
> "后台还没配语音服务"）。

拼在主程序静态提示词**末尾**（`system[0]`）。所以：

- 写**常量字符串**最省 —— 它跟着前缀缓存，加载时付一次、之后一直命中；
- 传函数就会每轮重算，一变就把缓存从那里断开，除非真有必要，否则别用。

---

## 9. 后台接口：`registerWeb`

`api.registerWeb('test', handler)` → `POST /api/plugin/<id>/test`

```js
api.registerWeb('test', async (body, ctx) => {
  // body 是前端 POST 过来的 JSON；ctx 带 { config, engine }
  return { ok: true, message: '试了一下，能用' };  // 返回值原样 JSON 出去
});
```

后台「插件」页会根据 `settings` 自动画表单，另有「保存」「原始 JSON」两个按钮。
想加自己的测试按钮，在插件页里调上面的接口即可。

---

## 10. 关掉 / 删掉插件之后

在后台插件页点「关闭插件」（就是 `enabled: false`），或者直接删掉 `plugins/xxx/` 整个文件夹：

- 工具列表里没有它 → 模型不会再看到、也不会再调；
- 提示词不再拼接 → `system[0]` 恢复原样（缓存重新热一次）；
- 发送类型不再存在 → 已经排进队列的同类消息按"没发出去"处理，不会卡死整轮；
- 后台路由 404；
- 点「打开插件」会立刻重新 `setup()` 恢复，全都不用重启程序；
- `data/plugins/xxx/` 里的配置和缓存**不会**被删（想彻底清就手动删掉这个目录）。

主程序里没有任何硬编码引用了你的 id —— 这就是"删了也能正常用"的保证。

---

## 11. 参考实现：`plugins/tts/`

语音插件把上面所有能力都用了一遍，写新功能时照着它抄最快：

| 文件 | 看什么 |
| --- | --- |
| `plugin.mjs` 顶部 | 声明、`settings` 怎么写 |
| `plugin.mjs` `PRESETS` | 配置预设（只填用户没填的字段） |
| `lib/synth.mjs` | 调 OpenAI 兼容接口、错误文案怎么给模型看 |
| `lib/audio.mjs` | 格式嗅探、wav → SILK（`silk-wasm`）、SILK → wav（试听） |
| `lib/local.mjs` | 不用网络也能出声：Windows `System.Speech` / macOS `say` / Linux `espeak`，正文一律写临时文件，避开 shell 转义 |
| `plugin.mjs` `registerTool` | 工具参数怎么写、`ctx.buf.push({kind:'voice'})` |
| `plugin.mjs` `registerOutbound` | 上传 + 发送 + 回执；**平台拒收语音时自动退到 WAV 再退到文字**（`fallbackText`，默认开） |
| `plugin.mjs` `registerWeb` | 试听 / 探测接口 |

它刻意不 import 主程序的任何文件，依赖只有 `vendor/silk-wasm`（MIT，264KB），
删掉整个文件夹主程序照跑。插件里用系统命令（`powershell` / `say` / `espeak`）没问题：
失败就当这次合成失败，主程序不受影响。

---

## 12. 常见坑

1. **工具定义必须稳定**：`name` / `description` / `parameters` 每轮都不能变。
   主程序的前缀缓存从第一个字节比对，`tools` 排在请求最前面，你一变，
   后面全部重算（缓存命中率会掉一半以上）。
2. **别注册几十个工具**：每个工具定义都要占 token，而且每轮都发。
   一个插件一两个工具足够。
3. **工具结果别太长**：12000 字会截断，而且每一轮都重复付费。
   要返回大块内容就让模型再调一次去分页拿。
4. **别改 `api.config`**：写配置走 `api.setConfig()`，直接改对象不会落盘，
   还会让别的地方读到一半新一半旧的值。
5. **别在主线程里死等**：`run()` 会阻塞本轮（模型那边也跟着等）。
   合成、下载、转码这类几秒钟以内的活可以同步做完；更长的请拆成
   "调一次、拿一次结果"，或者丢进后台任务，别让一轮卡十秒。
6. **卸载要收尾**：用了 `setInterval` / 临时文件 / 长连接，就在 `api.dispose()` 里清掉。
7. **别假设主程序版本**：只用这里的 `api` 和 `ctx` 字段，别的都不保证。
8. **要装第三方依赖 → 写脚本放进 `安装依赖/`**（别把 `npm install` 塞进插件里自动跑）：
   在程序目录的 `安装依赖/` 里新建 `xxx插件依赖安装.bat`（Windows）和/或
   `xxx插件依赖安装.sh`（Linux/macOS），文件名里的 `xxx` 换成你的插件 id；
   `npm install` / `pip install` 都写在里面，用户需要时自己双击执行。
   插件运行时只从插件自己的本地 `vendor/`、`node_modules/` 或系统里找依赖，
   找不到就让工具明确报"缺依赖，请先跑 `安装依赖/xxx插件依赖安装.bat`"，
   不要把整个插件加载弄崩。

---

## 13. 自检

```bash
# 只跑插件相关
node tools/check.mjs plugin-check

# 全部
node tools/check.mjs
```

`plugin-check` 会起一个假的语音服务，把"加载 → 工具 → 发送 → 配置落盘 → 缓存"
跑一遍；再加两个反例：空 `plugins/` 目录、坏插件不连累主程序。
你自己写插件时，也可以照这个思路写一个小脚本：假服务 + 真调用，别靠肉眼试。
