/*
relay：录制 / 回放真实模型请求的本地中转（"中转程序"）。离线测试指向它的回放模式，就不再需要手写模拟。

用法：
    LINGLOFT_BASE_URL=... bun scripts/relay.ts record 8787     // 命令行：转发到上游并录制，Ctrl+C 结束
    bun scripts/relay.ts replay 8787                          // 命令行：只回放录好的数据，不连网
    const relay = start({ mode: 'replay' })                   // 代码里：端口自动分配

路径约定：http://127.0.0.1:端口/<协议>/<模型>/<场景>/<上游路径>。前三段只用来给录制文件定位，
转发时剥掉，剩下的路径（例如 /v1/chat/completions、/v1beta/models/x:streamGenerateContent?alt=sse）原样接到上游源站后面。
这样 agent-core 只要换 baseURL 就能录 / 放，不需要任何钩子，被测代码和线上完全一样。

录制文件：<dir>/<协议>/<模型>/<场景>.json，内容是这个场景按顺序发生的全部往返（exchanges）：
    request：方法、上游路径、请求头（密钥类全部脱敏）、请求体（JSON 能解析就存对象）；
    response：状态码、响应头、按到达顺序的原始分块 chunks（流式 SSE 的每一块原样保留，非流式通常只有一两块）。
同一场景里第 N 次请求回放第 N 条往返；用完了返回 599，测试会以错误形式看见"录制数据不够"。
回放时请求体和录制时不同会记进 relay.drift（不阻断），测试据此发现"发出去的请求变了，该重录了"。

安全：任何名字里带 key / token / auth / cookie 的请求头都换成 <redacted>，写文件前再把真实 key 全文替换一次，双保险。
本文件不导入 src/ 下任何东西，只用 node 标准能力（http / fs / path / url / fetch），Bun、Node 上都能跑。
*/

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createServer } from 'node:http'

export type Mode = 'record' | 'replay'
export interface Exchange {
    request: { method: string; path: string; headers: Record<string, string>; body: unknown }
    response: { status: number; headers: Record<string, string>; chunks: string[] }
}
export interface Relay { port: number; url: (protocol: string, model: string, scenario: string, base?: string) => string; drift: string[]; stop: () => void }

// 默认录制目录：仓库里的 tests/fixtures/real。
const DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'tests', 'fixtures', 'real')
// 这些响应头由 fetch 处理过（已解压、已重新分块），原样回放会让客户端解析出错，不录。
const DROP = /^(content-encoding|content-length|transfer-encoding|connection|set-cookie|keep-alive)$/i
const SECRET = /key|token|auth|cookie/i

// 把请求体读成字符串。
function readBody(req: import('node:http').IncomingMessage): Promise<string> {
    return new Promise((resolve) => {
        const chunks: Buffer[] = []
        req.on('data', (c: Buffer) => chunks.push(c))
        req.on('end', () => resolve(Buffer.concat(chunks).toString()))
        req.on('error', () => resolve(''))
    })
}

// 把请求体里的提示词缓存键归一化：键形如 agent:<baseURL>:<model>:<hash>，最后一段是 system 的哈希。
// 哈希算法换过（Bun.hash → crypto sha256），fixtures 里录的是旧值，比对前把这段统一替成 H，其余仍逐字比。
const normalizeCacheKey = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(normalizeCacheKey)
    if (value && typeof value === 'object') {
        const out: Record<string, unknown> = {}
        for (const [name, one] of Object.entries(value)) out[name] = (name === 'prompt_cache_key' || name === 'promptCacheKey') && typeof one === 'string' ? one.slice(0, one.lastIndexOf(':') + 1) + 'H' : normalizeCacheKey(one)
        return out
    }
    return value
}

/*
start：起一个本地 HTTP 服务。record 模式需要 upstream（例如 https://api.lingloft.cn），没给就读 LINGLOFT_BASE_URL 的源站。
secret 是要从录制文件里抹掉的真实 key（默认读 LINGLOFT_API_KEY）。返回端口、拼地址的 url()、回放偏差 drift 和 stop()。
*/
export function start(options: { mode: Mode; dir?: string; port?: number; upstream?: string; secret?: string }): Relay {
    const { mode, dir = DIR } = options
    const upstream = options.upstream ?? (process.env.LINGLOFT_BASE_URL ? new URL(process.env.LINGLOFT_BASE_URL).origin : '')
    const secret = options.secret ?? process.env.LINGLOFT_API_KEY ?? ''
    if (mode === 'record' && !upstream) throw new Error('record 模式需要 upstream 或 LINGLOFT_BASE_URL')
    const recorded = new Map<string, Exchange[]>()                       // 录制中：场景 → 已完成的往返（每次完成就整份写盘）
    const cursor = new Map<string, number>()                             // 回放中：场景 → 下一条要放的序号
    const drift: string[] = []

    // 场景文件的路径与读写：写之前抹掉 key，文件格式缩进 1 方便 diff 又不至于太大。
    const fileOf = (key: string) => join(dir, `${key}.json`)
    const save = (key: string, list: Exchange[]) => {
        const file = fileOf(key)
        mkdirSync(dirname(file), { recursive: true })
        let text = JSON.stringify({ scenario: key, exchanges: list }, null, 1)
        if (secret) text = text.replaceAll(secret, '<redacted>')
        writeFileSync(file, text + '\n')
    }
    const load = (key: string): Exchange[] => existsSync(fileOf(key)) ? JSON.parse(readFileSync(fileOf(key), 'utf8')).exchanges : []

    const server = createServer(async (req, res) => {
        const url = new URL(req.url ?? '/', 'http://localhost')
        const [protocol, model, scenario, ...rest] = url.pathname.split('/').filter(Boolean)
        if (!scenario) { res.writeHead(400, { 'content-type': 'text/plain' }); res.end('path must be /<protocol>/<model>/<scenario>/...'); return }
        const key = `${protocol}/${model}/${scenario}`
        const path = `/${rest.join('/')}${url.search.replace(/([?&]key=)[^&]*/i, '$1<redacted>')}`
        const raw = await readBody(req)
        let body: unknown = raw
        try { body = raw ? JSON.parse(raw) : null } catch { /* 不是 JSON：按原文存 */ }
        const headers: Record<string, string> = {}
        for (const [name, value] of Object.entries(req.headers)) headers[name] = SECRET.test(name) ? '<redacted>' : String(value)
        const request = { method: req.method ?? 'POST', path, headers, body }

        // --- 回放：按序号取录好的往返，原样按块吐回去 ---
        if (mode === 'replay') {
            const index = cursor.get(key) ?? 0
            cursor.set(key, index + 1)
            const one = load(key)[index]
            if (!one) { res.writeHead(599, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: `回放数据用完：${key} 第 ${index + 1} 次请求没有录制` } })); return }
            if (JSON.stringify(normalizeCacheKey(one.request.body)) !== JSON.stringify(normalizeCacheKey(body))) drift.push(`${key}#${index + 1}`)
            res.writeHead(one.response.status, { 'content-type': one.response.headers['content-type'] ?? 'application/json' })
            for (const chunk of one.response.chunks) res.write(chunk)
            res.end()
            return
        }

        // --- 录制：转发到上游，边收边吐给客户端、边记分块；客户端取消就取消上游，已收到的照样存 ---
        const controller = new AbortController()
        res.on('close', () => controller.abort())
        const forward = new Headers()
        for (const [name, value] of Object.entries(req.headers)) if (typeof value === 'string') forward.append(name, value)
        forward.delete('host')
        let answer: Response
        try {
            answer = await fetch(upstream + `/${rest.join('/')}${url.search}`, { method: request.method, headers: forward, body: raw || undefined, signal: controller.signal })
        } catch (error) {
            res.writeHead(502, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: { message: String((error as Error)?.message ?? error) } })); return
        }
        const responseHeaders: Record<string, string> = {}
        answer.headers.forEach((value, name) => { if (!DROP.test(name)) responseHeaders[name] = value })
        const exchange: Exchange = { request, response: { status: answer.status, headers: responseHeaders, chunks: [] } }
        const list = recorded.get(key) ?? []
        recorded.set(key, list)
        list.push(exchange)                                               // 先占位：同一场景的并发请求也保持发出顺序。
        const finish = () => save(key, list)
        res.writeHead(answer.status, responseHeaders)
        const decoder = new TextDecoder()
        if (!answer.body) { finish(); res.end(); return }
        const reader = answer.body.getReader()
        void (async () => {
            try {
                for (;;) {
                    const { done, value } = await reader.read()
                    if (done) { const tail = decoder.decode(); if (tail) exchange.response.chunks.push(tail); finish(); res.end(); return }
                    const text = decoder.decode(value, { stream: true })
                    if (text) exchange.response.chunks.push(text)
                    res.write(value)
                }
            } catch { finish(); res.end() }                              // 上游被取消或客户端断开：已收到的照样存。
        })()
    })

    const port = options.port ?? 0
    server.listen(port)
    return {
        port,
        url: (protocol, model, scenario, base = '/v1') => `http://127.0.0.1:${port}/${protocol}/${model}/${scenario}${base}`,
        drift,
        stop: () => { server.closeAllConnections(); server.close() },
    }
}

// 命令行入口：bun scripts/relay.ts <record|replay> [端口]（Node 下同样能跑）
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const mode = (process.argv[2] ?? 'replay') as Mode
    if (mode !== 'record' && mode !== 'replay') throw new Error('用法：bun scripts/relay.ts <record|replay> [端口]')
    const relay = start({ mode, port: Number(process.argv[3] ?? 8787) })
    console.log(`relay ${mode} 已启动：${relay.url('<协议>', '<模型>', '<场景>')}`)
}
