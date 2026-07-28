import { EventEmitter } from 'node:events';

export const DISPLAYS = ['RED', 'SC', 'VSC', 'YELLOW', 'CLEAR', 'CHEQ', 'IDLE'] as const;
export type Display = (typeof DISPLAYS)[number];
export const TRACKS = ['CLEAR', 'YELLOW', 'SC', 'VSC', 'RED'] as const;
export type Track = (typeof TRACKS)[number];
export const SESSIONS = [
  'live',
  'finished',
  'finalised',
  'ended',
  'break',
  'suspended',
  'pre',
] as const;
export type Session = (typeof SESSIONS)[number];

const TRACK_BY_STATUS: Record<string, Track> = {
  '1': 'CLEAR',
  '2': 'YELLOW',
  '4': 'SC',
  '5': 'RED',
  '6': 'VSC',
  '7': 'VSC',
  '8': 'CLEAR',
};

// Keys are messages upper-cased with all non-letters stripped.
const TRACK_BY_MESSAGE: Record<string, Track> = {
  ALLCLEAR: 'CLEAR',
  YELLOW: 'YELLOW',
  DOUBLEYELLOW: 'YELLOW',
  SAFETYCAR: 'SC',
  SCDEPLOYED: 'SC',
  REDFLAG: 'RED',
  VSC: 'VSC',
  VSCDEPLOYED: 'VSC',
  VSCENDING: 'VSC',
};

export function mapTrackStatus(status?: string, message?: string): Track | null {
  if (status !== undefined && Object.hasOwn(TRACK_BY_STATUS, status)) return TRACK_BY_STATUS[status];
  if (message !== undefined) {
    const key = message.toUpperCase().replace(/[^A-Z]/g, '');
    if (Object.hasOwn(TRACK_BY_MESSAGE, key)) return TRACK_BY_MESSAGE[key];
  }
  return null;
}

export function mapSessionStatus(
  status: string | undefined,
  priorStarted: string | null,
  track: Track | null,
): Session | null {
  switch (status) {
    case 'Started':
      return 'live';
    case 'Finished':
      return 'finished';
    case 'Finalised':
      return 'finalised';
    case 'Ends':
      return 'ended';
    case 'Inactive':
      if (priorStarted === 'Finished') return 'break';
      if (priorStarted === 'Started') return track === 'RED' ? 'suspended' : 'live';
      return 'pre';
    default:
      return null;
  }
}

export function sessionLabel(
  type?: string,
  name?: string,
  number?: number,
): { label: string | null; isRaceOrSprint: boolean } {
  const t = (type ?? '').toLowerCase();
  const n = (name ?? '').toLowerCase();
  if (t === 'practice') {
    return { label: `Practice ${number ?? ''}`.trim(), isRaceOrSprint: false };
  }
  if (t === 'qualifying') {
    const sprint = n.includes('sprint');
    return { label: sprint ? 'Sprint Qualifying' : 'Qualifying', isRaceOrSprint: false };
  }
  if (t === 'race') {
    return { label: n.includes('sprint') ? 'Sprint' : 'Race', isRaceOrSprint: true };
  }
  return { label: name ?? null, isRaceOrSprint: false };
}

export function resolveDisplay(
  track: Track | null,
  session: Session | null,
  isRaceOrSprint: boolean,
): Display {
  if ((session === 'live' || session === 'suspended') && track === 'RED') return 'RED';
  if (session === 'live') {
    if (track === 'SC') return 'SC';
    if (track === 'VSC') return 'VSC';
    if (track === 'YELLOW') return 'YELLOW';
    if (track === 'CLEAR') return 'CLEAR';
  }
  if ((session === 'finished' || session === 'finalised') && isRaceOrSprint) return 'CHEQ';
  return 'IDLE';
}

export interface CanonicalState {
  display: Display;
  track: Track | null;
  session: Session | null;
  type: string | null;
  name: string | null;
}

export interface ChangeEntry {
  ts: string;
  field: string;
  from: string | null;
  to: string | null;
}

const CHANGE_LOG_MAX = 200;

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

export class StateStore extends EventEmitter {
  private track: Track | null = null;
  private session: Session | null = null;
  private label: string | null = null;
  private meeting: string | null = null;
  private isRaceOrSprint = false;
  private priorStarted: string | null = null;
  private readonly changeLog: ChangeEntry[] = [];

  snapshot(): CanonicalState {
    return {
      display: resolveDisplay(this.track, this.session, this.isRaceOrSprint),
      track: this.track,
      session: this.session,
      type: this.label,
      name: this.meeting,
    };
  }

  changes(): ChangeEntry[] {
    return [...this.changeLog];
  }

  apply(stream: string, payload: unknown): void {
    if (payload === null || typeof payload !== 'object') return;
    const p = payload as Record<string, any>;
    switch (stream) {
      case 'TrackStatus': {
        this.update('track', this.track, mapTrackStatus(str(p.Status), str(p.Message)), (v) => {
          this.track = v as Track;
        });
        break;
      }
      case 'SessionStatus': {
        const next = mapSessionStatus(str(p.Status), this.priorStarted, this.track);
        if (typeof p.Started === 'string') this.priorStarted = p.Started;
        this.update('session', this.session, next, (v) => {
          this.session = v as Session;
        });
        break;
      }
      case 'SessionInfo': {
        const { label, isRaceOrSprint } = sessionLabel(
          str(p.Type),
          str(p.Name),
          typeof p.Number === 'number' ? p.Number : undefined,
        );
        // Only accept the race/sprint flag alongside a usable label, so a
        // malformed SessionInfo cannot clear the flag while the label sticks.
        if (label !== null) {
          this.isRaceOrSprint = isRaceOrSprint;
        }
        this.update('type', this.label, label, (v) => {
          this.label = v;
        });
        const meeting = typeof p.Meeting?.Name === 'string' ? p.Meeting.Name : null;
        this.update('name', this.meeting, meeting, (v) => {
          this.meeting = v;
        });
        break;
      }
      default:
        break;
    }
  }

  private update(
    field: string,
    from: string | null,
    to: string | null,
    assign: (v: string) => void,
  ): void {
    if (to === null || to === from) return;
    assign(to);
    this.changeLog.push({ ts: new Date().toISOString(), field, from, to });
    if (this.changeLog.length > CHANGE_LOG_MAX) this.changeLog.shift();
    this.emit('change', this.snapshot());
  }
}
