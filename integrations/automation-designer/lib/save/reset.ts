// `ad reset-draft` (L11 / K20): copy a method's PUBLISHED body onto its draft.
//
// `ad history restore` brings back one of the draft's own versions; there is
// no platform call that restores the published copy onto the draft (the
// history restore is addressed by category + name, and the published side
// would restore the published chain itself). So the reset is a V2 save of the
// published body under the draft's identity (`buildResetBody`): the draft's
// uuid, metadata (version, service, internal stamps, reference), change log,
// state and viewer permissions stay; everything else is the published copy's.
// Method inputs / variables / outputs keep the draft's uuid for the same key
// (callers and test cases still resolve) and steps keep the draft's step id at
// the same position.
//
// The body is copied as stored, never re-expanded: an output mapping of a
// callee output the callee no longer has, or an input's combineInput flag,
// stay exactly as published (rebuilding through an overlay refuses the first
// and the compact format forces the second to true).
//
// Then the usual save rails: freshness re-GET, POST /chain/v2 without
// testSuite, test-case guard, compiled + local cache eviction, and a verify
// that the draft's logic fingerprint now equals the published one (what
// `ad state` reports as inSync).

import { CliError, isObj, type Obj } from "@belzabar/core";
import * as v2 from "../api/v2";
import { CacheManager } from "../cache";
import { logIntent } from "../args/confirm";
import { resolveDraftTarget } from "../draft-guard";
import { diffPaths, fingerprintMethod, fingerprintProjection, storedBodyFingerprint } from "../fingerprint";
import { parseV2Method } from "../parser/v2";
import type { V2MethodResponse } from "../types/v2-wire";
import { validateMethodV2, type ValidationFinding } from "../validate/index";
import { postChainV2 } from "./api";
import { guardTestCases, type CaseGuardResult } from "./case-guard";
import { invalidateCompiledCache, type CompiledCacheResult } from "./compiled-cache";
import { assertDraftUnchanged, versionName } from "./pipeline";
import { storedTestValues, testValueDropWarning } from "./test-values";

/** Top-level keys that are the draft's own (identity, bookkeeping), never copied from the published body. */
const DRAFT_OWNED = new Set(["uuid", "automationApiId", "metadata", "changelogs", "testSuite", "automationState", "migration", "interfaceMigration", "permissions"]);
/** metadata keys that are the draft's own; the rest (executionTimeLimit, categories…) is content. */
const DRAFT_OWNED_METADATA = new Set(["version", "service", "internal", "referenceId", "state"]);

/**
 * The body that makes `draft` carry `published`'s content (see the header).
 * Pure. The method's scope (permissions.methodScope / allowedCategories) is
 * content and comes from the published copy; the viewer's permissionSet stays.
 */
export function buildResetBody(draft: V2MethodResponse, published: V2MethodResponse): V2MethodResponse {
  const d = draft as unknown as Obj;
  const p = published as unknown as Obj;
  const body: Obj = {};
  for (const [k, v] of Object.entries(d)) if (DRAFT_OWNED.has(k)) body[k] = structuredClone(v);
  for (const [k, v] of Object.entries(p)) if (!DRAFT_OWNED.has(k)) body[k] = structuredClone(v);

  const meta: Obj = {};
  const dm = isObj(d.metadata) ? d.metadata : {};
  const pm = isObj(p.metadata) ? p.metadata : {};
  for (const [k, v] of Object.entries(dm)) if (DRAFT_OWNED_METADATA.has(k)) meta[k] = structuredClone(v);
  for (const [k, v] of Object.entries(pm)) if (!DRAFT_OWNED_METADATA.has(k)) meta[k] = structuredClone(v);
  body.metadata = meta;

  if (isObj(d.permissions) || isObj(p.permissions)) {
    const pp = isObj(p.permissions) ? p.permissions : {};
    body.permissions = { ...(isObj(d.permissions) ? structuredClone(d.permissions) : {}), methodScope: pp.methodScope ?? null, allowedCategories: structuredClone(pp.allowedCategories ?? []) };
  }

  for (const list of ["inputs", "variables", "outputs"]) {
    if (!Array.isArray(body[list])) continue;
    const own = new Map<string, unknown>();
    for (const f of Array.isArray(d[list]) ? (d[list] as unknown[]) : []) if (isObj(f) && typeof f.key === "string") own.set(f.key, f.uuid);
    for (const f of body[list] as unknown[]) {
      if (!isObj(f) || !("uuid" in f)) continue;
      const mine = typeof f.key === "string" ? own.get(f.key) : undefined;
      if (mine === undefined) delete f.uuid; // the server mints one
      else f.uuid = mine;
    }
  }
  if (Array.isArray(body.steps)) {
    const ownSteps = Array.isArray(d.steps) ? (d.steps as unknown[]) : [];
    (body.steps as unknown[]).forEach((s, i) => {
      if (!isObj(s)) return;
      const mine = isObj(ownSteps[i]) ? (ownSteps[i] as Obj).id : undefined;
      if (mine === undefined || mine === null) delete s.id;
      else s.id = mine;
    });
  }
  return body as unknown as V2MethodResponse;
}

interface Fingerprints {
  logic: string;
  stored: string | null;
}

function fingerprints(raw: V2MethodResponse, env: string): Fingerprints {
  const m = parseV2Method(raw, { env });
  return { logic: fingerprintMethod(m), stored: storedBodyFingerprint(m) };
}

/** Projection paths where the draft's logic differs from the published copy's (as `ad history diff` names them). */
function logicDiff(a: V2MethodResponse, b: V2MethodResponse, env: string, limit: number): string[] {
  return diffPaths(fingerprintProjection(parseV2Method(a, { env })), fingerprintProjection(parseV2Method(b, { env })), limit);
}

interface ResetInput {
  uuid: string;
  env: string;
  dryRun: boolean;
  keepCaseChanges: boolean;
  warn: (msg: string) => void;
  confirm: (action: string, details: Array<[string, string]>) => Promise<void>;
}

interface ResetCommon {
  draftUuid: string;
  publishedUuid: string;
  switchedFromPublished: boolean;
  /** Logic paths (fingerprint projection) where the draft differed from the published copy before the reset. */
  changes: string[];
  /** Validator findings on the published body (reported, not blocking: it is what is live). */
  validation: { errors: ValidationFinding[]; warnings: ValidationFinding[] };
}

export interface ResetDryRunData extends ResetCommon {
  action: "DRY_RUN" | "UNCHANGED";
  draftVersion: string | null;
  publishedVersion: string | null;
  /** Before the reset: the logic fingerprints match (`ad state` inSync). */
  inSync: boolean;
  /** Before the reset: the stored bodies differ (`ad state` bodyDiffers). */
  bodyDiffers: boolean;
}

export interface ResetData extends ResetCommon {
  action: "RESET";
  previousVersion: string | null;
  version: string | null;
  /** After the reset, verified: the draft's logic fingerprint equals the published one. */
  inSync: true;
  /** After the reset: the stored bodies still differ (server normalisation; the logic matches). */
  bodyDiffers: boolean;
  compiledCache: CompiledCacheResult;
  testCases: CaseGuardResult;
  /** Inputs whose stored testValue the save dropped (every V2 save strips them). */
  testValuesDropped: string[];
}

export async function resetDraftToPublished(input: ResetInput): Promise<ResetData | ResetDryRunData> {
  const guard = await resolveDraftTarget(input.uuid, "v2");
  if (!guard.ok) throw new CliError(guard.message, { code: `AD_DRAFT_GUARD_${guard.reason}`, details: guard });
  const draftUuid = guard.draft.uuid;
  const publishedUuid = guard.publishedUuid;
  if (!publishedUuid) {
    throw new CliError(`Draft ${draftUuid} was never published: there is no published copy to reset it to.`, {
      code: "AD_RESET_NO_PUBLISHED",
      details: { uuid: draftUuid },
    });
  }
  const live = guard.draft.raw as V2MethodResponse;
  const published = guard.switchedFromPublished ? (guard.initial.raw as V2MethodResponse) : await v2.fetchRawMethod(publishedUuid);

  const before = fingerprints(live, input.env);
  const target = fingerprints(published, input.env);
  const body = buildResetBody(live, published);
  const v = validateMethodV2({ after: body });
  const common: ResetCommon = {
    draftUuid,
    publishedUuid,
    switchedFromPublished: guard.switchedFromPublished,
    changes: logicDiff(live, published, input.env, 50),
    validation: { errors: v.errors, warnings: v.warnings },
  };
  const inSync = before.logic === target.logic;
  const bodyDiffers = before.stored === null || target.stored === null || before.stored !== target.stored;
  if (input.dryRun || (inSync && !bodyDiffers)) {
    return {
      ...common,
      action: inSync && !bodyDiffers ? "UNCHANGED" : "DRY_RUN",
      draftVersion: versionName(live),
      publishedVersion: versionName(published),
      inSync,
      bodyDiffers,
    };
  }

  const previousVersion = versionName(live);
  await input.confirm(`reset draft ${draftUuid} to its published copy`, [
    ["Method", String(live.name ?? guard.draft.name)],
    ["Draft UUID", draftUuid],
    ["Published UUID", publishedUuid],
    ["Draft version", `${previousVersion ?? "?"} (its changes since the publish are overwritten)`],
    ["Published version", versionName(published) ?? "?"],
    ["Logic differences", inSync ? "none (stored body only)" : common.changes.slice(0, 5).join(", ") + (common.changes.length > 5 ? ", …" : "")],
  ]);

  const withTestValues = (await storedTestValues(draftUuid)) ?? [];
  const fresh = await assertDraftUnchanged(draftUuid, live, "Nothing was reset; re-run the reset.");
  logIntent("POST", "/rest/api/automation/chain/v2", { draftUuid, version: previousVersion, resetTo: publishedUuid });
  let compiledCache: CompiledCacheResult = { ok: false, uuids: [], routes: [] };
  let after: V2MethodResponse;
  try {
    const { testSuite: _suite, ...sent } = body;
    await postChainV2(sent as V2MethodResponse);
    after = await v2.fetchRawMethod(draftUuid);
  } finally {
    compiledCache = await invalidateCompiledCache([draftUuid]);
    await CacheManager.invalidate(draftUuid);
    if (!compiledCache.ok) {
      input.warn(`Compiled-cache eviction failed on every route; tests may run the previous body. Retry with: wi-impl cache ${draftUuid} --env ${input.env} --yes`);
    }
  }

  const testCases = await guardTestCases({ chainUuid: draftUuid, before: fresh, after, keep: input.keepCaseChanges, warn: input.warn });
  const now = fingerprints(after, input.env);
  if (now.logic !== target.logic) {
    throw new CliError(
      `Saved, but the draft read back does not carry the published logic (${logicDiff(after, published, input.env, 10).join(", ")}). ` +
        `The server changed the copied body; compare with: wi-impl ad history diff ${draftUuid}`,
      {
        code: "AD_SAVE_VERIFY_FAILED",
        details: { uuid: draftUuid, publishedUuid, version: versionName(after), contentDiff: logicDiff(after, published, input.env, 50), testCases },
      },
    );
  }
  const stillDiffers = now.stored === null || target.stored === null || now.stored !== target.stored;
  if (stillDiffers) {
    input.warn(
      `The draft now carries the published logic (inSync), but its stored body still differs from the published copy (bodyDiffers): ` +
        `the server normalised a field the fingerprint ignores (an encoding flag, a description, a label).`,
    );
  }
  let testValuesDropped: string[] = [];
  if (withTestValues.length > 0) {
    const kept = await storedTestValues(draftUuid);
    if (kept) testValuesDropped = withTestValues.filter((c) => !kept.includes(c));
    if (testValuesDropped.length > 0) input.warn(testValueDropWarning(testValuesDropped, "dropped"));
  }
  return {
    ...common,
    action: "RESET",
    previousVersion,
    version: versionName(after),
    inSync: true,
    bodyDiffers: stillDiffers,
    compiledCache,
    testCases,
    testValuesDropped,
  };
}
