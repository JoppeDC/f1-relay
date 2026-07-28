// SignalR Core wire format: JSON documents separated by an ASCII 0x1e record
// separator. One WebSocket frame may carry several documents.
export const RECORD_SEP = '\x1e';

export type F1Event =
  | { kind: 'feed'; stream: string; data: unknown }
  | { kind: 'snapshot'; streams: Record<string, unknown> }
  | { kind: 'ping' }
  | { kind: 'close'; error?: string }
  | { kind: 'invocation_error'; error: string };

export interface ParseResult {
  events: F1Event[];
  errors: number;
  handshakeError?: string;
}

export function parseRecords(raw: string): ParseResult {
  const events: F1Event[] = [];
  let errors = 0;
  let handshakeError: string | undefined;

  for (const segment of raw.split(RECORD_SEP)) {
    if (!segment.trim()) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(segment);
    } catch {
      errors++;
      continue;
    }
    // Guard: JSON.parse can succeed on non-objects (null, arrays, primitives).
    // SignalR Core only sends objects; anything else is malformed.
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      errors++;
      continue;
    }
    const doc = parsed as Record<string, unknown>;
    // Handshake response: "{}" on success, {"error": "..."} on failure.
    if (doc.type === undefined) {
      if (typeof doc.error === 'string') handshakeError = doc.error;
      continue;
    }
    switch (doc.type) {
      case 1: {
        const args = doc.arguments;
        if (doc.target === 'feed' && Array.isArray(args) && args.length >= 2) {
          events.push({ kind: 'feed', stream: String(args[0]), data: args[1] });
        }
        break;
      }
      case 3: {
        // Completion of our single Subscribe invocation. Anything other than
        // an object result means the subscription failed — surface it so the
        // client reconnects instead of sitting "connected" with frozen state.
        if (doc.result !== null && typeof doc.result === 'object' && !Array.isArray(doc.result)) {
          events.push({ kind: 'snapshot', streams: doc.result as Record<string, unknown> });
        } else if (typeof doc.error === 'string') {
          events.push({ kind: 'invocation_error', error: doc.error });
        } else {
          events.push({ kind: 'invocation_error', error: 'completion without object result' });
        }
        break;
      }
      case 6:
        events.push({ kind: 'ping' });
        break;
      case 7:
        events.push({ kind: 'close', error: typeof doc.error === 'string' ? doc.error : undefined });
        break;
      default:
        break;
    }
  }
  return { events, errors, handshakeError };
}

// The AWS ALB sticky-session cookie routes the WebSocket to the same backend
// that minted the connection token.
export function extractAlbCookie(setCookies: string[]): string | null {
  for (const name of ['AWSALBCORS', 'AWSALB']) {
    for (const cookie of setCookies) {
      const match = cookie.match(new RegExp(`(?:^|\\s)${name}=([^;]+)`));
      if (match) return `${name}=${match[1]}`;
    }
  }
  return null;
}
