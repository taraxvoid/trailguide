import pkg from '../package.json' with { type: 'json' }

export const USER_AGENT = `trailguide/${pkg.version} (+https://github.com/taraxvoid/trailguide)`

/** A hung job board must not stall a whole search. */
export interface HttpTimeouts {
    /** Longest wait for the response, and then between two chunks of its body. */
    stallMs: number
    /** Longest a request may take, however steadily data arrives. */
    totalMs: number
}

const TIMEOUTS: HttpTimeouts = { stallMs: 20_000, totalMs: 180_000 }

/** Waits longer than this are not worth holding a search open for. */
const MAX_RETRY_AFTER_MS = 120_000

export type HttpInit = Omit<RequestInit, 'headers'> & {
    headers?: Record<string, string>
}

/** Aborts its signal when `beat` is not called for `stallMs`, or at `totalMs`. */
function createWatchdog({ stallMs, totalMs }: HttpTimeouts) {
    const controller = new AbortController()
    const expire = (message: string) => {
        controller.abort(new DOMException(message, 'TimeoutError'))
    }
    const start = (ms: number, message: string) => {
        const timer = setTimeout(expire, ms, message)
        // A response nobody reads must not keep the process alive.
        timer.unref()
        return timer
    }
    const stallMessage = `no data for ${stallMs / 1000}s`
    const total = start(totalMs, `not finished after ${totalMs / 1000}s`)
    let stall = start(stallMs, stallMessage)
    return {
        signal: controller.signal,
        beat() {
            clearTimeout(stall)
            stall = start(stallMs, stallMessage)
        },
        stop() {
            clearTimeout(stall)
            clearTimeout(total)
        },
    }
}

/**
 * `fetch` for third-party job boards: identifies trailguide in the User-Agent
 * (callers may override it) and gives up when no data arrives for 20 seconds.
 * Big boards are several MB, so a slow download that keeps moving is allowed
 * to finish. A caller that passes its own `signal` gets only that.
 */
export async function httpFetch(
    input: string | URL,
    init: HttpInit = {},
    timeouts: HttpTimeouts = TIMEOUTS,
): Promise<Response> {
    const headers = { 'User-Agent': USER_AGENT, ...init.headers }
    if (init.signal) return fetch(input, { ...init, headers })

    const watchdog = createWatchdog(timeouts)
    let res: Response
    try {
        res = await fetch(input, { ...init, headers, signal: watchdog.signal })
    } catch (err) {
        watchdog.stop()
        throw err
    }
    if (!res.body) {
        watchdog.stop()
        return res
    }
    watchdog.beat()
    const reader = res.body.getReader()
    const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
            try {
                const { done, value } = await reader.read()
                if (done) {
                    watchdog.stop()
                    controller.close()
                } else {
                    watchdog.beat()
                    controller.enqueue(value)
                }
            } catch (err) {
                watchdog.stop()
                controller.error(
                    watchdog.signal.aborted ? watchdog.signal.reason : err,
                )
            }
        },
        cancel(reason) {
            watchdog.stop()
            return reader.cancel(reason)
        },
    })
    return new Response(body, {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
    })
}

/** A 429. The search runner waits and retries unless the quota is used up. */
export class RateLimitError extends Error {
    constructor(
        message: string,
        readonly retryAfterMs?: number,
        /** Waiting won't help: no requests left, or a very long Retry-After. */
        readonly exhausted = false,
    ) {
        super(message)
        this.name = 'RateLimitError'
    }

    static from(api: string, res: Response): RateLimitError {
        const seconds = Number(res.headers.get('retry-after') || Number.NaN)
        const retryAfterMs = seconds > 0 ? seconds * 1000 : undefined
        const noneLeft =
            res.headers.get('x-ratelimit-requests-remaining') === '0'
        return new RateLimitError(
            `${api} request failed: 429 ${noneLeft ? 'quota used up' : 'rate limited'}`,
            retryAfterMs,
            noneLeft || (retryAfterMs ?? 0) > MAX_RETRY_AFTER_MS,
        )
    }
}

/** GET (or `init`) a JSON document; any non-2xx status throws. */
export async function getJson<T>(
    input: string | URL,
    init: HttpInit = {},
): Promise<T> {
    const res = await httpFetch(input, init)
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    return (await res.json()) as T
}
