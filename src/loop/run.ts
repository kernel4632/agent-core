/*
loop：唯一的编排者，也是整个项目里唯一写 history 的地方。自己不持有任何状态，状态都从参数 state 拿。

调用示例（只在 agent.ts 里）：
    const answer = await run(state, callbacks)              // send：跑到结束，返回 { reason, text, steps, usage }
压缩本身在同目录的 compact.ts（agent.compact() 直接用它）；这里只决定"何时压"。
run 的一轮（循环直到 decide 说结束，不设最大轮数）：
1. 现读工具：agent.tools 里的每个工具对象过一遍 tools/shape.verify，拿到这一刻的快照（getter 也在这时读，文件改了就是新值），
   不合格的（含坏工具文件）和重名的跳过并发 warning（同一条只警告一次），合成工具描述表；每次尝试发给模型前再读一次；
2. context/build 现拼上下文。估算超限，或 history 最后一条是模型报的上下文超长，就调 compact，然后回到第 1 步重新拼、重新判断。压缩请求出错时，错误已记进 history，这一轮结束并回到第 1 步。还超就再压，直到装得下才问模型；
3. 每次问模型前发 before-ask（会被等待）：宿主可 e.inject(文字或消息)，连同上一轮 decide 的提醒，只挂在这一次请求上，不写 history；
4. model/ask 问模型（请求事件原样转给 onEvent，tool-call 在流里当场发出）；拿到真实 usage 后校准 state.ratios；
   请求最终失败时，错误已记进 history，这一轮结束并回到第 1 步；若是上下文超长，回到开头后第 2 步看到最后一条是这条超长错误，就走压缩；
   每条 request-error 都先追加一条 role:'error' 再转给宿主，相同的不重复；用户 stop() 不记；
5. 把回复（assistant 消息）追加进 history，并挂上 ask 给的请求记录 request；
6. 工具审批与执行：parallelTools 默认 true（全部一起 tool-approve、审完并行跑）；设 false 时按调用顺序逐个「审一个、跑一个」；
   无效调用不发 tool-approve、不执行；被拒绝的写拒绝结果；stop() 一到立刻打断、不再等也不再启后续调用；
7. 结果按调用顺序追加进 history（tool 消息），并发 tool-result 事件，再等 step 事件跑完；
8. loop/decide 判断：继续、带提醒继续、或结束。
   第 5–8 步任何一步抛错（模型输出是不可信数据）：记一条 error、悬空的调用补"已取消"，这一轮结束并回到第 1 步——
   任何一步都不终结循环（issue #58）。

每个出口（正常结束、stop()、出错）都会用 history.unanswered 给悬空的调用补一条"已取消"结果，保证 history 不坏。
stop() 时 state.internal.controller 被 abort：ask 抛 kind 'aborted'，run 补完结果后以 cancelled() 拒绝。
导入：同目录 decide、compact；context/build；model/ask；tools/shape、tools/run；history；utils。从不导入 agent。
*/

import type { JSONSchema7, ModelMessage } from 'ai'
import type { Answer, AskRequest, Callbacks, Draft, Event, Reply, State, Tool, ToolResult, Usage } from '../types.ts'
import { decide } from './decide.ts'
import { compact, empty, relay } from './compact.ts'
import { build } from '../context/build.ts'
import { ask } from '../model/ask.ts'
import { verify } from '../tools/shape.ts'
import { run as execute } from '../tools/run.ts'
import { record, unanswered } from '../history.ts'
import { calibrate } from '../utils/tokens.ts'
import { cancelled, tell } from '../utils/errors.ts'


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
- 宿主回调一律经 utils/errors.tell 调用：回调抛错或返回被拒绝的 Promise 都不影响循环；message / tool-approve / step / before-ask 会等它跑完；
- 返回的 text 是最后一次模型回复的正文，steps 是这次 run 问了模型几轮，usage 是全部请求（含压缩请求）的合计；和回调里实时给出的内容一致；
- 连续不调工具的计数 idle、提醒文字、用量合计都是这次调用的局部变量，不进 state。
*/
export async function run(state: State, callbacks: Callbacks = {}): Promise<Answer> {
    const { internal } = state
    const signal = internal.controller?.signal ?? new AbortController().signal // 这次运行的取消信号：开始时取一次，stop() 会 abort 它。
    const usage = empty()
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
            // --- 2. 现拼上下文。估算超限，或最后一条是模型报的上下文超长，就压前面一段，然后回到开头再判断 ---
            const built = build(state, schemas, callbacks.onEvent)
            const tail = state.history.at(-1)
            const overflow = tail?.role === 'error' && (tail.request as { kind?: string } | undefined)?.kind === 'overflow'
            if (built.over || overflow) {
                try {
                    add(usage, (await compact(state, callbacks, overflow ? 'overflow' : 'auto', built.tokens)).usage) // built.tokens：触发判定用的同一个数，compact-start 带上它（#57）
                } catch { if (signal.aborted) throw cancelled() }   // 压缩请求出错：错误已记进 history。这一轮结束，回到开头。
                continue
            }

            // --- 3–4. 每次问模型前发 before-ask（可 inject）；ask 的事件原样转给宿主 ---
            const relayed = relay(state, callbacks, signal, false)
            let reply!: Reply, sent!: AskRequest                          // sent：最近一次实际发出的请求，校准用它
            const kept = reminder                                         // 请求出错回到开头时，提醒还要挂在下一次请求上
            let failed = false
            reminder = ''
            const extras: ModelMessage[] = []
            const texts: string[] = kept ? [kept] : []
            if (!signal.aborted) {
                await tell(callbacks.onEvent, {
                    type: 'before-ask',
                    tokens: built.tokens, budget: built.budget, compactThreshold: built.threshold,
                    ratio: built.ratio, ratioSource: built.ratioSource,
                    inject(value) {
                        if (typeof value === 'string') { const text = value.trim(); if (text) texts.push(text) }
                        else if (value) extras.push(value)
                    },
                }, signal)
            }
            if (signal.aborted) throw cancelled()
            const prompt = texts.join('\n\n')
            // 每一笔请求（含重试）整份现拼：config、system、工具表、messages 都读此刻的状态，媒体开关等跟着最新配置走；只有这一轮的提醒和 before-ask 注入是定下来的。
            const assemble = (): AskRequest => {
                const config = state.config
                const request = config.request ?? {}
                readTools()
                const live = build(state, schemas, callbacks.onEvent)
                const messages: ModelMessage[] = [...live.messages, ...extras, ...(prompt ? [{ role: 'user' as const, content: prompt }] : [])]
                return sent = {
                    model: config.model, baseURL: config.baseURL, apiKey: config.apiKey, protocol: config.protocol,
                    ...request,
                    system: live.system, messages, tools: Object.keys(schemas).length ? schemas : undefined,
                    retry: config.retry, signal,
                }
            }
            try {
                reply = await ask(assemble, relayed)
                calibrate(state.ratios, reply.request.model, { system: sent.system, messages: sent.messages, tools: schemas }, reply.usage.inputTokens) // 用最近一次真正发出的内容，校准才对得上。
            } catch {
                if (signal.aborted) throw cancelled()
                // 请求出错：错误已记进 history。这一轮结束，回到开头。
                failed = true
            }
            if (failed) { reminder = kept; continue }
            step += 1
            add(usage, reply.usage)

            // --- 5–8. 写回复、审批执行工具、写回结果、判断：模型输出是不可信数据，任何一步抛错都不终结循环（issue #58）---
            try {
                // --- 5. 回复写进 history：请求记录挂在最后一条 assistant 上（一次请求 = 一条 assistant，纯调工具也是）---
                const last = reply.messages.findLastIndex(message => message.role === 'assistant')
                for (const [index, message] of reply.messages.entries()) await record(state.history, index === last ? { ...message, request: reply.request } as Draft : message, callbacks.onEvent, internal.warned)

                // --- 6. 工具审批与执行：parallelTools 默认 true（全并行），设 false 时按调用顺序逐个「审一个、跑一个」。stop() 一到就不再等也不再启后续调用。---
                const denied = new Map<string, string>()
                const server = new Set(reply.messages.flatMap(message => message.role === 'assistant' && Array.isArray(message.content) ? (message.content as Record<string, any>[]).filter(part => part.type === 'tool-call' && part.providerExecuted).map(part => part.toolCallId as string) : [])) // 服务端已执行的调用不本地执行。
                const calls = reply.toolCalls.filter(call => !server.has(call.toolCallId))
                const approve = async (call: typeof calls[number]) => {
                    const event = { type: 'tool-approve' as const, toolCallId: call.toolCallId, toolName: call.toolName, deny(reason?: string) { denied.set(call.toolCallId, reason?.trim() || '工具执行被用户拒绝') } }
                    await tell(callbacks.onEvent, event, signal)
                }
                const runOptions = { signal, limit: state.config.maxToolOutput, onOutput: (output: { toolCallId: string; stream: 'stdout' | 'stderr'; data: string }) => void emit({ type: 'tool-output', ...output }), onRun: (run: { toolCallId: string; toolName: string; start: number }) => void emit({ type: 'tool-run', ...run }), onResult: (result: ToolResult) => void emit({ type: 'tool-result', result }) }
                const done = new Map<string, ToolResult>()
                if (state.config.parallelTools === false) {
                    for (const call of calls) {
                        if (call.invalid !== undefined || signal.aborted) continue
                        await approve(call)
                        if (signal.aborted || denied.has(call.toolCallId)) continue
                        const [one] = await execute([call], tools, runOptions)
                        if (one) done.set(call.toolCallId, one)
                    }
                } else {
                    await Promise.all(calls.filter(call => call.invalid === undefined && !signal.aborted).map(approve))
                    const allowed = calls.filter(call => call.invalid === undefined && !signal.aborted && !denied.has(call.toolCallId))
                    const ran = await execute(allowed, tools, runOptions)
                    for (const result of ran) done.set(result.toolCallId, result)
                }

                // --- 7. 结果按调用顺序写回（被拒绝的写拒绝结果，被打断的写"已取消"）---
                const results: ToolResult[] = calls.map(call => done.get(call.toolCallId)
                    ?? (call.invalid !== undefined ? { ...call, output: { type: 'error-text', value: `工具调用无效：${call.invalid}` }, error: call.invalid }
                    : denied.has(call.toolCallId) ? { ...call, output: { type: 'execution-denied' as const, reason: denied.get(call.toolCallId) || '工具执行被用户拒绝' } }
                    : { ...call, output: { type: 'error-text', value: '工具执行已取消' }, error: '工具执行已取消', cancelled: true }))
                for (const result of results) {
                    await record(state.history, { role: 'tool', content: [{ type: 'tool-result', toolCallId: result.toolCallId, toolName: result.toolName, output: result.output as any, ...(result.start !== undefined ? { start: result.start, end: result.end } : {}) }] }, callbacks.onEvent, internal.warned)
                    if (!done.has(result.toolCallId)) void emit({ type: 'tool-result', result })   // 执行过的已经在完成那一刻发过了；没执行的（拒绝、无效、开始前取消）在这里发。
                }
                await emit({ type: 'step', step, reply, results })
                if (signal.aborted) throw cancelled()                       // 结果已经写完，history 是完整的，再按取消抛出。

                // --- 8. 判断继续、提醒还是结束 ---
                idle = reply.toolCalls.length ? 0 : idle + 1
                const decision = decide({ reply, results, idle }, state.config)
                if (decision.action === 'end') return { reason: decision.reason, text: reply.text, steps: step, usage: { ...usage } }
                if (decision.action === 'remind') reminder = decision.reminder
            } catch (error) {
                if (signal.aborted) throw cancelled()
                // 这一轮出错：记一条 error（和上一条相同的错误不重复记）、悬空的调用补"已取消"，这一轮结束，回到开头。
                const reason = (error as Error)?.message ?? String(error)
                await record(state.history, { role: 'error', content: `这一轮的写回、执行或判断出错：${reason}`, request: { kind: 'internal', final: true } }, callbacks.onEvent, internal.warned).catch(() => {})
                for (const call of unanswered(state.history)) await record(state.history, { role: 'tool', content: [{ type: 'tool-result', toolCallId: call.toolCallId, toolName: call.toolName, output: { type: 'error-text', value: '工具执行已取消' } }] }, callbacks.onEvent, internal.warned).catch(() => {})
                reminder = kept
                continue
            }
        }
    } finally {
        // 兜底：任何出口都不留悬空的工具调用（例如权限钩子抛错时，回复已写入但结果还没写）。
        for (const call of unanswered(state.history)) {
            await record(state.history, { role: 'tool', content: [{ type: 'tool-result', toolCallId: call.toolCallId, toolName: call.toolName, output: { type: 'error-text', value: '工具执行已取消' } }] }, callbacks.onEvent, internal.warned)
        }
    }
}
