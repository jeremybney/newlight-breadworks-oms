// Scheduled function: emails the daily KPI summary (the previous production day plus the week so far).
// Runs on Netlify's cron (see netlify.toml). The cron fires at two UTC hours to cover EDT/EST, and this
// code only sends when the current Eastern-time hour equals SEND_HOUR_ET, so the "wrong" run each day
// does nothing and daylight-saving changes are handled automatically.
// A run started by hand ("Run now" in the Netlify Functions page) at any other time of day always sends.
//
// READ-ONLY on Firestore: it reads saved KPI numbers and settings and never writes anything.
// Numbers come from the same saved snapshots and the same weekRollup the KPI Dashboard uses.
import { DaySnapshot, mergeDistro, mergePrices, schrippsWeeksFor, weekDatesMon, weekRollup, weeklyIngredientCostWithFallback } from '../../src/lib/kpi'
import { LaborDay, MixLogDay, mergeStandards, weekStartMonday } from '../../src/lib/labor'
import { WeekInput } from '../../src/lib/ingredients'
import { buildKpiEmail, dayLabel, reportDateFor, DayState } from '../../src/lib/kpiEmail'

// ── Settings you may want to change ──────────────────────────────────────────
const SEND_HOUR_ET = 7 // 0-23, Eastern time. Must match the cron hours in netlify.toml (11 and 12 UTC).
const SEND_DAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'] // days the email goes out
const RECIPIENTS: string[] = ['ren@newlightbread.com', 'stephen@newlightbread.com']
const CC: string[] = []

function etParts(d: Date = new Date()) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', hour12: false, weekday: 'short',
  }).formatToParts(d)
  const get = (t: string) => parts.find(p => p.type === t)?.value || ''
  let hour = parseInt(get('hour'), 10); if (hour === 24) hour = 0
  return { date: `${get('year')}-${get('month')}-${get('day')}`, hour, minute: parseInt(get('minute'), 10), weekday: get('weekday') }
}
const WEEKDAY_NUM: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 }

function getAdminDb() {
  const admin = require('firebase-admin')
  if (!admin.apps.length) {
    admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_KEY!)) })
  }
  return admin.firestore()
}

export async function loadAndBuild(db: any, date: string) {
  const weekStart = weekStartMonday(date)
  const weekDates = weekDatesMon(weekStart).filter(d => d <= date)   // only days up to the reported day
  const endings = schrippsWeeksFor(weekStart)

  const [stdSnap, distroSnap, pricesSnap] = await db.getAll(
    db.collection('laborConfig').doc('standards'), db.collection('laborConfig').doc('distro'), db.collection('laborConfig').doc('prices'),
  )
  const standards = mergeStandards(stdSnap.exists ? stdSnap.data() : null)
  const distro = mergeDistro(distroSnap.exists ? distroSnap.data() : null)
  const prices = mergePrices(pricesSnap.exists ? (pricesSnap.data().perKg || {}) : null)

  const [daySnaps, logSnaps, weekDocs] = await Promise.all([
    db.getAll(...weekDates.map(d => db.collection('laborDays').doc(d))),
    db.getAll(...weekDates.map(d => db.collection('mixLogs').doc(d))),
    db.getAll(...endings.map(e => db.collection('ingredientWeeks').doc(e))),
  ])

  const days: (LaborDay | null)[] = daySnaps.map((s: any, i: number) => (s.exists ? ({ date: weekDates[i], ...s.data() } as LaborDay) : null))
  const logs: (MixLogDay | null)[] = logSnaps.map((s: any, i: number) => {
    if (!s.exists) return null
    const d = s.data() as Partial<MixLogDay>
    return { ...d, date: weekDates[i], people: d.people || [], doughs: d.doughs || {} } as MixLogDay
  })
  const byEnding: Record<string, WeekInput | null> = {}
  weekDocs.forEach((s: any, i: number) => {
    const d = s.exists ? s.data() : null
    byEnding[endings[i]] = d ? { counts: d.counts || {}, fixed: d.fixed || {}, kiloOverrides: d.kiloOverrides || {} } : null
  })

  // Same rule as the KPI Dashboard: a day counts when hours are uploaded and a current-format summary was saved.
  const snaps: DaySnapshot[] = []
  const snapDates: string[] = []
  const weekNote: string[] = []
  days.forEach((d, i) => {
    if (!d?.uploadedAt) return
    if (d.kpi && d.kpi.extraRevenue !== undefined) { snaps.push(d.kpi); snapDates.push(weekDates[i]) }
    else weekNote.push(`${dayLabel(weekDates[i])} has hours uploaded but no saved KPI summary, so it is left out of the week numbers. Open the Labor page for that date once.`)
  })

  const idx = weekDates.indexOf(date)
  const today = days[idx]
  const day: DayState = today?.uploadedAt
    ? (today.kpi && today.kpi.extraRevenue !== undefined ? { kind: 'ok', snap: today.kpi } : { kind: 'not-saved' })
    : { kind: 'no-hours' }

  const ingredients = snaps.length ? weeklyIngredientCostWithFallback(weekStart, logs, byEnding, prices, snaps, snapDates, distro) : null
  if (ingredients?.projectedDates.length) weekNote.push(`Ingredient counts for the week ending ${ingredients.missingWeeks.join(', ')} are not entered yet, so ${ingredients.projectedDates.length} day(s) of ingredients are projected at ${distro.ingredientsDayPct}% of revenue.`)
  const week = snaps.length ? weekRollup(weekStart, snaps, ingredients ? ingredients.total : 0, distro) : null
  if (week && !distro.chargebacks[weekStart]) weekNote.push('No ALLNP chargebacks entered for this week.')

  const base = (process.env.URL || process.env.SITE_URL || '').replace(/\/$/, '')
  return buildKpiEmail({ date, weekStart, day, week, weekNote, standards, distro, dashboardUrl: base ? `${base}/kpi` : null })
}

export const handler = async () => {
  const now = etParts()
  const manual = now.minute > 1   // cron runs start at minute 0 (give or take a few seconds); a run later in the hour was started by hand
  if (!manual && (now.hour !== SEND_HOUR_ET || !SEND_DAYS.includes(now.weekday))) {
    console.log(`Skipping — ET ${now.weekday} ${now.hour}:00 is not the send time.`)
    return { statusCode: 200, body: 'Not the send time' }
  }
  try {
    const date = process.env.KPI_EMAIL_DATE || reportDateFor(now.date, WEEKDAY_NUM[now.weekday] ?? 1)
    const mail = await loadAndBuild(getAdminDb(), date)
    const { Resend } = require('resend')
    const resend = new Resend(process.env.RESEND_API_KEY)
    const { error } = await resend.emails.send({
      from: process.env.KPI_FROM_EMAIL || process.env.SCHRIPPS_FROM_EMAIL || 'Newlight Breadworks <onboarding@resend.dev>',
      to: RECIPIENTS, ...(CC.length ? { cc: CC } : {}),
      subject: mail.subject, html: mail.html, text: mail.text,
    })
    if (error) throw new Error(`Resend error: ${error.message}`)
    console.log(`KPI summary emailed for ${date}${manual ? ' (manual run)' : ''}: ${mail.subject}`)
    return { statusCode: 200, body: `Sent KPI summary for ${date}` }
  } catch (err: any) {
    console.error('KPI summary email failed:', err.message, err.stack)
    return { statusCode: 500, body: 'KPI summary email failed, see function log' }
  }
}
