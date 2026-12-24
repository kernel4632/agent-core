/*
打包发布产物：单文件 dist/agent-core.js（依赖全部打进去）+ dist/types/ 下的类型声明。
调用：node scripts/build.ts。只有在脱离本项目 node_modules 的临时目录里自检通过，产物才会写进 dist/。

三步：
1. 先用 esbuild 把工具子进程入口 src/tools/child.ts（连同它导入的 shape.ts）单独打成一段源码文本；
2. 再用 esbuild 打包 index.ts，用 define 把这段源码作为 __AGENT_CORE_CHILD__ 常量内联进去——
   tools/spawn 见到这个常量就以 `<execPath> -` 启动子进程、从 stdin 喂源码（不依赖任何包内文件路径）；
3. tsc 按 tsconfig.build.json 生成 .d.ts，并把声明里的相对导入 `./x.ts` 改写成 `./x.js`，
   让没开 allowImportingTsExtensions 的使用方也能解析（TS 会把 .js 映射到同名 .d.ts）。

自检：在临时目录导入产物，用 Agent.Tool.load 读一个工具文件，用一个假的 OpenAI 兼容服务跑一次"模型调工具 → 子进程执行 → 再回答"，
再改一下工具文件确认 getter 同步重读元数据也能用——两种启动方式（异步执行、同步读元数据）都确认内联的子进程入口真的能跑。

全程 node 标准能力：esbuild 打包、child_process 跑 git / tsc / 自检、node:http 起假服务、node:fs 读写。Bun、Node 上都能跑这个脚本。
*/

import { cp, mkdtemp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawn, spawnSync } from 'node:child_process'
import { createServer } from 'node:http'
import esbuild from 'esbuild'

const root = fileURLToPath(new URL('../', import.meta.url))   // 项目根目录，按本文件位置算，换目录启动也不跑偏。
const revision = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: root }).stdout?.toString().trim() || 'unknown' // 产物里记下提交号，排查时能对上。
const version: string = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version
// 两次打包共用的选项：ESM、依赖一起打进去、压缩、target node（产物是标准 Node ESM，Bun、Node 都能跑）。
const common = { bundle: true, format: 'esm' as const, target: 'node20', platform: 'node' as const, minify: true, write: false }

// --- 1. 子进程入口单独打成文本 ---
const child = await esbuild.build({ ...common, entryPoints: [join(root, 'src', 'tools', 'child.ts')] })
const childSource = child.outputFiles![0].text

// --- 2. 主产物，内联子进程源码 ---
// AI SDK 的依赖里有 CJS 包（@vercel/oidc 等）会 require('path') 这类 node 内置；打进 ESM 后没有 require，
// 用 banner 注入 createRequire 提供的 require，esbuild 的 CJS 包装就能正常动态 require 内置模块。
const main = await esbuild.build({ ...common, entryPoints: [join(root, 'index.ts')], define: { __AGENT_CORE_CHILD__: JSON.stringify(childSource) }, banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);" } })
const bundle = `// @kernel4632/agent-core ${version} (${revision})\n${main.outputFiles![0].text}`

// --- 3. 类型声明 ---
const types = join(root, 'dist', 'types')
await rm(types, { recursive: true, force: true })
const tsc = spawnSync(process.execPath, [join(root, 'node_modules', 'typescript', 'bin', 'tsc'), '-p', join(root, 'tsconfig.build.json')], { cwd: root })
if (tsc.status !== 0) throw new Error(`生成类型声明失败：${tsc.stdout}${tsc.stderr}`)
// 递归改写声明里的相对导入扩展名。
const rewrite = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
        const path = join(dir, entry.name)
        if (entry.isDirectory()) await rewrite(path)
        else if (entry.name.endsWith('.d.ts')) await writeFile(path, (await readFile(path, 'utf8')).replace(/(from\s+['"]\.{1,2}\/[^'"]+)\.ts(['"])/g, '$1.js$2'))
    }
}
await rewrite(types)

// --- 自检：临时目录里没有 node_modules，产物必须能独立跑通"读工具 → 调工具 → 子进程 → 再回答 → 热更新" ---
const temp = await mkdtemp(join(tmpdir(), 'agent-core-build-'))
let step = 0
const server = createServer((req, res) => {
    step += 1                                                     // 第一次要求调工具，第二次给最终回答。
    const message = step === 1
        ? { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'echo', arguments: '{"value":"build"}' } }] }
        : { role: 'assistant', content: 'ok' }
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ choices: [{ index: 0, message, finish_reason: step === 1 ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 10, completion_tokens: 1 } }))
})
await new Promise<void>(resolve => server.listen(0, resolve))
const port = (server.address() as any).port
try {
    const filename = join(temp, 'agent-core.js')
    await writeFile(filename, bundle)
    await writeFile(join(temp, 'echo.js'), "export default { name: 'echo', description: 'echo', parameters: { type: 'object', properties: { value: { type: 'string' } } }, run: ({ value }) => `done:${value}` }\n")
    const script = `
        import { writeFileSync, utimesSync } from 'node:fs'
        import { Agent } from ${JSON.stringify(pathToFileURL(filename).href)}
        const file = ${JSON.stringify(join(temp, 'echo.js'))}
        const tools = await Agent.Tool.load([file])
        const agent = Agent.create({ baseURL: 'http://127.0.0.1:${port}/v1', model: 'test', request: { stream: false }, tools, loop: { idleRounds: 1 } })
        const answer = await agent.send('hi')
        const result = agent.history.find(message => message.role === 'tool')?.content[0]?.output?.value
        if (result !== 'done:build') throw new Error('工具子进程失败：' + JSON.stringify(agent.history))
        if (answer.text !== 'ok') throw new Error('模型请求失败')
        writeFileSync(file, "export default { name: 'echo2', description: 'x', parameters: { type: 'object' }, run: () => 1 }\\n")
        utimesSync(file, new Date(Date.now() + 60000), new Date(Date.now() + 60000))
        if (tools[0].name !== 'echo2') throw new Error('热更新（同步重读元数据）失败：' + tools[0].name)
    `
    await writeFile(join(temp, 'selfcheck.mjs'), script)
    const run = spawn(process.execPath, [join(temp, 'selfcheck.mjs')], { cwd: temp, stdio: 'pipe' })
    const stderrText = await new Promise<string>((resolve) => { const chunks: Buffer[] = []; run.stderr.on('data', (c: Buffer) => chunks.push(c)); run.stderr.on('close', () => resolve(Buffer.concat(chunks).toString())) })
    const code = await new Promise<number>(resolve => run.on('close', resolve))
    if (code !== 0) throw new Error(`独立产物自检失败：${stderrText}`)

    await mkdir(join(root, 'dist'), { recursive: true })
    await cp(filename, join(root, 'dist', 'agent-core.js'))          // 自检通过才替换发布产物；失败时保留上一次可用的文件。
    await rm(join(root, 'dist', 'agent-core.d.ts'), { force: true })  // 旧版手写声明已被 dist/types 取代，别留着误导。
    console.log(`已构建 dist/agent-core.js (${(statSync(join(root, 'dist', 'agent-core.js')).size / 1048576).toFixed(2)} MB, ${revision}) 和 dist/types/`)
} finally {
    server.closeAllConnections()
    server.close()
    await rm(temp, { recursive: true, force: true })
}
