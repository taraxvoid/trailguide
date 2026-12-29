import type { Database } from 'bun:sqlite'
import { beforeEach, describe, expect, it } from 'bun:test'
import { createJobStore, refreshListings } from '../src/cli.ts'
import {
    getJob,
    type ListingState,
    openDb,
    setJobState,
    upsertJobs,
} from '../src/db.ts'
import type { Liveness } from '../src/liveness.ts'
import type { NormalizedJob } from '../src/sources/types.ts'

const LONG_AGO = '2024-01-01T00:00:00.000Z'

let db: Database
beforeEach(() => {
    db = openDb(':memory:')
})

function job(sourceId: string, source: NormalizedJob['source']): NormalizedJob {
    return {
        sourceId,
        source,
        title: `Engineer ${sourceId}`,
        company: 'Acme',
        location: 'Omaha, NE',
        remoteType: 'onsite',
        url: `https://example.com/${sourceId}`,
        postedAt: null,
        description: null,
    }
}

function store(
    id: string,
    state: ListingState,
    source: NormalizedJob['source'] = 'greenhouse',
    checkedAt = LONG_AGO,
) {
    upsertJobs(db, [job(id, source)])
    setJobState(db, `${source}:${id}`, state, checkedAt)
}

const always = (liveness: Liveness) => async () => liveness
const stateOf = (id: string) => getJob(db, id)?.state

describe('refreshListings', () => {
    it('sets inactive Greenhouse jobs back to active if they load', async () => {
        store('1', 'inactive')
        store('2', 'inactive', 'jsearch')
        store('3', 'archived')
        store('4', 'applied')
        const result = await refreshListings(db, always('live'))
        expect(stateOf('greenhouse:1')).toBe('active')
        expect(stateOf('jsearch:2')).toBe('inactive')
        expect(stateOf('greenhouse:3')).toBe('archived')
        expect(stateOf('greenhouse:4')).toBe('applied')
        expect(result).toEqual({
            checked: 1,
            skipped: 0,
            activated: 1,
            restored: 1,
            archived: 0,
        })
    })

    it('leaves inactive jobs that are closed or could not be checked', async () => {
        for (const liveness of ['dead', 'unknown'] as const) {
            store('1', 'inactive')
            await refreshListings(db, always(liveness))
            expect(stateOf('greenhouse:1')).toBe('inactive')
        }
    })

    it('archives active jobs only on a clear answer', async () => {
        store('1', 'active')
        await refreshListings(db, always('unknown'))
        expect(stateOf('greenhouse:1')).toBe('active')
        store('1', 'active')
        const result = await refreshListings(db, always('dead'))
        expect(stateOf('greenhouse:1')).toBe('archived')
        expect(result).toMatchObject({ archived: 1, activated: 0 })
    })

    it('skips jobs checked in the last 24 hours', async () => {
        store('1', 'inactive', 'greenhouse', new Date().toISOString())
        const result = await refreshListings(db, always('live'))
        expect(result).toMatchObject({ checked: 0, skipped: 1 })
    })
})

describe('createJobStore states', () => {
    const save = (liveness: Liveness, ...jobs: NormalizedJob[]) =>
        createJobStore(db, always(liveness)).save(jobs)

    it('stores a new job as inactive only when it is dead', async () => {
        await save('dead', job('1', 'greenhouse'))
        await save('unknown', job('2', 'greenhouse'))
        expect(stateOf('greenhouse:1')).toBe('inactive')
        expect(stateOf('greenhouse:2')).toBe('active')
    })

    it('restores an inactive Greenhouse job a search finds live', async () => {
        store('1', 'inactive')
        store('2', 'inactive', 'jsearch')
        await save('live', job('1', 'greenhouse'), job('2', 'jsearch'))
        expect(stateOf('greenhouse:1')).toBe('active')
        expect(stateOf('jsearch:2')).toBe('inactive')
    })

    it('keeps applied and archived jobs as they are', async () => {
        for (const liveness of ['dead', 'live'] as const) {
            store('1', 'applied')
            store('2', 'archived')
            await save(liveness, job('1', 'greenhouse'), job('2', 'greenhouse'))
            expect(stateOf('greenhouse:1')).toBe('applied')
            expect(stateOf('greenhouse:2')).toBe('archived')
        }
    })
})
