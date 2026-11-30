/*
load：Agent.Tool.load 的实现——把工具文件 / 目录路径变成工具对象，宿主放进 agent.tools 就能用。核心循环不认识文件路径；本文件只被 Agent.Tool 挂出去，loop 不导入它。

调用示例：
    const local = await Agent.Tool.load(['/plugins/a/', '/plugins/b/tool.ts'])
    agent.tools = [...local, weather]                                       // 和内存工具、宿主自己接的 MCP 工具混在一起
    agent.tools = agent.tools.filter(tool => !('path' in tool && String(tool.path).startsWith('/plugins/a/'))) // 关掉插件 a

规则：
- 路径可以是文件或目录；目录在调用这一刻展开成其中的 .ts / .js / .mjs 文件（不递归），按文件名排序；
  目录里后来新增的文件要再调一次 Agent.Tool.load；相对路径按当前工作目录解析；
- 一个文件一个工具对象，对象上多一个 path（文件的绝对路径），宿主据此映射回插件；
- 首次并行读全部元数据（每个文件一个子进程，tools/spawn.read，单个约 3 秒超时）；
- 热更新：name / description / parameters / timeout 是 getter，每次读都看一眼文件的修改时间（statSync，很便宜），
  变了就同步重读一次元数据。loop 每轮请求前都会读它们，所以改了文件下一轮就生效，核心不需要任何新概念；
  run 每次都起新子进程重新导入文件，代码改动同样立即生效；
- 坏文件（语法错误、契约不符、顶层死循环、路径不存在）不让 load 失败：对应对象的 getter 抛出说明原因的错误，
  loop 每轮发一次 warning 并跳过它（同一个错误只警告一次）；同一个 mtime 只读一次，不会每轮都白等 3 秒；文件修好了下一轮自动恢复；
- run(args, { signal, toolCallId, onOutput })：在子进程里执行，signal abort（stop() 或超时）就直接 SIGKILL；
  子进程的 stdout / stderr 实时交给 onOutput。失败（崩溃、run 抛错）就抛出说明原因的错误，由核心写成错误结果。
本文件只导入同目录 spawn；没有模块级可变状态（每个对象的缓存在它自己的闭包里）。
*/

import { readdirSync, statSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Tool } from '../types.ts'
import { read, spawn, type ChildResult } from './spawn.ts'

// Agent.Tool.load 产出的工具对象：多一个只读的 path。
export type FileTool = Tool & { readonly path: string }

/*
load：按文件头的规则返回工具对象，顺序与 paths（及目录展开后）的顺序一致。
*/
export async function load(paths: string[]): Promise<FileTool[]> {
    if (!Array.isArray(paths)) throw new TypeError('Agent.Tool.load needs an array of tool file / directory paths')
    const files: string[] = []
    for (const raw of paths) {
        const path = resolve(String(raw))
        let directory = false
        try { directory = statSync(path).isDirectory() } catch { /* 不存在：当成文件，getter 会说明；之后建出来也能自动生效 */ }
        if (!directory) { files.push(path); continue }
        for (const name of readdirSync(path).sort()) if (/\.(ts|js|mjs)$/.test(name) && !name.endsWith('.d.ts')) files.push(join(path, name))
    }
    // 每个文件的缓存：读的是哪个 mtime、读到了什么（元数据或错误）。-1 表示文件不存在。
    const mtime = (path: string) => { try { return statSync(path).mtimeMs } catch { return -1 } }
    const settle = (at: number, result?: ChildResult) => ({ at, result: result ?? { ok: false, error: '路径不存在' } as ChildResult })
    const first = await Promise.all(files.map(async path => { const at = mtime(path); return settle(at, at < 0 ? undefined : await read(path)) }))
    return files.map((path, index): FileTool => {
        let cache = first[index]!
        // 现读元数据：文件没变就用缓存，变了就同步重读；坏文件抛出说明原因的错误。
        const meta = () => {
            const at = mtime(path)
            if (at !== cache.at) cache = settle(at, at < 0 ? undefined : read(path, true))
            if (!cache.result.ok) throw new Error(`工具文件 ${path} 无法加载，已跳过：${cache.result.error}`)
            return cache.result.meta
        }
        return {
            path,
            get name() { return meta().name },
            get description() { return meta().description },
            get parameters() { return meta().parameters },
            get timeout() { return meta().timeout },
            async run(args, { signal, toolCallId, onOutput }) {
                const result = await spawn({ path, args, toolCallId }, { signal, onOutput })
                if (!result.ok) throw new Error(result.error)
                return { output: result.output, ...(result.stop ? { stop: true } : {}) }
            },
        }
    })
}
