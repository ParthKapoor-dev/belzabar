// The fresh V2 read behind `show --compact` / `--story` and `outputs`, so the
// views agree on names (V2 keys = what save ops and create specs take).

import { CliError, currentCacheEnv, isObj } from "@belzabar/core";
import { adApi } from "./api/index";
import * as v2 from "./api/v2";
import { isMethodGone, markMethodGone } from "./method-finder";
import { isServiceApiRecord } from "./parser/v1";
import type { HydratedMethod } from "./types/common";
import type { V2Step } from "./types/v2-wire";
import { applyLegacyLoops, legacyLoopShowWarning } from "./v1-only";

/**
 * V2, fresh (never the V1-shaped cache). Falls back to the V1 parse only when
 * the V2 route refuses the method (some old bodies fail the server's V2
 * conversion); an unknown uuid still fails.
 */
export async function fetchViewMethod(uuid: string, warn: (m: string) => void): Promise<HydratedMethod> {
  try {
    const method = await fetchV2Named(uuid);
    // K1: a loop the older editor stored only in V1 is invisible on V2; mark it from a V1 read.
    const loops = await applyLegacyLoops(method, method.parsedSteps.map((s) => s.raw as V2Step));
    if (loops.length > 0) warn(legacyLoopShowWarning(loops));
    return method;
  } catch (err) {
    if (err instanceof CliError && (err.code === "METHOD_NOT_FOUND" || err.code === "AD_API_UUID")) throw err;
    warn(`V2 read failed (${(err as Error).message}); showing the V1 parse, whose input names are UI labels, not save keys.`);
    return adApi.fetchMethod(uuid, "v1");
  }
}

/**
 * A V2 read for a view. The V2 body of a service's own method (no chain) names nothing, so
 * its name, category, state and uuid come from the V1 record. Views only: a write still
 * sees an unknown state there and refuses.
 */
async function fetchV2Named(uuid: string): Promise<HydratedMethod> {
  const method = await adApi.fetchMethod(uuid, "v2");
  if (method.uuid || method.state !== "UNKNOWN") return method;
  const record = await adApi.fetchMethod(uuid, "v1").catch(() => null);
  if (!record || !isServiceApiRecord(record.raw)) return method;
  const { name, summary, storedSummary, category, state, referenceId, version, raw } = record;
  return { ...method, uuid: record.uuid, name, summary, storedSummary, category, state, referenceId, version, raw, parseWarnings: [] };
}

/** The method uuid an AD_API_UUID refusal names, if `err` is one. */
export function methodOfApiUuid(err: unknown): string | null {
  const id = err instanceof CliError && err.code === "AD_API_UUID" && isObj(err.details) ? err.details.methodUuid : null;
  return typeof id === "string" ? id : null;
}

/** `read(uuid)`; for a method's automation-API uuid, warn and read the method itself (`ad show`). */
export async function followApiUuid(uuid: string, warn: (m: string) => void, read: (uuid: string) => Promise<HydratedMethod>): Promise<HydratedMethod> {
  try {
    return await read(uuid);
  } catch (err) {
    const method = methodOfApiUuid(err);
    if (!method) throw err;
    warn(`${(err as Error).message} Showing that method.`);
    return read(method);
  }
}

function deletedError(uuid: string): CliError {
  return new CliError(`Method ${uuid} is deleted (soft-deleted: the V1 route still serves the record, V2 does not).`, {
    code: "METHOD_NOT_FOUND",
    details: { uuid, deleted: true },
  });
}

/**
 * A fetch for `show` / `fetch`. V1 keeps serving soft-deleted methods (their
 * V1 fields do not mark deletion), so a fresh V1 read runs a V2 read beside it:
 * METHOD_NOT_FOUND there means deleted → METHOD_NOT_FOUND {deleted: true},
 * the same answer V2 and `show --compact` give. Other V2 failures (old bodies
 * the server cannot convert) are ignored.
 */
export async function fetchMethodChecked(uuid: string, version: "v1" | "v2"): Promise<HydratedMethod> {
  if (version === "v2") return fetchV2Named(uuid);
  const [method, probe] = await Promise.all([
    adApi.fetchMethod(uuid, "v1"),
    v2.fetchRawMethod(uuid).then(
      () => null,
      (e: unknown) => e,
    ),
  ]);
  if (probe instanceof CliError && probe.code === "METHOD_NOT_FOUND") throw deletedError(uuid);
  return method;
}

/**
 * A V1 read for a command that runs or changes the method. The server still
 * runs a soft-deleted method and its V1 body is the same as before the delete,
 * so the automation API the body names is looked up (one GET): gone means
 * deleted → METHOD_NOT_FOUND {deleted: true}. Any doubt is a live method.
 */
export async function fetchLiveMethod(uuid: string): Promise<HydratedMethod> {
  const method = await adApi.fetchMethod(uuid, "v1");
  await assertNotDeleted(uuid, method.raw);
  return method;
}

/** The deleted check of {@link fetchLiveMethod}, for a raw V1 body already read. */
export async function assertNotDeleted(uuid: string, v1Record: unknown): Promise<void> {
  if (!(await v2.lacksAutomationApi(v1Record))) return;
  await markMethodGone(currentCacheEnv(), uuid);
  throw deletedError(uuid);
}

/** A cached read of a uuid this env already saw deleted (a gone mark) is refused the same way. */
export async function assertNotKnownDeleted(uuid: string): Promise<void> {
  if (await isMethodGone(currentCacheEnv(), uuid)) throw deletedError(uuid);
}
