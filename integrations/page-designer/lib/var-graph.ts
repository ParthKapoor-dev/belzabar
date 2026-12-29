// `show --var-graph`: who writes and who reads each variable, over the one
// config walk (`config-walk.ts`). A variable is `dead` only when nothing else
// in the page config mentions its name: a mention the graph cannot classify
// is reported (`mentionedAt`), never dropped. Pure.

import { baseVariable, unwrapTarget, variableRefs, walkConfig, type ConfigArea, type ConfigLeaf } from "./config-walk";
import { formConfigs } from "./form-config";
import type { HydratedPage } from "./types/common";

/** A string that uses the variable in code or a request, outside the layout bindings. */
interface CodeRef {
  where: ConfigArea | "event";
  /** Variable name or `#index label` of the HTTP call; the node id for an event handler. */
  name: string;
  field: string;
  form?: string;
}

export interface VarGraphEntry {
  name: string;
  /** form-config: a form-builder's generated variable (read by its exp-form-builder node). */
  kind: "user-defined" | "derived" | "form-config" | "generated";
  type: string | null;
  /** `on`: the call's handler bucket (success, error, inProgress, or another the page uses, e.g. data). */
  writtenByHttp: Array<{ callLabel: string; callIndex: number; on: string }>;
  /** `form`: the writer is inside that form-builder config (event `[(value)]` = two-way binding). */
  writtenByEvents: Array<{ nodeId: string; event: string; form?: string }>;
  /** Code outside event handlers that assigns it (`pageContext.x = …` in a derived spec). */
  writtenByCode: CodeRef[];
  /** `prop` is the path below the node's props: `[rowData]`, `datatable.bindings.[items]`, `field.[options]`, `loop`. */
  readByBindings: Array<{ nodeId: string; tagName: string; prop: string; form?: string }>;
  readByHttpTriggers: Array<{ callLabel: string; callIndex: number }>;
  /** Event handler code, HTTP request fields, variable code. */
  readByCode: CodeRef[];
  /** Derived (and generated) variables with this one in their `from`. */
  derivedDependents: string[];
  /** For a derived variable: its own `from`. */
  derivedFrom: string[];
  /** No writer, no reader, and nothing else in the page config mentions the name. */
  dead: boolean;
  /** Nothing is known to read it (it may still be written, or mentioned: see `mentionedAt`). */
  noKnownReader?: true;
  /** noKnownReader: config paths (the first 5) that mention the name in a way the graph cannot classify. */
  mentionedAt?: string[];
  /** A derived variable that runs for its side effect: it needs no reader. */
  sideEffect?: true;
}

const MAX_MENTIONS = 5;

/** The graph of every variable; `alsoName` adds an editor-generated variable, which is otherwise left out. */
export function buildVarGraph(page: HydratedPage, alsoName?: string): VarGraphEntry[] {
  const graph = new Map<string, VarGraphEntry>();
  const define = (name: string, kind: VarGraphEntry["kind"], type: string | null, extra: Partial<VarGraphEntry> = {}) => {
    graph.set(name, {
      name, kind, type,
      writtenByHttp: [], writtenByEvents: [], writtenByCode: [],
      readByBindings: [], readByHttpTriggers: [], readByCode: [],
      derivedDependents: [], derivedFrom: [],
      dead: false,
      ...extra,
    });
  };
  for (const v of page.variables) define(v.name, "user-defined", v.type);
  for (const d of page.derived) define(d.name, "derived", null, { derivedFrom: d.from, ...(d.sideEffect ? { sideEffect: true as const } : {}) });
  for (const f of formConfigs(page)) define(f.variable, "form-config", f.type);
  if (alsoName !== undefined && !graph.has(alsoName)) define(alsoName, "generated", null);

  const labels = new Map(page.httpRequests.map((c) => [c.index, c.label]));
  const { leaves, keys } = walkConfig(page);
  /** Whole-string slots (handler target, trigger, `from`) already recorded, per variable. */
  const known = new Map<string, Set<string>>();
  // Names are looked up exactly, then without the stray spaces some carry (" x" bound as `{% x%}`).
  const byTrimmed = new Map([...graph.values()].map((e) => [e.name.trim(), e]));
  const lookup = (name: string) => graph.get(name) ?? byTrimmed.get(name);
  const slotName = (value: string) => (lookup(unwrapTarget(value)) ? unwrapTarget(value) : baseVariable(value));
  const isOwn = (leaf: ConfigLeaf, name: string) => leaf.owner.name === name && ["variable", "derived", "form", "generated"].includes(leaf.owner.area);

  for (const leaf of leaves) {
    const { area } = leaf.owner;
    if (area === "styles") continue;
    const record = (name: string, add: (e: VarGraphEntry) => void, slot = false) => {
      const e = lookup(name);
      if (!e || isOwn(leaf, e.name)) return;
      add(e);
      if (slot) known.set(e.name, (known.get(e.name) ?? new Set()).add(leaf.path));
    };
    const form = area === "form" ? { form: leaf.owner.name } : {};
    const code: CodeRef = leaf.handler
      ? { where: "event", name: leaf.nodeId, field: leaf.nodeField, ...form }
      : { where: area, name: leaf.owner.name, field: leaf.field, ...form };
    const call = { callLabel: labels.get(leaf.owner.callIndex ?? 0) ?? "", callIndex: leaf.owner.callIndex ?? 0 };

    // Slots whose whole string names one variable.
    const httpTarget = area === "http" ? leaf.field.match(/^handler\.(\w+)(?:\[\d+\](?:\[0\])?)?$/) : null;
    if (httpTarget && !/^\{%[\s\S]*%\}\s*=/.test(leaf.value.trim())) {
      record(slotName(leaf.value), (e) => e.writtenByHttp.push({ ...call, on: httpTarget[1]! }), true);
      continue;
    }
    if (area === "http" && /^trigger\[\d+\]$/.test(leaf.field)) {
      record(slotName(leaf.value), (e) => e.readByHttpTriggers.push(call), true);
      continue;
    }
    if ((area === "derived" || area === "generated") && /^from\[\d+\]$/.test(leaf.field)) {
      record(slotName(leaf.value), (e) => {
        if (!e.derivedDependents.includes(leaf.owner.name)) e.derivedDependents.push(leaf.owner.name);
      }, true);
      continue;
    }
    if (leaf.handler?.part === 0) {
      const event = { nodeId: leaf.nodeId, event: leaf.handler.event, ...form };
      record(slotName(leaf.value), (e) => e.writtenByEvents.push(event), true);
      continue;
    }

    const { reads, writes } = variableRefs(leaf.value);
    const prop = leaf.nodeField.replace(/^props\./, "");
    const key = prop.match(/(?:^|\.)(\[\(?[^\]]*\]|[^.]+)$/)?.[1] ?? prop;
    if (!leaf.handler && /^\[\(.+\)\]$/.test(key)) {
      record(slotName(leaf.value), (e) => e.writtenByEvents.push({ nodeId: leaf.nodeId, event: key, ...form }));
    }
    for (const name of writes) {
      record(name, (e) => {
        if (httpTarget) e.writtenByHttp.push({ ...call, on: httpTarget[1]! });
        else if (!leaf.handler) e.writtenByCode.push(code);
        else {
          const { event } = leaf.handler;
          if (!e.writtenByEvents.some((w) => w.nodeId === leaf.nodeId && w.event === event)) e.writtenByEvents.push({ nodeId: leaf.nodeId, event, ...form });
        }
      });
    }
    for (const name of reads) {
      record(name, (e) => {
        if (!leaf.handler && area === "layout") e.readByBindings.push({ nodeId: leaf.nodeId, tagName: leaf.component, prop });
        else if (!leaf.handler && area === "form") e.readByBindings.push({ nodeId: leaf.nodeId, tagName: "form", prop: key, ...form });
        else e.readByCode.push(code);
      });
    }
  }

  for (const e of graph.values()) {
    if (e.readByBindings.length + e.readByHttpTriggers.length + e.readByCode.length + e.derivedDependents.length > 0) continue;
    e.noKnownReader = true;
    const bare = e.name.trim();
    const escaped = bare.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const mention = new RegExp(`(?<![\\w$])${escaped}(?![\\w$])`);
    // Assignments are writers, not mentions; the rest of the same code still counts.
    const assignment = new RegExp(
      `(?:(?:this|pageContext)\\s*\\??\\.\\s*${escaped}|\\{%\\s*${escaped}\\s*%\\})\\s*=(?![=>])|setVariableValue\\(\\s*['"\`]${escaped}['"\`]`,
      "g",
    );
    const own = leaves.find((l) => isOwn(l, e.name))?.owner.base;
    const paths = [
      ...leaves.filter((l) => !isOwn(l, e.name) && !known.get(e.name)?.has(l.path) && l.value.includes(bare) && mention.test(l.value.replace(assignment, ""))),
      ...keys.filter((k) => k.key.includes(bare) && mention.test(k.key) && !(own && k.path.startsWith(own))),
    ].map((x) => x.path);
    if (paths.length) e.mentionedAt = paths.slice(0, MAX_MENTIONS);
    e.dead = !paths.length && !e.sideEffect && e.writtenByHttp.length + e.writtenByEvents.length + e.writtenByCode.length === 0;
  }
  return [...graph.values()];
}
