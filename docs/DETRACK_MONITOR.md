# ALLNP delivery monitor (Detrack)

Checks ALLNP's Detrack deliveries at 10 AM Eastern every day and emails a summary of exceptions (or an all clear, or a failure notice).
Read-only against Detrack. Independent of the rest of the OMS. **Shipped switched off** with no schedule.

## Files (all new; no existing file is changed)

| File | What it does |
|---|---|
| `src/lib/detrackMonitor.ts` | Pure logic: keeps only the needed job fields, status rules, note rules (English and Spanish), the report and the three emails |
| `src/lib/detrackClient.ts` | Read-only Detrack client: GET only, pagination, timeouts, 429 handling, retries |
| `src/lib/detrackAi.ts` | Optional AI reviewer for notes the word lists cannot decide (off by default) |
| `src/lib/detrackRun.ts` | One day's run: claim the day, fetch, analyze, email, write history |
| `netlify/functions/detrack-monitor.ts` | The Netlify function (gates, recipients, email sending) |
| `tests/detrack/` | Synthetic fixtures, 139 tests, and the email preview generator |

## How it decides

1. **Status rules (fixed, never changed by AI):** failed, returned and partially completed are high. Not completed at 10 AM (in progress, not started, on hold) is high. An unrecognized status is medium. Items with a rejection are medium. Completed after 10 AM or with no proof-of-delivery time is low.
2. **Driver notes** are matched against fixed English and Spanish word lists with spelling tolerance. Negations ("no damage", "sin problemas") are ignored. Clearly routine notes ("delivered", "entregado", "ok") raise nothing. Concerns: missing product, damaged, wrong delivery, access, unusual drop-off, refusal, other.
3. **Notes the rules cannot decide** go to the AI reviewer if it is turned on, otherwise they are flagged **"needs a human to read it"** (low). The AI can only answer routine, concern (fixed categories) or unsure. It never sees status-based exceptions or notes the rules already decided.
4. Every flagged delivery shows the **original driver note verbatim**. Recommended next steps are fixed wording, never invented facts.
5. **Never an all clear on incomplete data.** If Detrack cannot be read in full, or the AI step fails, the failure email is sent instead (with what was found, marked as not a full report).

## Environment variables (Netlify, server-side only; none start with NEXT_PUBLIC)

| Variable | Needed | Purpose |
|---|---|---|
| `DETRACK_MONITOR_ENABLED` | yes | Must be `true` or the function does nothing |
| `DETRACK_LIVE_ENABLED` | yes | Must be `true` before any Detrack request is made |
| `DETRACK_EMAIL_ENABLED` | yes | Must be `true` to send email; otherwise it only logs what it would send |
| `DETRACK_API_KEY` | yes | Detrack API key (read-only use) |
| `DETRACK_GROUP_NAME` | one of these two | Newlight's Detrack group. A client-side safeguard only (see below) |
| `DETRACK_SCOPE_CONFIRMED` | one of these two | Set `true` only after Detrack confirms in writing that the key is restricted to Newlight's group |
| `DETRACK_RETRY_ENABLED` | no | `true` lets the 10:30 AM retry act. Without it the 10:30 firing does nothing |
| `DETRACK_MANUAL_TOKEN` | no | Lets you trigger a manual run (see below). Without it, manual runs are refused |
| `DETRACK_AI_ENABLED`, `DETRACK_AI_REVIEW_COMPLETE`, `ANTHROPIC_API_KEY` | no | **All three** are needed for the AI note reviewer. Leave unset (see "AI reviewer") |
| `DETRACK_AI_MODEL` | no | Default `claude-sonnet-5-5` |
| `DETRACK_BASE_URL` | no | Default `https://app.detrack.com/api/v2` |
| `DETRACK_FROM_EMAIL` | no | Falls back to `KPI_FROM_EMAIL`, then `SCHRIPPS_FROM_EMAIL` |
| `RESEND_API_KEY`, `FIREBASE_SERVICE_ACCOUNT_KEY` | already set | Same ones the other functions use |

The only recipient is `ren@newlightbread.com`. It is a constant in the code, not a setting.

## Run states, crashes and the 10:30 retry

The day's record `detrackReports/{date}` moves through these states:

```
(none) -> claimed -> prepared -> sent
                 \-> failed
```
- **claimed**: a run took the day (a 3 minute lease). Nothing is stored yet.
- **prepared**: the finished report email is stored on the record, with its Resend idempotency key (`detrack-report-<date>`), **before** it is sent.
- **sent**: final. Later runs do nothing. The stored email (it contains driver notes) is cleared at this point.
- **failed**: retrieval or analysis failed and a failure email went out.

What happens after a crash or failure:
- **Crash after claiming, before anything is stored:** nothing was emailed. When the lease runs out (3 minutes), the 10:30 retry starts from scratch.
- **Crash or failed send after the report was stored:** the retry sends the **stored** email again with the **same** idempotency key. If the first attempt did reach Resend, Resend returns the earlier result and delivers nothing twice. If it did not, this delivers it. Either way the report goes out exactly once. The retry does not fetch from Detrack again.
- **Crash after Resend accepted the email, before the day was marked sent:** same as above. No failure email is sent for this case, because the report did go out.
- Two runs at the same moment: the claim is a Firestore transaction, so only one wins. A run that has lost the day cannot send.
- Attempts per day are capped at 4. Each failure email uses its own key (`detrack-failure-<date>-a<attempt>`).

The **10:30 retry** is the same function firing again at 10:30 AM New York. It only does anything if the day is not already **sent**: if the 10 AM report went out, it exits immediately. Failure emails are not delayed: if 10 AM fails, you get the failure email at once, and then the real report at 10:30 if the retry succeeds.

Resend idempotency keys are honored by the `resend` package from version 4.x (checked in 4.8.0); `package.json` allows `^4.0.0`, so a fresh install gets a version that supports it. Keys last 24 hours at Resend, which covers the 30 minute gap.

## Zero deliveries

If Detrack returns no deliveries for the date, the email is **"NO DELIVERIES FOUND, please verify"**, never an all clear. The same applies when Detrack returns jobs but none are in the Newlight group. A real no-delivery day will also produce this email until you decide otherwise.

## The group filter is a safeguard, not authorization

`DETRACK_GROUP_NAME` keeps only jobs whose group matches (not case sensitive), and everything else is dropped in memory and never stored or emailed. It does **not** prove the API key is restricted: the key may still be able to read other clients' jobs, and the filter only decides what this program keeps. Until Detrack confirms the key's scope, treat the key as having wider access than intended. A job with no group value cannot be checked, so it is left out and the report says it is incomplete (never an all clear). Live requests refuse to run unless a group name is set or `DETRACK_SCOPE_CONFIRMED=true`.

## AI reviewer

Off, and it stays off until 14 days of historical driver notes have been reviewed by a person. To do that review without any AI, use a manual **dry run** with `&detail=1` for each past date. It returns what the fixed rules think of every note (`routine`, `concern:<category>` or `ambiguous`) and sends nothing:
`curl -H "x-monitor-token: <token>" "https://newlightbread.netlify.app/.netlify/functions/detrack-monitor?date=2026-12-01&detail=1"`
Only after that review, set `DETRACK_AI_REVIEW_COMPLETE=true` together with `DETRACK_AI_ENABLED=true` and the Anthropic key. Without all three the reviewer cannot run, and ambiguous notes are flagged for a human to read.

## Deployment steps (do not start until approved, and not before Detrack confirms the key's scope)

1. Merge the PR. Nothing runs: no schedule, and the function is disabled.
2. In Netlify, add `DETRACK_API_KEY`, `DETRACK_GROUP_NAME` and `DETRACK_MANUAL_TOKEN`. Keep `DETRACK_LIVE_ENABLED` off.
3. **Dry run first:** set `DETRACK_MONITOR_ENABLED=true` and `DETRACK_LIVE_ENABLED=true`, leave `DETRACK_EMAIL_ENABLED` off. Trigger a manual dry run:
   `curl -H "x-monitor-token: <token>" "https://newlightbread.netlify.app/.netlify/functions/detrack-monitor"` (add `&date=YYYY-MM-DD` for another day).
   It returns the email subject and writes nothing. Check the function log and compare with Detrack.
4. When the numbers match, turn on `DETRACK_EMAIL_ENABLED=true`. A manual run with `?send=1` sends one real email.
5. Add the schedule to `netlify.toml` (this is the step that turns on the daily run and the retry):
   ```
   [functions."detrack-monitor"]
     schedule = "0,30 14,15 * * *"
   ```
   It fires at :00 and :30 of both UTC hours. The code acts only at 10:00 and 10:30 in New York, so daylight saving needs no change. Add `DETRACK_RETRY_ENABLED=true` when you want the 10:30 retry; without it the 10:30 firing does nothing.

To switch everything off again: set `DETRACK_MONITOR_ENABLED` to anything but `true`.

## History

Per day, the record keeps counts, severity counts, whether it needed verification, how many jobs the group filter dropped, and for each exception the job number, customer name, status, severity and reason codes. **No driver notes, addresses or phone numbers are kept** (the stored email is cleared once sent).

## Privacy

Only these Detrack fields are kept: delivery number, recipient name, status, group, driver note, failure reason, proof-of-delivery and arrival times, item rejections. Addresses, phone numbers and everything else are dropped on arrival. If the AI reviewer is on, it receives only the text of undecided notes, the status code, and a throwaway label (n1, n2...). No customer name, order number or address.

## What to check against Detrack's real data before go-live

These points come from Detrack's field documentation and public API listings, and have **not** been tested against live data (no live request has been made):

- List endpoint `GET /dn/jobs?date=YYYY-MM-DD&page=N&limit=100` and a `links.next` field for paging.
- Status codes: `completed`, `completed_partial`, `failed`, `return`, `dispatched`, `info_recv`, `on_hold`.
- Fields: `do_number`, `deliver_to_collect_from`, `note`, `reason`, `pod_at`, `signed_at`, `arrived_at`, `group_name`, `items[].reject_quantity`, `items[].reject_reason`.
- A job that Detrack reports as "completed" with an item rejection is flagged by the rejection rule.
The dry run in step 3 is where any mismatch shows up (for example an unrecognized status, which is flagged rather than ignored).

## Running the tests and the preview

```
npx tsx tests/detrack/run.ts
npx tsx tests/detrack/preview.ts ./preview   # writes preview-exceptions.html, preview-all-clear.html, preview-failure.html
```

## Not built yet

Comparing OMS orders against Detrack jobs (missing jobs, wrong group). The client only reads `dn/jobs` for one date.
