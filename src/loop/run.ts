/*
loop：唯一的编排者，也是整个项目里唯一写 history 的地方。自己不持有任何状态，状态都从参数 state 拿。

调用示例（只在 agent.ts 里）：
    const answer = await run(state, callbacks)              // send：跑到结束，返回 { reason, text, steps, usage, output }
压缩本身在同目录的 compact.ts（agent.compact() 直接用它）；这里只决定"何时压"。
run 的一轮（循环直到 decide 说结束，不设最大轮数）：
1. 现读工具：agent.tools 里的每个工具对象过一遍 tools/shape.verify，拿到这一刻的快照（getter 也在这时读，文件改了就是新值），
   不合格的（含坏工具文件）和重名的跳过并发 warning（同一条只警告一次），合成工具描述表；每次尝试发给模型前再读一次；
2. context/build 现拼上下文；over 为 true 就调 compact('auto') 后重新 build——"何时压"只在这里判断一处；
3. 每次问模型前发 before-ask（会被等待）：宿主可 e.inject(文字或消息)，连同上一轮 decide 的提醒，只挂在这一次请求上，不写 history；
4. model/ask 问模型（请求事件转给 onEvent；tool-call 先扣住，等写入 history 后再发）；拿到真实 usage 后校准 state.ratios；
   模型报 kind 'overflow' 时强制 compact('overflow') 一次再重发，最多 3 次；
   每条 request-error 都先追加一条 role:'error' 再转给宿主，相同的不重复；用户 stop() 不记；
5. 把回复（assistant 消息）追加进 history，并挂上 ask 给的请求记录 request；
6. 对每个工具调用发一条会被等待的 tool-call（带 deny）：不调用就放行；无效调用只通知不执行；
   被拒绝的写拒绝结果；放行的先各发一条 tool-run，再交给 tools/run 并行执行（stop() 时不等工具停下）；
7. 结果按调用顺序追加进 history（tool 消息），并发 tool-result 事件，再等 step 事件跑完；
8. loop/decide 判断：继续、带提醒继续、或结束。

每个出口（正常结束、stop()、出错）都会用 history.unanswered 给悬空的调用补一条"已取消"结果，保证 history 不坏。
stop() 时 state.internal.controller 被 abort：ask 抛 kind 'aborted'，run 补完结果后以 cancelled() 拒绝。
导入：同目录 decide、compact；context/build；model/ask；tools/shape、tools/run；history；utils。从不导入 agent。
*/

import type { JSONSchema7, ModelMessage } from 'ai'
import type { Answer, AskRequest, Callbacks, Draft, Event, Reply, State, Tool, ToolResult, Usage } from '../types.ts'
import { decide, DEFAULT_IDLE_REMINDER } from './decide.ts'
import { compact } from './compact.ts'
import { build } from '../context/build.ts'
import { ask } from '../model/ask.ts'
import { verify } from '../tools/shape.ts'
import { run as execute } from '../tools/run.ts'
import { record, unanswered } from '../history.ts'
import { calibrate } from '../utils/tokens.ts'
import { cancelled, classify, tell } from '../utils/errors.ts'
import { options } from '../utils/retry.ts'

// 上下文超长时最多"压缩后重发"几次（照抄 Roo Code 的 MAX_CONTEXT_WINDOW_RETRIES）。
export const OVERFLOW_RETRIES = 3

// 把一次请求的用量加进合计（run 和 compact 都要累加，所以抽出来）。
function add(total: Usage, usage: Usage): void {
    total.inputTokens += usage.inputTokens
    total.outputTokens += usage.outputTokens
    total.totalTokens += usage.totalTokens
    total.cacheReadTokens += usage.cacheReadTokens
    total.cacheWriteTokens += usage.cacheWriteTokens
}

/*
run：按文件头的八步跑完一次 send，返回最终结果。

- 每一笔请求（含每次重试）前都从 state 现读 config / tools / history 整份重拼（含 messages，媒体开关等也一起跟上），宿主运行中改它们，下一笔就生效；
- 宿主回调一律经 utils/errors.tell 调用：回调抛错或返回被拒绝的 Promise 都不影响循环；message / tool-run / step / tool-call / before-ask 会等它跑完；
- 返回的 text 是最后一次模型回复的正文，steps 是这次 run 问了模型几轮，usage 是全部请求（含压缩请求）的合计，output 是结构化输出（config.output 有值时）；和回调里实时给出的内容一致；
- 连续不调工具的计数 idle、提醒文字、用量合计都是这次调用的局部变量，不进 state。
*/
export async function run(state: State, callbacks: Callbacks = {}): Promise<Answer> {
    const { internal } = state
    const signal = internal.controller?.signal ?? new AbortController().signal // 这次运行的取消信号：开始时取一次，stop() 会 abort 它。
    const usage: Usage = { inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
    let idle = 0                                                        // 连续几轮没调工具
    let step = 0                                                        // 第几轮模型请求（重试算同一轮，压缩不算）
    let reminder = ''                                                   // decide 给的临时提醒，只挂在下一次请求上
    const emit = (event: Event) => tell(callbacks.onEvent, event)       // 永不拒绝；需要等宿主的地方 await，其余 void
    try {
        while (true) {
            if (signal.aborted) throw cancelled()
            // --- 1. 现读工具：每个工具对象 verify 一次拿快照；坏的、重名的跳过并警告一次；合成发给模型的描述表 ---
            const tools = new Map<string, Tool>()
            let schemas: Record<string, { description: string; parameters: JSONSchema7 }> = {}
            const readTools = () => {
                tools.clear()
                schemas = {}
                for (const one of state.tools) {
                    try {
                        const tool = verify(one)
                        if (tools.has(tool.name)) throw new Error(`工具名 ${tool.name} 重复，已跳过后出现的那个`)
                        tools.set(tool.name, tool)
                        schemas[tool.name] = { description: tool.description, parameters: tool.parameters }
                    } catch (error) {
                        const message = (error as Error)?.message ?? String(error)
                        if (!internal.warned.has(`tool:${message}`)) { internal.warned.add(`tool:${message}`); void emit({ type: 'warning', message }) }
                    }
                }
            }
            readTools()
            // --- 2. 现拼上下文；超长就压一次再拼（每轮最多压一次：压完仍超长通常是压不动了，循环压只会烧钱）---
            let built = build(state, schemas, callbacks.onEvent)
            if (built.over) { add(usage, (await compact(state, callbacks, 'auto')).usage); built = build(state, schemas, callbacks.onEvent) }

            // --- 3–4. 每次问模型前发 before-ask（可 inject）；ask 的 tool-call 先扣住，写完 history 再带 deny 发出 ---
            // request-error 必须在这个同步回合里转给宿主（ask 不等待 onEvent）。若这里 await record，compact-start 会插到 request-error 前面。
            const relay = (event: Event) => {
                if (event.type === 'tool-call') return                     // 扣住：等 assistant 写入 history 后再发，并带上 deny。
                if (event.type === 'request-error' && !signal.aborted) {
                    const { message, ...error } = event.error
                    void record(state.history, { role: 'error', content: message, request: { ...error, model: typeof state.config.model === 'string' ? state.config.model : (state.config.model as { modelId?: string }).modelId, protocol: state.config.protocol ?? 'chat', ...(event.retry ? { attempt: event.attempt } : { final: true }) } }, callbacks.onEvent)
                }
                return emit(event)
            }
            let reply: Reply, sent!: AskRequest, pending = reminder   // sent：最近一次实际发出的请求，校准用它
            reminder = ''
            for (let attempt = 0; ; attempt += 1) {
                const extras: ModelMessage[] = []
                const texts: string[] = pending ? [pending] : []
                pending = ''
                if (!signal.aborted) {
                    let stop = () => {}
                    const abort = new Promise<void>(resolve => { stop = () => resolve(); signal.addEventListener('abort', stop, { once: true }) })
                    try {
                        await Promise.race([emit({
                            type: 'before-ask',
                            tokens: built.tokens, budget: built.budget, compactThreshold: built.threshold,
                            ratio: built.ratio, ratioSource: built.ratioSource,
                            inject(value) {
                                if (typeof value === 'string') { const text = value.trim(); if (text) texts.push(text) }
                                else if (value) extras.push(value)
                            },
                        }), abort])
                    } finally { signal.removeEventListener('abort', stop) }
                }
                if (signal.aborted) throw cancelled()
                const prompt = texts.join('\n\n')
                // 每一笔请求（含重试）整份现拼：config、system、工具表、messages 都读此刻的状态，媒体开关等跟着最新配置走；只有这一轮的提醒和 before-ask 注入是定下来的。
                const assemble = (): AskRequest => {
                    const config = state.config
                    readTools()
                    const live = build(state, schemas, callbacks.onEvent)
                    // requireUserEnd 端点（Gemini 及部分中转站）拒收 assistant 收尾的对话：没有提醒、没有注入、末尾是 assistant 时补无工具调用提醒，与提醒同一待遇，不写进 history。
                    const trailing = !prompt && !extras.length && config.requireUserEnd && live.messages.at(-1)?.role === 'assistant'
                    const messages: ModelMessage[] = [...live.messages, ...extras, ...(prompt ? [{ role: 'user' as const, content: prompt }] : []), ...(trailing ? [{ role: 'user' as const, content: [{ type: 'text' as const, text: config.loop?.idleReminder ?? DEFAULT_IDLE_REMINDER }] }] : [])]
                    return sent = {
                        model: config.model, baseURL: config.baseURL, apiKey: config.apiKey, protocol: config.protocol,
                        cache: config.cache, provider: config.provider, maxTokens: config.maxTokens, stream: config.stream, includeUsage: config.includeUsage,
                        output: config.output, textTools: config.textTools, reasoning: config.reasoning,
                        system: live.system, messages, tools: Object.keys(schemas).length ? schemas : undefined,
                        retry: options(config), signal,
                    }
                }
                try {
                    reply = await ask(assemble, relay)
                    calibrate(state.ratios, reply.request.model, { system: sent.system, messages: sent.messages, tools: schemas }, reply.usage.inputTokens) // 用最近一次真正发出的内容，校准才对得上。
                    break
                } catch (error) {
                    if (signal.aborted) throw cancelled()
                    if (attempt >= OVERFLOW_RETRIES || classify(error) !== 'overflow') throw error
                    add(usage, (await compact(state, callbacks, 'overflow')).usage)
                    built = build(state, schemas, callbacks.onEvent)
                }
            }
            step += 1
            add(usage, reply.usage)

            // --- 5. 回复写进 history：请求记录挂在最后一条 assistant 上（一次请求 = 一条 assistant，纯调工具也是）---
            const last = reply.messages.findLastIndex(message => message.role === 'assistant')
            for (const [index, message] of reply.messages.entries()) await record(state.history, index === last ? { ...message, request: reply.request } as Draft : message, callbacks.onEvent)

            // --- 6. 对每个调用发 tool-call（带 deny，会被等待）；不调用 deny 就放行。stop() 一到就不再等。---
            const denied = new Map<string, string>()
            const server = new Set(reply.messages.flatMap(message => message.role === 'assistant' && Array.isArray(message.content) ? (message.content as Record<string, any>[]).filter(part => part.type === 'tool-call' && part.providerExecuted).map(part => part.toolCallId as string) : [])) // 服务端已执行的调用不本地执行。
            const calls = reply.toolCalls.filter(call => !server.has(call.toolCallId))
            await Promise.all(calls.map(async call => {
                const event = { type: 'tool-call' as const, call, deny(reason?: string) { if (call.invalid === undefined) denied.set(call.toolCallId, reason?.trim() || '工具执行被用户拒绝') } }
                if (call.invalid !== undefined || signal.aborted) { await emit(event); return }
                let stop = () => {}
                const abort = new Promise<void>(resolve => { stop = () => resolve(); signal.addEventListener('abort', stop, { once: true }) })
                try { await Promise.race([emit(event), abort]) } finally { signal.removeEventListener('abort', stop) }
            }))
            const allowed = calls.filter(call => call.invalid === undefined && !signal.aborted && !denied.has(call.toolCallId))
            await Promise.all(allowed.map(call => emit({ type: 'tool-run', toolCallId: call.toolCallId, toolName: call.toolName })))
            const ran = await execute(allowed, tools, { signal, limit: state.config.maxToolOutput, onOutput: output => void emit({ type: 'tool-output', ...output }) })

            // --- 7. 结果按调用顺序写回（被拒绝的写拒绝结果，被打断的写"已取消"）---
            const results: ToolResult[] = calls.map(call => allowed.includes(call)
                ? ran[allowed.indexOf(call)]!
                : call.invalid !== undefined ? { ...call, output: { type: 'error-text' as const, value: `工具调用无效：${call.invalid}` }, error: call.invalid }
                : signal.aborted ? { ...call, output: { type: 'error-text' as const, value: '工具执行已取消' }, error: '工具执行已取消', cancelled: true }
                : { ...call, output: { type: 'execution-denied' as const, reason: denied.get(call.toolCallId) || '工具执行被用户拒绝' } })
            for (const result of results) {
                await record(state.history, { role: 'tool', content: [{ type: 'tool-result', toolCallId: result.toolCallId, toolName: result.toolName, output: result.output as any }] }, callbacks.onEvent)
                void emit({ type: 'tool-result', result })
            }
            await emit({ type: 'step', step, reply, results })
            if (signal.aborted) throw cancelled()                       // 结果已经写完，history 是完整的，再按取消抛出。

            // --- 8. 判断继续、提醒还是结束 ---
            idle = reply.toolCalls.length ? 0 : idle + 1
            const decision = decide({ reply, results, idle, hasTools: Object.keys(schemas).length > 0 }, state.config)
            if (decision.action === 'end') return { reason: decision.reason, text: reply.text, steps: step, usage: { ...usage }, ...(reply.output !== undefined ? { output: reply.output } : {}) }
            if (decision.action === 'remind') reminder = decision.reminder
        }
    } finally {
        // 兜底：任何出口都不留悬空的工具调用（例如权限钩子抛错时，回复已写入但结果还没写）。
        for (const call of unanswered(state.history)) {
            await record(state.history, { role: 'tool', content: [{ type: 'tool-result', toolCallId: call.toolCallId, toolName: call.toolName, output: { type: 'error-text', value: '工具执行已取消' } }] }, callbacks.onEvent)
        }
    }
}
