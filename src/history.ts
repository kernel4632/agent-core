/*
history 的读写规则：只增不减，宿主手里的那个数组就是它，核心只原地往后追加。

调用示例：
    append(state.history, { role: 'user', content: '帮我写个爬虫' })   // 补 id、校验后 push，返回带 id 的那条
    turns(state.history)                                               // 按轮切分，context/build 用
    unanswered(state.history)                                          // 还没有结果的工具调用，stop 时补"已取消"
    check(part)                                                  // 一个内容块能不能写进 history；tools/shape 校验工具输出也用它

history 的形状（issue #30 Q1）：AI SDK 标准消息 + id，外加两种自定义 role：
- 'compact'：压缩总结，build 把最新一条折进 system；
- 'error'：失败记录（loop 记下的模型请求错误，或宿主自己写的），只存不发；和上一条内容相同的错误不重复追加。

谁能调用 append：只有 loop（项目里唯一写 history 的地方）和 agent.send（把用户输入放进去后立刻交给 loop）。
真正写入时请走 record：它调用 append，并在确实追加后发一条 message 事件（会被等待）。重复的 error 不发。
校验不过的消息 record 会跳过它、发一条 warning 并返回 null，不抛错、不终结循环（issue #58）。
本文件没有模块级可变状态：id 用 nanoid 现生成。
*/

import { nanoid } from 'nanoid'
import type { Draft, Event, Message } from './types.ts'
import { tell } from './utils/errors.ts'

// history 允许的 role：AI SDK 的三种对话 role，加两种自定义 role。system 不进 history（它在 config.system 里）。
const ROLES = new Set(['user', 'assistant', 'tool', 'compact', 'error'])
// 工具输出 content 块里只认 AI SDK v7 的两种部件：文字和 file。tools/shape 用它判断有没有认不出的部件。
export const PARTS: ReadonlySet<string> = new Set(['text', 'file'])

/*
append：把一条草稿追加到 history 末尾，原地 push，返回追加进去的那条（带 id）。

- 草稿没给 id 就补一个；给了就保留（宿主 UI 用它定位、更新消息）；
- 入口校验：role 必须合法；内容块坏的逐个丢掉、好的留下（模型输出是不可信数据，一个坏块不沉掉整条消息，issue #58）；
  空内容的 assistant 按空数组记（只思考没正文的回复也是一条回复）；救不回的（user / tool / compact / error 空内容）抛错，
  由 record 接住转成「跳过 + 警告」，循环接着跑；
- role:'error' 且和上一条消息是同一条错误（content 相同）时不追加，返回上一条；
- 不复制数组、不换引用：宿主持有的 agent.history 和这里改的是同一个对象。
*/
export function append(history: Message[], draft: Draft): Message {
    if (!draft || typeof draft !== 'object') throw new TypeError('history message must be an object')
    if (!ROLES.has(draft.role)) throw new TypeError(`history message role must be one of ${[...ROLES].join(' / ')}, got ${JSON.stringify(draft.role)}`)
    let content = (draft as { content: unknown }).content
    // 坏的内容块丢掉、好的留下：text 块要字符串 text，file 块要标准形状，其它 type 不归这里管。
    if (Array.isArray(content)) content = content.filter(part => !check(part))
    // 空内容：assistant 按空数组记（合法形状，消息不丢）；其余 role 救不回来，抛错让 record 跳过并警告。
    const empty = typeof content === 'string' ? !content.trim() : !Array.isArray(content) || !content.length
    if (empty) {
        if (draft.role !== 'assistant') throw new TypeError(`${draft.role} message content must be a non-empty string or array`)
        content = []
    }
    // compact / error 只存文字：build 要把总结折进 system，error 只给宿主渲染。
    if ((draft.role === 'compact' || draft.role === 'error') && typeof content !== 'string') throw new TypeError(`${draft.role} message content must be a string`)
    // 同一个错误连着出现（无限重试时每次都一样）只记一条：和上一条消息是同一条错误就返回它，不再追加。
    const last = history.at(-1)
    if (draft.role === 'error' && last?.role === 'error' && last.content === content) return last
    const id = draft.id ?? nanoid()                                      // 宿主给了 id 就保留，UI 靠它定位消息。
    if (typeof id !== 'string' || !id.trim()) throw new TypeError('history message id must be a non-empty string')
    const message = { ...draft, content, id } as Message                  // 浅拷一份：之后调用方改草稿不会改到 history。
    history.push(message)                                                // 原地追加：宿主手里的数组就是这一个。
    return message
}

/*
record：追加一条历史并通知宿主。只有确实写入时才发 message（重复的 error 只返回已有那条，不发事件）。
message 事件会被等待：宿主可以在这里按真实 id 展示，再让循环继续（落盘等 step：那时 history 才能直接发给模型）。回调出错不影响写入结果。

校验不过的消息不抛错、不终结循环（issue #58）：append 抛的错在这里接住，跳过这条、发一条 warning（warned 给了就按它去重，同一条只警告一次），返回 null。
*/
export async function record(history: Message[], draft: Draft, onEvent?: (event: Event) => unknown, warned?: Set<string>): Promise<Message | null> {
    const length = history.length
    let message: Message
    try { message = append(history, draft) }
    catch (error) {
        const reason = (error as Error)?.message ?? String(error)
        if (!warned?.has(`record:${reason}`)) { warned?.add(`record:${reason}`); void tell(onEvent, { type: 'warning', message: `history 消息未通过校验，已跳过：${reason}` }) }
        return null
    }
    if (history.length > length) await tell(onEvent, { type: 'message', message })
    return message
}

/*
check：一个内容块的形状能不能写进 history，合法返回 null，否则返回一句原因（append 抛 TypeError，tools/shape 变成工具失败）。
两处都要守住同一条线：history 只增不删，一个 AI SDK 在本地就拒收的块写进去，之后每次请求都发不出去。
- text 要字符串 text；
- file 只认 AI SDK v7 的标准写法：字符串 mediaType，data 是标签对象（{ type:'data', data } / { type:'url', url } / reference / text）；
  url 可以是字符串（history 存成 JSON 再读回来就是字符串，build 发出前变回 URL）；
- 只查形状，不查"模型支不支持"（那是 context/build 按 media 开关在发出前处理的）；其它 type 不归这里管，返回 null。
*/
export function check(part: unknown): string | null {
    if (!part || typeof part !== 'object') return '内容块必须是对象'
    const one = part as Record<string, any>
    if (one.type === 'text') return typeof one.text === 'string' ? null : 'text 块需要字符串 text'
    if (one.type !== 'file') return null
    if (typeof one.mediaType !== 'string') return 'file 块需要字符串 mediaType'
    if (one.filename !== undefined && typeof one.filename !== 'string') return 'file 块的 filename 必须是字符串'
    const data = one.data
    if (!data || typeof data !== 'object' || typeof data.type !== 'string') return "file 块的 data 必须是 { type:'data' | 'url' | ... } 标签对象"
    if (data.type === 'data') return typeof data.data === 'string' || data.data instanceof Uint8Array || data.data instanceof ArrayBuffer ? null : "file 块的 { type:'data' } 需要 base64 字符串或二进制 data"
    if (data.type === 'url') return data.url instanceof URL || typeof data.url === 'string' ? null : "file 块的 { type:'url' } 需要 url"
    return null                                                          // reference / text 等其它标签交给 AI SDK 自己认。
}

/*
turns：按"轮"切分 history，返回二维数组。

- 一条 user 单独一轮；
- 一次 assistant 回复，连同它后面直到下一条 user 或 assistant 之前的工具结果，算一轮。
  一次 assistant 可以调用多个工具，结果可能是多条 tool，也可能一条 tool 里有多个结果，都留在这一轮里，切开不会拆散调用和结果；
- 开头若是落单的 tool / compact / error，这几条自成第一轮；
- compact / error 留在它出现位置所属的那一轮里，由 build 决定怎么用；
- 只读，不改原数组。压缩按轮切开前面一段时用它。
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
