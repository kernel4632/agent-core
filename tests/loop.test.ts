/*
主循环的端到端测试：宿主可改的状态下一轮生效、三种结束原因、并行工具按调用顺序写回、deny / inject、
流式片段、上下文超长重发、自动 / 手动压缩、比例按模型名记账、文字工具开关。全部用假模型，没有网络。
*/

import { describe, test } from 'node:test'
import { createServer } from 'node:http'
import { setTimeout as sleep } from 'node:timers/promises'
import { APICallError } from 'ai'
import { Agent } from '../index.ts'
import type { Message, Tool } from '../index.ts'
import { MockLanguageModelV4 } from 'ai/test'
import { expect } from './expect.ts'
import { script, tools, tool, toolNames } from './helpers.ts'
import { define } from '../src/tools/shape.ts'
import { z } from 'zod'

// history 里所有工具结果，按出现顺序。
const results = (history: Message[]) => history.flatMap(message => message.role === 'tool' ? (message.content as any[]) : [])

describe('结束原因', () => {
    test('没有工具时也照常走：连续不调工具到上限才结束', async () => {
        const { model, calls } = script([{ text: '你好' }])
        const answer = await Agent.create({ model, request: { stream: false } }).send('hi')
        expect(answer.reason).toBe('no-tool')
        expect(answer.text).toBe('你好')
        expect(calls.length).toBe(1)
    })

    test('连续 idleRounds 轮不调工具：第一次没调就挂临时提醒（不进 history），第 N 轮结束为 no-tool', async () => {
        const dir = await tools({ 'a.ts': tool('a', 'return 1') })
        const { model, calls } = script([{ text: '一' }, { text: '二' }, { text: '三' }])
        const agent = Agent.create({ model, tools: dir, request: { stream: false }, loop: { idleRounds: 3, idleReminder: '请用工具' } })
        const answer = await agent.send('hi')
        expect(answer.reason).toBe('no-tool')
        expect(calls.length).toBe(3)
        expect(JSON.stringify(calls[1].prompt)).toContain('请用工具')        // 第一次没调工具之后，下一次请求带着提醒
        expect(JSON.stringify(calls[2].prompt)).toContain('请用工具')
        expect(JSON.stringify(agent.history)).not.toContain('请用工具')    // 提醒从不写进 history
    })

    test('loop.isAnswerToolSplit 打开时：第一次没调工具不提醒，第二次之后才提醒', async () => {
        const dir = await tools({ 'a.ts': tool('a', 'return 1') })
        const { model, calls } = script([{ text: '一' }, { text: '二' }, { text: '三' }])
        const agent = Agent.create({ model, tools: dir, request: { stream: false }, loop: { idleRounds: 3, idleReminder: '请用工具', isAnswerToolSplit: true } })
        const answer = await agent.send('hi')
        expect(answer.reason).toBe('no-tool')
        expect(calls.length).toBe(3)
        expect(JSON.stringify(calls[1].prompt)).not.toContain('请用工具')
        expect(JSON.stringify(calls[2].prompt)).toContain('请用工具')
    })

    test('工具返回 { stop: true } 时结束为 tool-stop', async () => {
        const dir = await tools({ 'end.ts': tool('end', "return { output: '完成', stop: true }") })
        const { model } = script([{ calls: [{ name: 'end' }] }, { text: '不该走到这里' }])
        const agent = Agent.create({ model, tools: dir, request: { stream: false } })
        expect((await agent.send('hi')).reason).toBe('tool-stop')
        expect(results(agent.history)[0].output).toEqual({ type: 'text', value: '完成' })
    })
})

describe('宿主改状态，下一轮生效', () => {
    test('运行中整份替换 agent.tools：下一次请求的工具表立即变化', async () => {
        const one = await tools({ 'a.ts': tool('a', 'return 1') })
        const two = await tools({ 'b.ts': tool('b', 'return 2') })
        const { model, calls } = script([{ calls: [{ name: 'a' }] }, { calls: [{ name: 'b' }] }, { text: '好了' }])
        const agent: Agent = Agent.create({ model, tools: one, request: { stream: false }, loop: { idleRounds: 1 } })
        await agent.send('hi', { onEvent: event => { if (event.type === 'step' && event.step === 1) agent.tools = two } }) // 关掉插件 one，打开插件 two
        expect(toolNames(calls[0])).toEqual(['a'])
        expect(toolNames(calls[1])).toEqual(['b'])
        expect(results(agent.history).map(part => part.output.value)).toEqual([1, 2])
    })

    test('运行中换模型、改 system、往 history 里加消息：下一轮请求就用新值', async () => {
        const dir = await tools({ 'a.ts': tool('a', 'return 1') })
        const first = script([{ calls: [{ name: 'a' }] }])
        const second = script([{ text: '换过了' }])
        const agent: Agent = Agent.create({ model: first.model, tools: dir, request: { stream: false }, system: '旧提示' })
        const answer = await agent.send('hi', {
            onEvent: event => {
                if (event.type !== 'step') return
                agent.config = { ...agent.config, model: second.model, system: '新提示' }
                agent.history.push({ id: 'host', role: 'user', content: '宿主补充的一句' })
            },
        })
        expect(answer.text).toBe('换过了')
        expect(first.calls.length).toBe(1)
        const prompt = JSON.stringify(second.calls[0].prompt)
        expect(prompt).toContain('新提示')
        expect(prompt).toContain('宿主补充的一句')
    })

    test('重试边界也现拼配置：重试期间换模型、改 system、换工具表，下一笔重试就用新值；这一轮的注入不变', async () => {
        const fail = () => { throw new APICallError({ message: '忙', url: 'http://x', requestBodyValues: {}, statusCode: 503, responseBody: '忙' }) }
        const first = script([fail])
        const second = script([{ text: '换过了' }])
        const oldTool: Tool = { name: 'old_tool', description: '旧', parameters: { type: 'object', properties: {} }, run: () => 1 }
        const newTool: Tool = { name: 'new_tool', description: '新', parameters: { type: 'object', properties: {} }, run: () => 2 }
        const agent: Agent = Agent.create({ model: first.model, tools: [oldTool], request: { stream: false }, system: '旧提示', retry: { baseDelay: 0 }, loop: { idleRounds: 1 } })
        const answer = await agent.send('hi', {
            onEvent: event => {
                if (event.type === 'before-ask') event.inject('注入的一句')
                if (event.type === 'request-error' && event.retry) {                      // 退避期间宿主换掉模型、system、工具表
                    agent.config = { ...agent.config, model: second.model, system: '新提示' }
                    agent.tools = [newTool]
                }
            },
        })
        expect(answer.text).toBe('换过了')
        expect(first.calls).toHaveLength(1)
        expect(second.calls).toHaveLength(1)                                              // 第二笔重试发给了新模型
        const before = JSON.stringify(first.calls[0].prompt), after = JSON.stringify(second.calls[0].prompt)
        expect(before).toContain('旧提示')
        expect(after).toContain('新提示')                                                  // system 重拼了
        expect(toolNames(first.calls[0])).toEqual(['old_tool'])
        expect(toolNames(second.calls[0])).toEqual(['new_tool'])                           // 工具表重拼了
        expect(after).toContain('注入的一句')                                              // 这一轮的注入照旧带着
    })

    // 带一张图的工具结果（内存里原样的 v7 content 形状，没有任何 JSON 往返）。
    const BASE64 = 'R0lGODlhAQABAIAAAAUEBAAAACwAAAAAAQABAAACAkQBADs='.repeat(10)
    const withImage = (): Message[] => [
        { id: 'u', role: 'user', content: '看图' },
        { id: 'a', role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 't', input: {} }] },
        { id: 't', role: 'tool', content: [{ type: 'tool-result', toolCallId: 'c1', toolName: 't', output: { type: 'content', value: [{ type: 'text', text: 'view_image' }, { type: 'file', mediaType: 'image/gif', data: { type: 'data', data: BASE64 } }] } }] },
    ]
    const fail = () => { throw new APICallError({ message: '忙', url: 'http://x', requestBodyValues: {}, statusCode: 503, responseBody: '忙' }) }

    test('一轮里换到不收图的模型（重试之间）：消息按新配置重拼，图换成占位，base64 不出站（#39）', async () => {
        const first = script([fail], 'gemini'), second = script([{ text: '好' }], 'glm')
        const agent: Agent = Agent.create({ model: first.model, request: { stream: false }, media: { image: true }, retry: { baseDelay: 0 }, loop: { idleRounds: 1 }, history: withImage() })
        await agent.send('继续', { onEvent: event => { if (event.type === 'request-error' && event.retry) agent.config = { ...agent.config, model: second.model, media: { image: false } } } })
        expect(JSON.stringify(first.calls[0].prompt)).toContain(BASE64)                   // 对照：旧模型开着图，原件照发
        const sent = JSON.stringify(second.calls[0].prompt)
        expect(sent).not.toContain(BASE64)
        expect(sent).toContain('未发送：当前模型未开启图片输入')
    })

    test('before-ask 里换模型和媒体开关：这一笔请求也按新配置拼（#39）', async () => {
        const first = script([{ text: '旧' }], 'gemini'), second = script([{ text: '好' }], 'glm')
        const agent: Agent = Agent.create({ model: first.model, request: { stream: false }, media: { image: true }, loop: { idleRounds: 1 }, history: withImage() })
        await agent.send('继续', { onEvent: event => { if (event.type === 'before-ask') agent.config = { ...agent.config, model: second.model, media: { image: false } } } })
        expect(first.calls).toHaveLength(0)
        expect(JSON.stringify(second.calls[0].prompt)).not.toContain(BASE64)
    })

    test('压缩请求重试之间换到不收图的模型：压缩素材（用户消息里的图）也按新配置重拼（#39）', async () => {
        const first = script([fail], 'gemini'), second = script([{ text: '总结' }], 'glm')
        const history: Message[] = [{ id: 'u', role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'file', mediaType: 'image/gif', data: { type: 'data', data: BASE64 } }] }, { id: 'a', role: 'assistant', content: '看到了' }]
        const agent: Agent = Agent.create({ model: first.model, request: { stream: false }, media: { image: true }, retry: { baseDelay: 0 }, history })
        await agent.compact({ onEvent: event => { if (event.type === 'request-error' && event.retry) agent.config = { ...agent.config, model: second.model, media: { image: false } } } })
        expect(JSON.stringify(first.calls[0].prompt)).toContain(BASE64)
        expect(JSON.stringify(second.calls[0].prompt)).not.toContain(BASE64)
    })
})

describe('工具执行', () => {
    test('zod parameters 的工具：发给模型的是转好的 JSON Schema，run 收到调用参数（#55）', async () => {
        const { model, calls } = script([{ calls: [{ name: 'search', input: { q: '你好' } }] }, { text: '完' }])
        const search = define({ name: 'search', description: '搜索', parameters: z.object({ q: z.string() }), run: async (args) => `结果:${args.q}` })
        const agent = Agent.create({ model, tools: [search], request: { stream: false }, loop: { idleRounds: 1 } })
        const answer = await agent.send('查一下')
        expect(answer.text).toBe('完')
        const sent = JSON.stringify(calls[0].tools)
        expect(sent).toContain('"type":"object"')                          // 发给模型的是转好的 draft-7 JSON Schema
        expect(sent).toContain('"q"')
        expect(sent).not.toContain('_zod')                                  // 没有 zod 内部结构混进请求
        expect(results(agent.history)[0].output).toMatchObject({ type: 'text', value: '结果:你好' })
    })

    test('一轮多个调用全部并行，结果按调用顺序写回', async () => {
        const dir = await tools({ 'slow.ts': tool('slow', 'await new Promise(r => setTimeout(r, 400)); return "慢"'), 'fast.ts': tool('fast', 'return "快"') })
        const { model } = script([{ calls: [{ name: 'slow', id: 's' }, { name: 'fast', id: 'f' }, { name: 'slow', id: 's2' }] }, { text: '完' }])
        const agent = Agent.create({ model, tools: dir, request: { stream: false }, loop: { idleRounds: 1 } })
        const started = Date.now()
        await agent.send('hi')
        expect(Date.now() - started).toBeLessThan(1500)                   // 两个 400ms 的调用是并行的
        expect(results(agent.history).map(part => part.toolCallId)).toEqual(['s', 'f', 's2'])
    })

    test('并发工具：每个工具一完成就发 tool-result，不等最慢的；history 仍按调用顺序写，tool-result 不重复', async () => {
        const dir = await tools({ 'slow.ts': tool('slow', 'await new Promise(r => setTimeout(r, 400)); return "慢"'), 'fast.ts': tool('fast', 'return "快"') })
        const { model } = script([{ calls: [{ name: 'slow', id: 's' }, { name: 'fast', id: 'f' }] }, { text: '完' }])
        const agent = Agent.create({ model, tools: dir, request: { stream: false }, loop: { idleRounds: 1 } })
        const seen: string[] = []
        await agent.send('hi', { onEvent: event => { if (event.type === 'tool-result') seen.push(`result:${event.result.toolCallId}`); if (event.type === 'message' && event.message.role === 'tool') seen.push(`message:${(event.message.content as any[])[0].toolCallId}`) } })
        expect(seen).toEqual(['result:f', 'result:s', 'message:s', 'message:f'])
        expect(results(agent.history).map(part => part.toolCallId)).toEqual(['s', 'f'])
    })

    test('parallelTools: false 按调用顺序逐个「审一个、跑一个」，前一个跑完才审下一个', async () => {
        const dir = await tools({ 'slow.ts': tool('slow', 'await new Promise(r => setTimeout(r, 150)); return "慢"'), 'fast.ts': tool('fast', 'return "快"') })
        const { model } = script([{ calls: [{ name: 'slow', id: 's' }, { name: 'fast', id: 'f' }] }, { text: '完' }])
        const agent = Agent.create({ model, tools: dir, request: { stream: false }, parallelTools: false, loop: { idleRounds: 1 } })
        const order: string[] = []
        await agent.send('hi', { onEvent: event => {
            if (event.type === 'tool-approve') order.push(`approve:${event.toolCallId}`)
            if (event.type === 'tool-run') order.push(`run:${event.toolCallId}`)
            if (event.type === 'tool-result') order.push(`result:${event.result.toolCallId}`)
        } })
        expect(order).toEqual(['approve:s', 'run:s', 'result:s', 'approve:f', 'run:f', 'result:f'])
        expect(results(agent.history).map(part => part.toolCallId)).toEqual(['s', 'f'])
    })

    test('parallelTools: false 时：前面被拒不影响后面照常执行；中途 stop() 不再审批和启动后续工具，已拒绝的保持拒绝', async () => {
        const ran: string[] = []
        const a = { name: 'a', description: 'a', parameters: { type: 'object' as const, properties: {} }, run: () => { ran.push('a'); return 'A' } }
        const b = { name: 'b', description: 'b', parameters: { type: 'object' as const, properties: {} }, run: async () => { ran.push('b'); await sleep(500); return 'B' } }
        const c = { name: 'c', description: 'c', parameters: { type: 'object' as const, properties: {} }, run: () => { ran.push('c'); return 'C' } }
        const { model } = script([{ calls: [{ name: 'a', id: 'a1' }, { name: 'b', id: 'b1' }, { name: 'c', id: 'c1' }] }])
        const agent = Agent.create({ model, tools: [a, b, c], request: { stream: false }, parallelTools: false, loop: { idleRounds: 1 } })
        const approved: string[] = []
        const running = agent.send('hi', { onEvent: event => {
            if (event.type === 'tool-approve') {
                approved.push(event.toolCallId)
                if (event.toolCallId === 'a1') event.deny('不要A')
            }
            if (event.type === 'tool-run' && event.toolCallId === 'b1') setTimeout(() => void agent.stop(), 40)
        } })
        await expect(running).rejects.toMatchObject({ kind: 'aborted' })
        expect(approved).toEqual(['a1', 'b1'])
        expect(ran).toEqual(['b'])
        const got = results(agent.history)
        expect(got.map(part => part.toolCallId)).toEqual(['a1', 'b1', 'c1'])
        expect(got[0].output).toEqual({ type: 'execution-denied', reason: '不要A' })
        expect(got[1].output).toEqual({ type: 'error-text', value: '工具执行已取消' })
        expect(got[2].output).toEqual({ type: 'error-text', value: '工具执行已取消' })
    })

    test('agent.config.parallelTools 改了下一轮立即生效', async () => {
        const dir = await tools({ 'slow.ts': tool('slow', 'await new Promise(r => setTimeout(r, 150)); return "慢"'), 'fast.ts': tool('fast', 'return "快"') })
        const { model } = script([
            { calls: [{ name: 'slow', id: 's1' }, { name: 'fast', id: 'f1' }] },
            { calls: [{ name: 'slow', id: 's2' }, { name: 'fast', id: 'f2' }] },
            { text: '完' },
        ])
        const agent = Agent.create({ model, tools: dir, request: { stream: false }, parallelTools: false, loop: { idleRounds: 1 } })
        const seen: string[] = []
        await agent.send('hi', { onEvent: event => {
            if (event.type === 'tool-result') seen.push(event.result.toolCallId)
            if (event.type === 'step' && event.step === 1) agent.config.parallelTools = true
        } })
        expect(seen).toEqual(['s1', 'f1', 'f2', 's2'])
    })

    test('tool-call.deny 写拒绝结果（可带原因），不调用则放行，工具不执行', async () => {
        const dir = await tools({ 'a.ts': tool('a', 'return 1') })
        const { model } = script([{ calls: [{ name: 'a' }] }, { text: '好' }])
        const agent = Agent.create({ model, tools: dir, request: { stream: false }, loop: { idleRounds: 1 } })
        await agent.send('hi', { onEvent: event => { if (event.type === 'tool-approve') event.deny('今天不行') } })
        expect(results(agent.history)[0].output).toEqual({ type: 'execution-denied', reason: '今天不行' })
    })

    test('模型调用不存在的工具：写 error 结果交给模型', async () => {
        const { model } = script([{ calls: [{ name: 'ghost' }] }, { text: '好' }])
        const dir = await tools({ 'a.ts': tool('a', 'return 1') })
        const agent = Agent.create({ model, tools: dir, request: { stream: false }, loop: { idleRounds: 1 } })
        await agent.send('hi')
        expect(results(agent.history)[0].output.type).toBe('error-text')
    })

    test('流式：工具调用边写边冒出来，各事件按真实顺序各发一次，返回值与事件一致', async () => {
        const dir = await tools({ 'a.ts': tool('a', 'return 1') })
        const { model } = script([{ calls: [{ name: 'a', id: 'c1', input: { x: 1 } }] }, { text: '好的' }])
        const types: string[] = []
        const events: any[] = []
        let text = ''
        const answer = await Agent.create({ model, tools: dir, loop: { idleRounds: 1 } }).send('hi', { onEvent: event => { types.push(event.type); events.push(event); if (event.type === 'text-delta') text += event.text } })
        const first = types.slice(0, types.indexOf('step') + 1)
        // 流式片段和 tool-call 都在请求进行中冒出（request-end 之前）；assistant 写入后发 tool-approve（带 deny），不拒绝就执行
        expect(first).toEqual(['message', 'before-ask', 'request-start', 'tool-input-start', 'tool-input-delta', 'tool-input-delta', 'tool-input-end', 'tool-call', 'request-end', 'message', 'tool-approve', 'tool-run', 'tool-result', 'message', 'step'])
        expect(events.filter(event => event.type === 'tool-input-delta').map(event => event.delta).join('')).toBe('{"x":1}')
        const input = events.find(event => event.type === 'tool-input-start')
        expect(events.find(event => event.type === 'tool-input-end').end).toBeGreaterThanOrEqual(input.start)
        expect(events.find(event => event.type === 'request-end').request.first).toBe(input.start - events.find(event => event.type === 'request-start').start)
        expect(events.find(event => event.type === 'tool-call').call).toEqual({ toolCallId: 'c1', toolName: 'a', input: { x: 1 } })
        expect(events.find(event => event.type === 'tool-approve')).toMatchObject({ type: 'tool-approve', toolCallId: 'c1', toolName: 'a' })
        expect(types.filter(type => type === 'request-start')).toHaveLength(2)
        expect(types.filter(type => type === 'request-end')).toHaveLength(2)
        expect(types.at(-1)).toBe('step')
        expect(text).toBe(answer.text)
    })

    test('非流式：tool-call 在 request-end 之前发出，tool-approve 在 assistant 写入后发出；deny 在 tool-approve 上；无效调用没有 tool-approve', async () => {
        const dir = await tools({ 'a.ts': tool('a', 'return 1') })
        const { model } = script([{ calls: [{ name: 'a', id: 'ok' }, { name: 'a', id: 'no' }, { name: 'ghost', id: 'bad' }] }, { text: '好' }])
        const types: string[] = []
        const events: any[] = []
        const agent = Agent.create({ model, tools: dir, request: { stream: false }, loop: { idleRounds: 1 } })
        await agent.send('hi', { onEvent: event => { events.push(event); types.push(event.type); if (event.type === 'tool-approve' && event.toolCallId !== 'ok') event.deny() } })
        // 执行时间：只有真正执行过的 ok 带 start / end，事件和 history 一致；拒绝的 no、无效的 bad 没有。
        const parts = agent.history.filter(message => message.role === 'tool').map(message => (message.content as any[])[0])
        const ran = events.find(event => event.type === 'tool-result' && event.result.toolCallId === 'ok').result
        expect(ran.end).toBeGreaterThanOrEqual(ran.start)
        expect(parts.map(part => [part.toolCallId, part.start, part.end])).toEqual([['ok', ran.start, ran.end], ['no', undefined, undefined], ['bad', undefined, undefined]])
        // tool-run：只有真正执行的 ok 有，在 tool-approve 之后、tool-result 之前，start 和结果里的相同。
        expect(events.filter(event => event.type === 'tool-run')).toEqual([{ type: 'tool-run', toolCallId: 'ok', toolName: 'a', start: ran.start }])
        expect(types.indexOf('tool-run')).toBeGreaterThan(types.lastIndexOf('tool-approve'))
        expect(types.indexOf('tool-run')).toBeLessThan(types.indexOf('tool-result'))
        expect(types.slice(0, types.indexOf('step') + 1)).toEqual(['message', 'before-ask', 'request-start', 'tool-call', 'tool-call', 'tool-call', 'request-end', 'message', 'tool-approve', 'tool-approve', 'tool-run', 'tool-result', 'message', 'message', 'tool-result', 'message', 'tool-result', 'step'])
        expect(events.filter(event => event.type === 'tool-approve').map(event => event.toolCallId)).toEqual(['ok', 'no'])
        expect(events.find(event => event.type === 'tool-call' && event.call.toolCallId === 'bad').call.invalid).toBeString()
    })

    test('非流式也有 request-start / request-end：每次请求恰好一对，字段和 history 里的请求记录一致', async () => {
        const { model } = script([{ text: '好' }])
        const events: any[] = []
        const agent = Agent.create({ model, request: { stream: false }, loop: { idleRounds: 1 } })
        await agent.send('hi', { onEvent: event => { events.push(event) } })
        expect(events.map(event => event.type)).toEqual(['message', 'before-ask', 'request-start', 'request-end', 'message', 'step'])
        expect(events[2]).toMatchObject({ model: 'mock-model', attempt: 1 })
        expect(events[3].request).toEqual((agent.history.at(-1) as any).request)
        expect(events[2].start).toBe(events[3].request.start)
        expect(events[0].message).toMatchObject({ role: 'user', content: 'hi' })
        expect(events[0].message.id).toBe(agent.history[0].id)
        expect(events[4].message).toBe(agent.history.at(-1))
        expect(JSON.parse(JSON.stringify(events.slice(2, 4)))).toEqual(events.slice(2, 4))            // 请求事件是纯数据，可原样经 SSE 转发
    })
})

describe('模型错误', () => {
    const error = (statusCode: number, message: string) => new APICallError({ message, url: 'http://x', requestBodyValues: {}, statusCode, responseBody: message })

    test('5xx 按配置重试：每次尝试一个 request-start，失败的带 retry 收尾；maxTries 用尽后最后一条不带 retry，抛带 kind 的错误', async () => {
        let fails = 2
        const { model } = script([() => { if (fails-- > 0) throw error(503, '忙'); return { text: '好' } }])
        const events: any[] = []
        const answer = await Agent.create({ model, request: { stream: false }, retry: { baseDelay: 0 }, loop: { idleRounds: 1 } }).send('hi', { onEvent: event => { events.push(event) } })
        expect(answer.text).toBe('好')
        expect(events.map(event => `${event.type}:${event.attempt ?? ''}`)).toEqual(['message:', 'before-ask:', 'request-start:1', 'message:', 'request-error:1', 'request-start:2', 'request-error:2', 'request-start:3', 'request-end:', 'message:', 'step:'])
        expect(events[4]).toMatchObject({ error: { kind: 'server', statusCode: 503 }, retry: { delay: 0 } })
        expect(events[4].retry.maxTries).toBeUndefined()                                               // 不限次数：省略，保证可序列化
        expect(events[4].error.message).toStartWith('模型请求出错（服务端出错，HTTP 503）')                // 和 history 里 role:'error' 同一份正文
        expect(events.filter(event => event.type === 'message' && event.message.role === 'error')).toHaveLength(1) // 相同错误不重复写入、不重复发
        const broken = script([() => { throw error(503, '忙') }])
        const last: any[] = []
        const stuck = Agent.create({ model: broken.model, request: { stream: false }, retry: { maxTries: 0 } })
        const failure = stuck.send('hi', { onEvent: event => {
            last.push(event)
            if (event.type === 'request-error' && !event.retry) void stuck.stop()   // 最终失败后回到开头再问，测试里用 stop() 收尾
        } }).catch(e => e)
        expect((await failure).kind).toBe('aborted')
        expect(last.some(event => event.type === 'request-error' && event.error.kind === 'server' && event.retry === undefined)).toBe(true)
        expect(stuck.history.some(message => message.role === 'error')).toBe(true)
    })

    test('retry.timeout 到点贴 kind timeout', async () => {
        const { model } = script([{ text: '永远不会到' }])
        model.doGenerate = (options: any) => new Promise((_, reject) => options.abortSignal?.addEventListener('abort', () => reject(options.abortSignal.reason)))
        const timed = Agent.create({ model, request: { stream: false }, retry: { maxTries: 0, timeout: 100 } })
        const seen: string[] = []
        const failure = timed.send('hi', { onEvent: event => {
            if (event.type === 'request-error') { seen.push(event.error.kind); void timed.stop() }
        } }).catch(e => e)
        expect((await failure).kind).toBe('aborted')
        expect(seen).toContain('timeout')
    })

    test('上下文超长：强制压缩一次再重发', async () => {
        const { model, calls } = script([() => { throw error(400, 'maximum context length exceeded') }, { text: '总结内容' }, { text: '压缩后答复' }])
        const agent = Agent.create({ model, request: { stream: false }, loop: { idleRounds: 1 } })
        const types: string[] = []
        const answer = await agent.send('hi', { onEvent: event => { types.push(`${event.type}${'compact' in event && event.compact === true ? '*' : ''}`) } })
        expect(answer.text).toBe('压缩后答复')
        // 超长：这次请求以不带 retry 的 request-error 收尾，压缩自己的请求带 compact，再重发一次新请求
        expect(types).toEqual(['message', 'before-ask', 'request-start', 'message', 'request-error', 'compact-start', 'request-start*', 'request-end*', 'message', 'compact-end', 'before-ask', 'request-start', 'request-end', 'message', 'step'])
        expect(agent.history.some(message => message.role === 'compact')).toBe(true)
        expect(JSON.stringify(calls.at(-1).prompt)).toContain('总结内容')    // 总结折进了 system
        expect(agent.history.map(one => one.role)).toEqual(['user', 'error', 'compact', 'assistant']) // 超长也记一条错误
    })
})

describe('压缩与估算', () => {
    test('压缩请求出错：错误记进 history，这一轮结束并回到开头，再压一次', async () => {
        const { model } = script([() => { throw new APICallError({ message: 'maximum context length exceeded', url: 'http://x', requestBodyValues: {}, statusCode: 400 }) }, { text: '这是总结' }, { text: '继续干活' }])
        const history: Message[] = [{ id: 'u0', role: 'user', content: '很长的开场'.repeat(1000) }, { id: 'a0', role: 'assistant', content: [{ type: 'text', text: '好' }] }]
        const agent = Agent.create({ model, history, request: { stream: false }, maxContextTokens: 1000, loop: { idleRounds: 1 } })
        const answer = await agent.send('下一步')
        expect(answer.text).toBe('继续干活')
        expect(agent.history.map(one => one.role)).toEqual(['user', 'assistant', 'user', 'error', 'compact', 'assistant'])
        expect((agent.history.find(one => one.role === 'error') as any).request).toMatchObject({ kind: 'overflow', compact: true })
    })

    test('估算超过阈值时自动压缩，总结以 role:compact 追加并折进 system', async () => {
        const { model, calls } = script([{ text: '这是总结' }, { text: '继续干活' }])
        const history: Message[] = [{ id: 'u0', role: 'user', content: '很长的开场'.repeat(1000) }, { id: 'a0', role: 'assistant', content: [{ type: 'text', text: '好' }] }]
        const compacts: string[] = []
        const agent = Agent.create({ model, history, request: { stream: false }, maxContextTokens: 1000, loop: { idleRounds: 1 } })
        await agent.send('下一步', { onEvent: event => { if (event.type === 'compact-end') compacts.push(event.reason) } })
        expect(compacts).toEqual(['auto'])
        expect(history.at(-2)).toMatchObject({ role: 'compact', content: '这是总结' })
        const prompt = JSON.stringify(calls[1].prompt)
        expect(prompt).toContain('这是总结')
        expect(prompt).not.toContain('很长的开场')                         // 最前面那一轮已被这一次压缩盖住
        expect(prompt).toContain('下一步')                                   // 没被这一段盖住的后面原文仍保留
    })

    test('compact-start 带触发那轮的估算：和压缩判定同源、含工具表（#57）', async () => {
        const { model } = script([{ text: '这是总结' }, { text: '继续干活' }])
        const history: Message[] = [{ id: 'u0', role: 'user', content: '很长的开场'.repeat(1000) }, { id: 'a0', role: 'assistant', content: [{ type: 'text', text: '好' }] }]
        const big: Tool = { name: 'search', description: '搜索'.repeat(100), parameters: { type: 'object', properties: { q: { type: 'string' } } }, run: async () => '好' }
        const events: any[] = []
        const agent = Agent.create({ model, history, tools: [big], request: { stream: false }, maxContextTokens: 1000 })
        await agent.send('下一步', { onEvent: event => events.push(event) })
        const start = events.find(event => event.type === 'compact-start')
        const end = events.find(event => event.type === 'compact-end')
        // 触发判定用的是含工具表的 built.tokens；compact-end 的 before 是空工具表的估算。
        // 两次 build 只差工具表：description 200 字符 × 默认比例 0.6，差值至少 120 token。
        expect(start.tokens).toBeGreaterThan(end.before)
        expect(start.tokens - end.before).toBeGreaterThanOrEqual(120)
    })

    test('压缩请求保留工具结果原文：chat 请求体里每条 tool 消息都有 content，anthropic 压缩不抛错（#38）', async () => {
        const chatReply = (delta: object, finish: string | null = null) => `data: ${JSON.stringify({ id: '1', object: 'chat.completion.chunk', created: 0, model: 'm', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`
        const anthropicEvent = (type: string, data: object) => `event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`
        const replies: Record<string, () => Response> = {
            chat: () => new Response(chatReply({ role: 'assistant', content: '总结' }) + chatReply({}, 'stop') + 'data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }),
            anthropic: () => new Response(
                anthropicEvent('message_start', { message: { id: 'm1', type: 'message', role: 'assistant', model: 'm', content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 0 } } })
                + anthropicEvent('content_block_start', { index: 0, content_block: { type: 'text', text: '' } })
                + anthropicEvent('content_block_delta', { index: 0, delta: { type: 'text_delta', text: '总结' } })
                + anthropicEvent('content_block_stop', { index: 0 })
                + anthropicEvent('message_delta', { delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } })
                + anthropicEvent('message_stop', {}), { headers: { 'content-type': 'text/event-stream' } }),
        }
        for (const protocol of ['chat', 'anthropic'] as const) {
            const bodies: any[] = []
            const server = createServer(async (req, res) => {
                const chunks: Buffer[] = []
                for await (const c of req) chunks.push(c)
                bodies.push(JSON.parse(Buffer.concat(chunks).toString() || 'null'))
                const response = replies[protocol]!()
                res.setHeader('content-type', response.headers.get('content-type') ?? 'text/event-stream')
                res.end(await response.text())
            })
            await new Promise<void>(resolve => server.listen(0, resolve))
            try {
                const history: Message[] = [
                    { id: 'u1', role: 'user', content: '开始' },
                    { id: 'a1', role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'call_1', toolName: 't', input: {} }] },
                    { id: 't1', role: 'tool', content: [{ type: 'tool-result', toolCallId: 'call_1', toolName: 't', output: { type: 'content', value: [{ type: 'text', text: '很长的工具输出'.repeat(50) }] } }] },
                    { id: 'a2', role: 'assistant', content: [{ type: 'text', text: '好了' }] },
                ]
                const events: any[] = []
                const agent = Agent.create({ model: 'm', baseURL: `http://127.0.0.1:${(server.address() as any).port}/v1`, apiKey: 'k', protocol, history, loop: { idleRounds: 1 }, maxContextTokens: 400, compact: { threshold: 0.5 } })
                await agent.send('x', { onEvent: event => events.push(event) })
                expect(events.filter(event => event.type === 'compact-end').map(event => event.reason), protocol).toContain('auto')
                const compact = bodies.find(body => JSON.stringify(body).includes('很长的工具输出'))   // 前面一段轮到工具结果时，原文要进压缩请求
                expect(JSON.stringify(compact), protocol).toContain('请把以上对话压缩成一段总结')
                const toolMessages = protocol === 'chat' ? compact.messages.filter((m: any) => m.role === 'tool')
                    : compact.messages.flatMap((m: any) => Array.isArray(m.content) ? m.content.filter((p: any) => p.type === 'tool_result') : [])
                expect(toolMessages.length, protocol).toBe(1)
                for (const message of toolMessages) {
                    const content = message.content
                    expect(content != null && (!Array.isArray(content) || content.length > 0), protocol).toBe(true)
                    expect(JSON.stringify(content), protocol).toContain('很长的工具输出')
                    expect(JSON.stringify(content), protocol).not.toContain('[工具结果已省略]')
                }
            } finally { server.closeAllConnections(); server.close() }
        }
    })

    test('压缩流式推送：compact-start 之后压缩请求的事件都带 compact: true，compact-end 给最终结果', async () => {
        const { model } = script([{ reasoning: '想想', text: '总结' }])
        const agent = Agent.create({ model, history: [{ id: 'u', role: 'user', content: '你好' }] })   // 默认流式
        const events: any[] = []
        expect(await agent.compact({ onEvent: event => { events.push(event) } })).toBe('总结')
        expect(events[0]).toMatchObject({ type: 'compact-start', reason: 'manual' })
        expect(events[0].tokens).toBe(events.at(-1).before)   // 手动压缩：compact-start 带的是压缩前 build 的估算，和 compact-end 的 before 同源
        const end = events.findLastIndex(event => event.type === 'request-end')
        const inner = events.slice(1, end + 1)
        expect(inner.every(event => event.compact === true)).toBe(true)
        expect(inner[0]).toMatchObject({ type: 'request-start', attempt: 1, compact: true })
        expect(inner.filter(event => event.type === 'reasoning-delta').map(event => event.text).join('')).toBe('想想')
        expect(inner.filter(event => event.type === 'text-delta').map(event => event.text).join('')).toBe('总结')
        // 边界：每段 -start（带时间戳）→ -delta… → -end，换种类先收尾上一段（#45）
        expect(inner.map(event => event.type).filter((type, i, all) => type !== all[i - 1])).toEqual(['request-start', 'reasoning-start', 'reasoning-delta', 'reasoning-end', 'text-start', 'text-delta', 'text-end', 'request-end'])
        expect(typeof inner.find(event => event.type === 'text-start').start).toBe('number')
        // 时间戳：每个边界都带；first 和最早的 -start 是同一次时钟（#46）
        const at = (type: string) => inner.find(event => event.type === type)
        expect(at('reasoning-end').end).toBeGreaterThanOrEqual(at('reasoning-start').start)
        expect(at('text-end').end).toBeGreaterThanOrEqual(at('text-start').start)
        expect(at('request-end').request.first).toBe(at('reasoning-start').start - at('request-start').start)
        expect(inner.at(-1).type).toBe('request-end')
        expect(events[end + 1]).toMatchObject({ type: 'message', message: { role: 'compact', content: '总结' } })
        expect(events[end + 1].message.id).toBe(agent.history.at(-1)!.id)
        expect(events.at(-1)).toMatchObject({ type: 'compact-end', reason: 'manual', summary: '总结', usage: { inputTokens: 100 } })
    })

    test('agent.compact() 强制压缩一次，返回总结文字', async () => {
        const { model } = script([{ text: '手动总结' }])
        const agent = Agent.create({ model, request: { stream: false }, history: [{ id: 'u', role: 'user', content: '你好' }] })
        expect(await agent.compact()).toBe('手动总结')
        expect(agent.history.at(-1)!.role).toBe('compact')
    })

    test('比例只按模型名记账：真实 usage 校准写进 agent.ratios[模型名]，换服务商也共用', async () => {
        const { model } = script([{ text: '好', inputTokens: 50 }], 'deepseek-v4')
        const agent = Agent.create({ model, request: { stream: false }, loop: { idleRounds: 1 }, history: [{ id: 'u', role: 'user', content: '字'.repeat(1000) }] })
        await agent.send('hi')
        const learned = agent.ratios['deepseek-v4']!
        expect(learned).toBeGreaterThan(0)
        expect(learned).toBeLessThan(0.6)
        // 另一台实例（不同服务商 / 协议）沿用同一份表，同名模型直接用学到的值
        const other = script([{ text: '好' }], 'deepseek-v4')
        let seen = 0
        await Agent.create({ model: other.model, protocol: 'anthropic', request: { stream: false }, ratios: agent.ratios, loop: { idleRounds: 1 } }).send('hi', { onEvent: event => { if (event.type === 'before-ask') seen = event.ratio } })
        expect(seen).toBe(learned)
    })

    test('config.compact.fn 替换内置总结：自动压缩、超长后压缩、手动 compact() 都走它；空结果不另做判断', async () => {
        let n = 0
        const compact = (history: Message[]) => { n += 1; void history; return [{ role: 'compact' as const, content: `自定义总结${n}` }] }
        const { model } = script([{ text: '继续干活' }])
        const history: Message[] = [{ id: 'u0', role: 'user', content: '很长的开场'.repeat(1000) }, { id: 'a0', role: 'assistant', content: [{ type: 'text', text: '好' }] }]
        const agent = Agent.create({ model, history, request: { stream: false }, maxContextTokens: 1000, compact: { fn: compact } })
        await agent.send('下一步')
        expect(history.some(message => message.role === 'compact' && message.content === '自定义总结1')).toBe(true)
        expect(await agent.compact()).toBe('自定义总结2')

        const overflow = script([() => { throw new APICallError({ message: 'maximum context length exceeded', url: 'http://x', requestBodyValues: {}, statusCode: 400 }) }, { text: '答' }])
        const overflowAgent = Agent.create({ model: overflow.model, request: { stream: false }, compact: { fn: compact } })
        await overflowAgent.send('hi')
        expect(overflowAgent.history.some(message => message.role === 'compact' && message.content === '自定义总结3')).toBe(true)
        expect(n).toBe(3)

        const empty = Agent.create({ model: script([{ text: 'x' }]).model, request: { stream: false }, compact: { fn: () => [] } })
        expect(await empty.compact()).toBe('')
    })

})

describe('文字工具', () => {
    test('textTools 打开时：不发原生 tools，说明书进 system，从回复文字里解析调用；不影响同模型的其它实例', async () => {
        const dir = await tools({ 'add.ts': tool('add', 'return args.x + 1') })
        const reply = '我来算\n<tool_call>\n{"name": "add", "arguments": {"x": 41}}\n</tool_call>'
        const texty = script([{ text: reply }, { text: '答案 42' }], 'plain-chat')
        const agent = Agent.create({ model: texty.model, tools: dir, request: { stream: false, textTools: true }, loop: { idleRounds: 1 } })
        await agent.send('41+1')
        expect(texty.calls[0].tools ?? []).toEqual([])
        expect(JSON.stringify(texty.calls[0].prompt)).toContain('<tool_call>')
        expect(results(agent.history)[0].output.value).toBe(42)
        expect(JSON.stringify(texty.calls[1].prompt)).toContain('tool_result') // 历史里的工具记录改写成文字发给模型
        // 同名模型的另一台实例没开开关：照常发原生 tools，文字原样当回答
        const native = script([{ text: reply }], 'plain-chat')
        const plain = Agent.create({ model: native.model, tools: dir, request: { stream: false }, loop: { idleRounds: 1 } })
        await plain.send('41+1')
        expect(toolNames(native.calls[0])).toEqual(['add'])
        expect(results(plain.history)).toEqual([])
    })
})

describe('Agent.LLM.ask', () => {
    test('不建实例也能直接问模型，返回 { text, toolCalls, usage, messages }', async () => {
        const { model } = script([{ text: '直接回答' }])
        const reply = await Agent.LLM.ask({ model, messages: [{ role: 'user', content: 'hi' }], stream: false })
        expect(reply.text).toBe('直接回答')
        expect(reply.toolCalls).toEqual([])
        expect(reply.usage.inputTokens).toBe(100)
    })

    test('Agent.LLM.ask 的 tools 也收 zod parameters：当场转成 JSON Schema 再发（#55）', async () => {
        const { model, calls } = script([{ text: '好' }])
        await Agent.LLM.ask({ model, messages: [{ role: 'user', content: 'hi' }], stream: false, tools: { search: { description: '搜索', parameters: z.object({ q: z.string() }) } } })
        const sent = JSON.stringify(calls[0].tools)
        expect(sent).toContain('"type":"object"')
        expect(sent).toContain('"q"')
        expect(sent).not.toContain('_zod')
    })

    test('Reply.reasoning：流式与非流式都给思考全文，和推送过的片段一致；没有思考是空串；文字工具模式同样带上', async () => {
        const messages = [{ role: 'user' as const, content: 'hi' }]
        const plain = await Agent.LLM.ask({ model: script([{ reasoning: '先想想', text: '答' }]).model, messages, stream: false })
        expect(plain).toMatchObject({ text: '答', reasoning: '先想想' })
        let streamed = ''
        const live = await Agent.LLM.ask({ model: script([{ reasoning: '边想边说', text: '答' }]).model, messages }, chunk => { if (chunk.type === 'reasoning-delta') streamed += chunk.text })
        expect(live.reasoning).toBe('边想边说')
        expect(live.reasoning).toBe(streamed)
        expect((await Agent.LLM.ask({ model: script([{ text: '没想' }]).model, messages })).reasoning).toBe('')
        const tools = { add: { description: '加法', parameters: { type: 'object' as const, properties: { x: { type: 'number' as const } } } } }
        const texty = await Agent.LLM.ask({ model: script([{ reasoning: '要算', text: '<tool_call>{"name":"add","arguments":{"x":1}}</tool_call>' }]).model, messages, tools, textTools: true })
        expect(texty.reasoning).toBe('要算')
        expect(texty.toolCalls).toHaveLength(1)
    })

    test('reasoning 开关：默认摘掉 messages 里的思考块，send 原样发回', async () => {
        const messages: any[] = [{ role: 'user', content: '问' }, { role: 'assistant', content: [{ type: 'reasoning', text: '旧想法' }, { type: 'text', text: '答' }] }, { role: 'user', content: '再问' }]
        const strip = script([{ text: '好' }])
        await Agent.LLM.ask({ model: strip.model, messages, stream: false })
        expect(JSON.stringify(strip.calls[0].prompt)).not.toContain('旧想法')
        const send = script([{ text: '好' }])
        await Agent.LLM.ask({ model: send.model, messages, stream: false, reasoning: 'send' })
        expect(JSON.stringify(send.calls[0].prompt)).toContain('旧想法')
    })
})

describe('回调与诊断', () => {
    test('onEvent 抛错或返回被拒绝的 Promise 都不打断循环；message / before-ask / tool-approve / step 会被等待；返回 steps', async () => {
        const dir = await tools({ 'a.ts': tool('a', 'return 1') })
        const { model } = script([{ calls: [{ name: 'a' }] }, { text: '好' }])
        const agent = Agent.create({ model, tools: dir, loop: { idleRounds: 1 } })          // 流式：片段事件是高频回调
        const order: string[] = []
        const answer = await agent.send('hi', {
            onEvent: async event => {
                if (event.type === 'message') { await sleep(50); order.push(`message:${event.message.role}`) }
                if (event.type === 'tool-result') order.push('result')
                if (event.type === 'tool-approve') { await sleep(50); order.push('run') }
                if (event.type === 'step') { await sleep(50); order.push(`step${event.step}`) }
                throw new Error('宿主回调坏了')
            },
        })
        expect(answer).toMatchObject({ reason: 'no-tool', text: '好', steps: 2 })
        // message 被等待：assistant 写入后才 tool-approve；执行过的工具一完成就发 tool-result，tool 结果按调用顺序写进 history 在它之后
        expect(order).toEqual(['message:user', 'message:assistant', 'run', 'result', 'message:tool', 'step1', 'message:assistant', 'step2'])
    })

    test('无效调用（工具不存在）不执行、没有 tool-approve，写"调用无效"结果；有效调用可 deny', async () => {
        const dir = await tools({ 'a.ts': tool('a', 'return 1') })
        const { model } = script([{ calls: [{ name: 'ghost' }, { name: 'a' }] }, { text: '好' }])
        const agent = Agent.create({ model, tools: dir, request: { stream: false }, loop: { idleRounds: 1 } })
        await agent.send('hi', { onEvent: event => { if (event.type === 'tool-approve') event.deny('今天不行') } })
        const [ghost, first] = results(agent.history)
        expect(ghost.output).toMatchObject({ type: 'error-text', value: expect.stringContaining('工具调用无效') })
        expect(first.output).toEqual({ type: 'execution-denied', reason: '今天不行' })
    })

    test('tool-approve 等待中 stop()：立即不等，写"已取消"，send 以 aborted 拒绝', async () => {
        const dir = await tools({ 'a.ts': tool('a', 'return 1') })
        const { model } = script([{ calls: [{ name: 'a' }] }])
        const agent: Agent = Agent.create({ model, tools: dir, request: { stream: false } })
        const running = agent.send('hi', { onEvent: event => { if (event.type === 'tool-approve') { setTimeout(() => void agent.stop(), 50); return new Promise(() => {}) } } })
        expect((await running.catch(e => e)).kind).toBe('aborted')
        expect(results(agent.history)[0].output.value).toBe('工具执行已取消')
    })

    test('send 在等上一次收尾时被 stop()：这一次不开工，它的输入也不写进 history', async () => {
        const { model, calls } = script([{ text: '永远不会到' }])
        model.doGenerate = (options: any) => { calls.push(options); return new Promise((_, reject) => options.abortSignal?.addEventListener('abort', () => reject(options.abortSignal.reason))) }
        const agent = Agent.create({ model, request: { stream: false } })
        const first = agent.send('一').catch(e => e)
        await sleep(20)
        const second = agent.send('二').catch(e => e)
        await agent.stop()
        expect((await first).kind).toBe('aborted')
        expect((await second).kind).toBe('aborted')
        expect(calls).toHaveLength(1)
        expect(JSON.stringify(agent.history)).not.toContain('二')
    })

    test('before-ask 拿到阈值和比例来源；compact-end 带 reason、总结正文和诊断；超长重发的 reason 是 overflow', async () => {
        const { model } = script([{ text: '这是总结' }, { text: '继续' }])
        const history: Message[] = [{ id: 'u0', role: 'user', content: '很长的开场'.repeat(1000) }, { id: 'a0', role: 'assistant', content: [{ type: 'text', text: '好' }] }]
        const infos: any[] = []
        const asks: any[] = []
        await Agent.create({ model, history, request: { stream: false }, maxContextTokens: 1000 }).send('下一步', { onEvent: event => { if (event.type === 'compact-end') infos.push(event); if (event.type === 'before-ask') asks.push(event) } })
        expect(infos[0]).toMatchObject({ reason: 'auto', summary: '这是总结', budget: 1000, compactThreshold: 0.8, ratioSource: 'default' })
        expect(infos[0].before).toBeGreaterThan(infos[0].after)
        expect(asks[0]).toMatchObject({ budget: 1000, compactThreshold: 0.8, ratioSource: 'default' })

        let first = true
        const overflow = script([() => { if (first) { first = false; throw new APICallError({ message: 'maximum context length exceeded', url: 'http://x', requestBodyValues: {}, statusCode: 400 }) } return { text: '总结' } }, { text: '答' }])
        const reasons: string[] = []
        await Agent.create({ model: overflow.model, request: { stream: false } }).send('hi', { onEvent: event => { if (event.type === 'compact-end') reasons.push(event.reason) } })
        expect(reasons).toEqual(['overflow'])
    })

    test('provider.toolChoice 只在真的带工具时发送：压缩请求和没有工具的请求都不带', async () => {
        const dir = await tools({ 'a.ts': tool('a', "return { output: 1, stop: true }") })
        const { model, calls } = script([{ text: '总结' }, { calls: [{ name: 'a' }] }])
        const agent = Agent.create({ model, tools: dir, request: { stream: false, provider: { toolChoice: 'required' } }, history: [{ id: 'u', role: 'user', content: '你好' }] })
        expect(await agent.compact()).toBe('总结')                                    // 'required' 漏到压缩请求上会因"没调工具"报错
        expect((await agent.send('hi')).reason).toBe('tool-stop')
        expect(calls[0].toolChoice?.type).not.toBe('required')
        expect(calls[1].toolChoice).toEqual({ type: 'required' })
    })

    test('before-ask.inject 可挂文字或完整消息，只在这次请求上，不进 history', async () => {
        const { model, calls } = script([{ text: '好' }])
        const agent = Agent.create({ model, request: { stream: false } })
        await agent.send('hi', { onEvent: event => {
            if (event.type !== 'before-ask') return
            event.inject('临时一句')
            event.inject({ role: 'user', content: '额外消息' })
        } })
        const prompt = JSON.stringify(calls[0].prompt)
        expect(prompt).toContain('临时一句')
        expect(prompt).toContain('额外消息')
        expect(JSON.stringify(agent.history)).not.toContain('临时一句')
        expect(JSON.stringify(agent.history)).not.toContain('额外消息')
    })

    test('文字工具流式：调用块之外的正文边收边推，调用块本身不推；不是调用的标签照常推', async () => {
        const dir = await tools({ 'add.ts': tool('add', 'return args.x + 1') })
        const { model } = script([{ text: '我来算<tool_call>{"name": "add", "arguments": {"x": 41}}</tool_call>' }, { text: '答案 <b>42</b>' }], 'plain-chat')
        const agent = Agent.create({ model, tools: dir, request: { textTools: true }, loop: { idleRounds: 1 } })
        let text = ''
        await agent.send('41+1', { onEvent: event => { if (event.type === 'text-delta') text += event.text } })
        expect(text).toBe('我来算答案 <b>42</b>')
        expect(results(agent.history)[0].output.value).toBe(42)
    })
})

describe('问模型出错写进 history', () => {
    const fail = (statusCode: number, message: string) => () => { throw new APICallError({ message, url: 'http://x.test', requestBodyValues: {}, statusCode, isRetryable: true }) }
    const errors = (history: Message[]) => history.filter(message => message.role === 'error') as any[]

    test('每次重试前记一条，和上一条相同的不重复；成功后照常回答', async () => {
        const { model } = script([fail(503, '服务繁忙'), fail(503, '服务繁忙'), fail(429, '太快了'), { text: '好了' }])
        const agent = Agent.create({ model, request: { stream: false }, retry: { baseDelay: 1 }, loop: { idleRounds: 1 } })
        expect((await agent.send('hi')).text).toBe('好了')
        const list = errors(agent.history)
        expect(list.map(one => one.content)).toEqual(['模型请求出错（服务端出错，HTTP 503）：服务繁忙', '模型请求出错（被限流，HTTP 429）：太快了'])
        expect(list[0].request).toEqual({ kind: 'server', statusCode: 503, model: 'mock-model', protocol: 'chat', attempt: 1 })
        expect(list[1].request.attempt).toBe(3)
        expect(agent.history.map(one => one.role)).toEqual(['user', 'error', 'error', 'assistant'])
    })

    test('最终失败也记；和重试前那条相同就不再追加', async () => {
        const { model } = script([fail(401, 'key 不对')])
        const agent = Agent.create({ model, request: { stream: false }, retry: { baseDelay: 1, maxTries: 1 } })
        const stopping = agent.send('hi', { onEvent: event => { if (event.type === 'request-error' && !event.retry) void agent.stop() } }).catch(e => e)
        expect((await stopping).kind).toBe('aborted')
        expect(errors(agent.history).map(one => one.request.attempt ?? 'final')).toEqual([1])
        const once = Agent.create({ model: script([fail(400, '参数错')]).model, request: { stream: false }, retry: { maxTries: 0 } })
        const stopped = once.send('hi', { onEvent: event => { if (event.type === 'request-error' && !event.retry) void once.stop() } }).catch(e => e)
        expect((await stopped).kind).toBe('aborted')
        expect(errors(once.history).map(one => one.request)).toEqual([{ kind: 'request', statusCode: 400, model: 'mock-model', protocol: 'chat', final: true }])
    })

    test('用户 stop() 不记', async () => {
        const { model } = script([() => sleep(100).then(fail(503, '停止期间才失败'))])  // 失败落在 stop() 之后：按取消处理
        const agent = Agent.create({ model, request: { stream: false } })
        const pending = agent.send('hi').catch(error => error)
        await sleep(20)
        await agent.stop()
        expect((await pending).kind).toBe('aborted')
        expect(errors(agent.history)).toEqual([])
    })

    test('压缩请求出错按同一规则记，request 带 compact: true；压缩不沿用主配置的 maxTokens', async () => {
        const broken = Agent.create({ model: script([fail(500, '挂了')]).model, request: { stream: false }, retry: { maxTries: 0 }, history: [{ id: 'a', role: 'user', content: 'hi' }, { id: 'b', role: 'assistant', content: '你好' }] as any })
        await expect(broken.compact()).rejects.toMatchObject({ kind: 'server' })
        expect(errors(broken.history)[0].request).toMatchObject({ kind: 'server', compact: true, final: true })
        const { model, calls } = script([{ text: '总结' }])
        const agent = Agent.create({ model, request: { stream: false, maxTokens: 50 }, history: [{ id: 'a', role: 'user', content: 'hi' }] as any })
        await agent.compact()
        expect(calls[0].maxOutputTokens).toBeUndefined()
    })
})

describe('请求记录挂在消息上', () => {
    test('流式：每次请求一条 assistant（纯调工具也是），带 model / start / first / duration / usage；发给模型时不带', async () => {
        const dir = await tools({ 'a.ts': tool('a', 'return 1') })
        const { model, calls } = script([{ calls: [{ name: 'a' }] }, { text: '好了' }])
        const agent = Agent.create({ model, tools: dir, loop: { idleRounds: 1 } })
        const before = Date.now()
        await agent.send('hi')
        const replies = agent.history.filter(message => message.role === 'assistant')
        expect(replies.length).toBe(2)                                        // 两次请求 = 两条 assistant
        for (const reply of replies) {
            const request = (reply as any).request
            expect(request).toMatchObject({ model: 'mock-model', usage: { input: 100, output: 5, cacheRead: 0, cacheWrite: 0 } })
            expect(request.start).toBeGreaterThanOrEqual(before)
            expect(request.first).toBeGreaterThanOrEqual(0)
            expect(request.duration).toBeGreaterThanOrEqual(request.first)
            expect(Object.keys(request.usage).sort()).toEqual(['cacheRead', 'cacheWrite', 'input', 'output'])
        }
        const sent = JSON.stringify(calls[1].prompt)                          // 第二次请求带着第一条 assistant
        expect(sent).toContain('tool-call')
        expect(sent).not.toContain('"request"')
        expect(sent).not.toContain(String((replies[0] as any).request.start))
    })

    test('非流式没有 first；供应商不报用量时没有 usage（不填 0），合计照样是数字', async () => {
        const { model } = script([{ text: '好', noUsage: true }])
        const agent = Agent.create({ model, request: { stream: false } })
        const answer = await agent.send('hi')
        const request = (agent.history.at(-1) as any).request
        expect(request.model).toBe('mock-model')
        expect(request.duration).toBeGreaterThanOrEqual(0)
        expect('first' in request).toBe(false)
        expect('usage' in request).toBe(false)
        expect(answer.usage.inputTokens).toBe(0)
    })

    test('压缩请求的记录挂在 compact 消息上，之后的请求里不带', async () => {
        const { model, calls } = script([{ text: '总结', inputTokens: 30 }, { text: '继续' }], 'mini')
        const agent = Agent.create({ model, history: [{ id: 'u', role: 'user', content: 'hi' }] })
        await agent.compact()
        const summary = agent.history.at(-1) as any
        expect(summary.role).toBe('compact')
        expect(summary.request).toMatchObject({ model: 'mini', usage: { input: 30, output: 5 } })
        expect(typeof summary.request.start).toBe('number')
        await agent.send('接着来')
        expect(JSON.stringify(calls[1].prompt)).not.toContain('"request"')
        expect(JSON.stringify(calls[1].prompt)).toContain('总结')               // 总结照样折进了上下文
    })
})

describe('思考时间和服务器工具', () => {
    test('流式时思考块带上相对这次请求的 start / end，非流式不写', async () => {
        const live = Agent.create({ model: script([{ reasoning: '想想', text: '答' }]).model })
        await live.send('hi')
        const thought = (live.history.find(message => message.role === 'assistant')!.content as any[]).find(part => part.type === 'reasoning')
        expect(typeof thought.start).toBe('number')
        expect(thought.end).toBeGreaterThanOrEqual(thought.start)
        const plain = Agent.create({ model: script([{ reasoning: '想想', text: '答' }]).model, request: { stream: false } })
        await plain.send('hi')
        const quiet = (plain.history.find(message => message.role === 'assistant')!.content as any[]).find(part => part.type === 'reasoning')
        expect('start' in quiet).toBe(false)
        expect('end' in quiet).toBe(false)
    })

    test('assistant 里带 providerExecuted 的调用不本地执行，也不再写一条本地结果', async () => {
        let n = 0
        const model = new MockLanguageModelV4({
            doGenerate: async () => {
                n += 1
                const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 1, text: 1, reasoning: 0 } }
                if (n === 1) return { content: [
                    { type: 'tool-call', toolCallId: 'srv', toolName: 'add', input: '{"x":1}', providerExecuted: true },
                    { type: 'tool-result', toolCallId: 'srv', toolName: 'add', result: { q: 'x' } },
                    { type: 'tool-call', toolCallId: 'loc', toolName: 'add', input: '{"x":1}' },
                ], finishReason: { unified: 'tool-calls', raw: undefined }, usage, warnings: [] } as any
                return { content: [{ type: 'text', text: '完' }], finishReason: { unified: 'stop', raw: undefined }, usage, warnings: [] } as any
            },
        })
        const dir = await tools({ 'add.ts': tool('add', 'return "本地加"') })
        const agent = Agent.create({ model, tools: dir, request: { stream: false }, loop: { idleRounds: 1 } })
        await agent.send('hi')
        const local = results(agent.history)
        expect(local.map(part => part.toolCallId)).toEqual(['loc'])
        expect(JSON.stringify(agent.history)).toContain('"providerExecuted":true')
        expect(agent.history.some(message => message.role === 'assistant' && (message.content as any[]).some(part => part.type === 'tool-result' && part.toolCallId === 'srv'))).toBe(true)
    })
})


describe('空回复', () => {
    test('流式、非流式：供应商什么都没给（或只有空白）算请求出错，kind empty，重试直到拿到内容，不计 idle', async () => {
        for (const stream of [true, false]) {
            const dir = await tools({ 'a.ts': tool('a', 'return 1') })
            const { model, calls } = script([{}, { text: '\n  ' }, { text: '好' }])
            const seen: any[] = []
            const agent = Agent.create({ model, tools: dir, request: { stream }, retry: { baseDelay: 0 }, loop: { idleRounds: 1 } })
            const answer = await agent.send('hi', { onEvent: event => { if (event.type === 'request-error' || event.type === 'request-end') seen.push(event) } })
            expect(answer).toMatchObject({ reason: 'no-tool', text: '好' })
            expect(calls.length).toBe(3)
            const failed = seen.filter(event => event.type === 'request-error')
            expect(failed).toHaveLength(2)
            expect(failed[0]).toMatchObject({ error: { kind: 'empty' }, retry: { delay: 0 } })
            expect(failed[0].error.message).toContain('供应商返回了空回复')
            expect(seen.filter(event => event.type === 'request-end')).toHaveLength(1)   // 空回复那两次没有 request-end
            expect(agent.history.filter(message => message.role === 'error')).toHaveLength(1)
        }
    })

    test('不说话只调工具、只有思考、文字工具模式只写调用：都算有内容，不重试', async () => {
        const dir = await tools({ 'a.ts': tool('a', 'return 1') })
        const only = script([{ calls: [{ name: 'a', id: 'a1' }] }, { text: '好' }])
        await Agent.create({ model: only.model, tools: dir, retry: { baseDelay: 0 }, loop: { idleRounds: 1 } }).send('hi')
        expect(only.calls.length).toBe(2)
        const thought = script([{ reasoning: '想想' }, { text: '好' }])
        await Agent.create({ model: thought.model, tools: dir, request: { stream: false }, retry: { baseDelay: 0 }, loop: { idleRounds: 2 } }).send('hi')   // 只有思考、没调工具：算一轮 idle，第二轮才结束
        expect(thought.calls.length).toBe(2)
        const texty = script([{ text: '<tool_call>{"name":"a","arguments":{"x":1}}</tool_call>' }, { text: '好' }])
        await Agent.create({ model: texty.model, tools: dir, request: { textTools: true }, retry: { baseDelay: 0 }, loop: { idleRounds: 1 } }).send('hi')
        expect(texty.calls.length).toBe(2)
    })
})

describe('写回与判断的容错（issue #58）', () => {
    const usage = { inputTokens: { total: 1, noCache: 1, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 5, text: 5, reasoning: 0 } }

    test('事故复刻：assistant 回复混着坏内容块（非字符串 text），坏块丢掉、消息照写，循环不死', async () => {
        let n = 0
        const model = new MockLanguageModelV4({
            doGenerate: async () => {
                n += 1
                // 第一轮：gemini 式的坏块回复——旧版 append 在这抛 TypeError，整个 send 当场死掉；第二轮：正常收尾。
                return { content: n === 1 ? [{ type: 'text', text: '好' }, { type: 'text', text: 123 }] : [{ type: 'text', text: '完' }], finishReason: { unified: 'stop', raw: undefined }, usage, warnings: [] } as any
            },
        })
        const agent = Agent.create({ model, request: { stream: false }, loop: { idleRounds: 2 } })
        const answer = await agent.send('hi')
        expect(answer).toMatchObject({ reason: 'no-tool', text: '完', steps: 2 })     // send 正常结束，不再 reject
        const assistants = agent.history.filter(message => message.role === 'assistant')
        expect(assistants[0].content).toEqual([{ type: 'text', text: '好' }])          // 坏块丢掉、好块留下
        expect(agent.history.filter(message => message.role === 'error')).toHaveLength(0)
    })

    test('第 5–8 步任何一步抛错：记一条 error、这一轮结束回到开头，send 不 reject', async () => {
        const dir = await tools({ 'a.ts': tool('a', 'return 1') })
        const { model } = script([{ calls: [{ name: 'a', id: '1' }] }, { text: '好' }])
        const agent = Agent.create({ model, tools: dir, request: { stream: false }, loop: { idleRounds: 1 } })
        // 下毒 config.loop：第一次被 decide 读到就抛（模拟写回 / 执行 / 判断炸掉），之后恢复正常。
        let poisoned = true
        agent.config = new Proxy({ ...agent.config }, {
            get(target, prop, receiver) {
                if (prop === 'loop' && poisoned) { poisoned = false; throw new TypeError('判断炸了') }
                return Reflect.get(target, prop, receiver)
            },
        })
        const answer = await agent.send('hi')
        // 第一轮调工具照常跑完；第二轮 decide 抛错 → 记 error → 回到开头；第三轮正常结束。
        expect(answer).toMatchObject({ reason: 'no-tool', text: '好', steps: 3 })
        const errors = agent.history.filter(message => message.role === 'error')
        expect(errors).toHaveLength(1)
        expect(errors[0].content).toContain('判断炸了')
    })
})
