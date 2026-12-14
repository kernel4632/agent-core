/*
history 的读写规则：只增不减，宿主手里的那个数组就是它，核心只原地往后追加。

调用示例：
    append(state.history, { role: 'user', content: '帮我写个爬虫' })   // 补 id、校验后 push，返回带 id 的那条
    turns(state.history)                                               // 按轮切分，context/build 用
    unanswered(state.history)                                          // 还没有结果的工具调用，stop 时补"已取消"
    check(part)                                                  // 一个内容块能不能写进 history；tools/shape 校验工具输出也用它
    contentOf(value)                                             // 工具返回里的媒体统一成 content 输出块；tools/shape 写入时、context/build 发送时共用

history 的形状（issue #30 Q1）：AI SDK 标准消息 + id，外加两种自定义 role：
- 'compact'：压缩总结，build 把最新一条折进 system；
- 'error'：失败记录（loop 记下的模型请求错误，或宿主自己写的），只存不发；和上一条内容相同的错误不重复追加。

谁能调用 append：只有 loop（项目里唯一写 history 的地方）和 agent.send（把用户输入放进去后立刻交给 loop）。
真正写入时请走 record：它调用 append，并在确实追加后发一条 message 事件（会被等待）。重复的 error 不发。
本文件没有模块级可变状态：id 用 nanoid 现生成。
*/

import { nanoid } from 'nanoid'
import type { Draft, Event, Message } from './types.ts'
import { tell } from './utils/errors.ts'

// history 允许的 role：AI SDK 的三种对话 role，加两种自定义 role。system 不进 history（它在 config.system 里）。
const ROLES = new Set(['user', 'assistant', 'tool', 'compact', 'error'])
// 内容块里认得的类型：文字、AI SDK 当前的 file，以及旧写法的媒体块（context/build 发出前统一转成 file）。
// tools/shape 用它判断工具输出的 content 块里有没有认不出的部件。
export const PARTS: ReadonlySet<string> = new Set(['text', 'image', 'audio', 'video', 'file', 'file-data', 'file-url'])
// 媒体值能不能当内联数据：字符串（base64 / 网址）、URL 对象或二进制。别的形状 AI SDK 会在本地拒收。
const valid = (value: unknown) => typeof value === 'string' || value instanceof URL || value instanceof Uint8Array || value instanceof ArrayBuffer

/*
append：把一条草稿追加到 history 末尾，原地 push，返回追加进去的那条（带 id）。

- 草稿没给 id 就补一个；给了就保留（宿主 UI 用它定位、更新消息）；
- 入口校验：role 必须合法，content 不能是空串 / 空数组，每个内容块都要过 check。
  history 只增不删，一条坏消息写进去之后每次请求都会被 AI SDK 拒收，等于永久毒化这段对话，所以宁可在这里抛错；
- role:'error' 且和上一条消息是同一条错误（content 相同）时不追加，返回上一条；
- 不复制数组、不换引用：宿主持有的 agent.history 和这里改的是同一个对象。
*/
export function append(history: Message[], draft: Draft): Message {
    if (!draft || typeof draft !== 'object') throw new TypeError('history message must be an object')
    if (!ROLES.has(draft.role)) throw new TypeError(`history message role must be one of ${[...ROLES].join(' / ')}, got ${JSON.stringify(draft.role)}`)
    const content = (draft as { content: unknown }).content
    // assistant 可以只调工具不写字（空数组合法）；其余 role 必须有内容，空串 / 空数组发出去会被拒收。
    const empty = typeof content === 'string' ? !content.trim() : !Array.isArray(content) || (!content.length && draft.role !== 'assistant')
    if (empty) throw new TypeError(`${draft.role} message content must be a non-empty string or array`)
    // compact / error 只存文字：build 要把总结折进 system，error 只给宿主渲染。
    if ((draft.role === 'compact' || draft.role === 'error') && typeof content !== 'string') throw new TypeError(`${draft.role} message content must be a string`)
    if (Array.isArray(content)) for (const part of content) {
        const problem = check(part)
        if (problem) throw new TypeError(problem)
    }
    // 同一个错误连着出现（无限重试时每次都一样）只记一条：和上一条消息是同一条错误就返回它，不再追加。
    const last = history.at(-1)
    if (draft.role === 'error' && last?.role === 'error' && last.content === content) return last
    const id = draft.id ?? nanoid()                                      // 宿主给了 id 就保留，UI 靠它定位消息。
    if (typeof id !== 'string' || !id.trim()) throw new TypeError('history message id must be a non-empty string')
    const message = { ...draft, id } as Message                          // 浅拷一份：之后调用方改草稿不会改到 history。
    history.push(message)                                                // 原地追加：宿主手里的数组就是这一个。
    return message
}

/*
record：追加一条历史并通知宿主。只有确实写入时才发 message（重复的 error 只返回已有那条，不发事件）。
message 事件会被等待：宿主可以在这里按真实 id 展示，再让循环继续（落盘等 step：那时 history 才能直接发给模型）。回调出错不影响写入结果。
*/
export async function record(history: Message[], draft: Draft, onEvent?: (event: Event) => unknown): Promise<Message> {
    const length = history.length
    const message = append(history, draft)
    if (history.length > length) await tell(onEvent, { type: 'message', message })
    return message
}

/*
check：一个内容块的形状能不能写进 history，合法返回 null，否则返回一句原因（append 抛 TypeError，tools/shape 变成工具失败）。
两处都要守住同一条线：history 只增不删，一个 AI SDK 在本地就拒收的块写进去，之后每次请求都发不出去。
- text 要字符串 text；mediaType / filename 写了就必须是字符串；
- 旧写法 image / audio / video / file-data / file-url 的载荷要是字符串 / URL / 二进制；
- file 还要 mediaType，data 可以是裸值，也可以是 { type:'data', data } / { type:'url', url } 标签对象；
- 只查形状，不查"模型支不支持"（那是 context/build 按 media 开关在发出前处理的）；认不得的 type 不归这里管，返回 null。
*/
export function check(part: unknown): string | null {
    const one = (part ?? {}) as Record<string, any>
    if (!part || typeof part !== 'object') return '内容块必须是对象'
    if (one.mediaType !== undefined && typeof one.mediaType !== 'string') return `${one.type} 块的 mediaType 必须是字符串`
    if (one.filename !== undefined && typeof one.filename !== 'string') return `${one.type} 块的 filename 必须是字符串`
    if (one.type === 'text') return typeof one.text === 'string' ? null : 'text 块需要字符串 text'
    const legacy = { image: one.image, audio: one.audio, video: one.video, 'file-data': one.data, 'file-url': one.url ?? one.data } as Record<string, unknown>
    if (one.type in legacy) return valid(legacy[one.type]) ? null : `${one.type} 块的载荷必须是字符串 / URL / 二进制`
    if (one.type !== 'file') return null
    if (typeof one.mediaType !== 'string') return 'file 块需要 mediaType'
    const data = one.data ?? one.url
    const tagged = data && typeof data === 'object' && !(data instanceof URL) && !(data instanceof Uint8Array) && !(data instanceof ArrayBuffer)
    if (!tagged) return valid(data) ? null : 'file 块的 data 必须是字符串 / URL / 二进制'
    if (data.type === 'data') return valid(data.data) ? null : "file 块的 { type:'data' } 需要字符串或二进制 data"
    if (data.type === 'url') return data.url instanceof URL || typeof data.url === 'string' ? null : "file 块的 { type:'url' } 需要 url"
    return null                                                          // reference / text 等其它标签交给 AI SDK 自己认。
}

/*
contentOf：把"装着媒体的值"整理成一个 content 输出块，没有媒体返回 null。同一份媒体在 history 里只有这一种存法。
认得三种形状：单个媒体块、[文字 / 媒体…] 数组、MCP 风格的 { content: [文字 / 媒体…] }；
媒体块指 image / audio / video / file 带载荷（data，旧写法的 image / audio / video 字段也行），统一成 v7 file：
mimeType 改叫 mediaType，没写类型就用块自己的类型（"image"，AI SDK 认顶层类型），裸载荷补 { type:'data' } 标签。
有一项认不得（比如 MCP 的 resource）就整个不动，让调用方按原样处理。
tools/shape 写入时用它，context/build 发送前对旧的 json 形状历史也用它，所以"没开的媒体换占位"对任何存法都管得住。
*/
export function contentOf(value: unknown): { type: 'content'; value: Record<string, any>[] } | null {
    const items = Array.isArray(value) ? value : Array.isArray((value as any)?.content) ? (value as any).content : [value]
    const parts = items.map((item: any) => {
        if (item?.type === 'text' && typeof item.text === 'string') return { type: 'text', text: item.text }
        const data = item?.data ?? item?.[item?.type]                      // 旧写法的载荷在以类型命名的字段里（image: …）。
        if (!['image', 'audio', 'video', 'file'].includes(item?.type) || data === undefined) return null
        const tagged = data && typeof data === 'object' && 'type' in data && !(data instanceof URL)
        const mediaType = item.mediaType ?? item.mimeType ?? (item.type === 'file' ? 'application/octet-stream' : item.type)
        return { type: 'file', mediaType, ...(item.filename ? { filename: item.filename } : {}), data: tagged ? data : { type: 'data', data } }
    })
    return parts.length && parts.every((part: unknown) => part) && parts.some((part: any) => part.type === 'file') ? { type: 'content', value: parts } : null
}

/*
turns：按"轮"切分 history，返回二维数组。

- 一条 user 单独一轮；
- 一次 assistant 回复，连同它后面直到下一条 user 或 assistant 之前的工具结果，算一轮。
  一次 assistant 可以调用多个工具，结果可能是多条 tool，也可能一条 tool 里有多个结果，都留在这一轮里，切开不会拆散调用和结果；
- 开头若是落单的 tool / compact / error，这几条自成第一轮；
- compact / error 留在它出现位置所属的那一轮里，由 build 决定怎么用；
- 只读，不改原数组。context/build 按轮挑选开场 head 轮、总结前 beforeSummary 轮时用它。
*/
export function turns(history: Message[]): Message[][] {
    const result: Message[][] = []
    for (const message of history) {
        // user 自己一轮；assistant 开一轮，后面的工具结果跟进来。
        if (message.role === 'user' || message.role === 'assistant' || !result.length) result.push([message])
        else result.at(-1)!.push(message)
    }
    return result
}

/*
unanswered：找出 history 里"已经发出调用、但还没有对应结果"的工具调用。

loop 在 stop()、出错等每个出口都会用它，给这些调用补一条 cancelled 结果，
保证 assistant 的 tool-call 和 tool 的 tool-result 永远成对，下一次请求不会被模型拒收。
返回顺序与调用在 history 里出现的顺序一致。
*/
export function unanswered(history: Message[]): { toolCallId: string; toolName: string; input: unknown }[] {
    const calls = new Map<string, { toolCallId: string; toolName: string; input: unknown }>() // 按出现顺序记下所有调用。
    const answered = new Set<string>()
    for (const message of history) {
        if (!Array.isArray(message.content)) continue
        for (const part of message.content as Record<string, any>[]) {
            if (message.role === 'assistant' && part.type === 'tool-call') calls.set(part.toolCallId, { toolCallId: part.toolCallId, toolName: part.toolName, input: part.input })
            if (message.role === 'tool' && part.type === 'tool-result') answered.add(part.toolCallId)
            if (message.role === 'assistant' && part.type === 'tool-result') answered.add(part.toolCallId) // 服务端工具的结果在 assistant 里。
            if (message.role === 'assistant' && part.type === 'tool-call' && part.providerExecuted) answered.add(part.toolCallId)
        }
    }
    return [...calls.values()].filter(call => !answered.has(call.toolCallId)) // Map 保持插入顺序，即调用在 history 里出现的顺序。
}
