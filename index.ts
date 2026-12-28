/*
包入口：import { Agent } from '@kernel4632/agent-core'。

导出 Agent（问模型的封装挂在 Agent.LLM.ask 上，读工具文件的辅助函数挂在 Agent.Tool.load 上）和宿主会用到的类型。
核心循环只认工具对象，Agent.Tool.load 只是产出工具对象的辅助函数，loop 不导入它。
发布时 scripts/build.ts 把它打成单文件 dist/agent-core.js，类型声明生成到 dist/types/。
*/

export { Agent } from './src/agent.ts'
export type { FileTool } from './src/tools/load.ts'
export type {
    Config, CreateOptions, Input, Answer, Reason, Usage, Callbacks, Event, RequestError, Stopped,
    Message, AssistantMessage, CompactMessage, ErrorMessage, RequestRecord, Draft, Role,
    Tool, ToolContext, ToolCall, ToolResult, ToolParameters, ToolArgs,
    AskRequest, Reply, RetryOptions, RetryFilter, ErrorKind,
    Protocol, ModelInput, MediaSwitch, ReasoningMode, CompactModel, CacheOption,
    LoopOptions, RequestOptions, CompactOptions, CompactFn, CompactOutput, ToolApproveEvent, BeforeAskEvent,
} from './src/types.ts'
