import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

// Packages npm marks as deprecated print a warning on every install of ours (#211). This list
// names the ones we moved off, so they do not come back through a copy-paste or a scaffold.
const DEPRECATED = ['@secretlint/secretlint-rule-preset-recommend'];

const MANIFESTS = ['packages/core', 'packages/api', 'packages/cli', 'packages/mcp', 'packages/sdk'];

describe('package manifests', () => {
  for (const dir of MANIFESTS) {
    it(`${dir} depends on no package npm marks as deprecated`, () => {
      const manifest = JSON.parse(readFileSync(join(process.cwd(), dir, 'package.json'), 'utf8')) as Record<
        string,
        Record<string, string> | undefined
      >;
      const declared = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'].flatMap(
        (field) => Object.keys(manifest[field] ?? {}),
      );
      expect(declared.filter((name) => DEPRECATED.includes(name))).toEqual([]);
    });
  }
});
