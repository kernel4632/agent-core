/*
shape：把工具的任意返回值整理成"能写进 history、能发给模型"的 AI SDK 工具输出块。整个项目只有这一份输出成形逻辑。
verify：工具对象的契约校验。两者都是"工具对象长什么样"的规则，子进程（工具文件）和主进程（loop、tools/run）共用这一份。
define：恒等包装，只为让 TypeScript 从 zod parameters 推导出 run 的参数类型（见文件底部）。

调用示例：
    const tool = verify(agent.tools[0])                                   // loop 每轮：通过就拿到这一刻的快照，不通过抛错说明原因
    const tool = verify(module.default, `工具文件 ${path}`)               // 子进程：检查工具文件的默认导出
    await shape(await tool.run(args, context), { limit: 20000, toModelOutput: tool.toModelOutput, input: args, toolCallId })

规则：
1. 返回值可以是 { output, stop } 包装（stop:true 是工具"要求结束循环"的约定），也可以直接是值；
2. 工具自带 toModelOutput 时优先用它（可以是 async）；
3. 返回值自己就是成形的输出块（type 是 text / json / content / error-text / error-json / execution-denied）→ 原样；
   图片等媒体只能这样返回：{ type:'content', value:[{ type:'file', mediaType, data:{ type:'data', data } }] }；
4. 空返回 → 一句交代，让模型知道工具跑成功了；字符串 → text 块；Error → error-text 块；其余 → json 块；
5. 只留纯 JSON：二进制转 base64、Date 变字符串，循环引用这类序列化不了的值变成 error-text，保证子进程能把结果传回来；
6. 校验形状：text 要字符串 value、json 要有 value、content 要数组且每个部件都过
   history.check——不合法就变成一条正常的工具失败。history 只增不删，一个 AI SDK 拒收的块写进去会让之后每次请求都发不出去；
7. 超过 limit 字符时截断：保留开头 70% 和结尾 30%（报错、汇总通常在日志末尾），中间注明省略了多少并提示缩小范围；
   content 块里的文字部件同样截断，媒体部件不动。limit 缺省 = 不截断。
不导入 tools 以外的能力模块，只导入下层的 history（check / PARTS）；没有模块级可变状态。
*/

import type { JSONSchema7 } from 'ai'
import type { Tool, ToolParameters } from '../types.ts'
import { schema, zod } from '../utils/schema.ts'
import { PARTS, check } from '../history.ts'

// AI SDK 认得的输出块类型：工具直接返回成形的块时，认出来才不会再给它套一层 json。
const BLOCK = new Set(['text', 'json', 'content', 'error-text', 'error-json', 'execution-denied'])

// shape 的产物：output 是可安全序列化的输出块；stop 表示工具要求结束；truncated 表示被截断过。
export interface Shaped { output: { type: string; value?: unknown; reason?: string }; stop?: boolean; truncated?: boolean }

/*
shape：按文件头的规则整理一个返回值。
toModelOutput 自己抛错、输出形状不合法时，把原因当作结果返回（error-text），不让成形这一步打断整轮。
*/
export async function shape(
    value: unknown,
    options: { limit?: number; toModelOutput?: Tool['toModelOutput']; input?: unknown; toolCallId?: string } = {},
): Promise<Shaped> {
    const limit = options.limit ?? Infinity
    const wrapper = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : null
    const stop = wrapper?.stop === true                                   // { stop: true } 或 { output, stop: true }
    const inner = wrapper && 'output' in wrapper ? wrapper.output : stop ? undefined : value // 只有 stop 标记、没有 output 时当空返回。
    let output: any
    try {
        output = options.toModelOutput ? await options.toModelOutput({ output: inner, input: options.input, toolCallId: options.toolCallId ?? '' })
            : inner && typeof inner === 'object' && BLOCK.has((inner as any).type) ? inner          // 工具自己给了成形的块（图片、多模态结果走这条路）。
            : inner instanceof Error ? { type: 'error-text', value: inner.message || String(inner) }
            : inner === undefined || inner === null || inner === '' ? { type: 'text', value: '工具执行成功，但没有输出' }
            : typeof inner === 'string' ? { type: 'text', value: inner }
            : { type: 'json', value: inner }
        if (!output || typeof output !== 'object' || !BLOCK.has(output.type)) output = { type: 'json', value: output ?? null } // toModelOutput 返回了裸值：兜成 json。
        // 只留纯 JSON：二进制转 base64，循环引用会在这里抛错、变成一条正常的工具失败。
        output = JSON.parse(JSON.stringify(output, (_key, one) => one instanceof ArrayBuffer ? Buffer.from(new Uint8Array(one)).toString('base64') : one instanceof Uint8Array ? Buffer.from(one).toString('base64') : one))
        // 形状校验：每种块该有的字段都在，content 的每个部件都认得、形状合法。
        const problem = (output.type === 'text' || output.type === 'error-text') && typeof output.value !== 'string' ? `${output.type} 输出块必须有字符串 value`
            : (output.type === 'json' || output.type === 'error-json') && output.value === undefined ? `${output.type} 输出块必须有 value`
            : output.type === 'execution-denied' && output.reason !== undefined && typeof output.reason !== 'string' ? 'execution-denied 输出块的 reason 必须是字符串'
            : output.type !== 'content' ? null
            : !Array.isArray(output.value) ? 'content 输出块的 value 必须是数组'
            : output.value.map((part: any) => PARTS.has(part?.type) ? check(part) : `content 块里的 ${JSON.stringify(part?.type)} 部件不合法，只能是 ${[...PARTS].join(' / ')}`).find(Boolean) ?? null
        if (problem) output = { type: 'error-text', value: `工具输出不合法：${problem}` }
    } catch (error) {
        output = { type: 'error-text', value: `工具输出无法整理：${(error as Error)?.message ?? String(error)}` }
    }
    // 截断：文字块直接截；json 块序列化后超长就改成截断过的文字（截断的 JSON 不再是合法 JSON）；content 只截文字部件。
    let truncated = false
    const cut = (text: string) => {
        if (!Number.isFinite(limit) || text.length <= limit) return text
        truncated = true
        const head = Math.floor(limit * 0.7), tail = Math.floor(limit * 0.3) // limit 很小时 tail 可能是 0：slice(-0) 会返回整段，单独挡掉。
        return `${text.slice(0, head)}\n\n……[输出过长，中间省略 ${text.length - head - tail} 个字符。请缩小范围或分页重新获取]……\n\n${tail ? text.slice(-tail) : ''}`
    }
    if (output.type === 'text' || output.type === 'error-text') output = { ...output, value: cut(output.value) }
    else if (output.type === 'json' || output.type === 'error-json') {
        const text = JSON.stringify(output.value)
        const short = cut(text)
        if (short !== text) output = { type: output.type === 'json' ? 'text' : 'error-text', value: short }
    } else if (output.type === 'content') output = { ...output, value: output.value.map((part: any) => part.type === 'text' ? { ...part, text: cut(part.text) } : part) }
    return { output, ...(stop ? { stop } : {}), ...(truncated ? { truncated } : {}) }
}

/*
verify：校验工具对象 { name, description, parameters, run, timeout?, toModelOutput? }。
name / description 必须是非空字符串，parameters 收 JSON Schema（type 为 object）或 zod schema（当场转成 JSON Schema），
run 必须是函数，timeout 若有必须是正数。
通过就返回这一刻的快照：name / description / parameters 只在这里读一次（它们可能是 getter，每次读都可能重读文件、甚至抛错），
快照里的 parameters 一定是 JSON Schema（zod 写的已转好），run / toModelOutput 绑回原对象（工具里用 this 也照常）。
不通过抛出说明哪一项不对的错误；getter 自己抛的错原样往外抛。
*/
// verify 的产物：parameters 已确保是 JSON Schema，可以直接进估算和请求。
export type Verified = Omit<Tool, 'parameters'> & { parameters: JSONSchema7 }

export function verify(value: unknown, where?: string): Verified {
    if (!value || typeof value !== 'object') throw new TypeError(`${where ?? '工具'}：不是一个工具对象`)
    const tool = value as Partial<Tool>
    const { name, description, parameters, run, timeout, toModelOutput } = tool
    const label = where ?? `工具 ${typeof name === 'string' && name ? name : '（没有名字）'}`
    const problem = typeof name !== 'string' || !name.trim() ? 'name 必须是非空字符串'
        : typeof description !== 'string' || !description.trim() ? 'description 必须是非空字符串'
        : !parameters || typeof parameters !== 'object' ? 'parameters 必须是 type 为 object 的 JSON Schema 或 zod schema'
        : typeof run !== 'function' ? 'run 必须是函数'
        : timeout !== undefined && !(typeof timeout === 'number' && timeout > 0) ? 'timeout 必须是正数（毫秒）'
        : toModelOutput !== undefined && typeof toModelOutput !== 'function' ? 'toModelOutput 必须是函数'
        : null
    if (problem) throw new TypeError(`${label}：${problem}`)
    // parameters 的两种写法在这里汇合：zod schema 当场转成 draft-7 JSON Schema（模型只认 JSON Schema），JSON Schema 原样。
    // 两种转完根都必须是 object——工具调用的参数是对象。
    const isZod = zod(parameters as object)
    let json: JSONSchema7
    if (isZod) {
        try { json = schema(parameters as ToolParameters) }
        catch (error) { throw new TypeError(`${label}：parameters 是 zod schema，但转不成 JSON Schema：${(error as Error)?.message ?? String(error)}`) }
        if (json.type !== 'object') throw new TypeError(`${label}：zod schema 的根必须是 object（工具调用的参数是对象），转出来是 ${JSON.stringify(json.type)}`)
    } else {
        json = parameters as JSONSchema7
        if (json.type !== 'object') throw new TypeError(`${label}：parameters 必须是 type 为 'object' 的 JSON Schema（或 zod schema）`)
    }
    return { name: name!, description: description!, parameters: json, run: run!.bind(tool), ...(timeout ? { timeout } : {}), ...(toModelOutput ? { toModelOutput: toModelOutput.bind(tool) } : {}) }
}

/*
define：恒等包装，只为让 TypeScript 从 parameters 里的 zod schema 推导出 run 的参数类型：
    const search = Agent.Tool.define({ name: 'search', description: '搜索', parameters: z.object({ q: z.string() }), run: async (args) => web.search(args.q) })
    // args 自动是 { q: string }
包不包都行：显式标 Tool<具体 zod schema> 也能推导；裸写 Tool 时 run 的参数是 any（JSON Schema 本来就推不出来）。
*/
export function define<Parameters extends ToolParameters>(tool: Tool<Parameters>): Tool<Parameters> { return tool }
