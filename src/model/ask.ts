/*
ask：对 AI SDK 的薄封装，"统一请求数据 → 统一结果"，协议只是参数。公开为 Agent.LLM.ask。

调用示例（不需要 Agent 实例）：
    const { text, toolCalls, usage } = await Agent.LLM.ask(
        { model: 'gpt-4o', baseURL, apiKey, protocol: 'chat', messages, tools, textTools: false, retry: { maxTries: 3 } },
        event => { if (event.type === 'text-delta') process.stdout.write(event.text) },
    )
一次 ask 做的事：
1. configure(request) 翻译成 AI SDK 参数；reasoning 不是 'send'（默认 'strip'）时先摘掉 messages 里的思考块；
2. textTools 为 true：describe 把工具说明写进 system、render 把历史工具消息改写成文字，不发原生 tools；
   否则把 tools 描述表转成 AI SDK 的工具定义（只有 schema，没有 execute——执行在 loop 里做）；
3. 用 retry 包住真正的请求：每次尝试真正发出时发 request-start，成功发 request-end，失败发 request-error（重试的带 retry）；
   stream 时走 streamText，把 AI SDK 事件转成同名的 text-* / reasoning-* / tool-input-* / tool-call 事件交给 onEvent，
   有什么推什么；正文 / 思考的 -start / -end 按 core 真正推出去的片段来发（切换种类、出调用或收尾时先 -end）；否则走 generateText。两条路径产出完全相同的 Reply；
   textTools 模式下正文照样流式推送，只扣住"可能是调用"的那一段（<tool_call>、注册过的工具名标签、``` 代码块），
   等它闭合后用 parse 判断：是调用就不推，不是就整段补推；模型编造的 <tool_result> 及其后面都不推；
4. textTools 为 true 时用 parse 从文字里解析出调用；AI SDK 标记为不合法的原生调用（参数解析失败、不符合 schema、工具不存在）
   保留成 invalid（原因），和文字工具写坏的调用同一种形状，由 loop 拒绝执行、把原因回给模型；
5. 用量补齐五个字段（缺的补 0）；另给一份请求记录 request（模型名、开始时间、首字 / 完整耗时、只含真报了的用量），
   计时只算成功的那次尝试；返回的 messages 去掉 custom 元数据块（发请求用不上）；错误一律经 classify 贴上 kind 再抛。
每个调用恰好一条 tool-call：流式原生工具在模型写完它的那一刻发；非流式和文字工具模式拿到完整回复（解析完）后、request-end 之前补发。

ask 不读写 history、不估算 token、不执行工具；它对 loop 一无所知，所以宿主也能直接拿来用。
导入：同目录 configure、text-tools/describe、text-tools/parse，以及 utils/retry、utils/errors。
*/

import { generateText, streamText, tool, jsonSchema } from 'ai'
import type { ModelMessage } from 'ai'
import type { AskRequest, Event, Reply, RequestRecord, ToolCall, Usage } from '../types.ts'
import { configure } from './configure.ts'
import { describe, render } from './text-tools/describe.ts'
import { parse } from './text-tools/parse.ts'
import { schema } from '../utils/schema.ts'
import { retry } from '../utils/retry.ts'
import { classify, explain, tell } from '../utils/errors.ts'

// ask：按文件头的五步问一次模型，返回 Reply。onEvent 的同步抛错或异步拒绝都被吞掉。first 只在流式时有。
// messages 是要追加进 history 的 assistant 消息；流式时每个思考块带上相对这次请求 start 的 start / end。
export async function ask(source: AskRequest | (() => AskRequest), onEvent?: (event: Event) => unknown): Promise<Reply> {
    const emit = (event: Event) => void tell(onEvent, event)             // 高频回调不等它；出错（含异步拒绝）吞掉。
    const read = (): AskRequest => typeof source === 'function' ? source() : source // 现拼这一笔的函数，或调用方给死的一份请求。
    const first = read()                                                  // 重试设置和取消信号取自它；第一次尝试也直接用它，不再多拼一次。
    let fresh: AskRequest | null = first
    let stream = true                                                     // 成功那次尝试用的：默认流式，用户能实时看到文字。
    let model = ''
    let spec: ReturnType<typeof describe> = null                          // 成功那次尝试的文字工具说明书；回复后解析调用要用它。
    // 失败说明：和 history 里那条 role:'error' 同一份正文（explain），宿主拿到的是纯数据。
    const failed = (error: unknown) => { const draft = explain(error)!; const { kind, statusCode } = draft.request as { kind: any; statusCode?: number }; return { kind, message: draft.content, ...(statusCode ? { statusCode } : {}) } }

    let tries = 0                                                         // 已经发出的尝试次数（最终失败的 request-error 用）
    try {
        const result = await retry(async ({ attempt, signal }) => {
            tries = attempt
            const request = fresh ?? read(); fresh = null                 // 之后每次尝试现拼：重试期间宿主改了 model / provider / system / 工具表，这一笔就用新的。
            stream = request.stream ?? true
            model = typeof request.model === 'string' ? request.model : (request.model as { modelId?: string }).modelId ?? ''
            // --- 2. 文字工具：说明书进 system，历史工具记录改写成文字，不发原生 tools ---
            // 参数统一过一遍 schema()：zod 写的当场转成 JSON Schema，JSON Schema 原样。说明书（describe）和原生工具定义都吃转换后的。
            const table = request.tools ? Object.fromEntries(Object.entries(request.tools).map(([name, one]) => [name, { description: one.description, parameters: schema(one.parameters) }])) : undefined
            spec = request.textTools ? describe(table) : null
            const system = spec ? [request.system, spec.instructions].filter(Boolean).join('\n\n') : request.system
            // 思考块回传开关：默认摘掉（多数供应商不收），被摘空的 assistant 消息整条丢掉；'send' 原样发回。
            const outgoing = request.reasoning === 'send' ? request.messages : request.messages.flatMap(message => {
                if (!Array.isArray(message.content)) return [message]
                const content = (message.content as { type: string }[]).filter(part => part.type !== 'reasoning')
                return content.length ? [{ ...message, content } as ModelMessage] : []
            })
            const messages = spec ? render(outgoing) : outgoing
            // 原生工具只给 schema 不给 execute：AI SDK 只会返回调用，执行由 loop 负责（调工具对象的 run）。
            const tools = !spec && table && Object.keys(table).length
                ? Object.fromEntries(Object.entries(table).map(([name, one]) => [name, tool({ description: one.description, inputSchema: jsonSchema(one.parameters as any) })]))
                : undefined

            let got: any                                                          // 这一次尝试收到的回复：流式、非流式都放这里，收完后统一判断是不是空回复。
            const start = Date.now()                                              // 计时只算成功的这一次尝试：失败的尝试各自记成 error。
            emit({ type: 'request-start', model, start, attempt })               // 这次尝试真正开始：宿主据此显示请求条。
            // --- 1. 翻译参数（每次尝试现拼：重试之间什么都不缓存）---
            const call = { ...configure(request, system, messages, Boolean(tools)), ...(tools ? { tools } : {}), abortSignal: signal } as any
            if (!stream) {
                const done = await generateText(call)
                got = { text: done.text, reasoning: done.reasoningText ?? '', toolCalls: done.toolCalls, usage: done.usage, messages: done.responseMessages, start, duration: Date.now() - start }
            } else {
                const running = streamText(call)
                const spans: { start: number; end?: number }[] = []   // 每个思考块的开始 / 结束，相对这次请求的 start
                let open: 'text' | 'reasoning' | null = null, now = 0               // 正在推的段：种类一换（或出调用、收尾）先发上一段 -end，新一段先发 -start；now 是当前片段到达的时刻。
                const close = () => { if (open) emit({ type: `${open}-end`, end: now }); open = null }
                const piece = (kind: 'text' | 'reasoning', text: string) => { if (open !== kind) { close(); open = kind; emit({ type: `${kind}-start`, start: now }) } emit({ type: `${kind}-delta`, text }) }
                // 文字工具模式的流式：all 是到目前为止的全部正文，sent 是已经推送或确认跳过的字符数。
                let all = '', sent = 0
                const flush = (done: boolean) => {
                    while (spec && sent < all.length) {
                        const rest = all.slice(sent)
                        const hold = rest.search(/[<`]/)                      // 只有 < 和 ` 可能开始一个调用。
                        if (hold !== 0) { const free = hold < 0 ? rest : rest.slice(0, hold); piece('text', free); sent += free.length; continue }
                        if (rest.startsWith('<tool_result')) return           // 模型编造的工具结果：从这里往后都不推（parse 也会丢掉）。
                        const fence = rest[0] === '`'
                        const name = fence ? '' : /^<([\w.-]*)/.exec(rest)![1]!
                        const next = rest[name.length + 1]
                        // 还可能是调用吗：``` 代码块；或 < 后面跟着 tool_call / 注册过的工具名（名字还没写完时按前缀判断）。
                        const possible = fence ? (rest.length < 3 ? '```'.startsWith(rest) : rest.startsWith('```'))
                            : next === undefined ? ['tool_call', 'tool_result', ...spec.names].some(one => one.startsWith(name))
                            : next === '>' && (name === 'tool_call' || spec.names.includes(name))
                        if (!possible) { piece('text', rest[0]!); sent += 1; continue }
                        const close = fence ? rest.indexOf('```', 3) : rest.indexOf(`</${name}>`)
                        if (close >= 0) {                                     // 块已闭合：是调用就跳过，不是就整段补推。
                            const block = rest.slice(0, close + (fence ? 3 : name.length + 3))
                            if (!parse(block, spec).calls.length) piece('text', block)
                            sent += block.length
                            continue
                        }
                        if (!done) return                                     // 还没闭合：等后面的片段。
                        if (!parse(rest, spec).calls.length) piece('text', rest) // 到结尾也没闭合：不是调用就补推。
                        sent = all.length
                    }
                }
                // 流中途出错时，AI SDK 会让所有"最后才结算"的 promise 一起 reject；没被 await 到的会变成未处理拒绝，
                // Bun 会因此直接退出宿主进程（旧实现 issue #26）。先挂上兜底 catch，真正的错误仍在 await 处抛出。
                for (const settled of [running.toolCalls, running.finishReason, running.usage, running.responseMessages]) (settled as any)?.catch?.(() => {})
                let failure: unknown = null
                const parts: string[] = []                                            // 推送过的正文片段
                const thoughts: string[] = []                                         // 推送过的思考片段
                let first: number | undefined                                         // 首字：第一个正文 / 思考 / 工具调用片段到达的耗时；和对应 -start 读的是同一次时钟
                for await (const event of running.fullStream as AsyncIterable<any>) {
                    now = Date.now(); if (first === undefined && /^(text-delta|reasoning-delta|tool-input-start|tool-call)$/.test(event.type)) first = now - start
                    if (event.type === 'text-delta') { parts.push(event.text); if (spec) { all += event.text; flush(false) } else piece('text', event.text) }
                    else if (event.type === 'reasoning-start') spans.push({ start: now - start })
                    else if (event.type === 'reasoning-delta') { thoughts.push(event.text); piece('reasoning', event.text) }
                    else if (event.type === 'reasoning-end') { const span = spans.findLast(one => one.end === undefined); if (span) span.end = now - start }
                    else if (event.type === 'tool-input-start' && !spec) { close(); emit({ type: 'tool-input-start', toolCallId: event.id, toolName: event.toolName, start: now }) }
                    else if (event.type === 'tool-input-delta' && !spec) emit({ type: 'tool-input-delta', toolCallId: event.id, delta: event.delta })
                    else if (event.type === 'tool-input-end' && !spec) emit({ type: 'tool-input-end', toolCallId: event.id, end: now })
                    else if (event.type === 'tool-call' && !spec) { close(); emit({ type: 'tool-call', call: { toolCallId: event.toolCallId, toolName: event.toolName, input: event.input, ...(event.invalid ? { invalid: event.error?.message || '参数无法解析，或这个工具不存在' } : {}) } }) }
                    else if (event.type === 'error') failure = event.error            // 供应商自己报的错是一个事件，不接住会被当成正常回答。
                }
                if (failure) throw failure                                            // 带着 statusCode 等字段先抛，别被换成丢了字段的二次错误。
                now = Date.now(); flush(true); close()                                // 文字工具模式：把扣着、最后证明不是调用的正文补推；再收尾最后一段。
                if (await running.finishReason === 'error') throw new Error('模型请求失败：供应商返回了错误但没有给出原因')
                const toolCalls = await running.toolCalls
                // 正文 / 思考全文就是推送过的片段拼起来（AI SDK 的 text / reasoningText 也是这样拼的），宿主拿它逐字核对。
                got = { text: parts.join(''), reasoning: thoughts.join(''), toolCalls, usage: await running.usage, messages: await running.responseMessages, start, first, duration: Date.now() - start, spans }
            }
            // 空回复：供应商说成功，但收完后正文（去掉空白）、思考、工具调用一样都没有。
            // 当成请求出错抛出，由 retry 按配置重试。
            // 文字工具模式：调用写在正文里，这里先读出来；同时丢掉模型编造的工具结果，只剩它的回复算空。
            const said = spec && typeof got.text === 'string' ? parse(got.text, spec) : { text: got.text ?? '', calls: [] }
            const content = (got.toolCalls?.length ?? 0) || said.calls.length || said.text.trim()
            if (!content && !(got.reasoning ?? '').trim()) throw Object.assign(new Error('供应商返回了空回复'), { kind: 'empty' })
            return got
        }, { ...first.retry, signal: first.signal, onRetry: info => emit({ type: 'request-error', attempt: info.attempt, error: failed(info.error), retry: { delay: info.delay, ...(Number.isFinite(info.maxTries) ? { maxTries: info.maxTries } : {}) } }) })

        // --- 4. 文字工具：从回复文字里读回调用，改写成和原生调用完全一样的形状（history 只有一种格式）---
        let text = result.text ?? ''
        // AI SDK 标记 invalid 的调用：input 可能是原始字符串或没过 schema 的对象，原因在 error 里——保留下来交给 loop 拒绝执行。
        let toolCalls: ToolCall[] = (result.toolCalls ?? []).map((one: any) => ({
            toolCallId: one.toolCallId, toolName: one.toolName, input: one.input,
            ...(one.invalid ? { invalid: one.error?.message || '参数无法解析，或这个工具不存在' } : {}),
        }))
        let replyMessages = (result.messages ?? []) as ModelMessage[]
        if (spec) {
            const parsed = parse(text, spec)
            if (parsed.calls.length) {
                text = parsed.text
                toolCalls = parsed.calls
                // 只替换 assistant 里的文字块，思考等其它块原样保留。
                const assistant = [...replyMessages].reverse().find(message => message.role === 'assistant')
                const kept = assistant && Array.isArray(assistant.content) ? (assistant.content as any[]).filter(part => part.type !== 'text' && part.type !== 'tool-call') : []
                const content = [...kept, ...(text ? [{ type: 'text', text }] : []), ...toolCalls.map(({ invalid: _invalid, ...call }) => ({ type: 'tool-call', ...call }))] // invalid 只给 loop 看，不进 history。
                replyMessages = [...replyMessages.filter(message => message !== assistant), { role: 'assistant', content } as ModelMessage]
            }
        }

        if (spec || !stream) for (const call of toolCalls) emit({ type: 'tool-call', call }) // 流式原生调用已经边写边推过了，这里只补其余情况。

        // --- 5. 用量补齐五个字段：各家给的不一定齐全，缺的按 0，不让 undefined 把宿主的合计变成 NaN ---
        const raw = (result.usage ?? {}) as Record<string, any>
        const usage: Usage = {
            inputTokens: raw.inputTokens ?? 0,
            outputTokens: raw.outputTokens ?? 0,
            totalTokens: raw.totalTokens ?? (raw.inputTokens ?? 0) + (raw.outputTokens ?? 0),
            cacheReadTokens: raw.inputTokenDetails?.cacheReadTokens ?? 0,
            cacheWriteTokens: raw.inputTokenDetails?.cacheWriteTokens ?? 0,
        }
        // 请求记录：给 loop 挂到 assistant / compact 消息上。用量只放供应商真报了的字段，一个都没报就不放 usage（"没报"不等于"用了 0"）。
        const reported = { input: raw.inputTokens, output: raw.outputTokens, cacheRead: raw.inputTokenDetails?.cacheReadTokens, cacheWrite: raw.inputTokenDetails?.cacheWriteTokens }
        const known = Object.fromEntries(Object.entries(reported).filter(([, value]) => typeof value === 'number'))
        const record: RequestRecord = {
            model,
            start: result.start, ...(result.first !== undefined ? { first: result.first } : {}), duration: result.duration,
            ...(Object.keys(known).length ? { usage: known } : {}),
        }
        emit({ type: 'request-end', usage, request: record })                   // 流式、非流式都有：每个 request-start 都有收尾。
        // 只留 assistant；去掉 custom 块，避免流式和非流式 history 形状不同。思考块（含签名）原样保留。
        const assistantOnly = replyMessages.filter(message => message.role === 'assistant').map(message => Array.isArray(message.content)
            ? { ...message, content: (message.content as { type: string }[]).filter(part => part.type !== 'custom') } as ModelMessage : message)
        let spanAt = 0
        for (const message of assistantOnly) if (Array.isArray(message.content)) for (const part of message.content as Record<string, any>[]) {
            const span = part.type === 'reasoning' ? (result as { spans?: { start: number; end?: number }[] }).spans?.[spanAt++] : undefined
            if (span?.end !== undefined) { part.start = span.start; part.end = span.end }
        }
        return { text, reasoning: result.reasoning ?? '', toolCalls, usage, request: record, messages: assistantOnly }
    } catch (error) {
        // 放弃这次请求（最终失败、超长交给 loop 压缩）：发一条不带 retry 的 request-error；用户取消不发。
        if (classify(error) !== 'aborted') emit({ type: 'request-error', attempt: tries, error: failed(error) })
        throw error
    }
}
