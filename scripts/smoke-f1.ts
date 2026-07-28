// Manual smoke test against the real F1 feed: prints payloads for 30 s.
// Run with: npm run smoke
import { F1Client } from '../src/f1client.js';

const f1 = new F1Client();
f1.on('status', (s) => console.log('status:', s));
f1.on('payload', (stream, data) =>
  console.log('payload:', stream, JSON.stringify(data).slice(0, 200)),
);
f1.start();
setTimeout(() => {
  f1.stop();
  process.exit(0);
}, 30_000);
