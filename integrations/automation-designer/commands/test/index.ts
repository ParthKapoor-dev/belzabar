import { readFile } from "fs/promises";
import { CliError, defineArgs, failWithData, ok, printErr, type CommandContext, type CommandModule } from "@belzabar/core";
import { assertKnownInputs, InputCollector } from "../../lib/input-collector";
import { fetchLiveMethod } from "../../lib/view-fetch";
import { resolveMethodUuid } from "@belzabar/core/platform";
import { AD_YES_FLAG } from "../../lib/args/common";
import { requireConfirmation } from "../../lib/args/confirm";
import { compareRuns, parseIgnorePath, type CompareOptions, type RunComparison } from "../../lib/compare-run";
import {
  counterpart,
  failureLine,
  runInlineTest,
  type ExitedAt,
  type FailedStep,
  type LiteralInput,
  type ServiceResult,
  type RunTiming,
  type ServiceTraceRow,
  type TestRun,
  type ToleratedFailure,
} from "../../lib/test-run";
import {
  evaluateExpectations,
  expectationFromAssertion,
  isStructured,
  parseExpectation,
  type Expectation,
  type ExpectationResult,
} from "../../lib/test-cases/expect";
import { parseCaseInput, runnableInputs } from "../../lib/test-cases/case-file";
import { checkExpectedFailure, errorOutcome, runOutcome, type ExpectedFailure, type ExpectedFailureResult } from "../../lib/test-cases/expected-failure";
import { caseFailure, isToolError, readCases, resolveCaseInputs, runCases, type CaseResult, type CasesSummary } from "../../lib/test-cases/cases-table";
import {
  asyncSteps,
  calleeDrafts,
  ranVersionOf,
  runWarnings,
  testRouteInputWarnings,
  unpublishedDraftOf,
  writingSteps,
  type RanVersion,
} from "../../lib/run-context";
import { repeatStats, type RepeatFailure, type RepeatStats } from "../../lib/repeat";
import type { HydratedMethod } from "../../lib/types/common";

export { matchStep } from "../../lib/test-run";

interface TestMethodArgs {
  uuid: string;
  inputsFile?: string;
  inputPairs: string[];
  caseFile?: string;
  casesFile?: string;
  expect: string[];
  comparePublished: boolean;
  ignore: string[];
  ignoreOrder: boolean;
  trace: boolean;
  repeat: number;
  yes: boolean;
  verbose: boolean;
  raw: boolean;
}

interface ExpectationBlock {
  total: number;
  passed: number;
  failed: number;
  results: ExpectationResult[];
  /** Case-file assertions wi-impl cannot evaluate locally (not `#{out} op literal`). */
  unevaluated?: string[];
}

interface CompareBlock extends RunComparison {
  draftUuid: string;
  publishedUuid: string;
  /** The draft runs first, then the published copy (the database then holds both runs' writes). */
  order: ["draft", "published"];
  /** --ignore paths and --ignore-order, as applied. */
  ignored?: { paths: string[]; order: boolean };
  draft: { status: TestRun["status"]; statusCode: number | null; timing: RunTiming };
  published: {
    status: TestRun["status"];
    statusCode: number | null;
    outputs: Record<string, unknown>;
    failedStep: FailedStep | null;
    toleratedFailures?: ToleratedFailure[];
    trace: ServiceTraceRow[];
    timing: RunTiming;
    /** The same expectations evaluated on the published run (informational). */
    expectations?: ExpectationBlock;
  };
}

/** `--cases`: one row per case. */
interface TestCasesData {
  uuid: string;
  /** The copy that ran (a uuid runs its own body): `PUBLISHED v5`. */
  ranVersion: RanVersion;
  /** --compare-published: the published copy each case also ran on, after the draft. */
  publishedUuid?: string;
  cases: CaseResult[];
  summary: CasesSummary;
}

interface TestMethodData {
  uuid: string;
  /** The copy that ran (a uuid runs its own body): `PUBLISHED v5`, `DRAFT v6`. */
  ranVersion: RanVersion;
  verbosity: "normal" | "verbose";
  success: boolean;
  status: "SUCCESS" | "FAILED";
  /** HTTP status of the run (what `ad run` answers: 403 for a refusal); null when the server gives none. */
  statusCode: number | null;
  output: unknown;
  parsedOutput: unknown;
  /** Every method output: code → value. */
  outputs: Record<string, unknown>;
  /** The step that ended a failed run; null when the run succeeded (see toleratedFailures). */
  failedStep: FailedStep | null;
  /** The steps that failed without ending the run; absent when none did. */
  toleratedFailures?: ToleratedFailure[];
  trace: ServiceTraceRow[];
  serviceResults: ServiceResult[];
  /** Server-side run times in ms (executionTime / totalExecutionTime). */
  timing: RunTiming;
  expectations?: ExpectationBlock;
  /** --case with `expect`: the expected refusal, scored against the run (A15). */
  expectedFailure?: ExpectedFailureResult;
  compare?: CompareBlock;
  /** Steps that ran with an input sent as its literal text: a `#{…}` in it could not be evaluated. */
  literalInputs?: LiteralInput[];
  /** The conditional exit (`exitIf`) that ended the run, with its configured code (the run still answers 200); absent when none did. */
  exitedAt?: ExitedAt;
  /** --repeat N: every run's times and checks (the rest of data is the first run's). failures: the runs that did not pass. */
  repeat?: { runs: number; completed: number; passed: number; failed: number; failures: RepeatFailure[]; serverMs: RepeatStats | null; wallMs: RepeatStats };
  raw?: {
    executionResult: unknown;
    publishedExecutionResult?: unknown;
  };
}

export const args = defineArgs({
  command: "wi-impl ad test",
  positionals: [{ name: "uuid", required: true, missingCode: "MISSING_UUID", missingMessage: "Missing UUID argument." }],
  flags: {
    ...AD_YES_FLAG,
    inputs: { type: "string" },
    input: { type: "string", repeatable: true },
    case: { type: "string" },
    cases: { type: "string" },
    expect: { type: "string", repeatable: true },
    "compare-published": { type: "boolean" },
    ignore: { type: "string", repeatable: true },
    "ignore-order": { type: "boolean" },
    trace: { type: "boolean" },
    repeat: { type: "number", integer: true, min: 1, max: 100, default: 1 },
    // A command flag, not the runner's debug switch: declared here so
    // the runner hands `--verbose`/`-v` to this command.
    verbose: { type: "boolean", alias: ["-v"] },
    raw: { type: "boolean" },
  },
  exclusive: [["inputs", "case", "cases"], ["cases", "repeat"], ["compare-published", "repeat"]],
});

function block(results: ExpectationResult[], unevaluated: string[] = []): ExpectationBlock {
  const passed = results.filter((r) => r.pass).length;
  const b: ExpectationBlock = { total: results.length, passed, failed: results.length - passed, results };
  if (unevaluated.length > 0) b.unevaluated = unevaluated;
  return b;
}

async function loadCase(
  path: string,
  warn: (m: string) => void,
): Promise<{ values: Record<string, unknown>; expectations: Expectation[]; unevaluated: string[]; expect?: ExpectedFailure }> {
  let text: string;
  try {
    text = await readFile(path, "utf-8");
  } catch (err) {
    throw new CliError(`Cannot read test case ${path}: ${(err as Error).message}`, { code: "FILE_NOT_FOUND", details: { path } });
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (err) {
    throw new CliError(`Test case ${path} is not valid JSON: ${(err as Error).message}`, { code: "INVALID_JSON", details: { path } });
  }
  const c = parseCaseInput(json, path, warn);
  const expectations: Expectation[] = [];
  const unevaluated: string[] = [];
  for (const a of c.assertions) {
    if (isStructured(a)) expectations.push(expectationFromAssertion(a));
    else unevaluated.push(a.expression ?? "(no expression)");
  }
  return { values: runnableInputs(c), expectations, unevaluated, ...(c.expect ? { expect: c.expect } : {}) };
}

function requireInputs(method: HydratedMethod, values: Record<string, unknown>, source: string): void {
  const missing = method.inputs.filter((i) => i.required && !i.hideInput && values[i.code] === undefined).map((i) => i.code);
  if (missing.length > 0) {
    throw new CliError(`${source} is missing required input(s): ${missing.join(", ")}.`, { code: "MISSING_INPUT" });
  }
}

/** A run the route itself refused (HTTP 400 for a missing mandatory input) as a run that failed, for a case expecting that. */
function refusedRun(err: unknown): TestRun {
  const { status, message } = errorOutcome(err);
  return {
    success: false,
    status: "FAILED",
    statusCode: status,
    output: null,
    parsedOutput: null,
    outputs: {},
    outputTypes: {},
    failedStep: null,
    failurePoint: null,
    toleratedFailures: [],
    failure: message ? { summary: message, detail: message, type: "UNKNOWN" } : null,
    literalInputs: [],
    exitedAt: null,
    trace: [],
    serviceResults: [],
    timing: { executionMs: null, totalMs: null },
    executionResult: {},
  };
}

/** The warning for steps that ran with an input's `#{…}` left in as text. */
function literalInputsWarning(steps: Array<LiteralInput & { case?: string }>): string {
  const cut = (t: string) => (t.length > 160 ? `${t.slice(0, 160)}…` : t).replace(/\s+/g, " ");
  const list = steps.map((s) => `${s.case ? `${s.case}, ` : ""}step ${s.step} (${s.description})${s.inputs.length ? `: ${s.inputs.map(cut).join(" | ")}` : ""}`).join("; ");
  return `An input's #{…} could not be evaluated, so the platform passed the input as written (every #{…} in it stays text): ${list}.`;
}

/** Why a run does not pass its checks, or null when it does. */
function runProblem(run: TestRun, expectations: Expectation[], expect: ExpectedFailure | undefined): { code: string; message: string; failed?: ExpectationResult[] } | null {
  const refusal = expect ? checkExpectedFailure(expect, runOutcome(run)) : undefined;
  if (refusal && !refusal.pass) return { code: "AD_TEST_EXPECTATION_FAILED", message: `The case expects a refusal: ${refusal.reason}.` };
  const results = evaluateExpectations(run.outputs, expectations, run.outputTypes);
  const failed = results.filter((r) => !r.pass);
  if (failed.length > 0) {
    return {
      code: "AD_TEST_EXPECTATION_FAILED",
      message: `${failed.length} of ${results.length} expectation(s) failed: ${failed.map((r) => `${r.expectation} (${r.reason})`).join("; ")}`,
      failed,
    };
  }
  // a failed execution is a failed command (like `ad run` / `run-suites`), not ok:true;
  // a refusal the case expects is its pass, not a failed execution
  if (run.success || refusal) return null;
  const http = run.statusCode != null ? ` (HTTP ${run.statusCode})` : "";
  const where = run.failedStep
    ? ` at step ${run.failedStep.index}${http}: ${failureLine(run.failedStep.parsedError)}`
    : `${http}${run.failure ? `: ${failureLine(run.failure)}` : ""}`;
  const hint = run.failedStep?.hint ? ` ${run.failedStep.hint}` : "";
  const tolerated = run.toleratedFailures.length ? ` Tolerated before it: ${run.toleratedFailures.map((t) => `step ${t.step} (${t.summary})`).join(", ")}.` : "";
  return { code: "AD_TEST_FAILED", message: `The method execution FAILED${where}.${hint}${tolerated}` };
}

/** Say what runs before it runs: the drafts it does not run, its async steps (context warnings). */
async function warnRun(method: HydratedMethod, context: CommandContext): Promise<void> {
  const [own, callees] = await Promise.all([unpublishedDraftOf(method), calleeDrafts(method)]);
  for (const w of runWarnings(method, own, callees, { async: true })) context.warn(w);
}

/** Confirmation detail rows for a method with async steps. */
function asyncDetails(method: HydratedMethod): Array<[string, string]> {
  const steps = asyncSteps(method);
  return steps.length ? [["Async steps", `${steps.join(", ")} (started, not awaited: they really run)`]] : [];
}

/** Confirmation detail rows for db steps that write (nothing is restored between runs). */
function writeDetails(method: HydratedMethod): Array<[string, string]> {
  const steps = writingSteps(method);
  return steps.length ? [["Writes data", `step ${steps.join(", ")} (not restored between runs)`]] : [];
}

/** B5: a method that writes, run more than once, leaves every run's writes; later runs see them. */
function warnWrites(method: HydratedMethod, context: CommandContext, mode: "cases" | "compare" | "both"): void {
  const steps = writingSteps(method);
  if (!steps.length) return;
  const head = `Step ${steps.join(", ")} write${steps.length > 1 ? "" : "s"} data, and nothing is restored between runs.`;
  if (mode !== "compare") context.warn(`${head} Every case's writes stay, so later cases see earlier cases' rows.`);
  if (mode !== "cases") {
    context.warn(
      `${head} --compare-published runs the DRAFT first, then the PUBLISHED copy, on the same database: the published run sees ` +
        "the draft run's rows (a 'duplicate' error or another result there is not a code difference), and both runs' writes stay.",
    );
  }
}

const compareOptions = (a: TestMethodArgs): CompareOptions => ({ ignore: a.ignore.map(parseIgnorePath), ignoreOrder: a.ignoreOrder });

/** The draft and published copies for --compare-published. */
async function resolvePair(given: HydratedMethod, uuid: string): Promise<{ draft: HydratedMethod; published: HydratedMethod; pair: { draftUuid: string; publishedUuid: string } }> {
  const pair = counterpart(given);
  if (!pair) {
    throw new CliError(
      `${given.name} (${uuid}) has no ${given.state === "PUBLISHED" ? "draft" : "published"} counterpart to compare with (state ${given.state}, no referenceId).`,
      { code: "AD_NO_PUBLISHED_COUNTERPART", details: { uuid, state: given.state } },
    );
  }
  const other = await fetchLiveMethod(given.state === "DRAFT" ? pair.publishedUuid : pair.draftUuid);
  return given.state === "DRAFT" ? { draft: given, published: other, pair } : { draft: other, published: given, pair };
}

/** `case 12/86 PASS name (1.2s)` on stderr, so a long run is visibly alive. */
function progressLine(i: number, total: number, r: CaseResult, ms: number): string {
  const verdict = r.pass ? "PASS" : r.error?.tool ? "TOOL ERROR" : r.status === "ERROR" ? "ERROR" : "FAIL";
  const cmp = r.compare ? (r.compare.identical ? ", published identical" : `, published differs (${r.compare.mismatches.join(", ")})`) : "";
  return `case ${i + 1}/${total} ${verdict} ${r.name} (${(ms / 1000).toFixed(1)}s${r.retried ? ", retried" : ""}${cmp})`;
}

async function runCaseTable(a: TestMethodArgs, given: HydratedMethod, uuid: string, context: CommandContext) {
  const { draft: method, published, pair } = a.comparePublished ? await resolvePair(given, uuid) : { draft: given, published: undefined, pair: undefined };
  const cases = resolveCaseInputs(method, await readCases(a.casesFile!), a.inputPairs);
  for (const w of testRouteInputWarnings(method, cases.map((c) => c.inputs))) context.warn(w);
  if (published) for (const w of runWarnings(method, null, await calleeDrafts(method), { async: true })) context.warn(w);
  else await warnRun(method, context);
  warnWrites(method, context, published ? "both" : "cases");
  const runs = published ? cases.length * 2 : cases.length;
  await requireConfirmation({
    yes: a.yes,
    outputMode: context.outputMode,
    action: published
      ? `execute the method ${runs} time(s): each of ${cases.length} case(s) on the draft, then on the PUBLISHED copy, with real side effects every time`
      : `execute the method ${cases.length} time(s), once per case, with real side effects every time`,
    details: [
      ["Method", `${method.name} (${method.uuid}, ${ranVersionOf(method).label})`],
      ...(pair ? ([["Published UUID", pair.publishedUuid]] as Array<[string, string]>) : []),
      ["Cases", String(cases.length)],
      ...asyncDetails(method),
      ...writeDetails(method),
    ],
  });
  const { results, summary } = await runCases(method, cases, {
    common: a.expect.map(parseExpectation),
    ...(published ? { published, compare: compareOptions(a) } : {}),
    trace: a.trace,
    onCase: (i, total, row, ms) => printErr(progressLine(i, total, row, ms)),
  });
  const data: TestCasesData = { uuid: method.uuid, ranVersion: ranVersionOf(method), ...(pair ? { publishedUuid: pair.publishedUuid } : {}), cases: results, summary };
  const literal = results.flatMap((r) => (r.literalInputs ?? []).map((l) => ({ ...l, case: r.name })));
  if (literal.length > 0) context.warn(literalInputsWarning(literal));
  if (summary.noChecks) {
    context.warn(`${summary.noChecks} of ${summary.total} case(s) check nothing (no "expect", no --expect): ${results.filter((r) => r.noChecks).map((r) => r.name).join(", ")}. They pass whenever the run succeeds.`);
  }
  if (summary.failed > 0) {
    const failed = results.filter((r) => !r.pass).map((r) => r.name);
    const tool = summary.toolErrors ? `; ${summary.toolErrors} of them are tool errors (auth / network, retried once), not the method` : "";
    return failWithData("AD_TEST_CASES_FAILED", `${summary.failed} of ${summary.total} case(s) failed${tool}: ${failed.join(", ")}.`, data, { details: { failed } });
  }
  return ok(data);
}

const command: CommandModule<TestMethodArgs, TestMethodData | TestCasesData> = {
  // Executes the chain: SQL/HTTP steps really run (and commit), so an explicit --env is required.
  writes: true,
  parseArgs(argv) {
    const { positionals, flags } = args.parse(argv);
    // Fail on a malformed --expect / --ignore before anything runs.
    for (const e of flags.expect) parseExpectation(e);
    for (const p of flags.ignore) parseIgnorePath(p);
    if ((flags.ignore.length > 0 || flags.ignoreOrder) && !flags.comparePublished) {
      throw new CliError("--ignore and --ignore-order shape the draft/published comparison: they need --compare-published.", { code: "MISSING_FLAG" });
    }
    if (flags.trace && !flags.cases) throw new CliError("--trace adds each case's trace to --cases rows (a single run always has data.trace).", { code: "MISSING_FLAG" });
    return {
      uuid: positionals.uuid,
      inputsFile: flags.inputs,
      inputPairs: flags.input,
      caseFile: flags.case,
      casesFile: flags.cases,
      expect: flags.expect,
      comparePublished: flags.comparePublished,
      ignore: flags.ignore,
      ignoreOrder: flags.ignoreOrder,
      trace: flags.trace,
      repeat: flags.repeat,
      yes: flags.yes,
      verbose: flags.verbose,
      raw: flags.raw,
    };
  },
  async execute(a, context) {
    const uuid = await resolveMethodUuid(a.uuid);
    // V1 fetch: the test body is the fetched definition (test-before-save).
    const given = await fetchLiveMethod(uuid);
    if (a.casesFile) return runCaseTable(a, given, uuid, context);

    let draft = given;
    let published: HydratedMethod | null = null;
    let pair: { draftUuid: string; publishedUuid: string } | null = null;
    if (a.comparePublished) ({ draft, published, pair } = await resolvePair(given, uuid));

    let values: Record<string, unknown>;
    let expectations = a.expect.map(parseExpectation);
    let unevaluated: string[] = [];
    let expectFailure: ExpectedFailure | undefined;
    if (a.caseFile) {
      const c = await loadCase(a.caseFile, context.warn);
      assertKnownInputs(draft.inputs, c.values, a.caseFile, { path: a.caseFile });
      values = a.inputPairs.length > 0 ? { ...c.values, ...(await InputCollector.collect(draft.inputs.map((i) => ({ ...i, required: false })), undefined, a.inputPairs)) } : c.values;
      // a case may expect the route's own refusal of a missing input
      if (!c.expect) requireInputs(draft, values, a.caseFile);
      expectations = [...c.expectations, ...expectations];
      unevaluated = c.unevaluated;
      expectFailure = c.expect;
      if (expectations.length === 0 && unevaluated.length === 0 && !expectFailure) {
        context.warn(`${a.caseFile} checks nothing (no assertions, no "expect", no --expect): it passes whenever the run succeeds.`);
      }
    } else {
      values = await InputCollector.collect(draft.inputs, a.inputsFile, a.inputPairs);
    }
    for (const w of testRouteInputWarnings(draft, [values])) context.warn(w);

    // with --compare-published both copies run, so only the callees' drafts are worth a warning
    if (published) {
      for (const w of runWarnings(draft, null, await calleeDrafts(draft), { async: true })) context.warn(w);
      warnWrites(draft, context, "compare");
    } else {
      await warnRun(draft, context);
    }

    if (published && pair) {
      // the published copy runs too, with the same side effects (SQL commits,
      // HTTP calls, e-mails) — through the production body. Confirm it (--yes in --llm).
      await requireConfirmation({
        yes: a.yes,
        outputMode: context.outputMode,
        action: "execute the method TWICE (the draft first, then the PUBLISHED copy), with real side effects both times",
        details: [
          ["Draft UUID", pair.draftUuid],
          ["Published UUID", pair.publishedUuid],
          ...asyncDetails(draft),
          ...writeDetails(draft),
        ],
      });
    }
    if (a.repeat > 1) {
      await requireConfirmation({
        yes: a.yes,
        outputMode: context.outputMode,
        action: `execute the method ${a.repeat} times (--repeat), with real side effects every time`,
        details: [["Method", `${draft.name} (${draft.uuid}, ${ranVersionOf(draft).label})`], ...asyncDetails(draft), ...writeDetails(draft)],
      });
    }

    const started = Date.now();
    const execute = async (): Promise<TestRun> => {
      try {
        return await runInlineTest(draft, values);
      } catch (err) {
        if (!expectFailure || !(err instanceof CliError) || err.code !== "TEST_EXECUTION_FAILED" || isToolError(err)) throw err;
        return refusedRun(err);
      }
    };
    const run = await execute();
    const wall = [Date.now() - started];
    const server = [run.timing.totalMs];
    // every run is checked: a later run that fails fails the command
    const failures: RepeatFailure[] = [];
    const check = (r: TestRun, n: number) => {
      const problem = runProblem(r, expectations, expectFailure);
      if (problem) failures.push({ run: n, ...problem, status: r.status, statusCode: r.statusCode, failedStep: r.failedStep, outputs: r.outputs });
      return problem;
    };
    const firstProblem = check(run, 1);
    for (let i = 1; i < a.repeat; i++) {
      const t0 = Date.now();
      try {
        const again = await execute();
        wall.push(Date.now() - t0);
        server.push(again.timing.totalMs);
        const problem = check(again, i + 1);
        printErr(`run ${i + 1}/${a.repeat}: ${again.status}${problem ? ` (${problem.message})` : ""}, server ${again.timing.totalMs != null ? `${Math.round(again.timing.totalMs)}ms` : "-"}, wall ${wall[i]}ms`);
      } catch (err) {
        // the runs so far are kept; after a login / network / gateway error the rest are not started
        const e = err instanceof CliError ? err : new CliError((err as Error).message, { code: "UNHANDLED_EXCEPTION" });
        failures.push({ run: i + 1, code: e.code, message: e.message, status: "ERROR" });
        printErr(`run ${i + 1}/${a.repeat}: ERROR (${e.message})`);
        if (isToolError(err)) break;
        wall.push(Date.now() - t0);
        server.push(null);
      }
    }
    if (run.literalInputs.length > 0) context.warn(literalInputsWarning(run.literalInputs));
    const data: TestMethodData = {
      uuid,
      ranVersion: ranVersionOf(draft),
      verbosity: a.verbose ? "verbose" : "normal",
      success: run.success,
      status: run.status,
      statusCode: run.statusCode,
      output: run.output,
      parsedOutput: run.parsedOutput,
      outputs: run.outputs,
      failedStep: run.failedStep,
      trace: run.trace,
      serviceResults: run.serviceResults,
      timing: run.timing,
    };
    if (run.toleratedFailures.length > 0) data.toleratedFailures = run.toleratedFailures;
    if (run.exitedAt) data.exitedAt = run.exitedAt;
    if (run.literalInputs.length > 0) data.literalInputs = run.literalInputs;
    if (expectations.length > 0 || unevaluated.length > 0) data.expectations = block(evaluateExpectations(run.outputs, expectations, run.outputTypes), unevaluated);
    if (a.repeat > 1) {
      const known = server.filter((x): x is number => x != null);
      const completed = wall.length;
      const threw = failures.filter((f) => f.run > completed).length;
      data.repeat = { runs: a.repeat, completed, passed: completed + threw - failures.length, failed: failures.length, failures, serverMs: known.length ? repeatStats(known) : null, wallMs: repeatStats(wall) };
    }

    if (published && pair) {
      const pub = await runInlineTest(published, values);
      const opts = compareOptions(a);
      data.compare = {
        draftUuid: pair.draftUuid,
        publishedUuid: pair.publishedUuid,
        order: ["draft", "published"],
        ...compareRuns(run, pub, opts),
        ...(a.ignore.length || a.ignoreOrder ? { ignored: { paths: a.ignore, order: a.ignoreOrder } } : {}),
        draft: { status: run.status, statusCode: run.statusCode, timing: run.timing },
        published: { status: pub.status, statusCode: pub.statusCode, outputs: pub.outputs, failedStep: pub.failedStep, ...(pub.toleratedFailures.length > 0 ? { toleratedFailures: pub.toleratedFailures } : {}), trace: pub.trace, timing: pub.timing },
      };
      if (expectations.length > 0) data.compare.published.expectations = block(evaluateExpectations(pub.outputs, expectations, pub.outputTypes));
      if (a.raw) data.raw = { executionResult: run.executionResult, publishedExecutionResult: pub.executionResult };
    } else if (a.raw) {
      data.raw = { executionResult: run.executionResult };
    }

    if (expectFailure) data.expectedFailure = checkExpectedFailure(expectFailure, runOutcome(run));
    if (a.repeat > 1 && failures.length > 0) {
      const { completed } = data.repeat!;
      const notRun = failures.at(-1)!.run > completed ? a.repeat - failures.at(-1)!.run : 0;
      const stopped = notRun > 0 ? `; stopped there, ${notRun} not run` : "";
      const code = failures.find((f) => f.code !== "AD_TEST_EXPECTATION_FAILED")?.code ?? "AD_TEST_EXPECTATION_FAILED";
      return failWithData(code, `${failures.length} of ${a.repeat} runs did not pass: ${failures.map((f) => `run ${f.run}: ${f.message}`).join(" | ")}${stopped}`, data, {
        details: { runs: failures.map(({ run: n, code: c, message }) => ({ run: n, code: c, message })) },
      });
    }
    if (firstProblem) {
      const details = data.expectedFailure && !data.expectedFailure.pass ? { expectedFailure: data.expectedFailure } : firstProblem.failed ? { failed: firstProblem.failed } : undefined;
      return failWithData(firstProblem.code, firstProblem.message, data, details ? { details } : undefined);
    }
    // a case whose assertions were not all evaluated is not a pass
    if (data.expectations?.unevaluated?.length) {
      const u = data.expectations.unevaluated;
      return failWithData(
        "AD_TEST_NOT_CHECKED",
        `${u.length} assertion(s) could not be evaluated locally, so the case is not checked: ${u.join("; ")}. ` +
          "Write them as {output, op, expected} (a path and .size() are allowed) to have them checked.",
        data,
      );
    }
    return ok(data);
  },
  presentHuman(envelope, ui) {
    const raw = envelope.data as TestMethodData | TestCasesData | null;
    if (!raw) return;
    if ("cases" in raw) {
      ui.text(`Ran: ${raw.ranVersion.label} (${raw.ranVersion.uuid})${raw.publishedUuid ? `, then the published copy ${raw.publishedUuid}` : ""}`);
      const comparing = raw.publishedUuid !== undefined;
      ui.table(
        ["Case", "Result", "Status", "Failure", ...(comparing ? ["Published"] : [])],
        raw.cases.map((c) => [
          c.name,
          c.pass ? (c.noChecks ? "PASS (no checks)" : "PASS") : c.error?.tool ? "TOOL ERROR" : "FAIL",
          c.status,
          c.pass ? "" : caseFailure(c),
          ...(comparing ? [c.compare?.identical ? "identical" : `differs: ${c.compare?.mismatches.join(", ") ?? "?"}`] : []),
        ]),
      );
      const s = raw.summary;
      if (comparing) ui.text(`Draft vs published: ${s.identical ?? 0} identical, ${s.different ?? 0} different.`);
      // a failure's summary is the error message the runner prints
      const unchecked = s.noChecks ? ` (${s.noChecks} of them check nothing)` : "";
      if (s.failed === 0) ui.success(`${s.passed}/${s.total} case(s) passed${unchecked}.`);
      return;
    }
    const data = raw;

    ui.text(`Ran: ${data.ranVersion.label} (${data.ranVersion.uuid})`);
    if (data.success) {
      ui.success("Method executed successfully.");
      if (data.exitedAt) {
        const x = data.exitedAt;
        ui.info(`Exited early at step ${x.step} (${x.description}): its exit condition was true${x.code != null ? `, exit code ${x.code}` : ""}. The steps after it did not run.`);
      }
    } else {
      ui.warn("Method execution failed.");
      if (data.failedStep) {
        ui.section("Failed Step");
        ui.table(
          ["Property", "Value"],
          [
            ["Step", data.failedStep.index],
            ["Automation ID", data.failedStep.automationId],
            ["Description", data.failedStep.description],
            ["Summary", failureLine(data.failedStep.parsedError)],
          ],
        );
        ui.text(data.failedStep.parsedError.detail);
      }
    }

    for (const t of data.toleratedFailures ?? []) ui.info(`Step ${t.step} (${t.description}) failed without ending the run: ${t.summary}`);

    ui.section("Outputs");
    const codes = Object.keys(data.outputs);
    if (codes.length === 0) ui.text("(No Output)");
    else ui.table(["Output", "Value"], codes.map((c) => [c, JSON.stringify(data.outputs[c])]));

    const t = data.timing;
    ui.section(`Execution Trace${t.totalMs != null ? ` (server total ${Number(t.totalMs.toFixed(1))}ms)` : ""}`);
    ui.table(
      ["Step", "Automation ID", "Description", "Status", "Total Time", "Error"],
      data.trace.map((step) => [step.step, step.automationId, step.description, step.status, step.totalTime, step.errorSummary ?? ""]),
    );

    if (data.verbosity === "verbose") {
      for (const svc of data.serviceResults) {
        ui.section(`Step ${svc.step}: ${svc.description} [${svc.status}]`);
        if (svc.sql !== undefined) ui.text(`SQL run: ${svc.sql}`);
        // what the step sent (a call step's child inputs); the rendered SQL is printed above
        const sent = (svc.renderedInputs ?? []).filter((i) => svc.sql === undefined || i.rendered !== svc.sql);
        if (sent.length > 0) {
          ui.table(["Input (template)", "Sent"], sent.map((i) => [i.template ?? "", typeof i.rendered === "string" ? i.rendered : JSON.stringify(i.rendered)]));
        }
        if (svc.status === "skipped") ui.text("(skipped — condition not met)");
        else if (svc.status === "dispatched (async)") ui.text("(started async: it runs on, its outputs are not awaited)");
        else if (svc.outputs.length === 0) ui.text("(no outputs)");
        else ui.table(["Output", "Value"], svc.outputs.map((o) => [o.code, JSON.stringify(o.value)]));
      }
    }

    if (data.compare) {
      const c = data.compare;
      ui.section(`Draft vs published (${c.publishedUuid}; the draft ran first)`);
      const ms = (t: RunTiming) => (t.totalMs != null ? `${Math.round(t.totalMs)}ms` : "-");
      ui.text(`Server time: draft ${ms(c.draft.timing)}, published ${ms(c.published.timing)}`);
      if (!c.outputsCompared) ui.text("Both runs failed at the same step with the same error: their partial outputs were not compared.");
      if (c.identical) ui.success(`Identical: status ${c.draft.status}${c.outputsCompared ? `, ${Object.keys(data.outputs).length} output(s) equal` : ""}.`);
      else {
        if (c.draft.status !== c.published.status) ui.warn(`Status differs: draft ${c.draft.status}, published ${c.published.status}.`);
        if (c.mismatches.includes("statusCode")) ui.warn(`HTTP status differs: draft ${c.draft.statusCode ?? "-"}, published ${c.published.statusCode ?? "-"}.`);
        if (c.mismatches.includes("failedStep")) {
          const f = (x: { failedStep: FailedStep | null; toleratedFailures?: ToleratedFailure[] }) => {
            const t = x.toleratedFailures?.[0];
            return x.failedStep ? `step ${x.failedStep.index}: ${failureLine(x.failedStep.parsedError)}` : t ? `step ${t.step} (tolerated): ${t.summary}` : "none";
          };
          ui.warn(`Failing step differs: draft ${f(data)}, published ${f(c.published)}.`);
        }
        if (c.differences.length > 0) {
          ui.table(["Output", "Draft", "Published"], c.differences.map((d) => [d.output, JSON.stringify(d.draft), JSON.stringify(d.published)]));
        }
      }
    }

    if (data.repeat) {
      const r = data.repeat;
      const line = (x: RepeatStats | null) => (x ? `min ${Math.round(x.min)}ms, median ${Math.round(x.median)}ms, max ${Math.round(x.max)}ms` : "-");
      ui.section(`Repeat (${r.runs} runs)`);
      if (r.failed === 0) ui.success(`${r.passed}/${r.runs} runs passed.`);
      else for (const f of r.failures) ui.error(`Run ${f.run}: ${f.message}`);
      ui.text(`Server time: ${line(r.serverMs)}`);
      ui.text(`Wall time:   ${line(r.wallMs)}`);
    }

    if (data.expectations) {
      const x = data.expectations;
      ui.section("Expectations");
      for (const r of x.results) {
        if (r.pass) ui.success(`PASS  ${r.expectation}`);
        else ui.error(`FAIL  ${r.expectation}  — ${r.reason}`);
      }
      for (const u of x.unevaluated ?? []) ui.warn(`NOT CHECKED  ${u} (wi-impl cannot evaluate it locally)`);
      ui.text(`${x.passed}/${x.total} passed`);
    }
    if (data.expectedFailure) {
      const f = data.expectedFailure;
      if (f.pass) ui.success(`PASS  refused as expected (status ${f.actual.status ?? "-"}: ${f.actual.message ?? ""})`);
      else ui.error(`FAIL  ${f.reason}`);
    }

    if (data.raw) {
      ui.section("Raw Data");
      ui.object(data.raw);
    }
  },
};

export default command;
