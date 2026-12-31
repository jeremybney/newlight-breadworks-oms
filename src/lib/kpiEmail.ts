// Builds the daily KPI summary email (subject, HTML and plain text) from numbers already saved in the OMS.
// Pure logic, no database and no email sending: netlify/functions/kpi-daily-email.ts loads the data and sends.
// Day numbers come from the day's saved KPI snapshot (laborDays/{date}.kpi); week numbers use the same
// weekRollup the KPI Dashboard uses, so the email always matches the dashboard.
import { format, parseISO } from 'date-fns'
import { DaySnapshot, DistroSettings, Status, WeekRollup, dailyNumbers, ovenEffOf, ovenUnitsPerHourOf, packEffOf, sliderPerHourOf, statusesFor } from './kpi'
import { LaborStandards, efficiencyStatus } from './labor'

export type DayState =
  | { kind: 'ok'; snap: DaySnapshot }
  | { kind: 'no-hours' }          // the day's hours (Gusto) have not been uploaded
  | { kind: 'not-saved' }         // hours uploaded, but the KPI summary was never saved (Labor page not opened)

export interface KpiEmailInput {
  date: string                    // the production day being reported, YYYY-MM-DD
  weekStart: string               // Monday of that day's week
  day: DayState
  week: WeekRollup | null
  weekNote: string[]              // caveats about the week numbers
  standards: LaborStandards
  distro: DistroSettings
  dashboardUrl: string | null
}

const money0 = (n: number) => (n < 0 ? '-' : '') + '$' + Math.abs(Math.round(n)).toLocaleString('en-US')
const pct1 = (n: number | null) => (n === null || !Number.isFinite(n) ? '—' : `${n.toFixed(1)}%`)
const pct0 = (n: number | null) => (n === null || !Number.isFinite(n) ? '—' : `${n.toFixed(0)}%`)
const dollars1 = (n: number | null) => (n === null || !Number.isFinite(n) ? '—' : `$${n.toFixed(2)}`)
const hrs1 = (n: number) => `${n.toFixed(1)} h`
export const dayLabel = (iso: string) => format(parseISO(iso), 'EEE MMM d')
const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')

const STATUS_TEXT: Record<Status, string> = { good: 'On target', ok: 'Watch', poor: 'Off target', none: '' }
const STATUS_COLOR: Record<Status, string> = { good: '#2e7d32', ok: '#b26a00', poor: '#c62828', none: '#777777' }

interface Row { label: string; value: string; status?: Status; target?: string }

function dayRows(snap: DaySnapshot, s: LaborStandards, d: DistroSettings): Row[] {
  const n = dailyNumbers(snap, d)
  const st = statusesFor({ cplh: n.cplh, prodCplh: n.prodCplh, laborPct: n.laborPct, netPct: n.netPct, avgInvoice: snap.invoices > 0 ? snap.revenue / snap.invoices : null }, s)
  return [
    { label: 'Revenue', value: money0(n.revenue) },
    { label: 'Invoices', value: String(snap.invoices) + (snap.invoices > 0 ? ` (avg ${money0(snap.revenue / snap.invoices)})` : ''), status: st.avgInvoice, target: `avg invoice ≥ ${money0(s.avgInvoiceGreen)}` },
    { label: 'Distribution', value: `${money0(n.distribution)} (${pct1(n.revenue > 0 ? (n.distribution / n.revenue) * 100 : null)})` },
    { label: 'Ingredients (projected)', value: `${money0(n.ingredients)} (${d.ingredientsDayPct}% of revenue)` },
    { label: 'Net contribution', value: `${money0(n.netContribution)} (${pct1(n.netPct)})`, status: st.netPct, target: `≥ ${s.netPctGreen}%` },
    { label: 'CPLH', value: dollars1(n.cplh), status: st.cplh, target: `≥ $${s.cplhGreen}` },
    { label: 'Production CPLH', value: dollars1(n.prodCplh), status: st.prodCplh, target: `≥ $${s.prodCplhGreen}` },
    { label: 'Labor', value: `${money0(n.laborDollars)} (${pct1(n.laborPct)} of revenue)${n.overtimeDollars > 0 ? `, includes ${money0(n.overtimeDollars)} overtime` : ''}`, status: st.laborPct, target: `≤ ${s.laborPctGreen}%` },
    { label: 'Labor hours', value: `${hrs1(snap.totalHours)} total · ${hrs1(snap.packHours)} pack · ${hrs1(snap.prodHours)} production` },
    { label: 'Pack efficiency', value: pct0(packEffOf(snap)), status: efficiencyStatus(packEffOf(snap), s), target: `≥ ${s.effGreen}%` },
    { label: 'Efficiency (all departments)', value: snap.effPct === null ? '—' : `${snap.effPct.toFixed(0)}%` },
    { label: 'Rack oven efficiency', value: pct0(ovenEffOf(snap)), status: efficiencyStatus(ovenEffOf(snap), s), target: `≥ ${s.effGreen}%` },
    { label: 'Rack oven', value: ovenDetail(snap) },
  ]
}

/** One line on the day's rack oven: hours used vs expected, loads and units logged vs planned, units per oven hour. */
function ovenDetail(snap: DaySnapshot): string {
  if (snap.ovenHours === undefined) return 'not saved for this day yet (open the Labor page for the date once)'
  const parts: string[] = []
  if (snap.ovenHours !== null && snap.ovenHours !== undefined) parts.push(`${hrs1(snap.ovenHours)} used vs ${hrs1(snap.ovenExpHours ?? 0)} expected`)
  else parts.push(`no oven hours (${hrs1(snap.ovenExpHours ?? 0)} expected)`)
  if (snap.ovenLoads) parts.push(`${snap.ovenLoads} racks · ${Math.round(snap.ovenUnits ?? 0).toLocaleString('en-US')} units logged vs ${Math.round(snap.ovenPlanUnits ?? 0).toLocaleString('en-US')} planned`)
  const uph = ovenUnitsPerHourOf(snap)
  if (uph !== null) parts.push(`${Math.round(uph).toLocaleString('en-US')} units per oven hour`)
  const sph = sliderPerHourOf(snap)
  if (sph !== null) parts.push(`JetBlue sliders ${Math.round(sph).toLocaleString('en-US')} per clock hour`)
  return parts.join(' · ')
}

function weekRows(w: WeekRollup, s: LaborStandards): Row[] {
  const st = statusesFor({ cplh: w.cplh, prodCplh: w.prodCplh, laborPct: w.laborPct, netPct: w.netPct, avgInvoice: w.avgInvoice }, s)
  return [
    { label: 'Revenue', value: money0(w.revenue) },
    { label: 'Invoices', value: String(w.invoices) + (w.avgInvoice !== null ? ` (avg ${money0(w.avgInvoice)})` : ''), status: st.avgInvoice, target: `avg invoice ≥ ${money0(s.avgInvoiceGreen)}` },
    { label: 'Net contribution', value: `${money0(w.netContribution)} (${pct1(w.netPct)})`, status: st.netPct, target: `≥ ${s.netPctGreen}%` },
    { label: 'CPLH', value: dollars1(w.cplh), status: st.cplh, target: `≥ $${s.cplhGreen}` },
    { label: 'Production CPLH', value: dollars1(w.prodCplh), status: st.prodCplh, target: `≥ $${s.prodCplhGreen}` },
    { label: 'Labor', value: `${money0(w.laborDollars)} (${pct1(w.laborPct)} of revenue)${w.overtimeDollars > 0 ? `, includes ${money0(w.overtimeDollars)} overtime` : ''}`, status: st.laborPct, target: `≤ ${s.laborPctGreen}%` },
    { label: 'Distribution', value: `${money0(w.distro.total)} (${pct1(w.distroPct)})` },
    { label: 'Ingredients', value: `${money0(w.ingredients)} (${pct1(w.ingredientsPct)})` },
    { label: 'Labor hours', value: hrs1(w.totalHours) },
    { label: 'Pack efficiency', value: pct0(w.packEff), status: efficiencyStatus(w.packEff, s), target: `≥ ${s.effGreen}%` },
    { label: 'Avg efficiency (all departments)', value: w.avgEff === null ? '—' : `${w.avgEff.toFixed(0)}%` },
    { label: 'Rack oven efficiency', value: pct0(w.ovenEff), status: efficiencyStatus(w.ovenEff, s), target: `≥ ${s.effGreen}%` },
    { label: 'Units per oven hour', value: w.ovenUnitsPerHour === null ? '—' : Math.round(w.ovenUnitsPerHour).toLocaleString('en-US') },
    { label: 'JetBlue sliders per clock hour', value: w.sliderPerHour === null ? '—' : Math.round(w.sliderPerHour).toLocaleString('en-US') },
  ]
}

function tableHtml(rows: Row[]): string {
  return '<table style="border-collapse:collapse;width:100%;font-size:14px">' + rows.map(r => {
    const st = r.status && r.status !== 'none'
      ? `<span style="color:${STATUS_COLOR[r.status]};font-weight:600">● ${STATUS_TEXT[r.status]}</span>` + (r.target ? `<span style="color:#888"> · ${esc(r.target)}</span>` : '')
      : ''
    return `<tr><td style="padding:6px 10px 6px 0;border-bottom:1px solid #eee;color:#555;white-space:nowrap">${esc(r.label)}</td>` +
      `<td style="padding:6px 10px 6px 0;border-bottom:1px solid #eee;font-weight:600">${esc(r.value)}</td>` +
      `<td style="padding:6px 0;border-bottom:1px solid #eee;font-size:12px">${st}</td></tr>`
  }).join('') + '</table>'
}

const tableText = (rows: Row[]) => rows.map(r => `  ${r.label}: ${r.value}` + (r.status && r.status !== 'none' ? `  [${STATUS_TEXT[r.status]}]` : '')).join('\n')

function dayMissingText(state: DayState, date: string): string {
  if (state.kind === 'no-hours') return `Hours for ${dayLabel(date)} have not been uploaded yet, so there are no day numbers.`
  if (state.kind === 'not-saved') return `Hours for ${dayLabel(date)} are uploaded, but the day's KPI summary was never saved. Open the Labor page for that date once and it will save.`
  return ''
}

export function buildKpiEmail(x: KpiEmailInput): { subject: string; html: string; text: string } {
  const dayTitle = dayLabel(x.date)
  const weekTitle = `Week of ${dayLabel(x.weekStart)}`
  let subject = `NLB KPI summary · ${dayTitle}`
  if (x.day.kind === 'ok') {
    const n = dailyNumbers(x.day.snap, x.distro)
    subject += ` · CPLH ${dollars1(n.cplh)} · Net ${pct1(n.netPct)}`
  } else subject += ' · inputs not entered'

  const dRows = x.day.kind === 'ok' ? dayRows(x.day.snap, x.standards, x.distro) : []
  const wRows = x.week ? weekRows(x.week, x.standards) : []
  const dayMsg = dayMissingText(x.day, x.date)
  const zero = x.day.kind === 'ok' ? x.day.snap.zeroPriced : []
  const notes = [...x.weekNote, ...(zero.length ? [`Order lines with no price on ${dayTitle}: ${zero.join('; ')}.`] : [])]

  const html = `<div style="font-family:Arial,Helvetica,sans-serif;max-width:640px;margin:0 auto;color:#222">
<h2 style="margin:0 0 4px">NLB KPI summary</h2>
<div style="color:#777;font-size:13px;margin-bottom:16px">Production day ${esc(dayTitle)}</div>
<h3 style="margin:16px 0 6px;font-size:15px">${esc(dayTitle)} <span style="font-weight:normal;color:#888;font-size:12px">(actual distribution; ingredients projected at ${x.distro.ingredientsDayPct}% of revenue)</span></h3>
${x.day.kind === 'ok' ? tableHtml(dRows) : `<div style="padding:10px;background:#fff6e5;border:1px solid #f0d9a8;border-radius:4px;font-size:14px">${esc(dayMsg)}</div>`}
<h3 style="margin:22px 0 6px;font-size:15px">${esc(weekTitle)}, so far <span style="font-weight:normal;color:#888;font-size:12px">(${x.week ? `${x.week.daysWithData} day${x.week.daysWithData === 1 ? '' : 's'} with data; ` : ''}actual distribution and ingredient costs)</span></h3>
${x.week ? tableHtml(wRows) : '<div style="color:#777;font-size:14px">No days with saved KPI numbers this week yet.</div>'}
${notes.length ? `<ul style="color:#666;font-size:12px;margin:14px 0 0;padding-left:18px">${notes.map(n => `<li>${esc(n)}</li>`).join('')}</ul>` : ''}
${x.dashboardUrl ? `<p style="margin:20px 0 0;font-size:13px"><a href="${esc(x.dashboardUrl)}">Open the KPI dashboard</a></p>` : ''}
</div>`

  const text = [
    `NLB KPI summary · production day ${dayTitle}`, '',
    `${dayTitle}`, x.day.kind === 'ok' ? tableText(dRows) : `  ${dayMsg}`, '',
    `${weekTitle}, so far`, x.week ? tableText(wRows) : '  No days with saved KPI numbers this week yet.',
    ...(notes.length ? ['', ...notes.map(n => `- ${n}`)] : []),
    ...(x.dashboardUrl ? ['', `KPI dashboard: ${x.dashboardUrl}`] : []),
  ].join('\n')

  return { subject, html, text }
}

/** Which production day an email sent on `todayEt` (YYYY-MM-DD, weekday 0=Sun..6=Sat) reports on: yesterday; Monday reports Saturday. */
export function reportDateFor(todayEt: string, weekday: number): string {
  const d = parseISO(todayEt)
  const back = weekday === 1 ? 2 : 1
  d.setDate(d.getDate() - back)
  return format(d, 'yyyy-MM-dd')
}
