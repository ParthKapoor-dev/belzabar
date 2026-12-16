// The global `--select <path>` (J2): print one value of the envelope instead of
// the whole JSON. `data.rows`, `data.steps[0].sql`, `data.rows.length`,
// `data.byEnv.qa.rowCount`, `error.code`. Strings print raw, anything else as
// JSON. A failed command prints its error to stderr and exits non-zero.

import type { CommandEnvelope } from "../command";

type Segment = { key: string } | { index: number };

/**
 * Parse a select path: dot-separated keys with `[n]` indexes (`[-1]` = last).
 * Returns null for an empty or malformed path.
 */
export function parseSelectPath(path: string): Segment[] | null {
  const trimmed = path.trim();
  if (!trimmed) return null;
  const segments: Segment[] = [];
  const re = /\[(-?\d+)\]|\.?([^.[\]]+)/y;
  let pos = 0;
  while (pos < trimmed.length) {
    re.lastIndex = pos;
    const m = re.exec(trimmed);
    if (!m || m[0].length === 0) return null;
    // a key follows a dot, except the first (`data.rows`; not `.data`, not `[0]sql`).
    if (m[2] !== undefined && (pos > 0) !== m[0].startsWith(".")) return null;
    segments.push(m[1] !== undefined ? { index: Number(m[1]) } : { key: m[2]! });
    pos = re.lastIndex;
  }
  return segments;
}

type Walk = { found: true; value: unknown } | { found: false; at: string; keys: string[] };

/** Follow `segments` from `root`. `length` on an array or string is its length; a numeric key indexes an array. */
function walk(root: unknown, segments: Segment[]): Walk {
  let cur: unknown = root;
  let at = "";
  for (const seg of segments) {
    const name = "key" in seg ? seg.key : `[${seg.index}]`;
    const next = "key" in seg && at ? `${at}.${name}` : `${at}${name}`;
    if (Array.isArray(cur)) {
      const idx = "index" in seg ? seg.index : /^-?\d+$/.test(seg.key) ? Number(seg.key) : null;
      if (idx === null && "key" in seg && seg.key === "length") { cur = cur.length; at = next; continue; }
      const i = idx !== null && idx < 0 ? cur.length + idx : idx;
      if (i === null || i < 0 || i >= cur.length) return { found: false, at: at || "(root)", keys: cur.length ? [`[0]..[${cur.length - 1}]`, "length"] : ["length"] };
      cur = cur[i];
    } else if (typeof cur === "string" && "key" in seg && seg.key === "length") {
      cur = cur.length;
    } else if (cur !== null && typeof cur === "object" && "key" in seg && (cur as Record<string, unknown>)[seg.key] !== undefined && Object.hasOwn(cur, seg.key)) {
      cur = (cur as Record<string, unknown>)[seg.key];
    } else {
      // keys holding undefined are not on the wire (JSON drops them).
      const keys = cur !== null && typeof cur === "object" ? Object.entries(cur).filter(([, v]) => v !== undefined).map(([k]) => k) : [];
      return { found: false, at: at || "(root)", keys };
    }
    at = next;
  }
  return { found: true, value: cur };
}

/** What `--select` prints: stdout text (null = nothing), stderr lines, and the exit code. */
export interface Selection {
  out: string | null;
  err: string[];
  exitCode: number;
}

/** A selected value as text: a string raw, anything else as JSON (2-space indent). */
function formatSelected(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === undefined) return "null";
  return JSON.stringify(value, null, 2);
}

/**
 * Apply `--select <path>` to an envelope. ok:true → the value (missing path:
 * exit 1, stderr names the keys there). ok:false → the error on stderr and the
 * command's non-zero exit code; a path under `error.` still prints that value.
 * `meta.warnings` go to stderr either way.
 */
export function selectFromEnvelope(envelope: CommandEnvelope, path: string, exitCode: number): Selection {
  const err: string[] = [];
  const warnings = Array.isArray(envelope.meta?.warnings) ? (envelope.meta.warnings as unknown[]) : [];
  for (const w of warnings) err.push(`warning: ${String(w)}`);
  const segments = parseSelectPath(path) ?? [];
  const failCode = exitCode !== 0 ? exitCode : 1;

  if (!envelope.ok) {
    const e = envelope.error;
    if (segments[0] && "key" in segments[0] && segments[0].key === "error") {
      const r = walk(envelope, segments);
      if (r.found) return { out: formatSelected(r.value), err, exitCode: failCode };
    }
    err.push(`error: ${e?.code ?? "CLI_ERROR"}: ${e?.message ?? "command failed"}`);
    if (e?.details !== undefined) err.push(`details: ${JSON.stringify(e.details)}`);
    return { out: null, err, exitCode: failCode };
  }

  const r = walk(envelope, segments);
  if (!r.found) {
    const shown = r.keys.slice(0, 30).join(", ");
    err.push(
      `error: SELECT_PATH_NOT_FOUND: no value at '${path}' (stopped at ${r.at}` +
        (r.keys.length ? `; keys there: ${shown}${r.keys.length > 30 ? ", …" : ""}` : "; not an object or array") +
        ").",
    );
    return { out: null, err, exitCode: 1 };
  }
  return { out: formatSelected(r.value), err, exitCode };
}
