// L3 — cross-step reference graph.
//
// Symbols a step can read: method inputs, variables, and the output fieldCodes
// of earlier steps (a custom-code output's key too: the server rewrites
// fieldCode := key), plus platform helpers. Every `#{root…}` in step inputs,
// custom code, conditions and loop sources must resolve to one of them.

import { customCodeSource, LOOP_NAME_RE, loopConfig } from "./steps";
import { jsonPath, stepKind, stepRef, walkInputs } from "./schema";
import { scanSpel, spelRoots } from "./spel";
import { arr, str, type Report, type StepRef } from "./types";
import { isObj, own, str as nonBlank } from "@belzabar/core";

/** Roots the platform provides in every SpEL context (LoggedInUser: seen on a dev env). */
const PLATFORM_ROOTS = new Set(["util", "QUOTE", "ESCAPE", "JSON", "Math", "T", "LoggedInUser"]);
/**
 * Per-step flags the engine sets: serviceSuccess<n>[_<i>] and, when a step's
 * abort-on-failure is off, serviceFail<n>[_<i>] (both seen on a dev env).
 */
const PLATFORM_ROOT_RE = /^service(?:Success|Fail)\d+(?:_\d+)*$/;

function isPlatformRoot(name: string): boolean {
  return PLATFORM_ROOTS.has(name) || PLATFORM_ROOT_RE.test(name);
}

interface Sym {
  /** Names defined before step i (inputs, variables, outputs of steps < i). */
  before: Set<string>;
  /** Names written only by step i or later. */
  laterOrOwn: Set<string>;
  own: Set<string>;
  /** In a serial loop: the variables this step writes, which its next iterations read back (an accumulator). */
  accumulators?: Map<string, { hasDefault: boolean }>;
}

export function checkGraph(body: Record<string, unknown>, report: Report): void {
  const steps = arr(body.steps);
  const inputs = arr(body.inputs).filter(isObj);
  const variables = arr(body.variables).filter(isObj);
  const inputKeys = inputs.map((f) => nonBlank(f.key)).filter((k): k is string => !!k);
  const varKeys = new Set(variables.map((f) => nonBlank(f.key)).filter((k): k is string => !!k));
  // A variable with no default that some step writes (inputReference) is empty
  // until its first writer has run: model the write as that step's output.
  const outputsOf = steps.map((s) => stepOutputNames(s));
  const lateVars = new Set<string>();
  for (const v of variables) {
    const k = nonBlank(v.key);
    if (!k || nonBlank(typeof v.defaultValue === "string" ? v.defaultValue : v.defaultValue == null ? undefined : String(v.defaultValue))) continue;
    const first = steps.findIndex((s) => isObj(s) && arr(s.outputs).some((o) => isObj(o) && isObj(o.inputReference) && o.inputReference.reference === k));
    if (first >= 0) {
      lateVars.add(k);
      outputsOf[first]!.push(k);
    }
  }
  const base = new Set<string>([...inputKeys, ...[...varKeys].filter((k) => !lateVars.has(k))]);

  if (steps.length === 0) {
    report({ rule: "AD-GRAPH-006", message: "The method has no steps; every output returns null.", path: "steps", evidence: "v2_empty_steps" });
  }

  // Method-level keys.
  const seenIn = new Map<string, number>();
  inputs.forEach((f, i) => {
    const k = nonBlank(f.key);
    if (!k) return;
    if (seenIn.has(k)) report({ rule: "AD-GRAPH-001", message: `Method input key "${k}" is declared twice (inputs[${seenIn.get(k)}] and inputs[${i}]).`, path: jsonPath(["inputs", i, "key"]) });
    else seenIn.set(k, i);
  });
  variables.forEach((v, i) => {
    const k = nonBlank(v.key);
    if (k && seenIn.has(k)) report({ rule: "AD-GRAPH-002", message: `Variable "${k}" has the same key as a method input; bindings become ambiguous.`, path: jsonPath(["variables", i, "key"]), fix: "Rename the variable." });
  });

  // Method outputs must be written by something.
  const methodOutputKeys = new Set<string>();
  const allStepNames = new Set<string>(outputsOf.flat());
  const stepOutputUuids = new Set<string>();
  for (const s of steps) for (const o of arr(isObj(s) ? s.outputs : []).filter(isObj)) {
    const u = nonBlank(o.uuid);
    if (u) stepOutputUuids.add(u.toLowerCase());
  }
  arr(body.outputs).forEach((o, i) => {
    if (!isObj(o)) return;
    const k = nonBlank(o.key);
    if (k) methodOutputKeys.add(k);
    const ref = k ?? nonBlank(o.fieldCode);
    if (!ref) return; // OK1 reports the missing key
    const refUuid = nonBlank(o.referenceUuid)?.toLowerCase();
    if (!allStepNames.has(ref) && !varKeys.has(ref) && !inputKeys.includes(ref) && !(refUuid && stepOutputUuids.has(refUuid))) {
      report({ rule: "M3", message: `Method output "${ref}" is not written by any step output, variable or input; it returns null.`, path: jsonPath(["outputs", i, "key"]), fix: "Name a step output fieldCode (or variable) after it, or remove the output.", evidence: "v2_method_output_unbound: returns null" });
    }
  });

  const seenIds = new Map<string, number>();
  const seenNames = new Map<string, number>();
  const seenCodes = new Map<string, number>();
  let deadAfter: number | null = null;

  steps.forEach((s, i) => {
    if (!isObj(s)) return;
    const ref = stepRef(s, i);
    const at = (...rest: Array<string | number>) => jsonPath(["steps", i, ...rest]);
    const props = isObj(s.properties) ? s.properties : {};
    const sym = symbolsAt(i, base, outputsOf);
    const loop = loopConfig(props);
    if (loop && loop.executeParallel !== true) sym.accumulators = accumulatorsOf(s, variables);

    if (deadAfter !== null) {
      report({ rule: "AD-GRAPH-005", message: `Step ${i + 1} follows an unconditional exception.raise (step ${deadAfter + 1}) and can never run.`, path: jsonPath(["steps", i]), step: ref });
    }

    const id = nonBlank(s.id)?.toLowerCase();
    if (id) {
      if (seenIds.has(id)) report({ rule: "S3", message: `Step id is also used by step ${seenIds.get(id)! + 1}; the earlier step runs with its outputs dropped.`, path: at("id"), step: ref, evidence: "v2_dup_step_id" });
      else seenIds.set(id, i);
    }

    // References in inputs.
    walkInputs(s.inputs, ["steps", i, "inputs"], (inp, path) => {
      if (typeof inp.value === "string") checkRefs(inp.value, jsonPath([...path, "value"]), `Input "${str(inp.key) ?? "?"}"`, sym, "AD-REF-001", ref, report);
      const oref = isObj(inp.outputRef) ? inp.outputRef : undefined;
      const idx = oref?.referenceStepIndex;
      if (typeof idx === "number") {
        if (idx < 0 || idx >= steps.length) {
          report({ rule: "AD-GRAPH-003", message: `outputRef.referenceStepIndex ${idx} is outside 0..${steps.length - 1}.`, path: jsonPath([...path, "outputRef", "referenceStepIndex"]), step: ref, evidence: `500 Index ${idx} out of bounds for length ${steps.length}` });
        } else if (idx >= i) {
          report({ rule: "AD-GRAPH-004", message: `outputRef points at step ${idx + 1}, which runs at or after this step.`, path: jsonPath([...path, "outputRef", "referenceStepIndex"]), step: ref });
        }
      }
    });
    if (stepKind(s) === "CUSTOM_CODE" && isObj(props.customCode)) {
      const code = str(props.customCode.inlineCode);
      if (code) checkRefs(customCodeSource(code), at("properties", "customCode", "inlineCode"), "Custom code", sym, "AD-REF-001", ref, report);
    }

    // Conditions: entry sees earlier steps; a conditional exit also sees this step's outputs.
    const entry = isObj(props.entryCondition) ? str(props.entryCondition.expression) : undefined;
    if (entry) checkRefs(entry, at("properties", "entryCondition", "expression"), "Entry condition", sym, "CR1", ref, report);
    const cexit = isObj(props.exitCondition) && isObj(props.exitCondition.conditionalExit) ? str(props.exitCondition.conditionalExit.expression) : undefined;
    if (cexit) {
      const withOwn: Sym = { before: new Set([...sym.before, ...sym.own]), laterOrOwn: sym.laterOrOwn, own: sym.own };
      checkRefs(cexit, at("properties", "exitCondition", "conditionalExit", "expression"), "Conditional exit", withOwn, "CR1", ref, report);
    }

    // Loops.
    if (loop) {
      const counter = nonBlank(loop.counter);
      const cm = counter ? /^#\{([^}]+)\}$/.exec(counter) : null;
      if (cm) {
        const cvar = cm[1]!.trim().split(/[.[]/)[0]!;
        if (!varKeys.has(cvar)) report({ rule: "LP4", message: `Loop counter variable "${cvar}" is not declared in variables[].`, path: at("properties", "repeatStepExecution", "counter"), step: ref });
      }
      checkLoopNames(loop, (k) => at("properties", "repeatStepExecution", k), sym, ref, report);
    }

    // Outputs.
    const runAsync = props.runAsync === true;
    arr(s.outputs).forEach((o, j) => {
      if (!isObj(o)) return;
      const ir = isObj(o.inputReference) ? nonBlank(o.inputReference.reference) : undefined;
      if (ir) {
        if (!varKeys.has(ir)) report({ rule: "SV1", message: `Output writes variable "${ir}" (inputReference), which is not declared in variables[]; the write is lost.`, path: at("outputs", j, "inputReference", "reference"), step: ref, fix: `Declare variable "${ir}".`, evidence: "v2_var_undeclared_ref: reader sees empty" });
        for (const f of ["name", "fieldCode"] as const) {
          if (!nonBlank(o[f])) report({ rule: "VB1", message: `Output writing variable "${ir}" has an empty ${f}; the save rejects it and the UI drops the binding.`, path: at("outputs", j, f), step: ref });
        }
      }
      const nm = nonBlank(o.name);
      const fc = nonBlank(o.fieldCode);
      // "Set a default, then overwrite it if X": a later writer behind an
      // entry condition is an intentional overwrite, not a duplicate.
      const conditional = !!entry?.includes("#{");
      if (nm) {
        if (seenNames.has(nm) && !conditional) report({ rule: "DUP1", message: `Output name "${nm}" is also used by step ${seenNames.get(nm)! + 1}; the UI keeps only one.`, path: at("outputs", j, "name"), step: ref });
        else seenNames.set(nm, i);
      }
      if (fc) {
        if (seenCodes.has(fc) && !conditional) report({ rule: "DUP1", message: `Output fieldCode "${fc}" is also written by step ${seenCodes.get(fc)! + 1}; last write wins.`, path: at("outputs", j, "fieldCode"), step: ref, evidence: "v2_dup_out_fieldcode: the other method output goes null" });
        else seenCodes.set(fc, i);
      }
      const writesMethodOutput = (fc && methodOutputKeys.has(fc)) || (ir && methodOutputKeys.has(ir));
      if (runAsync && writesMethodOutput) {
        report({ rule: "AS1", message: `runAsync step writes method output "${fc ?? ir}"; the response is assembled without waiting for async steps.`, path: at("properties", "runAsync"), step: ref, fix: "Make the step synchronous, or give it outputs: [] if it is side-effect only." });
      }
    });

    if (deadAfter === null && stepKind(s) === "EXCEPTION" && !nonBlank(isObj(props.entryCondition) ? props.entryCondition.expression : undefined) && !loop) {
      deadAfter = i;
    }
  });
}

function stepOutputNames(s: unknown): string[] {
  if (!isObj(s)) return [];
  const names: string[] = [];
  const cc = stepKind(s) === "CUSTOM_CODE";
  for (const o of arr(s.outputs).filter(isObj)) {
    const fc = nonBlank(o.fieldCode);
    if (fc) names.push(fc);
    if (cc) {
      const k = nonBlank(o.key);
      if (k) names.push(k);
    }
  }
  return names;
}

function symbolsAt(i: number, base: Set<string>, outputsOf: string[][]): Sym {
  const before = new Set(base);
  for (let k = 0; k < i; k++) for (const n of outputsOf[k]!) before.add(n);
  const laterOrOwn = new Set<string>();
  for (let k = i; k < outputsOf.length; k++) for (const n of outputsOf[k]!) laterOrOwn.add(n);
  return { before, laterOrOwn, own: new Set(outputsOf[i] ?? []) };
}

/** The declared variables a step's outputs write, and whether each starts with a value ("" counts, live). */
function accumulatorsOf(s: Record<string, unknown>, variables: Record<string, unknown>[]): Map<string, { hasDefault: boolean }> {
  const out = new Map<string, { hasDefault: boolean }>();
  for (const o of arr(s.outputs)) {
    const k = isObj(o) && isObj(o.inputReference) ? nonBlank(o.inputReference.reference) : undefined;
    const v = k ? variables.find((x) => nonBlank(x.key) === k) : undefined;
    if (k && v) out.set(k, { hasDefault: v.defaultValue !== null && v.defaultValue !== undefined });
  }
  return out;
}

/** True when a block handles a null `name`: `name == null`, `name != null`, `name ?: x`. */
function guardsNull(body: string, name: string): boolean {
  return new RegExp(String.raw`(?<![\w.#$])${name}\s*(?:(?:==|!=|\beq\b|\bne\b)\s*null\b|\?:)|\bnull\s*(?:==|!=|\beq\b|\bne\b)\s*${name}(?![\w.])`, "i").test(body);
}

/** Loop fields the platform looks up as a name: what they hold, and what a name that finds nothing does (live). */
const LOOP_LOOKUPS: Record<string, Array<{ key: string; what: string; effect: string; severity?: "warn" }>> = {
  LOOP_EXECUTION_ON_INPUT_OUTPUT: [{ key: "value", what: "Loop list", effect: "the step is silently skipped" }],
  LOOP_EXECUTION_ON_NUMBER: [{ key: "value", what: "Loop count", effect: "the step is silently skipped" }],
  LOOP_EXECUTION_ON_RANGE: [
    { key: "rangeStartInclusive", what: 'Range loop "from"', effect: "it counts as 0" },
    { key: "rangeEndExclusive", what: 'Range loop "to"', effect: "it counts as 0" },
    { key: "incrementalCount", what: 'Range loop "by"', effect: "the loop has no known step", severity: "warn" },
  ],
};

/**
 * LP7 / LP6: a loop's list, count or bound must name something that exists before the step.
 * A name nothing in the method defines is an error (LP7); one that only this or a later
 * step writes is LP6. A list also works as a bare name (`rows`, live), so any other
 * text without `#{…}` (`[1,2]`) is a name that finds nothing.
 */
function checkLoopNames(loop: Record<string, unknown>, at: (k: string) => string, sym: Sym, ref: StepRef, report: Report): void {
  for (const { key, what, effect, severity } of own(LOOP_LOOKUPS, str(loop.type) ?? "") ?? []) {
    const v = loop[key];
    if (typeof v !== "string" || !v.trim()) continue; // LP2
    const list = loop.type === "LOOP_EXECUTION_ON_INPUT_OUTPUT";
    const name = LOOP_NAME_RE.exec(v)?.[1] ?? (list && !v.includes("#{") ? v : undefined);
    if (name === undefined) continue; // a number, or LP7 in steps.ts
    if (sym.before.has(name) || isPlatformRoot(name)) continue;
    if (sym.laterOrOwn.has(name)) {
      report({ rule: "LP6", message: `${what} reads #{${name}}, which is only written by this or a later step; it is empty here, so ${effect}.`, path: at(key), step: ref, fix: "Move the writer before this step.", evidence: "v2_step_reorder: reader sees empty" });
      continue;
    }
    const literal = !/^\w+$/.test(name);
    report({
      rule: "LP7",
      ...(severity ? { severity } : {}),
      message: literal
        ? `${what} ${JSON.stringify(v)} is not the name of a list: the platform looks the text up as a name and finds nothing, so ${effect}.`
        : `${what} ${JSON.stringify(v)}: no input, variable or step output is named "${name}", so ${effect}.`,
      path: at(key),
      step: ref,
      fix: literal
        ? "Hold the list in an input, a variable (type ARRAY, default [1,2]) or an earlier step's output, and loop over its plain name, #{rows}."
        : `Declare "${name}" (input/variable) or fix the name.`,
      evidence: `live: ${effect}, run green`,
    });
  }
}

function checkRefs(text: string, path: string, where: string, sym: Sym, undefinedRule: string, ref: StepRef, report: Report): void {
  if (!text.includes("#{")) return;
  const missing = new Set<string>();
  const later = new Set<string>();
  const unset = new Set<string>();
  for (const b of scanSpel(text).blocks) {
    for (const root of spelRoots(b.body)) {
      if (sym.before.has(root) || isPlatformRoot(root)) continue;
      const acc = sym.accumulators?.get(root);
      if (acc) {
        // The whole value #{acc} passes null itself, which the callee sees as "not set yet" (live).
        const whole = text.trim() === `#{${root}}`;
        if (!acc.hasDefault && !whole && !guardsNull(b.body, root)) unset.add(root);
      } else if (sym.laterOrOwn.has(root)) later.add(root);
      else missing.add(root);
    }
  }
  for (const name of missing) {
    report({
      rule: undefinedRule,
      message: `${where} reads #{${name}}, which no input, variable or earlier step output defines${undefinedRule === "CR1" ? "; the step is silently skipped" : "; the literal text propagates"}.`,
      path,
      step: ref,
      fix: `Declare "${name}" (input/variable) or fix the name.`,
      evidence: undefinedRule === "CR1" ? "v2_entry_cond_undeclared: step skipped, run green" : "v2_spel_dangling_ref / v2_input_key_renamed_dangling",
    });
  }
  for (const name of unset) {
    report({
      rule: "AD-REF-002",
      message: `${where} reads the loop accumulator #{${name}}, a variable with no default: the first iteration reads null (as text: "null").`,
      path,
      step: ref,
      fix: `Give "${name}" a default ("" works), write it in an earlier step, or guard it: #{${name} == null ? '' : ${name}}.`,
      evidence: "live: the first iteration's text starts with \"null\"",
    });
  }
  for (const name of later) {
    report({
      rule: "AD-REF-002",
      message: `${where} reads #{${name}}, which is only written by this or a later step; it reads empty here.`,
      path,
      step: ref,
      fix: "Move the writer before this step.",
      evidence: "v2_step_reorder: reader sees empty",
    });
  }
}
