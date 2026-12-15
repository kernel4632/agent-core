/*
compact：整个项目唯一的压缩入口。只负责压缩，不判断要不要压。

调用示例：
    const { summary, usage } = await compact(state, callbacks, 'auto')   // loop/run：估算到阈值，或模型报超长（'overflow'）
    const { summary } = await compact(state, callbacks, 'manual')        // agent.compact()：宿主点"压缩"

config.compact 是可选的压缩函数 (history, { signal }) => 要追加的消息。
不设则走内置总结压缩（问模型写一段 role:'compact' 总结）。自动压缩、超长重发、手动 compact() 都走这里。

内置步骤：
1. context/build 现拼当前上下文，同时拿到压缩前的估算诊断；
2. 拼"写总结"的请求：messages = 当前上下文 + SUMMARY_PROMPT；system 带上压缩身份和当前上下文的 system
   （丢掉它，第二次压缩就看不到第一次总结过的事实）；连接沿用主配置，不传 maxTokens（避免思考模型把额度花光、总结被截断）；
   不带工具、不开文字工具、不要结构化输出；
3. model/ask 问模型：开始前发 compact-start，压缩请求自己的事件都带 compact: true；
   出错和主请求同一条规则：每条 request-error 先追加 role:'error'（request 里带 compact: true）再转给宿主；
4. 空总结直接抛错；否则把返回的消息追加进 history；
5. 发 compact-end（reason、总结正文、压缩前后估算、用量），返回总结文字和用量。

reason：'manual' 来自宿主的 agent.compact()；'auto' 来自 run 的阈值判断；'overflow' 来自模型报上下文超长后的强制压缩。
导入：context/build、model/ask、history、utils/errors、utils/retry。全部向下。
*/

import type { Callbacks, CompactOutput, CompactReason, Event, State, Usage } from '../types.ts'
import { build } from '../context/build.ts'
import { ask } from '../model/ask.ts'
import { record } from '../history.ts'
import { tell } from '../utils/errors.ts'
import { options } from '../utils/retry.ts'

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

// 压缩素材：工具结果替换成占位，减少压缩请求的 token，让模型聚焦对话和推理过程。
// 占位也是合法的输出块 { type:'text', value }：裸字符串会让 chat 协议丢掉 content 字段、anthropic 协议直接抛错（#38）。
const slim = (m: import('ai').ModelMessage) => m.role !== 'tool' ? m : { ...m, content: (m.content as any[]).map(p => ({ ...p, output: { type: 'text', value: '[工具结果已省略]' } })) }

/*
relay：包一层 ask 的 onEvent（run 的主请求和这里的压缩请求共用）。每条 request-error 先追加一条 role:'error' 再转给宿主（相同的不重复记），用户 stop() 不记；
必须在同一个同步回合里转给宿主（ask 不等 onEvent），所以 record 不 await，否则 compact-start 会插到 request-error 前面。compact 为 true 时记录和事件都带 compact。
*/
export function relay(state: State, callbacks: Callbacks, signal: AbortSignal | undefined, compact: boolean) {
    return (event: Event) => {
        if (event.type === 'request-error' && !signal?.aborted) {
            const { message, ...error } = event.error
            const model = typeof state.config.model === 'string' ? state.config.model : (state.config.model as { modelId?: string }).modelId
            void record(state.history, { role: 'error', content: message, request: { ...error, model, protocol: state.config.protocol ?? 'chat', ...(compact ? { compact } : {}), ...(event.retry ? { attempt: event.attempt } : { final: true }) } }, callbacks.onEvent)
        }
        return tell(callbacks.onEvent, compact ? { ...event, compact } as Event : event)
    }
}
// 内置总结压缩：问模型写一段总结，返回一条 role:'compact' 消息和这次请求的用量。不写 history。
async function summarize(state: State, callbacks: Callbacks, signal?: AbortSignal): Promise<{ messages: CompactOutput; usage: Usage }> {
    const reply = await ask(() => {
        const config = state.config
        const live = build(state, {})                                           // 每次尝试（含重试）整份现拼：配置、system、素材都读此刻的状态，媒体开关跟着最新配置走。
        const messages = [...live.messages.map(slim), { role: 'user' as const, content: SUMMARY_PROMPT }]
        const system = ['你在压缩一段你自己参与过的工作记录。只输出总结内容本身。', live.system && `下面是这段工作的背景设定和此前的压缩记录，新总结必须保留其中仍然有效的事实：\n\n${live.system}`].filter(Boolean).join('\n\n')
        return {
            model: config.model, baseURL: config.baseURL, apiKey: config.apiKey, protocol: config.protocol,
            cache: config.cache, provider: config.provider, stream: config.stream, includeUsage: config.includeUsage,
            reasoning: config.reasoning,
            system, messages,
            retry: options(config), signal,
        }
    }, relay(state, callbacks, signal, true))
    const summary = reply.text.trim()
    if (!summary) throw new Error('压缩失败：模型返回空总结')
    return { messages: [{ role: 'compact', content: summary, request: reply.request }], usage: reply.usage }
}

/*
compact：发 compact-start，调用自定义或内置压缩，把返回的消息追加进 history，再发 compact-end。
signal 取当前运行的取消器（stop() 能打断压缩）；reason 默认 'manual'。
压缩失败（含空总结）直接抛出，history 不会被写进半截东西。
*/
export async function compact(state: State, callbacks: Callbacks = {}, reason: CompactReason = 'manual'): Promise<{ summary: string; usage: Usage }> {
    const signal = state.internal.controller?.signal
    const before = build(state, {}, callbacks.onEvent)
    void tell(callbacks.onEvent, { type: 'compact-start', reason })
    const custom = typeof state.config.compact === 'function' ? await state.config.compact(state.history, { signal }) : undefined
    const produced = custom !== undefined ? { messages: Array.isArray(custom) ? custom : [], usage: empty() } : await summarize(state, callbacks, signal)
    const summary = textOf(produced.messages)
    if (!summary) throw new Error('压缩失败：没有产出总结')
    for (const message of produced.messages) await record(state.history, message as any, callbacks.onEvent)
    const { budget, threshold: compactThreshold, ratio, ratioSource, chars, media } = before
    void tell(callbacks.onEvent, { type: 'compact-end', reason, summary, before: before.tokens, after: build(state, {}).tokens, budget, compactThreshold, ratio, ratioSource, chars, media, usage: produced.usage })
    return { summary, usage: produced.usage }
}
