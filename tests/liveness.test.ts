import { afterEach, describe, expect, it, mock } from 'bun:test'
import { checkListing, visibleText } from '../src/liveness.ts'

const originalFetch = globalThis.fetch
afterEach(() => {
    globalThis.fetch = originalFetch
})

function respond(body: string, status = 200, finalUrl?: string) {
    const urls: string[] = []
    globalThis.fetch = mock(async (url: string | URL) => {
        urls.push(String(url))
        const res = new Response(body, { status })
        Object.defineProperty(res, 'url', { value: finalUrl ?? String(url) })
        return res
    }) as unknown as typeof fetch
    return urls
}

const PAGE = 'https://example.com/jobs/1'

describe('checkListing on a page', () => {
    it.each([
        [
            'an icon path',
            '<svg><path d="M14.7639 20.6368C14.632 2.404"/></svg>',
        ],
        ['a script', '<script>const e = "Job not found"</script>'],
        ['a comment', '<!-- This job has expired -->'],
        ['an id in the text', '<p>Requisition 1404223</p>'],
        [
            'filled-position wording',
            '<p>Open until the position is filled or the posting is removed. Apply until this position has been filled.</p>',
        ],
        ['expired in a description', '<p>Rotate expired certificates</p>'],
    ])('is live despite %s', async (_what, html) => {
        respond(`<h1>Security Engineer</h1>${html}`)
        expect(await checkListing(PAGE)).toBe('live')
    })

    it.each([
        'Sorry, this job was removed at 02:31 p.m.',
        'Looks like this career opportunity is no longer available.',
        'This position has been <b>filled</b>',
        'The job posting has expired',
        'No longer accepting applications',
        'Page not found',
        'This job doesn&#39;t exist',
    ])('is dead when the page says: %s', async (text) => {
        respond(`<p>${text}</p>`)
        expect(await checkListing(PAGE)).toBe('dead')
    })

    it('is dead on 404 and 410, unknown on other errors', async () => {
        for (const [status, expected] of [
            [404, 'dead'],
            [410, 'dead'],
            [403, 'unknown'],
            [429, 'unknown'],
            [500, 'unknown'],
        ] as const) {
            respond('', status)
            expect(await checkListing(PAGE)).toBe(expected)
        }
    })

    it('is dead when it redirects to the home page', async () => {
        respond('<p>All jobs</p>', 200, 'https://example.com/')
        expect(await checkListing(PAGE)).toBe('dead')
    })

    it('is unknown when the request fails, e.g. offline', async () => {
        globalThis.fetch = mock(async () => {
            throw new TypeError('Unable to connect')
        }) as unknown as typeof fetch
        expect(await checkListing(PAGE)).toBe('unknown')
    })
})

describe('checkListing on a job board API', () => {
    const GREENHOUSE = 'https://job-boards.greenhouse.io/acme/jobs/42'
    const WORKDAY =
        'https://acme.wd5.myworkdayjobs.com/Careers/job/Omaha/Engineer_R1'

    it('asks Greenhouse for the job', async () => {
        const urls = respond('{"title":"Fix 404s: job not found"}')
        expect(await checkListing(GREENHOUSE)).toBe('live')
        expect(urls).toEqual([
            'https://boards-api.greenhouse.io/v1/boards/acme/jobs/42',
        ])
        respond('{"status":404,"error":"Job not found"}', 404)
        expect(await checkListing(GREENHOUSE)).toBe('dead')
        respond('', 503)
        expect(await checkListing(GREENHOUSE)).toBe('unknown')
    })

    it('asks Workday, and tells an unpublished job from a block', async () => {
        const urls = respond('{"jobPostingInfo":{}}')
        expect(await checkListing(WORKDAY)).toBe('live')
        expect(urls).toEqual([
            'https://acme.wd5.myworkdayjobs.com/wday/cxs/acme/Careers/job/Omaha/Engineer_R1',
        ])
        respond('{"errorCode":"S22","httpStatus":403}', 403)
        expect(await checkListing(WORKDAY)).toBe('dead')
        respond('<h1>Access denied</h1>', 403)
        expect(await checkListing(WORKDAY)).toBe('unknown')
    })
})

describe('visibleText', () => {
    it('keeps only what a reader sees', () => {
        expect(
            visibleText(
                '<style>a{}</style><p>One&nbsp;<b>two</b></p><!-- x --><script>1</script>',
            ),
        ).toBe('One two')
    })
})
