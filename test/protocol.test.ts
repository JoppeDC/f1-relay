import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { DISPLAYS, SESSIONS, TRACKS } from '../src/state.js';

// protocol.md is the published client contract; the README restates it for
// GitHub readers. Adding a value to the state machine without documenting it
// ships a state clients cannot handle, so the enums and the prose are pinned
// to each other here. This checks each value is mentioned as code somewhere in
// the file — enough to catch "added a state, forgot the docs", which is the
// failure that actually happens.
const DOCS = {
  'protocol.md': readFileSync('src/public/protocol.md', 'utf8'),
  'README.md': readFileSync('README.md', 'utf8'),
};

describe.each(Object.entries(DOCS))('%s', (_name, doc) => {
  it('documents every display value', () => {
    for (const d of DISPLAYS) expect(doc).toContain(`\`${d}\``);
  });

  it('documents every track value', () => {
    for (const t of TRACKS) expect(doc).toContain(`\`${t}\``);
  });

  it('documents every session value', () => {
    for (const s of SESSIONS) expect(doc).toContain(`\`${s}\``);
  });
});
