'use client'
import { useCallback, useEffect, useState } from 'react'
import AppShell from '@/components/layout/AppShell'
import { useAuth } from '@/lib/auth-context'
import { auth } from '@/lib/firebase'
import { CrewPerson, CrewWeek, HoursStatus, todayEastern, weekStartFor } from '@/lib/crewHours'
import { addDays, format, parseISO } from 'date-fns'
import { ChevronLeft, ChevronRight } from 'lucide-react'

const COLORS: Record<HoursStatus, string> = { good: '#4a7c59', ok: '#c4943a', poor: '#c0392b' }
const DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']
const h1 = (n: number) => n.toFixed(1)

function leftText(p: CrewPerson): string {
  const limit = p.limits.red
  return p.left > 0 ? `${h1(p.left)} h left to ${limit}` : p.left === 0 ? `at ${limit} h` : `${h1(-p.left)} h over ${limit}`
}

export default function CrewHoursPage() {
  const { user } = useAuth()
  const [date, setDate] = useState(todayEastern())
  const [week, setWeek] = useState<CrewWeek | null>(null)
  const [error, setError] = useState('')
  const [denied, setDenied] = useState(false)
  const [loading, setLoading] = useState(true)

  const load = useCallback(async () => {
    if (!user) return
    setLoading(true); setError(''); setDenied(false)
    try {
      const idToken = await auth.currentUser?.getIdToken()
      const res = await fetch(`/api/crew-hours?date=${date}`, { headers: { Authorization: `Bearer ${idToken}` }, cache: 'no-store' })
      const j = await res.json().catch(() => ({}))
      if (res.status === 403) { setDenied(true); setWeek(null) }
      else if (!res.ok) { setError(j.error || 'Could not load Crew Hours.'); setWeek(null) }
      else setWeek(j as CrewWeek)
    } catch { setError('Could not load Crew Hours.') }
    setLoading(false)
  }, [user, date])

  useEffect(() => { load() }, [load])

  const weekStart = weekStartFor(date)
  const shiftWeek = (n: number) => setDate(format(addDays(parseISO(weekStart), 7 * n), 'yyyy-MM-dd'))
  const label = `Week of ${format(parseISO(weekStart), 'MMM d')} to ${format(addDays(parseISO(weekStart), 6), 'MMM d, yyyy')}`

  return (
    <AppShell>
      <div className="p-6 max-w-6xl">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-1">
          <h1 className="font-display text-2xl text-bark-900">Crew Hours</h1>
          <div className="flex items-center gap-2">
            <button className="btn-secondary px-2 py-1" onClick={() => shiftWeek(-1)} aria-label="Previous week"><ChevronLeft className="w-4 h-4" /></button>
            <input className="input" type="date" value={date} onChange={e => e.target.value && setDate(e.target.value)} />
            <button className="btn-secondary px-2 py-1" onClick={() => shiftWeek(1)} aria-label="Next week"><ChevronRight className="w-4 h-4" /></button>
          </div>
        </div>
        <p className="text-sm text-bark-800/60 mb-4">{label} · Monday to Sunday</p>

        {loading && <div className="text-bark-800/60">Loading…</div>}
        {denied && <div className="card p-5">You don't have access to Crew Hours. Ask Ren to turn it on for your login.</div>}
        {error && <div className="card p-5" style={{ color: COLORS.poor }}>{error}</div>}

        {week && !loading && (
          <>
            {week.loadedThrough === null ? (
              <div className="card p-5">No hours have been loaded for this week yet.</div>
            ) : (
              <>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-3">
                  <div className="card p-4"><div className="text-xs uppercase text-bark-800/60">Team hours</div><div className="font-display text-2xl text-bark-900">{h1(week.team.total)}</div><div className="text-xs text-bark-800/60">{week.team.people} people</div></div>
                  <div className="card p-4"><div className="text-xs uppercase text-bark-800/60">Packing</div><div className="font-display text-2xl text-bark-900">{h1(week.team.pack)}</div></div>
                  <div className="card p-4"><div className="text-xs uppercase text-bark-800/60">Production</div><div className="font-display text-2xl text-bark-900">{h1(week.team.prod)}</div></div>
                  <div className="card p-4"><div className="text-xs uppercase text-bark-800/60">Hours loaded through</div><div className="font-display text-2xl text-bark-900">{format(parseISO(week.loadedThrough), 'EEE MMM d')}</div>
                    <div className="text-xs text-bark-800/60">{week.lastUploadedAt ? `last load ${format(new Date(week.lastUploadedAt), 'MMM d, h:mm a')}` : ''}</div></div>
                </div>

                <div className="card overflow-hidden mb-3">
                  <div style={{ overflowX: 'auto' }}>
                    <table className="table-base">
                      <thead>
                        <tr>
                          <th>Name</th><th>Dept</th>
                          {DAY_NAMES.map((d, i) => <th key={d} style={{ textAlign: 'right', opacity: week.loaded[i] ? 1 : 0.4 }}>{d}<div className="text-xs font-normal">{format(parseISO(week.dates[i]), 'M/d')}</div></th>)}
                          <th style={{ textAlign: 'right' }}>Week</th><th>Status</th>
                        </tr>
                      </thead>
                      <tbody>
                        {week.people.map(p => (
                          <tr key={p.name}>
                            <td className="font-medium">{p.name}</td>
                            <td className="text-xs text-bark-800/70">{p.depts.map(d => (d === 'packaging' ? 'Packing' : 'Production')).join(' + ')}</td>
                            {p.hours.map((h, i) => <td key={i} style={{ textAlign: 'right', opacity: week.loaded[i] ? 1 : 0.4 }}>{h === null ? '—' : h1(h)}</td>)}
                            <td style={{ textAlign: 'right', fontWeight: 700 }}>{h1(p.total)}</td>
                            <td style={{ color: COLORS[p.status], fontWeight: 600, whiteSpace: 'nowrap' }}>{leftText(p)}</td>
                          </tr>
                        ))}
                        <tr style={{ background: 'rgba(0,0,0,0.03)' }}>
                          <td className="font-medium">Team total</td><td />
                          {week.dayTotals.map((t, i) => <td key={i} style={{ textAlign: 'right', opacity: week.loaded[i] ? 1 : 0.4 }}>{t === null ? '—' : h1(t)}</td>)}
                          <td style={{ textAlign: 'right', fontWeight: 700 }}>{h1(week.team.total)}</td><td />
                        </tr>
                      </tbody>
                    </table>
                  </div>
                </div>
              </>
            )}
            <p className="text-xs text-bark-800/60">
              Hours come from the daily labor report, which loads the next morning, so today's hours are not here yet.
              Overtime starts at 40 hours (amber from 35). David's weekly maximum is 50 hours (amber from 45).
            </p>
          </>
        )}
      </div>
    </AppShell>
  )
}
