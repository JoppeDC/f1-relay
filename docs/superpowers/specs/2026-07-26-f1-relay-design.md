# F1 Relay — Design

**Date:** 2026-07-26
**Status:** Approved

## Context

The ESP32 F1 lamps connected directly to the F1 Live Timing SignalR feed. On 2026-07-26 (mid-race), F1 auth-gated the legacy SignalR 1.5 endpoint (`/signalr/negotiate` now returns HTTP 401), bricking the lamps until firmware could be re-flashed over USB — the lamps have no OTA. The firmware was ported to the still-open SignalR Core endpoint (`/signalrcore`) the same day, but the incident showed the real problem: F1 protocol changes require re-flashing every lamp.

The relay inverts that: one self-hosted service speaks F1's dialect and exposes a boring, stable protocol to the lamps. Future F1 changes become a server deploy.

## Goals

- Lamps never need re-flashing for F1-side protocol changes.
- Lamp client becomes drastically simpler: one WS connection, one JSON shape.
- Small debug web UI for status, connected lamps, and end-to-end lamp testing.
- Single Docker container, runs on the home server or a droplet unchanged.

## Non-goals (v1)

- Race recording / replay (future extension; design must not block it).
- Community/multi-tenant exposure, auth, rate limiting (future: shared-token query param behind a reverse proxy).
- TLS termination (reverse proxy's job when exposed).
- Lamp OTA (separate firmware concern).

## Architecture

One Node/TypeScript process, three modules with hard boundaries:

```
F1 livetiming ──SignalR Core──▶ f1-client ──raw payloads──▶ state ──changes──▶ lamp-server ──WS──▶ lamps + debug UI
```

### Module: `f1-client`

Maintains the upstream connection. Knows nothing about lamps.

- `POST https://livetiming.formula1.com/signalrcore/negotiate?negotiateVersion=1` → `connectionToken`; extract `AWSALBCORS` (fallback `AWSALB`) cookie from `Set-Cookie`.
- WS connect `wss://livetiming.formula1.com/signalrcore?id=<token>` with `Cookie` header.
- Send handshake `{"protocol":"json","version":1}` + `0x1e`; then Subscribe:
  `{"type":1,"target":"Subscribe","arguments":[["TrackStatus","SessionStatus","SessionInfo","Heartbeat"]],"invocationId":"1"}` + `0x1e`.
- Incoming frames: `0x1e`-separated JSON documents.
  - `type 1`, `target "feed"` → `arguments[0]` = stream, `arguments[1]` = payload → emit.
  - `type 3` → `result` map of stream → payload (initial snapshot) → emit each.
  - `type 6` → reply `{"type":6}` + `0x1e` (mandatory; server drops silent clients).
  - `type 7` → server close → reconnect.
- Watchdog: no message of any kind for 45 s → tear down and reconnect.
- Reconnect: exponential backoff 5 s → 10 s → 20 s → 40 s → 60 s cap; reset on successful negotiate.
- Malformed frames: log, increment a counter (visible in UI), continue. Never crash.

### Module: `state`

Pure reduction of stream payloads to one canonical state object. All F1 interpretation lives here — this is the module that changes when F1 changes.

Track status mapping (`TrackStatus.Status`, fallback `TrackStatus.Message`):

| Status | Track state |
|--------|-------------|
| "1", "8" | CLEAR |
| "2" | YELLOW |
| "4" | SC |
| "5" | RED |
| "6", "7" | VSC |

Message fallbacks (case/space-insensitive): ALLCLEAR→CLEAR; YELLOW, DOUBLEYELLOW→YELLOW; SAFETYCAR, SC DEPLOYED→SC; REDFLAG→RED; VSC, VSC DEPLOYED, VSC ENDING→VSC.

Session status mapping (`SessionStatus.Status`, with prior-state context):

| Raw | Derived |
|-----|---------|
| "Started" | live |
| "Finished" | finished |
| "Finalised" | finalised |
| "Ends" | ended |
| "Inactive", prior Started="Finished" | break |
| "Inactive", prior Started="Started", track ≠ RED | live |
| "Inactive", prior Started="Started", track = RED | suspended |
| "Inactive", no prior | pre |

Session type label (`SessionInfo.Type` / `.Name`): Practice → "Practice {Number}"; Qualifying → "Sprint Qualifying" if name contains sprint, else "Qualifying"; Race → "Sprint" if name contains sprint, else "Race". `is_race_or_sprint` = Type == "Race".

Display resolution (priority order, replaces the lamp's `resolveDisplayFlag`):

```
session live/suspended and track RED    → RED
session live and track SC               → SC
session live and track VSC              → VSC
session live and track YELLOW           → YELLOW
session live and track CLEAR            → CLEAR
session finished/finalised and race_or_sprint → CHEQ
otherwise                               → IDLE
```

Also keeps a ring buffer of the last 200 state changes `{ts, field, from, to}` for the UI. Ignore `_kf` keys and exact-duplicate payloads.

### Module: `lamp-server`

HTTP + WS on one port (env `PORT`, default 8000).

- `GET /ws` (WebSocket): on connect, immediately send full current state; on any state change, broadcast to all clients; server pings every 30 s and closes sockets that miss 2 pongs.
- `GET /state`: current state as JSON (curl debugging; future poll fallback).
- `GET /`: debug UI (single self-contained static page).
- `POST /override {"display":"SC","seconds":30}`: broadcast an override display to all lamps for N seconds (max 300), then re-broadcast real state. For end-to-end lamp testing. Unauthenticated in v1 (LAN deployment); must be gated before any public exposure.

## Lamp protocol

Versioned, idempotent, every message is the full state. No diffs, no client-side dispatch table.

```json
{
  "v": 1,
  "display": "SC",
  "track": "SC",
  "session": "live",
  "type": "Race",
  "name": "Hungarian Grand Prix",
  "stale": false,
  "override": false,
  "ts": "2026-07-26T13:40:00Z"
}
```

- `display`: RED | SC | VSC | YELLOW | CLEAR | CHEQ | IDLE — the only field the lamp acts on.
- `track`, `session`, `type`, `name`: informational (lamp web UI display).
- `stale`: true when the F1 link is down; state is last-known. Lamps ignore it in v1 (keep showing last state — matches current behavior).
- `override`: true while a test override is active.
- Unknown fields must be ignored by clients; `v` increments only on breaking changes.

## Debug web UI

One static page served from the process, no build step, live-updating over the same `/ws` (the UI is a reference client):

- F1 connection status (state, uptime, reconnect count, parse-error count).
- Current canonical state + raw last payload per stream.
- Connected lamp count with remote IPs and connect times.
- State-change log tail (the ring buffer).
- Override buttons per display value (30 s), with active-override indicator. Caveat by design: overrides hit every connected lamp.

## Lamp firmware changes (esp32_client)

- Replace `signalr_client.{h,cpp}` with a smaller `relay_client.{h,cpp}`: same `links2004/WebSockets` lib, connect to `ws://<relay>/ws`, parse the one JSON shape, feed `display` into the existing delay queue (`f1State.queueFlag`). The TV-sync delay stays lamp-side (per-lamp config).
- Relay host + port become NVS config, editable in the lamp's web UI, with compile-time defaults.
- Remove F1 parsing (`parseTrackStatus`, `parseSessionStatus`, display resolution) from firmware.
- No compiled-in direct-F1 fallback: flash is ~92–94% full; the old client remains in git history if ever needed.

## Deployment

- Multi-stage Dockerfile (node:22-alpine), `docker-compose.yml` example.
- Config via env: `PORT`, `LOG_LEVEL`. No config files.
- Runs identically on home server or droplet. Exposure later = reverse proxy + TLS + shared-token query param (`/ws?token=…`), out of scope for v1.

## Error handling

- F1 upstream down: keep serving last-known state with `stale:true`; reconnect with backoff forever.
- Lamp socket errors: reap via ping/pong; lamps reconnect with their existing backoff.
- Malformed F1 frames: log + count + continue; counter surfaces in UI.
- Process supervision: `restart: unless-stopped` in compose; the process itself is allowed to crash on truly unexpected errors (supervisor restarts it, lamps resync on reconnect since every message is full state).

## Testing

- Unit tests on `state`: every mapping-table row, session-status transitions with prior-state context, display priority order, duplicate suppression.
- Integration test on `f1-client` frame parsing using raw frames captured from the live feed on 2026-07-26 (handshake `{}`, type 3 snapshot, type 1 feeds, type 6 ping).
- Manual acceptance: point a lamp (ESP32-C3) at the relay during a live session; verify override buttons end-to-end.

## Future extensions (explicitly deferred)

- Recording (timestamped JSONL of raw subscribed streams) + replay mode.
- Auth for public exposure; per-lamp identity.
- MQTT bridge if the community-endpoint scenario materializes.

## Amendment — 2026-07-28: public hosting

The deployment target changed from LAN-only to publicly hosted (community
lamps subscribe over the internet), which supersedes parts of the v1 design:

- **Listener split.** The single HTTP port is now two: a public listener
  (`PORT`, default 8000) serving only `/ws`, `/state`, and `/healthz`, and an
  admin listener (`ADMIN_PORT`, default 8001) serving the debug UI, `/debug`,
  and `/override`. Only the public port is ever port-forwarded; the admin
  surface is protected by network topology, not credentials. The admin
  listener additionally validates `Host` (must be an IP literal, `localhost`,
  or an `ADMIN_HOSTS` entry — defeats DNS rebinding) and rejects cross-origin
  browser requests and WS upgrades.
- **General-purpose feed.** The public surface is a client-agnostic live
  status feed, not lamp-specific: subscribers are called subscribers
  (`MAX_SUBSCRIBERS` env, `kind: "subscriber"` in `/debug`), and public
  responses carry `Access-Control-Allow-Origin: *` so browser apps can consume
  `/state` directly. The ESP32 lamp remains the reference client.
- **Public hardening.** Public WS connections are capped
  (`MAX_SUBSCRIBERS`, default 256) and inbound WS frames are limited to 1 KiB.
- **Reconnect hardening.** The negotiate request now has a 15 s timeout. The
  backoff resets on the first received payload rather than after negotiate, so
  a persistent post-negotiate failure backs off properly. A failed Subscribe
  (type-3 error completion) triggers reconnect, and a watchdog deadline
  reconnects if no snapshot arrives within 30 s of the socket opening —
  previously both cases left the relay looking connected with frozen state.
- **CI/CD.** GitHub Actions runs build + tests on every push/PR and publishes
  the image to GHCR on `main`; deployment is pulling that image into a
  Proxmox LXC.
- **Known caveat (unchanged).** `/override` still broadcasts to every
  connected lamp, including community lamps. Acceptable while overrides are a
  personal testing tool; revisit with per-lamp identity if that changes.
