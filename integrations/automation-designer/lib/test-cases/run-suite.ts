// `ad test-case run-suite --wait`: run a method's persisted test cases now,
// one /chain/test run each, and evaluate their assertions locally.
//
// Why not poll the server's own suite run (live 2026-09-29,
// belz_tst_fixt2_idx with one passing and one failing case):
//   - POST /chain/testsuite/execute answers at once with "…you will receive an
//     email with an execution report";
//   - GET /chain/testsuite/report stays {testsCompleted:0, testsRemaining:0,
//     results:null} before, during and after that run (it is not per chain);
//   - the suite's executionStatus was PASS before the run and stayed PASS with
//     a failing assertion, and no case carries a status of its own.
// So the platform exposes no chain-scoped completion or per-case result; wi-impl
// produces both itself, the same way `ad test --case` does.

import { evaluateExpectations, expectationFromAssertion, isStructured, legacyAssertionProblem, type Expectation, type ExpectationResult } from "./expect";
import { runnableInputs } from "./case-file";
import { checkExpectedFailure, errorOutcome, runOutcome, type ExpectedFailureResult } from "./expected-failure";
import { checkCaseContract, type SuiteSnapshot } from "./suite";
import { runInlineTest, type ExitedAt, type FailedStep, type ToleratedFailure } from "../test-run";
import type { HydratedMethod } from "../types/common";

type CaseStatus = "PASS" | "FAIL" | "ERROR" | "NOT_CHECKED";

interface CaseRunResult {
  id: string;
  name: string;
  /**
   * PASS: ran and every assertion was evaluated and held. FAIL: an evaluated assertion failed.
   * ERROR: the execution failed (or could not start). NOT_CHECKED: ran, nothing evaluated failed,
   * but some assertions could not be evaluated locally (see `unevaluated`), so it is not a pass.
   * A case with an expected failure (`expectedFailure`) passes only when the run is refused
   * that way, and is FAIL (never ERROR) otherwise.
   */
  status: CaseStatus;
  execution: "SUCCESS" | "FAILED" | null;
  outputs: Record<string, unknown>;
  assertions: { total: number; passed: number; failed: number; results: ExpectationResult[] };
  /** Assertions wi-impl cannot evaluate locally (raw SpEL other than the stored forms). */
  unevaluated: string[];
  /** The case holds no assertion and expects no refusal: its PASS only says the run succeeded. */
  noChecks?: true;
  /** Stored assertions the server cannot evaluate either (the old `neq` / infix `contains`); stored inputs not run as they stand. */
  warnings?: string[];
  failedStep?: FailedStep | null;
  /** The steps that failed without ending the run; absent when none did. */
  toleratedFailures?: ToleratedFailure[];
  /** The conditional exit (`exitIf`) that ended the run; absent when none did. */
  exitedAt?: ExitedAt;
  error?: string;
  /** The case's `expect` (an expected refusal), scored against the run. */
  expectedFailure?: ExpectedFailureResult;
}

export interface SuiteRunSummary {
  total: number;
  passed: number;
  failed: number;
  errored: number;
  notChecked: number;
  /** Cases that check nothing; present only when there are some. */
  noChecks?: number;
  cases: CaseRunResult[];
}

export async function runSuiteCases(method: HydratedMethod, suite: SuiteSnapshot): Promise<SuiteRunSummary> {
  const cases: CaseRunResult[] = [];
  for (const c of suite.cases) {
    const expectations: Expectation[] = [];
    const unevaluated: string[] = [];
    const warnings: string[] = [];
    for (const a of c.file.assertions) {
      if (isStructured(a)) expectations.push(expectationFromAssertion(a));
      else unevaluated.push(a.expression ?? "(no expression)");
      const problem = legacyAssertionProblem(a);
      if (problem) warnings.push(problem);
    }
    for (const d of c.duplicates ?? []) {
      warnings.push(`input '${d.key}' is stored ${d.dropped.length + 1} times: run with ${JSON.stringify(d.kept)}, the row holding a value (also stored: ${d.dropped.map((v) => JSON.stringify(v)).join(", ")})`);
    }
    for (const p of checkCaseContract(c.file, method)) {
      if (p.kind === "unknown-input") warnings.push(`input '${p.key}' is not run: the method has no such input (misspelt, or dropped since)`);
    }
    const expect = c.file.expect;
    const noChecks = c.file.assertions.length === 0 && !expect;
    const base = { id: c.id, name: c.file.name, unevaluated, ...(noChecks ? { noChecks: true as const } : {}), ...(warnings.length > 0 ? { warnings } : {}) };
    try {
      const run = await runInlineTest(method, runnableInputs(c.file));
      const results = evaluateExpectations(run.outputs, expectations, run.outputTypes);
      const passed = results.filter((r) => r.pass).length;
      const refusal = expect ? checkExpectedFailure(expect, runOutcome(run)) : undefined;
      const status: CaseStatus = refusal
        ? !refusal.pass || passed < results.length
          ? "FAIL"
          : unevaluated.length > 0
            ? "NOT_CHECKED"
            : "PASS"
        : !run.success
          ? "ERROR"
          : passed < results.length
            ? "FAIL"
            : unevaluated.length > 0
              ? "NOT_CHECKED"
              : "PASS";
      const row: CaseRunResult = {
        ...base,
        status,
        execution: run.status,
        outputs: run.outputs,
        assertions: { total: results.length, passed, failed: results.length - passed, results },
      };
      if (!run.success) row.failedStep = run.failedStep;
      if (run.toleratedFailures.length > 0) row.toleratedFailures = run.toleratedFailures;
      if (run.exitedAt) row.exitedAt = run.exitedAt;
      if (refusal) row.expectedFailure = refusal;
      cases.push(row);
    } catch (err) {
      // the route's own refusal (e.g. a missing mandatory input: HTTP 400) can be the expected one
      const refusal = expect ? checkExpectedFailure(expect, errorOutcome(err)) : undefined;
      cases.push({
        ...base,
        status: refusal?.pass && expectations.length === 0 && unevaluated.length === 0 ? "PASS" : refusal ? "FAIL" : "ERROR",
        execution: null,
        outputs: {},
        assertions: { total: expectations.length, passed: 0, failed: 0, results: [] },
        error: err instanceof Error ? err.message : String(err),
        ...(refusal ? { expectedFailure: refusal } : {}),
      });
    }
  }
  const noChecks = cases.filter((c) => c.noChecks).length;
  const count = (s: CaseStatus) => cases.filter((c) => c.status === s).length;
  return {
    total: cases.length,
    passed: count("PASS"),
    failed: count("FAIL"),
    errored: count("ERROR"),
    notChecked: count("NOT_CHECKED"),
    ...(noChecks > 0 ? { noChecks } : {}),
    cases,
  };
}
