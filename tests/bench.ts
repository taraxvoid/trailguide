import type { SearchPlan } from '../src/config.ts'
import { listingId, type StoredJob } from '../src/db.ts'
import { collectJobs } from '../src/search.ts'
import type { NormalizedJob, Source } from '../src/sources/types.ts'
import { filterJobs } from '../src/tui/filter.ts'
import { orderJobs, sectionCounts, viewCounts } from '../src/tui/sections.ts'

/**
 * Times the CPU work of a search and of the TUI list, on Bun, with made-up
 * jobs: no network, no model, no database. Not run in CI. Run it before and
 * after a change, on the same machine, and compare the medians.
 */

const RUNS = 50
const WARMUP = 10

const TITLES = [
    'Senior Platform Engineer',
    'Staff Security Engineer',
    'Site Reliability Engineer',
    'Software Engineering Intern',
    'Cloud Security Engineer (TS/SCI)',
    'Account Executive',
    'Platform Engineer',
]
const COMPANIES = ['Acme', 'Globex', 'Initech', 'Hooli', 'Some Staffing Co']
const LOCATIONS = [
    'Austin, TX',
    'Round Rock, Texas',
    'Remote - USA',
    'Remote',
    'New York, NY',
    'London, United Kingdom',
]
const SENTENCES = [
    'You will design, build and operate the systems our product teams ship on.',
    'We run Kubernetes on AWS and GCP, managed with Terraform and Argo CD.',
    'Candidates must be authorized to work in the country of employment.',
    'We value diversity of all kinds, including veteran or military status.',
    'On-call is shared across the team, with one week in six on rotation.',
]

const PLAN: SearchPlan = {
    keywords: ['Platform Engineer', 'Security Engineer'],
    trails: {
        'Platform Engineer': 'platform',
        'Security Engineer': 'security',
    },
    targets: [
        { city: 'Austin, TX', flexibility: 'in-person', region: 'austin' },
        { city: 'Round Rock', flexibility: 'in-person', region: 'austin' },
        { city: 'United States', flexibility: 'remote', region: 'remote' },
    ],
    filter: { excludeClearance: true, excludeTerms: ['Some Staffing Co'] },
}

/** mulberry32 with a fixed seed: every run gets the same jobs. */
function rng(seed: number): () => number {
    let a = seed
    return () => {
        a = (a + 0x6d2b79f5) | 0
        let t = Math.imul(a ^ (a >>> 15), a | 1)
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
}

const random = rng(1)

function pick<T>(items: readonly T[]): T {
    return items[Math.floor(random() * items.length)] as T
}

function makeJobs(
    count: number,
    source: NormalizedJob['source'],
): NormalizedJob[] {
    return Array.from({ length: count }, (_, i) => {
        const location = pick(LOCATIONS)
        return {
            sourceId: String(i),
            source,
            title: pick(TITLES),
            // Numbered so that some postings repeat, but not most of them.
            company: `${pick(COMPANIES)} ${Math.floor(random() * 40)}`,
            location,
            remoteType: location.startsWith('Remote') ? 'remote' : 'onsite',
            url: `https://jobs.example.com/${source}/${i}?utm_source=board`,
            postedAt: '2026-11-02T10:00:00Z',
            description: Array.from({ length: 12 }, () => pick(SENTENCES)).join(
                '\n',
            ),
        }
    })
}

function fixedSource(name: NormalizedJob['source'], count: number): Source {
    const jobs = makeJobs(count, name)
    return { name, scoped: false, search: async () => jobs }
}

const SOURCES = [
    fixedSource('greenhouse', 800),
    fixedSource('lever', 400),
    fixedSource('workday', 400),
]

const TRAILS = ['platform', 'security']
const STORED: StoredJob[] = makeJobs(2000, 'greenhouse').map((job) => ({
    ...job,
    trail: pick(TRAILS),
    listingId: listingId(job),
    firstSeenAt: '2026-11-01T00:00:00Z',
    lastSeenAt: '2026-11-20T00:00:00Z',
    lastCheckedAt: '2026-11-20T00:00:00Z',
    state: pick(['active', 'active', 'active', 'applied', 'archived'] as const),
    appliedAt: null,
    importedAt: null,
    regions: pick([['austin'], ['remote'], []]),
}))
const TAILORED = new Set(
    STORED.filter((_, i) => i % 7 === 0).map((job) => job.listingId),
)

async function time(name: string, run: () => unknown) {
    const samples: number[] = []
    for (let i = 0; i < WARMUP + RUNS; i++) {
        const start = performance.now()
        await run()
        if (i >= WARMUP) samples.push(performance.now() - start)
    }
    samples.sort((a, b) => a - b)
    const at = (q: number) =>
        (samples[Math.floor(q * (samples.length - 1))] ?? 0)
            .toFixed(2)
            .padStart(8)
    console.log(`${name.padEnd(34)}${at(0)}${at(0.5)}${at(0.95)}`)
}

// A filter that drops everything would make the timings look great.
const { jobs, failures } = await collectJobs(PLAN, SOURCES)
if (failures.length > 0 || jobs.length === 0) {
    throw new Error(
        `collectJobs kept ${jobs.length} jobs, ${failures.length} sources failed`,
    )
}

console.log(
    `Bun ${Bun.version}, ${RUNS} runs each, times in ms; collectJobs keeps ${jobs.length} jobs\n`,
)
console.log(`${''.padEnd(34)}     min  median     p95`)
await time('collectJobs, 1,600 jobs', () => collectJobs(PLAN, SOURCES))
await time('filterJobs, 2,000 jobs', () =>
    filterJobs(STORED, 'platform remote'),
)
await time('list order and counts, 2,000 jobs', () => {
    const ordered = orderJobs(STORED, 'active', TRAILS, TAILORED)
    sectionCounts(ordered, 'active', TRAILS)
    viewCounts(STORED, 'austin')
})
