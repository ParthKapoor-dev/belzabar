// The keys a stored request body sends. `request.body` is not JSON: it is an object
// literal with quoted keys whose values are JSON, `{%bindings%}` or whole JS expressions
// (`(function(){ … })()`), so it is scanned, not parsed.

const CLOSER: Record<string, string> = { "{": "}", "[": "]", "(": ")" };
/** What can stand before a `/` that starts a regex (after an operand it divides). */
const BEFORE_REGEX = /(?:^|[=(,:[!&|?{};+\-*%~^<>]|\b(?:return|typeof|case|in|of))\s*$/;

/** The index just after the string, template, comment or regex starting at `i`, or `i` when none does. */
function skipToken(s: string, i: number): number {
  const c = s[i]!;
  if (c === '"' || c === "'" || c === "`") {
    for (let j = i + 1; j < s.length; j++) {
      if (s[j] === "\\") j++;
      else if (c === "`" && s.startsWith("${", j)) j = skipBrackets(s, j + 1) - 1;
      else if (s[j] === c) return j + 1;
    }
    return s.length;
  }
  if (c !== "/") return i;
  const end = (at: number, len: number) => (at < 0 ? s.length : at + len);
  if (s[i + 1] === "/") return end(s.indexOf("\n", i), 1);
  if (s[i + 1] === "*") return end(s.indexOf("*/", i + 2), 2);
  if (!BEFORE_REGEX.test(s.slice(Math.max(0, i - 20), i))) return i;
  let inClass = false;
  for (let j = i + 1; j < s.length && s[j] !== "\n"; j++) {
    if (s[j] === "\\") j++;
    else if (s[j] === "[") inClass = true;
    else if (s[j] === "]") inClass = false;
    else if (s[j] === "/" && !inClass) return j + 1;
  }
  return i;
}

/** The index just after the bracket that closes the one at `i`. */
function skipBrackets(s: string, i: number): number {
  const open: string[] = [];
  while (i < s.length) {
    const next = skipToken(s, i);
    if (next > i) {
      i = next;
      continue;
    }
    const c = s[i++]!;
    if (CLOSER[c]) open.push(CLOSER[c]!);
    else if (c === open.at(-1)) {
      open.pop();
      if (open.length === 0) return i;
    }
  }
  return i;
}

/**
 * Top-level key → value text of a request body. Null when the body is not an object
 * literal with quoted keys that reads to its end: then nothing is known about it.
 */
export function bodyEntries(body: string | null): Map<string, string> | null {
  const s = body?.trim() ?? "";
  if (!s.startsWith("{")) return null;
  const out = new Map<string, string>();
  const skipSpace = (i: number) => i + /^\s*/.exec(s.slice(i))![0].length;
  let i = skipSpace(1);
  while (i < s.length && s[i] !== "}") {
    const keyEnd = s[i] === '"' ? skipToken(s, i) : i;
    let key: unknown;
    try {
      key = JSON.parse(s.slice(i, keyEnd));
    } catch {
      return null;
    }
    i = skipSpace(keyEnd);
    if (typeof key !== "string" || s[i] !== ":") return null;
    const start = ++i;
    while (i < s.length && s[i] !== "," && s[i] !== "}") {
      const next = skipToken(s, i);
      i = next > i ? next : CLOSER[s[i]!] ? skipBrackets(s, i) : i + 1;
    }
    out.set(key, s.slice(start, i).trim());
    if (s[i] === ",") i = skipSpace(i + 1);
  }
  return i === s.length - 1 ? out : null;
}
