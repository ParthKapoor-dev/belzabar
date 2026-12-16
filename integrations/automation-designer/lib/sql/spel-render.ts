// `sql explain --param name=value` (E14): a step's SQL carries SpEL `#{…}`
// blocks the server evaluates before the database sees the text, so the
// statement cannot be sent as is. The common forms are rendered locally:
//   #{name} / #{a.b[0]}      spliced as text (the platform splices the value's text;
//                            live, a list input [1,2] became the text [1,2])
//   #{QUOTE.SQL:name}        a bind parameter on the server (live: the step's SQL
//                            reaches the database as `:name`, typed by the value: 5 is
//                            an integer, a list its JSON text); rendered here as a literal
// Anything else (method calls, operators, a missing value) is reported, never guessed.
import { CliError } from "@belzabar/core";
import { scanSpel } from "../validate/spel";

const PATH = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*|\[\d+\])*$/;
const QUOTED = /^\s*QUOTE\.SQL\s*:\s*(.*?)\s*$/;

interface RenderedBlock {
  /** The block as written, `#{…}`. */
  placeholder: string;
  /** The text put in its place. */
  as: string;
}

interface UnrenderedBlock {
  placeholder: string;
  reason: string;
}

export interface SpelRender {
  sql: string;
  rendered: RenderedBlock[];
  unrendered: UnrenderedBlock[];
}

/** `name=value` pairs; a value that parses as JSON keeps its type (5, true, null, [1,2], "5"), else it is text. */
export function parseSqlParams(pairs: readonly string[]): Record<string, unknown> {
  const params: Record<string, unknown> = {};
  for (const pair of pairs) {
    const eq = pair.indexOf("=");
    const name = eq > 0 ? pair.slice(0, eq).trim() : "";
    if (!name) {
      throw new CliError(`--param '${pair}' is not name=value.`, { code: "SQL_PARAM_INVALID", details: { param: pair } });
    }
    const text = pair.slice(eq + 1);
    let value: unknown = text;
    try {
      value = JSON.parse(text);
    } catch {
      /* plain text */
    }
    params[name] = value;
  }
  return params;
}

/** The value at `a.b[0]` in params, or `missing`. */
function lookup(params: Record<string, unknown>, path: string): { value: unknown } | "missing" {
  let cur: unknown = params;
  for (const [, key, index] of path.matchAll(/\.?([A-Za-z_$][\w$]*)|\[(\d+)\]/g)) {
    const k = key ?? Number(index);
    if (cur === null || typeof cur !== "object" || !(k in (cur as Record<string | number, unknown>))) return "missing";
    cur = (cur as Record<string | number, unknown>)[k];
  }
  return { value: cur };
}

/** The value's text: a list or object as its JSON (live: a JSON input [1,2] reaches the SQL as '[1,2]'). */
function text(value: unknown): string {
  return value !== null && typeof value === "object" ? JSON.stringify(value) : String(value);
}

/** A SQL literal for a bound value: NULL, a number or boolean as is, anything else quoted. */
function literal(value: unknown): string {
  if (value === null) return "NULL";
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return `'${text(value).replace(/'/g, "''")}'`;
}

/** Render the `#{…}` blocks of `sql` from `params`. */
export function renderSpel(sql: string, params: Record<string, unknown>): SpelRender {
  const rendered: RenderedBlock[] = [];
  const unrendered: UnrenderedBlock[] = [];
  const { blocks, issues } = scanSpel(sql);
  for (const issue of issues) {
    if (issue.kind === "unclosed" || issue.kind === "nested") unrendered.push({ placeholder: issue.text, reason: `${issue.kind} '#{'` });
  }
  let out = "";
  let last = 0;
  for (const b of blocks) {
    const placeholder = sql.slice(b.start, b.end);
    const quoted = QUOTED.exec(b.body);
    const path = (quoted ? quoted[1]! : b.body).trim();
    let as: string | undefined;
    let reason: string | undefined;
    if (!PATH.test(path)) {
      reason = "an expression (only #{name}, #{a.b[0]} and #{QUOTE.SQL:name} are rendered)";
    } else {
      const found = lookup(params, path);
      if (found === "missing") reason = `no --param for '${path.split(/[.[]/)[0]}'`;
      else as = quoted ? literal(found.value) : text(found.value);
    }
    out += sql.slice(last, b.start) + (as ?? placeholder);
    last = b.end;
    if (as !== undefined) rendered.push({ placeholder, as });
    else unrendered.push({ placeholder, reason: reason! });
  }
  return { sql: out + sql.slice(last), rendered, unrendered };
}

/** Render, or throw SQL_SPEL_UNRENDERED naming every block it could not render. */
export function renderSpelOrThrow(sql: string, params: Record<string, unknown>): SpelRender {
  const r = renderSpel(sql, params);
  if (r.unrendered.length === 0) return r;
  const list = r.unrendered.map((u) => `${u.placeholder} (${u.reason})`).join("; ");
  throw new CliError(
    `Could not render ${r.unrendered.length} of ${r.unrendered.length + r.rendered.length} '#{…}' block(s): ${list}. ` +
      `Pass --param name=value for each, or replace the block by hand.`,
    { code: "SQL_SPEL_UNRENDERED", details: { unrendered: r.unrendered, rendered: r.rendered } },
  );
}
