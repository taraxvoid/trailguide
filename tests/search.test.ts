import { afterEach, beforeEach, describe, expect, it, spyOn } from 'bun:test'
import type { SearchPlan } from '../src/config.ts'
import { RateLimitError } from '../src/http.ts'
import { collectJobs, formatRunMessage, groupKeywords } from '../src/search.ts'
import type {
    NormalizedJob,
    SearchParams,
    Source,
} from '../src/sources/types.ts'

function job(overrides: Partial<NormalizedJob>): NormalizedJob {
    return {
        sourceId: '1',
        source: 'greenhouse',
        title: 'Software Engineer',
        company: 'Acme',
        location: 'Omaha, NE',
        remoteType: 'onsite',
        url: 'https://example.com/1',
        postedAt: null,
        description: null,
        ...overrides,
    }
}

const NO_FILTER = { excludeClearance: false, excludeTerms: [] }

function fake(
    name: NormalizedJob['source'],
    scoped: boolean,
    respond: (params: SearchParams) => NormalizedJob[],
) {
    const calls: SearchParams[] = []
    const source: Source = {
        name,
        scoped,
        async search(params) {
            // The runner adds `warn`; tests only care about the query.
            const { warn: _warn, ...query } = params
            calls.push(query)
            return respond(params)
        },
    }
    return { source, calls }
}

function failing(
    name: NormalizedJob['source'],
    scoped: boolean,
    message: string,
): Source {
    return {
        name,
        scoped,
        async search() {
            throw new Error(message)
        },
    }
}

const OMAHA_AND_US: SearchPlan = {
    keywords: ['swe'],
    trails: {},
    filter: NO_FILTER,
    targets: [
        { city: 'Omaha metro', flexibility: 'in-person' },
        { city: 'United States', flexibility: 'remote' },
    ],
}

const ids = (jobs: NormalizedJob[]) => jobs.map((j) => j.sourceId).sort()

const THREE_REGIONS: SearchPlan = {
    keywords: ['swe'],
    trails: {},
    filter: NO_FILTER,
    targets: [
        { city: 'East Bay', flexibility: 'in-person', region: 'bay' },
        { city: 'Omaha metro', flexibility: 'in-person', region: 'omaha' },
        { city: 'United States', flexibility: 'remote', region: 'remote' },
    ],
}

describe('collectJobs regions', () => {
    const regionsById = (jobs: NormalizedJob[]) =>
        Object.fromEntries(jobs.map((j) => [j.sourceId, j.regions]))

    it('tags unscoped jobs with every matching region', async () => {
        const loose = fake('greenhouse', false, () => [
            job({
                sourceId: 'a',
                location: 'Oakland, CA',
                url: 'https://e.com/a',
            }),
            job({
                sourceId: 'b',
                title: 'Remote SWE',
                location: 'Remote - USA',
                remoteType: 'remote',
                url: 'https://e.com/b',
            }),
        ])
        const { jobs } = await collectJobs(THREE_REGIONS, [loose.source])
        expect(regionsById(jobs)).toEqual({ a: ['bay'], b: ['remote'] })
    })

    it("tags scoped jobs with the queried target's region", async () => {
        const scoped = fake('jsearch', true, (params) =>
            params.location === 'Omaha metro'
                ? [
                      job({
                          sourceId: 'o',
                          source: 'jsearch',
                          location: 'Somewhere',
                      }),
                  ]
                : [],
        )
        const { jobs } = await collectJobs(THREE_REGIONS, [scoped.source])
        expect(regionsById(jobs)).toEqual({ o: ['omaha'] })
    })
})

let errorSpy: { mockRestore(): void }
beforeEach(() => {
    errorSpy = spyOn(console, 'error').mockImplementation(() => {})
})
afterEach(() => errorSpy.mockRestore())

describe('collectJobs source calls', () => {
    const plan: SearchPlan = { ...OMAHA_AND_US, keywords: ['swe', 'devops'] }

    it('calls unscoped sources once with every keyword and no location', async () => {
        const loose = fake('greenhouse', false, () => [])
        await collectJobs(plan, [loose.source])
        expect(loose.calls).toEqual([{ role: ['swe', 'devops'] }])
    })

    it('skips sources that never label remote jobs for remote targets', async () => {
        const adzuna = fake('adzuna', true, () => [])
        adzuna.source.labelsRemote = false
        await collectJobs(plan, [adzuna.source])
        expect(adzuna.calls.map((c) => c.location).sort()).toEqual([
            'Omaha metro',
            'Omaha metro',
        ])
    })

    it('calls scoped sources once per keyword and location', async () => {
        const scoped = fake('jsearch', true, () => [])
        await collectJobs(plan, [scoped.source])
        const seen = scoped.calls
            .map((c) => `${c.role}|${c.location}|${c.remote === true}`)
            .sort()
        expect(seen).toEqual([
            'devops|Omaha metro|false',
            'devops|United States|true',
            'swe|Omaha metro|false',
            'swe|United States|true',
        ])
    })

    it('keeps at most two calls per scoped source in flight', async () => {
        const wide: SearchPlan = {
            ...plan,
            keywords: ['a', 'b', 'c', 'd', 'e', 'f'],
        }
        const peaks = new Map<string, number>()
        const tracked = (name: NormalizedJob['source']): Source => {
            let inFlight = 0
            return {
                name,
                scoped: true,
                async search() {
                    inFlight++
                    peaks.set(name, Math.max(peaks.get(name) ?? 0, inFlight))
                    await Bun.sleep(2)
                    inFlight--
                    return []
                },
            }
        }
        await collectJobs(wide, [tracked('jsearch'), tracked('adzuna')])
        expect(Object.fromEntries(peaks)).toEqual({ jsearch: 2, adzuna: 2 })
    })
})

describe('groupKeywords', () => {
    it('groups up to `size` keywords and never mixes trails', () => {
        const plan = {
            keywords: ['a', 'b', 'x', 'c', 'd', 'loose'],
            trails: { a: 'one', b: 'one', c: 'one', d: 'one', x: 'two' },
        }
        expect(groupKeywords(plan, 3)).toEqual([
            { roles: ['a', 'b', 'c'], trail: 'one' },
            { roles: ['d'], trail: 'one' },
            { roles: ['x'], trail: 'two' },
            { roles: ['loose'], trail: undefined },
        ])
    })
})

describe('collectJobs rate limits', () => {
    const plan: SearchPlan = {
        ...OMAHA_AND_US,
        keywords: ['a', 'b', 'c', 'd', 'e'],
        targets: [{ city: null, flexibility: 'any' }],
    }
    const limited = (failTimes: number, error = new RateLimitError('429')) => {
        let calls = 0
        const source: Source = {
            name: 'adzuna',
            scoped: true,
            async search(params) {
                if (++calls <= failTimes) throw error
                return [
                    job({
                        sourceId: String(params.role),
                        company: `${params.role}`,
                    }),
                ]
            },
        }
        return { source, calls: () => calls }
    }

    it('waits and retries, losing nothing', async () => {
        const { source, calls } = limited(2)
        const result = await collectJobs(plan, [source], {
            retryDelaysMs: [5, 5],
        })
        expect(ids(result.jobs)).toEqual(['a', 'b', 'c', 'd', 'e'])
        expect(result.failures).toEqual([])
        expect(calls()).toBe(7)
    })

    it('stops calling a source once retries run out', async () => {
        const { source, calls } = limited(Number.POSITIVE_INFINITY)
        const result = await collectJobs(plan, [source], { retryDelaysMs: [1] })
        expect(calls()).toBeLessThanOrEqual(4)
        expect(result.allFailed).toBe(true)
        expect(result.failures[0]?.message).toMatch(
            /^429; skipped \d more calls after being rate limited$/,
        )
    })

    it('does not retry when the quota is used up', async () => {
        const error = new RateLimitError('429', undefined, true)
        const { source, calls } = limited(Number.POSITIVE_INFINITY, error)
        await collectJobs(plan, [source], { retryDelaysMs: [1, 1] })
        expect(calls()).toBeLessThanOrEqual(2)
    })
})

describe('collectJobs onJobs', () => {
    it('hands over boards first, then scoped calls as they finish', async () => {
        const board = fake('greenhouse', false, () => [job({ sourceId: 'g' })])
        const slow: Source = {
            ...board.source,
            async search(params) {
                await Bun.sleep(20)
                return board.source.search(params)
            },
        }
        const scoped = fake('jsearch', true, (params) => [
            job({ sourceId: String(params.location), source: 'jsearch' }),
        ])
        const batches: string[][] = []
        await collectJobs(
            { ...OMAHA_AND_US, targets: OMAHA_AND_US.targets.slice(0, 1) },
            [scoped.source, slow],
            {
                onJobs: async (jobs) => {
                    batches.push(ids(jobs))
                },
            },
        )
        expect(batches).toEqual([['g'], ['Omaha metro']])
    })
})

describe('collectJobs filtering', () => {
    it('filters each location with its own flexibility', async () => {
        const loose = fake('greenhouse', false, () =>
            [
                job({
                    sourceId: 'a',
                    location: 'Omaha, NE',
                    remoteType: 'onsite',
                }),
                job({
                    sourceId: 'b',
                    location: 'La Vista, NE',
                    remoteType: 'unknown',
                }),
                job({
                    sourceId: 'c',
                    location: 'Remote - USA',
                    remoteType: 'remote',
                }),
                job({
                    sourceId: 'd',
                    location: 'Remote - Europe',
                    remoteType: 'remote',
                }),
                job({
                    sourceId: 'e',
                    location: 'Austin, TX',
                    remoteType: 'onsite',
                }),
                job({
                    sourceId: 'f',
                    location: 'Remote',
                    remoteType: 'unknown',
                }),
                job({
                    sourceId: 'g',
                    location: 'Omaha, NE',
                    remoteType: 'remote',
                }),
                job({
                    sourceId: 'h',
                    location: 'Omaha, NE',
                    remoteType: 'hybrid',
                }),
            ].map((j) => ({
                ...j,
                title: `SWE ${j.sourceId}`,
                url: `https://e.com/${j.sourceId}`,
            })),
        )
        const { jobs } = await collectJobs(OMAHA_AND_US, [loose.source])
        // a, b, h: in-person Omaha. c, f, g: remote and eligible for the US
        // (g is located in a US state). d: remote Europe. e: wrong city.
        expect(ids(jobs)).toEqual(['a', 'b', 'c', 'f', 'g', 'h'])
        expect(jobs.find((j) => j.sourceId === 'f')?.remoteType).toBe('remote')
    })

    it('trusts scoped sources for place and checks only the work type', async () => {
        const scoped = fake('jsearch', true, (params) =>
            params.location === 'Omaha metro'
                ? [
                      job({
                          sourceId: 's1',
                          source: 'jsearch',
                          location: 'Dallas, TX',
                          remoteType: 'unknown',
                          url: 'https://e.com/s1',
                      }),
                  ]
                : [
                      job({
                          sourceId: 's2',
                          source: 'jsearch',
                          title: 'Remote SWE',
                          location: 'Remote - Europe',
                          remoteType: 'remote',
                          url: 'https://e.com/s2',
                      }),
                      job({
                          sourceId: 's3',
                          source: 'jsearch',
                          title: 'Chicago SWE',
                          location: 'Chicago, IL',
                          remoteType: 'unknown',
                          url: 'https://e.com/s3',
                      }),
                  ],
        )
        const { jobs } = await collectJobs(OMAHA_AND_US, [scoped.source])
        expect(ids(jobs)).toEqual(['s1', 's2'])
    })

    it('checks only the work type when no location was given', async () => {
        const plan: SearchPlan = {
            keywords: ['swe'],
            trails: {},
            filter: NO_FILTER,
            targets: [{ city: null, flexibility: 'remote' }],
        }
        const loose = fake('greenhouse', false, () => [
            job({
                sourceId: 'r',
                location: 'Remote - Europe',
                remoteType: 'remote',
                url: 'https://e.com/r',
            }),
            job({ sourceId: 'o', title: 'Onsite SWE', url: 'https://e.com/o' }),
        ])
        expect(ids((await collectJobs(plan, [loose.source])).jobs)).toEqual([
            'r',
        ])
    })

    it('dedupes, drops internships, and drops clearance jobs only when asked', async () => {
        const respond = () => [
            job({ sourceId: 'h' }),
            job({ sourceId: 'h2' }), // same company/title/location as h
            job({ sourceId: 'i', title: 'SWE Intern', url: 'https://e.com/i' }),
            job({
                sourceId: 'c',
                title: 'SWE (Security Clearance)',
                url: 'https://e.com/c',
            }),
        ]
        const kept = await collectJobs(OMAHA_AND_US, [
            fake('greenhouse', false, respond).source,
        ])
        expect(kept.jobs.map((j) => j.title).sort()).toEqual([
            'SWE (Security Clearance)',
            'Software Engineer',
        ])
        const dropped = await collectJobs(
            {
                ...OMAHA_AND_US,
                filter: { excludeClearance: true, excludeTerms: [] },
            },
            [fake('greenhouse', false, respond).source],
        )
        expect(dropped.jobs.map((j) => j.title)).toEqual(['Software Engineer'])
    })

    it('drops listings that mention a configured term, as a whole word', async () => {
        const respond = () => [
            job({
                sourceId: 'a',
                title: 'Backend Engineer',
                company: 'Lockheed Co',
            }),
            job({
                sourceId: 'b',
                title: 'SWE',
                description: 'Onsite at Offutt AFB',
                url: 'https://e.com/b',
            }),
            job({
                sourceId: 'c',
                title: 'SWE II',
                description: 'We love C++ and offuttish things',
                url: 'https://e.com/c',
            }),
        ]
        const result = await collectJobs(
            {
                ...OMAHA_AND_US,
                filter: {
                    excludeClearance: false,
                    excludeTerms: ['lockheed', 'Offutt'],
                },
            },
            [fake('greenhouse', false, respond).source],
        )
        expect(result.jobs.map((j) => j.sourceId)).toEqual(['c'])
    })
})

describe('collectJobs failures', () => {
    it("records each failing source once and keeps the others' results", async () => {
        const plan: SearchPlan = {
            ...OMAHA_AND_US,
            keywords: ['swe', 'devops'],
        }
        const result = await collectJobs(plan, [
            failing('jsearch', true, 'JSearch request failed: 429'),
            fake('greenhouse', false, () => [job({})]).source,
        ])
        expect(result.failures).toEqual([
            { source: 'jsearch', message: 'JSearch request failed: 429' },
        ])
        expect(result.jobs).toHaveLength(1)
        expect(result.allFailed).toBe(false)
    })

    it('reports allFailed when every call fails', async () => {
        const result = await collectJobs(OMAHA_AND_US, [
            failing('jsearch', true, '429'),
            failing('remoteok', false, '500'),
        ])
        expect(result.allFailed).toBe(true)
        expect(result.failures.map((f) => f.source).sort()).toEqual([
            'jsearch',
            'remoteok',
        ])
    })

    it('is not allFailed with no sources at all', async () => {
        expect((await collectJobs(OMAHA_AND_US, [])).allFailed).toBe(false)
    })
})

describe('formatRunMessage', () => {
    it('summarizes counts and failed sources', () => {
        expect(formatRunMessage({ found: 3, new: 1, failures: [] })).toBe(
            '3 found, 1 new',
        )
        expect(
            formatRunMessage({
                found: 3,
                new: 1,
                failures: [
                    { source: 'jsearch', message: '429' },
                    { source: 'adzuna', message: 'timeout' },
                ],
            }),
        ).toBe('3 found, 1 new; failed: jsearch: 429, adzuna: timeout')
    })
})

describe('trails', () => {
    const plan: SearchPlan = {
        keywords: ['Platform Engineer', 'Security Engineer'],
        trails: {
            'Platform Engineer': 'platform',
            'Security Engineer': 'secplat',
        },
        filter: NO_FILTER,
        targets: [{ city: null, flexibility: 'any' }],
    }

    it("tags scoped results with their keyword's trail", async () => {
        const scoped = fake('jsearch', true, (params) => [
            job({
                sourceId: String(params.role),
                title: 'Engineer',
                company: String(params.role),
                url: `https://e.com/${params.role}`,
            }),
        ])
        const { jobs } = await collectJobs(plan, [scoped.source])
        expect(
            Object.fromEntries(jobs.map((j) => [j.sourceId, j.trail])),
        ).toEqual({
            'Platform Engineer': 'platform',
            'Security Engineer': 'secplat',
        })
    })

    it('tags unscoped results by the first keyword in the title', async () => {
        const loose = fake('greenhouse', false, () => [
            job({
                sourceId: 's',
                title: 'Senior Security Engineer',
                url: 'https://e.com/s',
            }),
            job({
                sourceId: 'n',
                title: 'Data Analyst',
                url: 'https://e.com/n',
            }),
            job({
                sourceId: 'w',
                title: 'Platform Engineering Manager',
                url: 'https://e.com/w',
            }),
        ])
        const { jobs } = await collectJobs(plan, [loose.source])
        expect(
            Object.fromEntries(jobs.map((j) => [j.sourceId, j.trail])),
        ).toEqual({
            s: 'secplat',
            n: undefined,
            w: undefined,
        })
    })
})
