// One walk over the whole raw configuration of a page. `show --find`,
// `show --var-graph` and `eventHandlers` read it, so nothing in the config is
// invisible to them: every scalar comes back as a leaf, tagged with what owns
// it (a variable, an HTTP call, a layout node, a form-builder config). Pure.

import { isObj } from "@belzabar/core";
import { formConfigs, targetVariable } from "./form-config";
import type { HydratedPage } from "./types/common";

export interface EventHandler {
  /** The variable the handler assigns (`this.x`, `pageContext.x`, `{%x%}`), when its target names one. */
  variable: string | null;
  /** The node that owns the handler: its id (or a form field's name) and component. */
  nodeId: string;
  component: string;
  event: string;
  /**
   * Path of the handler entry from that node: `events.click[3]`, or deeper for
   * a handler inside a prop (a table column's `cellLayout`).
   */
  field: string;
  /** The handler's target string, as stored. */
  target: string;
  /** The rest of the entry: the code (`(function (data) {…})`), a pipe expression, a filter. */
  code: string[];
  /** Set when the handler is inside a form-builder config: the form's variable. */
  form?: string;
}

export type ConfigArea = "layout" | "variable" | "derived" | "generated" | "form" | "http" | "styles" | "other";

interface Owner {
  area: ConfigArea;
  /** Variable name, `#index label` of an HTTP call, else the top-level config key. */
  name: string;
  /** Config path of the owning entry (`variables.userDefined[3]`); "" when the leaf's own path is the field. */
  base: string;
  callId?: string;
  callIndex?: number;
}

export interface ConfigLeaf {
  owner: Owner;
  /** Full config path. */
  path: string;
  /** Path inside the owning entry (`spec`, `request.body`, `initialValue.form…`). */
  field: string;
  /** The string; numbers and booleans as text. */
  value: string;
  /** The nearest node around it (layout, form and nested cell layouts) and the path from that node. */
  nodeId: string;
  component: string;
  nodeField: string;
  /** Set for a string of an event handler; `part` 0 is its target, `fills` the variable it assigns (else the target). */
  handler?: { event: string; part: number; fills: string };
  /** Inside a `layoutConfig` node tree of a form-builder config. */
  inFormTree: boolean;
}

interface WalkContext {
  owner: Owner;
  nodeId: string;
  component: string;
  nodeBase: string;
  handler?: ConfigLeaf["handler"];
  inFormTree: boolean;
}

interface ConfigWalk {
  leaves: ConfigLeaf[];
  /** Every object key with the path of its value. */
  keys: Array<{ key: string; path: string }>;
  /** Event handlers on nodes: layout, nested cell layouts, form-builder configs. */
  handlers: EventHandler[];
}

const relative = (path: string, base: string) => (base && path.startsWith(base) ? path.slice(base.length).replace(/^\./, "") : path);

/** A legacy `context.properties` pair `[name, value]` reads like a `{name, initialValue}` entry. */
const pairField = (field: string) => field.replace(/^\[0\]/, "name").replace(/^\[1\]/, "initialValue");

/** The raw entries the parser recognised, by identity (both config formats). */
function entryOwners(page: HydratedPage): Map<unknown, Omit<Owner, "base">> {
  const out = new Map<unknown, Omit<Owner, "base">>();
  const forms = new Set(formConfigs(page).map((f) => f.variable));
  const generated = (page.rawConfiguration as { variables?: { generated?: unknown } } | null)?.variables?.generated;
  for (const e of Array.isArray(generated) ? generated : []) {
    if (isObj(e) && typeof e.name === "string") out.set(e, { area: forms.has(e.name) ? "form" : "generated", name: e.name });
  }
  for (const v of page.variables) out.set(v.raw, { area: "variable", name: v.name });
  for (const d of page.derived) out.set(d.raw, { area: "derived", name: d.name });
  for (const c of page.httpRequests) {
    out.set(c.raw, { area: "http", name: `#${c.index} ${c.label.trim()}`, callIndex: c.index, ...(c.callId ? { callId: c.callId } : {}) });
  }
  return out;
}

export function walkConfig(page: HydratedPage): ConfigWalk {
  const out: ConfigWalk = { leaves: [], keys: [], handlers: [] };
  const owners = entryOwners(page);
  const builderOf = new Map(formConfigs(page).map((f) => [f.variable, f.builderNodeIds[0] ?? f.variable]));

  const visit = (v: unknown, path: string, ctx: WalkContext): void => {
    if (v === null || v === undefined) return;
    if (typeof v !== "object") {
      out.leaves.push({
        owner: ctx.owner,
        path,
        field: ctx.owner.area === "variable" ? pairField(relative(path, ctx.owner.base)) : relative(path, ctx.owner.base),
        value: String(v),
        nodeId: ctx.nodeId,
        component: ctx.component,
        nodeField: relative(path, ctx.nodeBase),
        ...(ctx.handler ? { handler: ctx.handler } : {}),
        inFormTree: ctx.inFormTree,
      });
      return;
    }
    const entry = owners.get(v);
    if (entry) ctx = { ...ctx, owner: { ...entry, base: path }, nodeId: entry.name, component: entry.area, nodeBase: path };
    if (Array.isArray(v)) {
      v.forEach((x, i) => visit(x, `${path}[${i}]`, ctx));
      return;
    }
    const obj = v as Record<string, unknown>;
    if (!entry && ctx.owner.area !== "http") {
      const name = typeof obj.name === "string" ? obj.name : null;
      const id = typeof obj.id === "string" ? obj.id : name?.startsWith("__") ? name : null;
      if (name && id) ctx = { ...ctx, nodeId: id, component: name, nodeBase: path };
    }
    for (const [k, x] of Object.entries(obj)) {
      const at = path ? `${path}.${k}` : k;
      out.keys.push({ key: k, path: at });
      let inner = ctx;
      if (!path) inner = { ...ctx, owner: { area: k === "layout" || k === "styles" ? k : "other", name: k, base: k === "layout" ? k : "" } };
      if (path === "" && k === "layout") inner = { ...inner, nodeId: page.layout.nodeId, component: page.layout.tagName, nodeBase: k };
      if (entry?.area === "form" && k === "initialValue") inner = { ...ctx, nodeId: builderOf.get(entry.name)!, component: "exp-form-builder", nodeBase: at };
      if (ctx.owner.area === "form" && k === "layoutConfig" && isObj(x)) inner = { ...inner, inFormTree: true };
      if (k === "events" && isObj(x) && path && ctx.owner.area !== "http") visitEvents(x, at, inner);
      else visit(x, at, inner);
    }
  };

  /** `events: {<event>: [[target, …code]]}`; anything of another shape is walked as plain data. */
  const visitEvents = (events: Record<string, unknown>, path: string, ctx: WalkContext): void => {
    for (const [event, list] of Object.entries(events)) {
      const at = `${path}.${event}`;
      out.keys.push({ key: event, path: at });
      if (!Array.isArray(list)) {
        visit(list, at, ctx);
        continue;
      }
      list.forEach((h, i) => {
        const parts = Array.isArray(h) ? h : [h];
        const target = parts[0];
        if (typeof target !== "string") {
          visit(h, `${at}[${i}]`, ctx);
          return;
        }
        if (ctx.owner.area === "layout" || ctx.owner.area === "form") {
          out.handlers.push({
            variable: targetVariable(target),
            nodeId: ctx.nodeId,
            component: ctx.component,
            event,
            field: relative(`${at}[${i}]`, ctx.nodeBase),
            target,
            code: parts.slice(1).filter((c): c is string => typeof c === "string"),
            ...(ctx.owner.area === "form" ? { form: ctx.owner.name } : {}),
          });
        }
        parts.forEach((p, part) => visit(p, Array.isArray(h) ? `${at}[${i}][${part}]` : `${at}[${i}]`, { ...ctx, handler: { event, part, fills: targetVariable(target) ?? target } }));
      });
    }
  };

  visit(page.rawConfiguration, "", { owner: { area: "other", name: "", base: "" }, nodeId: "", component: "", nodeBase: "", inFormTree: false });
  return out;
}

// -------- variable references in a string --------------------------------------

/** `x` of `x.y`, `x[0]`, `x | pipe`. */
const head = (name: string) => name.trim().split(/[.[\s|?%]/)[0]!;

const ASSIGN = /^\s*=(?![=>])/;
const TEMPLATE = /\{%([\s\S]*?)%\}/g;
/** Names inside a `{%…%}` expression, not after a dot (a property) or a quote (a literal). */
const TEMPLATE_NAME = /(?<![\w$.'"`])(?:(?:pageContext|this)\??\.)?([A-Za-z_$][\w$]*)/g;
const CONTEXT_NAME = /(?<![\w$])(?:this|pageContext)\s*\??\.\s*([A-Za-z_$][\w$]*)/g;
const CONTEXT_KEY = /(?<![\w$])pageContext\s*(?:\?\.)?\[\s*(['"`])([^'"`]+)\1\s*\]/g;
const GET_CALL = /(?:getVariableValue|(?<![\w$.])get)\(\s*(['"`])([^'"`]+)\1/g;
const SET_CALL = /setVariableValue\(\s*(['"`])([^'"`]+)\1/g;

/**
 * The page variables a string certainly reads and writes: `{%x%}`, `this.x`,
 * `pageContext.x`, `getVariableValue('x')`, `get('x')`; an assignment to one of
 * them or `setVariableValue('x', …)` is a write. Anything else that merely
 * contains the name (`params['x']`, a destructured name) is not a reference.
 */
export function variableRefs(value: string): { reads: Set<string>; writes: Set<string> } {
  const reads = new Set<string>();
  const writes = new Set<string>();
  const add = (name: string, end: number) => (ASSIGN.test(value.slice(end, end + 40)) ? writes : reads).add(name);
  for (const m of value.matchAll(TEMPLATE)) {
    const whole = m[1]!.trim();
    if (ASSIGN.test(value.slice(m.index + m[0].length))) {
      writes.add(targetVariable(m[0]) ? head(whole.replace(/^(?:pageContext|this)\./, "")) : whole);
      continue;
    }
    reads.add(whole);
    for (const n of whole.matchAll(TEMPLATE_NAME)) reads.add(n[1]!);
  }
  for (const m of value.matchAll(CONTEXT_NAME)) add(m[1]!, m.index + m[0].length);
  for (const m of value.matchAll(CONTEXT_KEY)) add(m[2]!, m.index + m[0].length);
  for (const m of value.matchAll(GET_CALL)) reads.add(head(m[2]!));
  for (const m of value.matchAll(SET_CALL)) writes.add(head(m[2]!));
  return { reads, writes };
}

/** A handler target / trigger without its wrapper: `this.x.y`, `pageContext.x.y`, `{%x.y%}` → `x.y`. */
export const unwrapTarget = (target: string) =>
  target.trim().replace(/^(?:\{%|\$\{)\s*|\s*%?\}$/g, "").replace(/^(?:this|pageContext)\??\./, "");

/** The variable a handler target / trigger names: `this.x`, `pageContext.x`, `{%x%}`, `x.y` → `x`. */
export const baseVariable = (target: string) => head(unwrapTarget(target));
