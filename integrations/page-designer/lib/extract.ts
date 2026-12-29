// Read-side views over a HydratedPage. Used by `show`, `find-ad-methods` and
// the recursive analyzer.

import { isObj } from "@belzabar/core";
import { baseVariable, walkConfig, type ConfigArea, type EventHandler } from "./config-walk";
import { formConfigs, targetVariable } from "./form-config";
import { bodyEntries } from "./parser/http-body";
import { walkParsed } from "./parser/nodes";
import { buildVarGraph, type VarGraphEntry } from "./var-graph";
import type { HydratedPage, ParsedNode, PageHttpRequest, RawPageResponse } from "./types/common";

// -------- AD methods / child components -----------------------------------

/** Unique AD method ids referenced by the page's HTTP calls (all buckets), in order. */
export function adIdsOf(page: HydratedPage): string[] {
  const out = new Set<string>();
  for (const call of page.httpRequests) if (call.adId) out.add(call.adId);
  return [...out];
}

/**
 * Names of the components (symbol references) used in the layout, in order,
 * de-duplicated. The walk starts at the root's CHILDREN: a component's own
 * root carries `isSymbol: true` and is not a child of itself.
 */
export function childComponentNames(page: HydratedPage): string[] {
  const out = new Set<string>();
  for (const child of page.layout.children) {
    walkParsed(child, (node) => {
      if (node.kind === "SYMBOL" && node.symbolName.trim()) out.add(node.symbolName.trim());
    });
  }
  return [...out];
}

/** The hosts a page row is deployed to: its `hostIds` ("22,99" on the wire) as a list. */
export function hostIdsOf(raw: RawPageResponse | null | undefined): string[] {
  const v = raw?.hostIds as unknown;
  const list = Array.isArray(v) ? v.map(String) : typeof v === "string" || typeof v === "number" ? String(v).split(",") : [];
  return list.map((s) => s.trim()).filter(Boolean);
}

// -------- HTTP error handler --------------------------------------------------

/**
 * Variables an HTTP call writes when it FAILS: its `handler.error` entries
 * (a target string, or a `[target, expression]` pair like the success handler).
 */
export function errorVariables(call: PageHttpRequest): string[] {
  const out = new Set<string>();
  for (const e of call.errorHandler) {
    const v = targetVariable(Array.isArray(e) ? e[0] : e);
    if (v) out.add(v);
  }
  return [...out];
}

// -------- `show` views -------------------------------------------------------

interface VariableView {
  name: string;
  type: string | null;
  initialValue: unknown;
}

interface DerivedView {
  name: string;
  from: string[];
  spec: string | null;
  filterFn: string | null;
  sideEffect: boolean;
}

export function variablesView(page: HydratedPage): { userDefined: VariableView[]; derived: DerivedView[] } {
  return {
    userDefined: page.variables.map((v) => ({ name: v.name, type: v.type, initialValue: v.initialValue })),
    derived: page.derived.map((d) => ({
      name: d.name,
      from: d.from,
      spec: d.spec,
      filterFn: d.filterFn,
      sideEffect: d.sideEffect,
    })),
  };
}

interface HttpCallSummary {
  index: number;
  label: string;
  adId: string | null;
  serviceUuid: string | null;
  triggers: string[];
  hasEventMeta: boolean;
  eventMetaEmpty: boolean;
  outputBindings: string[];
  inProgressVar: string | null;
  method: string | null;
}

export function httpSummary(page: HydratedPage): HttpCallSummary[] {
  return page.httpRequests.map((c) => ({
    index: c.index,
    label: c.label,
    adId: c.adId,
    serviceUuid: c.serviceUuid,
    triggers: c.triggers,
    hasEventMeta: c.hasEventMeta,
    eventMetaEmpty: c.eventMetaEmpty,
    outputBindings: c.successMappings.map((m) => m.variable),
    inProgressVar: c.inProgressVar,
    method: c.method,
  }));
}

export interface HttpInput {
  fieldCode: string;
  /** The binding expression, else the fixed value; "" when neither is set. */
  bindingVariable: string;
  /** Whether the request body has the key. Absent when the body cannot be read. */
  sent?: boolean;
  /** The body sends a literal `null`. */
  sendsNull?: true;
  /** What the body sends, when it is not `bindingVariable` (`"null"` with its quotes is the text null). */
  bodyValue?: string;
  /** The body sends it, but the service-call metadata does not list it. */
  bodyOnly?: true;
}

export interface HttpCallDetail {
  index: number;
  label: string;
  adId: string | null;
  serviceUuid: string | null;
  method: string | null;
  url: string | null;
  triggers: string[];
  triggerFilter: string | null;
  inputBindings: HttpInput[];
  successMappings: Array<{ variable: string; expression: string }>;
  errorHandler: unknown[];
  inProgressVar: string | null;
  responseTransformSpec: string | null;
  hasEventMeta: boolean;
  eventMetaEmpty: boolean;
  eventMeta: Record<string, unknown> | null;
}

/**
 * A call's inputs: the ones its metadata lists (name, and the binding expression or fixed
 * value), each marked with what the request body does with it, then any only the body has.
 */
export function inputsOf(c: PageHttpRequest): HttpInput[] {
  const body = bodyEntries(c.requestBody);
  const listed = c.inputBindings.map((b): HttpInput => {
    const input: HttpInput = { fieldCode: b.fieldCode, bindingVariable: b.bindingVariable ?? String(b.value ?? "") };
    if (!body) return input;
    const value = body.get(b.fieldCode);
    if (value === undefined) return { ...input, sent: false };
    return { ...input, sent: true, ...bodyMark(value, input.bindingVariable, b.value) };
  });
  const names = new Set(c.inputBindings.map((b) => b.fieldCode));
  const extra = [...(body ?? [])]
    .filter(([key]) => !names.has(key))
    .map(([key, value]): HttpInput => ({ fieldCode: key, bindingVariable: value, sent: true, ...(value === "null" ? { sendsNull: true as const } : {}), bodyOnly: true }));
  return [...listed, ...extra];
}

/** What to say about a sent input beyond its binding: a literal null, or another value than the metadata shows. */
function bodyMark(value: string, shown: string, fixed: unknown): Pick<HttpInput, "sendsNull" | "bodyValue"> {
  if (value === "null") return { sendsNull: true };
  // The editor writes `{%x%}` and `{%pageContext.x%}` for the same variable.
  const plain = (s: string) => s.trim().replaceAll("{%pageContext.", "{%");
  const same = plain(value) === plain(shown) || value === JSON.stringify(shown) || value === JSON.stringify(fixed);
  return same ? {} : { bodyValue: value };
}

/** HTTP call by its 1-based index (the same `#n` every view shows), or null. */
export function httpDetail(page: HydratedPage, index: number): HttpCallDetail | null {
  const c: PageHttpRequest | undefined = page.httpRequests.find((h) => h.index === index);
  if (!c) return null;
  return {
    index: c.index,
    label: c.label,
    adId: c.adId,
    serviceUuid: c.serviceUuid,
    method: c.method,
    url: c.url,
    triggers: c.triggers,
    triggerFilter: c.triggerFilter,
    inputBindings: inputsOf(c),
    successMappings: c.successMappings.map((m) => ({ variable: m.variable, expression: m.expression })),
    errorHandler: c.errorHandler,
    inProgressVar: c.inProgressVar,
    responseTransformSpec: c.responseTransformSpec,
    hasEventMeta: c.hasEventMeta,
    eventMetaEmpty: c.eventMetaEmpty,
    eventMeta: c.eventMeta,
  };
}

export interface VarDetail {
  /**
   * form-config: a form-builder's generated variable (its initialValue is the whole form).
   * generated: another editor-generated variable (`variables.generated`: a link's
   * `$$navigationUrl…` builder, a `requestEvent…` / `$$navigationEvent…` slot).
   */
  kind: "user-defined" | "derived" | "form-config" | "generated";
  name: string;
  type: string | null;
  initialValue: unknown;
  from: string[] | null;
  spec: string | null;
  filterFn: string | null;
  sideEffect: boolean | null;
  /**
   * Where the page uses it, as `--var-graph` sees it: http-trigger, binding,
   * code (event handler, request or variable code), derived (in a `from` list),
   * http-handler, http-error-handler, http-<slot> (inProgress, isFetching…);
   * form-builder for a form config.
   */
  bindingReferences: string[];
  /** form-config: the exp-form-builder nodes that render it. */
  builderNodeIds?: string[];
  /**
   * What fills the variable besides its own spec: the event handlers that
   * assign it, with their code (a derived `return []` stub is often filled by
   * a button's handler), and the HTTP calls whose handlers write it. Omitted
   * when nothing does.
   */
  writers?: VarWriter[];
}

type VarWriter =
  | ({ via: "event" } & Omit<EventHandler, "variable">)
  | { via: "http"; callIndex: number; label: string; callId?: string; on: string }
  /** A two-way `[(value)]` binding. */
  | { via: "binding"; nodeId: string; event: string; form?: string }
  /** Code that assigns it (`pageContext.x = …`): in an event handler (where: event, name: the node id, field: the event) or elsewhere. */
  | { via: "code"; where: string; name: string; field: string; form?: string };

function varWriters(page: HydratedPage, entry: VarGraphEntry): VarWriter[] {
  const out: VarWriter[] = [];
  const targets = new Set<string>();
  for (const { variable, ...h } of walkConfig(page).handlers) {
    if (variable === null || (variable !== entry.name.trim() && baseVariable(variable) !== entry.name)) continue;
    targets.add(`${h.nodeId} ${h.event}`);
    out.push({ via: "event", ...h });
  }
  for (const c of page.httpRequests) {
    for (const on of new Set(entry.writtenByHttp.filter((w) => w.callIndex === c.index).map((w) => w.on))) {
      out.push({ via: "http", callIndex: c.index, label: c.label.trim(), ...(c.callId ? { callId: c.callId } : {}), on });
    }
  }
  for (const { nodeId, event, form } of entry.writtenByEvents) {
    if (targets.has(`${nodeId} ${event}`)) continue;
    const inForm = form ? { form } : {};
    out.push(event.startsWith("[(") ? { via: "binding", nodeId, event, ...inForm } : { via: "code", where: "event", name: nodeId, field: event, ...inForm });
  }
  for (const w of entry.writtenByCode) out.push({ via: "code", ...w });
  return out;
}

/** `bindingReferences` and `writers`, from the same graph as `--var-graph`. */
function withRefs(page: HydratedPage, d: VarDetail): VarDetail {
  const entry = buildVarGraph(page, d.name).find((e) => e.name === d.name)!;
  const writers = varWriters(page, entry);
  return { ...d, bindingReferences: [...d.bindingReferences, ...bindingLocations(page, entry)], ...(writers.length ? { writers } : {}) };
}

type GeneratedEntry = Record<string, unknown> & { name: string };

/** `variables.generated` entries other than form configs (`formConfigs` reads those), with their index. */
function generatedVariables(page: HydratedPage): Array<{ index: number; entry: GeneratedEntry }> {
  const generated = (page.rawConfiguration as { variables?: { generated?: unknown } } | null)?.variables?.generated;
  if (!Array.isArray(generated)) return [];
  const forms = new Set(formConfigs(page).map((f) => f.variable));
  const out: Array<{ index: number; entry: GeneratedEntry }> = [];
  generated.forEach((e, index) => {
    if (isObj(e) && typeof e.name === "string" && !forms.has(e.name)) out.push({ index, entry: e as GeneratedEntry });
  });
  return out;
}

function bindingLocations(page: HydratedPage, entry: VarGraphEntry): string[] {
  const out: string[] = [];
  const escaped = entry.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (entry.readByHttpTriggers.length) out.push("http-trigger");
  if (entry.readByBindings.length || new RegExp(`\\{%\\s*${escaped}(?:[.[\\s][^%]*)?%\\}`).test(page.rawConfigurationString)) out.push("binding");
  if (entry.readByCode.length) out.push("code");
  if (entry.derivedDependents.length) out.push("derived");
  const slots: Record<string, string> = { success: "http-handler", data: "http-handler", error: "http-error-handler" };
  for (const { on } of entry.writtenByHttp) {
    const slot = slots[on] ?? `http-${on}`;
    if (!out.includes(slot)) out.push(slot);
  }
  return out;
}

export function varDetail(page: HydratedPage, name: string): VarDetail | null {
  const v = page.variables.find((x) => x.name === name);
  if (v) {
    return withRefs(page, {
      kind: "user-defined",
      name: v.name,
      type: v.type,
      initialValue: v.initialValue,
      from: null,
      spec: null,
      filterFn: null,
      sideEffect: null,
      bindingReferences: [],
    });
  }
  const d = page.derived.find((x) => x.name === name);
  if (d) {
    return withRefs(page, {
      kind: "derived",
      name: d.name,
      type: null,
      initialValue: null,
      from: d.from,
      spec: d.spec,
      filterFn: d.filterFn,
      sideEffect: d.sideEffect,
      bindingReferences: [],
    });
  }
  const f = formConfigs(page).find((x) => x.variable === name);
  if (f) {
    return withRefs(page, {
      kind: "form-config",
      name,
      type: f.type,
      initialValue: f.initialValue,
      from: null,
      spec: null,
      filterFn: null,
      sideEffect: null,
      bindingReferences: f.builderNodeIds.length ? ["form-builder"] : [],
      builderNodeIds: f.builderNodeIds,
    });
  }
  const g = generatedVariables(page).find((x) => x.entry.name === name)?.entry;
  if (g) {
    const str = (x: unknown) => (typeof x === "string" ? x : null);
    return withRefs(page, {
      kind: "generated",
      name,
      type: str(g.type),
      initialValue: g.initialValue ?? null,
      from: Array.isArray(g.from) ? g.from.filter((x): x is string => typeof x === "string") : null,
      spec: str(g.spec),
      filterFn: str(g.filterFn),
      sideEffect: typeof g.sideEffect === "boolean" ? g.sideEffect : null,
      bindingReferences: [],
    });
  }
  return null;
}

export interface ComponentTreeNode {
  name: string;
  id: string;
  isSymbol: boolean;
  hasEvents: boolean;
  childCount: number;
  children: ComponentTreeNode[];
}

export function componentTree(node: ParsedNode): ComponentTreeNode {
  return {
    name: node.tagName || "unnamed",
    id: node.nodeId.startsWith("__synthetic_") ? "" : node.nodeId,
    isSymbol: node.kind === "SYMBOL",
    hasEvents: !!(node.events && Object.keys(node.events).length > 0),
    childCount: node.children.length,
    children: node.children.map(componentTree),
  };
}

// -------- `show --find` ---------------------------------------------------------

export interface FoundNode {
  id: string;
  /** Component / tag name (`exp-form-field`, `button`, a symbol name). */
  component: string;
  kind: ParsedNode["kind"];
  /** Short visible text / label / binding, when the node has one. */
  label?: string;
  /** Key path in the inner config (elements.operations key prefix). */
  path: string;
  /** For nodes.insert next to this node: its parent's id and its index there. */
  parentId: string | null;
  index: number | null;
  /** How the query matched: id | component | text. */
  match: "id" | "component" | "text";
  /** match text: paths below the node of every value that contains the query (absent when only the visible label does). */
  fields?: string[];
  /** Set for a node inside a form-builder config: the form's variable. */
  form?: string;
}

const stripTags = (s: string) => s.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();

/** The text an agent would recognise the node by (innerHTML, label, placeholder, binding, symbol name). */
function nodeLabel(node: ParsedNode): string | undefined {
  const field = node.kind === "FORM_FIELD" ? node.field ?? {} : {};
  const candidates = [
    node.props.innerHTML,
    (field as Record<string, unknown>).label,
    node.props.label,
    (field as Record<string, unknown>).placeholder,
    node.props.placeholder,
    node.props["[innerHTML]"],
    node.props.text,
    node.props.template,
    node.kind === "SYMBOL" ? `<${node.symbolName}>` : undefined,
  ];
  for (const c of candidates) {
    if (typeof c !== "string") continue;
    const t = stripTags(c);
    if (t) return t.length > 60 ? `${t.slice(0, 57)}…` : t;
  }
  // A button's text lives in its child span.
  if (node.kind === "BUTTON") {
    for (const child of node.children) {
      const t = nodeLabel(child);
      if (t) return t;
    }
  }
  return undefined;
}

interface NodeSearch {
  matches: FoundNode[];
  /**
   * The query was an exact id or component name, so `matches` holds only those
   * nodes: ids of the other nodes whose text contains it.
   */
  alsoIn: string[];
}

/**
 * Nodes matching `query`: an exact id / _elementId (that node), else an exact
 * component name (every node of it, case-insensitive), else a case-insensitive
 * substring of the node's label, id or ANY value in its config at any depth
 * (props, table cell layouts, field, attrs, loop, event handlers), except its
 * children, which are rows of their own. `fields` says where. Nodes inside
 * form-builder configs (`form-config.ts`) are searched too and carry `form`.
 */
export function searchNodes(page: HydratedPage, query: string): NodeSearch {
  const q = query.trim();
  const ql = q.toLowerCase();
  const rows: Array<{ node: ParsedNode; found: Omit<FoundNode, "match"> }> = [];
  const visit = (n: ParsedNode, parent: ParsedNode | null, index: number | null, form?: string) => {
    const label = nodeLabel(n);
    rows.push({
      node: n,
      found: {
        id: n.nodeId,
        component: n.tagName,
        kind: n.kind,
        ...(label === undefined ? {} : { label }),
        path: n.path,
        parentId: parent?.nodeId ?? null,
        index,
        ...(form ? { form } : {}),
      },
    });
    n.children.forEach((c, i) => visit(c, n, c.path.endsWith("]") ? i : null, form));
  };
  visit(page.layout, null, null);
  for (const f of formConfigs(page)) for (const tree of f.trees) visit(tree, null, null, f.variable);

  const textMatches = (): FoundNode[] =>
    rows.flatMap(({ node, found }) => {
      const { children: _children, ...own } = isObj(node.raw) ? node.raw : {};
      const fields = leaves(own, "").filter((l) => l.value.toLowerCase().includes(ql)).map((l) => l.path);
      if (!fields.length && !found.label?.toLowerCase().includes(ql)) return [];
      return [{ ...found, match: "text" as const, ...(fields.length ? { fields } : {}) }];
    });

  const byId = rows.filter((r) => r.found.id === q || r.node.elementId === q);
  const exact = byId.length ? byId : rows.filter((r) => r.found.component.toLowerCase() === ql);
  if (!exact.length) return { matches: textMatches(), alsoIn: [] };
  const paths = new Set(exact.map((r) => r.found.path));
  return {
    matches: exact.map((r) => ({ ...r.found, match: byId.length ? "id" : "component" })),
    alsoIn: textMatches().filter((m) => !paths.has(m.path)).map((m) => m.id),
  };
}

// -------- `show --find`: code and request matches ---------------------------------

export interface CodeMatch {
  /**
   * variable (name, initialValue), derived (spec, filterFn, from), generated
   * (an editor-generated variable: its spec, initialValue…), http (any field
   * of the call), event (an event handler's target or code), form (the rest
   * of a form-builder config outside its node trees, which `searchNodes`
   * covers), styles, or other (component inputs / events, any other key).
   */
  where: Exclude<ConfigArea, "layout"> | "event";
  /**
   * Variable name, or the HTTP call's `#index label`; for an event handler the
   * variable it assigns (else its target).
   */
  name: string;
  /** The HTTP call's callId (http matches). */
  callId?: string;
  /** The node owning the handler (event matches); `form` when it is inside a form-builder config. */
  nodeId?: string;
  form?: string;
  /** The field that matched (`spec`, `request.body`, `meta.serviceCall.callId`, …). */
  field: string;
  /** 1-based line within a multi-line value. */
  line?: number;
  /** The matching line, trimmed (at most 160 chars around the match). */
  text: string;
}

/** Leaf strings of a value with their dotted paths (`handler.success[0][1]`). */
function leaves(v: unknown, path: string, out: Array<{ path: string; value: string }> = []): Array<{ path: string; value: string }> {
  if (typeof v === "string") out.push({ path, value: v });
  else if (typeof v === "number" || typeof v === "boolean") out.push({ path, value: String(v) });
  else if (Array.isArray(v)) v.forEach((x, i) => leaves(x, `${path}[${i}]`, out));
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) leaves(x, path ? `${path}.${k}` : k, out);
  return out;
}

/** Matches of `ql` (lower-case) in one value: one per matching line. */
function matchLines(value: string, ql: string): Array<{ line?: number; text: string }> {
  if (!value.toLowerCase().includes(ql)) return [];
  const lines = value.split(/\r?\n/);
  const cut = (s: string) => {
    if (s.length <= 160) return s;
    const at = s.toLowerCase().indexOf(ql);
    const from = at + ql.length <= 157 ? 0 : Math.max(0, at - 60);
    return `${from ? "…" : ""}${s.slice(from, from + 157)}${from + 157 < s.length ? "…" : ""}`;
  };
  if (lines.length === 1) return [{ text: cut(value.trim()) }];
  const hits = lines.flatMap((l, i) => (l.toLowerCase().includes(ql) ? [{ line: i + 1, text: cut(l.trim()) }] : []));
  // A query that itself spans lines matches no single one.
  return hits.length ? hits : [{ line: value.slice(0, value.toLowerCase().indexOf(ql)).split(/\r?\n/).length, text: cut(value.trim()) }];
}

const FIND_ORDER: Array<CodeMatch["where"]> = ["variable", "derived", "generated", "http", "event", "form", "other", "styles"];

/**
 * The non-layout half of `show --find`: a case-insensitive substring search
 * of every value in the config that `searchNodes` does not cover: variables
 * and their code, editor-generated variables, every field of every HTTP call
 * (callId, label, url, request body, handlers, triggers, transform code,
 * service-call meta), the rest of form-builder configs, component inputs and
 * events, styles; plus every event handler's target and code (the binding
 * functions that fill variables).
 */
export function findInCode(page: HydratedPage, query: string): CodeMatch[] {
  const ql = query.trim().toLowerCase();
  if (!ql) return [];
  const out: CodeMatch[] = [];
  const joined = new Set<string>();
  for (const leaf of walkConfig(page).leaves) {
    const { area, name, callId } = leaf.owner;
    const form = area === "form" ? { form: name } : {};
    if (leaf.handler && (area === "layout" || area === "form")) {
      const base = { where: "event" as const, name: leaf.handler.fills, nodeId: leaf.nodeId, ...form };
      for (const m of matchLines(leaf.value, ql)) out.push({ ...base, field: leaf.nodeField, ...m });
      continue;
    }
    if (area === "layout" || leaf.inFormTree) continue; // searchNodes
    let { field, value } = leaf;
    if (area === "derived" && field.startsWith("from[")) {
      // The dependency list is one field, matched once.
      if (joined.has(name)) continue;
      joined.add(name);
      field = "from";
      value = page.derived.find((d) => d.name === name)?.from.join(", ") ?? value;
    }
    for (const m of matchLines(value, ql)) out.push({ where: area, name, ...(callId ? { callId } : {}), field, ...m });
  }
  return out.sort((a, b) => FIND_ORDER.indexOf(a.where) - FIND_ORDER.indexOf(b.where));
}

export interface KeyMatch {
  key: string;
  count: number;
  /** Config path of the first one. */
  path: string;
}

/** Object keys of the config containing `query` (a prop or event name, a key of an initial value), one row per key. */
export function findKeys(page: HydratedPage, query: string): KeyMatch[] {
  const ql = query.trim().toLowerCase();
  const out = new Map<string, KeyMatch>();
  if (!ql) return [];
  for (const { key, path } of walkConfig(page).keys) {
    if (!key.toLowerCase().includes(ql)) continue;
    const row = out.get(key);
    if (row) row.count++;
    else out.set(key, { key, count: 1, path });
  }
  return [...out.values()];
}
