/*
能力模块的单元测试：上下文压缩覆盖规则（until）、history 规则、文字工具解析、
输出成形、token 估算与校准、decide。这些都是纯函数（或只改传进去的对象），不起进程、不问模型。
*/

import { describe, test } from 'node:test'
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { expect } from './expect.ts'
import type { Message, State } from '../src/types.ts'
import { build } from '../src/context/build.ts'
import { append, record, turns, unanswered } from '../src/history.ts'
import { parse } from '../src/model/text-tools/parse.ts'
import { describe as describeTools } from '../src/model/text-tools/describe.ts'
import { shape, verify, define } from '../src/tools/shape.ts'
import { z } from 'zod'
import { calibrate, current, estimate } from '../src/utils/tokens.ts'
import { decide } from '../src/loop/decide.ts'
import { classify, tell } from '../src/utils/errors.ts'
import { retry } from '../src/utils/retry.ts'
import { configure } from '../src/model/configure.ts'
import { ask } from '../src/model/ask.ts'

// 造一个 State：只填 build 用得到的字段。
const stateOf = (history: Message[], config: Record<string, unknown> = {}): State => ({
    id: 't', config: { model: 'm', ...config } as any, history, tools: [], contextRatio: undefined, ratios: {},
    internal: { controller: null, running: null, warned: new Set() },
})
// 造一段历史：n 个用户回合（每个回合一问一答），然后一条总结，再一个新回合。
const withSummary = (n: number, size = 10) => {
    const history: Message[] = []
    for (let i = 1; i <= n; i += 1) {
        history.push({ id: `u${i}`, role: 'user', content: `问${i}` + '字'.repeat(size) })
        history.push({ id: `a${i}`, role: 'assistant', content: [{ type: 'text', text: `答${i}` }] })
    }
    history.push({ id: 'c', role: 'compact', content: '总结正文' })
    history.push({ id: 'u-new', role: 'user', content: '新问题' })
    return history
}
const texts = (messages: any[]) => messages.map(message => typeof message.content === 'string' ? message.content.slice(0, 3) : message.content[0].text.slice(0, 3))
// 起一个本地假模型服务：每个请求把 body 收进 bodies，回固定 JSON。node:http 版，port 0 自动分配。
const fakeServer = (answer: unknown, bodies: any[]) => {
    const server = createServer(async (req, res) => {
        const chunks: Buffer[] = []
        for await (const c of req) chunks.push(c)
        bodies.push(JSON.parse(Buffer.concat(chunks).toString() || 'null'))
        res.setHeader('content-type', 'application/json')
        res.end(JSON.stringify(answer))
    })
    return new Promise<{ port: number; close: () => void }>(resolve => {
        server.listen(0, () => resolve({ port: (server.address() as any).port, close: () => { server.closeAllConnections(); server.close() } }))
    })
}

describe('context/build', () => {
    test('没有 until 的总结覆盖它前面的全部原文；总结后的原文保留；总结折进 system', () => {
        const history = withSummary(3)
        history.push({ id: 'e', role: 'error', content: '宿主记录' })
        const built = build(stateOf(history), {})
        const text = JSON.stringify(built.messages)
        expect(built.system).toContain('总结正文')
        expect(text).not.toContain('问1')
        expect(text).not.toContain('问3')
        expect(text).toContain('新问题')
        expect(built.messages.some((message: any) => message.role === 'compact' || message.role === 'error')).toBe(false)
        expect(text).not.toContain('宿主记录')
    })

    test('until 之后、总结之前没被压掉的原文仍原样发出', () => {
        const history: Message[] = [
            { id: 'u1', role: 'user', content: '前面已压' },
            { id: 'a1', role: 'assistant', content: [{ type: 'text', text: '答前' }] },
            { id: 'u2', role: 'user', content: '后面留下' },
            { id: 'a2', role: 'assistant', content: [{ type: 'text', text: '答后' }] },
            { id: 'c', role: 'compact', content: '总结正文', until: 'a1' },
            { id: 'u3', role: 'user', content: '总结之后' },
        ]
        const text = JSON.stringify(build(stateOf(history), {}).messages)
        expect(text).not.toContain('前面已压')
        expect(text).toContain('后面留下')
        expect(text).toContain('答后')
        expect(text).toContain('总结之后')
    })

    test('思考块：build 不摘思考，是否回传由 ask 处理', () => {
        const history: Message[] = [
            { id: 'u', role: 'user', content: '问' },
            { id: 'a', role: 'assistant', content: [{ type: 'reasoning', text: '想法' }, { type: 'text', text: '答' }] },
            { id: 'b', role: 'assistant', content: [{ type: 'reasoning', text: '只有想法' }] },
        ]
        expect(JSON.stringify(build(stateOf(history), {}).messages)).toContain('想法')
        expect(build(stateOf(history), {}).messages).toHaveLength(3)
    })

    test('媒体：没开的类型换成占位文字（不报错、不改 history），开了的原样发；字符串网址变回 URL；工具结果里的同样处理', () => {
        const png = { type: 'file', mediaType: 'image/png', data: { type: 'data', data: 'aGk=' } }
        const history: Message[] = [
            { id: 'u', role: 'user', content: [{ type: 'text', text: '看图' }, png, { type: 'file', mediaType: 'IMAGE/PNG', data: { type: 'url', url: 'https://x.test/a.png' } },
                { type: 'file', mediaType: 'audio/wav', data: { type: 'url', url: 'data:audio/wav;base64,aGk=' } }, { type: 'file', mediaType: 'application/pdf', filename: 'a.pdf', data: { type: 'data', data: 'aGk=' } }] as any },
            { id: 'a', role: 'assistant', content: [{ type: 'tool-call', toolCallId: 't', toolName: 'shot', input: {} }] },
            { id: 'r', role: 'tool', content: [{ type: 'tool-result', toolCallId: 't', toolName: 'shot', output: { type: 'content', value: [{ type: 'text', text: '截图' }, png] } }] as any },
        ]
        const snapshot = JSON.stringify(history)
        const off = build(stateOf(history), {}).messages as any[]
        expect(off[0].content.map((part: any) => part.type)).toEqual(['text', 'text', 'text', 'text', 'text'])
        expect(off[0].content[2].text).toContain('图片')                                // 媒体类型不分大小写
        expect(off[0].content[4].text).toContain('a.pdf')
        expect(off[2].content[0].output.value[1].text).toContain('未开启图片输入')
        expect(JSON.stringify(history)).toBe(snapshot)                                 // history 原样不动，换个模型原件照常发出
        const on = build(stateOf(history, { media: { image: true, audio: true, file: true } }), {}).messages as any[]
        const [, bare, link, audio, pdf] = on[0].content
        expect(bare).toEqual(png)
        expect(link.data.url).toBeInstanceOf(URL)                                      // 存成 JSON 后变成字符串的网址恢复成 URL
        expect(audio.data.url).toBeInstanceOf(URL)
        expect(pdf).toEqual({ type: 'file', mediaType: 'application/pdf', filename: 'a.pdf', data: { type: 'data', data: 'aGk=' } })
        expect(on[2].content[0].output.value[1]).toEqual(png)
    })

    test('媒体开关关了就一个字节的 base64 都不发，估算也不带媒体', () => {
        const big = 'QUJD'.repeat(250_000)                                              // 约 1MB 的 base64
        const image = { type: 'file', mediaType: 'image/jpeg', data: { type: 'data', data: big } }
        const history: Message[] = [
            { id: 'a', role: 'assistant', content: [{ type: 'tool-call', toolCallId: '1', toolName: 'view', input: {} }] },
            { id: 'r', role: 'tool', content: [{ type: 'tool-result', toolCallId: '1', toolName: 'view', output: { type: 'content', value: [{ type: 'text', text: '截图' }, image] } }] } as any,
            { id: 'u', role: 'user', content: [image] } as any,
        ]
        const off = build(stateOf(history, { media: { image: false } }), {})
        expect(JSON.stringify(off.messages)).not.toContain(big.slice(0, 100))
        expect(JSON.stringify(off.messages)).toContain('未开启图片输入')
        expect(off.media).toBe(0)                                                       // 占位文字不再算媒体
        expect(off.tokens).toBeLessThan(1000)
        const on = build(stateOf(history, { media: { image: true } }), {})
        expect(JSON.stringify(on.messages)).toContain(big.slice(0, 100))                // 开了就发真的图
        expect(on.media).toBe(2)
    })

    test('发不出去的消息跳过并只提醒一次；工具结果留在 history 原来的位置', () => {
        const history: Message[] = [
            { id: 'u', role: 'user', content: '问' },
            { id: 's', role: 'system', content: '旧系统提示' } as any,
            { id: 'n', role: 'user', content: null } as any,
            { id: 'a', role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'x', toolName: 't', input: {} }, { type: 'tool-call', toolCallId: 'y', toolName: 't', input: {} }] },
            { id: 'b', role: 'assistant', content: [{ type: 'text', text: '中间插了一句' }] },
            { id: 'ry', role: 'tool', content: [{ type: 'tool-result', toolCallId: 'y', toolName: 't', output: { type: 'text', value: 'Y' } }] },
            { id: 'rx', role: 'tool', content: [{ type: 'tool-result', toolCallId: 'x', toolName: 't', output: { type: 'text', value: 'X' } }] },
            { id: 'orphan', role: 'tool', content: [{ type: 'tool-result', toolCallId: 'z', toolName: 't', output: { type: 'text', value: 'Z' } }] },
        ]
        const warnings: string[] = []
        const state = stateOf(history)
        const built = build(state, {}, event => { if (event.type === 'warning') warnings.push(event.message) })
        build(state, {}, event => { if (event.type === 'warning') warnings.push(event.message) }) // 第二轮不再重复提醒
        expect(warnings).toHaveLength(2)
        expect(warnings[0]).toContain('config.system')
        expect(built.messages.map(message => message.role)).toEqual(['user', 'assistant', 'assistant', 'tool', 'tool', 'tool'])
        expect(built.messages.filter(message => message.role === 'tool').flatMap(message => (message.content as any[]).map(part => part.toolCallId))).toEqual(['y', 'x', 'z'])
    })

    test('服务端工具的调用和写在 assistant 里的结果都留着，不因为没有单独的 tool 消息被删', () => {
        const history: Message[] = [
            { id: 'u', role: 'user', content: '问' },
            { id: 'a', role: 'assistant', request: { model: 'm', start: 1, duration: 2 }, content: [
                { type: 'reasoning', text: '想', start: 3, end: 8 },
                { type: 'tool-call', toolCallId: 'srv', toolName: 'web_search', input: {}, providerExecuted: true },
                { type: 'tool-result', toolCallId: 'srv', toolName: 'web_search', output: { type: 'json', value: { q: 'x' } } },
            ] } as any,
        ]
        const sent = JSON.stringify(build(stateOf(history), {}).messages)
        expect(sent).toContain('srv')
        expect(sent).toContain('providerExecuted')
        expect(sent).toContain('"start":3')
        expect(sent).toContain('"request"')
    })

    test('超过 maxContextTokens × compactThreshold 时 over 为 true', () => {
        const compacted = withSummary(3)
        compacted[0] = { id: 'u1', role: 'user', content: '字'.repeat(2000) }                          // 大的是总结前的旧回合（本次输入总会保留，所以不能是它）
        expect(build(stateOf(compacted, { maxContextTokens: 1000 }), {}).over).toBe(false)             // 压缩后的上下文很小
        expect(build(stateOf([{ id: 'u', role: 'user', content: '字'.repeat(2000) }], { maxContextTokens: 1000 }), {}).over).toBe(true)
    })
})

describe('history', () => {
    test('append 补 id、原地追加、拒收坏消息', () => {
        const history: Message[] = []
        const message = append(history, { role: 'user', content: 'hi' })
        expect(history[0]).toBe(message)
        expect(message.id).toBeString()
        expect(() => append(history, { role: 'user', content: '  ' })).toThrow()
        expect(() => append(history, { role: 'system', content: 'x' } as any)).toThrow()
        expect(() => append(history, { role: 'compact', content: [] } as any)).toThrow()
    })

    test('append 净化坏消息（issue #58）：assistant 空串按空数组记，坏内容块逐个丢掉、好的留下', () => {
        const history: Message[] = []
        const empty = append(history, { role: 'assistant', content: '' })
        expect(empty.content).toEqual([])                                        // 只思考没正文的回复：消息不丢，按合法的空形状记
        expect(append(history, { role: 'assistant', content: '  ' }).content).toEqual([])
        const mixed = append(history, { role: 'assistant', content: [{ type: 'text', text: '好' }, { type: 'text', text: 123 } as any, { type: 'file', mediaType: 999 } as any] })
        expect(mixed.content).toEqual([{ type: 'text', text: '好' }])             // 坏块丢掉，好块留下
        expect(history).toHaveLength(3)
    })

    test('record 接住校验失败：跳过 + warning + 返回 null，warned 去重同一条只警告一次（issue #58）', async () => {
        const history: Message[] = []
        const events: any[] = []
        const warned = new Set<string>()
        expect(await record(history, { role: 'user', content: '  ' }, event => events.push(event), warned)).toBe(null)
        expect(history).toHaveLength(0)                                          // 没写进去
        expect(await record(history, { role: 'user', content: '  ' }, event => events.push(event), warned)).toBe(null)
        expect(events.filter(event => event.type === 'warning')).toHaveLength(1)  // 同一条原因只警告一次
        expect(events[0].message).toContain('未通过校验')
        const written = await record(history, { role: 'user', content: 'hi' }, event => events.push(event), warned)
        expect(written?.content).toBe('hi')
        expect(history).toHaveLength(1)
    })

    test('turns 按轮切分：user 一轮，assistant 连同它的多个工具结果一轮；unanswered 找出没有结果的调用', () => {
        const history: Message[] = [
            { id: '0', role: 'assistant', content: [{ type: 'text', text: '开场白' }] },
            { id: '1', role: 'user', content: 'a' },
            { id: '2', role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'x', toolName: 't', input: {} }, { type: 'tool-call', toolCallId: 'y', toolName: 't', input: {} }] },
            { id: '3', role: 'tool', content: [{ type: 'tool-result', toolCallId: 'x', toolName: 't', output: { type: 'text', value: 'ok' } }] },
        ]
        expect(turns(history).map(turn => turn.length)).toEqual([1, 1, 2])
        expect(unanswered(history).map(call => call.toolCallId)).toEqual(['y'])
        const server: Message[] = [{ id: 'a', role: 'assistant', content: [
            { type: 'tool-call', toolCallId: 'srv', toolName: 'web_search', input: {}, providerExecuted: true },
            { type: 'tool-result', toolCallId: 'srv', toolName: 'web_search', output: { type: 'json', value: {} } },
        ] } as any]
        expect(unanswered(server)).toEqual([])
    })
})

describe('文字工具', () => {
    const spec = describeTools({ add: { description: '加法', parameters: { type: 'object', properties: { a: { type: 'number' } } } } })!

    test('认 <tool_call> JSON 块（含坏 JSON 修复）、工具名标签、已注册工具的 JSON 代码块；丢弃编造的 tool_result', () => {
        expect(parse('<tool_call>{"name":"add","arguments":{"a":1,}}</tool_call>', spec).calls[0]).toMatchObject({ toolName: 'add', input: { a: 1 } })
        expect(parse('<add><a>7</a></add>', spec).calls[0]!.input).toEqual({ a: 7 })
        expect(parse('<tool_call>add\n{"a": 1, "b": 2}\n</tool_call>', spec).calls[0]).toMatchObject({ toolName: 'add', input: { a: 1, b: 2 } }) // glm-flash 实录的写法
        expect(parse('<tool_call>\n{"name":"add","arguments":{"a":1,"b":', spec).calls[0]).toMatchObject({ toolName: 'add', input: {}, invalid: expect.stringContaining('没写完') }) // gemini 实录：被 maxTokens 截断
        expect(parse('<tool_call>{"name":"add","arguments":{"a":1}}', spec).calls[0]).toMatchObject({ input: { a: 1 } })  // 只缺闭合标签：照常认
        expect(parse('```json\n{"name":"add","arguments":{"a":2}}\n```', spec).calls).toHaveLength(1)
        expect(parse('```json\n{"name":"other","arguments":{}}\n```', spec).calls).toHaveLength(0)
        const faked = parse('先算 <tool_call>{"name":"add","arguments":{"a":1}}</tool_call><tool_result>2</tool_result>', spec)
        expect(faked.text).toBe('先算')
        expect(faked.calls).toHaveLength(1)
    })
})

describe('tools/shape', () => {
    test('媒体只认成形的 content 块：裸媒体、MCP 风格结果都当普通 json，不再转换', async () => {
        const file = { type: 'file', mediaType: 'image/jpeg', data: { type: 'data', data: 'aGk=' } }
        expect((await shape({ type: 'content', value: [{ type: 'text', text: 'x' }, file] })).output).toEqual({ type: 'content', value: [{ type: 'text', text: 'x' }, file] })
        expect((await shape({ content: [{ type: 'image', data: 'aGk=', mimeType: 'image/jpeg' }] })).output.type).toBe('json')
        expect((await shape(file)).output.type).toBe('json')
        expect((await shape({ type: 'content', value: [{ type: 'image', image: 'aGk=' }] })).output.type).toBe('error-text')       // 旧写法：工具输出不合法
        expect((await shape({ type: 'content', value: [{ type: 'file', mediaType: 'image/png', data: 'aGk=' }] })).output.type).toBe('error-text') // data 必须是标签对象
    })

    test('字符串 / 对象 / 空值 / 成形块 / stop 包装 / 截断', async () => {
        expect((await shape('hi')).output).toEqual({ type: 'text', value: 'hi' })
        expect((await shape({ a: 1 })).output).toEqual({ type: 'json', value: { a: 1 } })
        expect((await shape(undefined)).output.type).toBe('text')
        expect((await shape({ type: 'error-text', value: '坏' })).output).toEqual({ type: 'error-text', value: '坏' })
        expect(await shape({ output: '完成', stop: true })).toMatchObject({ output: { type: 'text', value: '完成' }, stop: true })
        const cyclic: any = {}; cyclic.self = cyclic
        expect((await shape(cyclic)).output.type).toBe('error-text')
    })

    test('形状不合法的成形块转成说明错误；截断保留头 70%、尾 30% 并说明省略了多少；默认不截断', async () => {
        expect((await shape({ type: 'content', value: [{ type: 'image' }] })).output).toMatchObject({ type: 'error-text', value: expect.stringContaining('工具输出不合法') })
        expect((await shape({ type: 'text', value: 1 })).output.type).toBe('error-text')
        const text = 'a'.repeat(70) + 'b'.repeat(30) + 'c'.repeat(100)
        expect((await shape(text)).output.value).toBe(text)                                     // 默认不截断
        const long = await shape('H'.repeat(70) + 'm'.repeat(100) + 'T'.repeat(30), { limit: 100 })
        expect(long.truncated).toBe(true)
        expect(String(long.output.value)).toStartWith('H'.repeat(70) + '\n')
        expect(String(long.output.value)).toEndWith('\n' + 'T'.repeat(30))
        expect(String(long.output.value)).toContain('省略 100 个字符')
        const json = await shape({ big: 'x'.repeat(200) }, { limit: 50 })
        expect(json.output.type).toBe('text')                                                   // json 截断后只能是文字
        const content = await shape({ type: 'content', value: [{ type: 'text', text: 'y'.repeat(200) }] }, { limit: 50 })
        expect(String((content.output.value as any[])[0].text)).toContain('省略')
    })

    test('verify 收 zod parameters：当场转成 draft-7 JSON Schema；JSON Schema 原样；根不是 object 的挡下（#55）', () => {
        const search = verify({ name: 'search', description: '搜索', parameters: z.object({ q: z.string(), n: z.number().optional() }), run: async () => 1 })
        expect(search.parameters).toMatchObject({ type: 'object', properties: { q: { type: 'string' }, n: { type: 'number' } }, required: ['q'] })
        expect((search.parameters as any)._zod).toBeUndefined()                          // 快照是纯 JSON Schema，没有 zod 内部结构
        const plain = verify({ name: 'p', description: 'd', parameters: { type: 'object', properties: { x: { type: 'string' } } }, run: async () => 1 })
        expect(plain.parameters).toMatchObject({ type: 'object' })
        expect(() => verify({ name: 's', description: 'd', parameters: z.string(), run: async () => 1 })).toThrow(/根必须是 object/)
        expect(() => verify({ name: 'b', description: 'd', parameters: { type: 'string' }, run: async () => 1 })).toThrow(/JSON Schema/)
        expect(() => verify({ name: 'm', description: 'd', parameters: z.map(z.string(), z.number()), run: async () => 1 })).toThrow(/转不成 JSON Schema/)
    })

    test('define 恒等包装：对象原样返回；run 的参数类型从 zod 推导（推导本身由 tsc 验证）', async () => {
        const search = define({
            name: 'search', description: '搜索', parameters: z.object({ q: z.string() }),
            run: async (args) => { const inferred: { q: string } = args; return inferred.q.toUpperCase() },   // args 推导成 { q: string }：推歪了这里编译就不过
        })
        expect(define(search)).toBe(search)
        expect(await search.run({ q: 'ab' }, { signal: new AbortController().signal, toolCallId: 'c', onOutput: () => {} })).toBe('AB')
    })
})

describe('utils', () => {
    test('估算：媒体按块计；比例键只用模型名，学到的优先于冷启动值', () => {
        expect(estimate({ type: 'file', mediaType: 'image/png', data: { type: 'data', data: 'x'.repeat(100000) } }, 0.6).tokens).toBeLessThan(1300)
        const ratios: Record<string, number> = {}
        expect(current(ratios, 'gpt')).toEqual({ ratio: 0.6, source: 'default' })
        expect(current(ratios, 'gpt', 0.4)).toEqual({ ratio: 0.4, source: 'host' })
        calibrate(ratios, 'gpt', 'x'.repeat(1000), 300)
        expect(Object.keys(ratios)).toEqual(['gpt'])
        expect(current(ratios, 'gpt', 0.4)).toEqual({ ratio: ratios.gpt!, source: 'usage' })
    })

    test('校准：被污染的比例不会死锁，单次尖峰只拉动 30%', () => {
        const payload = 'x'.repeat(1000)                                             // 1000 个字符，真实用量 = 字符数 × 真实比例
        const poisoned: Record<string, number> = { gpt: 2 }                         // 旧版 3 倍离群丢弃会让它永远停在 2
        let last = 2
        for (let i = 0; i < 12; i += 1) {
            const next = calibrate(poisoned, 'gpt', payload, 450)                   // 真实比例 0.45
            expect(next).toBeLessThan(last)                                         // 每次都在往真实值靠，不再原地不动
            last = next
        }
        expect(last).toBeLessThan(0.5)
        const spike: Record<string, number> = { gpt: 0.45 }
        expect(calibrate(spike, 'gpt', payload, 5000)).toBeCloseTo(0.45 * 0.7 + 2 * 0.3, 5) // 夹到 2 的尖峰：只拉到 0.915，不是 2
    })

    test('classify 按证据分类', () => {
        expect(classify({ statusCode: 429 })).toBe('limit')
        expect(classify({ statusCode: 400, message: 'maximum context length is 8192' })).toBe('overflow')
        expect(classify(new DOMException('x', 'AbortError'))).toBe('aborted')
        expect(classify(new TypeError('fetch failed'))).toBe('network')
        expect(classify(new DOMException('The operation timed out.', 'TimeoutError'))).toBe('timeout')               // Bun fetch 空闲超时（#47）
        expect(classify({ name: 'AI_APICallError', message: 'Cannot connect', cause: new DOMException('t', 'TimeoutError') })).toBe('timeout') // AI SDK 包了一层
        expect(classify({ statusCode: 400, message: 'prompt is too long: max_tokens_to_sample exceeded' })).toBe('overflow')
    })

    test('tell 吞掉同步抛错和异步拒绝；retry 认 shouldRetry，onRetry 带 maxTries', async () => {
        await tell(() => { throw new Error('坏') }, 1)
        await tell(async () => { throw new Error('坏') }, 1)
        const seen: unknown[] = []
        let tries = 0
        const failing = () => { tries += 1; return Promise.reject(Object.assign(new Error('500'), { statusCode: 500 })) }
        await expect(retry(failing, { maxTries: 2, baseDelay: 1, onRetry: async info => { seen.push(info.maxTries); throw new Error('宿主回调坏了') } })).rejects.toThrow('500')
        expect(tries).toBe(3)
        expect(seen).toEqual([2, 2])
        tries = 0
        await expect(retry(failing, { baseDelay: 1, filter: { shouldRetry: () => false } })).rejects.toThrow('500')
        expect(tries).toBe(1)
    })

    test('configure：不带工具时去掉 toolChoice；anthropic 缓存标记合并进已有的 providerOptions', () => {
        const messages: any[] = [{ role: 'user', content: [{ type: 'text', text: 'hi', providerOptions: { anthropic: { citations: true } } }] }]
        const request = { model: 'claude', baseURL: 'http://x.test', protocol: 'anthropic' as const, provider: { toolChoice: 'required', temperature: 0 }, messages }
        expect(configure(request, '系统', messages, false).toolChoice).toBeUndefined()
        expect(configure(request, '系统', messages, true).toolChoice).toBe('required')
        const sent = configure(request, '系统', messages, false).messages as any[]
        expect(sent[0].content[0].providerOptions.anthropic).toEqual({ citations: true, cacheControl: { type: 'ephemeral' } })
    })

    test('responses 一律关 store、发全文而不是 item_reference；reasoning send 再请求加密思考（本地模拟）', async () => {
        const recorded = JSON.parse(await readFile(new URL('./fixtures/real/responses/gpt-sol-latest/text-generate.json', import.meta.url), 'utf8'))
        const answer = JSON.parse(recorded.exchanges[0].response.chunks.join(''))      // 真实回复，前面插一条带加密内容的思考条目
        answer.output.unshift({ type: 'reasoning', id: 'rs_2', encrypted_content: 'ENC2', summary: [] })
        const bodies: any[] = []
        const server = await fakeServer(answer, bodies)
        const messages: any[] = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: [
            { type: 'reasoning', text: '想过了', providerOptions: { openai: { itemId: 'rs_1', reasoningEncryptedContent: 'ENC' } } },
            { type: 'text', text: '你好', providerOptions: { openai: { itemId: 'msg_1' } } }] }, { role: 'user', content: '再说一次' }]
        const base = { model: 'gpt-5', baseURL: `http://127.0.0.1:${server.port}/v1`, apiKey: 'k', protocol: 'responses' as const, stream: false, messages, retry: { maxTries: 0 } }
        try {
            const reply = await ask({ ...base, reasoning: 'send', provider: { providerOptions: { openai: { include: ['file_search_call.results'] } } } })
            expect((reply.messages[0]!.content as any[])[0].providerOptions.openai).toMatchObject({ itemId: 'rs_2', reasoningEncryptedContent: 'ENC2' }) // 加密思考进 history
            await ask(base)
        } finally { server.close() }
        const [send, strip] = bodies
        expect([send.store, send.include]).toEqual([false, ['file_search_call.results', 'reasoning.encrypted_content']])
        expect(send.input[1]).toMatchObject({ type: 'reasoning', id: 'rs_1', encrypted_content: 'ENC', summary: [{ type: 'summary_text', text: '想过了' }] })
        expect(JSON.stringify(send.input)).not.toContain('item_reference')
        expect([strip.store, strip.include, JSON.stringify(strip.input).includes('item_reference')]).toEqual([false, ['reasoning.encrypted_content'], false]) // 默认 strip：同样关 store、发全文；AI SDK 见 store:false 会自己请求加密思考
    })

    test('chat 协议：工具结果里的图按多段内容发（role:tool + image_url），不再被转成 base64 文字；没开图片就只有占位文字、没有 base64（本地模拟）', async () => {
        const big = 'QUJD'.repeat(1000)
        const history: Message[] = [
            { id: 'u', role: 'user', content: '看截图' },
            { id: 'a', role: 'assistant', content: [{ type: 'tool-call', toolCallId: 't1', toolName: 'shot', input: {} }, { type: 'tool-call', toolCallId: 't2', toolName: 'note', input: {} }] },
            { id: 'r', role: 'tool', content: [
                { type: 'tool-result', toolCallId: 't1', toolName: 'shot', output: { type: 'content', value: [{ type: 'text', text: '截图' }, { type: 'file', mediaType: 'image/png', data: { type: 'data', data: big } }] } },
                { type: 'tool-result', toolCallId: 't2', toolName: 'note', output: { type: 'text', value: '纯文字结果' } }] },
        ]
        const answer = { id: 'c', object: 'chat.completion', created: 1, model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: '好' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }
        const bodies: any[] = []
        const server = await fakeServer(answer, bodies)
        const send = (media: Record<string, boolean>) => ask({ model: 'm', baseURL: `http://127.0.0.1:${server.port}/v1`, apiKey: 'k', protocol: 'chat', stream: false, retry: { maxTries: 0 }, messages: build(stateOf(history, { media }), {}).messages })
        try { await send({ image: true }); await send({ image: false }) } finally { server.close() }
        const [on, off] = bodies.map(body => body.messages.filter((message: any) => message.role === 'tool'))
        expect(on[0].content).toEqual([{ type: 'text', text: '截图' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${big}` } }]) // 多段内容，图是 image_url
        expect(on[1].content).toBe('纯文字结果')                                          // 没有媒体的文字结果仍是字符串
        expect(JSON.stringify(off)).not.toContain(big.slice(0, 100))                   // 没开图片：一个字节的 base64 都不发
        expect(off[0].content).toEqual([{ type: 'text', text: '截图' }, { type: 'text', text: expect.stringContaining('未开启图片输入') }])
        expect(off[1].content).toBe('纯文字结果')
    })

    test('decide：tool-stop 优先；没调工具默认就提醒；loop.isAnswerToolSplit 时第一次不提醒；到上限 no-tool', () => {
        const reply = { text: '', reasoning: '', toolCalls: [], usage: {} as any, request: { model: 'm', start: 0, duration: 0 }, messages: [] }
        const result = { toolCallId: 'x', toolName: 't', input: {}, output: {}, stop: true }
        expect(decide({ reply, results: [result], idle: 0 }, { model: 'm' })).toEqual({ action: 'end', reason: 'tool-stop' })
        expect(decide({ reply, results: [], idle: 1 }, { model: 'm', loop: { idleRounds: 3, idleReminder: '提醒' } })).toEqual({ action: 'remind', reminder: '提醒' })
        expect(decide({ reply, results: [], idle: 2 }, { model: 'm', loop: { idleRounds: 3, idleReminder: '提醒' } })).toEqual({ action: 'remind', reminder: '提醒' })
        expect(decide({ reply, results: [], idle: 1 }, { model: 'm', loop: { idleRounds: 3, isAnswerToolSplit: true } })).toEqual({ action: 'continue' })
        expect(decide({ reply, results: [], idle: 2 }, { model: 'm', loop: { idleRounds: 3, idleReminder: '提醒', isAnswerToolSplit: true } })).toEqual({ action: 'remind', reminder: '提醒' })
        expect(decide({ reply, results: [], idle: 1 }, { model: 'm' })).toEqual({ action: 'end', reason: 'no-tool' })
        expect(decide({ reply, results: [], idle: 1 }, { model: 'm', loop: { idleRounds: 1 } })).toEqual({ action: 'end', reason: 'no-tool' })
        expect(decide({ reply, results: [], idle: 9 }, { model: 'm', loop: { idleRounds: Infinity } })).toEqual({ action: 'remind', reminder: expect.any(String) })
    })
})
