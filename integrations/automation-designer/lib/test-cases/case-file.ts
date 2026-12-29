// AD test cases: the UI wire encoding ↔ a git-friendly case file.
//
// Wire (what `POST /chain/testcases/{chainUuid}` takes and the suite GET
// returns — api-endpoints.md §8.2, live 2026-09-29):
//   { name, description, inputs: [{fieldCode, value, defaultValue}],
//     assertions: [{mode:"advance", conditionExpression:"#{out} eq 'x'", conditions:null}] }
//   value/defaultValue are JSON TEXT of a wrapper {"value": <actual>} (plus
//   `properties` for some OBJECT/ARRAY inputs). The store is jsonb, so the
//   text comes back re-spaced (`{"value": "x"}`): compare decoded, never bytes.
//   `conditions: null` is dropped on read. Server-owned: ids, createdBy/On,
//   updatedBy/On, testCaseId, testSuiteId. `active:false` hides the case from
//   the suite GET (a soft delete), so case files carry no `active`.
//
// Case file (one per test case; stable key order; env-free — no ids):
//   { name, description, inputs: {fieldCode: actual},
//     inputExtras?: {fieldCode: {defaultValue?, wrapper?, raw?}},
//     expect?: {status?, message?},   (an expected failure: ./expected-failure.ts)
//     assertions: [{output, op, expected} | {expression, mode?, conditions?}] }

import { CliError, isObj, type Obj } from "@belzabar/core";
import { assertionFromExpectation, assertionFromWire, assertionToWire, assertionValueProblem, assertOp, isStructured, parseExpectation, type CaseAssertion } from "./expect";
import { expectedFailureFromWire, expectedFailureToWire, parseExpectedFailure, type ExpectedFailure } from "./expected-failure";

interface InputExtra {
  /** Stored defaultValue, when it differs from the value. */
  defaultValue?: unknown;
  /** Extra wrapper keys besides `value` (e.g. `properties`). */
  wrapper?: Record<string, unknown>;
  /** The stored value is not a `{"value": …}` wrapper: `inputs[fc]` is the verbatim text. */
  raw?: true;
}

export interface CaseFile {
  name: string;
  description: string;
  inputs: Record<string, unknown>;
  inputExtras?: Record<string, InputExtra>;
  /** The method is expected to refuse (A15): stored as a never-true assertion, scored by wi-impl. */
  expect?: ExpectedFailure;
  assertions: CaseAssertion[];
}


/** Recursively sort object keys (stable files, order-insensitive compare). */
function sortKeys(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortKeys);
  if (!isObj(v)) return v;
  const out: Obj = {};
  for (const k of Object.keys(v).sort()) out[k] = sortKeys(v[k]);
  return out;
}

/** Decode a stored wrapper; `null` when it is not `{"value": …}` JSON text. */
function decodeWrapper(stored: unknown): { value: unknown; wrapper?: Obj } | null {
  if (typeof stored !== "string") return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    return null;
  }
  if (!isObj(parsed) || !Object.prototype.hasOwnProperty.call(parsed, "value")) return null;
  const { value, ...rest } = parsed;
  return Object.keys(rest).length > 0 ? { value, wrapper: rest } : { value };
}

function encodeWrapper(value: unknown, wrapper?: Obj): string {
  return JSON.stringify({ value, ...(wrapper ?? {}) });
}

/** An input a case stores more than once (live: the suite store keeps every row it is given, one fieldCode or not). */
export interface DuplicateInput {
  key: string;
  /** The value the case file keeps: the first row holding a value (`{"value": …}`), else the first row. */
  kept: unknown;
  /** The other rows' stored values (verbatim). */
  dropped: unknown[];
}

const fieldCodeOf = (row: Obj): string => (typeof row.fieldCode === "string" ? row.fieldCode : "");

/** One stored row per fieldCode (sorted by fieldCode), and the inputs stored more than once. */
function pickInputRows(wire: Obj): { rows: Obj[]; duplicates: DuplicateInput[] } {
  const rows = (Array.isArray(wire.inputs) ? wire.inputs : []).filter(isObj);
  const byCode = new Map<string, Obj[]>();
  for (const row of rows) byCode.set(fieldCodeOf(row), [...(byCode.get(fieldCodeOf(row)) ?? []), row]);
  const picked: Obj[] = [];
  const duplicates: DuplicateInput[] = [];
  for (const fc of [...byCode.keys()].sort((a, b) => a.localeCompare(b))) {
    const all = byCode.get(fc)!;
    const keep = all.find((r) => decodeWrapper(r.value) !== null) ?? all[0]!;
    picked.push(keep);
    if (all.length > 1) {
      const dec = decodeWrapper(keep.value);
      duplicates.push({ key: fc, kept: dec ? dec.value : (keep.value ?? null), dropped: all.filter((r) => r !== keep).map((r) => r.value ?? null) });
    }
  }
  return { rows: picked, duplicates };
}

/** The inputs a stored case holds more than once (the case file keeps one value each: {@link DuplicateInput}). */
export function duplicateInputs(wire: unknown): DuplicateInput[] {
  return pickInputRows(isObj(wire) ? wire : {}).duplicates;
}

/** A test case as the server stores it → the case file (one value per input: see {@link duplicateInputs}). */
export function caseFromWire(wire: unknown): CaseFile {
  const w = isObj(wire) ? wire : {};
  const inputs: Obj = {};
  const extras: Record<string, InputExtra> = {};
  for (const row of pickInputRows(w).rows) {
    const fc = fieldCodeOf(row);
    const dec = decodeWrapper(row.value);
    const extra: InputExtra = {};
    if (dec) {
      inputs[fc] = sortKeys(dec.value);
      if (dec.wrapper) extra.wrapper = sortKeys(dec.wrapper) as Obj;
    } else {
      inputs[fc] = row.value ?? null;
      extra.raw = true;
    }
    if (row.defaultValue !== undefined && row.defaultValue !== null && row.defaultValue !== row.value) {
      const d = decodeWrapper(row.defaultValue);
      const same = dec && d && JSON.stringify(sortKeys(d)) === JSON.stringify(sortKeys(dec));
      if (!same) extra.defaultValue = d ? sortKeys(d.value) : row.defaultValue;
    }
    if (Object.keys(extra).length > 0) extras[fc] = extra;
  }
  const assertions: CaseAssertion[] = [];
  let expect: ExpectedFailure | undefined;
  for (const a of (Array.isArray(w.assertions) ? w.assertions : []).filter(isObj)) {
    const failure = expect ? null : expectedFailureFromWire(a);
    if (failure) expect = failure;
    else assertions.push(assertionFromWire(a));
  }
  const file: CaseFile = {
    name: typeof w.name === "string" ? w.name : "",
    description: typeof w.description === "string" ? w.description : "",
    inputs,
    assertions,
  };
  if (Object.keys(extras).length > 0) file.inputExtras = extras;
  if (expect) file.expect = expect;
  return file;
}

/** The case file → the UI-compatible create/update body. */
export function caseToWire(c: CaseFile): Obj {
  const inputs = Object.keys(c.inputs).sort().map((fc) => {
    const extra = c.inputExtras?.[fc] ?? {};
    const value = extra.raw ? c.inputs[fc] : encodeWrapper(c.inputs[fc], extra.wrapper);
    const defaultValue = extra.defaultValue === undefined ? value : extra.raw ? extra.defaultValue : encodeWrapper(extra.defaultValue, extra.wrapper);
    return { fieldCode: fc, value, defaultValue };
  });
  const assertions = c.assertions.map(assertionToWire);
  if (c.expect) assertions.push(expectedFailureToWire(c.expect));
  return { name: c.name, description: c.description, inputs, assertions };
}

/**
 * The inputs a case runs with, the way the AD screen runs it: an input stored
 * without a `{"value": …}` wrapper (the platform's `{}` for "no value", which a
 * save writes into every case that did not set it) or with a null value is
 * sent as null, never as the text "{}".
 */
export function runnableInputs(c: CaseFile): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(c.inputs)) out[k] = c.inputExtras?.[k]?.raw && isNoValue(v) ? null : v;
  return out;
}

/** A raw stored value that means "no value": null, empty, or a JSON object with no `value` key (`{}`). */
function isNoValue(v: unknown): boolean {
  if (v === null || v === undefined) return true;
  if (typeof v !== "string") return false;
  if (!v.trim()) return true;
  try {
    const parsed: unknown = JSON.parse(v);
    return isObj(parsed) && !Object.prototype.hasOwnProperty.call(parsed, "value");
  } catch {
    return false;
  }
}

/** Canonical JSON (stable key order) for comparing two case files. */
function canon(v: unknown): string {
  return JSON.stringify(sortKeys(v));
}

/** Fields that differ between two case files (`[]` = the same test case). */
export function diffCases(a: CaseFile, b: CaseFile): Array<"name" | "description" | "inputs" | "assertions"> {
  const out: Array<"name" | "description" | "inputs" | "assertions"> = [];
  if (a.name !== b.name) out.push("name");
  if ((a.description ?? "") !== (b.description ?? "")) out.push("description");
  if (canon([a.inputs, a.inputExtras ?? {}]) !== canon([b.inputs, b.inputExtras ?? {}])) out.push("inputs");
  // the server may return a case's assertions in another order: compare them as a set
  // (an expected failure is stored as one of them)
  const set = (x: CaseFile) => [...x.assertions.map(canon).sort(), canon(x.expect ?? null)];
  if (canon(set(a)) !== canon(set(b))) out.push("assertions");
  return out;
}

/** Stable, human-diffable file text: fixed top-level order, sorted nested keys, trailing newline. */
export function serializeCaseFile(c: CaseFile): string {
  const out: Obj = {
    name: c.name,
    description: c.description,
    inputs: sortKeys(c.inputs),
  };
  if (c.inputExtras && Object.keys(c.inputExtras).length > 0) out.inputExtras = sortKeys(c.inputExtras);
  if (c.expect) out.expect = { ...(c.expect.status !== undefined ? { status: c.expect.status } : {}), ...(c.expect.message !== undefined ? { message: c.expect.message } : {}) };
  out.assertions = c.assertions.map((a) =>
    isStructured(a) ? { output: a.output, op: a.op, expected: a.expected } : sortKeys(a),
  );
  return `${JSON.stringify(out, null, 2)}\n`;
}

const CASE_KEYS = new Set(["name", "description", "inputs", "inputExtras", "expect", "assertions"]);

/**
 * Tidy a case file's inputExtras (L6): `raw` on a null input is dropped, so a null is stored as
 * the value null (`{"value": null}`), not as a missing value; extras for an input the case
 * does not hold are left out (nothing stores them, so they made the read-back differ).
 * Returns the left-out keys.
 */
function tidyInputExtras(file: CaseFile): string[] {
  const extras = file.inputExtras;
  if (!extras) return [];
  const stale: string[] = [];
  for (const [k, e] of Object.entries(extras)) {
    if (!Object.prototype.hasOwnProperty.call(file.inputs, k)) {
      stale.push(k);
      delete extras[k];
    } else if (e?.raw && file.inputs[k] === null) {
      const { raw: _raw, ...rest } = e;
      if (Object.keys(rest).length > 0) extras[k] = rest;
      else delete extras[k];
    }
  }
  if (Object.keys(extras).length === 0) delete file.inputExtras;
  return stale;
}

/**
 * Read a case file, or a UI-wire test case (inputs as an array of
 * {fieldCode, value}), into a CaseFile. `source` names the file in errors;
 * `warn` hears about inputExtras left out because the case has no such input.
 */
export function parseCaseInput(json: unknown, source: string, warn?: (message: string) => void): CaseFile {
  const bad = (why: string) => new CliError(`${source}: ${why}`, { code: "AD_TESTCASE_INVALID" });
  if (Array.isArray(json)) throw bad("a test case must be a JSON object, and this file holds a list: create several with `wi-impl ad test-case bulk <uuid> --file <file>`");
  if (!isObj(json)) throw bad("a test case must be a JSON object");
  if (typeof json.name !== "string" || !json.name.trim()) throw bad("missing \"name\"");
  if (json.active === false) {
    throw bad("\"active\": false hides the case from the suite (the server's soft delete); remove it or delete the case instead");
  }
  if (Array.isArray(json.inputs)) {
    // UI wire body: normalise through the same decoder the fetch-back uses.
    return caseFromWire(json);
  }
  const unknown = Object.keys(json).filter((k) => !CASE_KEYS.has(k) && k !== "active");
  if (unknown.length > 0) throw bad(`unknown key(s) ${unknown.join(", ")} (case files hold ${[...CASE_KEYS].join(", ")})`);
  if (json.inputs !== undefined && !isObj(json.inputs)) throw bad("\"inputs\" must be an object {fieldCode: value} (or a UI array of {fieldCode, value})");
  if (json.assertions !== undefined && !Array.isArray(json.assertions)) throw bad("\"assertions\" must be an array");
  const assertions: CaseAssertion[] = [];
  for (const [i, a] of ((json.assertions as unknown[]) ?? []).entries()) {
    if (!isObj(a)) throw bad(`assertions[${i}] must be an object`);
    if (typeof a.output === "string") {
      const op = assertOp(a.op ?? "eq");
      if (!op) throw bad(`assertions[${i}].op must be eq, neq (or ne), gt, lt, contains or notContains`);
      const e = a.expected;
      const why = assertionValueProblem(op, e);
      if (why) throw bad(`assertions[${i}].expected: ${why}`);
      // the left-hand side may carry a path and .size() (`out[0].col`, `out.size()`)
      try {
        assertionFromExpectation(parseExpectation(`${a.output}=x`));
      } catch (err) {
        throw bad(`assertions[${i}].output: ${(err as Error).message}`);
      }
      assertions.push({ output: a.output, op, expected: e as string | unknown[] });
    } else if (typeof a.expression === "string" || typeof a.conditionExpression === "string") {
      assertions.push(assertionFromWire({ mode: a.mode, conditionExpression: a.expression ?? a.conditionExpression, conditions: a.conditions }));
    } else {
      throw bad(`assertions[${i}] needs {output, op, expected} or {expression}`);
    }
  }
  const file: CaseFile = {
    name: json.name,
    description: typeof json.description === "string" ? json.description : "",
    inputs: (json.inputs as Obj | undefined) ?? {},
    assertions,
  };
  if (isObj(json.inputExtras) && Object.keys(json.inputExtras).length > 0) file.inputExtras = structuredClone(json.inputExtras) as Record<string, InputExtra>;
  if (json.expect !== undefined) file.expect = parseExpectedFailure(json.expect, source);
  const stale = tidyInputExtras(file);
  if (stale.length > 0) {
    warn?.(`${source}: inputExtras for ${stale.map((k) => `'${k}'`).join(", ")} ignored: the case has no such input, so nothing stores them.`);
  }
  return file;
}

/** A file name for a case: its name with unsafe characters replaced. */
export function caseFileName(name: string): string {
  const safe = name.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^\.+/, "_").slice(0, 150);
  return `${safe || "case"}.json`;
}
