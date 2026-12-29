import type { SearchPlan, SearchTarget } from './config.ts'
import { dedupe } from './dedupe.ts'
import { RateLimitError } from './http.ts'
import { createPacer, type Pacer } from './limit.ts'
import { matches, normalizeRemoteType } from './sources/location.ts'
import type { NormalizedJob, SearchParams, Source } from './sources/types.ts'
import { stripTrackingParams } from './url.ts'

const INTERNSHIP_PATTERN = /\bintern(?:ship)?s?\b/i
// Defense and government contractors, matched on the employer or title only:
// a commercial listing may name one as a customer.
const GOVMIL_EMPLOYERS =
    /\b(?:Lockheed|Raytheon|RTX|Northrop|General Dynamics|GDIT|Leidos|SAIC|Booz Allen|CACI|ManTech|Peraton|BAE Systems|Parsons|KBR|Deloitte)\b/i
// Clearance and defense terms anywhere in the listing. Bare "military" and
// "clearance" are left out: EEO boilerplate ("veteran or military status")
// would otherwise hide most US listings.
const GOVMIL_TERMS =
    /\b(?:(?:security|active|secret|government|federal|dod|ts) clearances?|clearance (?:is )?required|(?:obtain|maintain) (?:a |an )?clearance|top secret|(?:ci|full[- ]scope) poly(?:graph)?|polygraph|public trust (?:clearance|position)|department of (?:defense|war)|warfighters?|DoD 8[15][47]0)\b/i
// Acronyms, case-sensitive so "sci" or "dod" in ordinary words never match.
const GOVMIL_ACRONYMS = /\b(?:TS\/SCI|SCI|DoD|DoDIN)\b/

export function isInternship(job: NormalizedJob): boolean {
    return INTERNSHIP_PATTERN.test(job.title)
}

/** Whether the company, title or description contains any of `terms` as a whole word. */
export function mentionsAny(job: NormalizedJob, terms: string[]): boolean {
    if (terms.length === 0) return false
    const text = `${job.company}\n${job.title}\n${job.description ?? ''}`
    return terms.some((term) =>
        new RegExp(
            `(?<![a-z0-9])${term.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![a-z0-9])`,
            'i',
        ).test(text),
    )
}

export function requiresClearance(job: NormalizedJob): boolean {
    if (GOVMIL_EMPLOYERS.test(`${job.company} ${job.title}`)) return true
    const text = `${job.title}\n${job.description ?? ''}`
    return GOVMIL_TERMS.test(text) || GOVMIL_ACRONYMS.test(text)
}

export interface SourceFailure {
    source: string
    message: string
}

export interface CollectResult {
    jobs: NormalizedJob[]
    failures: SourceFailure[]
    /** At least one call was made and none succeeded. */
    allFailed: boolean
}

/** What `runSearch` returns and the run message is built from. */
export interface SearchResult {
    found: number
    new: number
    failures: SourceFailure[]
}

export function formatRunMessage(result: SearchResult): string {
    const failed =
        result.failures.length > 0
            ? `; failed: ${result.failures.map((f) => `${f.source}: ${f.message}`).join(', ')}`
            : ''
    return `${result.found} found, ${result.new} new${failed}`
}

/**
 * The trail for a job from an unscoped source, which was searched with every
 * keyword at once: the first keyword (in config order) its title contains.
 */
export function trailFromTitle(
    title: string,
    plan: Pick<SearchPlan, 'keywords' | 'trails'>,
): string | undefined {
    const role = plan.keywords.find((k) => {
        const escaped = k.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
        return new RegExp(`(?<![a-z0-9])${escaped}(?![a-z0-9])`, 'i').test(
            title,
        )
    })
    return role === undefined ? undefined : plan.trails[role]
}

function withTrail(
    job: NormalizedJob,
    trail: string | undefined,
): NormalizedJob {
    return trail ? { ...job, trail } : job
}

/** Tags a job with the regions of the targets it satisfied. */
function withRegions(job: NormalizedJob, hit: SearchTarget[]): NormalizedJob {
    const regions = [
        ...new Set(hit.flatMap((t) => (t.region ? [t.region] : []))),
    ]
    return regions.length > 0 ? { ...job, regions } : job
}

/**
 * Scoped sources are search APIs with rate limits (adzuna, jsearch) called
 * once per (keywords, target). At most this many calls run at once, spaced by
 * the source's own `minIntervalMs`.
 */
const SCOPED_CONCURRENCY = 2

/** Waits before retrying a 429 that names no Retry-After; then give up. */
const RETRY_DELAYS_MS = [15_000, 60_000]

function scopedParams(roles: string[], target: SearchTarget): SearchParams {
    return {
        role: roles.length === 1 ? (roles[0] as string) : roles,
        location: target.city ?? undefined,
        remote: target.flexibility === 'remote' ? true : undefined,
    }
}

/**
 * Keywords in groups of at most `size`, in config order. A group never mixes
 * resume trails, so every job it finds still gets the right one.
 */
export function groupKeywords(
    { keywords, trails }: Pick<SearchPlan, 'keywords' | 'trails'>,
    size: number,
): { roles: string[]; trail: string | undefined }[] {
    const trailOf = new Map(Object.entries(trails))
    const byTrail = Map.groupBy(keywords, (role) => trailOf.get(role))
    return [...byTrail].flatMap(([trail, roles]) =>
        Array.from({ length: Math.ceil(roles.length / size) }, (_, i) => ({
            roles: roles.slice(i * size, (i + 1) * size),
            trail,
        })),
    )
}

/** Dedupes, then drops what the filters exclude. */
function finalize(jobs: NormalizedJob[], plan: SearchPlan): NormalizedJob[] {
    return dedupe(jobs)
        .filter((job) => !isInternship(job))
        .filter(
            (job) => !plan.filter.excludeClearance || !requiresClearance(job),
        )
        .filter((job) => !mentionsAny(job, plan.filter.excludeTerms))
        .map((job) => ({ ...job, url: stripTrackingParams(job.url) }))
}

export interface CollectOptions {
    /**
     * Gets each batch of matching jobs as its call finishes, so they can be
     * stored before the search ends. Batches from scoped sources come after
     * every unscoped source is done: a company board's own copy of a job
     * beats an aggregator's. The same job can appear in several batches.
     */
    onJobs?: (jobs: NormalizedJob[]) => Promise<void>
    retryDelaysMs?: number[]
}

interface ScopedSource {
    source: Source
    pacer: Pacer
    /** Set once retries run out: no more calls to this source. */
    stopped: boolean
    skipped: number
}

/**
 * Runs every keyword in every target. Unscoped sources are called once with
 * all keywords and no location, and their jobs are checked against every
 * target; scoped sources are called once per (keyword group, target) and only
 * the work type is checked. Scoped sources that never label remote jobs
 * (adzuna) are skipped for remote targets. A rate-limited scoped source is
 * retried after a wait, then dropped for the rest of the search. A failing
 * source is recorded, never thrown.
 */
export async function collectJobs(
    plan: SearchPlan,
    sources: Source[],
    options: CollectOptions = {},
): Promise<CollectResult> {
    const retryDelays = options.retryDelaysMs ?? RETRY_DELAYS_MS
    const failures = new Map<string, string>()
    let calls = 0
    let succeeded = 0

    const warn = (source: Source, message: string, log = message) => {
        console.error(`[${source.name}] ${log}`)
        if (!failures.has(source.name)) {
            failures.set(source.name, message.slice(0, 120))
        }
    }
    const fail = (source: Source, err: unknown) => {
        const message = err instanceof Error ? err.message : String(err)
        warn(source, message, `search failed: ${message}`)
        return []
    }

    const call = async (
        source: Source,
        params: SearchParams,
    ): Promise<NormalizedJob[]> => {
        const jobs = await source.search({
            ...params,
            warn: (message) => {
                warn(source, message)
            },
        })
        succeeded++
        return jobs.map(normalizeRemoteType)
    }

    const callScoped = (
        scoped: ScopedSource,
        params: SearchParams,
    ): Promise<NormalizedJob[]> => {
        const { source, pacer } = scoped
        // Retries stay in the same slot: queued calls would hit the same limit.
        return pacer.run(async () => {
            for (let attempt = 0; ; attempt++) {
                if (scoped.stopped) {
                    scoped.skipped++
                    return []
                }
                if (attempt === 0) calls++
                try {
                    return await call(source, params)
                } catch (err) {
                    if (!(err instanceof RateLimitError)) {
                        return fail(source, err)
                    }
                    const delay = retryDelays.at(attempt)
                    if (err.exhausted || delay === undefined) {
                        scoped.stopped = true
                        return fail(source, err)
                    }
                    pacer.pause(err.retryAfterMs ?? delay)
                    await pacer.turn()
                }
            }
        })
    }

    const save = async (jobs: NormalizedJob[]) => {
        const batch = finalize(jobs, plan)
        if (batch.length > 0) await options.onJobs?.(batch)
        return jobs
    }

    const scoped = sources
        .filter((s) => s.scoped)
        .map(
            (source): ScopedSource => ({
                source,
                pacer: createPacer(
                    SCOPED_CONCURRENCY,
                    source.minIntervalMs ?? 0,
                ),
                stopped: false,
                skipped: 0,
            }),
        )

    const unscopedDone = Promise.all(
        sources
            .filter((s) => !s.scoped)
            .map(async (source) => {
                calls++
                const found = await call(source, { role: plan.keywords }).catch(
                    (err) => fail(source, err),
                )
                return save(
                    found.flatMap((job) => {
                        const hit = plan.targets.filter((target) =>
                            matches(job, target),
                        )
                        if (hit.length === 0) return []
                        const trail = trailFromTitle(job.title, plan)
                        return [withRegions(withTrail(job, trail), hit)]
                    }),
                )
            }),
    )

    const [loose, perCall] = await Promise.all([
        unscopedDone,
        Promise.all(
            scoped.flatMap((entry) =>
                groupKeywords(plan, entry.source.rolesPerCall ?? 1).flatMap(
                    ({ roles, trail }) =>
                        plan.targets
                            .filter(
                                (target) =>
                                    entry.source.labelsRemote !== false ||
                                    target.flexibility !== 'remote',
                            )
                            .map(async (target) => {
                                const found = await callScoped(
                                    entry,
                                    scopedParams(roles, target),
                                )
                                await unscopedDone
                                return save(
                                    found
                                        .filter((job) =>
                                            matches(job, target, {
                                                scoped: true,
                                            }),
                                        )
                                        .map((job) =>
                                            withRegions(withTrail(job, trail), [
                                                target,
                                            ]),
                                        ),
                                )
                            }),
                ),
            ),
        ),
    ])

    for (const { source, skipped } of scoped) {
        if (skipped === 0) continue
        const note = `skipped ${skipped} more calls after being rate limited`
        console.error(`[${source.name}] ${note}`)
        failures.set(source.name, `${failures.get(source.name)}; ${note}`)
    }

    return {
        jobs: finalize([...loose.flat(), ...perCall.flat()], plan),
        failures: [...failures].map(([source, message]) => ({
            source,
            message,
        })),
        allFailed: calls > 0 && succeeded === 0,
    }
}
