// Opt-in multi-env / multi-uuid reads (J5): `ad state`, `ad show --compact` and
// `ad sql run` take several uuids and/or `--envs a,b,c`, run the single call for
// each (env, uuid) pair concurrently (each env in its own `Config.runInEnv`
// scope) and return the results keyed by env and uuid. Single calls never come
// through here, so their output is unchanged.

import {
  CliError,
  Config,
  createLimiter,
  failWithData,
  ok,
  type CommandContext,
  type CommandEnvelope,
  type CommandError,
  type CommandResult,
  type HumanPresenterHelpers,
} from "@belzabar/core";

/** Calls in flight at once (each is a few requests). */
export const FAN_OUT_CONCURRENCY = 6;

/** One call's result: the single command's `data`, or its error. */
interface FanOutEntry<T> {
  ok: boolean;
  data?: T;
  error?: CommandError;
  /** Warnings the call raised. */
  warnings?: string[];
}

export interface FanOutData<T> {
  /** `--envs`, as resolved (full env names, in the order given). */
  envs?: string[];
  /** The env every call ran on, when `--envs` was not given. */
  env?: string;
  /** The uuids, in the order given (duplicates dropped). */
  uuids?: string[];
  /** With `--envs`: per env, the entry (`ad sql run`) or per uuid the entry (`ad state`, `ad show`). */
  byEnv?: Record<string, FanOutEntry<T> | Record<string, FanOutEntry<T>>>;
  /** Several uuids without `--envs`: per uuid, the entry. */
  byUuid?: Record<string, FanOutEntry<T>>;
  calls: number;
  okCount: number;
  failedCount: number;
}

/**
 * Parse `--envs a,b,c`: each name is a configured env, or a short name that
 * becomes `<project>-<name>` after the active env's prefix (`qa` → `acme-qa`
 * when the active env is `acme-dev`). Unknown → INVALID_ENV. undefined → null.
 */
export function parseEnvsFlag(raw: string | undefined): string[] | null {
  if (raw === undefined) return null;
  const names = [...new Set(raw.split(",").map((s) => s.trim()).filter(Boolean))];
  if (names.length === 0) throw new CliError("--envs needs at least one environment name (e.g. --envs dev,qa).", { code: "MISSING_VALUE" });
  const known = Object.keys(Config.getAllEnvs());
  const prefix = Config.activeEnv.name.split(/[-_]/)[0] ?? "";
  const resolved = names.map((n) => {
    if (known.includes(n)) return n;
    const full = known.find((k) => prefix && (k === `${prefix}-${n}` || k === `${prefix}_${n}`));
    if (full) return full;
    throw new CliError(`Unknown environment '${n}' in --envs. Available: ${known.join(", ")}`, {
      code: "INVALID_ENV",
      details: { env: n, available: known },
    });
  });
  return [...new Set(resolved)];
}

/** `--envs` and `--env` name the target differently: refuse both together. */
export function assertEnvsAlone(envs: string[] | null, context: CommandContext): void {
  if (envs && context.envExplicit) {
    throw new CliError("Pass either --env <name> or --envs <a,b,...>, not both.", { code: "INVALID_ARGS" });
  }
}

function toError(e: unknown): CommandError {
  if (e instanceof CliError) return { code: e.code, message: e.message, ...(e.details !== undefined ? { details: e.details } : {}) };
  return { code: "UNHANDLED_EXCEPTION", message: e instanceof Error ? e.message : String(e) };
}

/**
 * Run `call(uuid, context)` for every env × uuid (`envs` null: the active env
 * only; `uuids` null: one call per env), FAN_OUT_CONCURRENCY at a time. ok:false
 * only when every call failed; otherwise ok, with the failures in the entries,
 * `failedCount` and a warning naming them.
 */
export async function fanOut<T>(
  opts: { envs: string[] | null; uuids: string[] | null; context: CommandContext },
  call: (uuid: string | null, context: CommandContext) => Promise<CommandResult<T>>,
): Promise<CommandResult<FanOutData<T>>> {
  const { envs, uuids, context } = opts;
  const limit = createLimiter(FAN_OUT_CONCURRENCY);
  const keys: Array<string | null> = uuids ?? [null];
  const run = async (env: string | null, uuid: string | null): Promise<FanOutEntry<T>> => {
    const warnings: string[] = [];
    const ctx: CommandContext = {
      ...context,
      ...(env ? { env: Config.getAllEnvs()[env]!, envExplicit: true } : {}),
      warn: (m: string) => { warnings.push(m); },
    };
    const once = () => call(uuid, ctx);
    let entry: FanOutEntry<T>;
    try {
      const r = await (env ? Config.runInEnv(env, once) : once());
      entry = r.ok
        ? { ok: true, data: r.data }
        : { ok: false, error: r.error, ...(r.data !== undefined && r.data !== null ? { data: r.data as T } : {}) };
    } catch (e) {
      entry = { ok: false, error: toError(e) };
    }
    return warnings.length ? { ...entry, warnings } : entry;
  };

  const tasks = (envs ?? [null]).flatMap((env) => keys.map((uuid) => ({ env, uuid, p: limit(() => run(env, uuid)) })));
  const results = await Promise.all(tasks.map(async (t) => ({ ...t, entry: await t.p })));

  const data: FanOutData<T> = { calls: results.length, okCount: 0, failedCount: 0 };
  if (envs) data.envs = envs;
  else data.env = context.env.name;
  if (uuids) data.uuids = uuids;
  const failures: string[] = [];
  for (const { env, uuid, entry } of results) {
    if (entry.ok) data.okCount++;
    else {
      data.failedCount++;
      failures.push(`${[env, uuid].filter(Boolean).join(" ")}: ${entry.error?.code}`);
    }
    if (env) {
      data.byEnv ??= {};
      if (uuid === null) data.byEnv[env] = entry;
      else ((data.byEnv[env] ??= {}) as Record<string, FanOutEntry<T>>)[uuid] = entry;
    } else if (uuid !== null) {
      (data.byUuid ??= {})[uuid] = entry;
    }
  }
  if (data.failedCount > 0 && data.okCount === 0) {
    const first = results[0]!.entry.error!;
    return failWithData("FAN_OUT_FAILED", `All ${data.calls} calls failed (first: ${first.code}: ${first.message})`, data);
  }
  if (data.failedCount > 0) {
    context.warn(`${data.failedCount} of ${data.calls} calls failed (${failures.slice(0, 5).join("; ")}${failures.length > 5 ? "; …" : ""}): see each entry's error.`);
  }
  return ok(data);
}

/** True when `data` is a fan-out result (multi-env / multi-uuid). */
export function isFanOut(data: unknown): data is FanOutData<unknown> {
  return !!data && typeof data === "object" && typeof (data as FanOutData<unknown>).calls === "number" && ("byEnv" in data || "byUuid" in data);
}

/** Human view of a fan-out: a section per call, rendered by the single command's presenter. */
export function presentFanOut<T>(
  envelope: CommandEnvelope<unknown>,
  data: FanOutData<T>,
  ui: HumanPresenterHelpers,
  present: ((envelope: CommandEnvelope<unknown>, ui: HumanPresenterHelpers) => void) | undefined,
): void {
  const show = (title: string, entry: FanOutEntry<T>) => {
    ui.section(title);
    if (!entry.ok) {
      ui.error(`${entry.error?.code}: ${entry.error?.message}`);
      return;
    }
    if (present) present({ ...envelope, ok: true, data: entry.data, error: null }, ui);
    else ui.object(entry.data);
    for (const w of entry.warnings ?? []) ui.warn(w);
  };
  for (const [env, v] of Object.entries(data.byEnv ?? {})) {
    if (data.uuids) for (const [uuid, entry] of Object.entries(v as Record<string, FanOutEntry<T>>)) show(`${env}  ${uuid}`, entry);
    else show(env, v as FanOutEntry<T>);
  }
  for (const [uuid, entry] of Object.entries(data.byUuid ?? {})) show(uuid, entry);
  ui.text(`${data.okCount} of ${data.calls} calls succeeded.`);
}
