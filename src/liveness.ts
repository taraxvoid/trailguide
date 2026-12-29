import { httpFetch } from './http.ts'
import { type JobRef, parseJobUrl } from './importUrl.ts'

/** `unknown`: no usable answer (timeout, offline, blocked), so change nothing. */
export type Liveness = 'live' | 'dead' | 'unknown'

const CHECK_TIMEOUT_MS = 15_000

/**
 * What a closed listing says about itself. Each one is a whole statement: a
 * bare "404", "not found" or "expired" also turns up in icons, ids, scripts
 * and job descriptions.
 */
const CLOSED_PATTERNS = [
    /(?<!\b(until|unless|once|when|if|after) (the|this) )\b(job|position|posting|listing|opportunity|role|vacancy|ad) (is no longer (available|active|open)|(has|is) expired)\b/i,
    // "until the position is filled" is ordinary job description wording.
    /(?<!\b(until|unless|once|when|if|after) )\bthis (job|position|posting|listing|opportunity|role|vacancy|ad) (was|has been|is now) (filled|removed|closed)\b/i,
    /\bno longer accepting applications\b/i,
    /\b(job|page|position|posting) not found\b/i,
    /\bthis (job|page|position|posting) (doesn['’]t|does not|no longer) exists?\b/i,
]

/** The text a reader sees, without scripts, styles, icons, comments or tags. */
export function visibleText(html: string): string {
    return html
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(
            /<(script|style|svg|noscript|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi,
            ' ',
        )
        .replace(/<[^>]*>/g, ' ')
        .replace(/&nbsp;/gi, ' ')
        .replace(/&(#39|#x27|apos|rsquo);/gi, "'")
        .replace(/\s+/g, ' ')
        .trim()
}

/** The board's own record of one posting, for boards whose page can't tell. */
function apiUrl(ref: JobRef): string | null {
    // A closed Greenhouse job redirects to the company's job list, status 200.
    if (ref.kind === 'greenhouse') {
        return `https://boards-api.greenhouse.io/v1/boards/${ref.slug}/jobs/${ref.id}`
    }
    // Workday serves the same empty page for every job, open or closed.
    if (ref.kind === 'workday') {
        return `https://${ref.slug}.${ref.host}.myworkdayjobs.com/wday/cxs/${ref.slug}/${ref.site}${ref.externalPath}`
    }
    return null
}

function boardApiUrl(url: string): string | null {
    try {
        return apiUrl(parseJobUrl(url))
    } catch {
        // Not a link to a single posting: only its page can be checked.
        return null
    }
}

async function checkApi(url: string, signal: AbortSignal): Promise<Liveness> {
    const res = await httpFetch(url, {
        headers: { Accept: 'application/json' },
        signal,
    })
    if (res.ok) return 'live'
    if (res.status === 404 || res.status === 410) return 'dead'
    // S22, "permission denied": Workday's answer for an unpublished posting.
    // Any other 403 is a block, which says nothing about the job.
    if (res.status === 403 && /"errorCode":\s*"S22"/.test(await res.text())) {
        return 'dead'
    }
    return 'unknown'
}

/** True when a link to a page inside a site ended up on a home page. */
function landedOnHomePage(from: string, to: string): boolean {
    if (!to) return false
    return new URL(from).pathname !== '/' && new URL(to).pathname === '/'
}

async function checkPage(url: string, signal: AbortSignal): Promise<Liveness> {
    const res = await httpFetch(url, { redirect: 'follow', signal })
    if (res.status === 404 || res.status === 410) return 'dead'
    if (!res.ok) return 'unknown'
    if (landedOnHomePage(url, res.url)) return 'dead'
    const text = visibleText(await res.text())
    return CLOSED_PATTERNS.some((p) => p.test(text)) ? 'dead' : 'live'
}

/**
 * Whether a listing is still open. Only a clear answer counts as `dead`: a
 * failed request may just mean this machine is offline.
 */
export async function checkListing(url: string): Promise<Liveness> {
    const signal = AbortSignal.timeout(CHECK_TIMEOUT_MS)
    const api = boardApiUrl(url)
    try {
        return await (api ? checkApi(api, signal) : checkPage(url, signal))
    } catch {
        return 'unknown'
    }
}
