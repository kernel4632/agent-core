/*
build：每一笔请求（含重试）都从当前状态现拼一次上下文，不缓存任何东西；宿主对 history / config 的修改下一笔立即生效。

调用示例（在 loop/run 里）：
    const built = build(state, tools, callbacks.onEvent)
    if (built.over) await compact(state, callbacks, 'auto')   // 是否超长只在 run 里判断这一处

拼法（issue #30 第 8、9 条与 Q1、Q7）：
1. 找到 history 里最新一条 role:'compact'；没有就直接用全部原文，跳到第 4 步；
2. 按轮（history.turns）挑出：开场 head 轮、总结之前最近的 beforeSummary 轮；
   这两段合计不超过 budget × maxContextTokens（只约束这两段），超出时先丢最早的一轮；
   一轮是一条 user，或一次 assistant 连同它的全部工具结果。整轮保留或整轮丢掉；
3. system = config.system + 最新总结（折进 system，不作为单独消息——实测单独的 user 总结成功率从 6/6 掉到 1/6）；
4. 顺序：开场 head 轮 → 总结之前最近 beforeSummary 轮 → 总结之后的全部原文。开场和后面之间省略了内容时，中间插入上下文标记；没留开场且第一条不是 user 时，标记放在最前面；
5. 交给 AI SDK 前只去掉我们自己的角色：role:'compact' 已折进 system，role:'error' 不发；system / 不认识的 role / 没有 content 的消息跳过并发 warning 事件提醒一次；
   id、request、思考块上的 start / end 留给 AI SDK 自己过滤。工具消息留在原来的位置，不删没有单独 tool 结果的调用；
   思考块是否回传由 ask 按 config.reasoning 处理：'strip'（默认）摘掉，'send' 原样发回；
6. file 块（用户消息和工具 content 结果里的都算）：config.media 没开的类型换成一句占位文字——不报错、不丢消息、不改 history；
   { type:'url' } 里的字符串网址变回 URL 对象（history 存成 JSON 再读回来，URL 就成了字符串）；
7. 估算 token（system + messages + 工具描述），over = tokens ≥ maxContextTokens × compactThreshold。

为什么按轮（第 2 步）：按 user 切时，开头一句 user 之后的 assistant / tool 长链会算成同一轮，压缩后几乎降不下来。
一轮改成一条 user，或一次 assistant 连同它调用的全部工具结果，所以长链能按最近几轮留下，也不会把一次回复的多个工具结果拆开。
上一次压缩之前的原文已经被总结两次，最近几轮不回头捡；开场 head 轮仍从会话最前面取。

为什么媒体用占位而不是报错 / 丢掉（第 6 步）：history 是完整的事实记录，宿主随时可能换一个支持图片的模型，原件必须原样留着；
报错会让这条已写进 history 的消息之后每一轮都报错、对话卡死；悄悄丢掉则模型不知道用户发过图，会答非所问。
占位文字让模型知道"这里有一张图、当前看不到"，换模型后原件又会照常发出。
本文件导入 history（turns）和 utils（tokens、errors.tell），只读 state，只往 internal.warned 里记"已提醒过"。
*/

import type { JSONSchema7, ModelMessage } from 'ai'
import type { Callbacks, Message, RatioSource, State } from '../types.ts'
import { turns } from '../history.ts'
import { current, estimate } from '../utils/tokens.ts'
import { tell } from '../utils/errors.ts'

// 默认保留规则：开场不留、总结前留 10 轮、两段合计最多占预算的 30%（0.3 为暂定值）。
export const DEFAULT_CONTEXT = { head: 0, beforeSummary: 10, budget: 0.3 }
// 默认上下文预算 128000；设 Infinity 关闭自动压缩。
export const DEFAULT_MAX_CONTEXT_TOKENS = 128000
// 用到预算的 80% 就压缩：留两成余量给压缩请求本身。
export const DEFAULT_COMPACT_THRESHOLD = 0.8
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
    tokens: number             // 估算的总输入 token
    chars: number              // 估算的组成部分：文字字符数
    media: number              // 估算的组成部分：媒体块数
    budget: number             // 这一轮的上下文预算（maxContextTokens）
    threshold: number          // 压缩阈值（compactThreshold）
    ratio: number              // 估算用的比例
    ratioSource: RatioSource   // 比例的来源
    over: boolean              // 是否达到压缩阈值；只告诉 run，自己不压缩
}

/*
build：按文件头的七步拼出这一轮的上下文。所有配置都在这里现读并现补默认值，宿主改了下一轮生效；
估算比例用 tokens.current（键只有模型名）；onEvent 用来发 warning，提醒 history 里发不出去的消息，同一条只提醒一次。
*/
export function build(state: State, tools: ToolSchemas, onEvent?: Callbacks['onEvent']): Built {
    const { config, history } = state
    const keep = { ...DEFAULT_CONTEXT, ...config.context }                          // 宿主只写了其中一项也不丢另外两项。
    const budget = config.maxContextTokens ?? DEFAULT_MAX_CONTEXT_TOKENS
    const { ratio, source } = current(state.ratios, config.model, state.contextRatio) // 键只有模型名，跨服务商共用。
    const warn = (key: string, message: string) => {
        if (state.internal.warned.has(key)) return
        state.internal.warned.add(key)
        void tell(onEvent, { type: 'warning', message })
    }

    // --- 1~4：按最新总结切分并挑选 ---
    const at = history.findLastIndex(message => message.role === 'compact')         // 多次压缩后只有最后一条算数。
    let selected: Message[] = history                                               // 没压缩过：完整历史就是最准确的上下文。
    let summary = ''
    let lead = false                                                                // 没留开场：发出去的第一条不是 user 时，最前面补一条标记。
    if (at >= 0) {
        summary = (history[at] as { content: string }).content
        const before = turns(history.slice(0, at))                                  // 最新总结已经覆盖的范围，只在这里面挑。
        const covered = before.findLastIndex(turn => turn.some(message => message.role === 'compact')) // 上一条总结所在轮：更老的原文已被总结两次。
        const head = before.slice(0, keep.head)                                     // 开场 head 轮。开场在会话最前面，之后的压缩也从这里取。
        const pool = before.slice(covered + 1).filter(turn => !head.includes(turn))  // 上一条总结之后、没被开场选走的轮。
        const recent = keep.beforeSummary > 0 ? pool.slice(-keep.beforeSummary) : [] // 总结前最近 beforeSummary 轮（0 = 一个不留）。
        // 两段按时间顺序排好，合计超过 budget × 预算时从最早的一轮开始丢。预算无限（Infinity）时不丢。整轮丢，不拆开 assistant 和它的工具结果。
        const kept = before.filter(turn => head.includes(turn) || recent.includes(turn))
        const room = Number.isFinite(budget) ? keep.budget * budget : Infinity
        let used = kept.reduce((total, turn) => total + estimate(turn, ratio).tokens, 0)
        while (kept.length && used > room) used -= estimate(kept.shift()!, ratio).tokens
        const opening = kept.filter(turn => head.includes(turn))                     // 预算裁过之后，真正还留着的开场。
        const later = kept.filter(turn => !head.includes(turn))
        const gap = opening.length > 0 && before.slice(before.indexOf(opening.at(-1)!) + 1, later.length ? before.indexOf(later[0]!) : before.length).some(turn => !kept.includes(turn))
        const mark = { id: 'mark', role: 'user', content: MARK } as Message
        selected = [...opening.flat(), ...(gap ? [mark] : []), ...later.flat(), ...history.slice(at + 1)] // 开场 → 省略标记 → 最近现场 → 总结之后的全部原文。
        lead = !opening.length
    }

    // --- 3：system = 主提示词 + 最新总结（折进 system 的身份说明，实测比当成 user 消息可靠得多）---
    const system = [config.system, summary && `【你此前工作的压缩记录】\n下面是你自己之前已经完成的工作，其中的数据都已经由工具确认过。不要重新核对，直接在此基础上继续。\n\n${summary}`].filter(Boolean).join('\n\n') || undefined

    // --- 6：file 块发出去长什么样：没开的媒体换成占位文字，字符串网址变回 URL（消息和工具结果两处都用）---
    const media = config.media ?? {}
    const prepare = (part: Record<string, any>): Record<string, any> => {
        if (part.type !== 'file') return part                                       // 文字、调用、结果等不是媒体，原样。
        const mediaType = String(part.mediaType).toLowerCase()                      // 媒体类型不分大小写。
        const kind = (['image', 'audio', 'video'] as const).find(one => mediaType === one || mediaType.startsWith(`${one}/`)) ?? 'file'
        if (!media[kind]) return { type: 'text', text: `[${LABEL[kind]}${part.filename ? ` ${part.filename}` : ''}（${mediaType}）未发送：当前模型未开启${LABEL[kind]}输入]` }
        const url = part.data?.type === 'url' && typeof part.data.url === 'string' ? URL.parse(part.data.url) : null
        return url ? { ...part, data: { type: 'url', url } } : part
    }

    // --- 5：交给 AI SDK 前只去掉我们自己的角色。compact 已折进 system，error 只给宿主看。
    // id、request、思考块上的 start / end 由 AI SDK 自己丢掉，这里不删。
    // 工具结果留在 history 原来的位置：本地结果在 tool 消息里，服务端结果在 assistant 里。
    // 思考是否回传仍由 ask 按 config.reasoning 处理，默认不发。
    const messages: ModelMessage[] = []
    for (const message of selected) {
        const role = message.role as string
        if (role === 'compact' || role === 'error') continue
        if (role !== 'user' && role !== 'assistant' && role !== 'tool') { warn(`role:${message.id}`, `history 里的消息 ${message.id} 的 role 是 ${JSON.stringify(role)}，已跳过：只有 user / assistant / tool 会发给模型${role === 'system' ? '（系统提示请写在 config.system）' : ''}`); continue }
        if (message.content == null) { warn(`empty:${message.id}`, `history 里的消息 ${message.id} 没有 content，已跳过`); continue }
        if (typeof message.content !== 'object') { messages.push(message as ModelMessage); continue }
        const parts = (Array.isArray(message.content) ? message.content : [message.content]) as Record<string, any>[]
        // 工具结果只有 content 输出里会有 file 块，其余输出原样。
        const content = parts.map(part => role !== 'tool' || part.type !== 'tool-result' ? prepare(part)
            : part.output?.type === 'content' ? { ...part, output: { ...part.output, value: part.output.value.map(prepare) } } : part)
        messages.push({ ...message, content } as unknown as ModelMessage)
    }
    // 没留开场时，第一条不是 user 才补标记：避免连续两条 user，也避免开头是 assistant。
    if (lead && messages[0]?.role !== 'user') messages.unshift({ role: 'user', content: MARK })
    // 一条都不剩（例如总结前的现场全被挑掉、总结后还没有新消息）：补一条兜底文字，模型拒收空消息列表。
    if (!messages.length) messages.push({ role: 'user', content: [{ type: 'text', text: '（上下文已压缩，请继续）' }] })

    // --- 7：估算并判断是否达到压缩阈值 ---
    const { tokens, chars, media: mediaCount } = estimate({ system, messages, tools }, ratio)
    const threshold = config.compactThreshold ?? DEFAULT_COMPACT_THRESHOLD
    return { system, messages, tokens, chars, media: mediaCount, budget, threshold, ratio, ratioSource: source, over: Number.isFinite(budget) && tokens >= budget * threshold }
}
