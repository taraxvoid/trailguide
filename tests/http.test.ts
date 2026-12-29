import { afterEach, describe, expect, it, mock } from 'bun:test'
import { getJson, httpFetch, RateLimitError, USER_AGENT } from '../src/http.ts'

const originalFetch = globalThis.fetch
afterEach(() => {
    globalThis.fetch = originalFetch
})

function capture(response: () => Response) {
    const seen: { url: string; init?: RequestInit }[] = []
    globalThis.fetch = mock(async (url: string | URL, init?: RequestInit) => {
        seen.push({ url: String(url), init })
        return response()
    }) as unknown as typeof fetch
    return seen
}

describe('httpFetch', () => {
    it('identifies trailguide and sets a timeout', async () => {
        const seen = capture(() => new Response('{}'))
        await httpFetch('https://example.com/a')
        expect(USER_AGENT).toMatch(
            /^trailguide\/\d+\.\d+\.\d+ \(\+https:\/\/github\.com\//,
        )
        expect(seen[0]?.init?.headers).toEqual({ 'User-Agent': USER_AGENT })
        expect(seen[0]?.init?.signal).toBeInstanceOf(AbortSignal)
    })

    it('lets a caller override the User-Agent and keeps its other headers', async () => {
        const seen = capture(() => new Response('{}'))
        await httpFetch('https://example.com/a', {
            headers: { 'User-Agent': 'custom', Accept: 'application/json' },
        })
        expect(seen[0]?.init?.headers).toEqual({
            'User-Agent': 'custom',
            Accept: 'application/json',
        })
    })
})

describe('httpFetch timeouts', () => {
    /** Sends `chunks` pieces `everyMs` apart, then hangs unless `ends`. */
    function drip(chunks: number, everyMs: number, ends: boolean) {
        globalThis.fetch = mock(
            async (_url: string | URL, init?: RequestInit) => {
                const signal = init?.signal as AbortSignal
                let sent = 0
                const body = new ReadableStream<Uint8Array>({
                    start(controller) {
                        signal.addEventListener('abort', () =>
                            controller.error(signal.reason),
                        )
                    },
                    async pull(controller) {
                        if (sent === chunks) {
                            if (ends) controller.close()
                            else await new Promise(() => {})
                            return
                        }
                        await Bun.sleep(everyMs)
                        if (signal.aborted) return
                        sent++
                        controller.enqueue(new TextEncoder().encode('x'))
                    },
                })
                return new Response(body, {
                    status: 201,
                    headers: { 'X-Test': 'kept' },
                })
            },
        ) as unknown as typeof fetch
    }

    it('lets a slow download finish while data keeps arriving', async () => {
        drip(8, 25, true)
        const res = await httpFetch(
            'https://example.com/a',
            {},
            {
                stallMs: 100,
                totalMs: 5_000,
            },
        )
        expect(res.status).toBe(201)
        expect(res.headers.get('x-test')).toBe('kept')
        expect(await res.text()).toBe('xxxxxxxx')
    })

    it('gives up on a download that stalls', async () => {
        drip(2, 1, false)
        const res = await httpFetch(
            'https://example.com/a',
            {},
            {
                stallMs: 40,
                totalMs: 5_000,
            },
        )
        const err = await res.text().catch((e) => e)
        expect(err).toMatchObject({
            name: 'TimeoutError',
            message: 'no data for 0.04s',
        })
    })

    it('gives up on a download that never ends', async () => {
        drip(1_000, 5, true)
        const res = await httpFetch(
            'https://example.com/a',
            {},
            {
                stallMs: 1_000,
                totalMs: 60,
            },
        )
        const err = await res.text().catch((e) => e)
        expect(err).toMatchObject({
            name: 'TimeoutError',
            message: 'not finished after 0.06s',
        })
    })
})

describe('RateLimitError.from', () => {
    const from = (headers: Record<string, string>) =>
        RateLimitError.from('X', new Response('', { status: 429, headers }))

    it('reads Retry-After, and calls a spent quota or a long wait exhausted', () => {
        expect(from({})).toMatchObject({
            message: 'X request failed: 429 rate limited',
            retryAfterMs: undefined,
            exhausted: false,
        })
        expect(from({ 'Retry-After': '7' })).toMatchObject({
            retryAfterMs: 7_000,
            exhausted: false,
        })
        expect(from({ 'Retry-After': '3600' }).exhausted).toBe(true)
        expect(from({ 'X-RateLimit-Requests-Remaining': '0' })).toMatchObject({
            message: 'X request failed: 429 quota used up',
            exhausted: true,
        })
    })
})

describe('getJson', () => {
    it('parses a 2xx body', async () => {
        capture(() => new Response('{"ok":true}'))
        expect(await getJson<{ ok: boolean }>('https://example.com/a')).toEqual(
            {
                ok: true,
            },
        )
    })

    it('throws on a non-2xx status', async () => {
        capture(() => new Response('gone', { status: 404 }))
        await expect(getJson('https://example.com/a')).rejects.toThrow(
            'HTTP 404',
        )
    })
})
