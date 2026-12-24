/*
node:test 只带 assert，本项目的测试是按 bun:test 的 jest 风格 expect 写的。这个垫片补齐用到的匹配器、
.not 取反、.rejects（对拒绝的原因做匹配）、以及非对称匹配器 expect.any / expect.stringContaining，
让测试在 node --test 下原样跑。失败抛带实际值的 Error。
*/

import { inspect } from 'node:util'

const ASYM = Symbol.for('agent-core.expect.asym')
type Asym = { [ASYM]: true; pass: (actual: any) => boolean; desc: string }

const mkAsym = (pass: (actual: any) => boolean, desc: string): Asym => ({ [ASYM]: true, pass, desc })
const isAsym = (v: any): v is Asym => v != null && typeof v === 'object' && v[ASYM] === true
const str = (v: any) => inspect(v, { depth: 5 })

// 深度相等：非对称匹配器优先；undefined 字段视同缺失（和 jest toEqual 一致）。
function eq(a: any, b: any): boolean {
    if (isAsym(b)) return b.pass(a)
    if (Object.is(a, b)) return true
    if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
    if (Array.isArray(a) || Array.isArray(b)) {
        if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
        return a.every((one, i) => eq(one, b[i]))
    }
    const ka = Object.keys(a).filter(k => a[k] !== undefined)
    const kb = Object.keys(b).filter(k => b[k] !== undefined)
    if (ka.length !== kb.length) return false
    return ka.every(k => eq(a[k], b[k]))
}

// toMatchObject：只校验 expected 里出现的键，actual 可以多余。
function obj(a: any, b: any): boolean {
    if (isAsym(b)) return b.pass(a)
    if (b === null || typeof b !== 'object') return eq(a, b)
    if (Array.isArray(b)) {
        if (!Array.isArray(a) || a.length < b.length) return false
        return b.every((one, i) => obj(a[i], one))
    }
    if (a === null || typeof a !== 'object') return false
    return Object.keys(b).every(k => obj(a[k], b[k]))
}

const NAMES = ['toBe', 'toEqual', 'toContain', 'toMatchObject', 'toBeGreaterThan', 'toBeLessThan', 'toBeGreaterThanOrEqual', 'toBeLessThanOrEqual', 'toBeUndefined', 'toBeNull', 'toBeTruthy', 'toBeFalsy', 'toHaveLength', 'toBeString', 'toBeNumber', 'toMatch', 'toBeInstanceOf', 'toStartWith', 'toEndWith', 'toBeCloseTo'] as const

function syncApi(actual: any, message: string | undefined, negate: boolean) {
    const ok = (pass: boolean, desc: string) => {
        const good = negate ? !pass : pass
        if (!good) throw new Error(`expect${negate ? '.not' : ''}: ${desc}${message ? ` | ${message}` : ''}\n  received: ${str(actual)}`)
    }
    const api: any = {
        toBe: (e: any) => ok(Object.is(actual, e), `toBe ${str(e)}`),
        toEqual: (e: any) => ok(eq(actual, e), `toEqual ${str(e)}`),
        toContain: (e: any) => ok(typeof actual === 'string' ? actual.includes(e) : Array.isArray(actual) && actual.some(x => eq(x, e)), `toContain ${str(e)}`),
        toMatchObject: (e: any) => ok(obj(actual, e), `toMatchObject ${str(e)}`),
        toBeGreaterThan: (e: number) => ok(actual > e, `toBeGreaterThan ${e}`),
        toBeLessThan: (e: number) => ok(actual < e, `toBeLessThan ${e}`),
        toBeGreaterThanOrEqual: (e: number) => ok(actual >= e, `toBeGreaterThanOrEqual ${e}`),
        toBeLessThanOrEqual: (e: number) => ok(actual <= e, `toBeLessThanOrEqual ${e}`),
        toBeUndefined: () => ok(actual === undefined, 'toBeUndefined'),
        toBeNull: () => ok(actual === null, 'toBeNull'),
        toBeTruthy: () => ok(!!actual, 'toBeTruthy'),
        toBeFalsy: () => ok(!actual, 'toBeFalsy'),
        toHaveLength: (n: number) => ok(actual != null && actual.length === n, `toHaveLength ${n}`),
        toBeString: () => ok(typeof actual === 'string', 'toBeString'),
        toBeNumber: () => ok(typeof actual === 'number', 'toBeNumber'),
        toMatch: (e: any) => ok(e instanceof RegExp ? e.test(String(actual)) : String(actual).includes(e), `toMatch ${str(e)}`),
        toBeInstanceOf: (c: any) => ok(actual instanceof c, `toBeInstanceOf ${c?.name}`),
        toStartWith: (p: string) => ok(String(actual).startsWith(p), `toStartWith ${str(p)}`),
        toEndWith: (s: string) => ok(String(actual).endsWith(s), `toEndWith ${str(s)}`),
        toBeCloseTo: (n: number, precision = 2) => ok(Math.abs(actual - n) < Math.pow(10, -precision) / 2, `toBeCloseTo ${n}`),
        toThrow: (e?: any) => {
            let threw = false, err: any
            try { actual() } catch (x) { threw = true; err = x }
            const msg = String(err?.message ?? err)
            if (e === undefined) ok(threw, 'toThrow')
            else if (typeof e === 'string') ok(threw && msg.includes(e), `toThrow containing ${e}`)
            else if (e instanceof RegExp) ok(threw && e.test(msg), `toThrow matching ${e}`)
            else if (typeof e === 'function') ok(threw && err instanceof e, `toThrow instance of ${e.name}`)
        },
    }
    if (!negate) api.not = syncApi(actual, message, true)
    return api
}

// .rejects / .resolves：先把 promise  settle 出要匹配的值，再交给 syncApi。
function asyncApi(promise: Promise<any>, mode: 'rejects' | 'resolves', message: string | undefined) {
    const getActual = async () => {
        if (mode === 'resolves') return await promise
        let rejected = false, value: any
        try { await promise } catch (e) { rejected = true; value = e }
        if (!rejected) throw new Error('expect(...).rejects：promise 没有拒绝')
        return value
    }
    const make = (negate: boolean) => {
        const api: any = {}
        for (const name of NAMES) api[name] = async (...args: any[]) => syncApi(await getActual(), message, negate)[name](...args)
        api.toThrow = async (e?: any) => {
            const err = await getActual()
            const msg = String(err?.message ?? err)
            let pass = true
            if (e !== undefined) pass = typeof e === 'string' ? msg.includes(e) : e instanceof RegExp ? e.test(msg) : err instanceof e
            if ((negate ? !pass : pass) === false) throw new Error(`expect${negate ? '.not' : ''}.rejects.toThrow：${msg}`)
        }
        if (!negate) api.not = make(true)
        return api
    }
    return make(false)
}

export function expect(actual: any, message?: string) {
    const api = syncApi(actual, message, false)
    api.rejects = asyncApi(actual, 'rejects', message)
    api.resolves = asyncApi(actual, 'resolves', message)
    return api
}

// 非对称匹配器：放在 toEqual / toMatchObject 的期望值里，对实际值做局部判断。
expect.any = (c: any) => mkAsym((a: any) => {
    if (c === String) return typeof a === 'string'
    if (c === Number) return typeof a === 'number'
    if (c === Boolean) return typeof a === 'boolean'
    if (c === Function) return typeof a === 'function'
    if (c === Object) return typeof a === 'object' && a !== null
    return a instanceof c
}, `any(${c?.name})`)
expect.stringContaining = (s: string) => mkAsym((a: any) => typeof a === 'string' && a.includes(s), `stringContaining(${JSON.stringify(s)})`)
expect.stringMatching = (r: RegExp | string) => mkAsym((a: any) => typeof a === 'string' && (r instanceof RegExp ? r.test(a) : a.includes(r)), 'stringMatching')
expect.objectContaining = (o: any) => mkAsym((a: any) => obj(a, o), 'objectContaining')
expect.arrayContaining = (list: any[]) => mkAsym((a: any) => Array.isArray(a) && list.every(one => a.some(y => eq(y, one))), 'arrayContaining')
