// Crew Hours: each person's hours for one Monday-to-Sunday week, for the Crew Hours board.
// Pure functions only (no database). Hours only: this file never sees pay rates or dollars.
import { addDays, format, parseISO } from 'date-fns'
import { weekStartMonday } from './labor'

export type HoursStatus = 'good' | 'ok' | 'poor'
export interface HourLimits { amber: number; red: number }

/** Overtime starts at 40 hours; amber warns from 35. */
export const DEFAULT_LIMITS: HourLimits = { amber: 35, red: 40 }
/** David's own weekly maximum is 50 hours; amber warns from 45. */
export const DAVID_LIMITS: HourLimits = { amber: 45, red: 50 }

const nameKey = (n: string) => (n || '').trim().replace(/\s+/g, ' ').toLowerCase()

export const limitsFor = (name: string): HourLimits => (/^david\b/.test(nameKey(name)) ? DAVID_LIMITS : DEFAULT_LIMITS)

export function statusOf(total: number, limits: HourLimits): HoursStatus {
  return total >= limits.red ? 'poor' : total >= limits.amber ? 'ok' : 'good'
}

/** Hours left before the red line; negative once over it. */
export const hoursLeft = (total: number, limits: HourLimits): number => Math.round((limits.red - total) * 100) / 100

export interface DayHours {
  date: string                              // production date, YYYY-MM-DD
  uploadedAt?: string | null
  people: { name: string; hours: number; dept: string }[]
}

export interface CrewPerson {
  name: string
  depts: ('packaging' | 'production')[]
  hours: (number | null)[]                  // Monday..Sunday; null = no row that day
  total: number
  pack: number
  prod: number
  limits: HourLimits
  status: HoursStatus
  left: number                              // hours left before the red line (negative = over)
}

export interface CrewWeek {
  weekStart: string
  dates: string[]                           // Monday..Sunday
  loaded: boolean[]                         // which days have hours uploaded
  loadedThrough: string | null              // last date with hours
  lastUploadedAt: string | null
  people: CrewPerson[]                      // most hours first
  team: { total: number; pack: number; prod: number; people: number }
  dayTotals: (number | null)[]
}

export function weekDates(weekStart: string): string[] {
  const d = parseISO(weekStart)
  return Array.from({ length: 7 }, (_, i) => format(addDays(d, i), 'yyyy-MM-dd'))
}

const r2 = (n: number) => Math.round(n * 100) / 100

/**
 * Adds up one week. A person split across two departments in a day (two rows with the same name) counts once.
 * `days` is aligned with the week's Monday..Sunday; null or a day with no upload means no hours loaded for it.
 */
export function rollupWeek(weekStart: string, days: (DayHours | null)[]): CrewWeek {
  const dates = weekDates(weekStart)
  const loaded = dates.map((_, i) => !!days[i]?.uploadedAt)
  const byName = new Map<string, { name: string; hours: (number | null)[]; pack: number; prod: number; depts: Set<'packaging' | 'production'> }>()
  dates.forEach((_, i) => {
    const d = days[i]
    if (!d || !loaded[i]) return
    d.people.forEach(p => {
      const dept = p.dept === 'packaging' ? 'packaging' : p.dept === 'production' ? 'production' : null
      const h = Number(p.hours)
      if (!dept || !Number.isFinite(h) || !nameKey(p.name)) return
      const k = nameKey(p.name)
      const e = byName.get(k) || { name: p.name.trim().replace(/\s+/g, ' '), hours: Array(7).fill(null), pack: 0, prod: 0, depts: new Set() }
      e.hours[i] = r2((e.hours[i] ?? 0) + h)
      if (dept === 'packaging') e.pack += h; else e.prod += h
      e.depts.add(dept)
      byName.set(k, e)
    })
  })
  const people: CrewPerson[] = Array.from(byName.values()).map(e => {
    const total = r2(e.hours.reduce<number>((t, h) => t + (h ?? 0), 0))
    const limits = limitsFor(e.name)
    return {
      name: e.name, depts: Array.from(e.depts), hours: e.hours, total, pack: r2(e.pack), prod: r2(e.prod),
      limits, status: statusOf(total, limits), left: hoursLeft(total, limits),
    }
  }).sort((a, b) => b.total - a.total || a.name.localeCompare(b.name))
  const dayTotals = dates.map((_, i) => (loaded[i] ? r2(people.reduce((t, p) => t + (p.hours[i] ?? 0), 0)) : null))
  const lastIdx = loaded.lastIndexOf(true)
  const uploads = days.map(d => d?.uploadedAt || '').filter(Boolean).sort()
  return {
    weekStart, dates, loaded,
    loadedThrough: lastIdx >= 0 ? dates[lastIdx] : null,
    lastUploadedAt: uploads.length ? uploads[uploads.length - 1] : null,
    people,
    team: { total: r2(people.reduce((t, p) => t + p.total, 0)), pack: r2(people.reduce((t, p) => t + p.pack, 0)), prod: r2(people.reduce((t, p) => t + p.prod, 0)), people: people.length },
    dayTotals,
  }
}

/** Today's date in New Jersey (Eastern) time, YYYY-MM-DD. */
export function todayEastern(now: Date = new Date()): string {
  const p = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now)
  const g = (t: string) => p.find(x => x.type === t)?.value || ''
  return `${g('year')}-${g('month')}-${g('day')}`
}

export const weekStartFor = (isoDate: string): string => weekStartMonday(isoDate)
