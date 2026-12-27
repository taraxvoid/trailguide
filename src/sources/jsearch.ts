import { httpFetch, RateLimitError } from '../http.ts'
import { toArray } from './params.ts'
import type { NormalizedJob, SearchParams, Source } from './types.ts'

interface JSearchJob {
    job_id: string
    job_title: string
    employer_name: string
    job_city: string | null
    job_state: string | null
    job_country: string | null
    job_is_remote: boolean
    job_apply_link: string
    job_posted_at_datetime_utc: string | null
    job_description: string | null
}

interface JSearchResponse {
    data: {
        jobs: JSearchJob[]
    }
}

/**
 * Keywords joined into one query. A query returns 10 jobs however many it
 * names, so this trades results per keyword for the free plan's 200 requests
 * a month.
 */
const ROLES_PER_CALL = 3
const MIN_INTERVAL_MS = 1_100

/** `"A" OR "B" in Omaha`: Google for Jobs syntax, which JSearch passes on. */
function toQuery(roles: string[], location: string | undefined): string {
    const role =
        roles.length === 1
            ? roles[0]
            : roles.map((r) => `"${r.replaceAll('"', '')}"`).join(' OR ')
    return [role, location].filter(Boolean).join(' in ')
}

function toRemoteType(job: JSearchJob): NormalizedJob['remoteType'] {
    return job.job_is_remote ? 'remote' : 'unknown'
}

function toLocation(job: JSearchJob): string {
    return (
        [job.job_city, job.job_state, job.job_country]
            .filter(Boolean)
            .join(', ') || 'unknown'
    )
}

export function createJSearchSource(apiKey: string): Source {
    return {
        name: 'jsearch',
        scoped: true,
        rolesPerCall: ROLES_PER_CALL,
        minIntervalMs: MIN_INTERVAL_MS,
        async search(params: SearchParams): Promise<NormalizedJob[]> {
            const roles = toArray(params.role)
            const locations = params.location
                ? toArray(params.location)
                : [undefined]
            const results = await Promise.all(
                locations.map(async (location) => {
                    const url = new URL(
                        'https://jsearch.p.rapidapi.com/search-v2',
                    )
                    url.searchParams.set('query', toQuery(roles, location))
                    if (params.remote) {
                        url.searchParams.set('remote_jobs_only', 'true')
                    }

                    const res = await httpFetch(url, {
                        headers: {
                            'X-RapidAPI-Key': apiKey,
                            'X-RapidAPI-Host': 'jsearch.p.rapidapi.com',
                        },
                    })
                    if (res.status === 429) {
                        throw RateLimitError.from('JSearch', res)
                    }
                    if (!res.ok) {
                        throw new Error(
                            `JSearch request failed: ${res.status} ${await res.text()}`,
                        )
                    }

                    const body = (await res.json()) as JSearchResponse
                    return body.data.jobs.map((job) => ({
                        sourceId: job.job_id,
                        source: 'jsearch' as const,
                        title: job.job_title,
                        company: job.employer_name,
                        location: toLocation(job),
                        remoteType: toRemoteType(job),
                        url: job.job_apply_link,
                        postedAt: job.job_posted_at_datetime_utc,
                        description: job.job_description,
                    }))
                }),
            )

            return results.flat()
        },
    }
}
