/*
decide：每轮工具跑完后，判断是继续、先提醒再继续、还是结束。

调用示例（在 loop/run 里）：
    const decision = decide({ reply, results, idle, hasTools }, state.config)
    if (decision.action === 'end') return { reason: decision.reason, text, steps, usage }
    if (decision.action === 'remind') reminder = decision.reminder   // 只挂在下一次请求上，不写进 history

规则：
  - 任一工具结果带 stop: true → 结束，reason 'tool-stop'；
  - 这一轮有工具调用 → 继续（结果已经写回 history，下一轮模型会看到）；
  - 没调工具：如果模型给了结构化输出（config.output），或这一轮根本没有可用的工具 → 结束，reason 'finished'
    （没有工具时再提醒"请调用工具"没有意义，那就是最终回答）；
  - 连续不调工具达到 loop.idleRounds 轮 → 结束，reason 'no-tool'；
  - 恰好到上限前一轮 → 'remind'，提醒文字取自 loop.idleReminder（只挂在下一次请求上，不写进 history）；
  - 还没到 → 继续。
为什么默认 3 轮、为什么第 2 轮才提醒：见 README「决定何时结束」。
本文件没有导入，是纯函数；没有状态。
*/

import type { Config, Decision, Reply, ToolResult } from '../types.ts'

// 默认连续 3 轮不调工具就结束：太少会误伤纯聊天，太多则白烧轮次。
export const DEFAULT_IDLE_ROUNDS = 3
// 默认提醒原文：写成"系统提醒、请勿对话回复"，防止模型把它当成用户的话接着闲聊。
export const DEFAULT_IDLE_REMINDER = '[错误] 你刚才的响应中没有使用工具！请继续使用工具（这是一条系统提醒消息，请勿以对话形式回复）'

// decide 需要的这一轮事实：模型回复、工具结果、包括本轮在内连续几轮没调工具、这一轮有没有可用工具。
export interface Round { reply: Reply; results: ToolResult[]; idle: number; hasTools: boolean }

/*
decide：按文件头的规则返回判断结果。默认值在读的时候补（loop.idleRounds ?? 3），
宿主整份替换 config 也不会丢默认值；idleRounds 为 Infinity 时永不因不调工具而结束。
*/
export function decide(round: Round, config: Config): Decision {
    if (round.results.some(result => result.stop)) return { action: 'end', reason: 'tool-stop' }
    if (round.reply.toolCalls.length) return { action: 'continue' }
    if (round.reply.output !== undefined || !round.hasTools) return { action: 'end', reason: 'finished' }
    const rounds = config.loop?.idleRounds ?? DEFAULT_IDLE_ROUNDS
    if (round.idle >= rounds) return { action: 'end', reason: 'no-tool' }
    if (round.idle === rounds - 1) return { action: 'remind', reminder: config.loop?.idleReminder ?? DEFAULT_IDLE_REMINDER }
    return { action: 'continue' }
}
