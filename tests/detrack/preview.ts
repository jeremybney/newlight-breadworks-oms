// Run with: npx tsx tests/detrack/preview.ts [output-folder]
// Writes HTML previews of the daily email (exceptions, all clear, failure, zero deliveries) from synthetic data. Sends nothing.
import { writeFileSync, mkdirSync } from 'fs'
import { analyze, buildFailureEmail, buildReportEmail, normalizeJob } from '../../src/lib/detrackMonitor'
import { DATE, job, normalDay } from './fixtures'

const out = process.argv[2] || '.'
mkdirSync(out, { recursive: true })
const now = new Date(`${DATE}T15:00:30Z`)
const at = (hm: string) => `${DATE}T${hm}:00-05:00`
const exceptionsDay = [
  ...normalDay(), ...Array.from({ length: 20 }, () => job({ note: 'Delivered' })),
  job({ deliver_to_collect_from: 'Maman - Hoboken', status: 'failed', reason: 'Customer closed', note: 'cerrado, no habia nadie', pod_at: null, signed_at: null, arrived_at: at('06:52') }),
  job({ deliver_to_collect_from: 'Westville - LIC', note: '2 cajas faltan, falto pan de molde', pod_at: at('07:40') }),
  job({ deliver_to_collect_from: 'The Standard', status: 'completed_partial', reason: 'Items rejected', items: [{ reject_quantity: 3, reject_reason: 'crushed' }], pod_at: at('08:05') }),
  job({ deliver_to_collect_from: 'Two Hands - Tribeca', status: 'dispatched', tracking_status: 'Out for Delivery', pod_at: null, signed_at: null }),
  job({ deliver_to_collect_from: 'Maman - King', note: 'left in lobby with doorman', pod_at: at('07:05') }),
  job({ deliver_to_collect_from: 'Gertrude\'s', note: 'cx said call him', pod_at: at('09:12') }),
]
const withExc = buildReportEmail(analyze(exceptionsDay.map(normalizeJob), { date: DATE, now }))
const clear = buildReportEmail(analyze(normalDay().map(normalizeJob), { date: DATE, now }))
const zero = buildReportEmail(analyze([], { date: DATE, now }))
const fail = buildFailureEmail(DATE, 'retrieving deliveries from Detrack', 'Detrack server error (HTTP 503)', null)
const wrap = (e: { subject: string; html: string }) => `<!doctype html><meta charset="utf-8"><title>${e.subject}</title><body style="background:#eee;padding:24px"><div style="max-width:720px;margin:auto;background:#fff;padding:20px;border:1px solid #ccc"><div style="font:12px Arial;color:#666;margin-bottom:10px">Subject: <b>${e.subject}</b></div>${e.html}</div></body>`
writeFileSync(`${out}/preview-exceptions.html`, wrap(withExc))
writeFileSync(`${out}/preview-all-clear.html`, wrap(clear))
writeFileSync(`${out}/preview-failure.html`, wrap(fail))
writeFileSync(`${out}/preview-zero-deliveries.html`, wrap(zero))
console.log('wrote 4 previews to', out)
