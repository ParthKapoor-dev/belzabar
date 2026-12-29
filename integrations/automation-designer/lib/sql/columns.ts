// Result columns that share a name. A row is a JSON object, so of two columns with one name
// (`select 1 as a, 2 as a`, `select count(*), count(x)`) only the last value is left, and the
// answer does not say so (live 2026-12-29). `--typed` rows still hold both keys in their text;
// for a plain read the names are taken from the outermost select list, where they can be told.

const TOKEN = /--[^\n]*|\/\*[\s\S]*?\*\/|[eE]?'(?:[^']|'')*'|\$(\w*)\$[\s\S]*?\$\1\$|"(?:[^"]|"")*"|[A-Za-z_][\w$]*|\d[\w.]*|::|\S/g;
const LIST_END = new Set(["from", "where", "group", "having", "window", "union", "intersect", "except", "order", "limit", "offset", "fetch", "for", "into", ";"]);
/** Words an expression goes on after: the name behind one is an operand, not an alias. */
const INFIX = new Set([
  "and", "or", "not", "is", "in", "like", "ilike", "similar", "between", "to", "from", "distinct", "collate", "at", "time", "zone",
  "escape", "over", "case", "when", "then", "else", "any", "all", "some", "array", "interval", "date", "timestamp", "timestamptz", "filter", "within", "null", "isnull", "notnull",
]);
/** Words that end an expression and are no alias. */
const NOT_ALIAS = new Set(["end", "null", "true", "false", "unknown", "isnull", "notnull", "current_date", "current_time", "current_timestamp", "current_user"]);

const isName = (t: string | undefined): t is string => t !== undefined && /^["A-Za-z_]/.test(t) && !/^[eE]?'/.test(t);
/** The column name a token gives: unquoted names fold to lower case. */
const nameOf = (t: string) => (t.startsWith('"') ? t.slice(1, -1).replace(/""/g, '"') : t.toLowerCase());

/** The items of the outermost select list, each as its tokens; null when the statement has none. */
function selectItems(sql: string): string[][] | null {
  const tokens = (sql.match(TOKEN) ?? []).filter((t) => !t.startsWith("--") && !t.startsWith("/*"));
  let depth = 0;
  let items: string[][] | null = null;
  for (const t of tokens) {
    if (t === ")" || t === "]") depth--;
    const low = t.toLowerCase();
    if (items === null) {
      if (depth === 0 && low === "select") items = [[]];
    } else if (depth === 0 && LIST_END.has(low) && !(low === "from" && items.at(-1)!.at(-1)?.toLowerCase() === "distinct")) break;
    else if (depth === 0 && t === ",") items.push([]);
    else items.at(-1)!.push(t);
    if (t === "(" || t === "[") depth++;
  }
  if (!items) return null;
  const first = items[0]!;
  if (/^(distinct|all)$/i.test(first[0] ?? "")) {
    first.shift();
    if (first[0]?.toLowerCase() === "on") first.splice(0, closing(first, 1) + 1);
  }
  return items;
}

/** Index of the `)` closing the `(` at `open`. */
function closing(tokens: string[], open: number): number {
  let depth = 0;
  for (let i = open; i < tokens.length; i++) {
    if (tokens[i] === "(") depth++;
    else if (tokens[i] === ")" && --depth === 0) return i;
  }
  return tokens.length - 1;
}

/** The name PostgreSQL gives one select item, or null when it is not certain. */
function itemName(item: string[]): string | null {
  const last = item.at(-1);
  const prev = item.at(-2);
  if (isName(last) && prev !== undefined) {
    if (prev.toLowerCase() === "as") return nameOf(last);
    const operand = prev === ")" || prev === "]" || /^[\d'"$]/.test(prev) || /^[eE]'/.test(prev) || (isName(prev) && !INFIX.has(prev.toLowerCase()));
    if (operand && !NOT_ALIAS.has(last.toLowerCase()) && !item.includes("::")) return nameOf(last);
  }
  // a column, with or without its table: t.col
  if (isName(last) && !NOT_ALIAS.has(last.toLowerCase()) && item.every((t, i) => (i % 2 ? t === "." : isName(t)))) return nameOf(last);
  // one function call: count(*), coalesce(a, b)
  if (isName(item[0]) && !INFIX.has(item[0].toLowerCase()) && item[1] === "(" && closing(item, 1) === item.length - 1) return nameOf(item[0]);
  return null;
}

/** Names two or more of `names` share. */
function repeated(names: Array<string | null>): string[] {
  const known = names.filter((n): n is string => n !== null);
  return [...new Set(known.filter((n, i) => known.indexOf(n) !== i))];
}

/** Column names a plain read's outermost select list gives twice and its rows therefore hold once. */
export function duplicateColumns(sql: string, rows: unknown[]): string[] {
  const row = rows[0];
  if (!row || typeof row !== "object") return [];
  const names = repeated((selectItems(sql) ?? []).map(itemName));
  return names.filter((n) => Object.prototype.hasOwnProperty.call(row, n));
}

/** The top-level keys a row's JSON text holds more than once (a `--typed` row, before parsing drops one). */
export function duplicateKeys(json: string): string[] {
  const keys: string[] = [];
  let depth = 0;
  for (const m of json.matchAll(/("(?:[^"\\]|\\.)*")(\s*:)?|[{}[\]]/g)) {
    if (m[1] === undefined) depth += m[0] === "{" || m[0] === "[" ? 1 : -1;
    else if (m[2] && depth === 1) keys.push(JSON.parse(m[1]) as string);
  }
  return repeated(keys);
}

export function duplicateColumnsWarning(names: string[]): string {
  return `The query returns more than one column named ${names.map((n) => `'${n}'`).join(", ")}, and a row keeps only the last of them. Give each its own name (AS …).`;
}
