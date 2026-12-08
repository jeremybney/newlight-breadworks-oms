// Lets the nightly invoice job sign in to the invoice route as its own dedicated identity (not as a person).
// The route only accepts a signed-in Firebase user whose ID is listed in staffUids of
// freshbooksOwnershipConfig/production, so this ID has to be added there by the owner.
export const AUTOMATION_UID = 'oms-invoice-automation'

/** Mints a short-lived token for the automation identity and exchanges it for a Firebase ID token. */
export async function automationIdToken(admin: any, apiKey: string | undefined, send: typeof fetch = fetch): Promise<string> {
  if (!apiKey) throw new Error('NEXT_PUBLIC_FIREBASE_API_KEY is not available to the function')
  const custom: string = await admin.auth().createCustomToken(AUTOMATION_UID)
  const res = await send(`https://identitytoolkit.googleapis.com/v1/accounts:signInWithCustomToken?key=${encodeURIComponent(apiKey)}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token: custom, returnSecureToken: true }),
  })
  const d: any = await res.json().catch(() => ({}))
  if (!res.ok || !d.idToken) throw new Error(`automation sign-in refused: ${d?.error?.message || 'status ' + res.status}`)
  return String(d.idToken)
}
