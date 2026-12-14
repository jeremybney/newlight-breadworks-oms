// Runs one day's ALLNP delivery check: fetch, analyze, email, and record a small history entry.
// Everything outside the repo (Detrack, the AI reviewer, Firestore, email) is passed in, so this is tested with fakes.
//
// The day's record "detrackReports/{date}" moves through these states:
//   (none) -> claimed -> prepared -> sent          a normal run
//                    \-> failed                    retrieval or analysis failed (a failure email was sent)
//   claimed / prepared carry a short LEASE (3 minutes). A run that crashes leaves its lease to expire; then the next run
//   (the optional 10:30 retry, or a manual run) takes over:
//     - crashed while "claimed" (nothing was prepared): the retry starts from scratch. Nothing was emailed.
//     - crashed while "prepared" (the report email is stored but may or may not have been sent): the retry sends the STORED email
//       again with the SAME Resend idempotency key. Resend returns the earlier result instead of sending twice, so the
//       report goes out exactly once whether or not the first attempt reached Resend.
//   "sent" is final: later runs do nothing.
// The stored email (which contains driver notes) is cleared as soon as the day is marked sent. Only counts remain as history.
import {
  Email, Job, Report, analyze, buildFailureEmail, buildReportEmail, etDateOf, listUndecidedNotes, normalizeJob, runKindAt,
} from './detrackMonitor'
import type { NoteReviewer } from './detrackAi'

export const HISTORY_COLLECTION = 'detrackReports'
/** The only recipient. Deliberately a constant, not a setting. */
export const REPORT_RECIPIENT = 'ren@newlightbread.com'
export const LEASE_MS = 3 * 60 * 1000
export const MAX_ATTEMPTS = 4

export interface RunDeps {
  db: any
  now: Date
  fetchJobs: (date: string) => Promise<any[]>
  /** Sends one email. `idempotencyKey` must be passed to the email provider so a repeat of the same key is never delivered twice. */
  sendEmail: (e: Email, idempotencyKey: string) => Promise<void>
  reviewer?: NoteReviewer | null
  dryRun?: boolean                 // analyze and build the email, but send nothing and write nothing
  date?: string                    // override (manual runs); default is today in New York
  groupName?: string               // keep only jobs in this Detrack group. A safeguard only, NOT proof the API key is restricted.
  runId?: string
}
export interface RunResult {
  status: 'sent' | 'resumed-sent' | 'skipped-duplicate' | 'dry-run' | 'failed'
  date: string
  report?: Report
  email?: Email
  error?: string
}

export const reportKey = (date: string) => `detrack-report-${date}`
export const failureKey = (date: string, attempt: number) => `detrack-failure-${date}-a${attempt}`

// ---------- scheduling decisions ----------
export interface Decision { act: boolean; kind: 'primary' | 'retry' | null; reason: string }
/** Should a scheduled invocation do anything right now? The optional 10:30 retry also needs DETRACK_RETRY_ENABLED="true". */
export function scheduledDecision(now: Date, env: Record<string, string | undefined>): Decision {
  const kind = runKindAt(now)
  if (!kind) return { act: false, kind: null, reason: 'not 10:00 or 10:30 AM in New York' }
  if (kind === 'retry' && env.DETRACK_RETRY_ENABLED !== 'true') return { act: false, kind, reason: '10:30 retry is not enabled (DETRACK_RETRY_ENABLED)' }
  return { act: true, kind, reason: 'ok' }
}

/**
 * Live requests need either the Newlight group filter or an explicit statement from you that Detrack confirmed the key's scope.
 * The group filter is only a safeguard inside this program. It does not prove the key is restricted by Detrack.
 */
export function liveScopeOk(env: Record<string, string | undefined>): { ok: boolean; reason: string } {
  if (env.DETRACK_GROUP_NAME) return { ok: true, reason: 'group filter set (safeguard only; not proof the key is restricted)' }
  if (env.DETRACK_SCOPE_CONFIRMED === 'true') return { ok: true, reason: 'Detrack confirmed the key scope' }
  return { ok: false, reason: 'set DETRACK_GROUP_NAME, or DETRACK_SCOPE_CONFIRMED=true once Detrack confirms the key is restricted to Newlight' }
}

// ---------- the day's record ----------
export type Claim =
  | { ok: false; why: string }
  | { ok: true; attempt: number; runId: string; resume?: { email: Email; key: string; history: any } }

/** Takes the day for this run, or says why not. Runs inside a transaction, so two runs at once cannot both win. */
export async function claimDay(db: any, date: string, now: Date, runId = 'run'): Promise<Claim> {
  const ref = db.collection(HISTORY_COLLECTION).doc(date)
  return db.runTransaction(async (tx: any): Promise<Claim> => {
    const snap = await tx.get(ref)
    const cur = snap.exists ? snap.data() : null
    if (cur?.status === 'sent') return { ok: false, why: 'already sent' }
    if ((cur?.status === 'claimed' || cur?.status === 'prepared') && Date.parse(cur.leaseUntil || '') > now.getTime()) return { ok: false, why: 'another run holds the day' }
    const attempts = (cur?.attempts || 0) + 1
    if (attempts > MAX_ATTEMPTS) return { ok: false, why: 'too many attempts' }
    const lease = new Date(now.getTime() + LEASE_MS).toISOString()
    if (cur?.status === 'prepared' && cur.email && cur.emailKey) {
      tx.set(ref, { date, status: 'prepared', attempts, runId, leaseUntil: lease, claimedAt: now.toISOString() }, { merge: true })
      return { ok: true, attempt: attempts, runId, resume: { email: cur.email, key: cur.emailKey, history: cur.pendingHistory || null } }
    }
    tx.set(ref, { date, status: 'claimed', attempts, runId, leaseUntil: lease, claimedAt: now.toISOString() }, { merge: true })
    return { ok: true, attempt: attempts, runId }
  })
}

/** Stores the report email BEFORE it is sent, so a crash around the send can be recovered without a second copy. */
async function markPrepared(db: any, date: string, runId: string, email: Email, key: string, history: any, now: Date): Promise<boolean> {
  const ref = db.collection(HISTORY_COLLECTION).doc(date)
  return db.runTransaction(async (tx: any) => {
    const cur = (await tx.get(ref)).data()
    if (!cur || cur.runId !== runId || cur.status === 'sent') return false      // another run took over, or it is already done
    tx.set(ref, { status: 'prepared', email, emailKey: key, pendingHistory: history, leaseUntil: new Date(now.getTime() + LEASE_MS).toISOString() }, { merge: true })
    return true
  })
}
async function markSent(db: any, date: string, history: any) {
  await db.collection(HISTORY_COLLECTION).doc(date).set({ ...history, status: 'sent', sentAt: new Date().toISOString(), email: null, emailKey: null, pendingHistory: null, leaseUntil: null }, { merge: true })
}
/** A send that failed: keep the stored email and let the lease run out so the next run can try again with the same key. */
async function releaseLease(db: any, date: string, error: string) {
  await db.collection(HISTORY_COLLECTION).doc(date).set({ leaseUntil: new Date(0).toISOString(), lastError: error.slice(0, 300) }, { merge: true })
}

/** The only thing kept for later distributor KPIs: counts and the exceptions' basics. No driver notes, addresses or contact details. */
export function historyEntry(r: Report) {
  return {
    generatedAt: r.generatedAt,
    total: r.total, completedClean: r.completedClean, completedWithIssues: r.completedWithIssues, outstanding: r.outstanding,
    withIssues: r.withIssues, allClear: r.allClear, needsVerification: r.needsVerification.length > 0,
    groupFilterDropped: r.groupFilter ? r.groupFilter.received - r.groupFilter.kept : 0,
    bySeverity: { high: r.exceptions.filter(e => e.severity === 'high').length, medium: r.exceptions.filter(e => e.severity === 'medium').length, low: r.exceptions.filter(e => e.severity === 'low').length },
    exceptions: r.exceptions.map(e => ({ jobId: e.jobId, customer: e.customer, status: e.status, severity: e.severity, codes: e.reasons.map(x => x.code) })),
  }
}

export async function runDetrackReport(d: RunDeps): Promise<RunResult> {
  const date = d.date || etDateOf(d.now)
  const dry = Boolean(d.dryRun)
  const runId = d.runId || Math.random().toString(36).slice(2)
  let attempt = 0
  if (!dry) {
    const claim = await claimDay(d.db, date, d.now, runId)
    if (!claim.ok) return { status: 'skipped-duplicate', date, error: claim.why }
    attempt = claim.attempt
    if (claim.resume) {
      // A previous run stored its email and then crashed or failed to send. Send that same email with the same key.
      try {
        await d.sendEmail(claim.resume.email, claim.resume.key)
        await markSent(d.db, date, claim.resume.history || {})
        return { status: 'resumed-sent', date, email: claim.resume.email }
      } catch (e: any) {
        const msg = String(e?.message || e).slice(0, 400)
        await releaseLease(d.db, date, msg).catch(() => {})
        return { status: 'failed', date, email: claim.resume.email, error: `could not send the stored report: ${msg}` }
      }
    }
  }
  const ref = d.db.collection(HISTORY_COLLECTION).doc(date)
  let stage = 'retrieving deliveries from Detrack'
  let partial: Report | null = null
  try {
    const raw = await d.fetchJobs(date)
    stage = 'reading the deliveries'
    let jobs: Job[] = raw.map(normalizeJob)
    let groupFilter: Report['groupFilter'] = null
    if (d.groupName) {
      // Client-side filter: reduces noise and what we keep, but is NOT authorization. A job with no group value cannot be checked, so it is left out and reported.
      const want = d.groupName.toLowerCase()
      const kept = jobs.filter(j => j.group && j.group.toLowerCase() === want)
      groupFilter = { name: d.groupName, received: jobs.length, kept: kept.length, noGroupData: jobs.filter(j => !j.group).length }
      jobs = kept
    }
    if (jobs.some(j => !j.id)) throw new Error('A Detrack job has no delivery number, so the list cannot be trusted')

    // First pass without AI: this is the deterministic result, and it is what we fall back on if the AI step fails.
    const base = analyze(jobs, { date, now: d.now, groupFilter })
    partial = base
    const undecided = listUndecidedNotes(jobs)
    let report = base
    if (undecided.length && d.reviewer) {
      stage = 'reviewing driver notes with the AI reviewer'
      const verdicts = await d.reviewer(undecided)
      report = analyze(jobs, { date, now: d.now, aiVerdicts: verdicts, aiUsed: true, groupFilter })
    }
    const email = buildReportEmail(report)
    if (dry) return { status: 'dry-run', date, report, email }
    stage = 'preparing the report email'
    const key = reportKey(date)
    if (!(await markPrepared(d.db, date, runId, email, key, historyEntry(report), d.now))) return { status: 'skipped-duplicate', date, error: 'the day was taken by another run' }
    stage = 'sending the report email'
    await d.sendEmail(email, key)
    stage = 'recording that the report was sent'
    await markSent(d.db, date, historyEntry(report))
    return { status: 'sent', date, report, email }
  } catch (e: any) {
    const msg = String(e?.message || e).slice(0, 400)
    if (stage === 'recording that the report was sent') {
      // The report email already went out. Do not send a failure email for it. Leave the day "prepared" so the next run repeats the
      // send with the same key (Resend delivers nothing twice) and then records it.
      await releaseLease(d.db, date, msg).catch(() => {})
      return { status: 'failed', date, report: partial || undefined, error: msg }
    }
    const email = buildFailureEmail(date, stage, msg, partial)
    if (dry) return { status: 'dry-run', date, report: partial || undefined, email, error: msg }
    if (stage === 'sending the report email') {
      // The report is stored. Keep it for the retry (same key, so no duplicate) and try to tell Ren.
      await releaseLease(d.db, date, msg).catch(() => {})
    } else {
      try { await ref.set({ status: 'failed', failedAt: new Date().toISOString(), stage, error: msg, leaseUntil: new Date(0).toISOString() }, { merge: true }) } catch { /* the failure email matters more */ }
    }
    try { await d.sendEmail(email, failureKey(date, attempt)) } catch { /* nothing more we can do from here */ }
    return { status: 'failed', date, report: partial || undefined, email, error: msg }
  }
}

// ---------- email provider ----------
/** Builds the sender used by the function: Resend, to the one recipient, with the idempotency key. Fails loudly on any Resend error. */
export function makeResendSender(client: any, from: string) {
  return async (e: Email, idempotencyKey: string) => {
    const { error } = await client.emails.send({ from, to: [REPORT_RECIPIENT], subject: e.subject, html: e.html, text: e.text }, { idempotencyKey })
    if (error) throw new Error(`Resend error: ${error.message}`)
  }
}
