// `sql run --typed` (E5): the read operation returns every value as text
// (count "7", boolean "t", jsonb "{\"a\": 1}") and no column types. The
// statement is sent wrapped so the database itself serialises each row with
// to_json, which keeps numbers, booleans, nulls, arrays and json as JSON types.
import { CliError } from "@belzabar/core";
import { stripSqlLiterals } from "./read-only";

/** Alias of the wrapped row: unusual, so a user column named like it cannot shadow the row. */
const ROW = "wi_impl_typed_row";

/** Statements that can stand as a subquery (EXPLAIN and SHOW cannot). */
const WRAPPABLE = new Set(["select", "with", "values", "table", "("]);

/**
 * `select to_json(row) from (<statement>) row`. The statement keeps its own
 * text (a trailing `--` comment is closed by the newline). Throws
 * SQL_TYPED_UNSUPPORTED for a statement that cannot be a subquery.
 */
export function buildTypedSql(statement: string): string {
  const body = statement.trim().replace(/;\s*$/, "").trim();
  const first = stripSqlLiterals(body).text.trim().toLowerCase().match(/^(\(|[a-z_]+)/)?.[1];
  if (!first || !WRAPPABLE.has(first)) {
    throw new CliError(
      `--typed reads SELECT / WITH … SELECT / VALUES / TABLE statements (it runs them as a subquery); '${first ?? body.slice(0, 20)}' cannot be one. Run it without --typed.`,
      { code: "SQL_TYPED_UNSUPPORTED", details: { statement: body } },
    );
  }
  return `select to_json(${ROW}) as ${ROW} from (\n${body}\n) ${ROW}`;
}

/**
 * The rows of a typed read: each cell of the wrapped query is one row as JSON
 * text. An integer beyond 2^53 stays a string (exact digits) instead of
 * losing precision; other numbers, booleans, nulls, arrays and json values
 * keep their JSON type. Timestamps come back in ISO form (to_json's).
 */
export function readTypedRows(rows: unknown[]): unknown[] {
  return rows.map((r) => {
    const cell = r && typeof r === "object" ? (r as Record<string, unknown>)[ROW] ?? Object.values(r as Record<string, unknown>)[0] : r;
    if (typeof cell !== "string") return cell;
    return JSON.parse(cell, (_key, value, context?: { source?: string }) =>
      typeof value === "number" && !Number.isSafeInteger(value) && context?.source && /^-?\d+$/.test(context.source) ? context.source : value,
    );
  });
}
