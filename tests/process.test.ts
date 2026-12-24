/*
工具执行与子进程的测试：工具对象（内存工具）的执行、取消、超时；Agent.Tool.load 读工具文件、热更新、坏文件警告；
stop() 立即生效（子进程被杀、不配合的内存工具不等）、只停本实例；核心里已经没有 MCP。这些用例会真的起子进程，所以单独放一个文件。
*/

import { describe, test as nodeTest } from 'node:test'
import { utimesSync, writeFileSync, rmSync, readFileSync, existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import { Agent } from '../index.ts'
import type { Event, Message, Tool } from '../index.ts'
import { expect } from './expect.ts'
import { folder, script, tools, tool, toolNames } from './helpers.ts'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
// bun:test 风格的 test(name, fn, timeout) 映射到 node:test 的 options。
const test = (name: string, fn: () => any, timeout?: number) => nodeTest(name, timeout !== undefined ? { timeout } : {}, fn)

const results = (history: Message[]) => history.flatMap(message => message.role === 'tool' ? (message.content as any[]) : [])
const params = { type: 'object', properties: { x: { type: 'number' } } } as const

describe('工具对象', () => {
    test('内存工具：run 拿到 args 和 { signal, toolCallId, onOutput }；onOutput 变成 tool-output 事件；toModelOutput、截断照常', async () => {
        const seen: any[] = []
        const echo: Tool = {
            name: 'echo', description: '原样返回', parameters: params,
            run(args, context) { seen.push({ args, aborted: context.signal.aborted, id: context.toolCallId }); context.onOutput('stdout', '进行中'); return 'x'.repeat(50) },
        }
        const shout: Tool = { name: 'shout', description: '大写', parameters: params, run: () => 'hi', toModelOutput: ({ output }) => ({ type: 'text', value: String(output).toUpperCase() }) }
        const { model, calls } = script([{ calls: [{ name: 'echo', id: 'e', input: { x: 1 } }, { name: 'shout', id: 's' }] }, { text: '好' }])
        const agent = Agent.create({ model, tools: [echo, shout], request: { stream: false }, loop: { idleRounds: 1 }, maxToolOutput: 10 })
        const outputs: any[] = []
        await agent.send('hi', { onEvent: event => { if (event.type === 'tool-output') outputs.push(event) } })
        expect(toolNames(calls[0])).toEqual(['echo', 'shout'])
        expect(seen).toEqual([{ args: { x: 1 }, aborted: false, id: 'e' }])
        expect(outputs).toEqual([{ type: 'tool-output', toolCallId: 'e', stream: 'stdout', data: '进行中' }])
        const [first, second] = results(agent.history)
        expect(first.output.value).toContain('中间省略')
        expect(second.output).toEqual({ type: 'text', value: 'HI' })
    })

    test('不合格的工具对象和重名工具：跳过并只警告一次，其余照常；run 抛错写成错误结果', async () => {
        const good: Tool = { name: 'good', description: '好', parameters: params, run: () => { throw new Error('坏掉了') } }
        const { model, calls } = script([{ calls: [{ name: 'good' }] }, { calls: [{ name: 'good' }] }, { text: '好' }])
        const warnings: string[] = []
        const agent = Agent.create({ model, tools: [good, { ...good, run: () => 2 }, { name: 'bad', description: 'x', parameters: params } as any], request: { stream: false }, loop: { idleRounds: 1 } })
        await agent.send('hi', { onEvent: event => { if (event.type === 'warning') warnings.push(event.message) } })
        expect(toolNames(calls[0])).toEqual(['good'])
        expect(warnings).toHaveLength(2)
        expect(warnings.join('\n')).toContain('重复')
        expect(warnings.join('\n')).toContain('run 必须是函数')
        expect(results(agent.history)[0].output).toEqual({ type: 'error-text', value: '坏掉了' })
    })

    test('内存工具超时：signal 被 abort，写超时结果并带上已产出的输出，不等工具', async () => {
        let aborted = false
        const slow: Tool = { name: 'slow', description: '慢', parameters: params, timeout: 200, async run(_args, { signal, onOutput }) { onOutput('stdout', '做了一半'); signal.addEventListener('abort', () => { aborted = true }); await sleep(3000); return '晚了' } }
        const { model } = script([{ calls: [{ name: 'slow' }] }, { text: '好' }])
        const agent = Agent.create({ model, tools: [slow], request: { stream: false }, loop: { idleRounds: 1 } })
        const started = Date.now()
        await agent.send('hi')
        expect(Date.now() - started).toBeLessThan(1500)
        expect(aborted).toBe(true)
        const [result] = results(agent.history)
        expect(result.output.value).toContain('做了一半')
        expect(result.output.value).toContain('工具执行超时（200ms）')
    })

    test('核心里没有 MCP：agent 上没有 MCP 入口，包里也不再依赖 @ai-sdk/mcp', async () => {
        const agent = Agent.create({ model: script([{ text: '好' }]).model })
        expect('MCP' in agent).toBe(false)
        const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
        expect(JSON.stringify(pkg)).not.toContain('@ai-sdk/mcp')
        expect(existsSync(join(root, 'src', 'tools', 'mcp.ts'))).toBe(false)
    })
})

describe('stop()', () => {
    test('立即杀掉同步死循环的工具文件子进程，补一条已取消结果，send 以 kind aborted 拒绝', async () => {
        const dir = await tools({ 'spin.ts': tool('spin', 'while (true) {}') })
        const { model } = script([{ calls: [{ name: 'spin', id: 'spin1' }] }, { text: '不该走到这里' }])
        const agent: Agent = Agent.create({ model, tools: dir, request: { stream: false } })
        let stopped = 0
        let confirmed: Promise<unknown> = Promise.resolve()
        const running = agent.send('hi', { onEvent: event => { if (event.type === 'tool-approve') setTimeout(() => { stopped = Date.now(); confirmed = agent.stop() }, 300) } })
        const failure = await running.catch(e => e)
        expect(failure.kind).toBe('aborted')
        expect(Date.now() - stopped).toBeLessThan(1000)                   // 不等工具反应
        expect(await confirmed).toEqual({ stopped: true, wasRunning: true }) // 循环收尾、history 补完后才兑现
        expect(await agent.stop()).toEqual({ stopped: true, wasRunning: false })
        const [result] = results(agent.history)
        expect(result).toMatchObject({ toolCallId: 'spin1', output: { type: 'error-text', value: '工具执行已取消' } })
    })

    test('不理会 signal 的内存工具：stop() 立刻生效，晚到的结果和输出直接丢掉', async () => {
        let finished = false
        let late: (() => void) | undefined
        const stubborn: Tool = {
            name: 'stubborn', description: '不理取消', parameters: params,
            async run(_args, { onOutput }) { await new Promise<void>(resolve => { late = resolve }); finished = true; onOutput('stdout', '晚到的输出'); return '晚到的结果' },
        }
        const { model } = script([{ calls: [{ name: 'stubborn', id: 'st' }] }, { text: '不该走到这里' }])
        const agent: Agent = Agent.create({ model, tools: [stubborn], request: { stream: false } })
        const events: string[] = []
        const running = agent.send('hi', { onEvent: event => { events.push(event.type); if (event.type === 'tool-approve') setTimeout(() => void agent.stop(), 100) } }).catch(e => e)
        const started = Date.now()
        expect((await running).kind).toBe('aborted')
        expect(Date.now() - started).toBeLessThan(1000)
        expect(finished).toBe(false)                                       // 工具还挂着，核心没有等它
        const length = agent.history.length
        late!()
        await sleep(50)
        expect(finished).toBe(true)
        expect(agent.history.length).toBe(length)                          // 晚到的结果不进 history
        expect(events).not.toContain('tool-output')
        expect(results(agent.history)[0]).toMatchObject({ toolCallId: 'st', output: { type: 'error-text', value: '工具执行已取消' } })
    })

    test('配合的内存工具：stop() 时 signal 被 abort', async () => {
        let aborted = false
        const polite: Tool = { name: 'polite', description: '听取消', parameters: params, run: (_args, { signal }) => new Promise(resolve => signal.addEventListener('abort', () => { aborted = true; resolve('停了') })) }
        const { model } = script([{ calls: [{ name: 'polite' }] }, { text: '不该走到这里' }])
        const agent: Agent = Agent.create({ model, tools: [polite], request: { stream: false } })
        const running = agent.send('hi', { onEvent: event => { if (event.type === 'tool-approve') setTimeout(() => void agent.stop(), 50) } }).catch(e => e)
        expect((await running).kind).toBe('aborted')
        expect(aborted).toBe(true)
        expect(results(agent.history)[0].output.value).toBe('工具执行已取消')
    })

    test('只停本实例：另一台实例的同一个工具文件照常跑完', async () => {
        const dir = await tools({ 'nap.ts': tool('nap', 'await new Promise(r => setTimeout(r, 800)); return "睡醒了"') })
        const a = script([{ calls: [{ name: 'nap' }] }, { text: 'A' }])
        const b = script([{ calls: [{ name: 'nap' }] }, { text: 'B' }])
        const agentA: Agent = Agent.create({ model: a.model, tools: dir, request: { stream: false }, loop: { idleRounds: 1 } })
        const agentB: Agent = Agent.create({ model: b.model, tools: dir, request: { stream: false }, loop: { idleRounds: 1 } })
        const runA = agentA.send('hi', { onEvent: event => { if (event.type === 'tool-approve') setTimeout(() => void agentA.stop(), 200) } }).catch(e => e)
        const answerB = await agentB.send('hi')
        expect((await runA).kind).toBe('aborted')
        expect(answerB.text).toBe('B')
        expect(results(agentB.history)[0].output.value).toBe('睡醒了')
    })
})

describe('Agent.Tool.load', () => {
    test('目录展开成工具对象，带 path；坏文件（语法错误、契约不符、顶层死循环、路径不存在）不让 load 失败，每轮跳过并只警告一次', async () => {
        const dir = folder({
            'good.ts': tool('good', 'return "好"'),
            'syntax.ts': 'export default { name: ',
            'norun.ts': "export default { name: 'norun', description: 'x', parameters: { type: 'object' } }",
            'spin.ts': "while (true) {}\nexport default {}",
        })
        const loaded = await Agent.Tool.load([dir, join(dir, 'missing.ts')])
        expect(loaded.map(one => one.path.split(/[\\/]/).pop())).toEqual(['good.ts', 'norun.ts', 'spin.ts', 'syntax.ts', 'missing.ts'])
        const { model, calls } = script([{ calls: [{ name: 'good' }] }, { text: '好' }])
        const warnings: string[] = []
        const agent = Agent.create({ model, tools: loaded, request: { stream: false }, loop: { idleRounds: 1 } })
        await agent.send('hi', { onEvent: event => { if (event.type === 'warning') warnings.push(event.message) } })
        expect(toolNames(calls[0])).toEqual(['good'])
        expect(warnings).toHaveLength(4)                                   // 两轮请求，同一个坏文件只警告一次
        for (const name of ['norun.ts', 'spin.ts', 'syntax.ts', 'missing.ts']) expect(warnings.some(text => text.includes(name))).toBe(true)
        expect(warnings.find(text => text.includes('spin.ts'))).toContain('超时')
        expect(results(agent.history)[0].output.value).toBe('好')
    }, 15000)

    test('热更新：改了文件，下一轮请求就用新的名字、描述、参数和代码；改坏了跳过并警告，修好了自动恢复', async () => {
        const dir = folder({ 'a.ts': tool('a', 'return "旧"') })
        const file = join(dir, 'a.ts')
        const [loaded] = await Agent.Tool.load([file])
        let tick = Date.now() / 1000
        const rewrite = (source: string) => { writeFileSync(file, source); tick += 10; utimesSync(file, tick, tick) } // 保证 mtime 一定变
        const { model, calls } = script([{ calls: [{ name: 'a' }] }, { calls: [{ name: 'b' }] }, { text: '好' }])
        const warnings: string[] = []
        const onEvent = (event: Event) => {
            if (event.type === 'warning') warnings.push(event.message)
            if (event.type === 'step' && event.step === 1) rewrite(tool('b', 'return "新"'))   // 第一轮结束时改文件
        }
        const agent = Agent.create({ model, tools: [loaded!], request: { stream: false }, loop: { idleRounds: 1 } })
        await agent.send('1', { onEvent })
        expect(toolNames(calls[0])).toEqual(['a'])
        expect(toolNames(calls[1])).toEqual(['b'])                         // 下一轮就是新名字
        expect(calls[1].tools[0].description).toBe('b tool')
        expect(results(agent.history).map(part => part.output.value)).toEqual(['旧', '新']) // 代码也是新的
        expect(loaded!.name).toBe('b')
        rewrite('export default { name: ')
        await agent.send('2', { onEvent })
        expect(toolNames(calls.at(-1))).toEqual([])                        // 改坏了：跳过
        expect(warnings).toHaveLength(1)
        rewrite(tool('c', 'return "修好了"'))
        expect(loaded!.name).toBe('c')
        rmSync(dir, { recursive: true, force: true })
        expect(() => loaded!.name).toThrow('路径不存在')
    }, 15000)
})

describe('工具子进程细节', () => {
    test('超时：错误里带上已经输出的部分；yield 实时转给宿主；被 SIGKILL 与被取消分得开；BUN_BE_BUN 不漏给工具；工具文件也拿到 context', async () => {
        const dir = await tools({
            'slow.ts': tool('slow', "console.log('已完成一半'); await new Promise(r => setTimeout(r, 5000))", 'timeout: 500,'),
            'steps.ts': "export default { name: 'steps', description: 'x', parameters: { type: 'object' }, async *run() { yield '第一步'; await new Promise(r => setTimeout(r, 300)); yield '第二步' } }\n",
            'oom.ts': tool('oom', "process.kill(process.pid, 'SIGKILL')"),
            'env.ts': tool('env', "return [process.env.BUN_BE_BUN ?? 'none', process.env.AGENT_CORE_CHILD ?? 'none', process.env.AGENT_CORE_META ?? 'none'].join(',')"),
            'ctx.ts': "export default { name: 'ctx', description: 'x', parameters: { type: 'object' }, run(_args, { toolCallId, signal, onOutput }) { onOutput('stderr', '进度'); return toolCallId + ':' + signal.aborted } }\n",
        })
        const { model } = script([{ calls: [{ name: 'slow', id: 's' }, { name: 'steps', id: 'g' }, { name: 'oom', id: 'o' }, { name: 'env', id: 'e' }, { name: 'ctx', id: 'c' }] }, { text: '好' }])
        const agent = Agent.create({ model, tools: dir, request: { stream: false }, loop: { idleRounds: 1 } })
        const outputs: { toolCallId: string; stream: string; data: string; at: number }[] = []
        const started = Date.now()
        await agent.send('hi', { onEvent: event => { if (event.type === 'tool-output') { const { type: _type, ...output } = event; outputs.push({ ...output, at: Date.now() - started }) } } })
        const [slow, steps, oom, env, ctx] = results(agent.history)
        expect(slow.output.value).toContain('工具执行超时')
        expect(slow.output.value).toContain('已完成一半')
        const first = outputs.find(output => output.toolCallId === 'g' && output.data.includes('第一步'))!
        const second = outputs.find(output => output.toolCallId === 'g' && output.data.includes('第二步'))!
        expect(second.at - first.at).toBeGreaterThan(200)                  // 第一步没等到工具结束才出现
        expect(steps.output.type).not.toBe('error-text')
        expect(oom.output.value).toContain(process.platform === 'win32' ? '异常退出' : 'SIGKILL') // Windows 没有信号：自杀表现为退出码 1
        expect(oom.output.value).not.toContain('已取消')
        if (process.env.BUN_BE_BUN === undefined) expect(env.output.value).toBe('none,none,none')
        expect(ctx.output.value).toBe('c:false')
        expect(outputs.some(output => output.toolCallId === 'c' && output.stream === 'stderr' && output.data.includes('进度'))).toBe(true)
    }, 15000)
})

describe('请求体', () => {
    test('chat：prompt_cache_key 由 providerOptions 发出；includeUsage: false 时流式请求不带 stream_options', async () => {
        const bodies: any[] = []
        const fake = createServer(async (req, res) => {
            const chunks: Buffer[] = []
            for await (const c of req) chunks.push(c)
            bodies.push(JSON.parse(Buffer.concat(chunks).toString() || 'null'))
            const chunk = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: '1', object: 'chat.completion.chunk', created: 0, model: 'm', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
            res.setHeader('content-type', 'text/event-stream')
            res.end(chunk({ role: 'assistant', content: '好' }) + chunk({}, 'stop') + 'data: [DONE]\n\n')
        })
        await new Promise<void>(resolve => fake.listen(0, resolve))
        try {
            const baseURL = `http://localhost:${(fake.address() as any).port}/v1`
            const messages = [{ role: 'user' as const, content: 'hi' }]
            expect((await Agent.LLM.ask({ model: 'm', baseURL, apiKey: 'k', system: '系统', messages })).text).toBe('好')
            await Agent.LLM.ask({ model: 'm', baseURL, apiKey: 'k', system: '系统', messages, includeUsage: false })
            expect(bodies[0].prompt_cache_key).toBe(`agent:${baseURL}:m:${createHash('sha256').update('系统').digest('hex').slice(0, 16)}`)
            expect(bodies[0].stream_options).toEqual({ include_usage: true })
            expect(bodies[1].stream_options).toBeUndefined()
        } finally { fake.closeAllConnections(); fake.close() }
    })
})
