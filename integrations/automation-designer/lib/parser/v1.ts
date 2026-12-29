// V1 method parser. Takes a RawMethodResponse (the literal V1 API body),
// JSON.parses the `jsonDefinition` string, and produces a HydratedMethod.

import type { V1RawMethodResponse, V1InnerDefinition, V1InputField, V1OutputField } from "../types/v1-wire";
import type {
  HydratedMethod,
  MethodField,
  MethodOutput,
  MethodState,
  ParsedStep,
} from "../types/common";
import { asObj, isObj, strOrNull } from "@belzabar/core";
import { parseV1Step } from "./steps/v1";
import type { ParseOptions } from "./steps/classify";

/**
 * True for the record of a method a service implements itself (db_service's select): the
 * chain route answers its automation-API record, with no jsonDefinition and no chain. A
 * method made in AD, an empty draft included, always has a jsonDefinition.
 */
export function isServiceApiRecord(raw: unknown): boolean {
  return isObj(raw) && raw.jsonDefinition == null && isObj(raw.automationSystem) && raw.serviceChainId == null;
}

/** The name, category and contract such a record carries, spelled as the V2 body spells them. */
function serviceApiFields(raw: Record<string, unknown>): Pick<HydratedMethod, "name" | "summary" | "storedSummary" | "aliasName" | "category" | "inputs" | "outputs"> {
  const system = asObj(raw.automationSystem) ?? {};
  const label = strOrNull(raw.label) ?? "";
  const list = (v: unknown) => (Array.isArray(v) ? v.filter(isObj) : []);
  return {
    name: strOrNull(raw.uri) ?? (label || "Unknown"),
    summary: label || "(No description)",
    storedSummary: label,
    aliasName: undefined, // the record's is the label, not a former name
    category: { id: system.id as number, name: strOrNull(system.name) ?? "" },
    inputs: list(raw.automationUserInputs).map((i) => ({
      code: strOrNull(i.produces) ?? strOrNull(i.label) ?? "",
      displayName: strOrNull(i.label) ?? undefined,
      type: strOrNull(i.uiRepresentation) ?? strOrNull(i.dataType) ?? "STRING",
      required: i.optional === false,
      raw: i,
    })) as MethodField[],
    outputs: list(raw.automationAPIOutputs).map((o) => ({
      code: strOrNull(o.displayName) ?? strOrNull(o.consumes) ?? "",
      displayName: strOrNull(o.displayName) ?? undefined,
      type: strOrNull(o.dataType) ?? undefined,
      raw: o,
    })) as MethodOutput[],
  };
}

/**
 * `opts.resolveService` / `opts.env` classify EXISTING_SERVICE steps by the
 * service they call. Without them (offline) only portable identities
 * are used, and unresolved steps stay EXISTING_SERVICE.
 */
export function parseV1Method(raw: V1RawMethodResponse, opts?: ParseOptions): HydratedMethod {
  const warnings: string[] = [];
  const warn = (msg: string) => warnings.push(msg);

  let inner: V1InnerDefinition = {};
  if (typeof raw.jsonDefinition === "string" && raw.jsonDefinition.length > 0) {
    try {
      inner = JSON.parse(raw.jsonDefinition) as V1InnerDefinition;
    } catch (err) {
      warn(`Failed to parse jsonDefinition string: ${String(err)}`);
    }
  } else if (raw.jsonDefinition != null) {
    warn("jsonDefinition was not a string; using empty inner definition");
  }

  const name = (typeof inner.name === "string" && inner.name.length > 0) ? inner.name : raw.aliasName || "Unknown";
  const summary = inner.summary || inner.description || inner.methodDescription || "(No description)";

  const steps: ParsedStep[] = (inner.services ?? []).map((svc, idx) => parseV1Step(svc, svc.orderIndex ?? idx + 1, warn, opts));

  const inputs: MethodField[] = (inner.inputs ?? []).map(mapField).filter(Boolean) as MethodField[];
  const variables: MethodField[] = (inner.variables ?? []).map(mapField).filter(Boolean) as MethodField[];
  const outputs: MethodOutput[] = (inner.outputs ?? []).map(mapOutput);

  return {
    sourceVersion: "v1",
    uuid: typeof raw.uuid === "string" ? raw.uuid.trim() : raw.uuid,
    numericId: typeof raw.id === "number" ? raw.id : undefined,
    referenceId: strOrNull(raw.referenceId),
    state: normaliseState(raw.automationState ?? raw.state),
    aliasName: raw.aliasName,
    version: typeof raw.version === "number" ? raw.version : 0,

    name,
    summary,
    storedSummary: typeof inner.summary === "string" ? inner.summary : "",
    description: inner.description ?? inner.methodDescription,
    buttonLabel: inner.buttonLabel,
    internalMethod: inner.internalMethod,
    ...(raw.methodDeprecated === true ? { deprecated: true } : {}),
    ...(typeof raw.scope === "string" && raw.scope ? { scope: raw.scope } : {}),
    category: raw.category
      ? { id: raw.category.id, name: raw.category.name }
      : null,

    inputs,
    variables,
    outputs,
    parsedSteps: steps,
    assertions: Array.isArray(inner.assertions) ? inner.assertions : [],
    securityFields: Array.isArray(inner.securityFields) ? inner.securityFields : [],

    fetchedAt: Date.now(),
    createdOn: typeof raw.createdOn === "number" ? raw.createdOn : undefined,
    // the wire sends `updatedOn`/`updatedBy` (numeric user id); older
    // captures used `lastUpdatedOn`/`lastUpdatedBy`.
    updatedOn: firstNumber(raw.updatedOn, raw.lastUpdatedOn),
    updatedBy: firstId(raw.updatedBy, raw.lastUpdatedBy),

    raw,
    parseWarnings: warnings,
    ...(isServiceApiRecord(raw) ? serviceApiFields(raw) : {}),
  };
}

function mapField(f: V1InputField): MethodField | null {
  if (!f || typeof f.fieldCode !== "string") return null;
  return {
    code: f.fieldCode,
    displayName: f.label,
    type: typeof f.type === "string" ? f.type : "STRING",
    required: !!f.required,
    description: f.description,
    defaultValue: f.defaultValue,
    testValue: f.testValue,
    secured: f.secured,
    hideInput: f.hideInput,
    orderIndex: f.orderIndex,
    properties: Array.isArray(f.properties) ? f.properties : undefined,
    raw: f,
  };
}

function mapOutput(o: V1OutputField): MethodOutput {
  return {
    code: o.code ?? o.outputCode ?? o.fieldCode ?? "",
    displayName: o.displayName,
    type: o.type,
    description: typeof o.description === "string" && o.description ? o.description : undefined,
    automationAPIOutputId: o.automationAPIOutputId,
    internalVarRef: o.internalVarRef,
    rawResponseContainer: o.rawResponseContainer,
    raw: o,
  };
}

/** The first finite number among `values`. */
export function firstNumber(...values: unknown[]): number | undefined {
  for (const v of values) if (typeof v === "number" && Number.isFinite(v)) return v;
  return undefined;
}

/** First present user id, as a string (the wire uses numbers). */
export function firstId(...values: unknown[]): string | undefined {
  for (const v of values) {
    if (typeof v === "number" && Number.isFinite(v)) return String(v);
    if (typeof v === "string" && v.trim().length > 0) return v.trim();
  }
  return undefined;
}

/** Fail closed: anything that is not exactly DRAFT/PUBLISHED is UNKNOWN. */
export function normaliseState(value: unknown): MethodState {
  if (typeof value !== "string") return "UNKNOWN";
  const upper = value.trim().toUpperCase();
  return upper === "DRAFT" || upper === "PUBLISHED" ? upper : "UNKNOWN";
}
