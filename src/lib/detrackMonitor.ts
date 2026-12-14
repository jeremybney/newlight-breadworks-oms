// ALLNP delivery monitor: the pure logic (no network, no database, no email sending).
// netlify/functions/detrack-monitor.ts and src/lib/detrackRun.ts load the data and send; this file decides what is an exception.
//
// Rules this file enforces:
//   * Status-based exceptions (failed, returned, partially completed, outstanding) are decided here, deterministically.
//     Nothing an AI says can clear or lower them.
//   * Driver notes are untrusted text. They are matched against fixed English and Spanish word lists (with spelling tolerance).
//     Only notes that are neither clearly a concern nor clearly routine are given to the optional AI reviewer, and the AI can only
//     answer routine / concern (from a fixed list of categories) / ambiguous. Ambiguous notes are flagged for a human.
//   * The original driver note is always kept verbatim in the result. Recommended actions are fixed templates, never invented facts.

export type Severity = 'high' | 'medium' | 'low'
export type ConcernCategory = 'missing_product' | 'damaged' | 'wrong_delivery' | 'access' | 'unusual_location' | 'refused' | 'other_concern'
export type ReasonCode =
  | 'failed' | 'returned' | 'partial' | 'outstanding' | 'unknown_status' | 'rejected_items' | 'late' | 'no_pod_time'
  | ConcernCategory | 'ambiguous_note'

export const DEADLINE_HOUR_ET = 10
export const TZ = 'America/New_York'

/** The only fields we keep from a Detrack job (data minimization: addresses, phone numbers, etc. are dropped on arrival). */
export interface Job {
  id: string                    // do_number
  customer: string              // deliver_to_collect_from
  status: string                // Detrack status code, lower-case (completed, completed_partial, failed, return, dispatched, info_recv, on_hold)
  trackingStatus: string
  group: string
  note: string                  // driver note, verbatim
  reason: string                // failure or rejection reason, verbatim
  podAt: string | null          // ISO time the proof of delivery was done in the driver app
  signedAt: string | null       // ISO time the driver submitted completion
  arrivedAt: string | null
  rejectedItems: { quantity: number; reason: string }[]
}

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : typeof v === 'number' ? String(v) : '')
const iso = (v: unknown): string | null => {
  const s = str(v); if (!s) return null
  const t = Date.parse(s); return Number.isNaN(t) ? null : new Date(t).toISOString()
}

/** Keeps only the fields the monitor needs from a raw Detrack job. */
export function normalizeJob(raw: any): Job {
  const items: any[] = Array.isArray(raw?.items) ? raw.items : []
  return {
    id: str(raw?.do_number) || str(raw?.detrack_number) || str(raw?.id),
    customer: str(raw?.deliver_to_collect_from) || str(raw?.deliver_to) || str(raw?.company_name) || '(no customer name)',
    status: str(raw?.status).toLowerCase(),
    trackingStatus: str(raw?.tracking_status),
    group: str(raw?.group_name) || str(raw?.group),
    note: str(raw?.note),
    reason: str(raw?.reason),
    podAt: iso(raw?.pod_at), signedAt: iso(raw?.signed_at), arrivedAt: iso(raw?.arrived_at),
    rejectedItems: items
      .filter(i => Number(i?.reject_quantity) > 0 || str(i?.reject_reason))
      .map(i => ({ quantity: Number(i?.reject_quantity) || 0, reason: str(i?.reject_reason) })),
  }
}

// ---------- time ----------
export function etDateOf(d: Date): string {
  const p = new Intl.DateTimeFormat('en-CA', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d)
  const g = (t: string) => p.find(x => x.type === t)?.value || ''
  return `${g('year')}-${g('month')}-${g('day')}`
}
export function etHourOf(d: Date): number {
  const h = parseInt(new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: '2-digit', hour12: false }).format(d), 10)
  return h === 24 ? 0 : h
}
/** The instant that is `hour:minute` in New York on the given date (works across daylight saving changes). */
export function etInstant(dateIso: string, hour: number, minute = 0): Date {
  const [y, m, d] = dateIso.split('-').map(Number)
  let guess = Date.UTC(y, m - 1, d, hour, minute)
  for (let i = 0; i < 3; i++) {
    const p = new Intl.DateTimeFormat('en-US', { timeZone: TZ, year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', hour12: false }).formatToParts(new Date(guess))
    const g = (t: string) => parseInt(p.find(x => x.type === t)?.value || '0', 10)
    const asUtc = Date.UTC(g('year'), g('month') - 1, g('day'), g('hour') === 24 ? 0 : g('hour'), g('minute'))
    const diff = Date.UTC(y, m - 1, d, hour, minute) - asUtc
    if (diff === 0) break
    guess += diff
  }
  return new Date(guess)
}
export const fmtTime = (isoStr: string | null): string => isoStr
  ? new Intl.DateTimeFormat('en-US', { timeZone: TZ, hour: 'numeric', minute: '2-digit' }).format(new Date(isoStr)) + ' ET' : ''
export const fmtDateTime = (d: Date): string =>
  new Intl.DateTimeFormat('en-US', { timeZone: TZ, weekday: 'short', month: 'short', day: 'numeric', year: 'numeric', hour: 'numeric', minute: '2-digit' }).format(d) + ' ET'
/** Should the 10 AM report run at this instant? The cron fires at two UTC hours; exactly one of them is 10 AM in New York. */
export const isReportHour = (d: Date) => etHourOf(d) === DEADLINE_HOUR_ET
export const etMinuteOf = (d: Date): number => parseInt(new Intl.DateTimeFormat('en-US', { timeZone: TZ, minute: '2-digit' }).format(d), 10)
/** Which scheduled run is this? 'primary' is the 10:00 AM report, 'retry' is the optional 10:30 AM retry. Anything else is not a report time. */
export function runKindAt(d: Date): 'primary' | 'retry' | null {
  if (etHourOf(d) !== DEADLINE_HOUR_ET) return null
  const m = etMinuteOf(d)
  return m < 15 ? 'primary' : m < 45 ? 'retry' : null
}

// ---------- notes ----------
const norm = (s: string) => s.toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim()

const lev = (a: string, b: string, max: number): number => {
  if (Math.abs(a.length - b.length) > max) return max + 1
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const cur = [i]
    for (let j = 1; j <= b.length; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1))
    prev = cur
  }
  return prev[b.length]
}

type Rule = { category: ConcernCategory; severity: Severity; words: string[]; phrases: string[] }
// Words are matched with spelling tolerance (one letter off for words of 6+ letters). Phrases must match as written (accents removed).
export const CONCERN_RULES: Rule[] = [
  { category: 'missing_product', severity: 'high',
    words: ['missing', 'short', 'shortage', 'shorted', 'missed', 'faltan', 'falta', 'faltante', 'faltaron', 'incomplete', 'incompleto', 'incompleta'],
    phrases: ['not all', 'did not get', 'didnt get', 'no vino', 'no llego', 'no llegaron', 'not received', 'only got', 'solo llegaron'] },
  { category: 'damaged', severity: 'high',
    words: ['damaged', 'damage', 'crushed', 'smashed', 'broken', 'wet', 'torn', 'leaking', 'moldy', 'danado', 'danada', 'danados', 'aplastado', 'aplastada', 'roto', 'rota', 'mojado', 'mojada', 'maltratado'],
    phrases: ['squished'] },
  { category: 'wrong_delivery', severity: 'high',
    words: ['wrong', 'incorrect', 'mixed', 'equivocado', 'equivocada', 'incorrecto', 'incorrecta', 'confundido'],
    phrases: ['not ours', 'not ordered', 'no pidio', 'no ordeno', 'otro cliente', 'wrong customer', 'wrong address', 'wrong place'] },
  { category: 'access', severity: 'medium',
    words: ['locked', 'closed', 'nobody', 'cerrado', 'cerrada', 'nadie', 'gate'],
    phrases: ['no access', 'no one', 'no answer', 'no responde', 'no contesto', 'no abrieron', 'no abren', 'no habia nadie', 'could not get in', 'couldnt get in', 'could not enter', 'no pude entrar', 'no pudo entrar', 'no pudimos entrar', 'cant get in', 'no one there', 'no key'] },
  { category: 'unusual_location', severity: 'medium',
    words: ['lobby', 'neighbor', 'neighbour', 'vecino', 'vecina', 'outside', 'afuera', 'sidewalk', 'acera', 'banqueta', 'street', 'calle', 'unattended', 'vestibule'],
    phrases: ['next door', 'de al lado', 'otro piso', 'wrong floor'] },
  { category: 'refused', severity: 'high',
    words: ['refused', 'refuse', 'rejected', 'rechazo', 'rechazaron', 'rechazado', 'returned', 'devuelto', 'devolvi', 'devolvimos'],
    phrases: ['no quiso', 'no quisieron', 'no aceptaron', 'no acepto', 'would not accept', 'didnt accept', 'did not accept', 'send back', 'sent back'] },
  { category: 'other_concern', severity: 'medium',
    words: ['problem', 'problems', 'problema', 'problemas', 'issue', 'issues', 'complaint', 'complained', 'queja', 'angry', 'upset', 'mistake', 'error', 'late', 'tarde', 'waited', 'espere', 'esperando', 'delayed', 'retraso'],
    phrases: ['closed early', 'cerro temprano', 'not happy', 'no estaba contento'] },
]
// Phrases that cancel a concern word ("no damage", "sin problemas"). They are removed before the concern words are looked for.
const NEGATIONS = /\b(?:no|not|without|sin|zero|nada de)\s+(?:any\s+|ningun\s+|ninguna\s+)?(?:problem|problems|issue|issues|damage|damaged|missing|shortage|errors?|complaints?|problema|problemas|danos?|faltantes?|quejas?)\b/g
// Cues that make a note clearly routine (only used when no concern was found).
const ROUTINE = /\b(?:delivered|delivery completed|completed|dropped off|entregado|entregada|entregamos|entrego|dejado con|se dejo con|se entrego|received|recibido|recibida|recibio|signed|firmado|left with|given to|gave to|handed|ok|okay|all good|todo bien|todo ok|bien)\b/

export type NoteVerdict = { verdict: 'routine' | 'concern' | 'ambiguous'; category?: ConcernCategory; severity?: Severity; source: 'rules' | 'ai' | 'none' }

/** Reads one driver note with fixed word lists. 'ambiguous' means the rules could not decide (the AI reviewer or a human decides). */
export function screenNote(text: string): NoteVerdict {
  const n0 = norm(text)
  if (!n0) return { verdict: 'routine', source: 'none' }
  const n = ` ${n0.replace(NEGATIONS, ' ')} `.replace(/\s+/g, ' ')
  if (!n.trim()) return { verdict: 'routine', source: 'rules' }   // the whole note was a negation such as "no problem" or "sin problemas"
  const tokens = n.trim().split(' ')
  let best: Rule | null = null
  const rank = { high: 3, medium: 2, low: 1 }
  for (const r of CONCERN_RULES) {
    const hit = r.phrases.some(p => n.includes(` ${p} `)) ||
      tokens.some(t => r.words.some(w => t === w || (w.length >= 6 && t.length >= 6 && t[0] === w[0] && lev(t, w, w.length >= 9 ? 2 : 1) <= (w.length >= 9 ? 2 : 1))))
    if (hit && (!best || rank[r.severity] > rank[best.severity])) best = r
  }
  if (best) return { verdict: 'concern', category: best.category, severity: best.severity, source: 'rules' }
  if (ROUTINE.test(n)) return { verdict: 'routine', source: 'rules' }
  return { verdict: 'ambiguous', source: 'none' }
}

// ---------- analysis ----------
export interface Reason { code: ReasonCode; label: string; severity: Severity; detail?: string }
export interface Exception {
  jobId: string
  customer: string
  status: string
  statusLabel: string
  timestamp: string | null
  timestampLabel: string
  note: string                      // verbatim driver note
  reason: string                    // verbatim failure / rejection reason
  rejectedItems: { quantity: number; reason: string }[]
  reasons: Reason[]
  severity: Severity
  nextAction: string
  completedWithIssue: boolean
}
export interface Report {
  date: string
  generatedAt: string               // ISO
  deadline: string                  // ISO of 10:00 ET
  pastDeadline: boolean
  total: number
  completedClean: number
  completedWithIssues: number
  outstanding: number
  outstandingNotYetDue: number
  withIssues: number
  exceptions: Exception[]
  notesReviewedByAi: number
  notesNeedingHumanReview: number
  incomplete: string[]              // reasons the analysis is incomplete (never an all-clear while this is non-empty)
  needsVerification: string[]       // reasons a person must check Detrack (for example zero deliveries); never an all-clear while non-empty
  groupFilter: { name: string; received: number; kept: number; noGroupData: number } | null
  allClear: boolean
}

const STATUS_LABEL: Record<string, string> = {
  completed: 'Completed', completed_partial: 'Partially completed', failed: 'Failed', return: 'Returned',
  dispatched: 'In progress', info_recv: 'Not started', on_hold: 'On hold',
}
const statusLabel = (s: string) => STATUS_LABEL[s] || (s ? `Unrecognized (${s})` : 'No status')
const OUTSTANDING = new Set(['dispatched', 'info_recv', 'on_hold'])
const sevRank = { high: 3, medium: 2, low: 1 } as const
const maxSev = (rs: Reason[]): Severity => rs.reduce<Severity>((m, r) => (sevRank[r.severity] > sevRank[m] ? r.severity : m), 'low')

const CATEGORY_LABEL: Record<ConcernCategory, string> = {
  missing_product: 'Note mentions missing product', damaged: 'Note mentions damaged product', wrong_delivery: 'Note mentions a wrong or incorrect delivery',
  access: 'Note mentions an access problem', unusual_location: 'Note mentions an unusual drop-off location', refused: 'Note mentions a refusal or return',
  other_concern: 'Note mentions a possible problem',
}
const ACTION: Record<ReasonCode, string> = {
  failed: 'Ask ALLNP dispatch why this delivery failed and whether it will be redelivered today. Tell the customer if needed.',
  returned: 'Ask ALLNP where the product is and whether it is coming back to Newlight. Tell the customer if needed.',
  partial: 'Ask ALLNP which items were not delivered and whether the rest will go out. Tell the customer if needed.',
  outstanding: 'Ask ALLNP for the current status of this delivery and an expected time.',
  unknown_status: 'Check this job in Detrack and ask ALLNP what its status is.',
  rejected_items: 'Confirm the rejected items with the customer and arrange credit or a replacement if appropriate.',
  late: 'No action needed unless the customer reports a problem.',
  no_pod_time: 'Ask ALLNP for proof of delivery if the customer questions this delivery.',
  missing_product: 'Check the packing record and contact the customer to confirm what is missing. Arrange credit or redelivery if appropriate.',
  damaged: 'Contact the customer to confirm what was damaged, ask for photos if available, and arrange credit or replacement if appropriate.',
  wrong_delivery: 'Check what was ordered against what was delivered and contact the customer and ALLNP.',
  access: 'Confirm with ALLNP whether the product was delivered and where. Contact the customer about access.',
  unusual_location: 'Confirm with the customer that the product was received.',
  refused: 'Contact the customer to find out why it was refused and ask ALLNP where the product is.',
  other_concern: 'Read the note and follow up with the customer or ALLNP if needed.',
  ambiguous_note: 'Read the note and decide whether it needs follow-up. The system could not tell.',
}
// The next action follows the most serious reason; for equal severity, the order below.
const PRIORITY: ReasonCode[] = ['failed', 'returned', 'partial', 'outstanding', 'unknown_status', 'refused', 'missing_product', 'damaged', 'wrong_delivery', 'rejected_items', 'access', 'unusual_location', 'other_concern', 'ambiguous_note', 'late', 'no_pod_time']

/** Notes the rules could not decide. These are the only text ever sent to the AI reviewer (see detrackAi.ts). */
export interface NoteToReview { ref: string; text: string; jobStatus: string }
export type AiVerdicts = Record<string, { verdict: 'routine' | 'concern' | 'ambiguous'; category?: ConcernCategory; severity?: Severity }>

function noteTexts(j: Job): { key: string; text: string; label: string }[] {
  const out: { key: string; text: string; label: string }[] = []
  if (j.note) out.push({ key: 'note', text: j.note, label: 'driver note' })
  // A reason on a failed, returned or partial job (or a rejected item) is already an exception and is shown verbatim, so it is only read
  // for concerns when the job otherwise looks completed.
  if (j.reason && j.status === 'completed' && !j.rejectedItems.length) out.push({ key: 'reason', text: j.reason, label: 'reason' })
  return out
}
export const noteRef = (j: Job, key: string) => `${j.id}#${key}`

/** Step 1: everything the rules can decide, plus the list of notes that need the AI reviewer or a human. */
export function listUndecidedNotes(jobs: Job[]): NoteToReview[] {
  const out: NoteToReview[] = []
  for (const j of jobs) for (const t of noteTexts(j)) {
    if (screenNote(t.text).verdict === 'ambiguous') out.push({ ref: noteRef(j, t.key), text: t.text, jobStatus: j.status })
  }
  return out
}

export interface AnalyzeOptions {
  date: string
  now: Date
  groupFilter?: { name: string; received: number; kept: number; noGroupData: number } | null
  aiVerdicts?: AiVerdicts          // answers for the notes from listUndecidedNotes (missing answers count as ambiguous)
  aiUsed?: boolean
  incomplete?: string[]
}

/** Step 2: builds the report. Status-based exceptions come first and are never changed by AI answers. */
export function analyze(jobs: Job[], opt: AnalyzeOptions): Report {
  const deadline = etInstant(opt.date, DEADLINE_HOUR_ET)
  const pastDeadline = opt.now.getTime() >= deadline.getTime()
  const exceptions: Exception[] = []
  let completedClean = 0, completedWithIssues = 0, outstanding = 0, outstandingNotYetDue = 0, aiNotes = 0, humanNotes = 0

  for (const j of jobs) {
    const reasons: Reason[] = []
    const add = (code: ReasonCode, label: string, severity: Severity, detail?: string) => reasons.push({ code, label, severity, detail })
    const isOutstanding = OUTSTANDING.has(j.status)
    if (isOutstanding) outstanding++

    // 1. status-based, deterministic
    if (j.status === 'failed') add('failed', 'Delivery failed', 'high', j.reason || undefined)
    else if (j.status === 'return') add('returned', 'Delivery returned', 'high', j.reason || undefined)
    else if (j.status === 'completed_partial') add('partial', 'Partially completed', 'high', j.reason || undefined)
    else if (isOutstanding) {
      if (pastDeadline) add('outstanding', `Not completed by 10 AM (${statusLabel(j.status).toLowerCase()})`, 'high')
      else outstandingNotYetDue++
    } else if (j.status !== 'completed') add('unknown_status', `Unrecognized status "${j.status || 'blank'}"`, 'medium')

    if (j.rejectedItems.length) add('rejected_items', 'Items rejected', 'medium',
      j.rejectedItems.map(r => `${r.quantity || '?'} rejected${r.reason ? ` (${r.reason})` : ''}`).join('; '))

    // 2. proof-of-delivery timing, deterministic
    const done = j.podAt || j.signedAt
    if (j.status === 'completed' || j.status === 'completed_partial') {
      if (!done) add('no_pod_time', 'No proof-of-delivery time recorded', 'low')
      else if (new Date(done).getTime() > deadline.getTime()) add('late', `Completed after 10 AM (${fmtTime(done)})`, 'low')
    }

    // 3. notes: rules first, then the AI answer for the undecided ones, otherwise a human
    for (const t of noteTexts(j)) {
      const v = screenNote(t.text)
      const named = (c: ConcernCategory) => CATEGORY_LABEL[c].replace(/^Note/, t.key === 'note' ? 'Note' : 'Reason')
      if (v.verdict === 'concern') add(v.category!, named(v.category!), v.severity!, `${t.label}`)
      else if (v.verdict === 'ambiguous') {
        const a = opt.aiVerdicts?.[noteRef(j, t.key)]
        if (a && a.verdict === 'routine') { aiNotes++ }
        else if (a && a.verdict === 'concern' && a.category) { aiNotes++; add(a.category, `${named(a.category)} (AI read)`, a.severity || 'medium', t.label) }
        else { humanNotes++; add('ambiguous_note', `Unclear ${t.label}: needs a human to read it`, 'low', t.label) }
      }
    }

    if (reasons.length) {
      const sev = maxSev(reasons)
      const lead = PRIORITY.find(c => reasons.some(r => r.code === c && r.severity === sev)) || PRIORITY.find(c => reasons.some(r => r.code === c))!
      const ts = done || j.arrivedAt
      exceptions.push({
        jobId: j.id, customer: j.customer, status: j.status, statusLabel: statusLabel(j.status),
        timestamp: ts, timestampLabel: j.podAt ? 'Proof of delivery' : j.signedAt ? 'Completed in app' : j.arrivedAt ? 'Driver arrived' : 'No time recorded',
        note: j.note, reason: j.reason, rejectedItems: j.rejectedItems, reasons, severity: sev, nextAction: ACTION[lead],
        completedWithIssue: j.status === 'completed' || j.status === 'completed_partial',
      })
      if (j.status === 'completed') completedWithIssues++
    } else if (j.status === 'completed') completedClean++
  }
  exceptions.sort((a, b) => sevRank[b.severity] - sevRank[a.severity] || a.customer.localeCompare(b.customer))
  const incomplete = [...(opt.incomplete || [])]
  const gf = opt.groupFilter || null
  const needsVerification: string[] = []
  if (jobs.length === 0) {
    needsVerification.push(gf && gf.received > 0
      ? `Detrack returned ${gf.received} job${gf.received === 1 ? '' : 's'} but none were in the "${gf.name}" group`
      : 'Detrack returned no deliveries for this date')
  }
  if (gf && gf.noGroupData > 0) incomplete.push(`${gf.noGroupData} job${gf.noGroupData === 1 ? ' has' : 's have'} no group information, so the group filter could not be applied and ${gf.noGroupData === 1 ? 'it was' : 'they were'} left out`)
  return {
    date: opt.date, generatedAt: opt.now.toISOString(), deadline: deadline.toISOString(), pastDeadline,
    total: jobs.length, completedClean, completedWithIssues, outstanding, outstandingNotYetDue,
    withIssues: exceptions.length, exceptions, notesReviewedByAi: aiNotes, notesNeedingHumanReview: humanNotes,
    incomplete, needsVerification, groupFilter: gf,
    allClear: jobs.length > 0 && exceptions.length === 0 && incomplete.length === 0 && needsVerification.length === 0 && outstandingNotYetDue === 0,
  }
}

// ---------- email ----------
export interface Email { subject: string; html: string; text: string }
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const SEV_COLOR: Record<Severity, string> = { high: '#b03a2e', medium: '#b9770e', low: '#5d6d7e' }
const prettyDate = (iso: string) => new Date(iso + 'T12:00:00Z').toLocaleDateString('en-US', { weekday: 'long', month: 'long', day: 'numeric', year: 'numeric', timeZone: 'UTC' })

function summaryRows(r: Report): [string, string][] {
  return [
    ['Delivery date', prettyDate(r.date)],
    ['Report time', fmtDateTime(new Date(r.generatedAt))],
    ['Total deliveries', String(r.total)],
    ['Completed without reported issues', String(r.completedClean)],
    ['Outstanding', r.pastDeadline ? String(r.outstanding) : `${r.outstanding} (before 10 AM, not yet due)`],
    ['Deliveries with issues', String(r.withIssues)],
  ]
}

export function buildReportEmail(r: Report): Email {
  const rows = summaryRows(r)
  const tableHtml = `<table style="border-collapse:collapse;margin:8px 0 16px">${rows.map(([k, v]) =>
    `<tr><td style="padding:3px 16px 3px 0;color:#555">${esc(k)}</td><td style="padding:3px 0"><b>${esc(v)}</b></td></tr>`).join('')}</table>`
  const textRows = rows.map(([k, v]) => `${k}: ${v}`).join('\n')
  if (r.allClear) {
    const subject = `ALLNP deliveries ${r.date}: all clear`
    const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#222"><p><b style="color:#1e8449">All clear.</b> All ${r.total} ALLNP deliveries for ${esc(prettyDate(r.date))} were completed with no reported issues.</p>${tableHtml}</div>`
    return { subject, html, text: `All clear. All ${r.total} ALLNP deliveries for ${prettyDate(r.date)} were completed with no reported issues.\n\n${textRows}` }
  }
  if (r.needsVerification.length) {
    const why = `${r.needsVerification.join('; ')}. This may be a day with no deliveries, but it could also be a wrong date, a group setting, or a problem reading Detrack. Please check Detrack directly.`
    return { subject: `ALLNP deliveries ${r.date}: NO DELIVERIES FOUND, please verify`,
      html: `<div style="font-family:Arial,sans-serif;font-size:14px;color:#222"><p><b style="color:#b03a2e">Not an all clear.</b> ${esc(why)}</p>${tableHtml}${r.incomplete.length ? `<p style="color:#b03a2e"><b>This report is incomplete:</b> ${esc(r.incomplete.join('; '))}.</p>` : ''}</div>`,
      text: `NOT AN ALL CLEAR. ${why}\n\n${textRows}${r.incomplete.length ? `\n\nThis report is incomplete: ${r.incomplete.join('; ')}.` : ''}` }
  }
  if (r.exceptions.length === 0) {
    // Not an all clear: either the report was run before 10 AM with deliveries still open, or the data was incomplete.
    const why = r.incomplete.length ? `This report is incomplete: ${r.incomplete.join('; ')}.` : `${r.outstandingNotYetDue} delivery${r.outstandingNotYetDue === 1 ? ' is' : 'ies are'} not finished yet. It is before 10 AM, so nothing is listed as an exception yet.`
    return { subject: `ALLNP deliveries ${r.date}: no exceptions so far (not final)`,
      html: `<div style="font-family:Arial,sans-serif;font-size:14px;color:#222"><p><b>No exceptions so far, but this is not an all clear.</b> ${esc(why)}</p>${tableHtml}</div>`,
      text: `No exceptions so far, but this is not an all clear. ${why}\n\n${textRows}` }
  }
  const high = r.exceptions.filter(e => e.severity === 'high').length
  const subject = `ALLNP deliveries ${r.date}: ${r.exceptions.length} exception${r.exceptions.length === 1 ? '' : 's'}${high ? ` (${high} high)` : ''}`
  const blocks = r.exceptions.map(e => {
    const reasons = e.reasons.map(x => `${x.label}${x.detail && x.detail !== 'driver note' && x.detail !== 'reason' ? `: ${x.detail}` : ''}`)
    const lines: [string, string][] = [
      ['Status', e.statusLabel], [e.timestampLabel, e.timestamp ? fmtTime(e.timestamp) : 'not recorded'],
      ['Why flagged', reasons.join(' | ')],
      ['Driver note', e.note ? `"${e.note}"` : '(none)'],
    ]
    if (e.reason) lines.push(['Reason given', `"${e.reason}"`])
    lines.push(['Recommended next step', e.nextAction])
    return { e, lines }
  })
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#222"><p><b>${r.exceptions.length} delivery exception${r.exceptions.length === 1 ? '' : 's'}</b> for ${esc(prettyDate(r.date))}.</p>${tableHtml}${
    r.incomplete.length ? `<p style="color:#b03a2e"><b>This report is incomplete:</b> ${esc(r.incomplete.join('; '))}.</p>` : ''}${
    r.outstandingNotYetDue ? `<p style="color:#b9770e">${r.outstandingNotYetDue} delivery${r.outstandingNotYetDue === 1 ? ' is' : 'ies are'} not finished yet, but it is before 10 AM, so ${r.outstandingNotYetDue === 1 ? 'it is' : 'they are'} not listed as exceptions.</p>` : ''}${
    blocks.map(({ e, lines }) => `<div style="border-left:4px solid ${SEV_COLOR[e.severity]};padding:6px 12px;margin:12px 0;background:#fafafa"><div style="font-size:15px"><b>${esc(e.customer)}</b> <span style="color:${SEV_COLOR[e.severity]};font-weight:bold;text-transform:uppercase;font-size:12px">${e.severity}</span> <span style="color:#888;font-size:12px">${esc(e.jobId)}</span></div><table style="border-collapse:collapse;margin-top:4px">${lines.map(([k, v]) => `<tr><td style="padding:2px 14px 2px 0;color:#555;vertical-align:top;white-space:nowrap">${esc(k)}</td><td style="padding:2px 0">${esc(v)}</td></tr>`).join('')}</table></div>`).join('')}${
    r.groupFilter && r.groupFilter.received > r.groupFilter.kept ? `<p style="color:#888;font-size:12px">${r.groupFilter.received - r.groupFilter.kept} job${r.groupFilter.received - r.groupFilter.kept === 1 ? '' : 's'} outside the "${esc(r.groupFilter.name)}" group ${r.groupFilter.received - r.groupFilter.kept === 1 ? 'was' : 'were'} left out of this report.</p>` : ''}${
    r.notesReviewedByAi ? `<p style="color:#888;font-size:12px">${r.notesReviewedByAi} note${r.notesReviewedByAi === 1 ? ' was' : 's were'} read by an AI reviewer and judged routine. Driver notes are shown exactly as written.</p>` : ''}</div>`
  const text = [`${r.exceptions.length} delivery exception(s) for ${prettyDate(r.date)}.`, '', textRows,
    r.incomplete.length ? `\nTHIS REPORT IS INCOMPLETE: ${r.incomplete.join('; ')}.` : '', '',
    ...blocks.map(({ e, lines }) => [`${e.customer} [${e.severity.toUpperCase()}] ${e.jobId}`, ...lines.map(([k, v]) => `  ${k}: ${v}`), ''].join('\n'))].join('\n')
  return { subject, html, text }
}

/** Sent instead of any report when retrieval or analysis failed. Never says all clear. `partial` lists what was found before the failure. */
export function buildFailureEmail(date: string, stage: string, message: string, partial?: Report | null): Email {
  const subject = `ALLNP delivery monitor FAILED for ${date}`
  const found = partial && partial.exceptions.length
    ? `<p>Before it failed, the system found ${partial.exceptions.length} exception(s) in the data it did get. This is <b>not</b> a full report:</p><ul>${partial.exceptions.map(e => `<li>${esc(e.customer)}: ${esc(e.statusLabel)} (${e.severity})${e.note ? ` - note: "${esc(e.note)}"` : ''}</li>`).join('')}</ul>` : ''
  const html = `<div style="font-family:Arial,sans-serif;font-size:14px;color:#222"><p><b style="color:#b03a2e">The ALLNP delivery check did not complete for ${esc(date)}.</b></p><p>Stage: ${esc(stage)}<br>Error: ${esc(message)}</p><p><b>Do not treat this as all clear.</b> Check the deliveries in Detrack directly.</p>${found}</div>`
  const text = `The ALLNP delivery check did not complete for ${date}.\nStage: ${stage}\nError: ${message}\n\nDo not treat this as all clear. Check the deliveries in Detrack directly.` +
    (partial && partial.exceptions.length ? `\n\nFound before the failure (NOT a full report):\n${partial.exceptions.map(e => `- ${e.customer}: ${e.statusLabel} (${e.severity})${e.note ? ` - note: "${e.note}"` : ''}`).join('\n')}` : '')
  return { subject, html, text }
}

/** For reviewing historical notes before the AI reviewer is ever turned on: what the fixed rules think of every note. Read-only, no AI. */
export function noteVerdictList(jobs: Job[]): { jobId: string; customer: string; status: string; note: string; verdict: string }[] {
  return jobs.filter(j => j.note).map(j => {
    const v = screenNote(j.note)
    return { jobId: j.id, customer: j.customer, status: j.status, note: j.note, verdict: v.verdict === 'concern' ? `concern:${v.category}` : v.verdict }
  })
}
