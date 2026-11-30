/*
包入口：import { Agent, Tools } from '@kernel4632/agent-core'。

导出 Agent（问模型的封装挂在 Agent.LLM.ask 上）、Tools（Tools.load：把工具文件 / 目录变成工具对象，可选）和宿主会用到的类型。
核心循环只认工具对象，Tools.load 只是产出工具对象的辅助函数，agent 本身不导入它。
发布时 scripts/build.ts 把它打成单文件 dist/agent-core.js，类型声明生成到 dist/types/。
*/

import { load } from './src/tools/load.ts'

export { Agent } from './src/agent.ts'
export const Tools = { load }
export type { FileTool } from './src/tools/load.ts'
export type {
    Config, CreateOptions, Input, Answer, Reason, Usage, Callbacks, Event, RequestError, Stopped,
    Message, AssistantMessage, CompactMessage, ErrorMessage, RequestRecord, Draft, Role,
    Tool, ToolContext, ToolCall, ToolResult,
    AskRequest, Reply, RetryOptions, RetryFilter, ErrorKind,
    Protocol, ModelInput, MediaSwitch, ReasoningMode, ContextKeep, CacheOption,
} from './src/types.ts'
