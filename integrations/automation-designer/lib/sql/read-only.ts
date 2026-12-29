// Client-side read-only gate for `wi-impl ad sql run` (and the TUI read mode).
//
// The server runs `sql run` queries through executeQuery with autocommit, so
// DML/DDL there really commits — and is then reported as a *failure*
// ("No results were returned by the query"). We therefore
// refuse anything but a single read statement before sending it:
//
//   SELECT … | WITH … SELECT … | VALUES … | TABLE … | SHOW …
//   EXPLAIN [ANALYZE] [VERBOSE] <read> | EXPLAIN (option [value], …) <read>
//   EXPLAIN [VERBOSE] <INSERT/UPDATE/DELETE/MERGE> (plain EXPLAIN: never executed)
//
// EXPLAIN is judged by its inner statement. With ANALYZE the inner statement
// must pass this same gate, because EXPLAIN ANALYZE really executes it —
// `EXPLAIN ANALYZE DELETE …` deletes — so ANALYZE is only allowed in EXPLAIN's
// own option position, never inside the statement. Plain EXPLAIN only plans,
// so it may also take INSERT / UPDATE / DELETE / MERGE (a safe syntax check).
//
// Comments and string / quoted-identifier / dollar-quoted literals are
// stripped first so neither can hide or fake a keyword. The check is
// deliberately conservative: a bare column named like a DML keyword must be
// double-quoted. It cannot see side effects inside called functions
// (e.g. `select nextval(...)` or a user function that writes).

import { CliError } from "@belzabar/core";

const READ_STARTS = new Set(["select", "with", "values", "table", "show"]);

/** Words that make a statement a write (or execute one) wherever they appear. */
const WRITE_WORDS = new Set([
  "insert",
  "update",
  "delete",
  "merge",
  "upsert",
  "truncate",
  "drop",
  "alter",
  "create",
  "grant",
  "revoke",
  "copy",
  "call",
  "do",
  "execute",
  "vacuum",
  "reindex",
  "refresh",
  "cluster",
  "lock",
  "into", // SELECT … INTO creates a table
  "analyze", // EXPLAIN ANALYZE executes the statement
  "analyse",
]);

interface ReadOnlyVerdict {
  ok: boolean;
  reason?: string;
  /** Query with comments removed and literals blanked (for diagnostics/tests). */
  normalized: string;
}

/**
 * Remove comments and blank out string literals, quoted identifiers and
 * dollar-quoted bodies. Unterminated literals/comments swallow the rest of
 * the input (and are reported by `checkReadOnlySql`). `literals` are the `[from, to)`
 * ranges of the comments, strings and quoted names.
 */
export function stripSqlLiterals(sql: string): { text: string; unterminated: boolean; semicolons: number[]; literals: Array<[number, number]> } {
  let out = "";
  /** Offsets in `sql` of the statement-separating `;` (outside literals and comments). */
  const semicolons: number[] = [];
  const literals: Array<[number, number]> = [];
  let i = 0;
  const n = sql.length;
  let from = 0;
  /** The literal or comment that starts at `from` ends before `i`. */
  const close = (text: string) => {
    literals.push([from, i]);
    out += text;
  };
  const unterminated = () => {
    literals.push([from, n]);
    return { text: out, unterminated: true, semicolons, literals };
  };
  while (i < n) {
    const c = sql[i]!;
    const next = sql[i + 1];
    from = i;

    // -- line comment
    if (c === "-" && next === "-") {
      const end = sql.indexOf("\n", i);
      i = end === -1 ? n : end;
      close(" ");
      continue;
    }
    // /* block comment */ (Postgres nests them)
    if (c === "/" && next === "*") {
      let depth = 1;
      i += 2;
      while (i < n && depth > 0) {
        if (sql[i] === "/" && sql[i + 1] === "*") {
          depth++;
          i += 2;
        } else if (sql[i] === "*" && sql[i + 1] === "/") {
          depth--;
          i += 2;
        } else i++;
      }
      if (depth > 0) return unterminated();
      close(" ");
      continue;
    }
    // 'string' ('' escapes; E'…' also allows backslash escapes)
    if (c === "'") {
      const escapeBackslash = i > 0 && /[eE]/.test(sql[i - 1]!) && !/[A-Za-z0-9_]/.test(sql[i - 2] ?? "");
      i++;
      let closed = false;
      while (i < n) {
        if (escapeBackslash && sql[i] === "\\") {
          i += 2;
          continue;
        }
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) return unterminated();
      close("''");
      continue;
    }
    // "quoted identifier"
    if (c === '"') {
      i++;
      let closed = false;
      while (i < n) {
        if (sql[i] === '"') {
          if (sql[i + 1] === '"') {
            i += 2;
            continue;
          }
          i++;
          closed = true;
          break;
        }
        i++;
      }
      if (!closed) return unterminated();
      close(" qident ");
      continue;
    }
    // $tag$ dollar-quoted $tag$ (a `$` inside a name, `a$b$c`, starts none)
    if (c === "$" && !/[A-Za-z0-9_$\u0080-\uffff]/.test(sql[i - 1] ?? "")) {
      const m = /^\$([A-Za-z_\u0080-\uffff][A-Za-z0-9_\u0080-\uffff]*)?\$/.exec(sql.slice(i));
      if (m) {
        const tag = m[0];
        const end = sql.indexOf(tag, i + tag.length);
        if (end === -1) return unterminated();
        i = end + tag.length;
        close("''");
        continue;
      }
    }
    if (c === ";") semicolons.push(i);
    out += c;
    i++;
  }
  return { text: out, unterminated: false, semicolons, literals };
}

/**
 * Split SQL text into its statements at the `;` outside literals and comments.
 * Pieces that are only whitespace and comments are dropped, so an empty or
 * comment-only input gives `[]`. Unterminated input is returned whole (the
 * gates report it). A body with bare `;` outside dollar quotes (`BEGIN ATOMIC
 * … END`) is split too: send such a statement on its own with `$$` quoting.
 */
export function splitSqlStatements(sql: string): string[] {
  const { unterminated, semicolons } = stripSqlLiterals(sql);
  if (unterminated) return [sql.trim()];
  const pieces: string[] = [];
  let start = 0;
  for (const end of [...semicolons, sql.length]) {
    const piece = sql.slice(start, end).trim();
    if (piece && stripSqlLiterals(piece).text.trim()) pieces.push(piece);
    start = end + 1;
  }
  return pieces;
}

export function checkReadOnlySql(sql: string): ReadOnlyVerdict {
  const { text, unterminated } = stripSqlLiterals(sql);
  const normalized = text.trim().replace(/[;\s]+$/, "").trim();
  // the query travels with combineInputs:true, so the server evaluates
  // every `#{…}` (inside literals and comments too) and splices the result into
  // the SQL text before the DB sees it. Nothing after that can be checked here.
  if (sql.includes("#{")) {
    return {
      ok: false,
      reason: "contains SpEL '#{' (the server evaluates it into the SQL text before the DB runs it)",
      normalized,
    };
  }
  if (unterminated) {
    return { ok: false, reason: "unterminated string, identifier or comment", normalized };
  }
  if (normalized.length === 0) return { ok: false, reason: "empty statement", normalized };
  if (normalized.includes(";")) {
    return { ok: false, reason: "multiple statements are not allowed", normalized };
  }
  if (/^explain\b/i.test(normalized)) {
    const ex = splitExplain(normalized);
    if ("reason" in ex) return { ok: false, reason: ex.reason, normalized };
    // plain EXPLAIN (no ANALYZE) only plans: a DML statement is never executed.
    const inner = ex.analyze ? checkStatement(ex.inner) : checkExplainableStatement(ex.inner);
    if (inner) return { ok: false, reason: `EXPLAIN${ex.analyze ? " ANALYZE" : ""} of a statement that ${inner}`, normalized };
    return { ok: true, normalized };
  }
  const reason = checkStatement(normalized);
  return reason ? { ok: false, reason, normalized } : { ok: true, normalized };
}

/** Why a single literal-free, non-EXPLAIN statement is not a read (undefined = it is). */
function checkStatement(normalized: string): string | undefined {
  const words = normalized.toLowerCase().match(/[a-z_][a-z0-9_$]*/g) ?? [];
  const first = words[0];
  if (!first || !READ_STARTS.has(first)) {
    return `starts with '${first ?? normalized.slice(0, 20)}', not SELECT/WITH/VALUES/TABLE/SHOW`;
  }
  const bad = words.find((w) => WRITE_WORDS.has(w));
  if (bad) return `contains '${bad.toUpperCase()}' (a write or executing clause)`;
  return undefined;
}

/** Statements plain EXPLAIN (no ANALYZE) may plan: reads, and DML, which it does not execute. */
const PLAIN_EXPLAIN_STARTS = new Set([...READ_STARTS, "insert", "update", "delete", "merge"]);

/** Why a statement cannot follow a plain EXPLAIN (undefined = it can). */
function checkExplainableStatement(normalized: string): string | undefined {
  const first = normalized.toLowerCase().match(/[a-z_][a-z0-9_$]*/)?.[0];
  if (first && PLAIN_EXPLAIN_STARTS.has(first)) return undefined;
  return `starts with '${first ?? normalized.slice(0, 20)}', not SELECT/WITH/VALUES/TABLE/SHOW/INSERT/UPDATE/DELETE/MERGE`;
}

const EXPLAIN_OPTIONS = new Set([
  "analyze", "analyse", "verbose", "costs", "settings", "generic_plan", "buffers", "serialize",
  "wal", "timing", "summary", "memory", "format",
]);
const EXPLAIN_VALUES = new Set(["true", "false", "on", "off", "1", "0", "text", "json", "xml", "yaml", "none", "binary"]);

interface ExplainParts {
  analyze: boolean;
  /** The explained statement (literals already blanked). */
  inner: string;
}

/**
 * Split a literal-free `EXPLAIN …` into its options and the explained
 * statement: `EXPLAIN [ANALYZE] [VERBOSE] stmt` or `EXPLAIN (opt [val], …) stmt`.
 */
export function splitExplain(normalized: string): ExplainParts | { reason: string } {
  let rest = normalized.replace(/^explain\b/i, "").trimStart();
  let analyze = false;
  if (rest.startsWith("(")) {
    const close = rest.indexOf(")");
    if (close < 0) return { reason: "unclosed EXPLAIN option list" };
    for (const raw of rest.slice(1, close).split(",")) {
      const [name, value, ...more] = raw.trim().toLowerCase().split(/\s+/);
      if (!name || !EXPLAIN_OPTIONS.has(name) || more.length > 0 || (value !== undefined && !EXPLAIN_VALUES.has(value))) {
        return { reason: `unknown EXPLAIN option '${raw.trim()}'` };
      }
      if ((name === "analyze" || name === "analyse") && !["false", "off", "0"].includes(value ?? "true")) analyze = true;
    }
    rest = rest.slice(close + 1).trimStart();
  } else {
    for (;;) {
      const m = /^(analyze|analyse|verbose)\b/i.exec(rest);
      if (!m) break;
      if (m[1]!.toLowerCase() !== "verbose") analyze = true;
      rest = rest.slice(m[0].length).trimStart();
    }
  }
  if (!rest) return { reason: "EXPLAIN without a statement" };
  return { analyze, inner: rest };
}

/** `EXPLAIN [(ANALYZE, BUFFERS, FORMAT JSON)] <statement>` for `ad sql explain`. */
export function buildExplainSql(statement: string, opts: { analyze?: boolean; buffers?: boolean; format?: "text" | "json" } = {}): string {
  const options: string[] = [];
  if (opts.analyze) options.push("ANALYZE");
  if (opts.buffers) options.push("BUFFERS");
  if (opts.format && opts.format !== "text") options.push(`FORMAT ${opts.format.toUpperCase()}`);
  const body = statement.trim().replace(/;\s*$/, "").trim();
  return options.length > 0 ? `EXPLAIN (${options.join(", ")}) ${body}` : `EXPLAIN ${body}`;
}

/** Throw SQL_NOT_READ_ONLY unless `sql` is a single read statement. */
export function assertReadOnlySql(sql: string, command = "sql run"): void {
  const verdict = checkReadOnlySql(sql);
  if (verdict.ok) return;
  throw new CliError(
    `'${command}' only accepts a single read statement (SELECT / WITH … SELECT / VALUES / EXPLAIN [ANALYZE] of a read, plain EXPLAIN of a write): ` +
      `${verdict.reason}. Use 'wi-impl ad sql update' (UPDATE/DELETE), 'sql insert' (INSERT) or 'sql modify' (DDL, DO blocks) ` +
      `for writes. If a column name collides with a keyword, double-quote it.`,
    { code: "SQL_NOT_READ_ONLY", details: { reason: verdict.reason } },
  );
}

/** The statements each write subcommand accepts (first word, after comments). */
const WRITE_VERBS = {
  update: { verbs: ["update", "delete"], label: "UPDATE / DELETE", other: "Use 'sql insert' for INSERT, 'sql modify' for DDL and DO blocks" },
  insert: { verbs: ["insert"], label: "INSERT", other: "Use 'sql update' for UPDATE/DELETE, 'sql modify' for DDL and DO blocks" },
  modify: {
    verbs: ["alter", "create", "drop", "truncate", "comment", "grant", "revoke", "reindex", "refresh", "cluster", "do"],
    label: "DDL (ALTER / CREATE / DROP / TRUNCATE / COMMENT / GRANT / REVOKE / REINDEX / REFRESH / CLUSTER) and DO blocks",
    other: "Use 'sql update' for UPDATE/DELETE, 'sql insert' for INSERT",
  },
} as const;

type SqlWriteKind = keyof typeof WRITE_VERBS;

/** Why `sql` is not one statement of the kind `kind` accepts (undefined = it is). `WITH … UPDATE` counts as UPDATE. */
export function checkWriteSql(sql: string, kind: SqlWriteKind): string | undefined {
  const { text, unterminated } = stripSqlLiterals(sql);
  const normalized = text.trim().replace(/[;\s]+$/, "").trim();
  if (unterminated) return "unterminated string, identifier or comment";
  if (normalized.length === 0) return "empty statement (only whitespace or comments)";
  if (normalized.includes(";")) return "multiple statements in one";
  const words = normalized.toLowerCase().match(/[a-z_][a-z0-9_$]*/g) ?? [];
  const spec = WRITE_VERBS[kind];
  const verbs: readonly string[] = spec.verbs;
  const first = words[0] ?? "";
  if (verbs.includes(first)) return undefined;
  if (first === "with" && kind !== "modify" && words.some((w) => verbs.includes(w))) return undefined;
  return `starts with '${first || normalized.slice(0, 20)}', not ${spec.label}`;
}

/**
 * Refuse, before anything is sent, a write statement that is empty, only a
 * comment, or of the wrong kind for its subcommand (the server would run an
 * empty statement and report success). SQL_EMPTY_STATEMENT / SQL_WRONG_STATEMENT.
 */
export function assertWriteSql(sql: string, kind: SqlWriteKind): void {
  const reason = checkWriteSql(sql, kind);
  if (!reason) return;
  const empty = reason.startsWith("empty");
  throw new CliError(
    empty
      ? `'sql ${kind}' got an empty statement (only whitespace or comments): nothing to run. Check the quoting of the SQL argument.`
      : `'sql ${kind}' only runs ${WRITE_VERBS[kind].label}: the statement ${reason}. ${WRITE_VERBS[kind].other}.`,
    { code: empty ? "SQL_EMPTY_STATEMENT" : "SQL_WRONG_STATEMENT", details: { reason, kind } },
  );
}

// The server runs run/explain/update/insert statements, and a method's SQL steps, through
// two parsers one after the other, and each sees bind parameters of its own (proven live,
// read and write statements alike):
//   1. Spring's NamedParameterJdbcTemplate skips '…' / "…" literals and comments, but knows
//      neither dollar quotes, nor the \' of an E'…' string, nor nested comments. A lone `?`
//      (not `??`, `?|`, `?&`) fails "given 1 parameters but expected 0"; `:name` and `&name`
//      (up to the next separator: the `:6` of `arr[1:6]`, the `&array[` of `??&array[…]`)
//      fail "No value supplied for the SQL parameter". `[1: 6]`, `[1\:6]` and `& name` are not.
//   2. The PostgreSQL driver skips every literal and comment correctly and takes any other
//      `?` as a parameter, `?|` and `?&` too ("No value specified for parameter 1"). Only
//      `??` passes, as the operator `?`; inside a literal the driver leaves `??` as it is.
const SPRING_PARAM_SEPARATORS = new Set([..."\"':&,;()|=+-*%/\\<>^]"]);

interface ParameterMarker {
  /** `?`, `:name` or `&name`, as written. */
  marker: string;
  index: number;
  /** PostgreSQL reads it as text (a literal, quoted name or comment); only the server's first parser takes it for a parameter. */
  inLiteral: boolean;
}

/** Every bind-parameter marker the server would see in `sql`, in order. */
export function findParameterMarkers(sql: string): ParameterMarker[] {
  const { literals } = stripSqlLiterals(sql);
  const inLiteral = (i: number) => literals.some(([from, to]) => i >= from && i < to);
  const found = new Map<number, ParameterMarker>();
  const add = (marker: string, index: number) => found.set(index, { marker, index, inLiteral: inLiteral(index) });
  const n = sql.length;

  // 1. Spring
  let i = 0;
  while (i < n) {
    const c = sql[i]!;
    const next = sql[i + 1];
    const skipTo = c === "'" || c === '"' ? c : c === "-" && next === "-" ? "\n" : c === "/" && next === "*" ? "*/" : undefined;
    if (skipTo) {
      const end = sql.indexOf(skipTo, i + (skipTo === c ? 1 : 2));
      i = end === -1 ? n : end + skipTo.length;
      continue;
    }
    if (c === "\\" && next === ":") {
      i += 2; // an escaped colon (`arr[1\:6]`) is not a parameter
      continue;
    }
    if (c === "?") {
      if (next === "?" || next === "|" || next === "&") {
        i += 2;
        continue;
      }
      add("?", i);
    }
    if (c === ":" || c === "&") {
      if (c === ":" && next === ":") {
        i += 2;
        continue;
      }
      let j = i + 1;
      while (j < n && !SPRING_PARAM_SEPARATORS.has(sql[j]!) && !/\s/.test(sql[j]!)) j++;
      if (j - i > 1) add(sql.slice(i, j), i);
      i = j;
      continue;
    }
    i++;
  }

  // 2. the driver
  for (i = 0; i < n; i++) {
    if (sql[i] !== "?") continue;
    const literal = literals.find(([from, to]) => i >= from && i < to);
    if (literal) i = literal[1] - 1;
    else if (sql[i + 1] === "?") i++;
    else add("?", i);
  }
  return [...found.values()].sort((a, b) => a.index - b.index);
}

/** What to write instead of a marker the server would refuse. */
export function markerFix(m: ParameterMarker): string {
  if (m.inLiteral) {
    return (
      "PostgreSQL reads it as text, but the server's own parser does not skip $$…$$ strings, a \\' inside E'…' or a nested comment: " +
      "write the text as a plain '…' string (a quote inside it doubled: '')" + (m.marker === "?" ? "; '??' there would stay two question marks" : "")
    );
  }
  if (m.marker.startsWith("&")) return `put a space after the '&': '& ${m.marker.slice(1)}'`;
  if (m.marker.startsWith(":")) return "write an array slice with a space after the colon: arr[1: 6]";
  return "write the jsonb operators doubled: '??', '??|', '??&' (or use jsonb_exists(col, 'key') / col->'key' IS NOT NULL)";
}

/** Refuse (SQL_PARAMETER_MARKER) a statement the server would read bind parameters from. */
export function assertNoParameterMarkers(sql: string, command: string): void {
  const found = findParameterMarkers(sql)[0];
  if (!found) return;
  const around = sql.slice(Math.max(0, found.index - 20), found.index + found.marker.length + 20).replace(/\s+/g, " ");
  const what = found.marker === "?" ? "a lone '?'" : `'${found.marker}'`;
  const fix = markerFix(found);
  throw new CliError(
    `'${command}': the statement has ${what} (…${around}…), which the server reads as a bind parameter, and none are sent. ` +
      `${fix[0]!.toUpperCase()}${fix.slice(1)}.`,
    { code: "SQL_PARAMETER_MARKER", details: { marker: found.marker, offset: found.index } },
  );
}
