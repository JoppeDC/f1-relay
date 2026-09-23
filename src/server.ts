import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { isIP } from 'node:net';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import type { F1Client } from './f1client.js';
import { log } from './log.js';
import { renderMarkdown } from './markdown.js';
import { DISPLAYS, type Display, type StateStore } from './state.js';

const PING_INTERVAL_MS = 30_000;
const OVERRIDE_MAX_S = 300;
const OVERRIDE_DEFAULT_S = 30;
const WS_MAX_PAYLOAD = 1024; // clients have nothing to say; cap inbound frames
const DEFAULT_MAX_SUBSCRIBERS = 256;
const PUBLIC_DIR = join(dirname(fileURLToPath(import.meta.url)), 'public');
const DOCS_MARKER = '<!-- protocol-docs -->';

// Both served pages are single self-contained files, so inline style and script
// are permitted — but nothing may be loaded from, or sent to, anywhere else.
// connect-src 'self' covers the same-origin ws:// upgrade under CSP3. The debug
// UI is held to the same policy as the public page: it is the surface that can
// POST /override, so it has more to lose from injected markup, not less.
const PAGE_CSP = [
  "default-src 'none'",
  "connect-src 'self'",
  "style-src 'unsafe-inline'",
  "script-src 'unsafe-inline'",
  "img-src 'self' data:",
  "base-uri 'none'",
  "form-action 'none'",
].join('; ');

export interface RelayServerOptions {
  publicPort: number;
  adminPort: number;
  /** Extra hostnames (e.g. "f1.lan") allowed on the admin listener. */
  adminHosts?: string[];
  maxSubscribers?: number;
}

interface ClientMeta {
  ip: string;
  connectedAt: string;
  kind: 'subscriber' | 'ui';
  missedPongs: number;
}

// Hostname from a Host header or an Origin URL: lowercased, port stripped,
// IPv6 brackets removed. Returns null when unparseable.
export function hostnameOf(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = value.includes('://') ? new URL(value) : new URL(`http://${value}`);
    return url.hostname.replace(/^\[|\]$/g, '');
  } catch {
    return null;
  }
}

export class RelayServer {
  // Public listener: subscriber WS + read-only state. Safe to expose to the internet.
  private readonly publicHttp = createServer((req, res) => this.routePublic(req, res));
  // Admin listener: debug UI + override. Must never be forwarded past the LAN.
  private readonly adminHttp = createServer((req, res) => {
    void this.routeAdmin(req, res);
  });
  private readonly publicWss = new WebSocketServer({
    server: this.publicHttp,
    path: '/ws',
    maxPayload: WS_MAX_PAYLOAD,
  });
  private readonly adminWss = new WebSocketServer({
    server: this.adminHttp,
    path: '/ws',
    maxPayload: WS_MAX_PAYLOAD,
    verifyClient: (info: { req: IncomingMessage }) => this.adminRequestAllowed(info.req),
  });
  private readonly clients = new Map<WebSocket, ClientMeta>();
  private override: { display: Display; timer: NodeJS.Timeout } | null = null;
  private lastStale: boolean;
  private readonly startedAt = Date.now();
  private pinger: NodeJS.Timeout | null = null;
  private readonly adminHtml: Buffer;
  private readonly landingHtml: Buffer;
  private readonly protocolMd: string;
  private readonly landingEtag: string;
  private readonly protocolEtag: string;
  private readonly adminHosts: Set<string>;
  private readonly maxSubscribers: number;

  constructor(
    private readonly store: StateStore,
    private readonly f1: F1Client,
    private readonly opts: RelayServerOptions,
  ) {
    this.adminHtml = readFileSync(join(PUBLIC_DIR, 'admin.html'));
    // protocol.md is the single source of the client contract: rendered into
    // the landing page here, and served verbatim as /llms.txt.
    this.protocolMd = readFileSync(join(PUBLIC_DIR, 'protocol.md'), 'utf8');
    this.landingHtml = Buffer.from(
      readFileSync(join(PUBLIC_DIR, 'landing.html'), 'utf8').replace(
        DOCS_MARKER,
        renderMarkdown(this.protocolMd),
      ),
    );
    // Both are fixed for the process lifetime, so hashing once at startup is
    // all the validator needs to be: it changes exactly when a deploy does.
    this.landingEtag = etagOf(this.landingHtml);
    this.protocolEtag = etagOf(this.protocolMd);
    this.adminHosts = new Set((opts.adminHosts ?? []).map((h) => h.toLowerCase()));
    this.maxSubscribers = opts.maxSubscribers ?? DEFAULT_MAX_SUBSCRIBERS;
    this.publicWss.on('connection', (ws, req) => this.onConnection(ws, req, 'subscriber'));
    this.adminWss.on('connection', (ws, req) => this.onConnection(ws, req, 'ui'));
    this.store.on('change', () => this.broadcast());
    // Subscribers only care about the stale flag, which is connected-vs-not; the
    // intermediate connecting/reconnect_wait flips during an outage would
    // otherwise re-broadcast an identical message every reconnect cycle.
    this.lastStale = this.f1.status !== 'connected';
    this.f1.on('status', () => {
      const stale = this.f1.status !== 'connected';
      if (stale === this.lastStale) return;
      this.lastStale = stale;
      // An active override pins stale to false, so the message is unchanged;
      // clearing the override broadcasts the real value.
      if (!this.override) this.broadcast();
    });
  }

  get boundPublicPort(): number {
    return this.portOf(this.publicHttp, this.opts.publicPort);
  }

  get boundAdminPort(): number {
    return this.portOf(this.adminHttp, this.opts.adminPort);
  }

  private portOf(server: Server, fallback: number): number {
    const addr = server.address();
    return typeof addr === 'object' && addr !== null ? addr.port : fallback;
  }

  message(): Record<string, unknown> {
    const s = this.store.snapshot();
    return {
      v: 1,
      display: this.override?.display ?? s.display,
      track: s.track,
      session: s.session,
      type: s.type,
      name: s.name,
      // An override is the operator vouching for `display`, so it is never
      // stale — otherwise lamps that age out stale state would mask the very
      // test broadcast meant to exercise them outside a live session.
      stale: this.override === null && this.f1.status !== 'connected',
      override: this.override !== null,
      ts: new Date().toISOString(),
    };
  }

  setOverride(display: Display | null, seconds: number): void {
    if (this.override) clearTimeout(this.override.timer);
    this.override =
      display === null
        ? null
        : {
            display,
            timer: setTimeout(() => {
              this.override = null;
              this.broadcast();
            }, seconds * 1000),
          };
    log.info(`override: ${display ?? 'cleared'}${display ? ` for ${seconds}s` : ''}`);
    this.broadcast();
  }

  debugInfo(): Record<string, unknown> {
    return {
      uptimeS: Math.round((Date.now() - this.startedAt) / 1000),
      f1: {
        status: this.f1.status,
        connectedSince: this.f1.connectedSince,
        reconnects: this.f1.reconnects,
        parseErrors: this.f1.parseErrors,
      },
      clients: [...this.clients.values()].map(({ ip, connectedAt, kind }) => ({
        ip,
        connectedAt,
        kind,
      })),
      events: this.store.changes(),
      state: this.message(),
    };
  }

  async listen(): Promise<void> {
    this.pinger = setInterval(() => {
      for (const [ws, meta] of this.clients) {
        if (meta.missedPongs >= 2) {
          log.info(`ws: reaping unresponsive ${meta.kind} ${meta.ip}`);
          ws.terminate();
          this.clients.delete(ws);
          continue;
        }
        meta.missedPongs++;
        ws.ping();
      }
    }, PING_INTERVAL_MS);
    await this.listenOne(this.publicHttp, this.opts.publicPort);
    await this.listenOne(this.adminHttp, this.opts.adminPort);
    log.info(`public on :${this.boundPublicPort}, admin on :${this.boundAdminPort}`);
  }

  async close(): Promise<void> {
    if (this.pinger) clearInterval(this.pinger);
    if (this.override) clearTimeout(this.override.timer);
    for (const ws of this.clients.keys()) ws.terminate();
    this.publicWss.close();
    this.adminWss.close();
    await this.closeOne(this.publicHttp);
    await this.closeOne(this.adminHttp);
  }

  private listenOne(server: Server, port: number): Promise<void> {
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
  }

  private closeOne(server: Server): Promise<void> {
    return new Promise((resolve, reject) => {
      server.close((err) => {
        // A server that never got to listen (e.g. the other port was taken)
        // reports ERR_SERVER_NOT_RUNNING; shutdown should not fail on that.
        if (err && (err as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') reject(err);
        else resolve();
      });
    });
  }

  // Admission for everything on the admin listener. The Host check defeats
  // DNS rebinding (a rebound request carries the attacker's hostname); the
  // Origin check rejects cross-origin browser calls while leaving curl and
  // native clients (no Origin header) untouched. Browser requests must be
  // same-origin: the debug UI is served from this listener, so a legitimate
  // Origin always matches the Host (or a configured admin hostname).
  private adminRequestAllowed(req: IncomingMessage): boolean {
    const host = hostnameOf(req.headers.host);
    if (host === null || !this.hostAllowed(host)) return false;
    if (req.headers.origin !== undefined) {
      const origin = hostnameOf(req.headers.origin);
      if (origin === null) return false;
      // A page loaded from this listener always reports an Origin hostname
      // equal to the Host it was fetched with, so same-origin needs no special
      // case for localhost — allowing one would only widen the surface to any
      // other service running on the box.
      if (origin !== host && !this.adminHosts.has(origin)) return false;
    }
    return true;
  }

  private hostAllowed(hostname: string): boolean {
    return hostname === 'localhost' || isIP(hostname) !== 0 || this.adminHosts.has(hostname);
  }

  private broadcast(): void {
    const data = JSON.stringify(this.message());
    for (const ws of this.clients.keys()) {
      if (ws.readyState === WebSocket.OPEN) ws.send(data);
    }
  }

  private subscriberCount(): number {
    let n = 0;
    for (const meta of this.clients.values()) if (meta.kind === 'subscriber') n++;
    return n;
  }

  private onConnection(ws: WebSocket, req: IncomingMessage, kind: 'subscriber' | 'ui'): void {
    if (kind === 'subscriber' && this.subscriberCount() >= this.maxSubscribers) {
      log.warn(`ws: subscriber limit (${this.maxSubscribers}) reached, rejecting connection`);
      // The receiver keeps reading until the close handshake finishes, so a
      // malformed or oversized frame from the peer still surfaces as 'error'
      // here. Without a listener that would be an uncaught exception, which
      // turns hitting the cap into a remote kill switch.
      ws.on('error', (err) => log.warn(`ws: rejected client: ${err.message}`));
      ws.close(1013, 'server full');
      return;
    }
    const meta: ClientMeta = {
      ip: req.socket.remoteAddress ?? '?',
      connectedAt: new Date().toISOString(),
      kind,
      missedPongs: 0,
    };
    this.clients.set(ws, meta);
    log.info(`ws: ${kind} connected from ${meta.ip} (${this.clients.size} total)`);
    ws.on('pong', () => {
      meta.missedPongs = 0;
    });
    ws.on('close', () => {
      this.clients.delete(ws);
      log.info(`ws: ${kind} ${meta.ip} disconnected (${this.clients.size} total)`);
    });
    ws.on('error', (err) => log.warn(`ws: ${meta.ip}: ${err.message}`));
    ws.send(JSON.stringify(this.message()));
  }

  // Public responses carry a wildcard CORS header so browser apps can consume
  // /state directly. Read-only public data; the admin listener never gets this.
  private routePublic(req: IncomingMessage, res: ServerResponse): void {
    const url = new URL(req.url ?? '/', 'http://x');
    // HEAD is GET without a body; Node drops the payload for us.
    const read = req.method === 'GET' || req.method === 'HEAD';
    if (read && url.pathname === '/') {
      this.static(req, res, this.landingHtml, this.landingEtag, {
        'content-type': 'text/html; charset=utf-8',
        'content-security-policy': PAGE_CSP,
        'referrer-policy': 'no-referrer',
      });
    } else if (read && url.pathname === '/llms.txt') {
      this.static(req, res, this.protocolMd, this.protocolEtag, {
        'content-type': 'text/plain; charset=utf-8',
        'access-control-allow-origin': '*',
      });
    } else if (read && url.pathname === '/state') {
      this.json(res, 200, this.message(), { cors: true });
    } else if (read && url.pathname === '/healthz') {
      this.json(
        res,
        200,
        {
          ok: true,
          f1: this.f1.status,
          uptimeS: Math.round((Date.now() - this.startedAt) / 1000),
        },
        { cors: true },
      );
    } else {
      res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
    }
  }

  private async routeAdmin(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.adminRequestAllowed(req)) {
      this.json(res, 403, { error: 'forbidden' });
      return;
    }
    const url = new URL(req.url ?? '/', 'http://x');
    try {
      if (req.method === 'GET' && url.pathname === '/') {
        res
          .writeHead(200, {
            'content-type': 'text/html; charset=utf-8',
            'content-security-policy': PAGE_CSP,
            'referrer-policy': 'no-referrer',
            'x-content-type-options': 'nosniff',
            'cache-control': 'no-store',
          })
          .end(this.adminHtml);
      } else if (req.method === 'GET' && url.pathname === '/state') {
        this.json(res, 200, this.message());
      } else if (req.method === 'GET' && url.pathname === '/debug') {
        this.json(res, 200, this.debugInfo());
      } else if (req.method === 'POST' && url.pathname === '/override') {
        const contentType = req.headers['content-type'] ?? '';
        if (!contentType.includes('application/json')) {
          this.json(res, 415, { error: 'content-type must be application/json' });
          return;
        }
        const body = await readBody(req);
        const raw = body.display ?? null;
        if (raw !== null && !(DISPLAYS as readonly string[]).includes(String(raw))) {
          this.json(res, 400, { error: 'invalid display' });
          return;
        }
        const parsed = Number(body.seconds);
        const seconds = Math.min(
          Math.max(Number.isFinite(parsed) ? parsed : OVERRIDE_DEFAULT_S, 1),
          OVERRIDE_MAX_S,
        );
        this.setOverride(raw === null ? null : (String(raw) as Display), seconds);
        this.json(res, 200, { ok: true, override: this.override !== null });
      } else {
        res.writeHead(404, { 'content-type': 'text/plain' }).end('not found');
      }
    } catch (err) {
      log.warn(`http: ${err}`);
      if (!res.headersSent) {
        if (err instanceof BodyTooLarge) this.json(res, 413, { error: 'body too large' });
        else this.json(res, 400, { error: 'bad request' });
      }
    }
  }

  // Startup-fixed assets: revalidate every time, but hand back a 304 when the
  // client already has the current build, so the common case costs no body.
  private static(
    req: IncomingMessage,
    res: ServerResponse,
    body: Buffer | string,
    etag: string,
    headers: Record<string, string>,
  ): void {
    const common = {
      etag,
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
    };
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, common).end();
      return;
    }
    res.writeHead(200, { ...headers, ...common }).end(body);
  }

  private json(
    res: ServerResponse,
    code: number,
    body: unknown,
    opts: { cors?: boolean } = {},
  ): void {
    res
      .writeHead(code, {
        'content-type': 'application/json',
        'cache-control': 'no-store',
        'x-content-type-options': 'nosniff',
        ...(opts.cors ? { 'access-control-allow-origin': '*' } : {}),
      })
      .end(JSON.stringify(body));
  }
}

function etagOf(body: Buffer | string): string {
  return `"${createHash('sha256').update(body).digest('base64url').slice(0, 22)}"`;
}

class BodyTooLarge extends Error {
  constructor() {
    super('body too large');
  }
}

async function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    total += (chunk as Buffer).length;
    if (total > 4096) throw new BodyTooLarge();
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString();
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}
