/*
decide：每轮工具跑完后，判断是继续、先提醒再继续、还是结束。

调用示例（在 loop/run 里）：
    const decision = decide({ reply, results, idle }, state.config)
    if (decision.action === 'end') return { reason: decision.reason, text, steps, usage }
    if (decision.action === 'remind') reminder = decision.reminder   // 只挂在下一次请求上，不写进 history

规则：
  - 任一工具结果带 stop: true → 结束，reason 'tool-stop'；
  - 这一轮有工具调用 → 继续（结果已经写回 history，下一轮模型会看到）；
  - 没调工具：连续不调工具达到 loop.idleRounds 轮 → 结束，reason 'no-tool'；
  - 没调工具、还没到上限 → 默认提醒。isAnswerToolSplit 打开时，第一次没调工具不提醒，从第二次起才提醒。
    这个开关给「回答」和「是否调用工具」分开的模型用，例如把 GPT 的 response 协议转成 chat 协议的模型：
    第一次不调工具可能只是在回答，所以先不提醒。
  - 没有可用工具时也不另做判断，照上面的规则走。
本文件没有导入，是纯函数；没有状态。
*/

import type { Config, Decision, Reply, ToolResult } from '../types.ts'

// 默认连续 3 轮不调工具就结束：太少会误伤纯聊天，太多则白烧轮次。
export const DEFAULT_IDLE_ROUNDS = 3
// 默认提醒原文：写成"系统提醒、请勿对话回复"，防止模型把它当成用户的话接着闲聊。
export const DEFAULT_IDLE_REMINDER = '[错误] 你刚才的响应中没有使用工具！请继续使用工具（这是一条系统提醒消息，请勿以对话形式回复）'

// decide 需要的这一轮事实：模型回复、工具结果、包括本轮在内连续几轮没调工具。
export interface Round { reply: Reply; results: ToolResult[]; idle: number }

/*
decide：按文件头的规则返回判断结果。默认值在读的时候补（loop.idleRounds ?? 3），
宿主整份替换 config 也不会丢默认值；idleRounds 为 Infinity 时永不因不调工具而结束。
*/
export function decide(round: Round, config: Config): Decision {
    if (round.results.some(result => result.stop)) return { action: 'end', reason: 'tool-stop' }
    if (round.reply.toolCalls.length) return { action: 'continue' }
    const rounds = config.loop?.idleRounds ?? DEFAULT_IDLE_ROUNDS
    if (round.idle >= rounds) return { action: 'end', reason: 'no-tool' }
    if (config.isAnswerToolSplit && round.idle < 2) return { action: 'continue' }
    return { action: 'remind', reminder: config.loop?.idleReminder ?? DEFAULT_IDLE_REMINDER }
}
