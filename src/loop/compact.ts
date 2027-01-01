/*
compact：整个项目唯一的压缩入口。只负责压缩，不判断要不要压。

调用示例：
    const { summary, usage } = await compact(state, callbacks, 'auto', built.tokens)   // loop/run：估算到阈值，带上触发那轮的估算
    const { summary } = await compact(state, callbacks, 'manual')                      // agent.compact()：宿主点"压缩"（tokens 省略）

config.compact.fn 是可选的压缩函数 (history, { signal }) => 要追加的消息。
不设则走内置总结压缩：只取当前上下文最前面一段，问压缩模型写一段 role:'compact' 总结。

前面一段的大小约为「压缩模型上下文上限 × compact.front」（默认 0.8）。
按轮切，不拆开工具调用和它的结果。工具结果原文交给压缩模型，不再换成占位。
没配 compact.model 时，压缩模型就是主模型，上限用 maxContextTokens。
请求参数沿用 config.request，但不带 maxTokens（避免思考模型把额度花光、总结被截断）和 textTools（压缩请求没有工具）。

reason：'manual' 宿主点压缩；'auto' 估算到阈值；'overflow' 模型报上下文超长。
tokens（可选）：compact-start 事件带的估算输入 token。loop 触发时传判定用的 built.tokens（含工具表，同一个数）；
省略（手动压缩）就用压缩前 build 的估算。宿主弹条显示"触发压缩时的估算"直接读它（#57）。
导入：context/build、model/ask、history、utils。全部向下。
*/

import type { ModelMessage } from 'ai'
import type { Callbacks, CompactOutput, CompactReason, Event, Message, State, Usage } from '../types.ts'
import { build, DEFAULT_COMPACT_FRONT, DEFAULT_MAX_CONTEXT_TOKENS } from '../context/build.ts'
import { ask } from '../model/ask.ts'
import { record, turns } from '../history.ts'
import { tell } from '../utils/errors.ts'
import { current, estimate } from '../utils/tokens.ts'

// 让模型写总结的固定指令：要求保留目标、已完成的步骤、关键事实和下一步，便于压缩后接着干活。
export const SUMMARY_PROMPT = `请把以上对话压缩成一段总结，供你自己后续继续工作时使用。
保留：已经确认的事实与数据、已完成的步骤及其结论、还没做完的事、用户最初的目标。
丢弃：寒暄、重复的中间过程、已经被后续结果推翻的内容。
只输出总结本身，不要说"好的"，不要继续对话。`

// 用量全 0 的合计起点（run 和这里共用）。
export const empty = (): Usage => ({ inputTokens: 0, outputTokens: 0, totalTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 })

// 把追加的消息收成一段总结文字，给 compact-end 和 agent.compact() 的返回值用。
function textOf(messages: CompactOutput): string {
    return messages.map(message => {
        const content = (message as { content?: unknown }).content
        if (typeof content === 'string') return content
        if (Array.isArray(content)) return content.map((part: { type?: string; text?: string }) => part.type === 'text' ? part.text ?? '' : '').join('')
        return ''
    }).join('\n').trim()
}

/*
relay：包一层 ask 的 onEvent。每条 request-error 先追加一条 role:'error' 再转给宿主（相同的不重复记），用户 stop() 不记。
必须在同一个同步回合里转给宿主，所以 record 不 await。compact 为 true 时记录和事件都带 compact。
*/
export function relay(state: State, callbacks: Callbacks, signal: AbortSignal | undefined, compact: boolean) {
    return (event: Event) => {
        if (event.type === 'request-error' && !signal?.aborted) {
            const { message, ...error } = event.error
            const model = typeof state.config.model === 'string' ? state.config.model : (state.config.model as { modelId?: string }).modelId
            void record(state.history, { role: 'error', content: message, request: { ...error, model, protocol: state.config.protocol ?? 'chat', ...(compact ? { compact } : {}), ...(event.retry ? { attempt: event.attempt } : { final: true }) } }, callbacks.onEvent, state.internal.warned)
        }
        return tell(callbacks.onEvent, compact ? { ...event, compact } as Event : event)
    }
}

// 从当前上下文最前面按轮取一段。until 是这一段里最后一条 history 消息的 id。
function front(state: State): { messages: ModelMessage[]; until?: string; system: string | undefined } {
    const config = state.config
    const live = build(state, {})
    const separate = config.compact?.model
    const window = separate?.maxContextTokens ?? config.maxContextTokens ?? DEFAULT_MAX_CONTEXT_TOKENS
    const front = config.compact?.front
    const portion = typeof front === 'number' && front > 0 ? front : DEFAULT_COMPACT_FRONT
    const limit = window * portion
    const { ratio } = current(state.ratios, separate?.model ?? config.model, state.contextRatio)
    const ids = new Set(state.history.map(message => message.id))
    const chosen: ModelMessage[] = []
    let until: string | undefined
    // 压缩后补在最前面的上下文标记没有 history id，不算一轮原文。只拿到它就停，until 会空，空 until 会被当成「前面全部已压」，把还没总结的原文丢掉。
    const real = (list: ModelMessage[]) => list.some(message => ids.has((message as Message).id))
    for (const turn of turns(live.messages as Message[])) {
        const next = [...chosen, ...turn] as ModelMessage[]
        const tokens = estimate({ system: live.system, messages: [...next, { role: 'user', content: SUMMARY_PROMPT }] }, ratio).tokens
        if (real(chosen) && Number.isFinite(limit) && tokens > limit) break
        chosen.push(...turn as ModelMessage[])
        for (const message of turn) if (ids.has(message.id)) until = message.id
        if (real(chosen) && Number.isFinite(limit) && tokens > limit) break
    }
    return { messages: chosen, until, system: live.system }
}

// 内置总结压缩：只把前面一段交给压缩模型。工具结果保持原文。
async function summarize(state: State, callbacks: Callbacks, signal?: AbortSignal): Promise<{ messages: CompactOutput; usage: Usage }> {
    let until: string | undefined
    const reply = await ask(() => {
        const config = state.config
        const piece = front(state)
        until = piece.until
        const separate = config.compact?.model
        const { maxTokens, textTools, ...request } = config.request ?? {}
        const messages = [...piece.messages, { role: 'user' as const, content: SUMMARY_PROMPT }]
        const system = ['你在压缩一段你自己参与过的工作记录。只输出总结内容本身。', piece.system && `下面是这段工作的背景设定和此前的压缩记录，新总结必须保留其中仍然有效的事实：\n\n${piece.system}`].filter(Boolean).join('\n\n')
        return {
            model: separate?.model ?? config.model,
            baseURL: separate?.baseURL ?? config.baseURL,
            apiKey: separate?.apiKey ?? config.apiKey,
            protocol: separate?.protocol ?? config.protocol,
            ...request,
            system, messages,
            retry: config.retry, signal,
        }
    }, relay(state, callbacks, signal, true))
    const summary = reply.text.trim()
    return { messages: [{ role: 'compact', content: summary, ...(until ? { until } : {}), request: reply.request }], usage: reply.usage }
}

/*
compact：发 compact-start（带触发那轮的估算），调用自定义或内置压缩，把返回的消息追加进 history，再发 compact-end。
*/
export async function compact(state: State, callbacks: Callbacks = {}, reason: CompactReason = 'manual', tokens?: number): Promise<{ summary: string; usage: Usage }> {
    const signal = state.internal.controller?.signal
    const before = build(state, {}, callbacks.onEvent)
    void tell(callbacks.onEvent, { type: 'compact-start', reason, tokens: tokens ?? before.tokens })
    const fn = state.config.compact?.fn
    const custom = typeof fn === 'function' ? await fn(state.history, { signal }) : undefined
    const produced = custom !== undefined ? { messages: Array.isArray(custom) ? custom : [], usage: empty() } : await summarize(state, callbacks, signal)
    const summary = textOf(produced.messages)
    for (const message of produced.messages) await record(state.history, message as any, callbacks.onEvent, state.internal.warned)
    const { budget, threshold: compactThreshold, ratio, ratioSource, chars, media } = before
    void tell(callbacks.onEvent, { type: 'compact-end', reason, summary, before: before.tokens, after: build(state, {}).tokens, budget, compactThreshold, ratio, ratioSource, chars, media, usage: produced.usage })
    return { summary, usage: produced.usage }
}
