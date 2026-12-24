/*
spawn / read：工具文件的子进程。工具文件的每次执行、每次读元数据都在一个新的子进程里，
停止就是 kill，不给工具任何反应时间（主进程里的函数本质上杀不掉：一个同步死循环会卡死整个事件循环）。

调用示例（都在同目录 load.ts 里）：
    const result = await spawn({ path, args, toolCallId }, { signal, onOutput })   // 执行一次；signal abort 就立刻 SIGKILL
    const meta = await read(path)          // 读元数据：Agent.Tool.load 首次并行读
    const meta = read(path, true)          // 同步读：getter 发现文件改过时用（getter 不能 await）

启动方式：用 process.execPath（当前运行时自己）而不是写死 'bun'——宿主用 Bun 跑就是 bun，用 Node 跑就是 node，子进程跟着走。
- 开发 / 直接跑源码：按 child.ts 的文件路径启动；
- 单文件 dist：scripts/build.ts 把 child.ts 连同 shape 打包成一段源码，通过 __AGENT_CORE_CHILD__ 常量内联进来，
  以 `<execPath> -` 启动、从 stdin 喂源码（不依赖任何包内文件路径）。

子进程一律用 node:child_process 起（Bun、Node 都认这套标准 API），stdio 里带 'ipc' 拿到进程间通道：
子进程 process.send 回结果、父进程 child.send 派活、child.on('message') 收结果，Bun 和 Node 上行为一致。

谁来杀：每次 spawn 自己听调用方给的 signal，abort 就杀掉自己的子进程——不需要任何"本实例的子进程集合"，
所以一个实例 stop 永远不会杀到别的实例的工具。本文件不 import child.ts 的任何值（只 import type），没有模块级可变状态。
*/

import { fileURLToPath } from 'node:url'
import { spawn as proc, spawnSync as procSync, type ChildProcess } from 'node:child_process'
import { setTimeout as sleep } from 'node:timers/promises'
import type { ChildRequest } from './child.ts'
import { tell } from '../utils/errors.ts'

// 读一个工具文件元数据的超时：顶层死循环的文件 3 秒后被杀掉，当成坏文件。
export const LOAD_TIMEOUT = 3000

// 元数据结果前的标记（和 child.ts 里的同名常量保持一致）。
const MARK = '\u0000agent-core-meta\u0000'

// 打包时由 scripts/build.ts 的 define 替换成 child 的完整源码；源码直接运行时它不存在。
declare const __AGENT_CORE_CHILD__: string | undefined

// 子进程回来的结果：成功时是 child 发回的内容；被杀 / 崩溃时 ok 为 false 并说明原因。
export type ChildResult =
    | { ok: true; meta?: any; output?: any; stop?: boolean }
    | { ok: false; error: string; killed?: boolean }

// 启动参数：命令、内联源码（单文件 dist 时从 stdin 喂给子进程）和环境变量。
// AGENT_CORE_CHILD 的值告诉 child：BUN_BE_BUN 是不是我们替它加的（是就别漏给工具起的孙进程）。
function command(extra: Record<string, string> = {}) {
    const inline = typeof __AGENT_CORE_CHILD__ === 'string' ? __AGENT_CORE_CHILD__ : null
    return {
        cmd: [process.execPath, inline ? '-' : fileURLToPath(new URL('./child.ts', import.meta.url))],
        inline,
        env: { ...process.env, AGENT_CORE_CHILD: process.env.BUN_BE_BUN === undefined ? 'added' : 'kept', BUN_BE_BUN: '1', ...extra },
    }
}

/*
spawn：启动一个 child 子进程执行一次工具，等它通过 IPC 回结果后立刻 kill 它并返回。
- 工具自己的 stdout / stderr 实时交给 onOutput（宿主显示工具进度；超时 / 取消时 tools/run 也靠它知道工具跑到了哪里）；
- signal abort（stop() 或超时）就 SIGKILL，返回 { ok: false, killed: true }；
- 别的原因死掉（崩溃、被系统 OOM 杀掉——同样是 SIGKILL，但不是我们杀的）返回 { ok: false, error: 退出原因 }，不算取消。
永远不抛错：工具的错都是结果，交给模型处理。
*/
export async function spawn(
    request: ChildRequest,
    options: { signal?: AbortSignal; onOutput?: (stream: 'stdout' | 'stderr', data: string) => unknown } = {},
): Promise<ChildResult> {
    const { signal, onOutput } = options
    if (signal?.aborted) return { ok: false, killed: true, error: '工具执行已取消' }
    let answer: ChildResult | null = null                                 // child 回的结果；收到后就不再关心进程怎么退出。
    const { cmd, inline, env } = command()
    let child: ChildProcess
    try {
        // stdio：[stdin, stdout, stderr, ipc]。stdin 一律走管道：内联源码时把源码写进去再 end，源码启动时子进程不读 stdin，留着无妨。
        child = proc(cmd[0], cmd.slice(1), { env, stdio: ['pipe', 'pipe', 'pipe', 'ipc'] })
    } catch (error) {
        return { ok: false, error: `无法启动工具子进程：${(error as Error)?.message ?? String(error)}` }
    }
    if (inline && child.stdin) { child.stdin.write(inline); child.stdin.end() }
    child.on('message', (message: any) => {
        if (message?.ready) return void child.send(request)                // 握手完成才派活，消息不会丢。
        answer = message as ChildResult
        child.kill('SIGKILL')                                              // 一个子进程只做一件事：拿到结果就收掉。
    })
    let killed = false
    const kill = () => { killed = true; child.kill('SIGKILL') }
    signal?.addEventListener('abort', kill, { once: true })
    // 两路输出各用一个解码器（共用会把被拆开的汉字拼到另一路上），读到就转发。
    const relay = async (stream: NodeJS.ReadableStream | null, name: 'stdout' | 'stderr') => {
        if (!stream) return
        const decoder = new TextDecoder()
        try { for await (const chunk of stream as AsyncIterable<Buffer>) void tell(data => onOutput?.(name, data), decoder.decode(chunk, { stream: true })) } // 回调出错不影响工具。
        catch { /* 进程被杀时管道会被重置，当成流结束 */ }
    }
    const reading = Promise.all([relay(child.stdout, 'stdout'), relay(child.stderr, 'stderr')])
    // 退出码 + 终止信号：node 的 close 事件一次给全（Bun 的 proc.exited / proc.signalCode 在这里对齐成同样的用法）。
    let signalCode: string | null = null
    const exited = new Promise<number>(resolve => child.on('close', (code, sig) => { signalCode = sig; resolve(code ?? 0) }))
    const code = await exited
    signal?.removeEventListener('abort', kill)
    await Promise.race([reading, sleep(50)])                               // 给输出一点时间读完；孙进程占着管道时不无限等。
    if (answer) return answer
    if (killed) return { ok: false, killed: true, error: '工具执行已取消' }
    const why = signalCode ? `被信号 ${signalCode} 终止${signalCode === 'SIGKILL' ? '（可能是内存不足被系统杀掉）' : ''}` : `退出码 ${code}`
    return { ok: false, error: `工具子进程异常退出（${why}）` }
}

/*
read：起一个子进程读工具文件的元数据 { name, description, parameters, timeout? }，超过 LOAD_TIMEOUT 就杀掉。
sync 为 true 时用 spawnSync 同步读（会阻塞事件循环：通常几十毫秒，顶层死循环的坏文件最多 LOAD_TIMEOUT）。
结果从 stdout 里最后一个 MARK 之后取：工具顶层随便打日志都不会弄坏它。永远不抛错。
元数据模式不需要 IPC（child 把结果写 stdout 就退出），所以 stdio 不带 'ipc'。
*/
export function read(path: string, sync: true): ChildResult
export function read(path: string, sync?: false): Promise<ChildResult>
export function read(path: string, sync = false): ChildResult | Promise<ChildResult> {
    const { cmd, inline, env } = command({ AGENT_CORE_META: path })
    const stdio: ['pipe', 'pipe', 'ignore'] = ['pipe', 'pipe', 'ignore']
    const parse = (stdout: string, timedOut: boolean): ChildResult => {
        const at = stdout.lastIndexOf(MARK)
        if (at >= 0) try { return JSON.parse(stdout.slice(at + MARK.length)) } catch { /* 标记后面被截断：按失败处理 */ }
        return { ok: false, error: timedOut ? `读取超时（${LOAD_TIMEOUT}ms，可能有顶层死循环）` : '子进程没有交回元数据' }
    }
    try {
        if (sync) {
            // 同步读：内联源码用 input 喂 stdin。超时被杀时 spawnSync 报 signal SIGKILL / error ETIMEDOUT。
            const done = procSync(cmd[0], cmd.slice(1), { env, stdio, timeout: LOAD_TIMEOUT, killSignal: 'SIGKILL', ...(inline ? { input: inline } : {}) })
            const timedOut = (done.error as NodeJS.ErrnoException | undefined)?.code === 'ETIMEDOUT' || done.signal === 'SIGKILL'
            return parse(done.stdout?.toString() ?? '', timedOut)
        }
        const child: ChildProcess = proc(cmd[0], cmd.slice(1), { env, stdio, timeout: LOAD_TIMEOUT, killSignal: 'SIGKILL' })
        if (inline && child.stdin) { child.stdin.write(inline); child.stdin.end() }
        const chunks: Buffer[] = []
        child.stdout?.on('data', (chunk: Buffer) => chunks.push(chunk))
        return new Promise<ChildResult>((resolve) => {
            child.on('close', (_code: number | null, signal: NodeJS.Signals | null) => resolve(parse(Buffer.concat(chunks).toString(), signal === 'SIGKILL')))
            child.on('error', (error: Error) => resolve({ ok: false, error: String(error?.message ?? error) }))
        })
    } catch (error) {
        const failed: ChildResult = { ok: false, error: `无法启动工具子进程：${(error as Error)?.message ?? String(error)}` }
        return sync ? failed : Promise.resolve(failed)
    }
}
