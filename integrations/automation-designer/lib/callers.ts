// `ad callers <uuid>`: a reverse index — which AD methods (and,
// with --pd, which PD pages / components) call a given method. Read-only.
//
// Target identity: the method's own automation-API uuid (V2 `automationApiId`)
// and its draft/published counterpart's, plus — from child-info on the
// published API — the numeric API id, API uuid and published chain uuid.
// V2 steps reference a callee by automationAPIId (uuid) and serviceName /
// methodName; V1 listing steps by `automationApiUuid` or the env-local numeric
// `automationApiId`; PD httpRequests by `/chain/execute/<chainUuid>`.
//
// Scope (cheap by default, honest about coverage):
//   - Every method in the method index (schema 4) is matched on its indexed
//     `calls` refs — instant, env-wide.
//   - Steps the listing only identifies by numeric `automationId` ("opaque")
//     need the method's V2 body. Those are read (and cached per
//     `<uuid>@<updatedOn>`, env-scoped) for the "deep" categories only: the
//     target's own category, `--category a,b`, or all with `--all`. Methods
//     outside the deep scope that still have opaque steps are counted in
//     `coverage.unscannedMethods` — they MAY hide callers.
//   - `--pd`: PD PAGE drafts, published pages and components are listed with
//     their configuration (3 list calls) and every `/chain/execute/<uuid>`
//     httpRequest is matched; the slim reference index is cached 1 h.

import { join } from "path";
import { BELZ_CONFIG_DIR, Cache, CliError, isObj, str, type Obj } from "@belzabar/core";
import type { PdRefItem } from "@belzabar/pd/lib/ad-refs";
import { fetchRawMethod } from "./api/v2";
import { adApi } from "./api/index";
import { progressTicker } from "./progress";
import { methodUuidKey } from "@belzabar/core/platform";
import type { MethodFinderIndex, MethodFinderMethod } from "./method-finder";
import type { HydratedMethod } from "./types/common";

const lower = (v: unknown): string | undefined => str(v)?.toLowerCase();

// ── Target ──────────────────────────────────────────────────────────────────

export interface CallTarget {
  uuid: string;
  name: string;
  category: string;
  state: string;
  referenceId?: string;
  /** Automation-API uuids a V2 / V1 step may reference (lower-case, trimmed). */
  apiUuids: string[];
  /** Env-local numeric automation-API ids (V1 listing steps). */
  apiIds: number[];
  /** Chain uuids PD executes (`/chain/execute/<uuid>`). */
  chainUuids: string[];
}

/** Build the identity from the target's V2 body (+ counterpart + child-info, best effort). */
export async function resolveCallTarget(uuid: string): Promise<CallTarget> {
  const raw = (await fetchRawMethod(uuid)) as unknown as Obj;
  if (!raw.uuid && !raw.metadata) return resolveBuiltInTarget(uuid);
  const meta = isObj(raw.metadata) ? raw.metadata : {};
  const service = isObj(meta.service) ? meta.service : {};
  const name = str(raw.name) ?? uuid;
  const category = str(service.name) ?? "";
  const referenceId = methodUuidKey(str(meta.referenceId) ?? "") || undefined;
  const apiUuids = new Set<string>();
  const apiIds = new Set<number>();
  const chainUuids = new Set<string>([uuid]);
  const own = lower(raw.automationApiId);
  if (own) apiUuids.add(own);
  if (referenceId) {
    chainUuids.add(referenceId);
    try {
      const other = (await fetchRawMethod(referenceId)) as unknown as Obj;
      const api = lower(other.automationApiId);
      if (api) apiUuids.add(api);
    } catch {
      /* counterpart unreadable: keep what we have */
    }
  }
  if (category) {
    try {
      const info = await adApi.fetchChildMethodInfo(category, name);
      if (isObj(info)) {
        const api = lower(info.uuid);
        if (api) apiUuids.add(api);
        if (typeof info.id === "number") apiIds.add(info.id);
        const chain = methodUuidKey(str(info.methodUUID ?? info.serviceChainUID) ?? "");
        if (chain) chainUuids.add(chain);
      }
    } catch {
      /* draft-only methods have no published API: uuid refs still match */
    }
  }
  return {
    uuid,
    name,
    category,
    state: str(meta.state) ?? "UNKNOWN",
    referenceId,
    apiUuids: [...apiUuids],
    apiIds: [...apiIds],
    chainUuids: [...chainUuids],
  };
}

/**
 * A built-in service's method (db_service's Read Data): its uuid is an automation-API record
 * with no chain, so V2 names nothing. The V1 record does, and steps store that same uuid.
 */
async function resolveBuiltInTarget(uuid: string): Promise<CallTarget> {
  const rec = (await adApi.fetchRawMethod(uuid, "v1")) as unknown as Obj;
  const service = isObj(rec.automationSystem) ? rec.automationSystem : {};
  return {
    uuid,
    name: str(rec.uri) ?? uuid,
    category: str(service.name) ?? "",
    state: (str(rec.automationState) ?? str(rec.state) ?? "UNKNOWN").toUpperCase(),
    apiUuids: [methodUuidKey(uuid)],
    apiIds: typeof rec.id === "number" ? [rec.id] : [],
    chainUuids: [uuid],
  };
}

// ── AD side ─────────────────────────────────────────────────────────────────

/** One step of a V2 body, reduced to what caller matching / reporting needs. */
interface StepRef {
  i: number;
  api?: string;
  /** Env-local numeric automation-API id (V1 fallback only). */
  apiId?: number;
  service?: string;
  method?: string;
  description?: string;
  inputs?: string[];
  outputs?: string[];
}

const TTL_REFS = 30 * 24 * 60 * 60 * 1000; // keyed by uuid@updatedOn: an edit changes the key
const refsCache = new Cache<StepRef[]>({ dir: join(BELZ_CONFIG_DIR, "cache", "callers"), ttlMs: TTL_REFS });
/** A body that could not be read on either route is not retried for a day (a V2 400 always is). */
const refsErrorCache = new Cache<string>({ dir: join(BELZ_CONFIG_DIR, "cache", "callers-errors"), ttlMs: 24 * 60 * 60 * 1000 });

function inputKeys(inputs: unknown, prefix = ""): string[] {
  const out: string[] = [];
  for (const i of Array.isArray(inputs) ? inputs : []) {
    if (!isObj(i)) continue;
    const key = str(i.key);
    if (!key) continue;
    const path = prefix ? `${prefix}.${key}` : key;
    const nested = Array.isArray(i.properties) ? i.properties.filter((p) => isObj(p) && "key" in p) : [];
    if (nested.length) out.push(...inputKeys(nested, path));
    else if (typeof i.value === "string" ? i.value !== "" : i.value !== undefined && i.value !== null) out.push(path);
  }
  return out;
}

export function stepRefsOf(body: unknown): StepRef[] {
  const b = isObj(body) ? body : {};
  return (Array.isArray(b.steps) ? b.steps : []).filter(isObj).map((s, idx): StepRef => {
    const ref: StepRef = { i: idx + 1 };
    const api = lower(s.automationAPIId);
    if (api) ref.api = api;
    if (str(s.serviceName)) ref.service = str(s.serviceName);
    if (str(s.methodName)) ref.method = str(s.methodName);
    if (str(s.description)) ref.description = str(s.description);
    const ins = inputKeys(s.inputs);
    if (ins.length) ref.inputs = ins;
    const outs = (Array.isArray(s.outputs) ? s.outputs : []).filter(isObj).map((o) => str(o.fieldCode) ?? str(o.key)).filter((x): x is string => !!x);
    if (outs.length) ref.outputs = outs;
    return ref;
  });
}

/**
 * Refs-cache key: the index's `updatedOn`, or — for a method wi-impl changed
 * after the index was built — the mark time, so the edit is re-read.
 */
export function refsKey(m: MethodFinderMethod, dirty?: Map<string, number>): string {
  const mark = dirty?.get(methodUuidKey(m.uuid));
  return mark !== undefined ? `${m.uuid}@dirty-${mark}` : `${m.uuid}@${m.updatedOn || 0}`;
}

/** The V1 parse reduced to step refs (`readBody` fallback when the V2 route refuses a body). */
function stepRefsOfMethod(method: HydratedMethod): StepRef[] {
  return method.parsedSteps.map((s, idx): StepRef => {
    const ref: StepRef = { i: idx + 1 };
    const api = lower(s.automationApiUuid);
    if (api) ref.api = api;
    if (typeof s.automationApiId === "number") ref.apiId = s.automationApiId;
    if (s.serviceName) ref.service = s.serviceName;
    if (s.methodName) ref.method = s.methodName;
    if (s.description) ref.description = s.description;
    const ins = s.inputs.filter((i) => i.value !== null && i.value !== "").map((i) => i.key ?? i.label ?? i.automationUserInputUuid ?? "?");
    if (ins.length) ref.inputs = ins;
    const outs = s.outputs.map((o) => o.code).filter(Boolean);
    if (outs.length) ref.outputs = outs;
    return ref;
  });
}

/**
 * Read a method's body and reduce it with `extract`, cached under `key` (`refsKey`) in
 * `cache`. When the V2 route refuses the method (some old bodies fail the server's V2
 * conversion with a 400), the V1 parse is read instead and reduced with `fallback`, as
 * `ad show` does. A failure is remembered for a day (`retryFailed` forgets it first), except
 * a V2 400 (retried on every run). Shared by `ad callers` and `ad grep`.
 */
export async function readBodyCached<T>(
  m: MethodFinderMethod,
  key: string,
  cache: Cache<T>,
  extract: (body: unknown) => T,
  retryFailed = false,
  fallback?: (method: HydratedMethod) => T,
): Promise<T> {
  if (retryFailed) await refsErrorCache.invalidate(key);
  const cached = await cache.load(key);
  if (cached) return cached;
  const failed = await refsErrorCache.load(key);
  if (failed) throw new Error(`${failed} (cached failure; --refresh retries)`);
  let value: T;
  try {
    value = await readBody(m.uuid, extract, fallback);
  } catch (e) {
    if (!isV2Refusal(e)) await refsErrorCache.save(key, e instanceof Error ? e.message : String(e));
    throw e;
  }
  await cache.save(key, value);
  return value;
}

/** A 400 from the V2 read: the server could not convert the body (V1 may still serve it). */
function isV2Refusal(e: unknown): boolean {
  return e instanceof CliError && isObj(e.details) && e.details.status === 400;
}

/**
 * The V2 body reduced by `extract`; when V2 fails for any reason but an unknown uuid, the
 * V1 parse reduced by `fallback` (the V2 error is rethrown if V1 fails too).
 */
export async function readBody<T>(uuid: string, extract: (body: unknown) => T, fallback?: (method: HydratedMethod) => T): Promise<T> {
  let body: unknown;
  try {
    body = await fetchRawMethod(uuid);
  } catch (e) {
    if (!fallback || isNotFound(e)) throw e;
    let method: HydratedMethod;
    try {
      method = await adApi.fetchMethod(uuid, "v1");
    } catch {
      throw e;
    }
    return fallback(method);
  }
  return extract(body);
}

export function stepCallsTarget(step: StepRef, t: CallTarget): boolean {
  if (step.api && t.apiUuids.includes(step.api)) return true;
  if (step.apiId !== undefined && t.apiIds.includes(step.apiId)) return true;
  return !!step.service && !!step.method && step.service === t.category && step.method === t.name;
}

function indexCallsTarget(m: MethodFinderMethod, t: CallTarget): boolean {
  for (const c of m.calls ?? []) {
    if (c.startsWith("u:") && t.apiUuids.includes(c.slice(2))) return true;
    if (c.startsWith("n:") && t.apiIds.includes(Number(c.slice(2)))) return true;
  }
  return false;
}

export interface AdCaller {
  name: string;
  category: string;
  state: string;
  uuid: string;
  referenceId?: string;
  /** `N "description" in: k1,k2 -> out1` per calling step. */
  steps: string[];
  /** The other copy (draft ↔ published) when its body was read too. */
  counterpartUuid?: string;
  /**
   * The draft and published copies' steps differ (callees, descriptions, input keys,
   * outputs, step numbers), so their calling-step lines may differ; set when both were read.
   */
  draftDiffers?: boolean;
}

/** Pair each caller with its draft/published copy (when both bodies were read) and flag a differing draft. */
function markCounterparts(callers: AdCaller[], refsByUuid: Map<string, StepRef[]>): void {
  const byUuid = new Map([...refsByUuid].map(([u, r]) => [methodUuidKey(u), r]));
  for (const c of callers) {
    const other = c.referenceId ? methodUuidKey(c.referenceId) : undefined;
    const mine = byUuid.get(methodUuidKey(c.uuid));
    const theirs = other ? byUuid.get(other) : undefined;
    if (!other || !mine || !theirs) continue;
    c.counterpartUuid = other;
    c.draftDiffers = JSON.stringify(mine) !== JSON.stringify(theirs);
  }
}

interface CallersScope {
  /** Lower-case category names whose opaque steps are resolved via V2 reads; null = all. */
  deep: Set<string> | null;
  /**
   * Methods wi-impl wrote after the index was built (`loadDirtyMethods`): their
   * index entry may be stale, so they are always re-read; marked uuids the
   * index lacks (created since) are read too; deleted ones drop out.
   */
  dirty?: Map<string, number>;
}

export interface AdCallersResult {
  callers: AdCaller[];
  coverage: {
    indexedMethods: number;
    deepCategories: string[] | "all";
    /** Methods whose opaque steps were read (V2, cached). */
    resolvedMethods: number;
    /** Methods outside the deep scope with opaque steps: callers may hide there. */
    unscannedMethods: number;
    unscannedCategories?: string[];
    /** Methods wi-impl changed since the index was built, re-read from their bodies. */
    rereadMethods?: number;
    /** V2 reads that failed (method skipped). */
    errors?: string[];
  };
}

export function isNotFound(e: unknown): boolean {
  return e instanceof CliError && e.code === "METHOD_NOT_FOUND";
}

/** An index-shaped record for a method the index does not list yet (from its V2 body). */
export function stubFromBody(uuid: string, body: unknown): MethodFinderMethod {
  const b = isObj(body) ? body : {};
  const meta = isObj(b.metadata) ? b.metadata : {};
  const service = isObj(meta.service) ? meta.service : {};
  return {
    uuid,
    referenceId: methodUuidKey(str(meta.referenceId) ?? ""),
    aliasName: str(b.aliasName) ?? "",
    methodName: str(b.name) ?? uuid,
    state: (str(meta.state) ?? "UNKNOWN").toUpperCase(),
    version: 0,
    categoryUuid: "",
    categoryName: str(service.name) ?? "",
    createdOn: 0,
    updatedOn: 0,
    url: "",
  };
}

function stepLine(s: StepRef): string {
  let line = String(s.i);
  if (s.description) line += ` "${s.description.length > 60 ? `${s.description.slice(0, 60)}…` : s.description}"`;
  if (s.inputs?.length) line += ` in: ${s.inputs.join(",")}`;
  if (s.outputs?.length) line += ` -> ${s.outputs.join(",")}`;
  return line;
}

const CONCURRENCY = 6;

export async function pool<T>(items: T[], worker: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(CONCURRENCY, items.length) }, async () => {
      for (let i = next++; i < items.length; i = next++) await worker(items[i]!);
    }),
  );
}

export async function findAdCallers(
  index: MethodFinderIndex,
  target: CallTarget,
  scope: CallersScope,
  opts: { retryFailed?: boolean } = {},
): Promise<AdCallersResult> {
  const self = new Set([target.uuid, ...(target.referenceId ? [target.referenceId] : [])]);
  const candidates = new Set<MethodFinderMethod>();
  const toRead: MethodFinderMethod[] = [];
  const unscanned = new Map<string, number>();
  const dirty = scope.dirty ?? new Map<string, number>();
  const listed = new Set<string>();
  for (const m of index.methods) {
    const id = methodUuidKey(m.uuid);
    listed.add(id);
    if (self.has(id)) continue;
    // Changed by wi-impl since the listing: the indexed calls may be wrong either way.
    if (dirty.has(id)) toRead.push(m);
    else if (indexCallsTarget(m, target)) candidates.add(m);
    else if ((m.opaqueSteps ?? 0) > 0) {
      if (!scope.deep || scope.deep.has(m.categoryName.toLowerCase())) toRead.push(m);
      else unscanned.set(m.categoryName, (unscanned.get(m.categoryName) ?? 0) + 1);
    }
  }

  const errors: string[] = [];
  const refsByUuid = new Map<string, StepRef[]>();
  const deleted = new Set<string>();

  // Created by wi-impl since the listing: not in the index at all.
  const unlisted = [...dirty.keys()].filter((id) => !listed.has(id) && !self.has(id));
  await pool(unlisted, async (id) => {
    try {
      const body = await fetchRawMethod(id);
      const m = stubFromBody(id, body);
      if (m.referenceId && self.has(m.referenceId)) return;
      refsByUuid.set(m.uuid, stepRefsOf(body));
      toRead.push(m);
    } catch (e) {
      if (!isNotFound(e)) errors.push(`(new) ${id}: ${e instanceof Error ? e.message : String(e)}`);
    }
  });

  const work = [...toRead.filter((m) => !refsByUuid.has(m.uuid)), ...[...candidates].filter((m) => !toRead.includes(m))];
  const tick = progressTicker("Reading method bodies", work.length);
  await pool(work, async (m) => {
    const key = refsKey(m, dirty);
    try {
      refsByUuid.set(m.uuid, await readBodyCached(m, key, refsCache, stepRefsOf, opts.retryFailed, stepRefsOfMethod));
    } catch (e) {
      if (dirty.has(methodUuidKey(m.uuid)) && isNotFound(e)) deleted.add(m.uuid); // deleted by wi-impl
      else errors.push(`${m.categoryName}/${m.methodName} (${m.uuid}): ${e instanceof Error ? e.message : String(e)}`);
    }
    tick();
  });

  const callers: AdCaller[] = [];
  for (const m of [...candidates, ...toRead]) {
    if (deleted.has(m.uuid)) continue;
    const refs = refsByUuid.get(m.uuid);
    const steps = (refs ?? []).filter((s) => stepCallsTarget(s, target));
    if (steps.length === 0 && !(candidates.has(m) && !refs)) continue;
    callers.push({
      name: m.methodName,
      category: m.categoryName,
      state: m.state,
      uuid: m.uuid,
      ...(m.referenceId ? { referenceId: m.referenceId } : {}),
      steps: steps.length ? steps.map(stepLine) : ["(matched by the index; body unreadable)"],
    });
  }
  const resolvedMethods = refsByUuid.size;
  // The other copy of a caller was not read when it does not call the target, or when the
  // listing (one row per method when draft and published agree) does not index it: read it
  // too (cached when indexed, else fresh) so the pair can be compared.
  const indexed = new Map(index.methods.map((m) => [methodUuidKey(m.uuid), m]));
  const counterparts = [...new Set(callers.map((c) => (c.referenceId ? methodUuidKey(c.referenceId) : undefined)).filter((u): u is string => !!u))]
    .filter((u) => !self.has(u) && ![...refsByUuid.keys()].some((k) => methodUuidKey(k) === u));
  await pool(counterparts, async (u) => {
    const m = indexed.get(u);
    try {
      refsByUuid.set(u, m ? await readBodyCached(m, refsKey(m, dirty), refsCache, stepRefsOf, opts.retryFailed, stepRefsOfMethod) : await readBody(u, stepRefsOf, stepRefsOfMethod));
    } catch {
      /* unreadable: the pair is not marked */
    }
  });
  markCounterparts(callers, refsByUuid);
  callers.sort((a, b) => a.category.localeCompare(b.category) || a.name.localeCompare(b.name) || a.state.localeCompare(b.state));

  const unscannedMethods = [...unscanned.values()].reduce((a, b) => a + b, 0);
  return {
    callers,
    coverage: {
      indexedMethods: index.methods.length,
      deepCategories: scope.deep ? [...scope.deep] : "all",
      resolvedMethods,
      unscannedMethods,
      ...(unscannedMethods ? { unscannedCategories: [...unscanned.keys()].sort() } : {}),
      ...(dirty.size ? { rereadMethods: toRead.filter((m) => dirty.has(methodUuidKey(m.uuid))).length } : {}),
      ...(errors.length ? { errors } : {}),
    },
  };
}

// ── PD side ─────────────────────────────────────────────────────────────────

export interface PdCaller {
  type: "PAGE" | "COMPONENT";
  name: string;
  id: string;
  status: string;
  /** `label (callId) on trigger,…` per httpRequest executing the target. */
  calls: string[];
}

export function findPdCallers(items: PdRefItem[], target: CallTarget): PdCaller[] {
  const out: PdCaller[] = [];
  for (const it of items) {
    const hits = it.calls.filter((c) => target.chainUuids.includes(c.adId));
    if (!hits.length) continue;
    out.push({
      type: it.type,
      name: it.name,
      id: it.id,
      status: it.status,
      calls: hits.map((c) => `${c.label || "(unnamed)"}${c.callId ? ` (${c.callId})` : ""}${c.triggers?.length ? ` on ${c.triggers.join(",")}` : ""}`),
    });
  }
  return out.sort((a, b) => a.type.localeCompare(b.type) || a.name.localeCompare(b.name));
}
