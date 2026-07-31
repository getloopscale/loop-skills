#!/usr/bin/env node
import { argv } from 'node:process';
import { pathToFileURL } from 'node:url';

import { type SkillValidationDeps } from 'loopskills';
import { createSecretlintScanner, createYauzlPayloadValidator } from 'loopskills/validators';

import { CliUsageError, HELP_TEXT, parseCliArgs, resolveArgs } from './args.js';
import { runInit } from './commands/init.js';
import { runInstall } from './commands/install.js';
import { runPublish } from './commands/publish.js';
import { runRead } from './commands/read.js';
import { runUpdate } from './commands/update.js';
import { runValidate } from './commands/validate.js';
import { loadConfig } from './config.js';

/** Build the shared validation deps with the SAME adapters the server uses. */
function realValidation(): SkillValidationDeps {
  return { payloadValidator: createYauzlPayloadValidator(), secretScanner: createSecretlintScanner() };
}

export async function main(argv: readonly string[]): Promise<number> {
  let parsed;
  try {
    parsed = parseCliArgs(argv);
  } catch (err) {
    if (err instanceof CliUsageError) {
      process.stderr.write(`${err.message}\n\n${HELP_TEXT}\n`);
      return 2;
    }
    throw err;
  }

  const out = (line: string): void => {
    process.stdout.write(`${line}\n`);
  };

  // Merge local .loopscaleskillrc so registry/auth need not be repeated (flags still win).
  const args = resolveArgs(parsed, loadConfig());

  switch (args.command) {
    case 'help':
      out(HELP_TEXT);
      return 0;
    case 'init':
      return runInit(args, { out });
    case 'validate':
      return runValidate(args.path, { validation: realValidation(), out });
    case 'publish':
      return runPublish(args, { validation: realValidation(), out, fetch: globalThis.fetch });
    case 'install': {
      if (args.registry === undefined || args.registry.length === 0) {
        out('no registry configured — pass --registry <url> or run `loopskills init`');
        return 2;
      }
      if (args.path === undefined) {
        out('usage: loopskills install <skill-id> [--global] [--runtime claude|loopzero] [--force]\n  loopskills update <nome> [--apply] [--global] [--runtime claude|loopzero]');
        return 2;
      }
      // O extrator real usa `yauzl`, que já é dependência do produto (validador de payload) —
      // parsimony rung 4: reusar em vez de adicionar uma segunda biblioteca de zip.
      const { extractZipTo } = await import('./commands/extract-zip.js');
      return runInstall(args.path, {
        out,
        fetch: globalThis.fetch,
        registry: args.registry,
        extract: extractZipTo,
        ...(args.auth !== undefined ? { auth: args.auth } : {}),
        ...(args.global === true ? { global: true } : {}),
        ...(args.runtime !== undefined ? { runtime: args.runtime } : {}),
        ...(args.force === true ? { force: true } : {}),
      });
    }
    case 'update': {
      if (args.path === undefined) {
        out('usage: loopskills update <nome> [--apply] [--global] [--runtime claude|loopzero]');
        return 2;
      }
      const { extractZipTo } = await import('./commands/extract-zip.js');
      return runUpdate(args.path, {
        out,
        fetch: globalThis.fetch,
        // O registry efetivo vem da PROCEDÊNCIA da instalação; este é só o fallback do tipo.
        registry: args.registry ?? '',
        extract: extractZipTo,
        ...(args.auth !== undefined ? { auth: args.auth } : {}),
        ...(args.global === true ? { global: true } : {}),
        ...(args.runtime !== undefined ? { runtime: args.runtime } : {}),
        ...(args.force === true ? { force: true } : {}),
        ...(args.apply === true ? { apply: true } : {}),
      });
    }
    case 'get':
    case 'list':
    case 'status':
    case 'revisions': {
      if (args.registry === undefined || args.registry.length === 0) {
        out('no registry configured — pass --registry <url> or run `loopskills init`');
        return 2;
      }
      return runRead(args, {
        out,
        fetch: globalThis.fetch,
        registry: args.registry,
        ...(args.auth !== undefined ? { auth: args.auth } : {}),
      });
    }
  }
}

// Auto-run ONLY when invoked as the binary (not when imported by a test).
const entry = argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(entry).href) {
  main(argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      process.stderr.write(`fatal: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exitCode = 70;
    });
}
