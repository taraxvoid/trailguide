// Benchmarks run on Node (see vitest.config.ts), which has no `bun:sqlite`.
// Modules under benchmark may import ones that import the database, so the
// import resolves to a stub that throws if a benchmark ever opens one.

import { registerHooks } from 'node:module'

const STUB = `export class Database {
    constructor() {
        throw new Error('bun:sqlite is not available in benchmarks')
    }
}`

registerHooks({
    resolve(specifier, context, nextResolve) {
        if (specifier === 'bun:sqlite') {
            return {
                url: `data:text/javascript,${encodeURIComponent(STUB)}`,
                shortCircuit: true,
            }
        }
        return nextResolve(specifier, context)
    },
})
