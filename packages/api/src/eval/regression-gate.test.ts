import { describe, expect, it } from 'vitest';

import { detectRegressions, parseEvalResults, type EvalResult } from './regression-gate.js';

/**
 * M34: the gate that makes this eval more than a report.
 *
 * The DoD criterion: *"a skill that was found and stops being found FAILS the gate"*. Without it,
 * a discovery regression goes unnoticed until a user complains the skill "disappeared".
 *
 * Comparing against an absolute floor (recall >= 0.8) would measure the EMBEDDER, not the change,
 * and with the stub the number says more about infrastructure than about the description.
 */

const r = (expected: string, found: boolean, query = `q-${expected}`): EvalResult => ({
  query,
  expected,
  found,
  position: found ? 1 : null,
});

describe('detectRegressions', () => {
  it('found BEFORE and not now is a regression', () => {
    const regs = detectRegressions([r('sk_a', false)], [r('sk_a', true)]);
    expect(regs.map((x) => x.expected)).toEqual(['sk_a']);
  });

  it('never found is NOT a regression, it is a known failure', () => {
    // Treating it as a regression would fail the gate forever on a case that never passed, and a
    // gate that always fails gets switched off.
    expect(detectRegressions([r('sk_a', false)], [r('sk_a', false)])).toEqual([]);
  });

  it('now found is an IMPROVEMENT, not a regression', () => {
    expect(detectRegressions([r('sk_a', true)], [r('sk_a', false)])).toEqual([]);
  });

  it('a NEW case does not regress against a baseline that does not know it', () => {
    // Adding a query to the dataset cannot fail the gate: the new case had no previous state, and
    // calling it a regression would punish whoever improves coverage.
    expect(detectRegressions([r('sk_new', false)], [r('sk_a', true)])).toEqual([]);
  });

  it('the SAME skill with a different query is a different case', () => {
    // A skill can be found by one phrase and not by another, and that difference is exactly what
    // the dataset exists to capture.
    const baseline = [r('sk_a', true, 'phrase-1'), r('sk_a', true, 'phrase-2')];
    const now = [r('sk_a', true, 'phrase-1'), r('sk_a', false, 'phrase-2')];
    expect(detectRegressions(now, baseline).map((x) => x.query)).toEqual(['phrase-2']);
  });

  it('an empty baseline flags nothing', () => {
    expect(detectRegressions([r('sk_a', false)], [])).toEqual([]);
  });
});

describe('absence from the registry is not a discovery regression', () => {
  // The distinction M34 AC1 requires: "running against the workspace's REAL registry, not a
  // synthetic fixture". A dataset run against the real registry meets, sooner or later, a skill
  // that was DELETED. Two readings are possible and only one is true:
  //
  //   "discovery got worse"            -> false: there is nothing to discover
  //   "the skill is no longer there"   -> true, and it is another problem with another owner
  //
  // Without the distinction the gate blames search for a curation decision. Worse: a dataset
  // written for ANOTHER environment finds zero everywhere, records a baseline of zeros and the
  // gate goes inert again.
  const testCase = (over: Partial<EvalResult> = {}): EvalResult => ({
    query: 'convert dollars to reais',
    expected: 'sk_exchange',
    found: false,
    position: null,
    exists: true,
    ...over,
  });

  it('a skill that left the registry does NOT count as a regression', () => {
    const baseline = [testCase({ found: true, position: 1 })];
    const now = [testCase({ found: false, exists: false })];
    expect(detectRegressions(now, baseline)).toEqual([]);
  });

  it('a skill STILL in the registry that stopped being found IS a regression', () => {
    // The case the gate exists to catch, and the contrast that proves the filter above did not
    // swallow the real finding.
    const baseline = [testCase({ found: true, position: 1 })];
    const now = [testCase({ found: false, exists: true })];
    expect(detectRegressions(now, baseline)).toHaveLength(1);
  });

  it('without existence information, assumes present and keeps the gate on', () => {
    // `exists` is optional so recorded baselines stay valid. The default must be the one that
    // KEEPS the gate active: assuming "absent" would switch detection off for every old case.
    const baseline = [testCase({ found: true, position: 1 })];
    const withoutField = {
      query: testCase().query,
      expected: testCase().expected,
      found: false,
      position: null,
    };
    expect(detectRegressions([withoutField], baseline)).toHaveLength(1);
  });
});

describe('the gate reads the rows the runner writes', () => {
  it('flags a case the runner recorded as found before and not found now', () => {
    // Shape written by eval/run-discoverability.ts and persisted as the baseline JSON.
    const baseline = JSON.parse(
      '[{"query":"q","expected":"publishing","found":true,"position":1,"exists":true}]',
    ) as EvalResult[];
    const now = JSON.parse(
      '[{"query":"q","expected":"publishing","found":false,"position":null,"exists":true}]',
    ) as EvalResult[];
    expect(detectRegressions(now, baseline)).toHaveLength(1);
  });

  it('rejects a baseline row in another shape instead of reading it as never found', () => {
    // A row without `found` used to read as "never found", which can never regress: the gate
    // passed while comparing nothing.
    const legacy: unknown = JSON.parse(
      '[{"query":"q","esperada":"publishing","achada":true,"posicao":1}]',
    );
    expect(() => parseEvalResults(legacy, 'baseline.json')).toThrow(/row 0 is not an eval result/);
  });

  it('accepts rows in the runner shape, with or without exists', () => {
    const rows: unknown = [
      { query: 'q', expected: 'a', found: true, position: 1, exists: true },
      { query: 'q', expected: 'b', found: false, position: null },
    ];
    expect(parseEvalResults(rows, 'baseline.json')).toHaveLength(2);
  });

  it('rejects a baseline that is not an array', () => {
    expect(() => parseEvalResults({ results: [] }, 'baseline.json')).toThrow(/JSON array/);
  });
});
