/*
Agent：唯一的状态持有者。宿主能直接读写的状态都是实例上的公开字段，改完下一轮生效，不需要调任何"通知"方法。

调用示例：
    const weather = { name: 'weather', description: '查天气', parameters: { type: 'object', properties: { city: { type: 'string' } } },
        run: (args, { signal }) => fetch(`https://wttr.in/${args.city}?format=3`, { signal }).then(r => r.text()) }
    const agent = Agent.create({ model: 'gpt-4o', baseURL, apiKey, system: '你是一个助手。', tools: [weather, ...await Agent.Tool.load(['/plugins/a/'])] })
    const { reason, text, usage } = await agent.send('帮我做件事', { onEvent: e => render(e) })
    agent.tools = agent.tools.filter(tool => tool.name !== 'weather')     // 关掉一个工具：下一次请求就没有它
    agent.config = { ...agent.config, model: 'claude-sonnet-4' }          // 中途换模型：下一笔请求（含重试）生效
    const { stopped } = await agent.stop()                                 // 立即停下：循环收尾、history 补完后才返回
    await agent.compact()                                                 // 宿主点"压缩"：强制压缩一次
    const reply = await Agent.LLM.ask({ model, baseURL, apiKey, messages })  // 不建实例也能直接问模型

公开状态（宿主直接读写）：config、history、tools（工具对象数组）、contextRatio、ratios，以及 id。
方法统一是"名字.动词"、只用一个动词（send / stop / compact、LLM.ask、Tool.load），缩写全大写（LLM）。
核心只认工具对象，不认识文件路径和 MCP：读文件用 Agent.Tool.load，MCP 由宿主自己接成工具对象。
私有状态（#internal，不对外）：当前运行的取消器、当前运行、警告去重。
每个实例完全隔离，不共享任何可变状态；一个实例就是一段对话，核心里没有"会话"概念，要多段对话就 create 多个实例。

导入：loop/run（run）、loop/compact（compact）、history（record）、model/ask（挂到 Agent.LLM）、tools/load（挂到 Agent.Tool.load）、tools/shape（define 挂到 Agent.Tool.define）、utils/errors（cancelled）。
*/

import { nanoid } from 'nanoid'
import type { Answer, Callbacks, Config, CreateOptions, Input, Internal, Message, State, Stopped, Tool } from './types.ts'
import { run } from './loop/run.ts'
import { compact } from './loop/compact.ts'
import { record } from './history.ts'
import { ask } from './model/ask.ts'
import { load } from './tools/load.ts'
import { define } from './tools/shape.ts'
import { cancelled } from './utils/errors.ts'

export class Agent {
    // 问模型的公开封装：Agent.LLM.ask(request, onEvent)，独立于任何实例。
    static readonly LLM = { ask }
    // 工具对象的辅助函数：Agent.Tool.load(paths) 读工具文件、Agent.Tool.define(...) 让 TS 从 zod parameters 推导 run 的参数类型；
    // 都独立于任何实例，loop 不导入它们。
    static readonly Tool = { load, define }

    id: string                          // 实例 id：给宿主区分自己建的多个 Agent（例如持久化时当文件名），核心不使用
    config: Config                      // 活配置：每轮现读
    history: Message[]                  // 只增不减；宿主可直接读写，核心只原地追加
    tools: Tool[]                       // 工具对象；增删、整份替换下一轮生效
    contextRatio: number | undefined    // 冷启动估算比例（宿主持久化的值）；没学到真实值之前用它
    ratios: Record<string, number>      // 学到的比例 { 模型名: 比例 }，跨服务商共用；宿主可持久化
    #internal: Internal                 // 私有：当前运行和它的取消器、警告去重

    /*
    构造函数不对外推荐使用，统一走 Agent.create（保持和旧 API 一致的工厂写法）。
    只做字段赋值和入口校验（config 必须有 model、history / tools 必须是数组），没有任何 I/O。
    单个工具对象不在这里校验：宿主随时会改 agent.tools，loop 每轮都会 verify，坏的跳过并警告。
    */
    constructor(options: CreateOptions) {
        if (!options || typeof options !== 'object' || Array.isArray(options)) throw new TypeError('Agent.create options must be an object')
        const { id = nanoid(), history = [], tools = [], contextRatio, ratios = {}, ...config } = options
        // 边界检查：坏值当场说清楚。history 只增不删，一个坏值写进去会永久毒化这段对话，所以宁可在入口报错。
        if (!config.model) throw new TypeError('model is required: a model name (with baseURL) or an AI SDK model instance')
        if (!Array.isArray(history)) throw new TypeError('history must be an array')
        if (!Array.isArray(tools)) throw new TypeError('tools must be an array of tool objects { name, description, parameters, run }')
        if (contextRatio !== undefined && !(typeof contextRatio === 'number' && Number.isFinite(contextRatio) && contextRatio > 0)) throw new RangeError('contextRatio must be a positive number')
        this.id = id
        this.config = config
        this.history = history                                           // 不复制：宿主传进来的数组就是 agent.history。
        this.tools = tools
        this.contextRatio = contextRatio
        this.ratios = ratios
        this.#internal = { controller: null, running: null, warned: new Set() }
    }

    /*
    create：同步创建一个独立实例。参数平铺：配置字段直接写在顶层，另带 id、history、tools、contextRatio、ratios。
    */
    static create(options: CreateOptions): Agent {
        return new Agent(options)
    }

    /*
    send：有输入就先 append 进 history（没有输入 = 从当前历史继续），然后交给 loop.run 跑到结束。
    同一实例一次只跑一件事：如果上一次 send / compact 还在跑，先 stop 它并等它收尾，再开始这一次，
    避免两条循环同时写同一份 history。不接受外部 signal，停止统一走 stop()。
    */
    async send(input?: Input, callbacks: Callbacks = {}): Promise<Answer> {
        // 先查输入再动任何状态：注定失败的调用不该把还在跑的上一次挤掉。
        if (input !== undefined && (typeof input === 'string' ? !input.trim() : !Array.isArray(input) || !input.length)) throw new TypeError('input must be a non-empty string or a non-empty content array')
        return this.#start(async () => {
            if (input !== undefined) await record(this.history, { role: 'user', content: input }, callbacks.onEvent, this.#internal.warned)
            return run(this.#state(), callbacks)
        })
    }

    /*
    stop：立即停止当前运行，返回 { stopped: true, wasRunning }。
    abort 当前取消器：模型请求中断，权限等待不再等，正在执行的工具立刻记成"已取消"（不等工具自己停下；
    工具文件的子进程听到 abort 直接 SIGKILL，没接 signal 的内存工具在后台跑完，结果丢掉）。
    loop 补完"已取消"结果并退出之后才兑现——拿到返回值就说明 history 已经完整。没有运行时直接返回。
    */
    async stop(): Promise<Stopped> {
        const { controller, running } = this.#internal
        controller?.abort()
        await running?.catch(() => {})                                   // 等 loop 补完"已取消"结果，history 完整后再返回。
        return { stopped: true, wasRunning: running !== null }
    }

    /*
    compact：宿主点"压缩"——强制压缩一次，只委托给 loop/compact，返回总结文字。
    和 send 一样受"一次只跑一件事"约束，可以被 stop() 打断。
    */
    async compact(callbacks: Callbacks = {}): Promise<string> {
        return this.#start(async () => (await compact(this.#state(), callbacks, 'manual')).summary)
    }

    /*
    #start：同一实例一次只跑一件事。上一次还在跑就先停掉它并等它收尾（避免两条循环同时写 history），
    再开始这一次；结束时只清理自己这一次的记录（防止清掉后来居上的新运行）。
    新的取消器和任务同步登记：等上一次收尾的这段时间里调 stop()，abort 的就是这一次，开工前查一下就不会再跑。
    */
    async #start<T>(work: () => Promise<T>): Promise<T> {
        const internal = this.#internal
        const previous = internal.running
        const controller = new AbortController()                          // loop 在开始时取一次这个信号。
        internal.controller?.abort()                                     // 停掉上一次（没有上一次时什么也不做）。
        internal.controller = controller
        const task = (async () => {
            await previous?.catch(() => {})
            if (controller.signal.aborted) throw cancelled()             // 等待期间被 stop() 或更新的一次 send 取消了：不再开工。
            return work()
        })()
        internal.running = task
        try { return await task } finally {
            if (internal.running === task) { internal.running = null; internal.controller = null }
        }
    }

    /*
    #state：给 loop 的状态视图。公开字段用 getter 指回实例，宿主整份替换 agent.config / agent.tools 后
    loop 下一次读取就拿到新值；contextRatio 可写（宿主和 loop 都可能改）；internal 是私有部分。
    */
    #state(): State {
        const agent = this
        return {
            get id() { return agent.id },
            get config() { return agent.config },
            get history() { return agent.history },
            get tools() { return agent.tools },
            get contextRatio() { return agent.contextRatio },
            set contextRatio(value) { agent.contextRatio = value },
            get ratios() { return agent.ratios },
            internal: agent.#internal,
        }
    }
}
