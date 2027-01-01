# @kernel4632/agent-core

[![CI](https://github.com/kernel4632/agent-core/actions/workflows/ci.yml/badge.svg)](https://github.com/kernel4632/agent-core/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/kernel4632/agent-core)](https://github.com/kernel4632/agent-core/releases/latest)

一个轻量的 AI Agent 核心包（TypeScript）。给它一个模型和一组工具对象，
它就自动循环"问模型 → 执行工具 → 再问模型"，直到任务完成。工具可以直接在内存里写，也可以用 `Agent.Tool.load` 从文件读（在子进程里跑）。

---

## 目录

- [这个包是干什么的](#这个包是干什么的)
- [核心设计](#核心设计)
- [安装](#安装)
- [5 分钟快速上手](#5-分钟快速上手)
- [工具](#工具)
- [工具文件：Agent.Tool.load](#工具文件agenttoolload)
- [接 MCP](#接-mcp)
- [API 参考](#api-参考)
- [上下文与压缩](#上下文与压缩)
- [上生产前](#上生产前)
- [项目架构](#项目架构)
- [开发与发布](#开发与发布)
- [这个包不做什么](#这个包不做什么)

---

## 这个包是干什么的

```mermaid
flowchart TD
    app["你的程序"] --> create["Agent.create"]
    create --> send["agent.send"]
    send --> loop["自动循环"]
    loop --> llm["问模型"]
    loop --> tool["执行工具 run"]
    tool --> loop
```

模型每次回复要么"调用某个工具"，要么"我做完了"。这个包负责把循环跑起来；你只需要写工具，把工具对象交给它。

---

## 核心设计

**① Agent 是唯一的状态持有者。** 宿主能改的东西都是实例上的公开字段：`config`、`history`、`tools`、
`contextRatio`、`ratios`（以及 `id`）。直接改，下一轮请求就生效，不需要调任何"通知"方法。
内部状态（取消器、当前运行、警告去重）是私有字段，模块里没有任何全局可变状态，多个实例完全隔离。

**② 核心只认工具对象。** `tools` 是工具对象数组：`{ name, description, parameters, run(args, { signal, toolCallId, onOutput }), timeout?, toModelOutput? }`。
`parameters` 可以直接写 JSON Schema，也可以写 zod schema（核心转成 JSON Schema 喂模型，`run` 的参数类型也从 zod 推导）。
工具从哪来核心一概不管：内存里直接写、`Agent.Tool.load` 读文件、宿主自己把 MCP 服务器的工具包成对象，都是一样的对象。
每一轮请求前现读每个对象的 `name` / `description` / `parameters`，所以对象变了、数组增删了，下一轮就生效。
插件、技能、开关、MCP 连接这些概念属于宿主，核心不知道它们是什么。

**③ `stop()` 立即生效，不等工具。** 核心给每次 `run` 一个 `AbortSignal`，并让 `run` 和 abort 赛跑：`stop()` 一到就把调用记成"工具执行已取消"、循环立刻收尾，
工具晚到的结果直接丢掉。愿意配合的工具自己听 `signal`；`Agent.Tool.load` 读出来的文件工具跑在子进程里，abort 时直接被 SIGKILL，
工具死循环、崩溃都不会拖垮 Agent。

**④ history 只增不删，只有 loop 写它。** 模型消息、工具结果按发生顺序追加；压缩也只追加一条 `role: 'compact'` 的总结。
每个出口都补一条模型能读的结果（工具失败、调用无效、被取消都会写一条结果），绝不留下"有调用、没结果"的残缺记录。
问模型出错（每次重试前、最终失败、上下文超长，压缩请求也一样）追加一条 `role: 'error'`：`content` 是给人看的错误描述（分类、状态码、服务端原话；厂商格式解析不了就取原始响应体里的 message），
`request` 存 `{ kind, statusCode, model, protocol, attempt | final, compact? }`；和上一条是同一个错误（内容相同）就不重复记，用户 `stop()` 不记。
模型回复写进 history 前去掉 AI SDK 的 `custom` 元数据块（发请求用不上），思考块、签名和各块的 `providerOptions` 原样保留。
坏消息分级处理（issue #58）：内容块坏的逐个丢掉、好的留下；空内容的 assistant 按空数组记（只思考没正文的回复也是一条回复）；
救不回的（user / tool / compact / error 空内容、坏 role）整条跳过、发一条 `warning`（同一条原因只发一次），循环接着跑——一条坏消息不会杀死会话。
一次模型请求产出一条 `assistant`（纯调工具也是），上面挂着这次请求的记录；压缩请求的记录挂在它写的 `compact` 上，形状相同：

```ts
request: {
    model: string,       // 模型名（核心只有模型，没有供应商）
    start: number,       // 请求发出的毫秒时间戳
    first?: number,      // 首字耗时（毫秒）：start 到第一个正文 / 思考 / 工具调用片段；只有流式有。等于最早那个 text-start / reasoning-start / tool-input-start 的时间戳 - start（文字工具模式扣住的正文除外：text-start 更晚）
    duration: number,    // 完整耗时（毫秒）
    usage?: { input?, output?, cacheRead?, cacheWrite? } // 只放供应商真报了的；一个都没报就没有 usage，不补 0
}
```

计时只算成功的那次尝试（失败的尝试各记一条 `error`）。这些字段只存在 history 里，发给模型时和 `id` 一起去掉。

**⑤ 停不停由模型和工具决定，没有"最大轮数"。** 模型不调工具、还没到上限时，默认直接临时挂一句提醒再问（不进 history）。
连续 `loop.idleRounds` 轮（默认 1）都不调才结束；工具返回 `stop: true` 立即结束。提醒文字由 `loop.idleReminder` 决定，只挂在下一次请求上。
`loop.isAnswerToolSplit` 打开后，第一次没调工具不提醒，从第二次起才提醒。这个开关给「回答」和「是否调用工具」分开的模型用，例如把 GPT 的 response 协议转成 chat 协议的模型。
没有可用工具时也不另做判断，照同样的规则走。

```mermaid
flowchart TD
    START[agent.send<br>输入写入 history] --> S1[开始一轮循环<br>1. 现读校验工具<br>坏的、重名的跳过并警告]
    S1 --> S2[2. build 拼上下文<br>估算 token]
    S2 --> OVER{超限?}

    OVER -- 是：压缩分支 --> C1[拼压缩请求<br>当前上下文 + SUMMARY_PROMPT<br>不带工具]
    C1 --> C2[ask 请求模型写总结]
    C2 --> CERR{请求出错?}

    CERR -- 是 --> CE1[写一条 role: error 进 history]
    CE1 --> C3[本轮结束]
    CERR -- 否 --> CS[总结写入 history<br>role: compact]
    CS --> C3
    C3 --> S1

    OVER -- 否：正常分支 --> S3[3. 发 before-ask 事件<br>宿主可 inject 注入]
    S3 --> S4[4. model/ask 问模型]
    S4 --> ERR{请求出错?}

    ERR -- 是 --> E1[写一条 role: error 进 history]
    E1 --> E2[本轮结束]
    E2 --> S1

    ERR -- 否 --> S5[5. 回复写入 history]
    S5 --> S6{6. 本轮有工具调用?}

    S6 -- 有 --> A1[发 tool-approve 审批事件<br>默认并行，可设逐个审跑]
    A1 --> A2{审批结果}
    A2 -- 通过 --> A3[执行工具]
    A2 -- 拒绝 --> A4[记拒绝结果]
    A3 --> S7[7. 结果按调用顺序写回 history]
    A4 --> S7
    S7 --> RESET[重置不调工具计数：idle = 0]
    RESET --> S8

    S6 -- 没有 --> IDLE[记不调工具轮数：idle + 1]
    IDLE --> S8{8. decide 判断}

    S8 -- 结果里有 stop 工具 --> FIN[整个 send 结束<br>返回 text / steps / usage]
    S8 -- idle 到上限 --> FIN
    S8 -- 没到上限 --> R[带提醒进入下一轮<br>提醒不写 history]
    R --> C3
```

---

## 安装

需要 [Node.js](https://nodejs.org) ≥ 20。

```bash
npm install @kernel4632/agent-core
# 或从 GitHub Release 安装最新版
npm install https://github.com/kernel4632/agent-core/releases/latest/download/agent-core.tgz
```

发布包是单文件 `dist/agent-core.js`（依赖全部打进去，工具子进程入口也内联在里面）加 `dist/types/` 类型声明。

---

## 5 分钟快速上手

第一步，写一个工具。它就是一个普通对象：

```ts
const sayHello = {
    name: 'say_hello',
    description: '向指定的人打个招呼',
    parameters: { type: 'object', properties: { who: { type: 'string' } }, required: ['who'] },
    run({ who }: { who: string }) {
        return `你好，${who}！`
    },
}
```

第二步，创建 Agent 并发送指令：

```ts
import { Agent } from '@kernel4632/agent-core'

const agent = Agent.create({
    baseURL: 'https://api.openai.com/v1',
    apiKey: process.env.OPENAI_API_KEY,
    model: 'gpt-4o',
    system: '你是一个助手。',
    tools: [sayHello, ...await Agent.Tool.load(['/abs/path/to/tools'])],   // 内存工具和文件工具可以混用
})

const { reason, text, usage } = await agent.send('请向世界打个招呼', {
    onEvent: event => { if (event.type === 'text-delta') process.stdout.write(event.text) },
})
```

离线可跑的完整示例见 [`examples/minimal`](examples/minimal/)：`node examples/minimal/main.ts`。

---

## 工具

```mermaid
flowchart TD
    src["内存对象 或 Agent.Tool.load 或 宿主包装的 MCP"] --> arr["agent.tools"]
    arr --> core["核心只认工具对象"]
```

```ts
{
    name: string,                    // 工具名（同一轮里重名的，后出现的被跳过并警告）
    description: string,
    parameters: JSONSchema | z.ZodType,  // JSON Schema（顶层必须是 type: 'object'）或 zod schema（当场转成 JSON Schema 喂模型）
    run(args, { signal, toolCallId, onOutput }) { ... },  // 可以是 async
    toModelOutput?({ output, input, toolCallId }) { ... },  // 可选：把结果改写成给模型看的输出块（与 AI SDK 同签名）
    timeout?: number,                // 可选：单次执行超时（毫秒）
}
```

- **每轮现读、每轮校验。** `name` / `description` / `parameters` 可以是 getter；不合格的对象（缺字段、getter 抛错）被跳过，发一条 `warning`（同一条只发一次）。
- **parameters 用 zod 写（可选）：** 装了 zod 的工具可以直接写 `z.object({ q: z.string() })`，核心转成 JSON Schema 再喂模型（对模型侧没有区别）；
  用 `Agent.Tool.define` 包一层，`run` 的参数类型就自动从 zod 推导（不再是 `any`）。不用 zod 的工具照旧写 JSON Schema。
- **返回值：** 字符串或可 JSON 化的值都行；`{ stop: true, ... }` 让循环结束（reason 为 `tool-stop`）。默认不截断；设了 `maxToolOutput` 时，
  超长的文字（含 `content` 里的文字块）保留开头 70%、结尾 30%，中间注明省略了多少字符并提示模型缩小范围重新获取。
  返回成形块（`{ type: 'text' | 'json' | 'content' | ... }`）但形状不对时，模型收到一条说明哪里不对的错误结果。
- **进度：** `onOutput(stream, data)` 实时变成 `tool-output` 事件转给宿主。
- **出错就是结果：** `run` 抛错、超时，都会变成一条错误文字结果交给模型（正文就是错误信息），循环继续。
  失败时把工具已经通过 `onOutput` 产出的内容（头尾各保留一段）放在原因前面，模型能看到它跑到了哪一步。
- **停止和超时：** 都会 abort `signal`，核心不等工具自己停下，立刻写结果（"工具执行已取消" / "工具执行超时"）。
  没接 `signal` 的内存工具会在后台继续跑完（结果和之后的输出都丢掉）——如果它会改文件，`stop()` 之后文件可能还在变，所以长任务请接 `signal`。
  同步死循环的内存工具会卡住整个进程，这类工具请用文件写、经 `Agent.Tool.load` 放进子进程。
- **调用本身无效**（参数解析失败、工具不存在）：不执行，`deny` 也不生效，直接写一条"工具调用无效：原因"结果让模型自己改。
- 工具和 Agent 权限相同（文件、网络、环境变量）。危险操作请在 `tool-approve` 事件上调用 `e.deny(原因?)` 拦住。

---

## 工具文件：Agent.Tool.load

`Agent.Tool.load(paths)` 把工具文件 / 目录读成工具对象。它挂在 `Agent` 上，和 `Agent.LLM.ask` 一样独立于任何实例；核心循环不认识文件路径。

```ts
const local = await Agent.Tool.load(['/plugins/a/', '/plugins/b/tool.ts'])
agent.tools = [...local, weather]
agent.tools = agent.tools.filter(tool => !('path' in tool && String(tool.path).startsWith('/plugins/a/')))   // 关掉插件 a
```

工具文件的默认导出就是上面的工具对象，零依赖，不需要 import 任何东西：

```ts
export default {
    name: 'say_hello',
    description: '向指定的人打个招呼',
    parameters: { type: 'object', properties: { who: { type: 'string' } }, required: ['who'] },
    run({ who }) { return `你好，${who}！` },     // 也可以是 async generator：每次 yield 实时作为 tool-output 转给宿主
}
```

- **一个文件一个工具对象**，对象上多一个 `path`（绝对路径），宿主据此映射回插件。目录在调用的那一刻展开成 `.ts` / `.js` / `.mjs`（不含 `.d.ts`，不递归），按文件名排序；
  目录里后来新增的文件要再调一次 `Agent.Tool.load`。
- **每次执行一个子进程。** 用 `process.execPath`（当前运行时）启动，经 IPC 通信；`stop()` 或超时时直接 SIGKILL，不给工具任何反应时间。
  工具的 stdout / stderr（`console.log`、它起的孙进程的输出）通过 `tool-output` 事件实时转给宿主，不会污染协议。
  崩溃的错误里带上已输出的部分；被系统 SIGKILL（常见于内存不足）和被 `stop()` 取消分开说明。
- **热更新。** 对象的 `name` / `description` / `parameters` / `timeout` 是 getter：每次读都看一眼文件修改时间，变了就同步重读一次元数据
  （起一个子进程，通常几十毫秒）。核心每轮请求前都会读它们，所以改了文件下一轮就生效；`run` 每次都起新子进程，代码改动同样立即生效。
- **坏文件不会拖垮循环：** 读不出来（语法错、导出不合法、加载超过 3 秒、路径不存在）的文件不会让 `Agent.Tool.load` 失败，
  对应对象的 getter 抛出原因，核心每轮跳过它并发一条 `warning`（只发一次）；按修改时间记住，文件没改之前不会重读，修好了下一轮自动恢复。

---

## 接 MCP

核心不带 MCP。宿主自己用 MCP 客户端（例如 `@ai-sdk/mcp` 或官方 MCP SDK）连上服务器，把它的每个工具包成工具对象放进 `agent.tools` 即可，
`run` 里把 `signal` 传给客户端，`stop()` 时调用就能被中断：

```ts
import { asSchema } from 'ai'
import { createMCPClient } from '@ai-sdk/mcp'

const client = await createMCPClient({ transport: { type: 'http', url } })
const github = await Promise.all(Object.entries(await client.tools()).map(async ([name, tool]: [string, any]) => ({
    name: `github_${name}`,
    description: tool.description ?? name,
    parameters: await asSchema(tool.inputSchema).jsonSchema,
    run: (args: unknown, { signal, toolCallId }: ToolContext) => tool.execute(args, { abortSignal: signal, toolCallId, messages: [] }),
    toModelOutput: tool.toModelOutput,
})))
agent.tools = [...agent.tools, ...github]
```

连接、重连、开关、超时都由宿主决定；核心只看这一轮 `agent.tools` 里有什么。

---

## API 参考

### `Agent.create(options)`

配置写在顶层，另带 `id`、`history`、`tools`（工具对象数组）、`contextRatio`、`ratios`。同步返回实例，没有任何 I/O。
请求参数收在 `request`，压缩参数收在 `compact`，循环收尾收在 `loop`，重试收在 `retry`。

| 字段 | 默认 | 说明 |
|------|------|------|
| `model` | 必填 | 模型名（配 `baseURL` / `apiKey`），或 AI SDK 模型实例 |
| `baseURL` / `apiKey` | — | 服务地址与密钥 |
| `protocol` | `'chat'` | `'chat'` / `'responses'` / `'anthropic'` / `'gemini'` |
| `system` | — | 系统提示词 |
| `media` | 全部 `false` | `{ image, audio, video, file }` 逐项开关。没开的类型（用户消息和工具结果里的 `file` 块都算）发送时换成一句占位文字，history 原样保留，换成支持的模型后原件照常发出；开了的类型，chat 协议下工具结果里的图按多段内容（image_url）放在 role:'tool' 消息里发，不转成 base64 文字（端点要认这种形状：OpenAI 官方 Chat Completions 只认文字，宿主要用它时可传模型实例或改用 responses / anthropic / gemini 协议） |
| `request.stream` | `true` | 是否流式 |
| `request.maxTokens` | — | 单次最大输出 token（压缩请求不沿用） |
| `request.provider` | — | 原样透传给 AI SDK 的生成参数 |
| `request.cache` | 开启 | 提示词缓存：`true` / `false` / `{ key, retention }`（额外请求体字段写在 `request.provider.body`） |
| `request.includeUsage` | `true` | `chat` 协议流式时请求 usage（token 校准靠它）；不认 `stream_options` 的中转站设 `false` |
| `request.reasoning` | `'strip'` | 历史里的思考块发不发回模型：`'strip'` 发送前摘掉，`'send'` 原样发回（供应商要求回传时用）。history 里始终保留。`responses` 协议一律设 `store: false`，历史发全文而不是 `item_reference`；`'send'` 另外请求 `reasoning.encrypted_content` 以便回传思考（`providerOptions.openai` 里显式写的优先） |
| `request.textTools` | `false` | 用文字协议模拟工具调用（给不支持原生工具的模型） |
| `maxToolOutput` | 不截断 | 单个工具结果最多保留多少字符（保留头 70%、尾 30%） |
| `parallelTools` | `true` | 同一轮多个工具调用是否并行执行；设为 `false` 时按调用顺序逐个「审一个、跑一个」（前一个跑完再发下一个的 `tool-approve`） |
| `maxContextTokens` | `128000` | 上下文预算；`Infinity` 关闭自动压缩 |
| `compact.threshold` | `0.8` | 估算达到预算的这个比例就压缩 |
| `compact.fn` | 内置总结 | 压缩函数 `(history, { signal }) => 要追加的消息`。不设则用内置总结压缩，只总结当前上下文最前面一段。自动压缩、超长后的压缩、`agent.compact()` 都走它 |
| `compact.model` | 主模型 | 压缩用的模型：`{ model, baseURL?, apiKey?, protocol?, maxContextTokens? }`。`maxContextTokens` 是压缩模型自己的上下文上限 |
| `compact.front` | `0.8` | 一次压缩取前面多少：压缩模型上下文上限的这个比例。按轮切开，不拆开工具调用和它的结果 |
| `loop.idleRounds` | `1` | 连续几轮不调工具就结束；`Infinity` 则永不因此结束 |
| `loop.idleReminder` | 内置 | 没调工具、还没到上限时临时挂上的提醒（不进 history） |
| `loop.isAnswerToolSplit` | `false` | 给「回答」和「是否调用工具」分开的模型，例如把 GPT 的 response 协议转成 chat 协议的模型。打开后，第一次没调工具不提醒，从第二次起才提醒 |
| `retry.maxTries` / `retry.maxElapsed` | 不限 | 重试次数 / 总时长上限 |
| `retry.baseDelay` / `retry.maxDelay` | `5000` / `600000` | 指数退避基数 / 单次上限（毫秒） |
| `retry.timeout` | 不限 | 单次请求超时（毫秒） |
| `retry.filter` | — | 不重试规则：函数（返回 `false` 不重试），或 `{ shouldRetry, skipCodes, skipText, skipKinds }` |

默认值在读取时才套用，所以整份替换 `agent.config` 不会丢默认值。被取消和上下文溢出（`kind: 'overflow'`）永远不重试；
溢出时这一轮记一条 error 后结束，下一轮开头看到这条错误就先压缩前面一段，再重新判断，直到装得下。`request.provider.toolChoice` 只在这一笔真的带原生工具时发送（文字工具模式、压缩请求不带）。

### `agent.send(input?, callbacks?)`

`input` 是一句话或内容块数组；省略就是"从当前历史继续"。返回 `{ reason, text, steps, usage }`（`steps` 是这次问了模型几轮），
`reason` 为 `'no-tool'`（连续不调工具）或 `'tool-stop'`（工具要求停止）。

同一实例一次只跑一件事：新的 `send` / `compact` 会先停掉上一次并等它收尾。问模型最终失败时，错误以 `role: 'error'` 记进 history，这一轮结束并回到开头再走。用户 `stop()` 仍以取消结束，带 `error.kind` 为 `aborted`。
错误分类仍是 `auth` / `limit` / `timeout` / `server` / `network` / `request` / `overflow` / `empty` / `unknown`，见上文 ④。重试默认不限次数。

成功只看回复有没有内容：一次请求收完后（文字工具模式先从正文里读出调用），去掉空白的正文、思考、工具调用（含无效调用）一样都没有，就是空回复——即使 HTTP 200、没有 error 事件也一样。空回复按 `kind: 'empty'` 的请求出错处理：发 `request-error`、按配置重试、记进 history，不发 `request-end`，也不算一轮「没调工具」。流式、非流式相同。

回调只剩一个：按次传入可选的 `onEvent`。通知和需要宿主作答的事都走事件；宿主通过事件对象上的方法作答（`e.deny()` / `e.inject()`），而不是靠返回值。
抛错或返回被拒绝的 Promise 都不影响循环。返回 Promise 时，`message`、`before-ask`、`tool-approve`、`step` 会被等待，其余流式片段不等（不给模型输出加节流阀）。
`before-ask.inject` 和 `tool-approve.deny` 是方法，不会被 `JSON.stringify` 进去，经 SSE 转发时只带数据字段。

```mermaid
flowchart TD
    ba["before-ask"] --> inj{"调用 e.inject"}
    inj -->|是| tmp["提示只挂本轮"]
    inj -->|否| req["问模型"]
    tmp --> req
    req --> tr["tool-approve"]
    tr --> den{"调用 e.deny"}
    den -->|是| no["拒绝并写回结果"]
    den -->|否| run["执行"]
    run --> st["step"]
    no --> st
```

事件都是纯数据，宿主可以原样经 SSE 转给前端；每件真实发生的事恰好一条事件。流式片段的名字和 AI SDK `fullStream` 一致（`text-delta`、`tool-input-end` 等）：

| `type` | 字段 | 含义 |
|------|------|------|
| `request-start` | `model, start, attempt, compact?` | 一次模型请求真正发出（每次尝试一条，重试会再来一条）；`model` / `start` 和请求记录同义 |
| `text-start` / `reasoning-start` | `start, compact?` | 一段正文 / 思考开始推送，`start` 是时间戳（只在流式时有） |
| `text-delta` / `reasoning-delta` | `text, compact?` | 正文 / 思考片段 |
| `text-end` / `reasoning-end` | `end, compact?` | 这一段推完，`end` 是时间戳：种类切换、开始写工具调用、或请求收尾时发；失败的尝试不补（`request-error` 就是收尾） |
| `request-end` | `usage, request, compact?` | 这次请求成功收尾：补齐的用量 + 请求记录（和写进 history 的 `request` 相同） |
| `request-error` | `attempt, error: { kind, message, statusCode? }, retry?: { delay, maxTries? }, compact?` | 这次尝试失败（已先以 `role: 'error'` 记进 history 并发过 `message`，`error.message` 就是那条的正文；与上一条相同的错误不重复写入）；带 `retry` = 等 `delay` 毫秒后重试（`maxTries` 省略 = 不限），不带 = 放弃（最终失败，或上下文超长转去压缩） |
| `tool-input-start` | `toolCallId, toolName, start` | 模型开始写一个工具调用，`start` 是时间戳（流式原生工具；供应商不分段推参数时没有） |
| `tool-input-delta` | `toolCallId, delta` | 调用参数的原始文字片段，边写边推（JSON 可能还没写完） |
| `tool-input-end` | `toolCallId, end` | 参数写完，`end` 是时间戳，紧接着是 `tool-call` |
| `before-ask` | `tokens, budget, compactThreshold, ratio, ratioSource, inject` | **会被等待**：每次向模型发请求之前（含超长压缩后的重发，不含 ask 内部重试和压缩请求）。`e.inject(文字或消息)` 把内容临时挂在这次请求上，不进 history。`ratioSource`：`'usage'` 学到的 / `'host'` 宿主给的 / `'default'` 默认值 |
| `tool-call` | `call` | 模型写完一个调用，在 `request-end` 之前发（流式原生工具当场发，非流式和文字工具模式在解析完后发）。无效调用也会发（`call.invalid` 有值） |
| `tool-approve` | `toolCallId, toolName, deny` | **会被等待**：assistant 已写入 history，工具即将执行。不调用 `e.deny(原因?)` 就执行；原因作为拒绝结果交给模型。无效调用和服务端已执行的调用没有这条 |
| `tool-run` | `toolCallId, toolName, start` | 工具真正开始执行：`start` 是开始时刻（绝对毫秒），和它的 `tool-result` 里 `result.start` 相同。被拒绝、无效、开始前取消、工具不存在的调用没有这条 |
| `tool-output` | `toolCallId, stream, data` | 工具的实时输出：`run` 里调的 `onOutput`；文件工具的 stdout / stderr 自动转来 |
| `message` | `message` | **会被等待**：刚写进 history 的完整消息（含真实 `id`）。`send` 的用户输入、模型回复、工具结果、错误记录、压缩总结都会来一条；与上一条相同的 error 不追加也不发。宿主可按这条在界面上展示真实消息；落盘请等 `step`（单条 assistant 可能还带着没结果的调用，那时的 history 还不能直接发给模型） |
| `tool-result` | `result` | 工具结果。执行过的调用在它完成的那一刻就发，不等同一轮其它并发调用；没执行的（拒绝、无效、开始前取消）在结果写进 history 后发。真正执行过的带 `start` / `end`（绝对毫秒），history 的 tool-result 块里也有，耗时 = `end - start`；拒绝、无效、没开始就取消的没有 |
| `step` | `step, reply, results` | **会被等待**：这一轮的回复和所有工具结果都已写进 history，此刻的 history 可以直接发给模型，适合落盘 |
| `compact-start` | `reason, tokens` | 开始压缩：`'auto'`（估算到阈值）/ `'overflow'`（模型报超长）/ `'manual'`；`tokens` 是触发压缩那一刻的估算输入 token（和压缩判定同源、含工具表；手动压缩是压缩前的估算），宿主弹条直接显示它 |
| `compact-end` | `reason, summary, before, after, budget, compactThreshold, ratio, ratioSource, chars, media, usage` | 压缩完成，总结已写进 history；其余是压缩前的估算诊断 |
| `warning` | `message` | 不合格的工具对象（含坏工具文件）、工具重名、写入时校验不过被跳过的 history 消息、history 里有发不出去的消息（system / 未知 role / 没有 content）等 |

**请求的生命周期：** 每个 `request-start` 后面必有一个 `request-end` 或 `request-error` 收尾（用户 `stop()` 除外：那是操作不是故障，`send` 以 `aborted` 拒绝），
前端据此只在真的有请求时显示请求条。重试是"失败的 `request-error`（带 `retry`）→ 等待 → 新的 `request-start`（`attempt + 1`）"；
失败那次尝试里已经冒出来的片段和调用作废（不进 history），按 `request-error` 丢掉即可。

**一次工具调用从生成到结果：** `before-ask`（可 `inject`）→ `request-start` → `tool-input-start` → `tool-input-delta`…（模型边写参数边冒出来）→ `tool-input-end` → `tool-call` → `request-end`
→ `message`（assistant 已写入）→ `tool-approve`（可 `deny`；不调用就执行）→ `tool-run`（真正开始执行）→ `tool-output`… → 每个执行过的调用完成时各发一条 `tool-result` → 全部完成后按调用顺序写 `message`（tool 已写入）→ 这一轮所有结果写完后 `step`。
被拒绝的调用从 `tool-approve` 直接到 `message` / `tool-result`（拒绝结果）；无效调用没有 `tool-approve`，直接到 `message` / `tool-result`（"调用无效"）。
有输入的 `send` 会先发一条用户消息的 `message`，再开始请求。

文字工具模式（`request.textTools`）下流式照常：调用块之外的正文边收边推，只有可能是调用块的那一段先扣住，确认不是调用再推出。

**压缩也是流式的。** 压缩开始时先来一条 `compact-start`（一次压缩一条），之后压缩模型自己的请求事件
（`request-start` / `reasoning-*` / `text-*` / `request-end` / `request-error`）都带 `compact: true`，宿主可以实时展示"正在压缩：模型在想什么、总结正文是什么"，
又不会和正式回答混在一起。压缩成功后来一条 `compact-end`（含总结正文）；压缩失败则没有 `compact-end`。循环里的压缩请求出错时，错误已以 `role: 'error'` 记进 history，这一轮结束并回到开头。宿主直接调用 `agent.compact()` 时，错误仍抛给调用方。
上下文超长时的顺序是：`message`（error）→ `request-error`（不带 `retry`）→ `compact-start` → 压缩请求 → `message`（compact）→ `compact-end` → 新的 `before-ask` → 新的 `request-start`。
压缩请求的流式跟随主配置的 `request.stream`（默认流式）；非流式时没有 `text-*` / `reasoning-*` 片段，其余事件不变。想换压缩模型，设 `config.compact.model`。

### `agent.stop()`

立即停止：中断模型请求，不再等 `before-ask` / `tool-approve` 回调，abort 正在执行的工具（文件工具的子进程直接 SIGKILL），给没结果的调用补上"已取消"。
不等工具自己停下：没接 `signal` 的内存工具在后台跑完，结果丢掉。返回 `Promise<{ stopped: true, wasRunning: boolean }>`，
**只在循环已经退出、history 已经补完之后才兑现**。`wasRunning` 表示调用时是否有运行。正在跑的 `send` 会以 `kind: 'aborted'` 拒绝。

### `agent.compact(callbacks?)`

强制压缩一次，走 `config.compact.fn`（或内置总结），把返回的消息追加进 history，并返回总结文字（事件同样通过 `onEvent` 推送）。

### `Agent.LLM.ask(request, onEvent?)`

不建实例直接问模型：传完整的 `{ model, baseURL, apiKey, protocol, system, messages, tools, textTools, reasoning, stream, includeUsage, cache, provider, maxTokens, retry, signal }`（这里请求参数是平铺的，和 `config.request` 里的同名字段一一对应），
返回 `{ text, reasoning, toolCalls, usage, request, messages }`，流式与非流式形状一致。`usage` 五个字段缺的补 0 方便累加；`request` 是上文 ④ 的请求记录（loop 把它挂到写进 history 的消息上）。
`reasoning` 是这次回复的思考全文（没有思考就是空串），`text` 是正文全文：流式时宿主可以拿它们核对推送过的片段有没有漏。
`onEvent` 收到这次请求的 `request-start` / `text-*` / `reasoning-*` / `tool-input-*` / `tool-call` / `request-end` / `request-error`（含重试）。不执行工具，所以没有 `before-ask`、`tool-approve` 及之后的事件。`tools` 只要 `{ description, parameters }`，不会执行。

### `Agent.Tool.load(paths)`

把工具文件 / 目录读成工具对象，返回的对象可直接放进 `agent.tools`。详见[工具文件：Agent.Tool.load](#工具文件agenttoolload)。

### 公开字段

| 字段 | 说明 |
|------|------|
| `history` | 消息数组（AI SDK 标准消息 + `id`，`assistant` / `compact` 另带请求记录 `request`，外加 `compact` 总结和 `error` 记录——模型请求出错时 loop 写的，或宿主自己写的）。宿主可直接读写；`error` 永远不发给模型，`request` 发送时去掉 |
| `tools` | 工具对象数组，增删或整份替换下一轮生效 |
| `config` | 活配置，下一笔请求（含重试）生效，包括 `model` 和 `media` |
| `contextRatio` | 冷启动的"每字符 token"估算比例；学到真实值之前用它 |
| `ratios` | 按模型名学到的比例 `{ 模型名: 比例 }`，宿主可持久化后下次传回 |

---

## 上下文与压缩

history 里原文一条不少；每次请求只从里面**现挑**发给模型的内容：

1. 最新一条总结——**折进 system**，不当成消息（当消息发，模型会以为用户塞给它一张表，从头重做）；
2. 这条总结的 `until` 之后的全部原文。总结追加在末尾，所以 `until` 之后、总结之前那段还没被压掉的原文也在里面。没有 `until` 的总结（宿主自定义压缩写的）当作覆盖它前面的全部原文。

一轮是一条 user，或一次 assistant 连同它调用的全部工具结果。内置压缩从当前上下文最前面按轮取一段，这一段大约是「压缩模型上下文上限 × `compact.front`」。没配 `compact.model` 时压缩模型就是主模型，上限用 `maxContextTokens`。工具结果按原文交给压缩模型，不再换成占位。总结记下这一段最后一条原文的 id，作为 `until`。
前面有被总结盖住的原文、且发出去的第一条不是 user 时，最前面补一条 user 角色的上下文标记。标记只进本次请求，不写进 history。
history 里发不出去的消息（`system`、未知 role、没有 content）跳过并发一次 `warning` 事件，保证发出去的永远是合法上下文。估算超过 `compact.threshold`，或模型报上下文超长时，压缩前面一段，写回总结，再回到开头重新拼、重新判断。还超就再压下一段，直到装得下才问模型。
如果最前面一轮本身就大于压缩模型上限乘以这个比例，这一轮仍会整轮送去压缩。压完仍装不下时，继续按流程再压，这种情况交给用户自己处理。
二次压缩会把上一版总结并进提示词，越压不会越忘。token 估算比例在每次拿到真实 usage 后按模型名校准。

---

## 上生产前

| 旋钮 | 为什么要设 |
|------|------------|
| `retry.timeout` | 默认不限单笔时长，卡住的请求会一直等 |
| `retry.maxElapsed` / `retry.filter` | 默认重试所有可重试错误且无总上限；建议收口，或跳过 `auth`、`request` |
| `maxContextTokens` | 按你模型的窗口调 |
| `maxToolOutput` | 按模型窗口和工具特性设置（默认不截断） |

这个包不限制循环轮数。要兜住"一直调工具停不下来"，由宿主用计时器调 `agent.stop()`，或提供一个返回 `stop: true` 的收尾工具。

---

## 项目架构

```
index.ts                包入口：导出 Agent（Agent.LLM.ask、Agent.Tool.load）和类型
src/
  agent.ts              唯一的状态持有者：create / send / stop / compact、Agent.LLM、Agent.Tool
  loop/run.ts           一次 send 的完整循环（loop 是 history 唯一的写入者）
  loop/compact.ts       压缩：拼总结请求、问模型、写 role:compact、发 compact-end
  loop/decide.ts        每轮结束后的继续 / 提醒 / 结束判定
  context/build.ts      从 history 现挑这一次要发的上下文
  model/ask.ts          问一次模型（流式 / 非流式 / 文字工具），重试
  model/configure.ts    按协议建 provider、提示词缓存
  model/text-tools/     文字协议工具：describe 描述、parse 解析
  tools/run.ts          并行执行一轮的工具调用：传 signal、和 abort / 超时赛跑、整形截断
  tools/shape.ts        工具对象校验（verify）、结果整形与截断（shape）
  tools/load.ts         Agent.Tool.load：文件 / 目录 → 工具对象（getter 热更新），loop 不导入它
  tools/spawn.ts        工具文件的子进程：执行（IPC，abort 即 SIGKILL）、读元数据（可同步）
  tools/child.ts        子进程入口
  history.ts            追加、按回合切分、未答复的调用
  utils/                errors（错误分类）、retry（重试）、tokens（估算与校准）
  types.ts              全部共享类型
```

导入只能往下指：`agent > loop > {context, model, tools} > history > utils > types`，同层能力模块互不导入，
`npm run check` 会检查（`scripts/check-imports.ts`）。

---

## 开发与发布

```bash
npm test          # 全部测试（node --test，用 ai/test 的 mock 模型，不联网）
npm run check     # tsc 类型检查 + 导入方向检查
npm run build     # 打包 dist/agent-core.js + dist/types，并在临时目录自检
```

开发时工具子进程直接从 `src/tools/child.ts` 启动；打包时 `scripts/build.ts` 把子进程入口打成文本内联进产物，
产物里以 `node -` 从 stdin 启动，不依赖任何包内文件路径。版本与发布流程见 [AGENTS.md](AGENTS.md)。

---

## 这个包不做什么

- **不保存对话。** `history` 就是内存里的数组，存库、按用户隔离由宿主做（`step` 事件是落盘的好时机）。
- **不管插件、技能和 MCP。** 插件 → 工具的映射、开关、渲染、MCP 连接都在宿主；核心只看这一轮的工具对象（`Agent.Tool.load` 的对象带 `path` 方便宿主分发）。
- **不算钱。** `usage` 是原始 token 数。
- **不做用户、权限和沙箱。** 要拦工具就在 `tool-approve` 上调用 `e.deny()`。
- **不管并发排队和限流。** 一个实例就是一段对话；要多段对话就建多个实例。
- **不绑定运行时。** 子进程、IPC、打包全用标准 `node:` API，Node、Bun 都能跑。
