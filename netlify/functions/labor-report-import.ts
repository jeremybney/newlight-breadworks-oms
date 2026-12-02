// Scheduled function: imports Stephen's daily "Newlight Daily Labor Report" (Gusto hours CSV) into the OMS.
//
// For each report email found in the admin@ inbox (read-only Gmail access):
//   1. checks the sender and DMARC, reads the CSV, and checks the date,
//   2. saves the day's hours to laborDays/{date} exactly as the Labor page's upload would,
//   3. computes and saves the day's KPI summary (laborDays/{date}.kpi) so the dashboard and the 7 AM email have it.
// It never overwrites a day that already has hours, never changes the mailbox, and records every email once in
// the Firestore collection "laborImports" (status imported / skipped-existing / needs-roster / rejected / error).
// "needs-roster", "summary-pending" and "error" are retried on the next run; everything else is final.
import { listMessageIds, getRawMessage } from '../../src/lib/inbox/gmail'
import { parseLaborReportEmail, planLaborImport } from '../../src/lib/laborImport'
import { refreshDaySnapshot } from '../../src/lib/serverKpi'
import { LaborDay, Roster } from '../../src/lib/labor'

const QUERY = 'from:stephen@newlightbread.com subject:"Newlight Daily Labor Report" newer_than:4d'
const MAX_MESSAGES = 20
const FINAL = new Set(['imported', 'skipped-existing', 'rejected'])

function getAdminDb() {
  const admin = require('firebase-admin')
  if (!admin.apps.length) {
    admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_KEY!)) })
  }
  return admin.firestore()
}

export const handler = async () => {
  const log: string[] = []
  try {
    const db = getAdminDb()
    const ids = await listMessageIds(QUERY, MAX_MESSAGES)
    const col = db.collection('laborImports')
    for (const id of ids) {
      const prev = await col.doc(id).get()
      if (prev.exists && FINAL.has(prev.data().status)) continue
      if (prev.exists && prev.data().status === 'summary-pending') {
        // Hours are saved; only the day's KPI summary is missing (for example the oven log sheet was down). Try again.
        const snap = await refreshDaySnapshot(db, prev.data().forDate).catch(() => ({ status: 'skipped' } as const))
        if (snap.status === 'saved' || snap.status === 'unchanged') {
          await col.doc(id).set({ status: 'imported', summary: snap.status, processedAt: new Date().toISOString() }, { merge: true })
          log.push(`${prev.data().forDate}: summary ${snap.status} on retry`)
        }
        continue
      }
      const record = async (status: string, extra: Record<string, unknown> = {}) =>
        col.doc(id).set({ status, processedAt: new Date().toISOString(), ...extra }, { merge: true })
      try {
        const res = await parseLaborReportEmail(await getRawMessage(id))
        if (!res.ok) {
          await record(res.reason === 'unreadable' ? 'error' : 'rejected', { forDate: res.forDate, note: res.error })
          log.push(`${id}: ${res.reason} - ${res.error}`)
          continue
        }
        const [rosterSnap, daySnap] = await db.getAll(db.collection('laborConfig').doc('roster'), db.collection('laborDays').doc(res.date))
        const roster: Roster = rosterSnap.exists ? (rosterSnap.data().people || {}) : {}
        const existing = daySnap.exists ? ({ date: res.date, ...daySnap.data() } as LaborDay) : null
        const plan = planLaborImport(res.parsed, roster, existing, new Date().toISOString())

        if (plan.status === 'skipped-existing') {
          await record('skipped-existing', { forDate: res.date, note: 'The day already had hours, so nothing was changed.' })
        } else if (plan.status === 'needs-roster') {
          await record('needs-roster', { forDate: res.date, names: plan.names, note: `New people need a department: ${plan.names.join(', ')}.` })
          log.push(`${res.date}: needs roster - ${plan.names.join(', ')}`)
        } else {
          await db.collection('laborDays').doc(res.date).set({ ...plan.day, importedFromEmail: id }, { merge: true })
          const snap = await refreshDaySnapshot(db, res.date)
          const done = snap.status === 'saved' || snap.status === 'unchanged'
          await record(done ? 'imported' : 'summary-pending', { forDate: res.date, people: plan.day.people?.length || 0, totalHours: plan.day.totalHours, summary: snap.status })
          log.push(`${res.date}: imported ${plan.day.people?.length} people, ${plan.day.totalHours} h, summary ${snap.status}${snap.status === 'skipped' ? ' (' + snap.reason + ')' : ''}`)
        }
      } catch (e: any) {
        await record('error', { note: String(e?.message || e).slice(0, 300) }).catch(() => {})
        log.push(`${id}: error ${e?.message || e}`)
      }
    }
    console.log(`[labor-report-import] ${ids.length} email(s) in window. ${log.join(' | ') || 'nothing new'}`)
    return { statusCode: 200, body: `Checked ${ids.length}` }
  } catch (err: any) {
    console.log(`[labor-report-import] FAILED: ${err?.message || err}`)
    return { statusCode: 500, body: 'Labor import failed, see function log' }
  }
}
