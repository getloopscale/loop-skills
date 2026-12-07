import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { afterAll, describe, expect, it } from 'vitest';

import { isInvokedAs } from '../../src/entrypoint.js';

// npm and pnpm install a package's binary as a symlink in node_modules/.bin, so the path node
// receives in argv[1] is the link while import.meta.url is the file it resolves to (#203).
describe('isInvokedAs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'loopskills-entry-'));
  const file = join(dir, 'index.js');
  const link = join(dir, 'loopskills');
  writeFileSync(file, '');
  symlinkSync(file, link);
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('is true when node runs the file itself', () => {
    expect(isInvokedAs(pathToFileURL(file).href, file)).toBe(true);
  });

  it('is true when node runs the file through the symlink a package manager installs', () => {
    expect(isInvokedAs(pathToFileURL(file).href, link)).toBe(true);
  });

  it('is false when another script imports the module', () => {
    expect(isInvokedAs(pathToFileURL(file).href, join(dir, 'other.js'))).toBe(false);
  });

  it('is false when node received no script path', () => {
    expect(isInvokedAs(pathToFileURL(file).href, undefined)).toBe(false);
  });
});
