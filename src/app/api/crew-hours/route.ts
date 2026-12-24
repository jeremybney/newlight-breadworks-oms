import { NextRequest, NextResponse } from 'next/server'
import { DayHours, rollupWeek, todayEastern, weekDates, weekStartFor } from '@/lib/crewHours'

// Crew Hours data for the board: names, departments and hours only (never pay rates or dollars).
// Labor data stays admin-only in Firestore; this route reads it with the server key and answers only a signed-in
// person who is an admin, or whose user record has crewHoursViewer set to true.
export const dynamic = 'force-dynamic'

function getAdmin() {
  const admin = require('firebase-admin')
  if (!admin.apps.length) {
    admin.initializeApp({ credential: admin.credential.cert(JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_KEY!)) })
  }
  return admin
}

const stamp = (v: any): string | null => {
  if (!v) return null
  if (typeof v === 'string') return v
  if (typeof v.toDate === 'function') return v.toDate().toISOString()
  return null
}

export async function GET(req: NextRequest) {
  try {
    const admin = getAdmin()
    const bearer = req.headers.get('Authorization')?.match(/^Bearer (\S+)$/)?.[1]
    const user = bearer ? await admin.auth().verifyIdToken(bearer, true).catch(() => null) : null
    if (!user) return NextResponse.json({ error: 'Sign in first.' }, { status: 401 })

    const db = admin.firestore()
    const me = await db.collection('users').doc(user.uid).get()
    const u: any = me.exists ? me.data() : null
    if (!u || u.active === false || !(u.role === 'admin' || u.crewHoursViewer === true)) {
      return NextResponse.json({ error: 'No access to Crew Hours.' }, { status: 403 })
    }

    const date = req.nextUrl.searchParams.get('date') || todayEastern()
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return NextResponse.json({ error: 'date must be YYYY-MM-DD' }, { status: 400 })
    const weekStart = weekStartFor(date)
    const dates = weekDates(weekStart)
    const snaps = await db.getAll(...dates.map(d => db.collection('laborDays').doc(d)))
    // Only names, hours and department are copied out of each day. Nothing else in the day record leaves the server.
    const days: (DayHours | null)[] = snaps.map((s: any, i: number) => {
      const d = s.exists ? s.data() : null
      if (!d || !d.uploadedAt) return null
      const people = (Array.isArray(d.people) ? d.people : []).map((p: any) => ({ name: String(p?.name || ''), hours: Number(p?.hours) || 0, dept: String(p?.dept || '') }))
      return { date: dates[i], uploadedAt: stamp(d.uploadedAt), people }
    })
    return NextResponse.json(rollupWeek(weekStart, days))
  } catch (e: any) {
    console.error('crew-hours failed', e?.message)
    return NextResponse.json({ error: 'Could not load Crew Hours.' }, { status: 500 })
  }
}
