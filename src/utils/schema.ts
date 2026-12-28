/*
schema：工具参数 → JSON Schema。parameters 写的是 JSON Schema 就原样过；写的是 zod schema 就转成 draft-7 的 JSON Schema。
模型只认 JSON Schema，所以进工具校验（tools/shape 的 verify）、进估算和请求（loop、model/ask）之前都先过这里。
zod 是可选写法：没装 / 不想装 zod 的宿主照旧写 JSON Schema，核心不强制任何工具用 zod（#55）。
导入：types、zod（外部）。utils 在最下层，tools 和 model 都能用。
*/

import { z } from 'zod'
import type { JSONSchema7 } from 'ai'
import type { ToolParameters } from '../types.ts'

// zod v4 的实例带 _zod 标记（内部结构的入口）；JSON Schema 是普通对象，没有这个键。
export function zod(parameters: object): boolean { return '_zod' in parameters }

// 转成喂模型的 JSON Schema：zod 按输入侧（模型要填的参数）转成 draft-7；JSON Schema 原样。
// 转不动的 zod schema（比如含无法表示的类型）由调用方接住，给出说明。
export function schema(parameters: ToolParameters): JSONSchema7 {
    if (!zod(parameters)) return parameters as JSONSchema7
    return z.toJSONSchema(parameters, { io: 'input', target: 'draft-7' }) as JSONSchema7
}
