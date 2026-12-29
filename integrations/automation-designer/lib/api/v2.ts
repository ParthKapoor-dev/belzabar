// V2 Automation Designer reads: the raw `GET /chain/v2/{uuid}` body.
// `adApi.fetchMethod(uuid, "v2")` parses it; the save / create / delete
// pipeline (lib/save/, the only write route) reads it through
// fetchRawMethod too. Writes live in lib/save/api.ts; other reads are V1.

import { apiFetch, CliError, currentCacheEnv, ensureApiOk, expectJson, isObj } from "@belzabar/core";
import { markMethodGone, unmarkMethodGone } from "../method-finder";
import { fetchRawChain, normalizeUuid } from "@belzabar/core/platform";
import type { V2MethodResponse } from "../types/v2-wire";
import { fetchRawMethod as fetchV1Method } from "./v1";

function checkResponse(response: Response, path: string): Promise<void> {
  return ensureApiOk(response, { path, code: "AD_API_ERROR" });
}

/**
 * Parse a chain GET. 404 — and 200 with an empty/`null` body, which is how
 * the server answers an unknown uuid — are METHOD_NOT_FOUND.
 */
async function fetchChainJson<T>(response: Response, path: string, uuid: string): Promise<T> {
  if (response.ok || response.status === 404) {
    return expectJson<T>(response, {
      path,
      notFoundCode: "METHOD_NOT_FOUND",
      notFoundMessage: `Method not found: ${uuid}`,
      details: { uuid },
    });
  }
  // A soft-deleted method has no automation API: the V2 GET answers 400 with
  // an NPE ("automationAPI" is null) while V1 still returns the record. A JVM
  // that has thrown it often enough drops the message (bare
  // `java.lang.NullPointerException`, live), which says nothing about the
  // cause: then the API record itself is looked up.
  if (response.status === 400) {
    const text = await response.clone().text().catch(() => "");
    if (/automationAPI\\?"? is null/.test(text) || (/NullPointerException/.test(text) && (await hasNoAutomationApi(uuid)))) {
      throw new CliError(`Method ${uuid} has no automation API on the server (soft-deleted?).`, {
        code: "METHOD_NOT_FOUND",
        details: { uuid, path, status: 400, reason: "automationAPI is null" },
      });
    }
  }
  await checkResponse(response, path);
  throw new Error("unreachable");
}

/**
 * True only when the method's V1 record names its automation API and the server no longer
 * has that API (200 with an empty body), which is what a soft delete leaves behind. Any
 * doubt (no V1 record, no API uuid in it, a failed read) is false: a live method the
 * server merely cannot convert must never be called deleted.
 */
async function hasNoAutomationApi(uuid: string): Promise<boolean> {
  try {
    const record = await fetchRawChain<Record<string, unknown>>(uuid, PROBE);
    return record.found && (await lacksAutomationApi(record.body));
  } catch {
    return false;
  }
}

const unreadable = (): never => { throw new Error("unreadable"); }; // an error or a non-JSON answer proves nothing
const PROBE = { onError: unreadable, badJson: unreadable };

/** {@link hasNoAutomationApi} for a V1 record already read: one GET, of the automation API it names. */
export async function lacksAutomationApi(v1Record: unknown): Promise<boolean> {
  const api = isObj(v1Record) ? normalizeUuid(v1Record.automationApiUuid) : null;
  if (!api) return false;
  try {
    const got = await fetchRawChain(api, PROBE);
    return !got.found && got.reason === "empty";
  } catch {
    return false;
  }
}

export async function fetchRawMethod(uuid: string): Promise<V2MethodResponse> {
  const path = `/rest/api/automation/chain/v2/${uuid}?basicInfo=false`;
  const response = await apiFetch(path, { method: "GET", authMode: "Bearer" });
  try {
    const body = await fetchChainJson<V2MethodResponse>(response, path, uuid);
    // No identity at all: an automation-API uuid. The V1 read names the method (AD_API_UUID).
    if (!body.uuid && !body.metadata) await fetchV1Method(uuid);
    await unmarkMethodGone(currentCacheEnv(), uuid);
    return body;
  } catch (err) {
    // Unknown or soft-deleted: drop it from the cached method index (find/callers).
    if (err instanceof CliError && err.code === "METHOD_NOT_FOUND") await markMethodGone(currentCacheEnv(), uuid);
    throw err;
  }
}
