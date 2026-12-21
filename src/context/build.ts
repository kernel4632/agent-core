/*
build：每一笔请求（含重试）都从当前状态现拼一次上下文，不缓存任何东西；宿主对 history / config 的修改下一笔立即生效。

调用示例：
    const built = build(state, schemas, callbacks.onEvent)
    if (built.over) await compact(state, callbacks, 'auto')   // 是否超长只在 run 里判断

拼法：
1. 找到 history 里最新一条 role:'compact'；没有就直接用全部原文；
2. 总结上的 until 是这次压缩覆盖到的最后一条消息的 id。发出去的原文 = until 之后的原文（总结本身追加在末尾，所以 until 之后、总结之前的那段没被压掉的原文也在里面）。
   没有 until 的总结（宿主自定义压缩写的）视为覆盖它前面的全部原文；
3. system = config.system + 最新总结（折进 system，不作为单独消息——实测单独的 user 总结成功率从 6/6 掉到 1/6）；
4. 前面有被总结覆盖、因而没发出去的原文时：第一条不是 user 就在最前面补上下文标记；
5. 交给 AI SDK 前只去掉我们自己的角色：role:'compact' 已折进 system，role:'error' 不发；system / 不认识的 role / 没有 content 的消息跳过并发 warning；
6. file 块：config.media 没开的类型换成一句占位文字——不报错、不丢消息、不改 history；
7. 估算 token（system + messages + 工具描述），over = tokens ≥ maxContextTokens × compact.threshold。

一轮是一条 user，或一次 assistant 连同它的全部工具结果。压缩按轮切开，不会把工具调用和它的结果拆开。
导入：history（turns 不在这里用）、utils。只读 state。
*/

import type { JSONSchema7, ModelMessage } from 'ai'
import type { Callbacks, Message, RatioSource, State } from '../types.ts'
import { current, estimate } from '../utils/tokens.ts'
import { tell } from '../utils/errors.ts'

// 默认上下文预算 128000；设 Infinity 关闭自动压缩。
export const DEFAULT_MAX_CONTEXT_TOKENS = 128000
// 用到预算的 80% 就压缩：留两成余量给压缩请求本身。
export const DEFAULT_COMPACT_THRESHOLD = 0.8
// 一次压缩取前面多少：压缩模型上下文上限的这个比例。80% 只是默认，宿主可改。
export const DEFAULT_COMPACT_FRONT = 0.8
// 媒体类型在占位文字里的叫法。
const LABEL = { image: '图片', audio: '音频', video: '视频', file: '文件' } as const
// 上下文标记：告诉模型前面有省略的经过，不是用户的新要求。
const MARK = '【上下文标记，不是用户的新要求】此处之前若有省略的经过，以系统说明里的压缩记录为准。以下是保留的原文。'

// 这一轮发出去的工具描述（名字 → 描述 + 参数），只用于估算 token，build 不关心执行器。
export type ToolSchemas = Record<string, { description: string; parameters: JSONSchema7 }>

// build 的结果：可以直接交给 model/ask 的 system + messages，以及估算和是否超长（诊断字段给 before-ask / compact-end 事件）。
export interface Built {
    system: string | undefined
    messages: ModelMessage[]
    tokens: number
    chars: number
    media: number
    budget: number
    threshold: number
    ratio: number
    ratioSource: RatioSource
    over: boolean
}

// 最新总结覆盖到哪：返回 history 下标，这个下标及之前的原文不再原样发出。没有总结返回 -1。
function covered(history: Message[]): number {
    const at = history.findLastIndex(message => message.role === 'compact')
    if (at < 0) return -1
    const until = (history[at] as { until?: string }).until
    if (typeof until !== 'string') return at - 1                       // 自定义压缩没写 until：当作覆盖它前面的全部。
    const cut = history.findIndex(message => message.id === until)
    return cut < 0 ? at - 1 : cut
}

/*
build：按文件头的步骤拼出这一轮的上下文。
*/
export function build(state: State, tools: ToolSchemas, onEvent?: Callbacks['onEvent']): Built {
    const { config, history } = state
    const budget = config.maxContextTokens ?? DEFAULT_MAX_CONTEXT_TOKENS
    const { ratio, source } = current(state.ratios, config.model, state.contextRatio)
    const warn = (key: string, message: string) => {
        if (state.internal.warned.has(key)) return
        state.internal.warned.add(key)
        void tell(onEvent, { type: 'warning', message })
    }

    // --- 1~2：最新总结覆盖到的原文不再发出，之后的原文全部保留 ---
    const at = history.findLastIndex(message => message.role === 'compact')
    const cut = covered(history)
    const summary = at >= 0 ? (history[at] as { content: string }).content : ''
    const selected = history.slice(cut + 1)
    const omitted = cut >= 0 && history.slice(0, cut + 1).some(message => message.role === 'user' || message.role === 'assistant' || message.role === 'tool')

    // --- 3：system = 主提示词 + 最新总结 ---
    const system = [config.system, summary && `【你此前工作的压缩记录】\n下面是你自己之前已经完成的工作，其中的数据都已经由工具确认过。不要重新核对，直接在此基础上继续。\n\n${summary}`].filter(Boolean).join('\n\n') || undefined

    // --- 6：没开的媒体换成占位文字，字符串网址变回 URL ---
    const media = config.media ?? {}
    const prepare = (part: Record<string, any>): Record<string, any> => {
        if (part.type !== 'file') return part
        const mediaType = String(part.mediaType).toLowerCase()
        const kind = (['image', 'audio', 'video'] as const).find(one => mediaType === one || mediaType.startsWith(`${one}/`)) ?? 'file'
        if (!media[kind]) return { type: 'text', text: `[${LABEL[kind]}${part.filename ? ` ${part.filename}` : ''}（${mediaType}）未发送：当前模型未开启${LABEL[kind]}输入]` }
        const url = part.data?.type === 'url' && typeof part.data.url === 'string' ? URL.parse(part.data.url) : null
        return url ? { ...part, data: { type: 'url', url } } : part
    }

    // --- 5：去掉 compact / error，其余按原位置发出 ---
    const messages: ModelMessage[] = []
    for (const message of selected) {
        const role = message.role as string
        if (role === 'compact' || role === 'error') continue
        if (role !== 'user' && role !== 'assistant' && role !== 'tool') { warn(`role:${message.id}`, `history 里的消息 ${message.id} 的 role 是 ${JSON.stringify(role)}，已跳过：只有 user / assistant / tool 会发给模型${role === 'system' ? '（系统提示请写在 config.system）' : ''}`); continue }
        if (typeof message.content === 'string') { messages.push(message as ModelMessage); continue }
        if (!Array.isArray(message.content)) { warn(`content:${message.id}`, `history 里的消息 ${message.id} 的 content 不是字符串或数组，已跳过`); continue }
        const parts = message.content as Record<string, any>[]
        const content = parts.map(part => role !== 'tool' || part.type !== 'tool-result' ? prepare(part)
            : part.output?.type === 'content' ? { ...part, output: { ...part.output, value: part.output.value.map(prepare) } } : part)
        messages.push({ ...message, content } as unknown as ModelMessage)
    }
    // 前面省略了原文，且第一条不是 user 时，最前面补标记。
    if (omitted && messages[0]?.role !== 'user') messages.unshift({ role: 'user', content: MARK })
    if (!messages.length) messages.push({ role: 'user', content: [{ type: 'text', text: '（上下文已压缩，请继续）' }] })

    // --- 7：估算并判断是否达到压缩阈值 ---
    const { tokens, chars, media: mediaCount } = estimate({ system, messages, tools }, ratio)
    const threshold = config.compact?.threshold ?? DEFAULT_COMPACT_THRESHOLD
    return { system, messages, tokens, chars, media: mediaCount, budget, threshold, ratio, ratioSource: source, over: Number.isFinite(budget) && tokens >= budget * threshold }
}
