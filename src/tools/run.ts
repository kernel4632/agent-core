/*
run：执行一轮里模型发出的全部工具调用。全部并行、不设上限，结果按模型发出调用的顺序返回。

调用示例（在 loop/run 里，权限检查之后）：
    const results = await run(calls, tools, { signal, limit, onOutput })   // tools：这一轮 verify 过的 名字 → 工具快照

为什么全并行：模型一次发出多个调用即表示它们相互独立，内核不擅自改变语义（issue #30 第 8 步）。

规则（核心只认工具对象，不管它从哪来）：
- 每次调用 tool.run(args, { signal, toolCallId, onOutput })；signal 是这一次调用自己的取消器，stop() 或超时都会 abort 它；
- 和 abort 赛跑，谁先到算谁：stop() 一到立刻写"工具执行已取消"（cancelled），超时一到写"工具执行超时"，
  不等工具自己停下——没接 signal 的内存工具会在后台继续跑，它晚到的结果直接丢掉，之后的 onOutput 也不再转发；
  工具文件（Agent.Tool.load）的子进程听 signal，abort 时直接 SIGKILL；
- 返回值交给 shape（toModelOutput、成形、按 limit 截断）；run 抛错变成带 error 的结果，正文就是错误信息；
- 失败（取消、超时、抛错）时把工具已经通过 onOutput 产出的内容放在原因前面，模型能看到它跑到了哪一步；
- 名字找不到（模型编的、或这一轮刚被宿主删掉）：返回 error 结果，告诉模型这个工具不存在；
- 不合法的调用（call.invalid）和被拒绝权限的调用不会进到这里：loop 在问权限之前 / 之后已经直接写了结果；
- 永远不抛错：工具的错都是结果，写进 history 交给模型。
导入：同目录 shape。
*/

import type { Tool, ToolCall, ToolResult } from '../types.ts'
import { shape } from './shape.ts'

// 替模型攒着的"已产出内容"上限（字符）：即使宿主没设 maxToolOutput 也要有上限，
// 一个边跑边刷日志、又长期不返回的工具，否则能把主进程内存吃光。
const MAX_PARTIAL = 1 << 20

/*
run：按文件头的规则并行执行 calls，返回与 calls 一一对应、顺序相同的结果。
onOutput 把工具的实时输出带上 toolCallId 交给宿主。
*/
export async function run(
    calls: ToolCall[],
    tools: Map<string, Tool>,
    options: { signal?: AbortSignal; limit?: number; onOutput?: (output: { toolCallId: string; stream: 'stdout' | 'stderr'; data: string }) => unknown } = {},
): Promise<ToolResult[]> {
    const { signal, limit, onOutput } = options
    return Promise.all(calls.map(async (call): Promise<ToolResult> => {   // Promise.all 的结果顺序就是 calls 的顺序。
        // 一个调用的失败结果：错误也写成 error-text 输出块，模型才能读到原因。
        const failed = (error: string, extra: Partial<ToolResult> = {}): ToolResult => ({ ...call, output: { type: 'error-text', value: error }, error, ...extra })
        const tool = tools.get(call.toolName)
        if (!tool) return failed(`工具 ${call.toolName} 不存在（可能已被移除），请改用可用的工具`)
        if (signal?.aborted) return failed('工具执行已取消', { cancelled: true })
        // 头尾缓冲：头部攒满 70% 后只滚动保留尾部 30%，中间丢掉的字符数记在 dropped 里。
        const cap = limit !== undefined && Number.isFinite(limit) ? limit : MAX_PARTIAL
        let head = '', tail = '', dropped = 0, done = false
        const output = (stream: 'stdout' | 'stderr', data: string) => {
            if (done || typeof data !== 'string') return                   // 结果已经定了：晚到的输出不再转发。
            if (head.length < cap * 0.7) head += data
            else { tail += data; if (tail.length > cap * 0.3) { const cut = tail.length - Math.floor(cap * 0.3); dropped += cut; tail = tail.slice(cut) } }
            void onOutput?.({ toolCallId: call.toolCallId, stream, data })
        }
        const attach = (reason: string) => {
            const partial = (dropped ? `${head}\n\n……[输出过长，中间省略 ${dropped} 个字符]……\n\n${tail}` : head + tail).trim()
            return partial ? `${partial}\n${reason}` : reason
        }
        // 这一次调用的取消器：stop() 或超时都 abort 它；ended 在那一刻兑现，和 run 赛跑。
        const controller = new AbortController()
        let why: 'cancelled' | 'timeout' | null = null
        let end = (_reason: 'cancelled' | 'timeout') => {}
        const ended = new Promise<void>(resolve => { end = reason => { why ??= reason; controller.abort(); resolve() } })
        const cancel = () => end('cancelled')
        signal?.addEventListener('abort', cancel, { once: true })
        const timer = tool.timeout ? setTimeout(() => end('timeout'), tool.timeout) : undefined
        try {
            const running = Promise.resolve().then(() => tool.run(call.input, { signal: controller.signal, toolCallId: call.toolCallId, onOutput: output }))
            running.catch(() => {})                                       // 被抛下的工具后来再失败，也不算未处理的拒绝。
            const value = await Promise.race([running, ended])
            if (why === 'cancelled') return failed(attach('工具执行已取消'), { cancelled: true })
            if (why === 'timeout') return failed(attach(`工具执行超时（${tool.timeout}ms）`))
            const shaped = await shape(value, { limit, toModelOutput: tool.toModelOutput, input: call.input, toolCallId: call.toolCallId })
            return { ...call, output: shaped.output, ...(shaped.stop ? { stop: true } : {}) }
        } catch (error) {
            if (why === 'cancelled') return failed(attach('工具执行已取消'), { cancelled: true })
            return failed(attach((error as Error)?.message || String(error)))
        } finally {
            done = true
            clearTimeout(timer)
            signal?.removeEventListener('abort', cancel)
        }
    }))
}
