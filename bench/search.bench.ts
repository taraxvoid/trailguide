import { describe, test } from 'vitest'
import type { SearchPlan } from '../src/config.ts'
import { dedupe } from '../src/dedupe.ts'
import { collectJobs } from '../src/search.ts'
import { matches } from '../src/sources/location.ts'
import type { NormalizedJob, Source } from '../src/sources/types.ts'
import { makeJobs } from './data.ts'

// The plan trailguide.example.toml produces: two keywords, an in-person
// region with three places and a US-wide remote region, clearance and one
// employer excluded.
const PLAN: SearchPlan = {
    keywords: ['Platform Engineer', 'Security Engineer'],
    trails: {
        'Platform Engineer': 'platform',
        'Security Engineer': 'security',
    },
    targets: [
        { city: 'Austin, TX', flexibility: 'in-person', region: 'austin' },
        { city: 'Round Rock', flexibility: 'in-person', region: 'austin' },
        { city: 'Cedar Park', flexibility: 'in-person', region: 'austin' },
        { city: 'United States', flexibility: 'remote', region: 'remote' },
    ],
    filter: { excludeClearance: true, excludeTerms: ['Some Staffing Co'] },
}

function fixedSource(
    name: NormalizedJob['source'],
    scoped: boolean,
    jobs: NormalizedJob[],
): Source {
    return {
        name,
        scoped,
        async search() {
            return jobs
        },
    }
}

// Network is out of the picture: each source answers at once with jobs
// already normalized, so only trailguide's own filtering is measured.
const SOURCES: Source[] = [
    fixedSource('greenhouse', false, makeJobs(800, 1, 'greenhouse')),
    fixedSource('lever', false, makeJobs(400, 2, 'lever')),
    fixedSource('workday', false, makeJobs(400, 3, 'workday')),
    fixedSource('jsearch', true, makeJobs(40, 4, 'jsearch')),
]

const POOLED = makeJobs(2000, 5)
const LOCATION_JOBS = makeJobs(1000, 6)

describe('search', () => {
    test('collectJobs', async ({ bench }) => {
        await bench('collectJobs: 1,600 board jobs, 4 targets', async () => {
            await collectJobs(PLAN, SOURCES)
        }).run()
    })

    test('dedupe', async ({ bench }) => {
        await bench('dedupe: 2,000 jobs', () => {
            dedupe(POOLED)
        }).run()
    })

    test('location matching', async ({ bench }) => {
        await bench('matches: 1,000 jobs x 4 targets', () => {
            let hits = 0
            for (const job of LOCATION_JOBS) {
                for (const target of PLAN.targets) {
                    if (matches(job, target)) hits++
                }
            }
            return hits
        }).run()
    })
})
