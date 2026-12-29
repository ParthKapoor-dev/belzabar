// Callee contracts + db accounts for the compact expander (lib/serialize/compact).
// Read-only lookups on the target env, cached like the validator's L4:
//   GET /rest/api/automation-systems/{svc}/automation-apis/{uri}   (lib/validate/online fetchContractEntry)
//   GET /rest/api/automation-systems/{svc}/auth                    (db_service accounts: id + nickname)

import { apiFetch, CliError, isObj, readJsonOrNull } from "@belzabar/core";
import { fetchContractEntry, suggestServiceSplit } from "../validate/online";
import { compactService, emptyCatalog, splitService, type DbAccount, type ServiceCatalog } from "../serialize/compact";
import { stepService } from "../serialize/ops";
import type { V2MethodResponse, V2Step } from "../types/v2-wire";

/** `"svc/method"` names a list of compact steps calls. */
export function servicesOfCompactSteps(steps: unknown[]): string[] {
  const out: string[] = [];
  for (const s of steps) if (isObj(s)) {
    const svc = compactService(s);
    if (svc) out.push(svc);
  }
  return out;
}

/** Services the structural ops need: new steps' callees, and updated steps whose inputs/sql/account/outputs (or replaceOutputs) change. */
export function servicesOfOps(live: V2MethodResponse, ops: unknown): string[] {
  if (!Array.isArray(ops)) return [];
  const steps: V2Step[] = Array.isArray(live.steps) ? live.steps : [];
  const out: string[] = [];
  for (const op of ops) {
    if (!isObj(op)) continue;
    if (op.op === "add-step" && isObj(op.step)) out.push(...servicesOfCompactSteps([op.step]));
    if (op.op === "update-step" && typeof op.step === "number" && isObj(op.set)) {
      const s = steps[op.step - 1];
      const svc = s ? stepService(s) : null;
      if (typeof op.set.service === "string") out.push(op.set.service.trim()); // a new target: its contract binds every field
      else if (svc && ["inputs", "sql", "account", "outputs", "replaceOutputs"].some((k) => k in (op.set as object))) out.push(svc);
    }
  }
  return out;
}

async function fetchAccounts(service: string): Promise<DbAccount[]> {
  const path = `/rest/api/automation-systems/${encodeURIComponent(service)}/auth`;
  const res = await apiFetch(path, { method: "GET", authMode: "Bearer" });
  if (!res.ok) {
    throw new CliError(`Could not list the accounts of ${service} (${res.status}).`, { code: "AD_API_ERROR", details: { path, status: res.status } });
  }
  const body: unknown = (await readJsonOrNull<unknown>(res, { path })) ?? [];
  return (Array.isArray(body) ? body : [])
    .filter(isObj)
    .filter((a) => typeof a.id === "number" || typeof a.id === "string")
    .map((a) => ({ id: a.id as number | string, nickname: typeof a.nickname === "string" ? a.nickname : null }));
}

/**
 * Load every contract (and db_service accounts) the names need. Unknown APIs
 * map to null. Contracts come from the 1 h cache unless `fresh`; the ones that
 * did are listed in `cachedAt`.
 */
export async function loadServiceCatalog(services: string[], opts: { fresh?: boolean } = {}): Promise<ServiceCatalog> {
  const cat = emptyCatalog();
  cat.cachedAt = new Map();
  for (const name of new Set(services)) {
    const sm = splitService(name);
    if (!sm) continue; // expandCompactStep reports the malformed name
    try {
      const { contract, cachedAt } = await fetchContractEntry(sm.service, sm.method, opts.fresh);
      cat.contracts.set(name, contract);
      const split = contract ? null : await suggestServiceSplit(sm.service, sm.method);
      if (split) (cat.suggestions ??= new Map()).set(name, split);
      if (cachedAt !== null) cat.cachedAt.set(name, cachedAt);
    } catch (e) {
      throw new CliError(`Could not look up ${name}: ${e instanceof Error ? e.message : String(e)}`, { code: "AD_API_ERROR", details: { service: name } });
    }
    if (sm.service === "db_service" && !cat.accounts.has(sm.service)) cat.accounts.set(sm.service, await fetchAccounts(sm.service));
  }
  return cat;
}

/** A refusal that names a callee contract (a key, output, service or account it lacks). */
function contractRefusal(err: CliError): boolean {
  const list = isObj(err.details) && Array.isArray(err.details.notApplied) ? err.details.notApplied : [];
  return list.some((n) => isObj(n) && typeof n.reason === "string" && /callee|of the service|resolve to an automation API|not an account/.test(n.reason));
}

/**
 * Build on the callee contracts of `services`. They come from a 1 h cache,
 * which can predate a callee's publish (a new input or output refused as
 * unknown), so a `code` refusal built on cached contracts is rebuilt once on
 * contracts read online now; only that answer can refuse, and its message
 * says so (`details.contractsRereadOnline`). Used by `ad save` and `ad create`.
 */
export async function withCalleeContracts<T>(services: string[], code: string, build: (catalog: ServiceCatalog) => T): Promise<T> {
  const catalog = await loadServiceCatalog(services);
  try {
    return build(catalog);
  } catch (err) {
    const cached = [...(catalog.cachedAt ?? new Map<string, number>())];
    if (!(err instanceof CliError) || err.code !== code || cached.length === 0 || !contractRefusal(err)) throw err;
    try {
      return build(await loadServiceCatalog(services, { fresh: true }));
    } catch (again) {
      if (!(again instanceof CliError) || again.code !== code) throw again;
      const ages = cached.map(([s, at]) => `${s} (cached ${Math.max(0, Math.round((Date.now() - at) / 60000))} min ago)`).join(", ");
      throw new CliError(`${again.message} (Callee contracts re-read online just now; the cached copies were: ${ages}.)`, {
        code: again.code,
        details: { ...(isObj(again.details) ? again.details : {}), contractsRereadOnline: cached.map(([s]) => s) },
      });
    }
  }
}
