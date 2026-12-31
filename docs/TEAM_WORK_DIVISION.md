# Doc2U — Updated Feature Division & AI-Agent Technical Blueprint (Group 6)

> **Audience:**
> - **Sections 1–5 (Plain-English Feature View):** For teammates (Godfred, Jonathan, Alfred) to align on ownership, design principles, bottlenecks, and deadlines.
> - **Sections 6–11 (AI Coding Agent Technical Spec):** Exact architecture, stack, schemas, API contracts, security invariants, gotchas, and verification commands so any teammate can hand their track directly to an AI coding agent without drifting from the architecture or breaking another teammate's code.

---

## 1. Software Design Principles Behind This Split

- **Single Responsibility (S):** Each teammate and backend module owns one clear clinical domain (Access & Booking, Offline Clinical Records, or Teleconsultation).
- **Open/Closed (O):** Features are extended by swapping adapters (e.g., temporary in-memory store → PostgreSQL + RLS; local fallback queue → encrypted Dexie/SQLCipher outbox) without rewriting UI or business logic.
- **Liskov Substitution (L):** Development mocks (`DevAuthGuard`, in-memory repositories, local outbox) obey the exact same contracts, status codes, and tenant rules as production implementations.
- **Interface Segregation (I):** Modules expose small, focused service interfaces; a module **never** imports or queries another module's database tables directly.
- **Dependency Inversion (D):** `apps/api`, `apps/web`, and `apps/mobile` all depend on shared abstractions in `packages/contracts`, `packages/api-client`, and `packages/sync-core`.
- **Loose Coupling & High Cohesion:** Each person owns complete vertical slices (DB/service + API + Web screen + Android screen) connected only across versioned contracts.
- **Offline-First & Graceful Degradation:** Reads never block on the network; calls degrade predictably (**Video + Audio → Audio-Only → Async Text Chat**).
- **Defense in Depth (Ghana Data Protection Act, 2012 — Act 843):** Session-derived tenancy, PostgreSQL RLS, deny-by-default RBAC + `CareAssignment`, encrypted local stores, redacted logs/push notifications, and append-only audit logs.

---

## 2. Updated Feature Division (3 Independent Parallel Tracks)

### Track 1 — Godfred: Access, Hospital Isolation, Booking & Operations
- **MVP (by Dec 27):** Email/password sign-in (4 roles, 2 seeded hospitals), strict hospital separation (non-disclosing `404`), slot booking/cancellation with double-booking prevention (`409`), patient appointment list, clinician daily queue, audit trail writes, staging deployment.
- **Final (by Jan 2):** Refresh token rotation with reuse detection, MFA for admins/pharmacists, lost-device revocation, reschedule/departments/availability screens, admin audit viewer, basic analytics, rate & body-size limits.
- **Must Prove:** `QA-02` (queue < 5 s & < 100 KB on 3G), `QA-04` (100% cross-hospital denial + audited), `TM-01`–`TM-03`, `TM-08`, `TM-09`.

### Track 2 — Jonathan: Offline Storage, Safe Sync, Clinical Notes & Prescriptions
- **MVP (by Dec 27):** Encrypted Dexie/IndexedDB on Web (PIN unlock), encrypted SQLCipher DB on Android, offline cached appointments on Android, offline-first clinical note drafts on Web, outbox + sync endpoints, `412` stale-edit rejection, persistent sync indicator (*Saved on device · Syncing · Synced · Conflict*).
- **Final (by Jan 2):** Immutable note signing & addenda, side-by-side conflict merge UI, prescriptions (`issue → verify → dispense`), offline note drafts & outbox on Android, auto-lock on inactivity, full local purge on logout, exponential backoff retry with jitter.
- **Must Prove:** `QA-01` (offline reads ≥ 95% in 2 s), **`QA-03` (0 silent overwrites in 50 two-device runs)**, `QA-05` (offline save < 1 s, synced once), `TM-04`–`TM-06`, `TM-10` (sync).

### Track 3 — Alfred: Teleconsultation Calls, Adaptive Quality, Mobile Build & CI
- **MVP (by Dec 27):** GitHub Actions CI *(live on `main`)*, installable Android development build (`.apk` with LiveKit + SQLCipher shared with team), live Web ↔ Android audio & video calls via LiveKit SFU with short-lived room tokens, `/ws` waiting room, manual Audio-Only toggle & clear call states.
- **Final (by Jan 2):** Automatic 3-tier fallback policy with hysteresis, TURN over TLS port 443, reconnection handling, Tier 3 async message fallback (plugged into Jonathan's outbox), LiveKit join/leave webhooks written to audit log.
- **Must Prove:** **`QA-06` (drops to audio-only ≤ 10 s and intelligible audio ≥ 90% at 150 kbps, 5% loss, 300 ms RTT)**, `TM-07` (foreign/expired join tokens rejected), `TM-10` (media).

---

## 3. How Every Former Bottleneck Is Eliminated

| Old Bottleneck | Decoupled Parallel Solution |
|---|---|
| Waiting on repo skeleton & CI | Already live on `main`. |
| Alfred waiting on Jonathan for Android dev build | **Redistributed to Alfred:** Alfred builds & shares the Android `.apk` (already configured with LiveKit + SQLCipher in `apps/mobile/app.json`). |
| Jonathan & Alfred waiting on Godfred for auth & DB | Both build against `DevAuthGuard` + shared seeded UUIDs + clean repository interfaces; swap in Godfred's Drizzle/RLS + real auth on integration day. |
| Jonathan waiting on Alfred for consultation records | `POST /api/v1/consultations` is already live on `main` + shared seeded consultation UUIDs. |
| Alfred waiting on Jonathan for reusable outbox | Alfred codes Tier 3 fallback chat against a shared `OutboxQueue` interface in `packages/sync-core` (with a local test adapter); Jonathan plugs in the encrypted Dexie/SQLCipher adapter. |

---

## 4. Schedule & Safe Cut List

- **Now → Dec 24:** Parallel MVP feature branches, daily small PRs into `main`.
- **Dec 24:** Integration & staging smoke test (full patient visit end-to-end).
- **Dec 25–26:** Holiday / bug-fix buffer only.
- **Dec 27:** **MVP Demo** (must run twice in a row with no fixes).
- **Dec 28 → Jan 2:** Final features → **Feature freeze Saturday night, Jan 2**.
- **Jan 3 → Jan 5:** Formal `QA-01`–`QA-06` and `TM-01`–`TM-10` testing, raw metric logs/graphs, backup demo video.
- **Jan 6:** **Final Submission**.

**Cut order if behind schedule** *(document every cut as a limitation in the final report)*:
1. Analytics charts
2. Reschedule (cancel + rebook instead)
3. Admin UI screens (use seed script)
4. Clinician drafts on Android (keep on Web)

**Never cut:** Hospital isolation (`QA-04`), Audit trail, `QA-03`, or `QA-06`.

---

## 5. Team Git & Review Rules

- `main` always builds and passes CI — **no direct pushes to `main`**.
- Short-lived branches (1–2 days max), named `feat/<topic>`, `fix/<topic>`, or `test/<topic>`.
- Every PR requires **passing CI + 1 same-day review** (**Godfred reviews Jonathan · Jonathan reviews Alfred · Alfred reviews Godfred**).
- Announce any change to `packages/contracts` in group chat before opening the PR.
- **Only Godfred merges database migrations.** Never edit an already-merged migration.
- Secrets live in `.env` (gitignored); keep `.env.example` updated. Synthetic patient data only.

---

# AI CODING AGENT TECHNICAL SPECIFICATION

> **Instructions for AI Agents:** Follow every architectural constraint, contract, file path, and non-negotiable invariant below. Do **not** upgrade pinned major versions, introduce Socket.IO, use Last-Write-Wins for clinical notes, read another NestJS module's DB tables directly, or log clinical content/tokens/passwords.

---

## 6. Repository Layout & Pinned Tech Stack

```text
apps/
  api/                  NestJS 12 modular monolith (REST /api/v1 + plain ws /ws + Drizzle ORM + PG 16)
    src/
      common/           auth-context, guards, tenant tx helper, error filter, audit helper
      db/               Drizzle schema, migrations (Godfred owns merges), seed script
      modules/
        identity/       auth, sessions, refresh rotation, MFA, device revocation
        tenancy/        hospitals, memberships, active-hospital switching, RLS context
        directory/      departments, staff profiles, availability slots
        appointments/   booking (partial unique slot guard), cancel, reschedule, clinician queue
        consultations/  open consultation, LiveKit join tokens, /ws waiting room, messages, webhooks
        prescriptions/  issue -> verify -> dispense workflow
        sync/           POST /sync/operations, GET /sync/changes, idempotency, advisory lock
        audit/          append-only AuditEvent writer & admin query service
        analytics/      basic per-hospital counts
  web/                  React 19 + Vite 8 + vite-plugin-pwa (Workbox) + TanStack Query + Dexie + livekit-client
  mobile/               React Native 0.89 + Expo SDK 58 (expo-dev-client) + expo-sqlite (SQLCipher) + expo-secure-store + @livekit/react-native
packages/
  contracts/            Shared Zod v4 schemas, domain types, WS event schemas, error codes, SEED_IDS
  api-client/           Typed fetch REST client (Idempotency-Key, If-Match, credentials: include)
  sync-core/            UI-free outbox types/interfaces, exponential backoff w/ jitter, AdaptiveTierController
infra/
  docker-compose.yml    Optional local Postgres 16 + LiveKit (local Postgres + livekit-server.exe / LiveKit Cloud also supported)
  livekit.yaml          Local LiveKit SFU config
.github/workflows/ci.yml GitHub Actions CI (pnpm install --frozen-lockfile, build, lint, typecheck, test)
```

### Pinned Tooling & Commands
- **Runtime / Package Manager:** Node.js `>=22` (dev tested on Node 24), `pnpm@12.30.1`, `turbo@2.x`, `typescript@~5.9.3` (kept `<6.1` for `typescript-eslint@8.x` & NestJS decorator metadata).
- **Mandatory Pre-PR Verification Commands (all must pass with 0 errors):**
  ```powershell
  pnpm build
  pnpm lint
  pnpm typecheck
  pnpm test
  ```
- **Module-Boundary Lint Rule (`eslint.config.mjs`):** Files inside `apps/api/src/modules/**` are forbidden from importing `../*/internal/*`, `../*/repositories/*`, or `../*/schema*`. Always import another module's exported `*.service` or `index`.

---

## 7. Shared API, WebSocket & Error Contracts

### Global HTTP Conventions
- **Base path:** `/api/v1`, JSON over HTTPS, UUID v4 identifiers, cursor pagination (`limit <= 50`).
- **Tenant Derivation:** `hospital_id` MUST come exclusively from the authenticated session / verified `Membership` — **NEVER** trust a client-supplied `hospital_id` in query, path, or body.
- **Standard Error Envelope (`apps/api/src/common/http-exception.filter.ts`):**
  ```json
  { "code": "ERROR_CODE", "message": "Human readable message", "request_id": "uuid" }
  ```
  Never leak stack traces, SQL errors, or cross-tenant existence.
- **Required Status Codes & Headers:**
  - Retryable `POST` requests: require `Idempotency-Key` header.
  - Versioned `PATCH` updates: require `If-Match: "<version>"` → return `412 VERSION_CONFLICT` (with `current_version`) if stale, `428 PRECONDITION_REQUIRED` if missing.
  - Business conflicts (double booking, invalid prescription transition): `409` (`SLOT_UNAVAILABLE` or `INVALID_STATE`).
  - Cross-hospital or unauthorized patient record lookup by ID: **non-disclosing `404 NOT_FOUND`** (never `403`).
  - Sync cursor expired: `410 SYNC_RESYNC_REQUIRED`. Oversized batch/payload: `413 PAYLOAD_TOO_LARGE`. Floods: `429 RATE_LIMITED`.

### Complete REST Endpoint Matrix
| Method & Path | Purpose | Owner | Key Errors / Rules |
|---|---|---|---|
| `GET /health` | Liveness check | Shared | Public |
| `POST /auth/login` | Sign in (Argon2id); set web HttpOnly cookie + CSRF or return mobile access/refresh tokens | Godfred | `401`, `429` |
| `POST /auth/refresh` | Rotate refresh token (detect reuse → revoke family) | Godfred | `401` |
| `POST /auth/logout` | Revoke session | Godfred | `204` |
| `POST /me/active-hospital` | Switch active hospital among caller's own memberships | Godfred | `403` |
| `POST /devices/{id}/revoke` | Revoke lost device (blocks future sync & join-tokens) | Godfred | `403`, `404` |
| `GET /departments` | List hospital departments | Godfred | `400` |
| `GET /slots` | List available booking slots | Godfred | `400` |
| `GET /appointments` | Patient's own bookings | Godfred | `403` |
| `POST /appointments` | Book slot (`Idempotency-Key`; partial unique index guard) | Godfred | `409 SLOT_UNAVAILABLE` |
| `PATCH /appointments/{id}` | Cancel or reschedule (`If-Match`) | Godfred | `404`, `409`, `412`, `428` |
| `GET /queue?date=YYYY-MM-DD` | Clinician daily queue (compact payload `< 100 KB`) | Godfred | `403` |
| `POST /admin/staff-invitations` | Onboard staff (ADMIN only, MFA required in Final) | Godfred | `403` |
| `POST /admin/slots` | Publish availability slots | Godfred | `403` |
| `GET /admin/audit` · `/admin/analytics` | Admin audit viewer & basic analytics (Final) | Godfred | `403` |
| `POST /consultations` | Open consultation from appointment (opaque UUID `room_name`) | Alfred | `403`, `404` |
| `POST /consultations/{id}/join-token` | Mint LiveKit room token (`<= 600 s`, 1 room, checks appointment + non-revoked device) | Alfred | `403`, `404` |
| `GET\|POST /consultations/{id}/messages` | List / send Tier 3 async messages (idempotent on `client_message_id`) | Alfred | `403`, `404`, `413` |
| `POST /webhooks/livekit` | Verify LiveKit webhook via `req.rawBody` → record join/leave `AuditEvent` | Alfred | `400`, `401` |
| `GET /notes/{id}` | Fetch current server version for conflict merge view | Jonathan | `404` |
| `PATCH /notes/{id}` | Update `DRAFT` note (`If-Match` required; author-only; signed notes immutable) | Jonathan | `404`, `409`, `412`, `428` |
| `POST /notes/{id}/sign` | Online-only transition `DRAFT -> SIGNED` | Jonathan | `409`, `412` |
| `POST /notes/{id}/addenda` | Online-only append addendum to `SIGNED` note | Jonathan | `404`, `409` |
| `POST /prescriptions` | Clinician issues prescription (online-only) | Jonathan | `403`, `404` |
| `POST /prescriptions/{id}/verify` | Pharmacist verifies prescription (online-only) | Jonathan | `403`, `409` |
| `POST /prescriptions/{id}/dispense` | Pharmacist dispenses verified prescription (online-only) | Jonathan | `403`, `409` |
| `POST /sync/operations` | Submit outbox batch (`<= 50` ops, `<= 256 KB`), idempotent on `operation_id` | Jonathan | `413` |
| `GET /sync/changes?cursor=` | Delta pull after `seq` cursor (enforces RBAC + `CareAssignment`) | Jonathan | `410` |

### Plain WebSocket Contract (`/ws`, `@nestjs/platform-ws` — NOT Socket.IO)
- **Strict Rule:** WebSocket payloads MUST NEVER contain clinical text, note bodies, prescriptions, or PII.
- **Client → Server:** `consultation.subscribe`, `consultation.ready`, `consultation.tier`
- **Server → Client:** `consultation.state`, `consultation.tier`, `message.delivered`, `appointment.updated`, `error`

### Shared Seeded Development UUIDs (Use Across All Tracks Until Live Seed DB)
- `HOSPITAL_A_ID`: `aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa`
- `HOSPITAL_B_ID`: `bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb`
- `CLINICIAN_A_ID`: `11111111-1111-4111-8111-111111111111`
- `PATIENT_A_ID`: `22222222-2222-4222-8222-222222222222`
- `APPOINTMENT_A_ID`: `33333333-3333-4333-8333-333333333333`

---

## 8. Track 1 Agent Spec — Godfred (Database, Auth, RLS, Booking, Audit)

### Data Model (PostgreSQL 16 + Drizzle ORM — All 18 Entities)
Every hospital-owned table MUST include `hospital_id UUID NOT NULL REFERENCES hospitals(id)`:
1. `hospitals` (`id`, `name`, `status`)
2. `departments` (`id`, `hospital_id`, `name`, `active`)
3. `users` (`id`, `email`, `phone`, `password_hash` [Argon2id via `@node-rs/argon2`], `mfa_secret_enc`, `status`)
4. `devices` (`id`, `user_id`, `platform`, `registered_at`, `revoked_at`)
5. `memberships` (`id`, `user_id`, `hospital_id`, `role`, `status`)
6. `patients` (`id`, `hospital_id`, `user_id`, `patient_number` [unique per hospital], `minimal_demographics`)
7. `staff_profiles` (`membership_id` PK/FK, `hospital_id`, `department_id`, `profession`, `registration_no`)
8. `care_assignments` (`id`, `hospital_id`, `patient_id`, `clinician_id`, `source`, `expires_at`)
9. `availability_slots` (`id`, `hospital_id`, `clinician_id`, `department_id`, `start_at`, `end_at`, `status`)
10. `appointments` (`id`, `hospital_id`, `patient_id`, `slot_id`, `status`, `version`) — **MUST have partial unique index on `(slot_id)` where status is active** so concurrent bookings hit Postgres `23505` → return `409 SLOT_UNAVAILABLE`.
11. `consultations` (`id`, `hospital_id`, `appointment_id`, `room_name` [opaque UUID], `mode`, `tier_log`, `status`)
12. `consultation_messages` (`id`, `hospital_id`, `consultation_id`, `sender_id`, `client_message_id` [unique], `body`, `created_at`)
13. `clinical_notes` (`id`, `hospital_id`, `consultation_id`, `author_id`, `status` [`DRAFT`|`SIGNED`], `body`, `version`, `signed_at`)
14. `note_addenda` (`id`, `hospital_id`, `note_id`, `author_id`, `body`, `created_at`)
15. `prescriptions` (`id`, `hospital_id`, `consultation_id`, `prescriber_id`, `items`, `status`, `version`)
16. `audit_events` (`id`, `hospital_id`, `actor_id`, `action`, `resource`, `outcome`, `request_id`, `at`) — **append-only** (no UPDATE/DELETE grants for app role).
17. `sync_operations` (`operation_id` PK, `user_id`, `hospital_id`, `resource_type`, `resource_id`, `result`, `processed_at`)
18. `change_log` (`seq` BIGSERIAL PK, `hospital_id`, `resource_type`, `resource_id`, `op`, `changed_at`)

### Critical Security & RLS Gotchas (Do NOT Miss)
1. **Non-owner DB role + `FORCE ROW LEVEL SECURITY`:** PostgreSQL bypasses RLS for superusers and table owners. Migrations run as `DATABASE_ADMIN_URL`; NestJS runtime connects as a separate non-owner role (`DATABASE_URL`) with `ENABLE` + `FORCE ROW LEVEL SECURITY` on every hospital-owned table.
2. **Parameterized Tenant Transaction Helper (exported for all modules):**
   ```ts
   return db.transaction(async (tx) => {
     await tx.execute(sql`select set_config('app.hospital_id', ${hospitalId}, true)`);
     return work(tx);
   });
   ```
3. **Fail-Closed RLS Policy:** When `current_setting('app.hospital_id', true)` is unset/empty, RLS MUST return **0 rows**. Provide a narrow separate policy on `memberships` scoped by `user_id` strictly for login lookup.
4. **Auth Split (ADR-004):** Web uses `HttpOnly; Secure; SameSite=Lax` cookie + CSRF token; Mobile uses short-lived Bearer JWT + rotating refresh token stored in `expo-secure-store` (reuse of an already-rotated token revokes the entire token family).
5. **Timezones:** Store all timestamps as UTC (`timestamptz`); format UI in `Africa/Accra`.
6. **Same-Transaction Audit & ChangeLog:** Every mutation writes its domain row, `audit_events` row, and (when syncable) `change_log` row inside the **same** tenant transaction.

---

## 9. Track 2 Agent Spec — Jonathan (Encrypted Storage, Outbox, Sync, Notes, Prescriptions)

### Web Offline Storage (`apps/web` — Dexie + Web Crypto)
- Generate a random 256-bit AES-GCM Data Encryption Key (DEK).
- Encrypt sensitive IndexedDB payloads with **AES-256-GCM**, generating a **fresh random 96-bit nonce on every encryption** and passing record metadata (record ID + table) as Additional Authenticated Data (AAD).
- Wrap the DEK with a KEK derived from the user's offline PIN via **PBKDF2-SHA-256 (`>= 600,000` iterations)**; keep the unwrapped DEK in memory **only** while unlocked.
- **Dexie Transaction Gotcha:** Perform all `crypto.subtle.encrypt()` calls **before** opening `db.transaction('rw', ...)`. Awaiting Web Crypto inside an IndexedDB transaction causes it to auto-commit prematurely and throw `TransactionInactiveError`.
- **Service Worker Rule (`apps/web/vite.config.ts`):** Workbox caches **only** versioned static app-shell assets — **never** API responses or tokens.
- **Sync Triggers:** Run sync on app start, `online` event, and `visibilitychange` (do not rely on Background Sync API; treat an actual successful HTTP response — not `navigator.onLine` — as connectivity proof).

### Mobile Offline Storage (`apps/mobile` — `expo-sqlite` SQLCipher + `expo-secure-store`)
- Store the SQLCipher encryption key in `expo-secure-store` (behind biometric/device PIN).
- **Silent-Unencrypted-DB Gotcha:** At startup, execute `PRAGMA cipher_version;` and **refuse to open the database if the result is empty** (prevents silent plaintext writes if SQLCipher was missing from the native build).
- **Transaction Gotcha:** Use `withTransactionAsync` serialized through a single write queue — **never** `withExclusiveTransactionAsync`, which opens a separate connection without the SQLCipher key pragma.
- **Retention & Cleanup:** Cache only the user's own appointments, next 7 days of clinician queue, and approved summaries (max 7-day retention). Lock workspace on inactivity/account switch; **purge all local records & keys on logout (`TM-06`)**. Push notifications carry **zero clinical text (`TM-09`)**.

### Outbox, Optimistic Concurrency & Conflict Resolution (`QA-03`)
- **Zero Last-Write-Wins (ADR-002):** Clinical notes follow `DRAFT (single author) -> SIGNED (immutable) -> ADDENDUM`. Signing, dispensing, and admin actions are **online-only**.
- **Atomic Local Save:** Write the encrypted draft and its outbox record (`operation_id`, `resource_type`, `resource_id`, `base_version`, payload) in **one local transaction**.
- **Coalescing:** Keep at most **one `PENDING` outbox operation per draft** while offline (update it on further edits), and **never mutate an `IN_FLIGHT` operation**.
- **Sync Push (`POST /sync/operations`):** Send batches of `<= 50` operations and `<= 256 KB` using their original `operation_id`s. Server checks RBAC + `CareAssignment`, idempotency (`sync_operations.operation_id`), and `base_version`. On mismatch: reject write, record conflict, return server `current_version`; UI shows side-by-side merge view creating a **new** operation against the latest version.
- **Missed-Changes Race Prevention (PostgreSQL):** Take a **per-hospital PostgreSQL advisory lock** (`pg_advisory_xact_lock(hashtext(hospitalId))`) immediately before inserting into `change_log` so `seq` commits strictly in order and clients never skip an uncommitted lower `seq`.
- **Sync Pull (`GET /sync/changes?cursor=`):** Apply the exact same RBAC and `CareAssignment` authorization checks as direct reads.
- **Visible Indicator:** Always display `Saved on device · Syncing · Synced · Conflict`.

---

## 10. Track 3 Agent Spec — Alfred (LiveKit Calls, Waiting Room, Adaptive Tiers, Mobile Build, CI)

### Backend Teleconsultation (`apps/api/src/modules/consultations/`)
- **Room Tokens (`POST /consultations/{id}/join-token`):** Verify hospital tenancy (non-disclosing `404`), appointment participation (`CareAssignment`/booking), and non-revoked device (`TM-10`). Mint JWT via `livekit-server-sdk` `AccessToken` with `ttl <= 600` seconds, locked to one opaque UUID `room_name`, minimal grants (`roomJoin`, `canPublish`, `canSubscribe`, `canPublishData: false`). Keep `LIVEKIT_API_SECRET` strictly on backend.
- **Waiting Room (`/ws`):** Uses `@nestjs/platform-ws` (`WsAdapter`), NOT Socket.IO. Authenticate connection and enforce room membership before broadcasting `consultation.state` / `consultation.tier`. Zero clinical text in WS messages.
- **LiveKit Webhooks (`POST /webhooks/livekit`):** `NestFactory.create(AppModule, { rawBody: true })` is already enabled in `apps/api/src/main.ts`. Verify signature with `WebhookReceiver(apiKey, apiSecret).receive(rawBody, authHeader)` and write join/leave events to `audit_events`.
- **Tier 3 Fallback Messages (`GET|POST /consultations/{id}/messages`):** Deduplicate by `client_message_id`; broadcast `message.delivered` (metadata only, no body) on `/ws`.

### Clients, Adaptive Tier Policy & Mobile Build (`apps/web`, `apps/mobile`, `packages/sync-core`)
- **Audio-First & Simulcast (ADR-003):** Join with audio enabled first; video uses simulcast (`adaptiveStream: true`, `dynacast: true`), never auto-started on weak links.
- **Automatic Tier Policy (`AdaptiveTierController` in `packages/sync-core`):** Poll WebRTC `getStats()` every **2 s**:
  - **Video → Audio-Only:** `3` consecutive bad samples (`packetLoss >= 4%` OR `RTT >= 250 ms` OR `availableBitrate < 160 kbps`) → drops in ~6 s (beats 10 s `QA-06` target). Threshold lowered from `200` to `160 kbps` to accommodate the ultra-low `h90` simulcast layer (`90–160 kbps`) on weak rural 3G links while still degrading below `160 kbps` (and under the `150 kbps` `QA-06` stress profile).
  - **Audio-Only → Video:** `20 s` of consecutive good samples (unless user enabled manual Audio-Only), then try lowest simulcast layer.
  - **Audio-Only → Tier 3 Async Messages:** `15 s` with no media after reconnecting starts → show explicit banner directing urgent cases to in-person care and queue messages through the shared `OutboxQueue` interface.
- **Android Development Build (`apps/mobile`):**
  - `apps/mobile/app.json` already configures `@livekit/react-native-expo-plugin`, `@config-plugins/react-native-webrtc`, `expo-sqlite` (`useSQLCipher: true`), and `expo-secure-store`.
  - `apps/mobile/index.ts` calls `registerGlobals()` before `registerRootComponent(App)`.
  - Build locally with `pnpm --filter @doc2u/mobile android` (Android Studio SDK + USB-connected phone) to avoid Expo's 15/month free cloud build cap. Rebuild native APK **only** when native packages/plugins change.
- **Networking Gotchas:**
  - Never use `localhost` on a physical phone — set `EXPO_PUBLIC_API_BASE_URL` / `EXPO_PUBLIC_WS_URL` to the PC's LAN IP and pass `--node-ip <PC_LAN_IP>` to `livekit-server.exe`.
  - Browsers allow camera/mic only on `localhost` or HTTPS.
  - Production/staging LiveKit + TURN (TLS port `443`) MUST live on a **separate host** from the API proxy (both want port `443`) with a real domain + trusted TLS certificate (ports TCP `443`, `80`, `7881`; UDP `3478`, `50000–60000`). **LiveKit Cloud** (free tier: 5,000 mins, 50 GB/mo) is the approved fallback (if kept for Final, update ADR-001 & ADR-003).

---

## 11. Verification & Test Matrix (Required Evidence for Final Report)

Every test should be automated in Vitest / Supertest / Playwright where possible, and **raw measurements** (not just pass/fail) must be saved for the final report:

| ID | Scenario / Check | Pass Criterion | Tooling & Owner |
|---|---|---|---|
| `QA-01` | Patient opens synced appointments offline | Readable w/ last-sync time; ≥ 95% reads within 2 s | Playwright / Android timer · **Jonathan** |
| `QA-02` | Clinician opens daily queue on throttled 3G (150 ms RTT, 750 kbps) | First useful content < 5 s; payload < 100 KB | Playwright network throttle · **Godfred** |
| **`QA-03`** | **Same draft edited offline on 2 devices, both reconnect (50 runs)** | **50 version conflicts (`412`), 0 silent overwrites** | **2-browser Playwright script · Jonathan** |
| `QA-04` | Hospital A user requests every Hospital B record type by ID | 100% denied with `404` and audited | Supertest + PG RLS · **Godfred** |
| `QA-05` | Connectivity lost mid-consultation while charting | Saved locally < 1 s, labelled unsynced, synced once | Playwright offline toggle · **Jonathan** |
| **`QA-06`** | **Video call degraded to 150 kbps, 5% loss, 300 ms RTT (4 profiles total)** | **Audio-only ≤ 10 s without drop; intelligible audio ≥ 90%** | **Clumsy (Win) / `tc netem` + WebRTC stats CSV · Alfred** |
| `TM-01`–`TM-03` | Cross-patient `404`, cross-tenant denied, forged `ADMIN` role `403` | 100% enforced | Supertest · **Godfred** |
| `TM-04`–`TM-06` | Repeated `operation_id` applies once, stale `If-Match` → `412`, logout leaves no readable data | 100% enforced | Vitest + Playwright · **Jonathan** |
| `TM-07` | Foreign or expired LiveKit join token rejected | 100% rejected | Vitest / LiveKit · **Alfred** |
| `TM-08`–`TM-09` | Floods/oversized batches → `413`/`429`; logs & push contain no clinical text/tokens | 100% enforced | Supertest + log assertions · **Godfred** |
| `TM-10` | Revoked device can neither sync nor join media room | 100% blocked | Supertest · **Jonathan & Alfred** |
