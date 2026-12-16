// `ad save --replace-with <spec.json>` (L11): a compact create spec → the
// overlay that makes a draft's contract and steps exactly the spec's. The
// method keeps its identity (uuid, category; its name unless the spec sets
// one). Every fetched step is removed and the spec's steps are added; method
// inputs / variables / outputs the spec does not list are removed, the others
// are upserted with every attribute the spec leaves out reset to the create
// default (type STRING, required false, no description or default). A kept
// key keeps its uuid, so callers' mappings and test cases still resolve.
// The overlay then runs through the normal save pipeline.

import { CliError, isObj, type Obj } from "@belzabar/core";
import type { V2MethodResponse } from "../types/v2-wire";
import { isRawV2Step } from "../serialize/compact";

const REPLACE_KEYS = new Set(["name", "category", "summary", "description", "inputs", "variables", "outputs", "steps"]);
const LISTS = [
  ["inputs", "input"],
  ["variables", "variable"],
  ["outputs", "output"],
] as const;

/** Spec field → {key, …attributes} (a bare string is the key). */
function specField(f: unknown, where: string): Obj {
  if (typeof f === "string") return { key: f };
  if (isObj(f) && typeof f.key === "string" && f.key.trim()) return { ...f, key: f.key.trim() };
  throw new CliError(`${where} must be a key string or an object {key, type, …}.`, { code: "AD_SPEC_INVALID", details: { path: where } });
}

/** spec.category must name the draft's own category: a replace never moves a method. */
function assertSameCategory(spec: Obj, live: V2MethodResponse): void {
  if (spec.category === undefined) return;
  const svc = live.metadata?.service;
  const want = String(spec.category).trim().toLowerCase();
  const names = [svc?.name, svc?.uuid, svc?.id].filter((v) => v !== undefined && v !== null).map((v) => String(v).trim().toLowerCase());
  if (names.includes(want)) return;
  throw new CliError(
    `spec.category ${String(spec.category)} is not the draft's category (${svc?.name ?? "?"}); --replace-with keeps the method's category. ` +
      `Drop "category" from the spec, or create the method there with \`wi-impl ad create\`.`,
    { code: "AD_SPEC_INVALID", details: { path: "category", spec: spec.category, draft: svc?.name ?? null } },
  );
}

/**
 * The `ad save` overlay that replaces `live`'s contract and steps with the
 * spec's. Pure; the spec's codeFile / sqlFile references must already be
 * inlined (readSpecFile).
 */
export function replaceOverlay(spec: unknown, live: V2MethodResponse): Obj {
  if (!isObj(spec)) throw new CliError("The --replace-with spec must be a JSON object.", { code: "AD_SPEC_INVALID" });
  const unknown = Object.keys(spec).filter((k) => !REPLACE_KEYS.has(k));
  if (unknown.length > 0) {
    throw new CliError(`Unknown spec key(s) for --replace-with: ${unknown.join(", ")}. Supported: ${[...REPLACE_KEYS].join(", ")}.`, {
      code: "AD_SPEC_UNKNOWN_KEY",
      details: { unknown },
    });
  }
  for (const k of ["inputs", "variables", "outputs", "steps"] as const) {
    if (k in spec && !Array.isArray(spec[k])) throw new CliError(`spec.${k} must be an array.`, { code: "AD_SPEC_INVALID", details: { path: k } });
  }
  const steps = (spec.steps as unknown[] | undefined) ?? [];
  const raw = steps.findIndex((s) => isRawV2Step(s));
  if (raw >= 0) {
    throw new CliError(`spec.steps[${raw}] is a raw V2 step; --replace-with takes compact steps (service / code / sql), as \`ad save\` ops do.`, {
      code: "AD_SPEC_INVALID",
      details: { path: `steps[${raw}]` },
    });
  }
  assertSameCategory(spec, live);

  const overlay: Obj = {};
  for (const k of ["name", "summary", "description"] as const) if (typeof spec[k] === "string") overlay[k] = spec[k];
  const ops: Obj[] = (live.steps ?? []).map((_, i) => ({ op: "remove-step", step: i + 1 }));
  for (const [list, kind] of LISTS) {
    const current = ((live as Record<string, unknown>)[list] as unknown[] | undefined) ?? [];
    const wanted = ((spec[list] as unknown[] | undefined) ?? []).map((f, i) => specField(f, `${list}[${i}]`));
    const keys = new Set(wanted.map((f) => f.key as string));
    // a keyless output (older methods) is named by its fieldCode, as remove-output takes it
    const curKey = (f: unknown) => (isObj(f) ? (typeof f.key === "string" && f.key ? f.key : kind === "output" && typeof f.fieldCode === "string" ? f.fieldCode : null) : null);
    for (const f of current) {
      const k = curKey(f);
      if (k && !keys.has(k)) ops.push({ op: `remove-${kind}`, key: k });
    }
    for (const f of wanted) {
      const existing = current.find((c) => curKey(c) === f.key);
      ops.push({ op: `set-${kind}`, ...resetAttributes(f, existing, kind), ...f });
    }
  }
  for (const s of steps) ops.push({ op: "add-step", step: s });
  overlay.ops = ops;
  return overlay;
}

/**
 * The attributes a kept field must lose when the spec leaves them out (the
 * set-* ops merge): type and required back to the create defaults, name to
 * the key, and a stored description or default cleared.
 */
function resetAttributes(f: Obj, existing: unknown, kind: "input" | "variable" | "output"): Obj {
  const out: Obj = { name: f.key, type: "STRING" };
  if (kind !== "output") out.required = false;
  if (!isObj(existing)) return out;
  if (typeof existing.description === "string" && existing.description !== "") out.description = "";
  if (kind !== "output" && existing.defaultValue !== undefined && existing.defaultValue !== null) out.default = null;
  return out;
}
