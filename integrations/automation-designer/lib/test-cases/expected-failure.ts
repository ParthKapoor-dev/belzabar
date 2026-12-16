// A test case that expects the method to refuse (A15): `expect: {status?, message?}` in the
// case file. Such a case passes when the run FAILS with that HTTP status and a failure
// message containing that text, and fails when the method succeeds or refuses otherwise.
//
// The server cannot score it (live 2026-12-16: the AD screen's scoring route,
// POST /chain/test/execute/{uuid}, answers a refused run with HTTP 400 and evaluates no
// assertion), so wi-impl scores it (`run-suite --wait`, `ad test --case`). It is stored with
// the case as one assertion that is never true, `#{'expected failure'} eq '{"status":400,…}'`:
// the suite keeps it, wi-impl reads it back into `expect`, and the server's own run scores a
// run that succeeds as FAIL (a refusal is ERROR there either way).

import { CliError, isObj } from "@belzabar/core";

export interface ExpectedFailure {
  /** The HTTP status the run answers (the failing step's exit code: 400, 403, …). */
  status?: number;
  /** Text the failure message contains. */
  message?: string;
}

const SENTINEL = "expected failure";
const SENTINEL_RE = /^\s*#\{\s*'expected failure'\s*\}\s+eq\s+'((?:[^']|'')*)'\s*$/;

/** Validate a case file's `expect` (AD_TESTCASE_INVALID naming `where`). */
export function parseExpectedFailure(v: unknown, where: string): ExpectedFailure {
  const bad = (why: string) => new CliError(`${where}: ${why}`, { code: "AD_TESTCASE_INVALID" });
  if (!isObj(v)) throw bad('"expect" must be an object {status?, message?}');
  const unknown = Object.keys(v).filter((k) => k !== "status" && k !== "message");
  if (unknown.length > 0) throw bad(`"expect" takes status and message only (got ${unknown.join(", ")})`);
  const out: ExpectedFailure = {};
  if (v.status !== undefined) {
    if (typeof v.status !== "number" || !Number.isInteger(v.status) || v.status < 100 || v.status > 599) throw bad('"expect.status" must be an HTTP status (e.g. 400)');
    out.status = v.status;
  }
  if (v.message !== undefined) {
    if (typeof v.message !== "string" || !v.message) throw bad('"expect.message" must be non-empty text');
    out.message = v.message;
  }
  if (out.status === undefined && out.message === undefined) throw bad('"expect" needs a status, a message or both');
  return out;
}

/** The stored form: an advance-mode assertion that is never true. */
export function expectedFailureToWire(e: ExpectedFailure): Record<string, unknown> {
  const json = JSON.stringify({ ...(e.status !== undefined ? { status: e.status } : {}), ...(e.message !== undefined ? { message: e.message } : {}) });
  return { mode: "advance", conditionExpression: `#{'${SENTINEL}'} eq '${json.replace(/'/g, "''")}'`, conditions: null };
}

/** The expectation a stored assertion carries, or null when it is an ordinary assertion. */
export function expectedFailureFromWire(w: Record<string, unknown>): ExpectedFailure | null {
  const expr = typeof w.conditionExpression === "string" ? w.conditionExpression : "";
  const m = SENTINEL_RE.exec(expr);
  if (!m) return null;
  try {
    return parseExpectedFailure(JSON.parse(m[1]!.replace(/''/g, "'")), "stored expected failure");
  } catch {
    return null;
  }
}

export interface ExpectedFailureResult {
  expected: ExpectedFailure;
  pass: boolean;
  /** What the run did: its HTTP status and failure message (null when it succeeded). */
  actual: { failed: boolean; status: number | null; message: string | null; detail?: string };
  reason?: string;
}

const describe = (e: ExpectedFailure): string =>
  [e.status !== undefined ? `status ${e.status}` : "", e.message !== undefined ? `a message containing '${e.message}'` : ""].filter(Boolean).join(" and ");

/** Score a run against an expected failure. */
export function checkExpectedFailure(e: ExpectedFailure, actual: ExpectedFailureResult["actual"]): ExpectedFailureResult {
  const base = { expected: e, actual };
  if (!actual.failed) return { ...base, pass: false, reason: `expected a refusal with ${describe(e)}, but the method succeeded` };
  const problems: string[] = [];
  if (e.status !== undefined && actual.status !== e.status) problems.push(`status ${actual.status ?? "(none)"}`);
  if (e.message !== undefined && ![actual.message, actual.detail].some((t) => t?.includes(e.message!))) problems.push(`message '${actual.message ?? ""}'`);
  if (problems.length === 0) return { ...base, pass: true };
  return { ...base, pass: false, reason: `expected a refusal with ${describe(e)}, got ${problems.join(" and ")}` };
}

/** A run's outcome for {@link checkExpectedFailure}: from a test run, or from the error a run threw. */
export function runOutcome(run: { success: boolean; statusCode: number | null; failedStep: { parsedError: { summary: string; detail: string } } | null }): ExpectedFailureResult["actual"] {
  if (run.success) return { failed: false, status: run.statusCode, message: null };
  const err = run.failedStep?.parsedError;
  if (!err) return { failed: true, status: run.statusCode, message: null };
  return { failed: true, status: run.statusCode, message: err.summary, ...(err.detail && err.detail !== err.summary ? { detail: err.detail } : {}) };
}

/** A thrown run error (e.g. the route's own 400 for a missing mandatory input) as an outcome. */
export function errorOutcome(err: unknown): ExpectedFailureResult["actual"] {
  const status = err instanceof CliError && isObj(err.details) && typeof err.details.status === "number" ? err.details.status : null;
  return { failed: true, status, message: err instanceof Error ? err.message : String(err) };
}
