/*
共享类型：整个 src/ 只有这一份类型定义，这里不写任何逻辑、不导入任何本项目文件。

为什么单独成文件：类型如果放在 agent.ts，loop / context 为了拿 State 就得反过来导入 agent，
破坏"依赖只往下指"的规则。所以所有文件都 `import type` 这里，它自己只引用 AI SDK 和 zod 的类型。

分组：
1. 配置（Config 及其子项）——宿主随时可改，下一轮生效；
2. 历史消息（Message）——AI SDK 标准消息 + id（assistant 和 compact 另带请求记录 RequestRecord），外加 compact / error 两种自定义 role；
3. 工具（Tool 工具对象、ToolContext 执行上下文、调用与结果）；
4. 问模型（AskRequest / Reply）——Agent.LLM.ask 的公开契约；
5. 回调与返回值（Callbacks / Event / Answer）；
6. 运行时状态（State / Internal）——loop 通过参数拿到它，从不导入 agent。
*/

import type { AssistantModelMessage, LanguageModel, ModelMessage, UserContent, JSONSchema7 } from 'ai'
import type { z } from 'zod'

// ---------- 1. 配置 ----------

// 模型协议只是一个参数：同一份请求数据，换协议就换 AI SDK 的 provider。
export type Protocol = 'chat' | 'responses' | 'anthropic' | 'gemini'

// 模型：字符串（配 baseURL / apiKey / protocol 现连），或宿主自己建好的 AI SDK 模型实例。
export type ModelInput = string | LanguageModel

// 按媒体类型逐项开关；没写的一律视为 false（不发）。对象而不是布尔，因为多数模型只支持图片。
// 没开的类型在发给模型前换成一句占位文字（history 原样保留，换个支持的模型马上能看到原件）。
export interface MediaSwitch { image?: boolean; audio?: boolean; video?: boolean; file?: boolean }

// 思考内容回传：有的供应商强制要求把上一轮的思考原样发回（如部分推理模型的工具调用），有的直接拒收。
// 'send' 原样发回，'strip' 发送前摘掉（history 里始终保留）。
export type ReasoningMode = 'send' | 'strip'

// 压缩模型：不设则沿用主模型。maxContextTokens 是这个压缩模型自己的上下文上限，用来决定一次压前面多少。
export interface CompactModel {
    model: ModelInput
    baseURL?: string
    apiKey?: string
    protocol?: Protocol
    maxContextTokens?: number
}

// 循环收尾：idleRounds 连续几轮不调工具就结束（默认 1，Infinity 则永不因此结束）；
// idleReminder 是没调工具、还没到上限时临时挂上的提醒，不进 history；
// isAnswerToolSplit 给「回答」和「是否调用工具」分开的模型（如 GPT 的 response 协议转成 chat）：打开后第一次没调工具不提醒，从第二次起才提醒。
export interface LoopOptions { idleRounds?: number; idleReminder?: string; isAnswerToolSplit?: boolean }

// 怎么发请求：主请求和压缩请求都从这里取，组装时平铺进 AskRequest。
export interface RequestOptions {
    stream?: boolean
    maxTokens?: number                        // 单次生成的最大输出 token（压缩请求不沿用）
    provider?: Record<string, unknown>        // 原样透传给 AI SDK 的生成参数
    cache?: CacheOption
    includeUsage?: boolean                    // chat 协议流式时请求 usage（stream_options），默认 true；不认这个字段的中转站设 false
    reasoning?: ReasoningMode                 // 历史里的思考内容发不发回模型，默认 'strip'
    textTools?: boolean                       // 显式开关：打开后用文字协议模拟工具调用（压缩请求不用）
}

// 压缩：什么时候压、用什么压、一次压多少。上下文预算 maxContextTokens 留在 Config 顶层（build 和压缩都用）。
export interface CompactOptions {
    fn?: CompactFn                            // 自定义压缩：吃进 history，返回要追加的消息；不设则用内置总结压缩
    model?: CompactModel                      // 压缩用的模型；不设则用主模型
    front?: number                            // 一次压缩取前面多少：压缩模型上下文上限的比例，默认 0.8
    threshold?: number                        // 估算达到预算的这个比例就压缩，默认 0.8
}

// 自定义压缩：传入当前 history 和取消信号，返回要追加进 history 的消息（默认实现追加一条 role:'compact' 总结）。
export type CompactFn = (history: Message[], ctx: { signal?: AbortSignal }) => Promise<CompactOutput> | CompactOutput
export type CompactOutput = Array<import('ai').ModelMessage | Omit<CompactMessage, 'id'>>

// 提示词缓存：true 用默认键；对象自定义键和保留时长；false 关闭。额外请求体字段写在 provider.body。
export type CacheOption = boolean | { key?: string; retention?: string }

// 重试过滤：函数直接判断（返回 false = 不重试）；对象的 shouldRetry 返回 false、或命中任一 skip 维度即不重试。
export type RetryFilter = ((error: unknown) => boolean) | { shouldRetry?: (error: unknown) => boolean; skipCodes?: number[]; skipText?: string | RegExp; skipKinds?: ErrorKind[] }

// 重试参数：问模型时由 config 的平铺字段收拢成这一份，Agent.LLM.ask 单独用时直接传它。
export interface RetryOptions {
    maxTries?: number      // 最多再重试几次；不设 = 不限，0 = 不重试
    maxElapsed?: number    // 重试总时长上限（毫秒）；不设 = 不限
    baseDelay?: number     // 第一次退避的基数（毫秒）
    maxDelay?: number      // 单次退避上限（毫秒）
    timeout?: number       // 单次请求超时（毫秒）；不设 = 不限
    filter?: RetryFilter   // 宿主自己的"不想重试"规则
}

// Agent 的活配置：每一轮请求前现读，宿主改了下一轮就生效。默认值写在读它的那个文件里，
// 这样宿主整份替换 agent.config 也不会丢默认值。
export interface Config {
    model: ModelInput
    baseURL?: string
    apiKey?: string
    protocol?: Protocol
    system?: string
    media?: MediaSwitch                       // 发给模型的媒体类型开关；没开的换成占位文字，不报错、不改 history
    request?: RequestOptions                  // 怎么发请求：流式、输出上限、透传参数、缓存、思考回传、文字工具
    maxToolOutput?: number                    // 单个工具结果最多保留多少字符；默认不截断（截断时保留开头 70% + 结尾 30%）
    parallelTools?: boolean                   // 同一轮多个工具调用是否并行执行，默认 true；设 false 时按调用顺序逐个「审一个、跑一个」
    maxContextTokens?: number                 // 上下文预算，默认 128000；Infinity 关闭自动压缩
    compact?: CompactOptions                  // 压缩：自定义函数、压缩模型、一次压多少、阈值
    loop?: LoopOptions                        // 循环收尾：连续几轮不调工具就结束、提醒文字、回答与调工具分开的模型
    retry?: RetryOptions                      // 重试与单次超时（retry.timeout）
}

// ---------- 2. 历史消息 ----------

// 请求记录：产出这条消息的那次模型请求（一次请求 = 一条 assistant / compact 消息，纯调工具也算）。
// 只有模型、没有供应商；start 是请求发出的毫秒时间戳，first / duration 是相对它的耗时（毫秒）；
// first 只在流式时有：模型吐出第一个片段的时刻 - start，等于最早那个 -start 事件的时间戳 - start（文字工具模式扣住的正文除外，那时 text-start 更晚）；usage 只放供应商真报了的字段（缓存读写都算在 input 里），一个都没报就没有 usage。
// 和失败记录的 request 同名对称：成功的请求挂在回复上，失败的挂在 error 上。build 发给模型前去掉。
export interface RequestRecord {
    model: string
    start: number
    first?: number
    duration: number
    usage?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number }
}
// 总结：history 里的一条普通消息，只追加；build 时把最新一条折进 system。request 是写这份总结的那次压缩请求。
export interface CompactMessage { id: string; role: 'compact'; content: string; until?: string; request?: RequestRecord }
// 失败记录：loop 记下的模型请求错误（request 里是 kind / statusCode / model / attempt 等），或宿主自己写的；存进 history 供渲染，永远不发给模型。
export interface ErrorMessage { id: string; role: 'error'; content: string; request?: unknown }
// 模型回复：AI SDK 的 assistant 消息带 id，loop 写入时挂上 request（宿主自己写的可以没有）。
export type AssistantMessage = AssistantModelMessage & { id: string; request?: RequestRecord }
// history 的一条：AI SDK 标准消息带 id（assistant 另带 request），或上面两种自定义 role。
export type Message = (Exclude<ModelMessage, AssistantModelMessage> & { id: string }) | AssistantMessage | CompactMessage | ErrorMessage
export type Role = Message['role']
// 追加前的草稿：id 可省，append 时补上。
export type Draft = Message extends infer M ? (M extends Message ? Omit<M, 'id'> & { id?: string } : never) : never

// ---------- 3. 工具 ----------

// 工具参数：JSON Schema 直接写，也可以写 zod schema——核心在 verify 时把 zod 转成 JSON Schema（draft-7）喂模型，
// 对模型侧没有区别。不用 / 没装 zod 的工具照旧写 JSON Schema。
export type ToolParameters = JSONSchema7 | z.ZodType

// run 收到的参数：具体的 zod schema 能推导出具体类型（Agent.Tool.define 或 Tool<具体 schema>）；JSON Schema 推不出来，就是 any。
// zod 4.6.7 的 ZodObject 用条件推断 Output 只会得到 unknown，z.infer（即 _output 索引）才推得出具体形状。
export type ToolArgs<Parameters extends ToolParameters> = Parameters extends z.ZodType ? z.infer<Parameters> : any

// 工具对象：核心只认这一种工具。来源（内存里直接写、Agent.Tool.load 读文件、宿主自己接的 MCP）核心一概不管。
// 每轮请求前现读 name / description / parameters（可以是 getter），所以对象的内容变了下一轮就生效。
// 工具文件的默认导出也是这个形状：零依赖（不依赖 agent-core）的纯定义，一个文件一个工具。
export interface Tool<Parameters extends ToolParameters = ToolParameters> {
    name: string
    description: string
    parameters: Parameters                                    // JSON Schema 或 zod schema（zod 的转成 JSON Schema 喂模型）
    run: (args: ToolArgs<Parameters>, context: ToolContext) => unknown // 可以是 async 函数或生成器（生成器只在工具文件里支持）
    toModelOutput?: (options: { output: unknown; input: unknown; toolCallId: string }) => unknown // 可选：把结果改写成给模型看的输出块（与 AI SDK 同签名）
    timeout?: number                                          // 可选：单次执行超时（毫秒）
}

// run 的第二个参数。signal 在 stop() 或超时时 abort：愿意配合的工具自己监听；不配合的核心也不等它，结果直接丢掉。
// onOutput 把实时进度交给宿主（tool-output 事件）；工具文件的 console.log 等输出由子进程自动转过来。
export interface ToolContext {
    signal: AbortSignal
    toolCallId: string
    onOutput: (stream: 'stdout' | 'stderr', data: string) => void
}

// 模型发出的一次工具调用。invalid 有值表示这次调用本身不合法（参数解析失败、不符合 schema、文字工具写坏），
// 值是原因：loop 不执行、deny 也不生效，直接把原因作为错误结果交给模型重写。
export interface ToolCall { toolCallId: string; toolName: string; input: unknown; invalid?: string }

// 一次工具调用的结果：错误也是结果（写进 history 交给模型），stop 表示工具要求结束循环。
export interface ToolResult extends ToolCall {
    output: unknown
    error?: string
    stop?: boolean
    cancelled?: boolean   // 被 stop() 打断：补一条"已取消"，保证 history 不坏
    start?: number        // 开始执行的时刻（绝对毫秒，同 RequestRecord.start）；没真正执行过的调用没有
    end?: number          // 拿到结果或被打断的时刻；也写进 history 的 tool-result 块，宿主刷新后仍能算耗时
}

// ---------- 4. 问模型 ----------

// Agent.LLM.ask 的入参：完整传入，不依赖任何实例。tools 只要描述，不要执行器。
export interface AskRequest {
    model: ModelInput
    baseURL?: string
    apiKey?: string
    protocol?: Protocol
    system?: string
    messages: ModelMessage[]
    tools?: Record<string, { description: string; parameters: ToolParameters }> // JSON Schema 或 zod schema；zod 的在 ask 里当场转成 JSON Schema
    textTools?: boolean
    reasoning?: ReasoningMode                                 // 默认 'strip'：发送前摘掉 messages 里的思考块
    includeUsage?: boolean                                    // chat 协议是否请求流式 usage，默认 true
    stream?: boolean
    cache?: CacheOption
    provider?: Record<string, unknown>
    maxTokens?: number
    retry?: RetryOptions
    signal?: AbortSignal
}

// 为什么压缩：auto = 估算到阈值；overflow = 上一轮模型报上下文超长（错误已记进 history），这一轮先压；manual = 宿主调 agent.compact()。
export type CompactReason = 'auto' | 'overflow' | 'manual'

// 估算比例的来源：usage = 真实用量学到的；host = 宿主给的冷启动 contextRatio；default = 默认 0.6。
export type RatioSource = 'usage' | 'host' | 'default'

// 用量：五个字段都给数字，缺的补 0，方便宿主累加。
export interface Usage { inputTokens: number; outputTokens: number; totalTokens: number; cacheReadTokens: number; cacheWriteTokens: number }

// ask 的统一结果：流式与非流式完全一致。messages 是要追加进 history 的 AI SDK 消息（不带 id）。
// reasoning 是这次回复的思考全文（没有就是空串），宿主可以拿它和流式推送过的 reasoning 片段核对。
// usage 补齐成数字方便累加；request 是这次请求的记录（用量只含真报了的），loop 把它挂到写进 history 的消息上。
export interface Reply { text: string; reasoning: string; toolCalls: ToolCall[]; usage: Usage; request: RequestRecord; messages: ModelMessage[] }

// 错误分类：抛出的模型错误都带 kind，宿主按它分支。
export type ErrorKind = 'aborted' | 'auth' | 'limit' | 'timeout' | 'server' | 'network' | 'request' | 'overflow' | 'empty' | 'unknown'

// ---------- 5. 回调与返回值 ----------

// 循环为什么结束：模型正常收尾 / 连续不调工具 / 工具要求停止。
export type Reason = 'no-tool' | 'tool-stop'

// send 的返回值：和回调里实时反馈的内容一致。steps 是这次 send 发给模型的轮数（重试算同一轮，压缩不算）。
export interface Answer { reason: Reason; text: string; steps: number; usage: Usage }

// stop() 的结果：只在当前运行（send / compact）已经收尾、history 已经补完之后才兑现。
export interface Stopped {
    stopped: true          // 固定为 true：拿到这个值就说明已经完全停下
    wasRunning: boolean    // 调用时是否有运行在进行（没有时 stop 什么也不用做）
}

// decide 的判断结果：继续、挂一条临时提醒后继续、或结束并给出原因。
export type Decision = { action: 'continue' } | { action: 'remind'; reminder: string } | { action: 'end'; reason: Reason }

// 每次 send 传入的回调，全部可选。只剩 onEvent 一个入口：通知和需要宿主作答的事都走事件。
// 返回 Promise 时，message / tool-approve / step / before-ask 会被等待（tool-approve 和 before-ask 带方法让宿主作答）。
export interface Callbacks {
    onEvent?: (event: Event) => unknown
}

// 调用已写入 history、即将执行：不调用 deny 就执行；reason 会作为拒绝结果交给模型。
export interface ToolApproveEvent {
    type: 'tool-approve'
    toolCallId: string
    toolName: string
    deny: (reason?: string) => void
}

// 每次向模型发请求之前：可 inject 临时内容（不进 history）。字符串当作一句用户话，也可传一条完整消息。
export interface BeforeAskEvent {
    type: 'before-ask'
    tokens: number
    budget: number
    compactThreshold: number
    ratio: number
    ratioSource: RatioSource
    inject: (text: string | import('ai').ModelMessage) => void
}

// 一次模型请求失败的说明：纯数据（宿主可原样序列化），message 就是写进 history 那条 role:'error' 的正文。
export interface RequestError { kind: ErrorKind; message: string; statusCode?: number }

/*
事件：核心发生的每一件事恰好一条，按 type 区分。数据字段可以原样经 SSE 转发；tool-approve.deny / before-ask.inject 是给宿主作答的方法，不会被序列化。
一次模型请求（每次尝试）：request-start →（text-* / reasoning-* / tool-input-* 流式片段、tool-call）→ request-end 或 request-error，必有一个收尾；
名字和 AI SDK fullStream 一致；正文 / 思考每段是 -start → -delta… → -end，失败的尝试不补 -end；
失败的尝试里已经冒出来的片段和调用作废（不会写进 history），宿主按 request-error 丢掉即可。
每追加一条 history（用户输入、模型回复、工具结果、错误记录、压缩总结）就发一条会被等待的 message，带真实 id 的完整消息；重复的 error 不追加也不发。
一次工具调用：tool-input-start → tool-input-delta…（供应商不分段时没有）→ tool-input-end → tool-call → request-end → message
→ tool-approve（会被等待，带 deny；不调用就执行；无效调用没有）→ tool-run（真正开始执行，带 start）→ tool-output…（拒绝的没有）→ tool-result。
request-error 带 retry 表示等 delay 毫秒后重试（接着是新的 request-start），不带就是这次请求放弃了
（最终失败、或上下文超长转去压缩）。用户 stop() 不发 request-error（那是操作，不是故障）。
压缩：compact-start → 压缩模型自己的请求事件（都带 compact: true）→ compact-end（带诊断）；压缩失败时没有 compact-end。
*/
export type Event =
    | { type: 'request-start'; model: string; start: number; attempt: number; compact?: true }   // 请求真正发出：模型名、开始时间（同 RequestRecord）、第几次尝试
    | { type: 'text-start' | 'reasoning-start'; start: number; compact?: true }                   // 一段正文 / 思考开始推送：时间戳（只在流式时有）
    | { type: 'text-delta' | 'reasoning-delta'; text: string; compact?: true }                    // 正文 / 思考片段
    | { type: 'text-end' | 'reasoning-end'; end: number; compact?: true }                         // 这一段推完了：时间戳
    | { type: 'request-end'; usage: Usage; request: RequestRecord; compact?: true }               // 请求成功收尾：补齐的用量 + 请求记录
    | { type: 'request-error'; attempt: number; error: RequestError; retry?: { delay: number; maxTries?: number }; compact?: true } // 这次尝试失败；maxTries 省略 = 不限
    | { type: 'tool-input-start'; toolCallId: string; toolName: string; start: number }           // 模型开始写一个工具调用：时间戳（只在流式原生工具时有）
    | { type: 'tool-input-delta'; toolCallId: string; delta: string }                             // 调用参数的原始文字片段（JSON 还没写完）
    | { type: 'tool-input-end'; toolCallId: string; end: number }                                 // 参数写完：时间戳（紧接着是 tool-call）
    | { type: 'before-ask' } & Omit<BeforeAskEvent, 'type'>                                       // 会被等待：即将问模型，可 inject
    | { type: 'tool-call'; call: ToolCall }                                                       // 模型写完一个调用（request-end 之前）
    | ToolApproveEvent                                                                                // 会被等待：调用已写入 history，即将执行，可 deny
    | { type: 'tool-run'; toolCallId: string; toolName: string; start: number }                  // 工具真正开始执行：开始时刻（绝对毫秒），和它的 tool-result.start 相同；没真正执行的调用没有这条
    | { type: 'tool-output'; toolCallId: string; stream: 'stdout' | 'stderr'; data: string }      // 工具的实时输出（context.onOutput；工具文件的输出自动转来）
    | { type: 'message'; message: Message }                                                       // 会被等待：刚写进 history 的完整消息（含真实 id）；重复的 error 不发
    | { type: 'tool-result'; result: ToolResult }                                                 // 工具结果：执行过的在它完成那一刻发，不等同一轮其它并发调用；没执行的在结果写进 history 后发
    | { type: 'step'; step: number; reply: Reply; results: ToolResult[] }                         // 会被等待：这一轮已写进 history，宿主可在这里安全持久化
    | { type: 'compact-start'; reason: CompactReason; tokens: number }                            // 开始压缩：tokens 是触发那一刻的估算输入 token（loop 触发时和压缩判定用的是同一个数），宿主弹条直接显示，不用读滞后的 before-ask 采样
    | ({ type: 'compact-end' } & CompactInfo)                                                     // 压缩完成：总结已写进 history
    | { type: 'warning'; message: string }                                                        // 坏工具（含坏工具文件）、重名工具被跳过，history 里有发不出去的消息等

// 压缩完成的通知：为什么压、总结正文、压缩前后的估算，以及估算是怎么来的（排查"为什么压"用）。
export interface CompactInfo {
    reason: CompactReason
    summary: string        // 写进 history 的总结正文
    before: number         // 压缩前估算的输入 token
    after: number          // 压缩后估算的输入 token
    budget: number         // 上下文预算 maxContextTokens
    compactThreshold: number
    ratio: number          // 估算用的每字符 token 比例
    ratioSource: RatioSource
    chars: number          // 压缩前上下文的文字字符数
    media: number          // 压缩前上下文的媒体块数
    usage: Usage           // 这一笔压缩请求的用量
}

// Agent.create 的入参：配置平铺，另带 id、初始 history 和工具对象。
export type CreateOptions = Config & { id?: string; history?: Message[]; tools?: Tool[]; contextRatio?: number; ratios?: Record<string, number> }

// send 的输入：一句话或内容块数组；省略 = 从当前历史继续。
export type Input = string | Exclude<UserContent, string>

// ---------- 6. 运行时状态 ----------

// 不公开的内部状态：只存在于 Agent 实例里，作为参数传给 loop / tools，绝不放在模块里。
export interface Internal {
    controller: AbortController | null                          // 当前运行的取消器：stop() abort 它，模型请求、before-ask / tool-approve 等待、工具执行都跟着停
    running: Promise<unknown> | null                            // 当前运行（send 或 compact）
    warned: Set<string>                                         // 已提醒过的警告，避免每轮重复
}

// loop 看到的状态：公开字段每次读取都取 Agent 上的最新值（宿主可整份替换），internal 是私有部分。
export interface State {
    readonly id: string
    readonly config: Config
    readonly history: Message[]
    readonly tools: Tool[]
    contextRatio: number | undefined
    readonly ratios: Record<string, number>
    readonly internal: Internal
}
