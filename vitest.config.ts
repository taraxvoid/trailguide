// Benchmarks only (`bun run bench`); unit tests run on `bun test`. Vitest
// runs on Node, so the benchmarked code must not call Bun-only APIs.

import codspeedPlugin from '@codspeed/vitest-plugin'
import { defineConfig } from 'vitest/config'

export default defineConfig({
    plugins: [codspeedPlugin()],
    test: {
        include: ['bench/**/*.bench.ts'],
        // Node imports the TypeScript sources natively: Vite's module runner
        // would put an export getter on every cross-module call and add its
        // cost to every benchmark.
        experimental: { viteModuleRunner: false },
        execArgv: ['--import', './bench/node-hooks.mjs'],
    },
})
