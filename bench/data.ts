// Deterministic synthetic job data for the benchmarks. A fixed seed keeps
// every run on the same input, so results only move when the code does.

import type { StoredJob } from '../src/db.ts'
import type { NormalizedJob, RemoteType } from '../src/sources/types.ts'

/** mulberry32: small, fast, seedable. */
export function rng(seed: number): () => number {
    let a = seed >>> 0
    return () => {
        a = (a + 0x6d2b79f5) >>> 0
        let t = a
        t = Math.imul(t ^ (t >>> 15), t | 1)
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    }
}

function pick<T>(random: () => number, items: readonly T[]): T {
    return items[Math.floor(random() * items.length)] as T
}

const TITLES = [
    'Platform Engineer',
    'Senior Platform Engineer',
    'Security Engineer',
    'Staff Security Engineer',
    'Software Engineer, Backend',
    'Senior Software Engineer, Infrastructure',
    'Site Reliability Engineer',
    'DevOps Engineer',
    'Product Designer',
    'Data Engineer',
    'Software Engineering Intern',
    'Cloud Security Engineer (TS/SCI)',
    'Engineering Manager, Platform',
    'Account Executive',
]

const COMPANIES = [
    'Acme',
    'Globex',
    'Initech',
    'Umbrella Labs',
    'Hooli',
    'Vandelay Industries',
    'Stark Systems',
    'Wayne Enterprises',
    'Some Staffing Co',
    'Leidos',
    'Pied Piper',
    'Cyberdyne',
]

const LOCATIONS = [
    'Austin, TX',
    'Round Rock, Texas',
    'Cedar Park',
    'San Francisco, CA',
    'Oakland, California',
    'Remote - USA',
    'Remote, Texas',
    'Remote',
    'Anywhere in the world',
    'New York, NY',
    'Seattle, WA',
    'Dublin, Ireland',
    'London, United Kingdom',
    'Hybrid - Pleasanton',
    'Omaha, NE',
    'Toronto, Canada',
    'United States',
    'Berlin, Germany',
]

const REMOTE_TYPES: RemoteType[] = ['remote', 'hybrid', 'onsite', 'unknown']

const SENTENCES = [
    'You will design, build and operate the systems our product teams ship on.',
    'We run Kubernetes on AWS and GCP, managed with Terraform and Argo CD.',
    'Strong experience with Go, Python or Rust is a plus.',
    'You care about developer experience, fast feedback loops and good tooling.',
    'This role works closely with security, data and product engineering.',
    'We offer competitive salary, equity, and a generous learning budget.',
    'Candidates must be authorized to work in the country of employment.',
    'We are an equal opportunity employer and value diversity of all kinds, including veteran or military status.',
    'On-call is shared across the team, with one week in six on rotation.',
    'Some travel (less than 10%) to our offices may be required.',
]

/** A posting body as job boards send it: HTML with entities. */
export function htmlDescription(random: () => number, paragraphs: number) {
    const parts: string[] = ['<div class="content">']
    for (let p = 0; p < paragraphs; p++) {
        parts.push(`<h3>Section ${p + 1} &amp; more</h3><p>`)
        for (let s = 0; s < 4; s++) parts.push(`${pick(random, SENTENCES)} `)
        parts.push('</p><ul>')
        for (let s = 0; s < 3; s++) {
            parts.push(`<li>${pick(random, SENTENCES)}&nbsp;</li>`)
        }
        parts.push('</ul>')
    }
    parts.push('<br/><p>&quot;Apply today&quot; &lt;3</p></div>')
    return parts.join('')
}

function plainDescription(random: () => number, sentences: number) {
    const parts: string[] = []
    for (let s = 0; s < sentences; s++) parts.push(pick(random, SENTENCES))
    return parts.join('\n')
}

/**
 * `count` jobs as sources return them. Roughly one in eight repeats an
 * earlier posting (same company, title and location) so dedupe has work.
 */
export function makeJobs(
    count: number,
    seed: number,
    source: NormalizedJob['source'] = 'greenhouse',
): NormalizedJob[] {
    const random = rng(seed)
    const jobs: NormalizedJob[] = []
    for (let i = 0; i < count; i++) {
        const earlier = jobs[Math.floor(random() * jobs.length)]
        if (earlier && random() < 0.125) {
            jobs.push({ ...earlier, sourceId: `${seed}-${i}` })
            continue
        }
        jobs.push({
            sourceId: `${seed}-${i}`,
            source,
            title: pick(random, TITLES),
            company: pick(random, COMPANIES),
            location: pick(random, LOCATIONS),
            remoteType: pick(random, REMOTE_TYPES),
            url: `https://jobs.example.com/${seed}/${i}?utm_source=board&utm_medium=feed&gh_jid=${i}`,
            postedAt: '2026-11-02T10:00:00Z',
            description: plainDescription(random, 12),
        })
    }
    return jobs
}

/** `count` jobs as the TUI reads them from the database. */
export function makeStoredJobs(count: number, seed: number): StoredJob[] {
    const random = rng(seed)
    const states: StoredJob['state'][] = [
        'active',
        'active',
        'active',
        'applied',
        'archived',
    ]
    const trails = ['platform', 'security', undefined]
    const regions = [['austin'], ['remote'], ['austin', 'remote'], []]
    return makeJobs(count, seed).map((job, i) => {
        const trail = pick(random, trails)
        return {
            ...job,
            ...(trail && { trail }),
            listingId: `${job.source}:${job.sourceId}`,
            firstSeenAt: '2026-11-01T00:00:00Z',
            lastSeenAt: '2026-11-20T00:00:00Z',
            lastCheckedAt: '2026-11-20T00:00:00Z',
            state: pick(random, states),
            appliedAt: null,
            importedAt: i % 50 === 0 ? '2026-11-03T00:00:00Z' : null,
            regions: pick(random, regions),
        }
    })
}
