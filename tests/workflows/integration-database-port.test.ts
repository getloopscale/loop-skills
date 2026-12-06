// The integration database must listen on the port the tests connect to.
//
// On the company forge the runner shares the host's network and ignores a service's `ports:`
// mapping, so the database listens wherever PostgreSQL's own PGPORT says, and 5432 is already
// taken on that host. The sibling services hit exactly this (loop-guardrails, loop-prompt).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const integration = readFileSync(join(process.cwd(), '.github/workflows/integration.yml'), 'utf8');

describe('the integration database port', () => {
  const pgport = /PGPORT:\s*"(\d+)"/u.exec(integration)?.[1];
  const uriPort = /LOOPSKILLS_PG_URI:\s*postgres:\/\/[^@]+@[^:]+:(\d+)\//u.exec(integration)?.[1];

  it('is set on the service itself, away from the host default', () => {
    expect(pgport, 'the pgvector service sets no PGPORT').toBeDefined();
    expect(pgport).not.toBe('5432');
  });

  it('is the one the tests connect to', () => {
    expect(uriPort).toBe(pgport);
  });
});
