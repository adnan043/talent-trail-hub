import {readdirSync, readFileSync} from 'node:fs';

import {describe, expect, it} from 'vitest';

/**
 * SEC-05: a seed file run on a hosted database must never give an account (least of all an admin)
 * to a mailbox someone can read: whoever owns it could ask for a sign-in code and walk in. Every
 * address in prisma/*.sql is at a reserved domain (RFC 2606 / 6761) that receives no mail.
 */
const RESERVED = /(^|\.)(example\.(com|net|org)|example|test|invalid|localhost)$/;

describe('seed files use reserved addresses only', () => {
  const dir = new URL('../prisma/', import.meta.url);
  const files = readdirSync(dir).filter(name => name.endsWith('.sql'));

  it('finds the seed files', () => {
    expect(files).toEqual(expect.arrayContaining(['seed.sql', 'seed-demo.sql']));
  });

  for (const name of files) {
    it(name, () => {
      const text = readFileSync(new URL(name, dir), 'utf8');
      const domains = [...text.matchAll(/[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})/g)].map(m => m[1]!.toLowerCase());
      expect(domains.filter(domain => !RESERVED.test(domain))).toEqual([]);
    });
  }
});
