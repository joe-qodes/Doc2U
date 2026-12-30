# Doc2U — Offline-First Hospital Telehealth (CPEN 421 Group 6)

Modular-monolith TypeScript monorepo (`pnpm` + `Turborepo`) with a separately deployed LiveKit SFU media plane (ADR-001).

## Workspace Layout

- `apps/api` — NestJS modular monolith (`/api/v1` REST + `/ws` plain WebSocket gateway + LiveKit token/webhook handling)
- `apps/web` — React + Vite installable PWA (`vite-plugin-pwa`, Dexie, LiveKit client)
- `apps/mobile` — React Native + Expo SDK 58 development build (LiveKit WebRTC + `expo-sqlite` SQLCipher + `expo-secure-store`)
- `packages/contracts` — Shared Zod schemas, domain types, WebSocket event schemas, error codes
- `packages/api-client` — Typed REST client with `Idempotency-Key` and `If-Match` support
- `packages/sync-core` — Reusable outbox/backoff primitives and QA-06 adaptive tier state machine
- `infra/` — Local LiveKit config (`livekit.yaml`) and optional `docker-compose.yml`

## Quick Start (Without Docker Desktop)

1. Copy `.env.example` to `.env`:
   ```powershell
   Copy-Item .env.example .env
   ```
2. Install dependencies and build shared packages:
   ```powershell
   pnpm install
   pnpm build
   ```
3. Run LiveKit (choose one):
   - **Local Windows binary:** `.\livekit-server.exe --config infra/livekit.yaml --node-ip <YOUR_LAN_IP>`
   - **LiveKit Cloud:** set `LIVEKIT_URL`, `LIVEKIT_API_KEY`, and `LIVEKIT_API_SECRET` in `.env`
4. Start the API and Web PWA in separate terminals:
   ```powershell
   pnpm dev:api
   pnpm dev:web
   ```
5. Run checks (same as GitHub Actions CI):
   ```powershell
   pnpm lint
   pnpm typecheck
   pnpm test
   ```

## Offline Clinical Notes

- `packages/sync-core` holds the outbox rules and `SyncEngine`. They know nothing about storage or UI, so web, Android and the Tier 3 message fallback can share them.
- `apps/web/src/features/notes` is layered as `NotesPanel` (view), `NotesWorkspace` (state holder), `NoteStore` (Dexie) and `Vault` (AES-256-GCM, PIN-wrapped key).
- `apps/api/src/modules/{notes,sync,change-log}` serve `/notes/{id}`, `/sync/operations` and `/sync/changes`. Storage is in memory behind repository interfaces until the Drizzle schema is merged.

QA-03 and QA-05 run in real browsers against the production build:

```powershell
pnpm build
pnpm --filter @doc2u/web exec playwright install chromium   # once, or set E2E_BROWSER_CHANNEL=msedge
pnpm --filter @doc2u/web test:e2e
```

## Mobile Development Build (Android)

Expo Go cannot load LiveKit WebRTC or SQLCipher. Connect your Android phone via USB debugging and run:

```powershell
pnpm --filter @doc2u/mobile android
```
