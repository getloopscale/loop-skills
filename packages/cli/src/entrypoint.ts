import { realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

/**
 * Whether the module at `moduleUrl` is the script node was asked to run.
 *
 * npm and pnpm install a binary as a symlink in node_modules/.bin. Node passes that link as
 * argv[1] but resolves it before loading, so import.meta.url names the real file; the link has
 * to be resolved too, or the installed binary never runs (#203).
 */
export function isInvokedAs(moduleUrl: string, scriptPath: string | undefined): boolean {
  if (scriptPath === undefined) return false;
  let resolved: string;
  try {
    resolved = realpathSync(scriptPath);
  } catch {
    // A path that does not exist on disk is not the script that is running.
    return false;
  }
  return moduleUrl === pathToFileURL(resolved).href;
}
