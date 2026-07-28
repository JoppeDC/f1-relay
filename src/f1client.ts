import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { RECORD_SEP, extractAlbCookie, parseRecords } from './frames.js';
import { log } from './log.js';

const NEGOTIATE_URL =
  'https://livetiming.formula1.com/signalrcore/negotiate?negotiateVersion=1';
const WS_URL = 'wss://livetiming.formula1.com/signalrcore';
const STREAMS = ['TrackStatus', 'SessionStatus', 'SessionInfo', 'Heartbeat'];

const INACTIVITY_MS = 45_000;
const WATCHDOG_TICK_MS = 5_000;
const BACKOFF_INITIAL_MS = 5_000;
const BACKOFF_MAX_MS = 60_000;
const NEGOTIATE_TIMEOUT_MS = 15_000;
// SignalR keeps sending type-6 pings even when a Subscribe failed, so the
// inactivity watchdog alone cannot detect a dead subscription. Require the
// snapshot (or any feed payload) within this window of the socket opening.
const SNAPSHOT_TIMEOUT_MS = 30_000;

export type F1Status = 'connecting' | 'connected' | 'reconnect_wait' | 'stopped';

export function nextBackoff(current: number): number {
  return Math.min(current * 2, BACKOFF_MAX_MS);
}

export class F1Client extends EventEmitter {
  status: F1Status = 'stopped';
  reconnects = 0;
  parseErrors = 0;
  connectedSince: string | null = null;

  private ws: WebSocket | null = null;
  private backoff = BACKOFF_INITIAL_MS;
  private lastMessageAt = 0;
  private openedAt = 0;
  private gotPayload = false;
  private watchdog: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private stopped = true;

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.backoff = BACKOFF_INITIAL_MS;
    void this.connect();
    this.watchdog = setInterval(() => {
      if (this.status !== 'connected') return;
      const now = Date.now();
      if (now - this.lastMessageAt > INACTIVITY_MS) {
        log.warn('f1: inactivity timeout, reconnecting');
        this.ws?.terminate(); // 'close' handler schedules the reconnect
        return;
      }
      if (!this.gotPayload && now - this.openedAt > SNAPSHOT_TIMEOUT_MS) {
        log.warn('f1: no snapshot after subscribe, reconnecting');
        this.ws?.terminate();
      }
    }, WATCHDOG_TICK_MS);
  }

  stop(): void {
    this.stopped = true;
    if (this.watchdog) clearInterval(this.watchdog);
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.watchdog = null;
    this.reconnectTimer = null;
    // Detach before terminating: the close lands asynchronously, potentially
    // after a subsequent start(), and must not be mistaken for the live socket.
    const ws = this.ws;
    this.ws = null;
    ws?.terminate();
    this.setStatus('stopped');
  }

  private setStatus(s: F1Status): void {
    if (this.status === s) return;
    this.status = s;
    if (s !== 'connected') this.connectedSince = null;
    this.emit('status', s);
  }

  private async connect(): Promise<void> {
    this.setStatus('connecting');
    let token: string;
    let cookie: string | null;
    try {
      const res = await fetch(NEGOTIATE_URL, {
        method: 'POST',
        signal: AbortSignal.timeout(NEGOTIATE_TIMEOUT_MS),
      });
      if (!res.ok) throw new Error(`negotiate HTTP ${res.status}`);
      cookie = extractAlbCookie(res.headers.getSetCookie());
      const body = (await res.json()) as Record<string, unknown>;
      token = String(body.connectionToken ?? body.ConnectionToken ?? '');
      if (!token) throw new Error('negotiate: no connectionToken');
    } catch (err) {
      log.warn(`f1: negotiate failed: ${err}`);
      this.scheduleReconnect();
      return;
    }
    if (this.stopped) return;

    const ws = new WebSocket(`${WS_URL}?id=${encodeURIComponent(token)}`, {
      headers: cookie ? { Cookie: cookie } : {},
      handshakeTimeout: 15_000,
    });
    // Swap first, then terminate whatever we replaced, so the old socket's
    // close handler already sees a different this.ws and no-ops out.
    const superseded = this.ws;
    this.ws = ws;
    superseded?.terminate();

    ws.on('open', () => {
      if (this.stopped || this.ws !== ws) { ws.terminate(); return; }
      log.info('f1: websocket open, handshake + subscribe');
      ws.send(JSON.stringify({ protocol: 'json', version: 1 }) + RECORD_SEP);
      ws.send(
        JSON.stringify({
          type: 1,
          target: 'Subscribe',
          arguments: [STREAMS],
          invocationId: '1',
        }) + RECORD_SEP,
      );
      this.lastMessageAt = Date.now();
      this.openedAt = Date.now();
      this.gotPayload = false;
      this.connectedSince = new Date().toISOString();
      this.setStatus('connected');
    });

    ws.on('message', (data) => {
      // Frames already in flight when this socket was replaced are not the
      // live feed; letting them through would emit duplicate payloads and
      // keep the inactivity watchdog quiet on the wrong connection.
      if (this.ws !== ws) return;
      this.lastMessageAt = Date.now();
      const { events, errors, handshakeError } = parseRecords(data.toString());
      this.parseErrors += errors;
      if (handshakeError) {
        log.warn(`f1: handshake error: ${handshakeError}`);
        ws.terminate();
        return;
      }
      for (const ev of events) {
        switch (ev.kind) {
          case 'ping':
            ws.send(JSON.stringify({ type: 6 }) + RECORD_SEP);
            break;
          case 'close':
            log.warn(`f1: server close: ${ev.error ?? ''}`);
            ws.terminate();
            break;
          case 'invocation_error':
            log.warn(`f1: subscribe failed: ${ev.error}`);
            ws.terminate();
            break;
          case 'feed':
            this.markHealthy();
            this.emit('payload', ev.stream, ev.data);
            break;
          case 'snapshot':
            this.markHealthy();
            for (const [stream, payload] of Object.entries(ev.streams)) {
              this.emit('payload', stream, payload);
            }
            break;
        }
      }
    });

    ws.on('close', () => {
      // A superseded socket (stop() then start(), or a replacement that raced
      // it) must not drive the lifecycle of the one that took its place.
      if (this.ws !== ws) return;
      this.ws = null;
      if (!this.stopped) this.scheduleReconnect();
    });
    ws.on('error', (err) => {
      log.warn(`f1: ws error: ${err.message}`);
    });
  }

  // The subscription is proven live once any payload arrives; only then does
  // the backoff reset. Resetting earlier (e.g. after negotiate) lets a
  // persistent post-negotiate failure retry at the floor interval forever.
  private markHealthy(): void {
    if (this.gotPayload) return;
    this.gotPayload = true;
    this.backoff = BACKOFF_INITIAL_MS;
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    this.reconnects++;
    this.setStatus('reconnect_wait');
    log.info(`f1: reconnecting in ${this.backoff} ms`);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connect();
    }, this.backoff);
    this.backoff = nextBackoff(this.backoff);
  }
}
