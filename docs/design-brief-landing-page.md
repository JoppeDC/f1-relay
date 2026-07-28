# Design brief — F1 Relay public landing page

## What the product is

F1 Relay is a small self-hosted server that connects to Formula 1's live timing
feed and re-broadcasts the bits that matter — track flags, safety car, session
phase — over one simple WebSocket. People point things at it: ESP32 desk lamps
that glow yellow under a yellow flag, stream overlays, dashboards, home
automation.

It currently has a private admin UI on a LAN-only port. This brief is for the
**public** page, served at the root of the public port. It is the first thing
anyone sees when they open the relay's URL.

## Who it's for

1. **Developers and AI coding agents** who want to build a client. They need the
   WebSocket URL and the message format, and they should not have to open the
   GitHub repo to get them.
2. **Anyone who lands on the URL** and wants to know what this is and whether
   it's alive right now.

## What the page must do

Three jobs, in this order of visual priority:

1. **Prove it's alive** — show the current state, updating live.
2. **Give the connection details** — the `wss://…/ws` URL, copyable.
3. **Document the protocol** — enough to implement a client from this page alone.

## Content inventory

### 1. Header
Product name, one-line description, link to the GitHub repo.

### 2. Live state hero — the headline of the page

The core value is `display`, always exactly one of seven values:

| Value | Meaning |
|---|---|
| `RED` | Red flag — session stopped |
| `SC` | Safety car deployed |
| `VSC` | Virtual safety car |
| `YELLOW` | Yellow flag |
| `CLEAR` | Green / all clear, session running |
| `CHEQ` | Chequered flag — race or sprint finished |
| `IDLE` | Nothing happening — no session running |

Below it: session name and type, e.g. `Hungarian Grand Prix · Race`.

**Critical:** `IDLE` is what visitors see the overwhelming majority of the time —
F1 runs roughly 4 hours a fortnight. The IDLE design must look deliberate and
calm, not broken, empty, or like a failed load. Please treat IDLE as the primary
mock, not an afterthought.

Two modifiers can decorate the state, each needing its own visual treatment:

- **`stale`** — the relay lost its link to F1's feed. The value shown is
  last-known, not current. Needs to read as "don't trust this right now."
- **`override`** — an operator triggered a test broadcast. Needs to read as
  "this is a drill, not real."

Also a small indicator for the page's own connection: connecting / live /
reconnecting.

### 3. Connect block
The WebSocket URL with a copy button. Secondary mentions of `GET /state` (poll
fallback) and `/llms.txt` (the machine-readable protocol doc).

### 4. Live raw frame
The actual JSON message as it arrives, monospace, updating in place. This doubles
as documentation — a developer sees the real shape while reading about it:

```json
{"v":1,"display":"SC","track":"SC","session":"live","type":"Race",
 "name":"Hungarian Grand Prix","stale":false,"override":false,
 "ts":"2026-07-26T13:40:00Z"}
```

### 5. Protocol reference
Prose, a field table, value tables, and a copy-pasteable JavaScript snippet.

**This section is generated from a markdown file at runtime.** Please style it
with CSS against plain semantic elements — `h2`, `h3`, `p`, `table`, `th`, `td`,
`pre`, `code`, `ul`, `li`, `a` — rather than hand-authoring markup inside it.
Everything outside this section is yours to structure freely.

## Hard constraints

These are unusual, so worth stating plainly:

- **One self-contained HTML file.** Inline `<style>`, inline `<script>`. No
  framework, no bundler, no build tooling.
- **Zero external requests.** No web fonts, no CDN, no external images, no
  analytics. A strict Content-Security-Policy will block them at runtime, and
  the relay is frequently run on a LAN with no internet access at all. Use the
  system font stack. SVG must be inline or a data URI. Target under ~30 KB total.
- **Docs readable without JavaScript.** The protocol reference is static HTML in
  the source. Only the live-state region needs JS.
- **Mobile-readable.** People will open this on a phone mid-session.
- **Dark theme.** Matches the existing house style. Light mode is optional.
- **No user input anywhere.** No forms, no auth, no settings. Read-only page.

## Existing palette

Inherit or improve — you're free to redo these, but the seven states must be
distinguishable at a glance, and the flag colours should stay recognisable as
real F1 flag semantics.

| Token | Current |
|---|---|
| Background | `#111` |
| Text | `#eee` |
| Muted text | `#aaa` |
| Border | `#2a2a2a` |
| Code accent | `#93c5fd` |
| RED | `#b91c1c` |
| SC / YELLOW | `#b45309` (dark text) |
| VSC | `#92400e` |
| CLEAR | `#15803d` |
| CHEQ | `#eee` (dark text) |
| IDLE | `#222`, text `#666` |

## Accessibility

- State must never be conveyed by colour alone — the text label carries it, keep
  that.
- AA contrast on every state tile, including the light-background YELLOW and
  CHEQ variants which need dark text.

## Tone

Technical, spare, credible. This is infrastructure, not a product launch. No hero
illustration, no feature grid, no social proof, no call-to-action button. The
closest references are a status page crossed with a clean API reference.

## Please mock

- `IDLE` — the default and by far the most-seen state
- `CLEAR` during a live race, with session name populated
- `SC` and `RED` — the high-drama states
- Any state with the `stale` modifier applied
- Mobile width

## Deliverable

A single `.html` file with inline CSS, or HTML plus a CSS block. A static mock is
fine — we'll wire up the live data.

## Out of scope

The admin UI on the private port. It stays as it is.
