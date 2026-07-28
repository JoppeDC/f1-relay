# F1 Relay

Self-hosted relay between the F1 live timing feed (SignalR Core) and anything
that wants live F1 session status: track state, session phase, and a resolved
`display` field, pushed over one simple, versioned WebSocket. The relay
absorbs F1 protocol changes so clients never break.

Originally built for ESP32 F1 lamps (still the reference client), but the
protocol is client-agnostic — dashboards, stream overlays, home-automation
triggers, anything that reacts to what's happening on track.

Design: `docs/superpowers/specs/2026-07-26-f1-relay-design.md`

## Two listeners

The relay binds two ports with different exposure rules:

| Port | Purpose | Exposure |
|------|---------|----------|
| `8000` (`PORT`) | Subscriber WebSocket + read-only state | Public — safe to port-forward |
| `8001` (`ADMIN_PORT`) | Debug UI, diagnostics, override | **LAN only — never forward this port** |

The admin listener additionally rejects requests whose `Host` header is not an
IP address, `localhost`, or a hostname listed in `ADMIN_HOSTS`, and rejects
cross-origin browser requests. This blocks DNS-rebinding attacks from reaching
the admin surface even from inside the LAN.

## Endpoints

Public (`:8000`) — responses include `Access-Control-Allow-Origin: *`, so
browser apps can use them directly:

| Endpoint | Purpose |
|----------|---------|
| `GET /` | Landing page: live state, connection details, protocol reference. |
| `GET /ws` | Subscriber WebSocket. Full state on connect, broadcast on change. |
| `GET /state` | Current state as JSON (poll fallback). |
| `GET /healthz` | Liveness probe: `{ok, f1, uptimeS}`. Always 200 while the process runs. |
| `GET /llms.txt` | The protocol reference as Markdown, for LLMs and codegen. |

Admin (`:8001`):

| Endpoint | Purpose |
|----------|---------|
| `GET /` | Debug UI (status, connected clients, change log, override buttons). |
| `GET /debug` | Relay diagnostics (F1 link, clients, change log). |
| `GET /state` | Same as public `/state`. |
| `POST /override` | `{"display":"SC","seconds":30}` — test broadcast to **all** connected clients. `{"display":null}` clears. Requires `Content-Type: application/json`; bodies over 4 KB are rejected with 413. |

## Feed protocol (v1)

Canonical reference: `src/public/protocol.md`, served live at `/` and
`/llms.txt`. Summary below.

Every message is the complete state — idempotent, no diffs, no client-side
bookkeeping:

    {"v":1,"display":"SC","track":"SC","session":"live","type":"Race",
     "name":"Hungarian Grand Prix","stale":false,"override":false,
     "ts":"2026-07-26T13:40:00Z"}

| Field | Meaning |
|-------|---------|
| `display` | `RED` \| `SC` \| `VSC` \| `YELLOW` \| `CLEAR` \| `CHEQ` \| `IDLE` — track status and session phase resolved into one actionable value, in priority order. If your client shows a single state, use this field alone. |
| `track` | Raw track status: `CLEAR`, `YELLOW`, `SC`, `VSC`, `RED`, or `null`. |
| `session` | Session phase: `live`, `suspended`, `finished`, `finalised`, `ended`, `break`, `pre`, or `null`. |
| `type`, `name` | Session label ("Race", "Sprint Qualifying", …) and meeting name. |
| `stale` | `true` while the F1 link is down; state is last-known. |
| `override` | `true` while a test override is active. |
| `ts` | Message timestamp (ISO 8601). |
| `v` | Protocol version; increments only on breaking changes. |

Clients must ignore unknown fields.

### Building on it

    const ws = new WebSocket('ws://relay.example:8000/ws');
    ws.onmessage = (e) => {
      const s = JSON.parse(e.data);
      console.log(s.display, s.session, s.name);
    };

Or poll: `curl http://relay.example:8000/state`. Reconnect with backoff on
close; every message is full state, so there is nothing to resync.

## Run

    docker compose up -d          # or: npm install && npm run dev

Debug UI: http://localhost:8001/

## Deploy

CI builds and pushes an image to GHCR on every push to `main`:

    docker pull ghcr.io/joppedc/f1-relay:latest

On Proxmox, run the image in an LXC (PVE ≥ 8.2 can create containers from OCI
images directly, or run Docker inside the LXC). The container gets a LAN IP;
forward only port 8000 on your router. Port 8001 stays reachable from the LAN
only — that is the entire access-control model for the admin surface, so
double-check the forward rule.

For TLS (`wss://`) or rate limiting on the public port, put a reverse proxy
(Caddy, nginx) in front of `:8000` only.

## Config

| Env var | Default | Purpose |
|---------|---------|---------|
| `PORT` | `8000` | Public listener (subscriber WS, `/state`, `/healthz`). |
| `ADMIN_PORT` | `8001` | Admin listener (debug UI, `/debug`, `/override`). |
| `ADMIN_HOSTS` | – | Comma-separated extra hostnames accepted on the admin listener (e.g. `f1.lan`). IPs and `localhost` are always accepted. |
| `MAX_SUBSCRIBERS` | `256` | Cap on concurrent public WS connections. Clamped to a minimum of 1. |
| `LOG_LEVEL` | `info` | `debug` \| `info` \| `warn` \| `error`. |
