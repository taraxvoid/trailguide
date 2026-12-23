import { describe, test } from 'vitest'
import { filterJobs } from '../src/tui/filter.ts'
import { orderJobs, sectionCounts, viewCounts } from '../src/tui/sections.ts'
import { makeStoredJobs } from './data.ts'

// The TUI recomputes these on every keystroke and every state change.
const JOBS = makeStoredJobs(2000, 11)
const TRAILS = ['platform', 'security']
const TAILORED = new Set(
    JOBS.filter((_, i) => i % 7 === 0).map((j) => j.listingId),
)

describe('tui', () => {
    test('filterJobs', async ({ bench }) => {
        await bench('filterJobs: 2,000 jobs, 2 terms', () => {
            filterJobs(JOBS, 'platform remote')
        }).run()
    })

    test('list view', async ({ bench }) => {
        await bench(
            'orderJobs + sectionCounts + viewCounts: 2,000 jobs',
            () => {
                const ordered = orderJobs(JOBS, 'active', TRAILS, TAILORED)
                sectionCounts(ordered, 'active', TRAILS)
                viewCounts(JOBS, 'austin')
            },
        ).run()
    })
})
