import { readFileSync } from 'node:fs'
import { describe, test } from 'vitest'
import { parseConfig } from '../src/config.ts'
import { applyPlan, sanitizePlan } from '../src/tailor/plan.ts'
import { parseResume, toMarkdown } from '../src/tailor/resumeDoc.ts'
import { toTypst } from '../src/tailor/typst.ts'

const RESUME = readFileSync(
    new URL('../tests/fixtures/resume-sample.md', import.meta.url),
    'utf8',
)

const CONFIG = readFileSync(
    new URL('../trailguide.example.toml', import.meta.url),
    'utf8',
)

/** A model answer that reverses every order it may touch, plus one made-up id. */
function reversedPlan(doc: ReturnType<typeof parseResume>) {
    const highlights = doc.sections.find((s) => s.kind === 'highlights')
    const experience = doc.sections.find((s) => s.kind === 'experience')
    const skills = doc.sections.find((s) => s.kind === 'skills')
    const groups =
        (experience?.kind === 'experience' && experience.entries) || []
    const skillGroups = (skills?.kind === 'skills' && skills.groups) || []
    return {
        highlightOrder: [
            'invented-id',
            ...(highlights?.kind === 'highlights' ? highlights.bullets : [])
                .map((b) => b.id)
                .reverse(),
        ],
        experience: groups.map((g) => ({
            id: g.id,
            bulletOrder: g.bullets.map((b) => b.id).reverse(),
        })),
        skillGroupOrder: skillGroups.map((g) => g.id).reverse(),
        skills: skillGroups.map((g) => ({
            id: g.id,
            bulletOrder: g.bullets.map((b) => b.id).reverse(),
        })),
    }
}

const RAW_PLAN = reversedPlan(parseResume(RESUME))

describe('tailor', () => {
    test('tailor pipeline', async ({ bench }) => {
        // Everything `trailguide tailor` does around the model call and Typst.
        await bench('parse, sanitize, apply and render a resume', () => {
            const doc = parseResume(RESUME)
            const { plan } = sanitizePlan(doc, RAW_PLAN)
            const tailored = applyPlan(doc, plan)
            toMarkdown(tailored)
            toTypst(tailored)
        }).run()
    })

    test('parseConfig', async ({ bench }) => {
        await bench('parseConfig: example config', () => {
            parseConfig(CONFIG, 'trailguide.example.toml')
        }).run()
    })
})
