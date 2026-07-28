import { describe, expect, it } from 'vitest';
import { RECORD_SEP, extractAlbCookie, parseRecords } from '../src/frames.js';

const SEP = RECORD_SEP;

describe('parseRecords', () => {
  it('ignores the empty handshake response', () => {
    const r = parseRecords(`{}${SEP}`);
    expect(r.events).toEqual([]);
    expect(r.errors).toBe(0);
    expect(r.handshakeError).toBeUndefined();
  });

  it('reports a handshake error', () => {
    const r = parseRecords(`{"error":"unsupported protocol"}${SEP}`);
    expect(r.handshakeError).toBe('unsupported protocol');
  });

  it('parses a type-1 feed invocation (3-element arguments)', () => {
    const raw = `{"type":1,"target":"feed","arguments":["Heartbeat",{"Utc":"2026-07-26T13:07:13.2897525Z","_kf":true},"2026-07-26T13:07:11.308Z"]}${SEP}`;
    const r = parseRecords(raw);
    expect(r.events).toEqual([
      { kind: 'feed', stream: 'Heartbeat', data: { Utc: '2026-07-26T13:07:13.2897525Z', _kf: true } },
    ]);
  });

  it('ignores type-1 invocations that are not feed', () => {
    const r = parseRecords(`{"type":1,"target":"Other","arguments":[1]}${SEP}`);
    expect(r.events).toEqual([]);
  });

  it('parses a type-3 snapshot into a streams map', () => {
    const raw = `{"type":3,"invocationId":"1","result":{"TrackStatus":{"Status":"1","Message":"AllClear","_kf":true},"SessionStatus":{"Status":"Started","Started":"Started","_kf":true}}}${SEP}`;
    const r = parseRecords(raw);
    expect(r.events).toHaveLength(1);
    expect(r.events[0]).toMatchObject({ kind: 'snapshot' });
    const snap = r.events[0] as { kind: 'snapshot'; streams: Record<string, unknown> };
    expect(Object.keys(snap.streams)).toEqual(['TrackStatus', 'SessionStatus']);
  });

  it('flags a type-3 doc whose result is an array as an invocation error', () => {
    const r = parseRecords(`{"type":3,"invocationId":"1","result":[1,2,3]}${SEP}`);
    expect(r.events).toEqual([
      { kind: 'invocation_error', error: 'completion without object result' },
    ]);
  });

  it('surfaces a type-3 error completion (failed Subscribe)', () => {
    const r = parseRecords(`{"type":3,"invocationId":"1","error":"Failed to invoke"}${SEP}`);
    expect(r.events).toEqual([{ kind: 'invocation_error', error: 'Failed to invoke' }]);
  });

  it('flags a type-3 completion with no result at all', () => {
    const r = parseRecords(`{"type":3,"invocationId":"1"}${SEP}`);
    expect(r.events).toEqual([
      { kind: 'invocation_error', error: 'completion without object result' },
    ]);
  });

  it('parses ping and close', () => {
    const r = parseRecords(`{"type":6}${SEP}{"type":7,"error":"bye"}${SEP}`);
    expect(r.events).toEqual([{ kind: 'ping' }, { kind: 'close', error: 'bye' }]);
  });

  it('handles multiple records in one frame and counts malformed segments', () => {
    const raw = `{"type":6}${SEP}not json${SEP}{"type":6}${SEP}`;
    const r = parseRecords(raw);
    expect(r.events).toEqual([{ kind: 'ping' }, { kind: 'ping' }]);
    expect(r.errors).toBe(1);
  });

  it('tolerates null JSON segment', () => {
    const raw = `null${SEP}{"type":6}${SEP}`;
    const r = parseRecords(raw);
    expect(r.events).toEqual([{ kind: 'ping' }]);
    expect(r.errors).toBe(1);
  });

  it('tolerates array JSON segment', () => {
    const raw = `[1,2]${SEP}{"type":6}${SEP}`;
    const r = parseRecords(raw);
    expect(r.events).toEqual([{ kind: 'ping' }]);
    expect(r.errors).toBe(1);
  });

  it('tolerates primitive JSON segment (number)', () => {
    const raw = `42${SEP}{"type":6}${SEP}`;
    const r = parseRecords(raw);
    expect(r.events).toEqual([{ kind: 'ping' }]);
    expect(r.errors).toBe(1);
  });

  it('tolerates string JSON segment and continues parsing', () => {
    const raw = `"string"${SEP}{"type":6}${SEP}{"type":7}${SEP}`;
    const r = parseRecords(raw);
    expect(r.events).toEqual([{ kind: 'ping' }, { kind: 'close' }]);
    expect(r.errors).toBe(1);
  });
});

describe('extractAlbCookie', () => {
  it('prefers AWSALBCORS over AWSALB', () => {
    const cookies = [
      'AWSALB=abc123; Expires=Sun, 02 Aug 2026 13:05:47 GMT; Path=/',
      'AWSALBCORS=xyz789; Path=/; SameSite=None; Secure',
    ];
    expect(extractAlbCookie(cookies)).toBe('AWSALBCORS=xyz789');
  });

  it('falls back to AWSALB', () => {
    expect(extractAlbCookie(['AWSALB=abc123; Path=/'])).toBe('AWSALB=abc123');
  });

  it('returns null when no ALB cookie present', () => {
    expect(extractAlbCookie(['other=1'])).toBeNull();
    expect(extractAlbCookie([])).toBeNull();
  });
});
