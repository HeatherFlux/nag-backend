# nag-backend

Self-hostable NAG service. NAG pesters a person with notifications that arrive faster and faster until a sensor
(a NAG puck) or any integration **proves** they did a thing. This service owns the data, the HTTP API
(`openapi.json`, served at `/openapi.json`), and the escalation engine.

## License

- **Code** (source, firmware, scripts, config) is licensed under the [PolyForm Noncommercial License 1.0.0](LICENSE).
- **Documentation and design files** (READMEs, ARCHITECTURE.md, SUMMARY.md, DECISIONS.md, diagrams, hardware/3D-printable designs) are licensed under [CC BY-NC-SA 4.0](LICENSE-docs).

You may use, study, remix and share this for non-commercial purposes. Commercial use is not permitted: you may not sell it or build a commercial product from it. To ask about anything else, contact the repository owner.

* Node ≥ 24 (uses the built-in `node:sqlite`), TypeScript, Fastify, zod. One SQLite file for storage.
* No SMS is built in. Notifications are pluggable: `push` (Expo → APNs/FCM), `webhook`, or your own – see [docs/CHANNELS.md](docs/CHANNELS.md).

## Run

```bash
pnpm install
cp .env.example .env     # optional; defaults work
pnpm dev                 # http://localhost:8787
pnpm test                # 31 tests: escalation engine + API
pnpm gen:openapi         # regenerate openapi.json (a test fails if it is stale)
```

Docker: `docker compose up --build` (data in the `nag-data` volume).

Try the whole loop without hardware: `../scripts/demo.sh` from the NAG top-level folder (simulated puck).

## API at a glance (all under `/v1`, bearer auth, JSON)

| Area | Endpoints |
| --- | --- |
| accounts | `POST /accounts`, `POST /auth/token`, `GET /account`, `GET/POST/DELETE /api-keys` |
| items | `GET/POST /items`, `GET/PATCH/DELETE /items/{id}` |
| devices | `GET/POST /devices`, `GET/PATCH/DELETE /devices/{id}`, `POST /devices/{id}/token` |
| schedules | `GET/POST /schedules`, `GET/PATCH/DELETE /schedules/{id}` |
| proof | `POST /proof` (anyone), `GET /proof-events`, `POST /device/events` (puck, device token) |
| nag sessions | `GET /nag-sessions`, `GET /nag-sessions/{id}` |
| channels | `GET/POST /channels`, `PATCH/DELETE /channels/{id}`, `POST /channels/{id}/test` |
| events | `GET /events/stream` (SSE), `GET/POST /webhook-subscriptions`, `PATCH/DELETE …/{id}` |

Conventions: lists are `{data:[…]}`; errors are `{error:{code,message,details?}}`; timestamps are ISO-8601 UTC;
secrets (tokens) are shown once. The route table in `src/routes.ts` drives validation, routing **and** the OpenAPI
document, so they cannot drift.

## The escalation engine (`src/engine.ts`)

All state lives in SQLite, so a restart loses nothing. Every tick (default 5 s):

1. **Open** – for each enabled schedule, each due time since the last tick becomes a *nag session* (unique per
   schedule + due time). If proof already exists (see window below) the session is created already resolved.
2. **Judge** – for each open session, the recorded events are re-evaluated. Satisfied → `resolved` immediately
   (the API also re-evaluates after every ingested event, so nagging stops without waiting for a tick).
3. **Nag** – first notification at `due + grace_s`; the gap after notification *n* is
   `max(min_interval_s, initial_interval_s × factor^(n-1))`. After `max_duration_s` the session `expired`.

Per-schedule `escalation`: `grace_s` (300), `initial_interval_s` (600), `factor` (0.7), `min_interval_s` (60), `max_duration_s` (21600).

What counts as proof (per schedule): a third-party `proof` event (`accept_external_proof`), or a device
*lifted → set down* cycle (`require_return`), and, if `min_weight_decrease_g` is set, the set-down weight must be
at least that many grams below the weight when lifted. Events from `due − lead_minutes` onward count.

Edge cases, and what happens:

| Case | Behaviour |
| --- | --- |
| Puck offline | Puck may buffer events and upload them with their own `occurred_at`; `device.offline` event fires after `NAG_OFFLINE_AFTER_S` of silence; nag text switches to "puck is offline" (reason `device_offline`); third-party proof still resolves. |
| Proof arrives late | Within 1 h after expiry events still count; a session that expired < 24 h ago is resolved with `resolution: late_proof`. |
| Lifted, never put back | Lift alone is not proof (when `require_return`); reason `not_returned`, message says to put it back. |
| Same weight, lighter required | Cycle completes but is rejected; reason `weight_unchanged`; a later lighter cycle resolves. |
| Overlapping schedules (same item) | One merged notification per item per tick (`also` lists the others); one proof resolves every session it satisfies. |
| Time zones / DST | Times are local wall-clock in an IANA zone. Spring-forward gap → fires right after the gap; fall-back overlap → first occurrence, once. |
| Restart mid-session | Resumes from the database. Downtime produces at most **one** catch-up notification, never a burst; occurrences that were fully missed while down are recorded as `expired`. |
| Channel failure | Logged in `deliveries`; escalation continues. |

## Auth model

* Account tokens (`nag_…`) from register/login/api-keys, sent as `Authorization: Bearer`. Store only SHA-256 hashes.
* Device tokens (`ndt_…`) are per puck, shown once at creation, rotate with `POST /devices/{id}/token`; they can only call `/v1/device/events`.
* Set `NAG_ALLOW_REGISTRATION=false` after creating your account on a public server. Put TLS in front (Caddy/nginx).

## Known limits

No login rate limiting, no password reset, no email. Webhook/channel URLs are not SSRF-filtered; run on a trusted network or add an egress policy. SSE has no replay.
