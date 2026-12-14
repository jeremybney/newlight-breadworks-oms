// Read-only Detrack client for the ALLNP delivery monitor.
//   * Only GET requests are ever made (the request method is fixed in this file, and the tests check it).
//   * Live access is OFF unless DETRACK_LIVE_ENABLED is exactly "true" (see liveEnabled).
//   * Handles pagination, a per-request timeout, rate limits (HTTP 429 with Retry-After) and retries for network and 5xx errors.
//   * Anything that could leave the list of jobs incomplete (a page that cannot be read, too many pages, a bad response)
//     throws, so a partial list is never mistaken for the full day.
// The API key is read from the environment by the caller and is never written to logs or error messages.

export const DETRACK_BASE_URL = 'https://app.detrack.com/api/v2'

export class DetrackError extends Error {
  constructor(message: string, readonly retryable = false, readonly status?: number) { super(message); this.name = 'DetrackError' }
}

export const liveEnabled = (env: Record<string, string | undefined> = process.env) => env.DETRACK_LIVE_ENABLED === 'true'

export interface FetchJobsOptions {
  apiKey: string
  baseUrl?: string
  fetchImpl?: typeof fetch
  sleep?: (ms: number) => Promise<void>
  timeoutMs?: number         // per request
  maxAttempts?: number       // per page
  pageSize?: number          // Detrack allows up to 100
  maxPages?: number          // safety stop; exceeding it is an error, not a silent cut-off
  totalBudgetMs?: number     // stop retrying when the whole fetch has taken this long
  now?: () => number
}

const defaultSleep = (ms: number) => new Promise<void>(r => setTimeout(r, ms))
const clean = (s: string, key: string) => (key ? s.split(key).join('[key]') : s)

async function getPage(url: string, o: Required<Pick<FetchJobsOptions, 'apiKey' | 'timeoutMs' | 'maxAttempts'>> & { fetchImpl: typeof fetch; sleep: (ms: number) => Promise<void>; now: () => number; deadline: number }) {
  let lastErr: DetrackError | null = null
  for (let attempt = 1; attempt <= o.maxAttempts; attempt++) {
    const ctl = new AbortController()
    const timer = setTimeout(() => ctl.abort(), o.timeoutMs)
    let waitMs = Math.min(500 * 2 ** (attempt - 1), 8000) + Math.floor(Math.random() * 200)
    try {
      const res = await o.fetchImpl(url, { method: 'GET', headers: { 'X-API-KEY': o.apiKey, Accept: 'application/json' }, signal: ctl.signal })
      if (res.status === 429) {
        const ra = Number(res.headers.get('retry-after'))
        waitMs = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 30_000) : Math.max(waitMs, 2000)
        lastErr = new DetrackError('Detrack rate limit (HTTP 429)', true, 429)
      } else if (res.status >= 500) {
        lastErr = new DetrackError(`Detrack server error (HTTP ${res.status})`, true, res.status)
      } else if (res.status === 401 || res.status === 403) {
        throw new DetrackError(`Detrack rejected the API key (HTTP ${res.status})`, false, res.status)
      } else if (!res.ok) {
        throw new DetrackError(`Detrack request failed (HTTP ${res.status})`, false, res.status)
      } else {
        let body: any
        try { body = await res.json() } catch { throw new DetrackError('Detrack returned a response that is not valid JSON', false, res.status) }
        if (!body || !Array.isArray(body.data)) throw new DetrackError('Detrack response has no "data" list', false, res.status)
        return body as { data: any[]; links?: { next?: string | null } }
      }
    } catch (e: any) {
      if (e instanceof DetrackError) { if (!e.retryable) throw e; lastErr = e }
      else lastErr = new DetrackError(ctl.signal.aborted ? `Detrack request timed out after ${o.timeoutMs} ms` : `Detrack network error: ${clean(String(e?.message || e), o.apiKey)}`, true)
    } finally { clearTimeout(timer) }
    if (attempt === o.maxAttempts || o.now() + waitMs > o.deadline) break
    await o.sleep(waitMs)
  }
  throw lastErr || new DetrackError('Detrack request failed', true)
}

/** Every job for one delivery date (YYYY-MM-DD), all pages. Throws if the list cannot be read in full. */
export async function fetchJobsForDate(date: string, opt: FetchJobsOptions): Promise<any[]> {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new DetrackError('Bad date for Detrack request')
  if (!opt.apiKey) throw new DetrackError('DETRACK_API_KEY is not set')
  const base = (opt.baseUrl || DETRACK_BASE_URL).replace(/\/$/, '')
  const pageSize = Math.min(opt.pageSize ?? 100, 100)
  const maxPages = opt.maxPages ?? 50
  const now = opt.now ?? Date.now
  const o = {
    apiKey: opt.apiKey, timeoutMs: opt.timeoutMs ?? 10_000, maxAttempts: opt.maxAttempts ?? 4,
    fetchImpl: opt.fetchImpl ?? fetch, sleep: opt.sleep ?? defaultSleep, now, deadline: now() + (opt.totalBudgetMs ?? 20_000),
  }
  const jobs: any[] = []
  const seenUrls = new Set<string>()
  let url: string | null = `${base}/dn/jobs?date=${date}&page=1&limit=${pageSize}`
  for (let page = 1; url; page++) {
    if (page > maxPages) throw new DetrackError(`More than ${maxPages} pages of jobs. Stopping so a partial list is not used.`)
    if (seenUrls.has(url)) throw new DetrackError('Detrack pagination looped')
    seenUrls.add(url)
    const body = await getPage(url, o)
    jobs.push(...body.data)
    const next = body.links?.next
    if (next) {
      // Only follow next links that stay on the Detrack API host. A link anywhere else is an error, never followed.
      const nu = new URL(next, base + '/')
      if (nu.origin !== new URL(base).origin) throw new DetrackError('Detrack pagination pointed to an unexpected host')
      url = nu.toString()
    } else if (body.data.length >= pageSize) {
      url = `${base}/dn/jobs?date=${date}&page=${page + 1}&limit=${pageSize}`   // no next link but a full page: ask for the next page
    } else url = null
  }
  return jobs
}
