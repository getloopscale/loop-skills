import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

// A published `.d.ts` that imports a module the consumer cannot resolve degrades silently: with
// the default `skipLibCheck: true` the import becomes `any` and nothing reports it (#210). Every
// module the emitted declarations import must therefore travel with the package: listed in
// `dependencies` or `peerDependencies`, and, when it ships no types of its own, together with its
// `@types/` package.
//
// Like the API surface check, this reads the BUILT `dist`, so it fails when the build is missing
// instead of passing on nothing.

const ROOT = process.cwd();
const PACKAGES = ['packages/core', 'packages/sdk', 'packages/cli', 'packages/mcp'];

// `import x from 'm'`, `export * from 'm'`, `import type { X } from 'm'` and `import('m')`.
const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|^\s*import\s+)['"]([^'"]+)['"]/gm;

const BUILTINS = new Set(builtinModules);

type Manifest = Record<string, unknown> & {
  dependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
};

const readJson = (path: string): Manifest => JSON.parse(readFileSync(path, 'utf8')) as Manifest;

function declarationFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return declarationFiles(path);
    return entry.name.endsWith('.d.ts') ? [path] : [];
  });
}

/** `'pg'` -> `'pg'`, `'drizzle-orm/pg-core'` -> `'drizzle-orm'`, `'@scope/x/y'` -> `'@scope/x'`. */
function packageName(specifier: string): string {
  const parts = specifier.split('/');
  return specifier.startsWith('@') ? parts.slice(0, 2).join('/') : (parts[0] ?? specifier);
}

function importedPackages(dist: string): Set<string> {
  const names = new Set<string>();
  for (const file of declarationFiles(dist)) {
    for (const match of readFileSync(file, 'utf8').matchAll(SPECIFIER)) {
      const specifier = match[1] ?? '';
      if (specifier.startsWith('.') || specifier.startsWith('node:') || BUILTINS.has(specifier)) continue;
      names.add(packageName(specifier));
    }
  }
  return names;
}

/** Whether the installed package carries its own declarations. */
function shipsOwnTypes(pkgDir: string, name: string): boolean {
  const dir = join(pkgDir, 'node_modules', name);
  const manifest = readJson(join(dir, 'package.json'));
  if (typeof manifest.types === 'string' || typeof manifest.typings === 'string') return true;
  if (JSON.stringify(manifest.exports ?? {}).includes('"types"')) return true;
  return existsSync(join(dir, 'index.d.ts'));
}

/** `'@scope/x'` -> `'@types/scope__x'`, `'pg'` -> `'@types/pg'`. */
const typesPackage = (name: string): string =>
  `@types/${name.startsWith('@') ? name.slice(1).replace('/', '__') : name}`;

describe('published declarations', () => {
  for (const pkg of PACKAGES) {
    it(`${pkg} ships every module its .d.ts files import`, () => {
      const dist = join(ROOT, pkg, 'dist');
      expect(existsSync(dist), `${pkg}/dist is missing: run \`pnpm build\` before this gate`).toBe(true);

      const manifest = readJson(join(ROOT, pkg, 'package.json'));
      const shipped = { ...manifest.dependencies, ...manifest.peerDependencies };
      const missing: string[] = [];
      for (const name of importedPackages(dist)) {
        if (!(name in shipped)) {
          missing.push(name);
          continue;
        }
        const types = typesPackage(name);
        if (!shipsOwnTypes(join(ROOT, pkg), name) && !(types in shipped)) missing.push(types);
      }
      expect(missing.sort()).toEqual([]);
    });
  }
});
