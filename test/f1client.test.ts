import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { wsInstances, FakeWebSocket } = vi.hoisted(() => {
  const instances: FakeWebSocket[] = [];
  class FakeWebSocket {
    handlers: Record<string, ((...a: unknown[]) => void)[]> = {};
    terminated = false;
    constructor(public url: string) { instances.push(this); }
    on(ev: string, cb: (...a: unknown[]) => void) { (this.handlers[ev] ??= []).push(cb); }
    emit(ev: string, ...a: unknown[]) { (this.handlers[ev] ?? []).forEach((cb) => cb(...a)); }
    send() {}
    terminate() { this.terminated = true; }
  }
  return { wsInstances: instances, FakeWebSocket };
});
vi.mock('ws', () => ({ default: FakeWebSocket }));

import { F1Client, nextBackoff } from '../src/f1client.js';

describe('nextBackoff', () => {
  it('doubles up to the 60 s cap', () => {
    expect(nextBackoff(5_000)).toBe(10_000);
    expect(nextBackoff(10_000)).toBe(20_000);
    expect(nextBackoff(20_000)).toBe(40_000);
    expect(nextBackoff(40_000)).toBe(60_000);
    expect(nextBackoff(60_000)).toBe(60_000);
  });
});

describe('F1Client lifecycle', () => {
  beforeEach(() => {
    wsInstances.length = 0;
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function successfulNegotiate() {
    return {
      ok: true,
      headers: { getSetCookie: () => ['AWSALBCORS=abc; Path=/'] },
      json: async () => ({ connectionToken: 'tok' }),
    };
  }

  it('negotiate failure after stop() does not schedule a reconnect', async () => {
    let resolveFetch!: (v: unknown) => void;
    const fetchMock = vi.fn(() => new Promise((r) => { resolveFetch = r; }));
    vi.stubGlobal('fetch', fetchMock);
    const f1 = new F1Client();
    f1.start();
    expect(f1.status).toBe('connecting');
    f1.stop();
    resolveFetch({ ok: false, status: 503 });
    await new Promise((r) => setTimeout(r, 10));
    expect(f1.status).toBe('stopped');
  });

  it('stop() during an in-flight successful negotiate never constructs a WebSocket', async () => {
    let resolveFetch!: (v: unknown) => void;
    vi.stubGlobal('fetch', vi.fn(() => new Promise((r) => { resolveFetch = r; })));
    const f1 = new F1Client();
    f1.start();
    f1.stop();
    resolveFetch(successfulNegotiate());
    await new Promise((r) => setTimeout(r, 10));
    expect(f1.status).toBe('stopped');
    expect(wsInstances).toHaveLength(0);
  });

  it('stop() between WS construction and open keeps the client stopped', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => successfulNegotiate()));
    const f1 = new F1Client();
    f1.start();
    await new Promise((r) => setTimeout(r, 10));
    expect(wsInstances).toHaveLength(1);
    f1.stop();
    wsInstances[0].emit('open');   // late open after stop
    expect(f1.status).toBe('stopped');
  });

  it('start() is idempotent while running', () => {
    const fetchMock = vi.fn(() => new Promise(() => {}));
    vi.stubGlobal('fetch', fetchMock);
    const f1 = new F1Client();
    f1.start();
    f1.start();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    f1.stop();
    expect(f1.status).toBe('stopped');
  });

  it('a superseded socket does not drive the lifecycle of its replacement', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => successfulNegotiate()));
    const f1 = new F1Client();
    f1.start();
    await new Promise((r) => setTimeout(r, 10));
    wsInstances[0].emit('open');
    expect(f1.status).toBe('connected');

    f1.stop();
    f1.start(); // restart before the terminated socket's close lands
    await new Promise((r) => setTimeout(r, 10));
    expect(wsInstances).toHaveLength(2);

    const reconnectsBefore = f1.reconnects;
    wsInstances[0].emit('close'); // late close from the socket stop() killed
    expect(f1.reconnects).toBe(reconnectsBefore);
    expect(f1.status).not.toBe('reconnect_wait');

    // The replacement is still the live socket and connects normally.
    wsInstances[1].emit('open');
    expect(f1.status).toBe('connected');
    f1.stop();
  });

  it('ignores feed payloads from a superseded socket', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => successfulNegotiate()));
    const f1 = new F1Client();
    const payloads: string[] = [];
    f1.on('payload', (stream: string) => payloads.push(stream));
    f1.start();
    await new Promise((r) => setTimeout(r, 10));
    wsInstances[0].emit('open');

    f1.stop();
    f1.start();
    await new Promise((r) => setTimeout(r, 10));

    wsInstances[0].emit(
      'message',
      '{"type":3,"invocationId":"1","result":{"TrackStatus":{"Status":"1"}}}\x1e',
    );
    expect(payloads).toEqual([]);
    f1.stop();
  });

  it('terminates the socket when the Subscribe invocation fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => successfulNegotiate()));
    const f1 = new F1Client();
    f1.start();
    await new Promise((r) => setTimeout(r, 10));
    expect(wsInstances).toHaveLength(1);
    wsInstances[0].emit('open');
    wsInstances[0].emit('message', '{"type":3,"invocationId":"1","error":"Failed to invoke"}\x1e');
    expect(wsInstances[0].terminated).toBe(true);
    f1.stop();
  });

  it('reconnects when no snapshot arrives within the deadline', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('fetch', vi.fn(async () => successfulNegotiate()));
      const f1 = new F1Client();
      f1.start();
      await vi.advanceTimersByTimeAsync(0); // let negotiate resolve
      expect(wsInstances).toHaveLength(1);
      wsInstances[0].emit('open');
      // Watchdog ticks every 5 s; the deadline check needs a tick past 30 s.
      await vi.advanceTimersByTimeAsync(36_000);
      expect(wsInstances[0].terminated).toBe(true);
      f1.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reconnects after 45 s of feed silence', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('fetch', vi.fn(async () => successfulNegotiate()));
      const f1 = new F1Client();
      f1.start();
      await vi.advanceTimersByTimeAsync(0);
      wsInstances[0].emit('open');
      wsInstances[0].emit(
        'message',
        '{"type":3,"invocationId":"1","result":{"TrackStatus":{"Status":"1"}}}\x1e',
      );
      // Watchdog ticks every 5 s; inactivity (45 s) first exceeded at the 50 s tick.
      await vi.advanceTimersByTimeAsync(44_000);
      expect(wsInstances[0].terminated).toBe(false);
      await vi.advanceTimersByTimeAsync(7_000);
      expect(wsInstances[0].terminated).toBe(true);
      f1.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('backs off exponentially across failed negotiates', async () => {
    vi.useFakeTimers();
    try {
      const fetchMock = vi.fn(async () => ({ ok: false, status: 503 }));
      vi.stubGlobal('fetch', fetchMock);
      const f1 = new F1Client();
      f1.start();
      await vi.advanceTimersByTimeAsync(0);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(5_000); // first retry after 5 s
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(9_999); // second wait is 10 s — not yet
      expect(fetchMock).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchMock).toHaveBeenCalledTimes(3);
      f1.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not reconnect when the snapshot arrived', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('fetch', vi.fn(async () => successfulNegotiate()));
      const f1 = new F1Client();
      f1.start();
      await vi.advanceTimersByTimeAsync(0);
      wsInstances[0].emit('open');
      wsInstances[0].emit(
        'message',
        '{"type":3,"invocationId":"1","result":{"TrackStatus":{"Status":"1"}}}\x1e',
      );
      await vi.advanceTimersByTimeAsync(36_000);
      expect(wsInstances[0].terminated).toBe(false);
      f1.stop();
    } finally {
      vi.useRealTimers();
    }
  });
});
