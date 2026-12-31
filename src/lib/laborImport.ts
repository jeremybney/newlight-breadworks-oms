// Reads Stephen's "Newlight Daily Labor Report" email and turns its Gusto hours CSV into a saved labor day.
// Pure logic (no database, no Gmail): netlify/functions/labor-report-import.ts finds the emails and saves the result.
//
// Safety rules, all checked here:
//  - the email must come from an allowed sender address AND pass DMARC for newlightbread.com
//  - the subject must be "Newlight Daily Labor Report | YYYY-MM-DD" and that date must match the CSV's date range
//  - only the CSV attachment is used; dollar amounts and any other text in the email are ignored
//  - a day that already has hours (uploaded by hand, or imported earlier) is never overwritten
import PostalMime from 'postal-mime'
import { GustoParsed, LaborDay, Roster, parseCsv, parseGustoHours, splitHours } from './labor'

export const LABOR_REPORT_SENDERS = ['stephen@newlightbread.com']
export const LABOR_REPORT_DOMAIN = 'newlightbread.com'
export const LABOR_REPORT_SUBJECT = /^\s*(?:(?:re|fwd?):\s*)*Newlight Daily Labor Report\b/i

export type LaborEmailResult =
  | { ok: true; date: string; parsed: GustoParsed; receivedAt: string | null }
  | { ok: false; reason: 'not-report' | 'unauthenticated' | 'unreadable'; error: string; forDate: string | null }

const subjectDate = (s: string): string | null => (s.match(/(\d{4}-\d{2}-\d{2})/) || [])[1] || null

export async function parseLaborReportEmail(raw: ArrayBuffer | Uint8Array): Promise<LaborEmailResult> {
  let email
  try { email = await PostalMime.parse(raw) } catch (e: any) {
    return { ok: false, reason: 'unreadable', error: `Could not read the email: ${e?.message || e}`, forDate: null }
  }
  const subject = (email.subject || '').trim()
  const forDate = subjectDate(subject)
  const from = (email.from?.address || '').toLowerCase()

  if (!LABOR_REPORT_SUBJECT.test(subject)) return { ok: false, reason: 'not-report', error: `Subject "${subject}" is not a Daily Labor Report.`, forDate: null }
  if (!LABOR_REPORT_SENDERS.includes(from)) return { ok: false, reason: 'unauthenticated', error: `Sender ${from || '(none)'} is not an allowed Labor Report sender.`, forDate }

  const dmarcPass = email.headers.filter(h => h.key === 'authentication-results').map(h => h.value).some(v => {
    if (!/dmarc=pass/i.test(v)) return false
    const m = v.match(/header\.from=([^\s;]+)/i)
    const d = m ? m[1].toLowerCase() : ''
    return d === LABOR_REPORT_DOMAIN || d.endsWith('.' + LABOR_REPORT_DOMAIN)
  })
  if (!dmarcPass) return { ok: false, reason: 'unauthenticated', error: `The email's headers do not show a passing DMARC check for ${LABOR_REPORT_DOMAIN}.`, forDate }

  const csvs = email.attachments.filter(a => /csv/i.test(a.mimeType) || /\.csv$/i.test(a.filename || ''))
  if (!csvs.length) return { ok: false, reason: 'unreadable', error: 'The Labor Report email has no CSV attachment.', forDate }
  const content = csvs[0].content
  const text = typeof content === 'string' ? content : new TextDecoder().decode(content as ArrayBuffer)

  let parsed: GustoParsed
  try { parsed = parseGustoHours(parseCsv(text)) } catch (e: any) {
    return { ok: false, reason: 'unreadable', error: `Could not read the hours CSV: ${e?.message || e}`, forDate }
  }
  if (forDate && forDate !== parsed.date) {
    return { ok: false, reason: 'unreadable', error: `The subject says ${forDate} but the CSV covers ${parsed.date}. Not imported.`, forDate }
  }
  return { ok: true, date: parsed.date, parsed, receivedAt: email.date || null }
}

export type ImportPlan =
  | { status: 'skipped-existing' }
  | { status: 'needs-roster'; names: string[] }
  | { status: 'import'; day: Pick<LaborDay, 'date' | 'uploadedAt' | 'people' | 'totalHours' | 'packHours' | 'productionHours' | 'overtimeHours' | 'overtime'> }

/** Decide what to do with one day of hours. Same split as the Labor page's upload. */
export function planLaborImport(parsed: GustoParsed, roster: Roster, existing: LaborDay | null, nowIso: string): ImportPlan {
  if (existing?.uploadedAt) return { status: 'skipped-existing' }
  const split = splitHours(parsed.people, roster)
  if (split.unknown.length) return { status: 'needs-roster', names: split.unknown.map(p => p.name) }
  return {
    status: 'import',
    day: {
      date: parsed.date, uploadedAt: nowIso, people: split.rows,
      totalHours: split.totalHours, packHours: split.packHours, productionHours: split.productionHours, overtimeHours: split.overtimeHours, overtime: split.overtime,
    },
  }
}
