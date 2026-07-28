import { describe, expect, it } from 'vitest';
import {
  mapSessionStatus,
  mapTrackStatus,
  resolveDisplay,
  sessionLabel,
  StateStore,
} from '../src/state.js';

describe('mapTrackStatus', () => {
  it.each([
    ['1', 'CLEAR'],
    ['2', 'YELLOW'],
    ['4', 'SC'],
    ['5', 'RED'],
    ['6', 'VSC'],
    ['7', 'VSC'],
    ['8', 'CLEAR'],
  ] as const)('maps status code %s to %s', (code, expected) => {
    expect(mapTrackStatus(code, undefined)).toBe(expected);
  });

  it.each([
    ['AllClear', 'CLEAR'],
    ['ALLCLEAR', 'CLEAR'],
    ['YELLOW', 'YELLOW'],
    ['DOUBLE YELLOW', 'YELLOW'],
    ['DOUBLEYELLOW', 'YELLOW'],
    ['SAFETY CAR', 'SC'],
    ['SAFETYCAR', 'SC'],
    ['SC DEPLOYED', 'SC'],
    ['RED FLAG', 'RED'],
    ['REDFLAG', 'RED'],
    ['VSC', 'VSC'],
    ['VSC DEPLOYED', 'VSC'],
    ['VSC ENDING', 'VSC'],
  ] as const)('falls back to message %s → %s', (message, expected) => {
    expect(mapTrackStatus(undefined, message)).toBe(expected);
    expect(mapTrackStatus('99', message)).toBe(expected);
  });

  it('returns null when nothing matches', () => {
    expect(mapTrackStatus(undefined, undefined)).toBeNull();
    expect(mapTrackStatus('99', 'MYSTERY')).toBeNull();
  });
});

describe('mapSessionStatus', () => {
  it.each([
    ['Started', 'live'],
    ['Finished', 'finished'],
    ['Finalised', 'finalised'],
    ['Ends', 'ended'],
  ] as const)('maps %s to %s', (raw, expected) => {
    expect(mapSessionStatus(raw, null, null)).toBe(expected);
  });

  it('maps Inactive using prior Started context', () => {
    expect(mapSessionStatus('Inactive', 'Finished', null)).toBe('break');
    expect(mapSessionStatus('Inactive', 'Started', 'CLEAR')).toBe('live');
    expect(mapSessionStatus('Inactive', 'Started', 'RED')).toBe('suspended');
    expect(mapSessionStatus('Inactive', null, null)).toBe('pre');
  });

  it('returns null for unknown status', () => {
    expect(mapSessionStatus('Banana', null, null)).toBeNull();
    expect(mapSessionStatus(undefined, null, null)).toBeNull();
  });
});

describe('sessionLabel', () => {
  it('labels practice with its number', () => {
    expect(sessionLabel('Practice', 'Practice 2', 2)).toEqual({
      label: 'Practice 2',
      isRaceOrSprint: false,
    });
  });

  it('labels qualifying variants', () => {
    expect(sessionLabel('Qualifying', 'Qualifying', 1).label).toBe('Qualifying');
    expect(sessionLabel('Qualifying', 'Sprint Qualifying', 1).label).toBe('Sprint Qualifying');
    expect(sessionLabel('Qualifying', 'Sprint Shootout', 1).label).toBe('Sprint Qualifying');
  });

  it('labels race and sprint (both isRaceOrSprint)', () => {
    expect(sessionLabel('Race', 'Race', 1)).toEqual({ label: 'Race', isRaceOrSprint: true });
    expect(sessionLabel('Race', 'Sprint', 1)).toEqual({ label: 'Sprint', isRaceOrSprint: true });
  });

  it('falls back to the raw name', () => {
    expect(sessionLabel('Other', 'Demo', 1)).toEqual({ label: 'Demo', isRaceOrSprint: false });
    expect(sessionLabel(undefined, undefined, undefined).label).toBeNull();
  });
});

describe('resolveDisplay', () => {
  it('follows the priority order for a live session', () => {
    expect(resolveDisplay('RED', 'live', true)).toBe('RED');
    expect(resolveDisplay('SC', 'live', true)).toBe('SC');
    expect(resolveDisplay('VSC', 'live', true)).toBe('VSC');
    expect(resolveDisplay('YELLOW', 'live', true)).toBe('YELLOW');
    expect(resolveDisplay('CLEAR', 'live', true)).toBe('CLEAR');
  });

  it('shows RED during red-flag suspension', () => {
    expect(resolveDisplay('RED', 'suspended', true)).toBe('RED');
  });

  it('shows CHEQ only for finished race or sprint', () => {
    expect(resolveDisplay('CLEAR', 'finished', true)).toBe('CHEQ');
    expect(resolveDisplay('CLEAR', 'finalised', true)).toBe('CHEQ');
    expect(resolveDisplay('CLEAR', 'finished', false)).toBe('IDLE');
  });

  it('defaults to IDLE', () => {
    expect(resolveDisplay(null, null, false)).toBe('IDLE');
    expect(resolveDisplay('CLEAR', 'pre', false)).toBe('IDLE');
    expect(resolveDisplay('SC', 'break', true)).toBe('IDLE');
    expect(resolveDisplay('CLEAR', 'finalised', false)).toBe('IDLE');
    expect(resolveDisplay('CLEAR', 'suspended', true)).toBe('IDLE');
  });
});

describe('StateStore', () => {
  it('starts as IDLE with null fields', () => {
    const s = new StateStore();
    expect(s.snapshot()).toEqual({
      display: 'IDLE',
      track: null,
      session: null,
      type: null,
      name: null,
    });
  });

  it('reduces a realistic snapshot to live CLEAR', () => {
    const s = new StateStore();
    s.apply('SessionStatus', { Status: 'Started', Started: 'Started', _kf: true });
    s.apply('TrackStatus', { Status: '1', Message: 'AllClear', _kf: true });
    s.apply('SessionInfo', {
      Type: 'Race',
      Name: 'Race',
      Meeting: { Name: 'Hungarian Grand Prix' },
    });
    expect(s.snapshot()).toEqual({
      display: 'CLEAR',
      track: 'CLEAR',
      session: 'live',
      type: 'Race',
      name: 'Hungarian Grand Prix',
    });
  });

  it('emits change with the new snapshot, and suppresses duplicates', () => {
    const s = new StateStore();
    const seen: string[] = [];
    s.on('change', (snap: { display: string }) => seen.push(snap.display));
    s.apply('SessionStatus', { Status: 'Started', Started: 'Started' });
    s.apply('TrackStatus', { Status: '4', Message: 'SAFETY CAR' });
    s.apply('TrackStatus', { Status: '4', Message: 'SAFETY CAR' }); // duplicate
    expect(seen).toEqual(['IDLE', 'SC']); // session change fires first (still IDLE), then SC
    expect(s.changes()).toHaveLength(2);
  });

  it('ignores unknown streams and non-object payloads', () => {
    const s = new StateStore();
    s.apply('Heartbeat', { Utc: 'x' });
    s.apply('TrackStatus', null);
    s.apply('TrackStatus', 'nope');
    expect(s.changes()).toHaveLength(0);
  });

  it('uses prior Started context for Inactive', () => {
    const s = new StateStore();
    s.apply('SessionStatus', { Status: 'Started', Started: 'Started' });
    s.apply('TrackStatus', { Status: '5' });
    s.apply('SessionStatus', { Status: 'Inactive' });
    expect(s.snapshot().session).toBe('suspended');
  });

  it('caps the change log at 200 entries', () => {
    const s = new StateStore();
    s.apply('SessionStatus', { Status: 'Started', Started: 'Started' });
    for (let i = 0; i < 150; i++) {
      s.apply('TrackStatus', { Status: '2' });
      s.apply('TrackStatus', { Status: '1' });
    }
    expect(s.changes()).toHaveLength(200);
  });

  it('survives type-confused payloads without throwing', () => {
    const s = new StateStore();
    s.apply('TrackStatus', { Status: '9', Message: 123 });
    s.apply('SessionInfo', { Type: 42, Name: { x: 1 }, Number: 'nope' });
    s.apply('SessionStatus', { Status: 7 });
    expect(s.snapshot()).toEqual({ display: 'IDLE', track: null, session: null, type: null, name: null });
  });

  it('ignores __proto__ as a track status code', () => {
    const s = new StateStore();
    s.apply('TrackStatus', { Status: '__proto__' });
    expect(s.snapshot().track).toBeNull();
  });
});
