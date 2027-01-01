# Track 1 evidence: access, hospital isolation, booking and operations

Commit tested: 4c1bfcb on `main`. Run on PostgreSQL with synthetic data: **64 API tests passed, 0 failed**.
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
- QA-02 (queue under 5 s and 100 KB on 3G) has not been measured.
- TM-09 (no clinical data in logs or notifications) has no Track 1 check.
- Staging is configured in `render.yaml` but is not recorded here as deployed or tested.
