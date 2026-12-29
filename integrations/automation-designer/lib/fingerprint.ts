// Cross-environment fingerprinting for AD methods.
//
// `wi-impl ad trace` locates a method on the dev version-history "spine" and on
// every other environment. The fingerprint must be both:
//   - sensitive to real logic changes (CUSTOM_CODE / SQL / SPEL bodies), and
//   - INSENSITIVE to env-local identifiers.
//
// The raw wire JSON fails the second test: it carries per-env numeric IDs
// (automationId, automationApiId, automationAuthId, testAccountId, V1 input
// IDs) that differ between environments even when the logic is identical, so
// hashing `raw` makes qa look "diverged" from dev. A (orderIndex, kind,
// description) hash fails the first test — it collapses body edits.
//
// So we hash the wire body minus server bookkeeping, every internal id / uuid /
// link (a callee is named by service + method; its API output uuids change when
// the callee is published, and a method output's step link is env-local), and
// the descriptions (method summary/description, step and field descriptions):
// the fingerprint covers logic only (see `fingerprintProjection`). Methods
// without a wire body fall back to a SEMANTIC step projection: step order/kind,
// the called service+method NAMES, condition expressions, the decoded
// code/SQL/expression bodies, and input mapping VALUES.

import { createHash } from "crypto";
import { isObj } from "@belzabar/core";
import { parseV1Method, parseV2Method } from "./parser/index";
import { decodeBase64Strict } from "./base64";
import { outputSpecs } from "./method-view";
import type { HydratedMethod, ParsedStep, StepInput } from "./types/common";
import type { MethodVersionFull } from "./api/v1";
import type { V1RawMethodResponse } from "./types/v1-wire";
import type { V2MethodResponse } from "./types/v2-wire";

/** Deterministic JSON: object keys sorted recursively. */
export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`).join(",")}}`;
}

/** Env-agnostic projection of a step input — mapping VALUE, not wiring IDs. */
function semanticInput(i: StepInput): unknown {
  return {
    value: i.value ?? null,
    combine: !!i.combineInput,
    ref: i.reference ?? "",
    mappings: (i.mappings ?? []).map(semanticInput),
  };
}

const codeText = (c: number | string | undefined): string => (c == null ? "" : String(c));

/** Env-agnostic projection of one step: substantive logic and every behaviour gate. */
function semanticStep(s: ParsedStep): unknown {
  const base: Record<string, unknown> = {
    o: s.orderIndex,
    kind: s.kind,
    desc: s.description ?? "",
    svc: (s.serviceName ?? "").replace(/\s+/g, ""), // "Cat - Sub" and "Cat-Sub" name one category
    mth: s.methodName ?? "",
    cond: s.conditionExpression ?? "",
    inputs: (s.inputs ?? []).map(semanticInput),
    outs: outputSpecs(s),
    async: !!s.runAsync,
    loop: s.repeatStepExecution
      ? { type: s.loopConfiguration?.type ?? "", over: s.loopExecutionSource ?? "", counter: s.loopConfiguration?.counter ?? "", parallel: !!s.loopConfiguration?.executeParallel }
      : null,
    exitOnFail: s.forceExitFromFailure ? { code: codeText(s.forceExitStatusCode), msg: s.forceExitErrorMessage ?? "" } : null,
    exitIf: s.forceReturnExpression || s.forceReturnRows
      ? { expr: s.forceReturnExpression ?? "", rows: s.forceReturnRows ?? [], code: codeText(s.forceReturnStatusCode), msg: s.forceReturnMessage ?? "" }
      : null,
    // by name: account ids are env-local.
    account: s.account?.name ?? "",
  };
  switch (s.kind) {
    case "CUSTOM_CODE": base.body = { lang: s.language, src: s.source }; break;
    case "SPEL_ECHO": base.body = { expr: s.expression }; break;
    case "SQL": base.body = { op: s.operation, sql: s.sql }; break;
    case "REDIS_GET":
    case "REDIS_SET":
    case "REDIS_REMOVE":
      base.body = { key: s.key, value: s.value, ttl: s.ttlSeconds, store: s.store, overwrite: s.overwrite };
      break;
    case "UNKNOWN": base.body = { reason: s.reason }; break;
  }
  return base;
}

/** One step's logic view (semanticStep without its position and description), to compare steps of two methods. */
export function stepLogicView(s: ParsedStep): Record<string, unknown> {
  const { o: _o, desc: _desc, ...logic } = semanticStep(s) as Record<string, unknown>;
  return logic;
}

/** A step's decoded body text (SQL, code, SpEL expression), or null for other kinds. */
export function stepBodyText(s: ParsedStep): string | null {
  if (s.kind === "SQL") return s.sql;
  if (s.kind === "CUSTOM_CODE") return s.source;
  if (s.kind === "SPEL_ECHO") return s.expression ?? "";
  return null;
}

// ─── Wire projection ────────────────────────────────────────────
//
// The hydrated model is lossy: it has no step-output fieldCode /
// elementToRetrieve, no conditional exit, no account name, … so a
// fingerprint built from it called a draft whose only change was an output
// binding, a loop, an exit rule or the DB account "in sync" with production.
// When the wire body is available we therefore hash the WHOLE body minus a
// deny-list of server bookkeeping and env-local ids. That is fail-safe: a
// field nobody listed still changes the fingerprint.

/**
 * Keys dropped wherever they appear: row / wiring ids (env-local, and step
 * ids differ between a draft and its published copy), state, versions,
 * audit stamps, the change log, the test suite, the viewer's permissions.
 */
const BOOKKEEPING_KEYS: ReadonlySet<string> = new Set([
  "id",
  "uuid",
  "automationApiId",
  "automationAPIId",
  "automationId",
  "automationAuthId",
  "testAccountId",
  "automationUserInputId",
  "automationUserInputUuid",
  "automationAPIOutputId",
  "automationAPIOutputUuid",
  "chainId",
  "testSuiteId",
  "testCaseId",
  "referenceId",
  "automationState",
  "state",
  "version",
  "changelogs",
  "testSuite",
  "permissions",
  "migration",
  "createdOn",
  "createdAt",
  "createdBy",
  "updatedOn",
  "updatedBy",
  "lastUpdatedOn",
  "lastUpdatedBy",
  "lastPublishedAt",
  "lastPublishedBy",
  "addedBy",
  "addedWhen",
]);

/**
 * A key whose value never identifies a finding or a removal: one of
 * BOOKKEEPING_KEYS, or any other id / uuid field (`…Id(s)`, `…Uuid(s)`).
 * Used by the validator's finding identity and the post-save removal check.
 * The fingerprint is stricter (see `projectIdField`): a uuid can name WHICH
 * API / method a step calls, so it stays in the hash, normalised.
 */
export function isBookkeepingKey(k: string): boolean {
  return BOOKKEEPING_KEYS.has(k) || /(Id|Uuid)s?$/.test(k);
}

/**
 * Not logic, dropped from the fingerprint wherever they appear: free text
 * (a description-only edit must not change it), the deprecation flag and its
 * stamps (set without a version; `ad state` reports `deprecated` beside it).
 */
const NON_LOGIC_KEYS: ReadonlySet<string> = new Set(["description", "summary", "comment", "methodDeprecated", "deprecatedAt", "deprecatedBy"]);

/**
 * The only id fields the fingerprint keeps (normalised): a V1 step names its
 * callee by API uuid alone. Every other `…Id(s)` / `…Uuid(s)` is an internal
 * id or link (V2 names the callee by serviceName + methodName).
 */
const CALLEE_ID_KEYS: ReadonlySet<string> = new Set(["automationApiUuid"]);

const NUMERIC_ID = /^\s*\d+\s*$/;
/** Canonical uuid spelling: space padding, case and dashes differ between copies (live: padded after a restore). */
function normaliseUuid(v: string): string {
  return v.trim().toLowerCase().replace(/-/g, "");
}

/**
 * A callee id field (CALLEE_ID_KEYS), for the fingerprint: env-local NUMERIC
 * ids are dropped (undefined); a uuid naming the called API is kept,
 * normalised, so re-binding a V1 step to another callee changes the hash.
 */
function projectIdField(v: unknown): unknown {
  if (typeof v === "number" || (typeof v === "string" && NUMERIC_ID.test(v))) return undefined;
  if (typeof v === "string") return normaliseUuid(v);
  if (Array.isArray(v)) {
    const kept = v.map(projectIdField).filter((x) => x !== undefined);
    return kept.length > 0 ? kept : undefined;
  }
  return projectWire(v);
}

/** The body to project: the V2 object, or V1's parsed jsonDefinition. */
function wireBody(raw: unknown): Record<string, unknown> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  if (Array.isArray(obj.steps)) return obj;
  if (typeof obj.jsonDefinition === "string") {
    try {
      const jd = JSON.parse(obj.jsonDefinition) as unknown;
      return jd && typeof jd === "object" && !Array.isArray(jd) ? (jd as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  }
  if (obj.jsonDefinition && typeof obj.jsonDefinition === "object") return wireBody(obj.jsonDefinition);
  return undefined;
}

/** A stored base64 body and the same body in plain text behave the same. */
function decoded(v: unknown): unknown {
  return typeof v === "string" ? (decodeBase64Strict(v) ?? v) : v;
}

/**
 * Fields whose default is serialised by one env / endpoint and omitted by
 * another (live dev vs qa history: `encodedBase64:false` on every
 * input in qa only; `thisExactly:false` on the inputs of qa's bodies). The default value is dropped so absent == default.
 */
const DEFAULT_VALUES: Readonly<Record<string, unknown>> = {
  encodedBase64: false,
  runAsync: false,
  required: false,
  thisExactly: false,
};

/**
 * A category / service NAME as spelled by different endpoints: the V2 GET
 * says "Schools-Utilities" where history (and other envs) say
 * "Schools - Utilities" for the same category uuid. Whitespace is dropped.
 */
function normaliseServiceName(v: unknown): unknown {
  return typeof v === "string" ? v.replace(/\s+/g, "") : v;
}

function projectWire(value: unknown): unknown {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(projectWire);
  if (typeof value !== "object") return value;
  const obj = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (BOOKKEEPING_KEYS.has(k) || NON_LOGIC_KEYS.has(k)) continue;
    if (Object.hasOwn(DEFAULT_VALUES, k) && v === DEFAULT_VALUES[k]) continue;
    // `databaseRead.account`: the env-local numeric account id as a string
    // ("149" in qa, "null" in dev for the same step). The account itself is
    // hashed by name via `accountConfiguration.name`.
    if (k === "account" && (typeof v === "number" || (typeof v === "string" && (NUMERIC_ID.test(v) || v === "null")))) continue;
    if (/(Id|Uuid)s?$/.test(k)) {
      if (!CALLEE_ID_KEYS.has(k)) continue;
      const pv = projectIdField(v);
      if (pv !== undefined) out[k] = pv;
      continue;
    }
    if (k === "metadata") {
      // Only the behavioural parts: where the method lives and its time limit.
      const md = (v ?? {}) as Record<string, unknown>;
      const svc = md.service as Record<string, unknown> | undefined;
      const projected = projectWire({ service: normaliseServiceName(svc?.name), executionTimeLimit: md.executionTimeLimit, categories: md.categories });
      if (projected && Object.keys(projected as object).length > 0) out.metadata = projected;
      continue;
    }
    let pv: unknown;
    if (k === "inlineCode" || k === "code") pv = decoded(v);
    else if (k === "value" && obj.encodingType === "BASE_64") pv = decoded(v);
    else if (k === "serviceName") pv = normaliseServiceName(v);
    else if (k === "encodingType" && v === "BASE_64" && typeof obj.value === "string" && decodeBase64Strict(obj.value) !== null) pv = "NONE";
    else pv = projectWire(v);
    if (pv !== undefined) out[k] = pv;
  }
  // V1 services carry their position in orderIndex, not array order.
  return out;
}

function orderedV1(body: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(body.services)) return body;
  const services = [...(body.services as Array<Record<string, unknown>>)].sort(
    (a, b) => Number(a?.orderIndex ?? 0) - Number(b?.orderIndex ?? 0),
  );
  return { ...body, services };
}

/**
 * The exact projection `fingerprintMethod` hashes when the wire body is
 * available (exported for tests and diagnostics); `undefined` otherwise.
 */
export function fingerprintProjection(m: HydratedMethod): unknown {
  const body = wireBody(m.raw);
  return body ? projectWire(withoutDerivedOutputFields(orderedV1(body))) : undefined;
}

/**
 * The V2 GET adds `fieldCode` (a copy of `key`) to each METHOD output; history
 * bodies omit it (live). A fieldCode that only repeats the
 * key is derived, so it is dropped. (Step outputs' fieldCode is a binding and
 * stays.)
 */
function withoutDerivedOutputFields(body: Record<string, unknown>): Record<string, unknown> {
  if (!Array.isArray(body.outputs)) return body;
  const outputs = (body.outputs as unknown[]).map((o) => {
    if (!o || typeof o !== "object" || Array.isArray(o)) return o;
    const { fieldCode, ...rest } = o as Record<string, unknown>;
    return fieldCode === undefined || fieldCode === rest.key ? rest : o;
  });
  return { ...body, outputs };
}

/**
 * Stable 12-hex fingerprint of everything that changes a method's behaviour.
 *
 * With the wire body (every fetched / history-parsed method): the whole body
 * minus bookkeeping (BOOKKEEPING_KEYS), every internal id / uuid / link (only a V1
 * callee's API uuid stays, normalised) and all descriptions — steps' inputs, outputs, SQL,
 * code, service, account (by name), conditions, exit, loop, async, and the
 * method's inputs, outputs, variables and names. A description-only edit, or a
 * callee being published, does not change it. A draft and its
 * published copy of the same content match. Without a body (hand-built
 * methods) it falls back to the hydrated step projection.
 *
 * Compare fingerprints of V2 (or history) bodies. V1 jsonDefinitions carry UI
 * serialisation noise that differs between a UI-saved draft and its
 * server-built published copy (activeTab text, automationUiSelector,
 * executionStatus, orderIndex -1 defaults — live), and have no
 * account name; `ad state` / `ad publish` therefore read both sides on V2.
 */
export function fingerprintMethod(m: HydratedMethod): string {
  const projection = fingerprintProjection(m);
  if (projection !== undefined) {
    return createHash("sha256").update(stableStringify(projection)).digest("hex").slice(0, 12);
  }
  const steps = [...m.parsedSteps]
    .sort((a, b) => a.orderIndex - b.orderIndex)
    .map((s) => ({ ...(semanticStep(s) as Record<string, unknown>), desc: undefined })); // logic only: no description
  const inputs = [...m.inputs]
    .map((i) => ({ code: i.code, type: i.type, required: !!i.required }))
    .sort((a, b) => a.code.localeCompare(b.code));
  const payload = stableStringify({ steps, inputs });
  return createHash("sha256").update(payload).digest("hex").slice(0, 12);
}

/**
 * Server stamps under `metadata.internal` that differ between a draft and its
 * published copy of the same stored body (a published copy that came in by
 * migration keeps its migration number and source; live).
 */
const STORAGE_NOISE_KEYS: ReadonlySet<string> = new Set(["migrationVersion", "sourceEnvironment"]);

function projectStored(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(projectStored);
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (BOOKKEEPING_KEYS.has(k) || STORAGE_NOISE_KEYS.has(k)) continue;
    out[k] = projectStored(v);
  }
  return out;
}

/**
 * Stable 12-hex fingerprint of the STORED body (K16): the wire body minus only
 * bookkeeping (BOOKKEEPING_KEYS: row ids, versions, stamps, state) and the
 * migration stamps. Unlike `fingerprintMethod` it keeps descriptions, explicit
 * defaults (`encodedBase64:false`), base64 vs plain text, internal links and
 * every field a save normalises, so two copies with the same logic but a
 * different stored body (a re-saved draft of an old body) differ here. A draft
 * and its unchanged published copy match. null without a wire body.
 */
export function storedBodyFingerprint(m: HydratedMethod): string | null {
  const body = wireBody(m.raw);
  if (!body) return null;
  return createHash("sha256").update(stableStringify(projectStored(orderedV1(body)))).digest("hex").slice(0, 12);
}

/**
 * Env-agnostic, human-readable view of a method for DIFFING: the same
 * semantic step projection the fingerprint hashes (decoded code / SQL / SpEL,
 * service names, conditions, mapping values — no env-local ids), plus the
 * display fields and the full input / variable / output contract. Two envs
 * running the same logic produce identical views.
 */
export function methodDiffView(m: HydratedMethod): Record<string, unknown> {
  const field = (f: { code?: string; type?: unknown; required?: boolean; displayName?: string }) => ({
    code: f.code ?? "",
    type: f.type ?? null,
    required: !!f.required,
    displayName: f.displayName ?? "",
  });
  return {
    name: m.name,
    summary: m.summary ?? "",
    description: m.description ?? "",
    deprecated: !!m.deprecated,
    scope: m.scope ?? "",
    timeoutSeconds: m.timeoutSeconds ?? null,
    inputs: m.inputs.map(field),
    variables: m.variables.map(field),
    outputs: m.outputs.map((o) => field(o as unknown as { code?: string; type?: unknown })),
    steps: [...m.parsedSteps].sort((a, b) => a.orderIndex - b.orderIndex).map(semanticStep),
  };
}

/** A `methodDiffView` without what is not logic (as in `fingerprintMethod`): descriptions, summary, the deprecation flag. */
export function logicOfDiffView(view: Record<string, unknown>): Record<string, unknown> {
  const { summary: _s, description: _d, deprecated: _dep, steps, ...logic } = view;
  return { ...logic, steps: (steps as Record<string, unknown>[]).map(({ desc: _desc, ...step }) => step) };
}

/** JSON paths where two values differ (deep, arrays by index). Capped at `limit`. */
export function diffPaths(a: unknown, b: unknown, limit = 200, path = "$", out: string[] = []): string[] {
  if (out.length >= limit) return out;
  if (a === b) return out;
  if (Array.isArray(a) && Array.isArray(b)) {
    const n = Math.max(a.length, b.length);
    for (let i = 0; i < n && out.length < limit; i++) diffPaths(a[i], b[i], limit, `${path}[${i}]`, out);
    return out;
  }
  if (isObj(a) && isObj(b)) {
    for (const k of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
      if (out.length >= limit) break;
      diffPaths(a[k], b[k], limit, `${path}.${k}`, out);
    }
    return out;
  }
  if (stableStringify(a) !== stableStringify(b)) out.push(path);
  return out;
}

/**
 * Parse a history version's `jsonDefinition` into a HydratedMethod.
 *
 * The history.get response carries jsonDefinition as either a V1-style
 * stringified JSON (older versions) or a V2-style flat object with
 * `metadata` / `steps` / `inputs` at top level (current versions). We detect
 * the shape and dispatch to the matching parser.
 */
export function parseVersionBody(full: MethodVersionFull): HydratedMethod {
  const jd = full.jsonDefinition;

  if (jd && typeof jd === "object" && !Array.isArray(jd)) {
    const obj = jd as Record<string, unknown>;
    if (obj.metadata || obj.steps || obj.inputs) {
      return parseV2Method(obj as V2MethodResponse);
    }
    // V1 inner definition (name, services, inputs) — wrap as V1.
    const fakeRaw: V1RawMethodResponse = {
      uuid: full.methodID || "",
      referenceId: "",
      aliasName: "",
      automationState: full.isPublished ? "PUBLISHED" : "DRAFT",
      jsonDefinition: JSON.stringify(obj),
      version: full.methodVersion,
    };
    return parseV1Method(fakeRaw);
  }

  const fakeRaw: V1RawMethodResponse = {
    uuid: full.methodID || "",
    referenceId: "",
    aliasName: "",
    automationState: full.isPublished ? "PUBLISHED" : "DRAFT",
    jsonDefinition: typeof jd === "string" ? jd : "{}",
    version: full.methodVersion,
  };
  return parseV1Method(fakeRaw);
}
