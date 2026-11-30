/*
子进程入口：被 tools/spawn 启动（开发时按本文件路径启动；打包后 child + shape 被内联成一段源码，从 stdin 喂给子进程）。
主进程从不 import 工具文件，所以工具顶层的死循环、副作用只会卡住这个子进程，stop() 直接 kill 即可。

两种用法，一个子进程只做一件事：
- 读元数据（Agent.Tool.load 和它的 getter 用，可能是同步启动）：环境变量 AGENT_CORE_META 是文件路径，
  导入、校验后把 MARK + { ok, meta | error } 写到 stdout 末尾就退出；工具顶层打的日志在它前面，主进程只认最后一个 MARK；
- 执行一次：走 Bun 的 IPC 通道（和工具自己的 stdout / stderr 分开，工具随便打日志都不会弄坏协议）：
    子 → 主   { ready: true }                          起来了，可以派活
    主 → 子   { path, args, toolCallId }               执行一次
    子 → 主   { ok: true, output, stop? }              结果（已经过 shape，不截断：截断由主进程统一做）
    子 → 主   { ok: false, error }                     导入失败、契约不符、run 抛错
  主进程收到结果后立刻 kill 它，所以这里不需要任何清理逻辑。
工具文件的 run 和内存工具一样拿到 (args, { signal, toolCallId, onOutput })：signal 在子进程里永远不会 abort（停止 = 直接杀进程），
onOutput 就是写本进程的 stdout / stderr。
工具的 console.log、process.stdout.write、generator 的每次 yield、以及它自己起的孙进程的输出，都写到本进程的 stdout / stderr，
由 spawn 实时转给宿主（tool-output 事件），工具超时 / 被杀时也靠这些已产出的内容告诉模型"跑到了哪里"。
孙进程的 stdout / stderr 默认是管道（工具要自己读结果），所以这里接管 Bun.spawn：管道里读到的每段既写到本进程输出，
也留一份有上限的副本重放给工具，工具照常读 proc.stdout，感觉不到区别。

它隔离的是生命周期，不是权限：工具拥有和宿主相同的权限（读写文件、联网、读环境变量），约束工具是上层的事。
本文件只导入同目录的 shape（shape、verify）；工具文件靠动态 import 加载。只有带 AGENT_CORE_CHILD 环境变量启动时才进入 main（值说明 BUN_BE_BUN 是不是 spawn 替我们加的），
被类型检查或其它模块导入时什么都不做。
*/

import { pathToFileURL } from 'node:url'
import { shape, verify } from './shape.ts'

// 替工具留着的孙进程输出上限（8MB）：正常构建 / 测试日志都装得下，工具永远不读时内存也有天花板。
const KEEP = 8 << 20

// 元数据结果前的标记（和 tools/spawn 里的同名常量保持一致；spawn 不能导入本文件的值）。
const MARK = '\u0000agent-core-meta\u0000'

// 主进程通过 IPC 发来的一次执行。
export interface ChildRequest { path: string; args: unknown; toolCallId: string }

/*
main：读元数据时导入 → verify → 写出 MARK 和结果后退出；执行时先告诉主进程"起来了"，等一条指令 → 动态 import 工具文件
→ verify → run（结果交给 shape）→ 通过 IPC 回一条结果。任何异常都变成 { ok: false, error }。
run 返回的是生成器（async * 写法）时，每个 yield 立刻写到 stdout（宿主实时看到进度），全部片段一起作为最终结果。
*/
export async function main(): Promise<void> {
    // 别让工具起的孙进程（比如又一个 bun）误以为自己也是工具子进程；BUN_BE_BUN 是 spawn 为启动单文件程序加的，宿主原本没有就别漏给孙进程。
    if (process.env.AGENT_CORE_CHILD === 'added') delete process.env.BUN_BE_BUN
    const meta = process.env.AGENT_CORE_META
    delete process.env.AGENT_CORE_CHILD
    delete process.env.AGENT_CORE_META
    // 接管 Bun.spawn：孙进程的管道输出转写到本进程（spawn 实时转给宿主），同时重放给工具自己读。工具指定了别的 stdout / stderr 就不插手。
    const original = Bun.spawn
    const relay = (source: ReadableStream<Uint8Array>, write: (text: string) => unknown) => {
        const decoder = new TextDecoder()                                 // 每条流各用一个解码器：共用会把被拆开的汉字拼到别的流上。
        const kept: string[] = []                                         // 留给工具读的副本，只保留尾部 KEEP 个字符。
        let size = 0, ended = false, wake = null as (() => void) | null
        void (async () => {
            try {
                for await (const chunk of source) {
                    const text = decoder.decode(chunk, { stream: true })
                    write(text)                                           // 实时写到本进程输出。
                    kept.push(text.length > KEEP ? text.slice(-KEEP) : text)
                    size += kept.at(-1)!.length
                    while (size > KEEP && kept.length) size -= kept.shift()!.length // 工具不读时丢最旧的，内存有上限。
                    wake?.()
                }
            } catch { /* 管道被重置、孙进程被杀：当成流结束 */ }
            ended = true
            wake?.()
        })()
        const encoder = new TextEncoder()
        return new ReadableStream<Uint8Array>({                           // 工具拿到的是重放流，原始管道永远只有一个读者。
            async pull(controller) {
                while (!kept.length && !ended) await new Promise<void>(resolve => { wake = resolve })
                if (kept.length) { const item = kept.shift()!; size -= item.length; controller.enqueue(encoder.encode(item)) }
                else controller.close()
            },
        })
    }
    Bun.spawn = ((...args: any[]) => {
        const options = (Array.isArray(args[0]) ? args[1] : args[0]) ?? {}
        const child = original(...(args as [any, any]))
        const stdout = options.stdout === undefined || options.stdout === 'pipe' ? relay(child.stdout as any, text => process.stdout.write(text)) : child.stdout
        const stderr = options.stderr === 'pipe' ? relay(child.stderr as any, text => process.stderr.write(text)) : child.stderr
        return new Proxy(child, {                                         // stdout / stderr 换成重放流，kill()、exited 这些照常可用。
            get: (target, property) => property === 'stdout' ? stdout : property === 'stderr' ? stderr
                : typeof (target as any)[property] === 'function' ? (target as any)[property].bind(target) : (target as any)[property],
        })
    }) as typeof Bun.spawn
    const flush = () => new Promise(resolve => process.stdout.write('', resolve)) // 先让已写出的输出落到管道里再收尾。
    if (meta !== undefined) {
        let answer: unknown
        try {
            const { name, description, parameters, timeout } = verify((await import(pathToFileURL(meta).href)).default, '默认导出')
            answer = { ok: true, meta: { name, description, parameters, ...(timeout ? { timeout } : {}) } }
        } catch (error) {
            answer = { ok: false, error: (error as Error)?.message || String(error) }
        }
        process.stdout.write(`\n${MARK}${JSON.stringify(answer)}\n`)
        await flush()
        process.exit(0)                                                   // 工具顶层留下的定时器、连接不该让读元数据卡住。
    }
    const send = (message: unknown) => process.send?.(message)
    process.on('disconnect', () => process.exit(0))                       // 主进程没了：别留孤儿进程。
    process.once('message', async (request: ChildRequest) => {
        try {
            const tool = verify((await import(pathToFileURL(request.path).href)).default, '默认导出')
            const context = { signal: new AbortController().signal, toolCallId: request.toolCallId, onOutput: (stream: 'stdout' | 'stderr', data: string) => void process[stream].write(data) }
            let result: any = await tool.run(request.args, context)
            // 生成器 / 迭代器（同步、异步都收）：既要 next 又要可迭代，数组不会被误判。
            if (result && typeof result.next === 'function' && (typeof result[Symbol.asyncIterator] === 'function' || typeof result[Symbol.iterator] === 'function')) {
                const chunks: unknown[] = []
                for await (const chunk of result) {
                    chunks.push(chunk)
                    process.stdout.write(typeof chunk === 'string' ? chunk : `${JSON.stringify(chunk)}\n`) // 每个片段立刻送达宿主。
                }
                result = chunks
            }
            const { output, stop } = await shape(result, { toModelOutput: tool.toModelOutput, input: request.args, toolCallId: request.toolCallId })
            await flush()                                                 // 主进程收到结果就会 kill 本进程。
            send({ ok: true, output, ...(stop ? { stop } : {}) })
        } catch (error) {
            send({ ok: false, error: (error as Error)?.message || String(error) }) // 导入失败、契约不符、run 抛错：对模型都是"这个工具没成功"。
        }
    })
    send({ ready: true })
}

// 只有被 spawn 当作工具子进程启动时才运行。
if (process.env.AGENT_CORE_CHILD) void main()
