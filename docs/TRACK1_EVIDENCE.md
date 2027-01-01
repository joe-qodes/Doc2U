# Track 1 evidence: access, hospital isolation, booking and operations

Commit tested: 4c1bfcb on `main`. Run on PostgreSQL with synthetic data: **65 API tests passed, 0 failed**.
CI does not set `TEST_DATABASE_URL`, so the PostgreSQL tests are skipped there; this result comes from a local run.

## What was shown
| Claim | How it is tested (`appointments.db.spec.ts`) |
|---|---|
| Another hospital's patient cannot book or cancel this hospital's records | `404` |
| A patient in the same hospital cannot see, cancel or call on another's appointment | `404`, empty list |
| Two bookings of one slot at once give one winner | `201` and `409` |
| Retrying a booking does not create a second one | same appointment returned |
| A stale cancel is refused | `428` without a version, `412` with a wrong one |
| Roles are enforced | patient gets `403` on the clinician queue |
| Denied actions are logged | audit rows with `DENIED` |
| TM-10: a revoked device is signed out | `401` on its next request |
| TM-08 (in part): flood and body-size limits | `429` and `413` |
| Staff MFA codes are single-use | reused code gets `401` |

Row-level security is enabled and forced on hospital-owned tables, and the API signs in as `doc2u_app`, which cannot bypass it.

## QA-02: measured locally (Chromium, 150 ms latency, 750 kbps, gzip, 49 patients)
| Step | Time | Transferred |
|---|---|---|
| First load of the web app (empty cache) | 3.7 s | 297 KB |
| Sign-in to clinician queue | 0.6 s | 6.2 KB |

The queue data is within 100 KB and 5 s. **The first load of the app is not within 100 KB**, because it downloads the whole web bundle.

## TM-09
`logs.db.spec.ts` checks that a password, session token, note text and message text do not appear in API log output or audit rows. It does not cover web or Android logs, and there are no push notifications.

## Not built or not proven
- No JWT or refresh-token rotation: an opaque 8-hour session token is used.
- No cookie and CSRF sign-in for web.
- MFA is optional for staff, with no recovery or reset.
- No reschedule or Track 1 admin screens.
- Migrations are plain SQL, not Drizzle.
- Revoking a device does not close an open waiting room or video call.
- The rate limit is per API instance.
- TM-08 oversized sync batches are not covered by these Track 1 tests.
- Android screens were type-checked and bundled; record device testing here if done.
- Staging is configured in `render.yaml` but is not recorded here as deployed or tested.
