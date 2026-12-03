import {readFileSync} from 'node:fs';

import {describe, expect, it} from 'vitest';

/** OPS-09: the runbooks name every schedule in background.json, and no stale "daily" purge. */
const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');
const schedules = Object.keys((JSON.parse(read('background.json')) as {schedules: Record<string, unknown>}).schedules);

describe('docs match background.json', () => {
  for (const doc of ['docs/GO-LIVE.md', 'docs/HOW-IT-WORKS.md']) {
    it(doc, () => {
      const text = read(doc);
      for (const name of schedules) expect(text, name).toContain(`\`${name}\``);
      expect(text).not.toMatch(/purge[^\n]*daily|daily at 03:30/i);
    });
  }
});
