import { type CommandModule, defineArgs, isObj, ok, str, type Obj } from "@belzabar/core";
import { fetchViewMethod } from "../../lib/view-fetch";
import type { ParsedStep } from "../../lib/types/common";
import { resolveMethodRef, resolveMethodUuid } from "@belzabar/core/platform";
import { mapInputFields, mapVariableFields } from "../show/index";

interface OutputsArgs {
  uuid: string;
}

/** A value a step writes (`show --compact` listed `flatData[]→json` while `outputs` said nothing). */
interface StepOutputRow {
  step: number;
  /** The callee's output key (V2 `key`). */
  key: string;
  /** The name the method sees (`#{as}`), i.e. the step output's fieldCode. */
  as: string;
  /** Also written to this method variable (`var`). */
  var?: string;
  /** What `as` is declared as on the method; null = not declared (a step-local value). */
  declaredAs: "output" | "variable" | "input" | null;
}

interface OutputsData {
  uuid: string;
  name: string;
  sourceVersion: "v1" | "v2";
  /** `defaultValue` / `testValue` only when set (D27). */
  inputs: Array<{ code: string; type: string; required: boolean; description: string; defaultValue?: string; testValue?: string }>;
  variables: Array<{ code: string; type: string; description: string; defaultValue?: string }>;
  outputs: Array<{ code: string; type: string; displayName: string; description: string }>;
  stepOutputs: StepOutputRow[];
  notes?: string[];
}


export function stepOutputRows(steps: ParsedStep[], declared: { outputs: string[]; variables: string[]; inputs: string[] }): StepOutputRow[] {
  const rows: StepOutputRow[] = [];
  for (const [i, step] of steps.entries()) {
    for (const o of step.outputs ?? []) {
      const raw = isObj(o.raw) ? o.raw : {};
      const as = str(raw.fieldCode) ?? str(raw.name) ?? o.code;
      const ref = isObj(o.inputReference) ? str((o.inputReference as Obj).reference) : str(o.inputReference ?? o.internalVarRef);
      const declaredAs = declared.outputs.includes(as) ? "output" : declared.variables.includes(as) ? "variable" : declared.inputs.includes(as) ? "input" : null;
      rows.push({ step: i + 1, key: o.code || as, as, ...(ref ? { var: ref } : {}), declaredAs });
    }
  }
  return rows;
}

function dropUnset<T extends object>(row: T): T {
  return Object.fromEntries(Object.entries(row).filter(([, v]) => v !== undefined)) as T;
}

export const args = defineArgs({
  command: "wi-impl ad outputs",
  positionals: [{ name: "uuid", required: true, missingCode: "MISSING_UUID", missingMessage: "Missing UUID argument." }],
  flags: {},
});

const command: CommandModule<OutputsArgs, OutputsData> = {
  parseArgs(argv) {
    const { positionals } = args.parse(argv);
    return { uuid: resolveMethodRef(positionals.uuid) };
  },
  async execute({ uuid: given }, context) {
    const uuid = await resolveMethodUuid(given);
    // The same fresh V2 read as `show --compact`, so names agree.
    const m = await fetchViewMethod(uuid, (w) => context.warn(w));
    const declared = { outputs: m.outputs.map((o) => o.code), variables: m.variables.map((v) => v.code), inputs: m.inputs.map((i) => i.code) };
    const stepOutputs = stepOutputRows(m.parsedSteps, declared);
    const undeclared = [...new Set(stepOutputs.filter((r) => r.declaredAs === null).map((r) => r.as))];
    const notes = undeclared.length
      ? [`Written by steps but not declared as a method output/variable/input: ${undeclared.join(", ")}. The method does not return them (declare an output with that key to return one).`]
      : [];
    return ok<OutputsData>({
      uuid,
      name: m.name,
      sourceVersion: m.sourceVersion,
      // Same rows as `show --inputs` / `--variables`; unset defaults are dropped, not "".
      inputs: mapInputFields(m.inputs).map(dropUnset),
      variables: mapVariableFields(m.variables).map(dropUnset),
      outputs: m.outputs.map(o => ({
        code: o.code,
        type: String(o.type ?? ""),
        displayName: o.displayName ?? o.code,
        description: o.description ?? "",
      })),
      stepOutputs,
      ...(notes.length ? { notes } : {}),
    });
  },
  presentHuman(envelope, ui) {
    if (!envelope.ok) return;
    const data = envelope.data as OutputsData;
    ui.section(`${data.name} — Contract`);
    ui.section("Inputs");
    if (data.inputs.length === 0) ui.text("(none)");
    else ui.table(["Field", "Type", "Required", "Default", "Description"], data.inputs.map(i => [i.code, i.type, i.required ? "Yes" : "No", i.defaultValue ?? "", i.description]));
    ui.section("Variables");
    if (data.variables.length === 0) ui.text("(none)");
    else ui.table(["Field", "Type", "Default", "Description"], data.variables.map(v => [v.code, v.type, v.defaultValue ?? "", v.description]));
    ui.section("Outputs");
    if (data.outputs.length === 0) ui.text("(none)");
    else ui.table(["Code", "Display Name", "Type", "Description"], data.outputs.map(o => [o.code, o.displayName, o.type, o.description]));
    ui.section("Step outputs");
    if (data.stepOutputs.length === 0) ui.text("(none)");
    else ui.table(["Step", "Key", "As", "Var", "Declared as"], data.stepOutputs.map((r) => [r.step, r.key, r.as, r.var ?? "", r.declaredAs ?? "(not declared)"]));
    for (const n of data.notes ?? []) ui.info(n);
  },
};

export default command;
