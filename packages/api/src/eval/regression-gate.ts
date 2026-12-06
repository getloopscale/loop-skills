/**
 * M34: regression detection for the discoverability gate.
 *
 * Lives apart from the runner because it is the **rule**, and a rule is tested without network or
 * database. The runner does the I/O; this decides.
 *
 * The runner (`eval/run-discoverability.ts`) builds these rows and persists them as the baseline,
 * so the field names here are the on-disk format. They once drifted (the runner wrote English
 * keys, this module read Portuguese ones) and the gate passed every run without comparing
 * anything. `eval/**` is now in the package typecheck, and `parseEvalResults` rejects rows in any
 * other shape instead of reading them as "never found".
 */

export interface EvalResult {
  readonly query: string;
  readonly expected: string;
  readonly found: boolean;
  readonly position: number | null;
  /**
   * Is the expected skill still in the registry?
   *
   * Optional so baselines recorded before this field existed stay valid. Absence reads as `true`:
   * the default must be the one that KEEPS the gate active; assuming "absent" would switch it off
   * for every old case, silently.
   */
  readonly exists?: boolean;
}

/**
 * Returns the cases that **used to be found and no longer are**.
 *
 * Three deliberate non-regressions:
 *
 *  - **Never found** is a known failure, not a regression. Treating it as one would fail the gate
 *    forever on a case that never passed, and a gate that always fails gets switched off.
 *  - **Now found** is an improvement.
 *  - **A new case** has no previous state; calling it a regression would punish whoever widens the
 *    dataset.
 *
 * A case is identified by the pair (query, expected skill): the same skill can be found by one
 * phrase and not by another, and that difference is what the dataset exists to capture.
 *
 * A fourth non-regression, the subtle one: **the skill left the registry**. Running against the
 * REAL registry, as M34 requires, sooner or later a dataset skill gets deleted. "Discovery got
 * worse" and "there is nothing to discover" are different facts with different owners, and a gate
 * that mixes them blames search for a curation decision.
 */
export function detectRegressions(
  now: readonly EvalResult[],
  baseline: readonly EvalResult[],
): EvalResult[] {
  return now.filter((r) => {
    // `=== false` and not `!== true`: the field is optional, and absent means present.
    if (r.exists === false) return false;
    const before = baseline.find((b) => b.query === r.query && b.expected === r.expected);
    return before?.found === true && !r.found;
  });
}

/**
 * Validates rows read from a baseline file.
 *
 * Throws on any row without the fields above instead of letting a missing `found` read as
 * "never found", which is how a baseline in another shape turns the gate into a no-op.
 */
export function parseEvalResults(raw: unknown, source: string): EvalResult[] {
  if (!Array.isArray(raw)) {
    throw new Error(`${source}: expected a JSON array of eval results`);
  }
  raw.forEach((row: unknown, index) => {
    const r = row as Partial<Record<keyof EvalResult, unknown>> | null;
    const valid =
      typeof r === 'object' &&
      r !== null &&
      typeof r.query === 'string' &&
      typeof r.expected === 'string' &&
      typeof r.found === 'boolean' &&
      (r.position === null || typeof r.position === 'number') &&
      (r.exists === undefined || typeof r.exists === 'boolean');
    if (!valid) {
      throw new Error(
        `${source}: row ${index} is not an eval result ` +
          `(needs query, expected, found, position and optional exists); ` +
          `re-record the baseline with eval/run-discoverability.ts`,
      );
    }
  });
  return raw as EvalResult[];
}
