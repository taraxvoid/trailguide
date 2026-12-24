import { readFileSync } from 'node:fs'
import { afterAll, beforeAll, describe, test } from 'vitest'
import type { Board } from '../src/sources/boards.ts'
import { createGreenhouseSource } from '../src/sources/greenhouse.ts'
import { stripHtml } from '../src/sources/html.ts'
import { parseJobPosting } from '../src/sources/jsonld.ts'
import { makeJobs } from './data.ts'

// Paths are relative to the repository root, where vitest runs.
const POSTING = readFileSync('bench/fixtures/posting.html', 'utf8')
const SCHEMA_ORG_PAGE = readFileSync(
    'tests/fixtures/jsonld-openaifoundation.html',
    'utf8',
)

const BOARDS: Board[] = Array.from({ length: 4 }, (_, i) => ({
    company: `Company ${i}`,
    ats: 'greenhouse',
    slug: `company-${i}`,
}))

// One board's `/jobs?content=true` answer: 100 postings with HTML bodies.
const BOARD_BODY = JSON.stringify({
    jobs: makeJobs(100, 7).map((job, i) => ({
        id: 4_000_000 + i,
        title: job.title,
        location: { name: job.location },
        absolute_url: job.url,
        updated_at: '2026-11-02T10:00:00-05:00',
        content: POSTING,
    })),
})

const LONG_POSTING = POSTING.repeat(10)

const originalFetch = globalThis.fetch

describe('sources', () => {
    beforeAll(() => {
        globalThis.fetch = (async () =>
            new Response(BOARD_BODY)) as unknown as typeof fetch
    })
    afterAll(() => {
        globalThis.fetch = originalFetch
    })

    test('greenhouse', async ({ bench }) => {
        const source = createGreenhouseSource(BOARDS)
        await bench('greenhouse search: 4 boards x 100 jobs', async () => {
            await source.search({
                role: ['engineer', 'designer'],
                location: ['Austin, TX', 'Remote'],
            })
        }).run()
    })

    test('stripHtml', async ({ bench }) => {
        await bench('stripHtml: 20 KB posting', () => {
            stripHtml(LONG_POSTING)
        }).run()
    })

    test('parseJobPosting', async ({ bench }) => {
        await bench('parseJobPosting: schema.org page', () => {
            parseJobPosting(
                SCHEMA_ORG_PAGE,
                'https://openai.example/careers/ai-deployment-engineer?utm_source=x',
            )
        }).run()
    })
})
