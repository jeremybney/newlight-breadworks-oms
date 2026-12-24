// Run with: npx tsx tests/crew/run.ts
import { DAVID_LIMITS, DEFAULT_LIMITS, DayHours, hoursLeft, limitsFor, rollupWeek, statusOf, todayEastern, weekDates, weekStartFor } from '../../src/lib/crewHours'

let pass = 0, fail = 0
function ok(c: boolean, msg: string) { if (c) pass++; else { fail++; console.log('  FAIL', msg) } }

console.log('Week dates')
ok(weekStartFor('2026-12-22') === '2026-12-21' && weekStartFor('2026-12-27') === '2026-12-21' && weekStartFor('2026-12-21') === '2026-12-21', 'weeks run Monday to Sunday')
ok(weekDates('2026-12-21').join() === '2026-12-21,2026-12-22,2026-12-23,2026-12-24,2026-12-25,2026-12-26,2026-12-27', 'seven dates from Monday')
ok(weekDates('2026-12-28')[3] === '2026-12-31' && weekDates('2026-12-28')[4] === '2027-01-01', 'a week can cross the new year')

console.log('Limits and status')
ok(limitsFor('David') === DAVID_LIMITS && limitsFor('  david  ') === DAVID_LIMITS && limitsFor('David Smith') === DAVID_LIMITS, "David's limit is 50")
ok(limitsFor('Davidson') === DEFAULT_LIMITS && limitsFor('Jefferson') === DEFAULT_LIMITS, 'other names, including ones that only start with the letters, get 40')
ok(statusOf(34.9, DEFAULT_LIMITS) === 'good' && statusOf(35, DEFAULT_LIMITS) === 'ok' && statusOf(39.99, DEFAULT_LIMITS) === 'ok' && statusOf(40, DEFAULT_LIMITS) === 'poor', '35 amber, 40 red')
ok(statusOf(44.9, DAVID_LIMITS) === 'good' && statusOf(45, DAVID_LIMITS) === 'ok' && statusOf(50, DAVID_LIMITS) === 'poor', 'David: 45 amber, 50 red')
ok(hoursLeft(32.5, DEFAULT_LIMITS) === 7.5 && hoursLeft(43, DEFAULT_LIMITS) === -3 && hoursLeft(40, DEFAULT_LIMITS) === 0, 'hours left, negative when over')

console.log('Weekly roll-up')
const day = (date: string, people: [string, number, string][], uploadedAt = date + 'T10:00:00.000Z'): DayHours => ({ date, uploadedAt, people: people.map(([name, hours, dept]) => ({ name, hours, dept })) })
const days: (DayHours | null)[] = [
  day('2026-12-21', [['Moises', 8, 'production'], ['Moises', 2, 'packaging'], ['David', 11, 'production'], ['Ana', 8, 'packaging']]),
  day('2026-12-22', [['Moises', 9.5, 'production'], ['David', 10.25, 'production'], ['Ana', 6, 'packaging'], ['Visitor', 3, 'ignore']]),
  null, null, null, null, null,
]
const w = rollupWeek('2026-12-21', days)
const mo = w.people.find(p => p.name === 'Moises')!
ok(mo.total === 19.5 && mo.hours[0] === 10 && mo.hours[1] === 9.5 && mo.hours[2] === null, 'a split day (production + packing) is one number for the person')
ok(mo.pack === 2 && mo.prod === 17.5 && mo.depts.length === 2, 'pack and production hours are kept apart')
const dv = w.people.find(p => p.name === 'David')!
ok(dv.total === 21.25 && dv.limits === DAVID_LIMITS && dv.left === 28.75 && dv.status === 'good', "David's row uses the 50-hour limit")
ok(!w.people.some(p => p.name === 'Visitor'), 'rows in the ignore department are left out')
ok(w.people[0].name === 'Moises' || w.people[0].name === 'David', 'most hours first')
ok(w.people.map(p => p.total).join() === [...w.people.map(p => p.total)].sort((a, b) => b - a).join(), 'sorted by total, high to low')
ok(w.team.total === 19.5 + 21.25 + 14 && w.team.pack === 2 + 14 && w.team.people === 3, 'team totals')
ok(w.dayTotals[0] === 29 && w.dayTotals[1] === 25.75 && w.dayTotals[2] === null, 'day totals; days with nothing loaded are blank, not zero')
ok(w.loaded.join() === 'true,true,false,false,false,false,false' && w.loadedThrough === '2026-12-22', 'loaded-through is the last day with hours')
ok(w.lastUploadedAt === '2026-12-22T10:00:00.000Z', 'the latest upload time is reported')
ok(w.people.every(p => !('rate' in p) && !('dollars' in p)), 'no pay fields in the result')

console.log('Edge cases')
const empty = rollupWeek('2026-12-21', [null, null, null, null, null, null, null])
ok(empty.people.length === 0 && empty.loadedThrough === null && empty.team.total === 0 && empty.dayTotals.every(d => d === null), 'a week with nothing loaded')
const notUploaded = rollupWeek('2026-12-21', [{ date: '2026-12-21', uploadedAt: null, people: [{ name: 'Ana', hours: 8, dept: 'packaging' }] }, null, null, null, null, null, null])
ok(notUploaded.people.length === 0, 'a day that has no upload time is not counted')
const messy = rollupWeek('2026-12-21', [day('2026-12-21', [['  ana  ', 4, 'packaging'], ['ANA', 4, 'packaging'], ['', 5, 'production'], ['Bo', Number.NaN, 'production']]), null, null, null, null, null, null])
ok(messy.people.length === 1 && messy.people[0].total === 8 && messy.people[0].name === 'ana', 'names match ignoring case and extra spaces; blank names and bad hours are skipped')
const over = rollupWeek('2026-12-21', [day('2026-12-21', [['Jo', 22, 'production']]), day('2026-12-22', [['Jo', 21, 'production']]), null, null, null, null, null])
ok(over.people[0].total === 43 && over.people[0].status === 'poor' && over.people[0].left === -3, 'over 40 is red and shows hours over')
ok(/^\d{4}-\d{2}-\d{2}$/.test(todayEastern()) && todayEastern(new Date('2026-12-23T03:30:00Z')) === '2026-12-22', "today is read in New Jersey time (Dec 22, 10:30 PM there)")

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)
