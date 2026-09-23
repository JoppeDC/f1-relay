import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import { request } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import type { F1Client } from '../src/f1client.js';
import { StateStore } from '../src/state.js';
import { RelayServer } from '../src/server.js';

function fakeF1(): F1Client {
  const f1 = new EventEmitter() as unknown as F1Client;
  Object.assign(f1, {
    status: 'connected',
    reconnects: 0,
    parseErrors: 0,
    connectedSince: new Date().toISOString(),
  });
  return f1;
}

function nextMessage(ws: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve) =>
    ws.once('message', (d) => resolve(JSON.parse(d.toString()))),
  );
}

// Node's fetch refuses to override Host/Origin, so gating tests use http.request.
function rawRequest(
  port: number,
  path: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = request(
      { host: '127.0.0.1', port, path, method: opts.method ?? 'GET', headers: opts.headers },
      (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body: data }));
      },
    );
    req.on('error', reject);
    if (opts.body) req.write(opts.body);
    req.end();
  });
}

describe('RelayServer', () => {
  let store: StateStore;
  let server: RelayServer;
  let pub: string;
  let adm: string;

  beforeEach(async () => {
    store = new StateStore();
    server = new RelayServer(store, fakeF1(), { publicPort: 0, adminPort: 0 });
    await server.listen();
    pub = `http://127.0.0.1:${server.boundPublicPort}`;
    adm = `http://127.0.0.1:${server.boundAdminPort}`;
  });

  afterEach(async () => {
    await server.close();
  });

  it('sends full state immediately on public WS connect', async () => {
    const ws = new WebSocket(`${pub.replace('http', 'ws')}/ws`);
    const msg = await nextMessage(ws);
    expect(msg).toMatchObject({ v: 1, display: 'IDLE', stale: false, override: false });
    ws.close();
  });

  it('broadcasts on state change', async () => {
    const ws = new WebSocket(`${pub.replace('http', 'ws')}/ws`);
    await nextMessage(ws); // initial
    const next = nextMessage(ws);
    store.apply('SessionStatus', { Status: 'Started', Started: 'Started' });
    expect((await next).session).toBe('live');
    ws.close();
  });

  it('serves GET /state and /healthz on the public port with CORS', async () => {
    const state = await fetch(`${pub}/state`);
    expect(state.status).toBe(200);
    expect(state.headers.get('access-control-allow-origin')).toBe('*');
    expect(await state.json()).toMatchObject({ v: 1, display: 'IDLE' });
    const health = await fetch(`${pub}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ ok: true, f1: 'connected' });
  });

  it('does not send CORS headers on the admin port', async () => {
    const res = await fetch(`${adm}/state`);
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  it('does not expose admin surfaces on the public port', async () => {
    for (const path of ['/debug', '/nope']) {
      expect((await fetch(`${pub}${path}`)).status).toBe(404);
    }
    const res = await fetch(`${pub}/override`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ display: 'SC' }),
    });
    expect(res.status).toBe(404);
  });

  it('serves the landing page at GET / with protocol.md rendered into it', async () => {
    const res = await fetch(`${pub}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    const body = await res.text();
    // The marker is consumed and replaced by rendered markup, not left in place.
    expect(body).not.toContain('<!-- protocol-docs -->');
    expect(body).toContain('<h2>Message shape</h2>');
    expect(body).toContain('<table>');
  });

  it('serves protocol.md verbatim at GET /llms.txt', async () => {
    const res = await fetch(`${pub}/llms.txt`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/plain');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    expect(await res.text()).toBe(readFileSync('src/public/protocol.md', 'utf8'));
  });

  it('sends a CSP that blocks external loads on the landing page', async () => {
    const res = await fetch(`${pub}/`);
    const csp = res.headers.get('content-security-policy') ?? '';
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("connect-src 'self'");
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('referrer-policy')).toBe('no-referrer');
  });

  // Without this a browser or proxy fills the vacuum with heuristic caching and
  // keeps serving the previous deploy's page.
  it('marks the landing page and llms.txt must-revalidate', async () => {
    for (const path of ['/', '/llms.txt']) {
      const res = await fetch(`${pub}${path}`);
      expect(res.headers.get('cache-control'), path).toBe('no-cache');
    }
  });

  // no-cache only means "revalidate", so it needs a validator to answer with;
  // without one every revalidation re-sends the whole body.
  it('answers a matching If-None-Match with 304 and no body', async () => {
    for (const path of ['/', '/llms.txt']) {
      const first = await fetch(`${pub}${path}`);
      const etag = first.headers.get('etag');
      expect(etag, path).toBeTruthy();

      const second = await fetch(`${pub}${path}`, { headers: { 'if-none-match': etag! } });
      expect(second.status, path).toBe(304);
      expect(await second.text()).toBe('');
    }
  });

  it('gives the landing page and llms.txt distinct ETags', async () => {
    const page = (await fetch(`${pub}/`)).headers.get('etag');
    const docs = (await fetch(`${pub}/llms.txt`)).headers.get('etag');
    expect(page).not.toBe(docs);
  });

  // Proxies, uptime monitors and link previewers probe with HEAD; answering
  // 404 to them while GET works reads as an outage.
  it('answers HEAD like GET on every public route', async () => {
    for (const path of ['/', '/state', '/healthz', '/llms.txt']) {
      const res = await fetch(`${pub}${path}`, { method: 'HEAD' });
      expect(res.status, path).toBe(200);
      expect(await res.text()).toBe('');
    }
  });

  it('documents every field it actually sends', async () => {
    const state = (await (await fetch(`${pub}/state`)).json()) as Record<string, unknown>;
    const md = readFileSync('src/public/protocol.md', 'utf8');
    for (const key of Object.keys(state)) expect(md).toContain(`\`${key}\``);
  });

  it('does not serve the landing page on the admin port', async () => {
    const body = await (await fetch(`${adm}/`)).text();
    expect(body).toContain('Override');
    expect(body).not.toContain('<h2>Message shape</h2>');
  });

  it('serves the debug UI and GET /debug on the admin port', async () => {
    const page = await fetch(`${adm}/`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('F1 Relay');
    const res = await fetch(`${adm}/debug`);
    const body = (await res.json()) as Record<string, any>;
    expect(body.f1.status).toBe('connected');
    expect(Array.isArray(body.clients)).toBe(true);
    expect(Array.isArray(body.events)).toBe(true);
  });

  it('applies and expires an override; seconds:0 clamps to the 1 s floor', async () => {
    const ws = new WebSocket(`${pub.replace('http', 'ws')}/ws`);
    await nextMessage(ws);
    const overridden = nextMessage(ws);
    const res = await fetch(`${adm}/override`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ display: 'SC', seconds: 0 }),
    });
    expect(res.status).toBe(200);
    expect(await overridden).toMatchObject({ display: 'SC', override: true });
    const cleared = await nextMessage(ws); // clamped to 1 s, then the timer clears it
    expect(cleared).toMatchObject({ display: 'IDLE', override: false });
    ws.close();
  }, 10_000);

  it('rejects an invalid override display', async () => {
    const res = await fetch(`${adm}/override`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ display: 'PURPLE' }),
    });
    expect(res.status).toBe(400);
  });

  it('rejects POST /override without content-type header', async () => {
    const res = await fetch(`${adm}/override`, {
      method: 'POST',
      body: JSON.stringify({ display: 'SC' }),
    });
    expect(res.status).toBe(415);
    expect(await res.json()).toMatchObject({ error: 'content-type must be application/json' });
  });

  it('rejects POST /override with body >4KB', async () => {
    const res = await fetch(`${adm}/override`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ data: 'x'.repeat(5000) }),
    });
    expect(res.status).toBe(413);
  });

  it('rejects admin requests with a non-local Host header (DNS rebinding)', async () => {
    const res = await rawRequest(server.boundAdminPort, '/debug', {
      headers: { host: 'evil.example' },
    });
    expect(res.status).toBe(403);
  });

  it('rejects cross-origin browser requests on the admin port', async () => {
    const res = await rawRequest(server.boundAdminPort, '/override', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'http://evil.example',
      },
      body: JSON.stringify({ display: 'SC' }),
    });
    expect(res.status).toBe(403);
  });

  it('rejects admin WS upgrades with a foreign origin, accepts same-origin', async () => {
    const bad = new WebSocket(`${adm.replace('http', 'ws')}/ws`, {
      headers: { origin: 'http://evil.example' },
    });
    await new Promise<void>((resolve) => bad.on('error', () => resolve()));

    const good = new WebSocket(`${adm.replace('http', 'ws')}/ws`, {
      headers: { origin: `http://127.0.0.1:${server.boundAdminPort}` },
    });
    const msg = await nextMessage(good);
    expect(msg).toMatchObject({ v: 1 });
    good.close();
  });

  it('reports stale:false while an override is active, even with F1 down', async () => {
    const f1 = fakeF1();
    (f1 as { status: string }).status = 'reconnect_wait';
    const down = new RelayServer(new StateStore(), f1, { publicPort: 0, adminPort: 0 });
    await down.listen();
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${down.boundPublicPort}/ws`);
      expect(await nextMessage(ws)).toMatchObject({ stale: true, override: false });
      const overridden = nextMessage(ws);
      down.setOverride('YELLOW', 30);
      expect(await overridden).toMatchObject({ display: 'YELLOW', stale: false, override: true });
      const cleared = nextMessage(ws);
      down.setOverride(null, 0);
      expect(await cleared).toMatchObject({ display: 'IDLE', stale: true, override: false });
      ws.close();
    } finally {
      await down.close();
    }
  });

  it('broadcasts only when the stale flag flips, not on every status event', async () => {
    const f1 = fakeF1();
    const damped = new RelayServer(new StateStore(), f1, { publicPort: 0, adminPort: 0 });
    await damped.listen();
    try {
      const ws = new WebSocket(`ws://127.0.0.1:${damped.boundPublicPort}/ws`);
      await nextMessage(ws);
      const seen: Record<string, unknown>[] = [];
      ws.on('message', (d) => seen.push(JSON.parse(d.toString())));

      (f1 as { status: string }).status = 'connecting';
      f1.emit('status', 'connecting'); // stale flips false -> true
      (f1 as { status: string }).status = 'reconnect_wait';
      f1.emit('status', 'reconnect_wait'); // still stale, no broadcast
      (f1 as { status: string }).status = 'connecting';
      f1.emit('status', 'connecting'); // still stale, no broadcast
      (f1 as { status: string }).status = 'connected';
      f1.emit('status', 'connected'); // stale flips true -> false

      await new Promise((r) => setTimeout(r, 100));
      expect(seen.map((m) => m.stale)).toEqual([true, false]);
      ws.close();
    } finally {
      await damped.close();
    }
  });

  it('caps concurrent subscriber connections', async () => {
    const small = new RelayServer(new StateStore(), fakeF1(), {
      publicPort: 0,
      adminPort: 0,
      maxSubscribers: 1,
    });
    await small.listen();
    try {
      const first = new WebSocket(`ws://127.0.0.1:${small.boundPublicPort}/ws`);
      await nextMessage(first);
      const second = new WebSocket(`ws://127.0.0.1:${small.boundPublicPort}/ws`);
      const code = await new Promise<number>((resolve) => second.on('close', (c) => resolve(c)));
      expect(code).toBe(1013);
      first.close();
    } finally {
      await small.close();
    }
  });

  // A rejected socket keeps running the ws receiver until its close handshake
  // finishes, so a client can still push a protocol error into it. With no
  // 'error' listener that is an uncaught exception, which would let anyone who
  // can reach the cap kill the process.
  it('survives a protocol error from a client rejected at the subscriber cap', async () => {
    const small = new RelayServer(new StateStore(), fakeF1(), {
      publicPort: 0,
      adminPort: 0,
      maxSubscribers: 1,
    });
    await small.listen();
    try {
      const url = `ws://127.0.0.1:${small.boundPublicPort}/ws`;
      const first = new WebSocket(url);
      await nextMessage(first);

      const uncaught: Error[] = [];
      const capture = (err: Error) => uncaught.push(err);
      process.on('uncaughtException', capture);
      try {
        const rejected = new WebSocket(url);
        rejected.on('error', () => {});
        await new Promise<void>((resolve) =>
          rejected.on('open', () => {
            rejected.send('x'.repeat(2048)); // exceeds the 1 KB inbound cap
            resolve();
          }),
        );
        await new Promise((r) => setTimeout(r, 100));
      } finally {
        process.off('uncaughtException', capture);
      }
      expect(uncaught.map((e) => e.message)).toEqual([]);

      const res = await fetch(`http://127.0.0.1:${small.boundPublicPort}/healthz`);
      expect(res.status).toBe(200);
      first.close();
    } finally {
      await small.close();
    }
  });
});
