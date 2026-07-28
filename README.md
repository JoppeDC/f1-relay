# F1 Relay

Self-hosted relay between the F1 live timing feed (SignalR Core) and anything
that wants live F1 session status: track state, session phase, and a resolved
`display` field, pushed over one simple, versioned WebSocket. The relay absorbs
F1 protocol changes so clients never break.

Originally built for ESP32 F1 lamps (still the reference client), but the
protocol is client-agnostic — dashboards, stream overlays, home-automation
triggers, anything that reacts to what's happening on track.

## Live instance

A public instance runs at **<https://f1-relay.joppe.dev>**. Point a client at it
and you're done — no key, no signup.

```js
const ws = new WebSocket('wss://f1-relay.joppe.dev/ws');
ws.onmessage = (e) => {
  const s = JSON.parse(e.data);
  console.log(s.display, s.session, s.name);   // "SC" "live" "Hungarian Grand Prix"
};
```

Every message is the **complete state** — idempotent, no diffs, nothing to
resync. Reconnect with backoff on close and you're always current.

`display` is the one field most clients need: `RED`, `SC`, `VSC`, `YELLOW`,
`CLEAR`, `CHEQ`, or `IDLE` — track status and session phase already resolved
into a single actionable value, in priority order.

| Endpoint | Purpose |
|----------|---------|
| [`/`](https://f1-relay.joppe.dev/) | Live state, connection details, and the full protocol reference |
| [`/llms.txt`](https://f1-relay.joppe.dev/llms.txt) | The same reference as Markdown, for LLMs and codegen |
| `/ws` | Subscriber WebSocket |
| [`/state`](https://f1-relay.joppe.dev/state) | Current state as JSON (poll fallback) |
| [`/healthz`](https://f1-relay.joppe.dev/healthz) | Liveness probe |

**The protocol reference served at `/` is canonical.** It is the complete client
contract — full field list, versioning rules, reconnect semantics.

## Run your own

```yaml
services:
  f1-relay:
    image: ghcr.io/joppedc/f1-relay:latest
    ports:
      - "8000:8000"   # public feed — safe to expose
      - "8001:8001"   # admin/debug UI — LAN only, never expose
    restart: unless-stopped
```

Or from source: `npm install && npm run dev`.

The relay binds **two ports with different exposure rules**. Port `8000` is the
public feed and is safe to put behind a reverse proxy. Port `8001` serves the
debug UI and the `/override` test endpoint, and its entire access-control model
is *not being reachable* — never forward it or proxy it. As a backstop the admin
listener rejects requests whose `Host` header is not an IP, `localhost`, or a
name in `ADMIN_HOSTS`, and rejects cross-origin browser requests, which blocks
DNS-rebinding attacks from inside the LAN. Don't rely on that instead of the
firewall rule.

For `wss://`, put a reverse proxy in front of `:8000` only. WebSocket support
must be enabled on the proxy.

| Env var | Default | Purpose |
|---------|---------|---------|
| `PORT` | `8000` | Public listener |
| `ADMIN_PORT` | `8001` | Admin listener |
| `ADMIN_HOSTS` | – | Extra hostnames accepted on the admin listener (e.g. `f1.lan`). IPs and `localhost` always work. |
| `MAX_SUBSCRIBERS` | `256` | Cap on concurrent public WS connections |
| `LOG_LEVEL` | `info` | `debug` \| `info` \| `warn` \| `error` |

## Design

`docs/superpowers/specs/2026-07-26-f1-relay-design.md`

## License

MIT
