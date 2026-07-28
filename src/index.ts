import { F1Client } from './f1client.js';
import { log } from './log.js';
import { RelayServer } from './server.js';
import { StateStore } from './state.js';

function envNumber(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

const store = new StateStore();
const f1 = new F1Client();
f1.on('payload', (stream: string, data: unknown) => {
  try {
    store.apply(stream, data);
  } catch (err) {
    log.warn(`state: apply failed for ${stream}: ${err}`);
  }
});

const server = new RelayServer(store, f1, {
  publicPort: envNumber('PORT', 8000),
  adminPort: envNumber('ADMIN_PORT', 8001),
  adminHosts: (process.env.ADMIN_HOSTS ?? '')
    .split(',')
    .map((h) => h.trim())
    .filter(Boolean),
  // Floor of 1: MAX_SUBSCRIBERS=0 is a misconfiguration, not a request to
  // refuse every subscriber, and envNumber's own >= 0 check lets 0 through.
  maxSubscribers: Math.max(1, envNumber('MAX_SUBSCRIBERS', 256)),
});

try {
  await server.listen();
} catch (err) {
  log.error(`listen failed: ${err}`);
  process.exit(1);
}
f1.start();
log.info('f1-relay started');

let shuttingDown = false;
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    if (shuttingDown) {
      log.warn(`${sig} received again, forcing exit`);
      process.exit(1);
    }
    shuttingDown = true;
    log.info(`${sig} received, shutting down`);
    f1.stop();
    server
      .close()
      .then(() => process.exit(0))
      .catch((err) => {
        log.error(`shutdown failed: ${err}`);
        process.exit(1);
      });
  });
}
