// ALLNP delivery monitor (Detrack, read-only). Emails Ren a summary of delivery exceptions at 10 AM Eastern, every day,
// with an optional 10:30 AM retry that only does anything if the 10 AM report did not go out.
// Independent of the rest of the OMS: it only writes its own small records (collection "detrackReports").
//
// SHIPPED SWITCHED OFF. Nothing happens until ALL of these are set in Netlify (see docs/DETRACK_MONITOR.md):
//   DETRACK_MONITOR_ENABLED=true   the function does anything at all
//   DETRACK_LIVE_ENABLED=true      it may call the Detrack API (read-only GET requests)
//   DETRACK_EMAIL_ENABLED=true     it may send email (otherwise it only logs what it would send)
// plus DETRACK_GROUP_NAME (or DETRACK_SCOPE_CONFIRMED=true once Detrack confirms the key's scope) and the schedule line in
// netlify.toml (it is NOT there yet). The optional retry also needs DETRACK_RETRY_ENABLED=true.
// The cron fires at :00 and :30 of 14 and 15 UTC; the code acts only at 10:00 / 10:30 in New York, so daylight saving needs no change.
// The only recipient is ren@newlightbread.com (a constant, not a setting).
// A manual run needs the header x-monitor-token = DETRACK_MANUAL_TOKEN and is a dry run unless ?send=1 is added.
import { DETRACK_BASE_URL, fetchJobsForDate, liveEnabled } from '../../src/lib/detrackClient'
import { aiEnabled, makeAnthropicReviewer } from '../../src/lib/detrackAi'
import { liveScopeOk, makeResendSender, runDetrackReport, scheduledDecision } from '../../src/lib/detrackRun'
import { Email, noteVerdictList, normalizeJob } from '../../src/lib/detrackMonitor'

function getDb() {
  const admin = require('firebase-admin')
  if (!admin.apps.length) admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_KEY!)) })
  return admin.firestore()
}

const reply = (statusCode: number, body: string) => ({ statusCode, body })

export const handler = async (event: any = {}) => {
  const env = process.env
  if (env.DETRACK_MONITOR_ENABLED !== 'true') { console.log('detrack-monitor: disabled (DETRACK_MONITOR_ENABLED is not "true")'); return reply(200, 'disabled') }

  const headers = event?.headers || {}
  let scheduled = false
  try { scheduled = Boolean(JSON.parse(event?.body || '{}')?.next_run) } catch { /* not a scheduled call */ }
  const now = new Date()
  let manual = false, dryRun = false, detail = false, date: string | undefined
  if (scheduled) {
    const dec = scheduledDecision(now, env)
    if (!dec.act) { console.log(`detrack-monitor: skipping (${dec.reason})`); return reply(200, 'not a report time') }
    console.log(`detrack-monitor: ${dec.kind} run`)
  } else {
    // anything that is not the schedule must present the manual token
    const token = headers['x-monitor-token'] || headers['X-Monitor-Token']
    if (!env.DETRACK_MANUAL_TOKEN || token !== env.DETRACK_MANUAL_TOKEN) return reply(403, 'forbidden')
    manual = true
    const q = event?.queryStringParameters || {}
    dryRun = q.send !== '1'
    detail = q.detail === '1'
    if (q.date && /^\d{4}-\d{2}-\d{2}$/.test(q.date)) date = q.date
  }
  if (!liveEnabled(env)) { console.log('detrack-monitor: live Detrack access is off (DETRACK_LIVE_ENABLED is not "true")'); return reply(200, 'live access off') }
  const scope = liveScopeOk(env)
  if (!scope.ok) { console.log(`detrack-monitor: refusing to call Detrack until the key's scope is handled: ${scope.reason}`); return reply(200, 'scope not confirmed') }

  const emailOn = env.DETRACK_EMAIL_ENABLED === 'true'
  const from = env.DETRACK_FROM_EMAIL || env.KPI_FROM_EMAIL || env.SCHRIPPS_FROM_EMAIL || 'Newlight Breadworks <onboarding@resend.dev>'
  const sendEmail = async (e: Email, key: string) => {
    if (!emailOn) { console.log(`detrack-monitor: email disabled; would send "${e.subject}" (key ${key})`); return }
    const { Resend } = require('resend')
    return makeResendSender(new Resend(env.RESEND_API_KEY), from)(e, key)
  }
  let rawJobs: any[] = []
  try {
    const result = await runDetrackReport({
      db: getDb(), now, date, dryRun,
      groupName: env.DETRACK_GROUP_NAME || undefined,
      fetchJobs: async d => (rawJobs = await fetchJobsForDate(d, { apiKey: env.DETRACK_API_KEY || '', baseUrl: env.DETRACK_BASE_URL || DETRACK_BASE_URL })),
      reviewer: aiEnabled(env) ? makeAnthropicReviewer({ apiKey: env.ANTHROPIC_API_KEY!, model: env.DETRACK_AI_MODEL }) : null,
      sendEmail,
    })
    console.log(`detrack-monitor: ${result.status} for ${result.date}${manual ? ' (manual)' : ''}${result.error ? ' - ' + result.error : ''}${result.report ? ` - ${result.report.total} deliveries, ${result.report.withIssues} exceptions` : ''}`)
    const body = manual
      ? JSON.stringify({ status: result.status, date: result.date, subject: result.email?.subject, error: result.error,
          // ?detail=1 (dry runs, token holder only): what the fixed rules think of each note, for reviewing historical notes before any AI is switched on
          ...(detail ? { notes: noteVerdictList(rawJobs.map(normalizeJob).filter(j => !env.DETRACK_GROUP_NAME || j.group.toLowerCase() === env.DETRACK_GROUP_NAME.toLowerCase())) } : {}) })
      : result.status
    return reply(result.status === 'failed' ? 500 : 200, body)
  } catch (err: any) {
    console.error('detrack-monitor crashed:', String(err?.message || err).replace(env.DETRACK_API_KEY || '\u0000', '[key]'))
    return reply(500, 'detrack-monitor failed, see function log')
  }
}
