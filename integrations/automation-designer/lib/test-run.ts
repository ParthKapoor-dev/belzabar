// One inline test run (`POST /chain/test`) of a fetched V1 method, reduced to
// what `ad test` reports: status, per-step trace, and the method outputs as a
// {code: value} map (what `--expect` and `--compare-published` compare).
//
// The body is the method as fetched (test-before-save), so the same function
// runs a DRAFT and its PUBLISHED copy with identical inputs.

import { CliError, isObj, own, readJsonOrNull } from "@belzabar/core";
import { methodUuidKey } from "@belzabar/core/platform";
import { testMethodMultipart } from "./api/v1";
import { decodeBase64Strict } from "./base64";
import { exactNumbers } from "./decimal";
import { ErrorParser, UNEVALUATED, detectJavaException, endingFailure, type ParsedError } from "./error-parser";
import { ServiceHydrator } from "./hydrator";
import { executionError } from "./exec-error";
import { splitLocalFiles } from "./input-collector";
import { buildV1TestPayload, stepAutomationId, v1TestFormData } from "./payload-builder";
import { sqlDatabaseMessage } from "./sql/result";
import type { HydratedMethod, ParsedStep, StepInput } from "./types/common";
import type { V1RawMethodResponse } from "./types/v1-wire";

/**
 * A step's status in a test run. An async step is never awaited: the server may report it
 * "not executed" although it was started, so it is `dispatched (async)` unless it failed.
 */
type StepStatus = "success" | "failed" | "skipped" | "dispatched (async)";

export interface ServiceTraceRow {
  /** The step's orderIndex (as `ad show` numbers it). */
  step: number;
  automationId: string;
  description: string;
  status: StepStatus;
  /** Display form of timeMs (`26ms`), or `-` when the server gave no time (a skipped step). */
  totalTime: string;
  /** Step time in milliseconds, as a number; null when the server gave none. */
  timeMs: number | null;
  /** The step loops: its time covers every iteration (the trace has no iteration count). */
  loop?: true;
  /** The step runs async: it is started, not awaited. */
  async?: true;
  errorSummary?: string;
}

export interface ServiceResult {
  step: number;
  automationId: string | number;
  description: string;
  status: StepStatus;
  outputs: Array<{ code: string; value: unknown }>;
  /** db_service steps: the SQL the server ran, with every #{…} filled in. */
  sql?: string;
  /** Each step input the server rendered: the template and the value it became. */
  renderedInputs?: Array<{ template: string | null; rendered: unknown }>;
}

/** Server-side times of the run, in milliseconds (`executionStatus.executionTime` / `totalExecutionTime`). */
export interface RunTiming {
  executionMs: number | null;
  totalMs: number | null;
}

export interface FailedStep {
  index: number;
  automationId: string;
  description: string;
  parsedError: ParsedError;
  /** HTTP status the step failed with (its exit code: 403, 422, …), when the server gives one. */
  statusCode?: number;
  /** What wi-impl knows about a failure the platform gave no reason for. */
  hint?: string;
}

/** A failure on one line. "Database Error" says nothing by itself: the database's own message goes with it. */
export function failureLine(e: ParsedError): string {
  const cause = e.type === "DB" ? sqlDatabaseMessage(e.detail).split("\n")[0]!.trim() : "";
  if (!cause) return e.summary;
  return `${e.summary}: ${cause.length > 300 ? `${cause.slice(0, 300)}…` : cause}`;
}

const GENERIC_FAILURE = /something went wrong|failed to execute automation/i;

/**
 * The platform's reasonless "Something went wrong. Failed to execute automation!": seen on the test
 * route at a database step (a plain select) while the same run through `ad run` worked, failing for
 * every case in the morning and passing in the afternoon. It could not be reproduced on demand.
 */
function genericFailureHint(err: ParsedError, step: ParsedStep | undefined): string | undefined {
  if (!GENERIC_FAILURE.test(`${err.summary}\n${err.detail}`)) return undefined;
  const db = step?.kind === "SQL" ? ` (a database step${step.account?.name ? ` on account ${step.account.name}` : ""})` : "";
  return (
    `The platform gave no reason${db}. This error has been seen on ad test's route while the same run through ad run worked, ` +
    "and passing again later (an account or connection problem on the server, not the method): retry, or run it with ad run."
  );
}

/** A step the platform ran with a `#{…}` it could not evaluate left in as text. */
export interface LiteralInput {
  step: number;
  description: string;
  /** The inputs holding an expression that did not render, as written; empty when the method body does not show them. */
  inputs: string[];
}

/** A step that failed without ending the run (its exit on failure is off). */
export interface ToleratedFailure {
  step: number;
  description: string;
  summary: string;
}

/** The step whose conditional exit (`exitIf`) ended the run: the steps after it did not run. */
export interface ExitedAt {
  step: number;
  description: string;
  /** The exit's configured code. The run itself still answers HTTP 200. */
  code: number | string | null;
}

export interface TestRun {
  success: boolean;
  status: "SUCCESS" | "FAILED";
  /** HTTP status of the run (`executionStatus.statusCode`): what `ad run` would answer, e.g. 403 for a refusal. */
  statusCode: number | null;
  /** First method output's raw test result (kept for compatibility). */
  output: unknown;
  parsedOutput: unknown;
  /** Every method output: code → value (JSON text parsed). */
  outputs: Record<string, unknown>;
  /** Declared type of each method output, by code. */
  outputTypes: Record<string, string>;
  /** The step that ended a failed run; null when the run succeeded. */
  failedStep: FailedStep | null;
  /** What --compare-published compares: the failed step, else (on a run that succeeded) the first tolerated failure. */
  failurePoint: { step: number; summary: string } | null;
  /** The steps that failed without ending the run. */
  toleratedFailures: ToleratedFailure[];
  /** Why the run failed, as the run itself reports it. */
  failure: ParsedError | null;
  /** Steps that ran with an input sent as its literal text, because a `#{…}` in it could not be evaluated. */
  literalInputs: LiteralInput[];
  /** The conditional exit that ended the run, as the response reports it; null when none did. */
  exitedAt: ExitedAt | null;
  trace: ServiceTraceRow[];
  serviceResults: ServiceResult[];
  timing: RunTiming;
  executionResult: Record<string, unknown>;
}

function parseOutput(testResult: unknown): unknown {
  if (typeof testResult !== "string") return testResult;
  const trimmed = testResult.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.parse(testResult, exactNumbers);
    } catch {
      return testResult;
    }
  }
  return testResult;
}

/**
 * The method step a test-response row belongs to: by position (the response
 * lists steps in order), confirmed by automationId when both carry one, else
 * the first step with that automationId. Falls back to the row itself.
 */
export function matchStep(steps: ParsedStep[], svc: Record<string, unknown>, idx: number): { step: number; description: string } {
  const { step, description } = matchParsedStep(steps, svc, idx);
  return { step, description };
}

function matchParsedStep(steps: ParsedStep[], svc: Record<string, unknown>, idx: number): { step: number; description: string; hit?: ParsedStep } {
  const ordered = [...steps].sort((a, b) => a.orderIndex - b.orderIndex);
  const aid = stepAutomationId(svc);
  const sameId = (s: ParsedStep | undefined) => !!s && (!aid || !s.automationId || String(s.automationId).trim() === aid);
  let hit: ParsedStep | undefined = ordered[idx];
  if (!sameId(hit)) hit = aid ? ordered.find((s) => String(s.automationId ?? "").trim() === aid) : undefined;
  const own = typeof svc.description === "string" && svc.description ? svc.description : undefined;
  return {
    step: hit?.orderIndex ?? idx + 1,
    description: hit?.description || own || "Service",
    hit,
  };
}

/** Method outputs of a test response: `outputs[].code` → parsed `testResult`. */
export function outputsMap(result: Record<string, unknown>): Record<string, unknown> {
  const map: Record<string, unknown> = {};
  for (const o of Array.isArray(result.outputs) ? result.outputs : []) {
    if (!o || typeof o !== "object") continue;
    const row = o as Record<string, unknown>;
    const code = typeof row.code === "string" ? row.code : typeof row.outputCode === "string" ? row.outputCode : null;
    // the test route sends no testResult for an empty or null output: keep the key, as null
    if (code) map[code] = row.testResult === undefined ? null : parseOutput(row.testResult);
  }
  return map;
}

type Svc = Record<string, any>;

/**
 * The failure status of each response row, or null. A step whose `#{…}` could not be evaluated
 * often reports success in its own row: only the run's `failingSteps` / `failingStepsStatuses`
 * name it (live 2026-12-29), so a row they list is failed too.
 */
function failureStatuses(services: Svc[], run: Svc | undefined): Array<Svc | null> {
  const listed: unknown[] = Array.isArray(run?.failingSteps) ? run.failingSteps : [];
  const statuses: Svc[] = Array.isArray(run?.failingStepsStatuses) ? run.failingStepsStatuses.filter(isObj) : [];
  return services.map((svc, idx) => {
    if (svc.executionStatus?.failed) return svc.executionStatus;
    const n = svc.orderIndex ?? svc.executionStatus?.stepIndex ?? idx + 1;
    if (!listed.includes(n)) return null;
    return statuses.find((s) => s.stepIndex === n) ?? { failed: true, message: run?.message, statusCode: run?.statusCode };
  });
}

/** The step's inputs, as written, that hold an expression and did not render. */
function unrenderedInputs(step: ParsedStep | undefined, rendered: Rendered[]): string[] {
  const done = new Set(rendered.map((r) => r.template));
  const out: string[] = [];
  const walk = (list: StepInput[] | undefined) => {
    for (const i of list ?? []) {
      const text = i.encodingType === "BASE_64" && i.value ? decodeBase64Strict(i.value) ?? i.value : i.value;
      if (text?.includes("#{") && !done.has(i.value) && !done.has(text)) out.push(text);
      walk(i.mappings);
    }
  };
  walk(step?.inputs);
  return out;
}

function stepStatus(svc: Svc, failure: Svc | null, step?: ParsedStep): StepStatus {
  if (failure) return "failed";
  if (step?.runAsync) return "dispatched (async)";
  if (!svc.executionStatus || svc.executionStatus.executed === false) return "skipped";
  return "success";
}

const UNIT_MS: Record<string, number> = { milliseconds: 1, ms: 1, seconds: 1000, s: 1000, microseconds: 1e-3, nanoseconds: 1e-6 };

/** An `{time, unit}` as milliseconds; null when absent or not a number. */
function toMs(et: unknown): number | null {
  if (!et || typeof et !== "object") return null;
  const { time, unit } = et as { time?: unknown; unit?: unknown };
  if (typeof time !== "number" || !Number.isFinite(time)) return null;
  return time * (own(UNIT_MS, typeof unit === "string" ? unit : "milliseconds") ?? 1);
}

/**
 * A step's time in ms. A loop step's time comes in nanoseconds labelled "milliseconds"
 * (live: 4416738 "ms" for a 3-iteration echo loop in a 400 ms run), so a loop step whose time
 * is longer than the whole run is read as nanoseconds.
 */
function stepMs(svc: Svc, step: ParsedStep | undefined, runMs: number | null): number | null {
  const ms = toMs(svc.executionStatus?.executionTime);
  if (ms == null) return null;
  if (step?.repeatStepExecution && runMs != null && ms > runMs) return ms / 1e6;
  return ms;
}

function msText(ms: number | null): string {
  return ms == null ? "-" : `${Number(ms.toFixed(3))}ms`;
}

type Rendered = { template: string | null; rendered: unknown };

/** Every leaf of a step's input mappings the server rendered (`testResult`). */
function renderedInputs(svc: Svc): Rendered[] {
  const out: Rendered[] = [];
  const walk = (list: unknown) => {
    if (!Array.isArray(list)) return;
    for (const m of list as Svc[]) {
      if (!m || typeof m !== "object") continue;
      if (m.testResult !== undefined) out.push({ template: typeof m.value === "string" ? m.value : null, rendered: m.testResult });
      walk(m.mappings);
    }
  };
  walk(svc.mappings);
  return out;
}

/** The rendered SQL of a db_service step: the input whose template is the step's SQL (or its only rendered text). */
function renderedSql(step: ParsedStep | undefined, inputs: Rendered[]): string | undefined {
  if (step?.kind !== "SQL") return undefined;
  const texts = inputs.filter((i) => typeof i.rendered === "string");
  const hit = texts.find((i) => i.template?.trim() === step.sql.trim()) ?? (texts.length === 1 ? texts[0] : undefined);
  return hit ? (hit.rendered as string) : undefined;
}

const TEST_PATH = "/rest/api/automation/chain/test";

/**
 * Run a fetched V1 method inline with `values` as its inputs' test values. A FILE input given
 * as a local file is uploaded as a multipart part named by the input, as the AD screen does.
 */
export async function runInlineTest(hydrated: HydratedMethod, values: Record<string, unknown>): Promise<TestRun> {
  const rawMethod = hydrated.raw as V1RawMethodResponse;
  const { files, rest } = splitLocalFiles(values);
  const payload = await buildV1TestPayload(rawMethod, rest);
  const form = v1TestFormData(payload);
  for (const [code, f] of files) form.append(code, f.part());
  const resultRes = await testMethodMultipart(form);
  if (!resultRes.ok) {
    throw await executionError(resultRes, { code: "TEST_EXECUTION_FAILED", label: "Execution failed", path: TEST_PATH, tag: "ad-test" });
  }
  const result = (await readJsonOrNull<Record<string, unknown>>(resultRes, { path: TEST_PATH })) ?? {};

  // Java exception body — the backend answers 200 with a thrown exception
  // object when a chain fails to compile.
  const javaExc = detectJavaException(result);
  if (javaExc) {
    if (javaExc.badAutomationApiId) {
      const badId = javaExc.badAutomationApiId;
      const badStep = hydrated.parsedSteps.find((s) => String(s.automationId) === badId);
      const def = await ServiceHydrator.getDefinition(badId).catch(() => null);
      const systemLabel = def?.automationAPI?.automationSystem?.label;
      const isRemote = def?.automationAPI?.automationSystem?.remote;
      let hint = "";
      if (badStep) hint += ` — step [${badStep.orderIndex}]: "${badStep.description ?? badStep.automationId}"`;
      if (isRemote && systemLabel) hint += ` uses remote system "${systemLabel}" which cannot be compiled in test mode`;
      else if (systemLabel) hint += ` (${systemLabel})`;
      throw new CliError(`${javaExc.message}${hint}`, { code: "BACKEND_COMPILATION_ERROR" });
    }
    const detail = javaExc.causeMessage ? `${javaExc.message}: ${javaExc.causeMessage}` : javaExc.message;
    throw new CliError(detail, { code: "BACKEND_COMPILATION_ERROR" });
  }

  const services: Svc[] = Array.isArray(result.services) ? (result.services as Svc[]) : [];
  // the test response omits step descriptions and orderIndex — join each row to the method's own steps.
  const stepFor = (svc: Svc, idx: number) => matchParsedStep(hydrated.parsedSteps, svc, idx);
  const execStatus = result.executionStatus as Record<string, unknown> | undefined;
  const timing: RunTiming = { executionMs: toMs(execStatus?.executionTime), totalMs: toMs(execStatus?.totalExecutionTime) };
  const runMs = timing.totalMs ?? timing.executionMs;
  const failures = failureStatuses(services, execStatus);
  const failing = failures.flatMap((f, i) => (f ? [i] : []));
  const failedIdx = failing[execStatus?.failed ? endingFailure(failing.map((i) => failures[i]!.message), execStatus.message) : 0] ?? -1;
  let failedStep: FailedStep | null = null;
  if (failedIdx >= 0) {
    const failedSvc = services[failedIdx]!;
    const status = failures[failedIdx]!;
    const meta = stepFor(failedSvc, failedIdx);
    failedStep = {
      index: meta.step,
      automationId: failedSvc.automationId,
      description: meta.description,
      parsedError: ErrorParser.parse(status),
      ...(typeof status.statusCode === "number" ? { statusCode: status.statusCode } : {}),
    };
    const hint = genericFailureHint(failedStep.parsedError, meta.hit);
    if (hint) failedStep.hint = hint;
  }

  // an unevaluated input is not tolerated: it fails the run too (literalInputs lists those steps)
  const toleratedFailures: ToleratedFailure[] = failing
    .filter((i) => !(execStatus?.failed && (i === failedIdx || failures[i]!.message === UNEVALUATED)))
    .map((i) => {
      const { step, description } = stepFor(services[i]!, i);
      return { step, description, summary: failureLine(ErrorParser.parse(failures[i])) };
    });

  const trace: ServiceTraceRow[] = services.map((svc, idx) => {
    const meta = stepFor(svc, idx);
    const timeMs = stepMs(svc, meta.hit, runMs);
    const row: ServiceTraceRow = {
      step: meta.step,
      automationId: svc.automationId,
      description: meta.description,
      status: stepStatus(svc, failures[idx]!, meta.hit),
      totalTime: msText(timeMs),
      timeMs,
      errorSummary: failures[idx] ? failureLine(ErrorParser.parse(failures[idx])) : undefined,
    };
    if (meta.hit?.repeatStepExecution) row.loop = true;
    if (meta.hit?.runAsync) row.async = true;
    return row;
  });

  const serviceResults: ServiceResult[] = services.map((svc, idx) => {
    const meta = stepFor(svc, idx);
    const rendered = renderedInputs(svc);
    const sr: ServiceResult = {
      step: meta.step,
      automationId: svc.automationId,
      description: meta.description,
      status: stepStatus(svc, failures[idx]!, meta.hit),
      outputs: ((svc.outputs || []) as Svc[])
        .filter((o) => o.testResult !== undefined)
        .map((o) => ({ code: o.code, value: parseOutput(o.testResult) })),
    };
    const sql = renderedSql(meta.hit, rendered);
    if (sql !== undefined) sr.sql = sql;
    if (rendered.length > 0) sr.renderedInputs = rendered;
    return sr;
  });

  const literalInputs: LiteralInput[] = services.flatMap((svc, idx) => {
    if (failures[idx]?.message !== UNEVALUATED) return [];
    const meta = stepFor(svc, idx);
    return [{ step: meta.step, description: meta.description, inputs: unrenderedInputs(meta.hit, renderedInputs(svc)) }];
  });

  // the response carries each exit condition's result ("true" / "false"): nothing is inferred from skipped steps
  const exitIdx = services.findIndex((svc) => String(svc.forceReturnTestConditionResult) === "true");
  let exitedAt: ExitedAt | null = null;
  if (exitIdx >= 0) {
    const meta = stepFor(services[exitIdx]!, exitIdx);
    exitedAt = { step: meta.step, description: meta.description, code: meta.hit?.forceReturnStatusCode ?? null };
  }

  const outputsArr = Array.isArray(result.outputs) ? (result.outputs as Svc[]) : [];
  const output = outputsArr[0]?.testResult ?? null;
  const success = !execStatus?.failed;
  return {
    success,
    status: success ? "SUCCESS" : "FAILED",
    statusCode: typeof execStatus?.statusCode === "number" ? execStatus.statusCode : null,
    output,
    parsedOutput: parseOutput(output),
    outputs: outputsMap(result),
    outputTypes: Object.fromEntries(hydrated.outputs.map((o) => [o.code, String(o.type ?? "")])),
    failedStep: success ? null : failedStep,
    failurePoint: failedStep && { step: failedStep.index, summary: failedStep.parsedError.summary },
    toleratedFailures,
    failure: !success && execStatus?.message ? ErrorParser.parse(execStatus) : null,
    literalInputs,
    exitedAt,
    trace,
    serviceResults,
    timing,
    executionResult: result,
  };
}

// ── draft vs published ────────────────────────────────────────────

export interface OutputDifference {
  output: string;
  draft: unknown;
  published: unknown;
}

export function canonical(v: unknown): string {
  const sort = (x: unknown): unknown =>
    Array.isArray(x)
      ? x.map(sort)
      : x && typeof x === "object"
        ? Object.fromEntries(Object.keys(x as object).sort().map((k) => [k, sort((x as Record<string, unknown>)[k])]))
        : x;
  return JSON.stringify(sort(v)) ?? "undefined";
}

/** Output-by-output differences between a draft run and a published run. */
export function diffOutputs(draft: Record<string, unknown>, published: Record<string, unknown>): OutputDifference[] {
  const keys = [...new Set([...Object.keys(draft), ...Object.keys(published)])].sort();
  const out: OutputDifference[] = [];
  for (const k of keys) {
    if (canonical(draft[k]) !== canonical(published[k])) out.push({ output: k, draft: draft[k], published: published[k] });
  }
  return out;
}

/**
 * The draft/published pair for a method uuid: a DRAFT names its published
 * copy in `referenceId`, a PUBLISHED method names its draft there.
 */
export function counterpart(method: HydratedMethod): { draftUuid: string; publishedUuid: string } | null {
  const ref = methodUuidKey(method.referenceId ?? "");
  const own = methodUuidKey(method.uuid);
  if (!ref) return null;
  if (method.state === "DRAFT") return { draftUuid: own, publishedUuid: ref };
  if (method.state === "PUBLISHED") return { draftUuid: ref, publishedUuid: own };
  return null;
}
