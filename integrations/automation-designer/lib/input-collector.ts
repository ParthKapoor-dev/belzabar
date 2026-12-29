import { readFileSync, statSync } from "fs";
import { readFile } from "fs/promises";
import { basename } from "path";
import { prompts, getOutputMode, CliError, levenshtein } from "@belzabar/core";
import type { MethodField } from "./types/common";

/**
 * Collect test-input values for a method. Works off the unified MethodField
 * shape (both V1 and V2 parsers produce this). `field.code` is the identifier;
 * `field.type` drives the prompt widget.
 */
/** `--input <fieldCode>=<value>` → [fieldCode, raw value]. */
export function splitInputPair(s: string): [string, string] {
  const i = s.indexOf("=");
  if (i <= 0) throw new CliError(`Invalid --input '${s}': use --input <fieldCode>=<value>.`, { code: "INVALID_INPUT" });
  return [s.slice(0, i).trim(), s.slice(i + 1)];
}

/**
 * String inputs keep the typed text; other types parse as JSON when they can
 * (`--input count=5` → 5, `--input zip=02134` stays "02134").
 */
export function coerceInputValue(raw: string, type: string | undefined): unknown {
  const t = (type ?? "").toUpperCase();
  if (t === "STRING" || t === "TEXT" || t === "") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

/**
 * `--inputs <file|json>` (same convention as `ad run`'s payload): an existing
 * file is read, otherwise the argument must be an inline JSON object.
 */
async function readInputsArg(arg: string): Promise<Record<string, unknown>> {
  // Stable codes (not UNHANDLED_EXCEPTION): FILE_NOT_FOUND, INVALID_JSON, INVALID_INPUTS.
  const inline = arg.trimStart().startsWith("{");
  let content: string;
  if (inline) content = arg;
  else {
    try {
      content = await readFile(arg, "utf-8");
    } catch (error) {
      throw new CliError(`Cannot read inputs file ${arg}: ${(error as Error).message} (--inputs takes a file or an inline JSON object).`, {
        code: "FILE_NOT_FOUND",
        details: { path: arg },
      });
    }
  }
  const what = inline ? "--inputs JSON" : `Inputs file ${arg}`;
  let data: unknown;
  try {
    data = JSON.parse(content);
  } catch (error) {
    throw new CliError(`${what} is not valid JSON: ${(error as Error).message}`, { code: "INVALID_JSON", details: inline ? {} : { path: arg } });
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new CliError(`${what} must hold a JSON object {inputKey: value}.`, { code: "INVALID_INPUTS", details: inline ? {} : { path: arg } });
  }
  return data as Record<string, unknown>;
}

/**
 * A local file for a FILE input (`--input <code>=@<path>`). It is uploaded the way the AD
 * screen and app pages upload one: a multipart file part named by the input (live: the method
 * then sees the file's name, MIME type, size and base64 contents). In JSON it shows as
 * `{file, name, size, type}`, never its bytes.
 */
export class LocalFileInput {
  constructor(
    readonly path: string,
    readonly name: string,
    readonly size: number,
  ) {}

  /** The part's MIME type, from the file extension (as a browser sends it). */
  get type(): string {
    return Bun.file(this.path).type;
  }

  /** The multipart file part: the bytes under the file's own name (a Bun.file part would send its whole path as the name). */
  part(): File {
    return new File([readFileSync(this.path)], this.name, { type: this.type });
  }

  toJSON(): Record<string, unknown> {
    return { file: this.path, name: this.name, size: this.size, type: this.type };
  }
}

/** `@path` for a FILE input → the checked local file (FILE_NOT_FOUND when it is not a readable file). */
function localFile(key: string, raw: string): LocalFileInput {
  const path = raw.slice(1);
  let size: number;
  try {
    const st = statSync(path);
    if (!st.isFile()) throw new Error("not a file");
    size = st.size;
  } catch (err) {
    throw new CliError(`--input ${key}=@${path}: cannot read the file (${(err as Error).message}).`, { code: "FILE_NOT_FOUND", details: { key, path } });
  }
  return new LocalFileInput(path, basename(path), size);
}

/**
 * Apply `--input k=v` pairs (typed by the method's input types) on top of `values`. A FILE
 * input given `@path` becomes a {@link LocalFileInput}. An unknown key is INVALID_INPUT.
 */
export function applyInputPairs(inputs: MethodField[], given: Record<string, unknown>, pairs: readonly string[]): Record<string, unknown> {
  const values = { ...given };
  const known = new Map(inputs.map((i) => [i.code, i]));
  for (const p of pairs) {
    const [k, v] = splitInputPair(p);
    if (!known.has(k)) {
      throw new CliError(`--input ${k}: the method has no input '${k}'. Inputs: ${[...known.keys()].join(", ") || "(none)"}.`, {
        code: "INVALID_INPUT",
        details: { key: k, inputs: [...known.keys()] },
      });
    }
    const type = String(known.get(k)!.type ?? "");
    values[k] = type.toUpperCase() === "FILE" && v.startsWith("@") ? localFile(k, v) : coerceInputValue(v, type);
  }
  return values;
}

/**
 * Refuse (INVALID_INPUT) values for inputs the method does not have: dropped without a word, a
 * misspelt name let the run pass with that input unset. `from` names the source.
 */
export function assertKnownInputs(inputs: MethodField[], given: Record<string, unknown>, from: string, details: Record<string, unknown> = {}): void {
  const known = inputs.map((i) => i.code);
  const unknown = Object.keys(given).filter((k) => !known.includes(k));
  if (unknown.length === 0) return;
  const named = unknown.map((k) => {
    const low = k.toLowerCase();
    const near = known.find((c) => c.toLowerCase() === low) ?? known.find((c) => c.length > 2 && levenshtein(low, c.toLowerCase()) <= 2);
    return near ? `'${k}' (did you mean '${near}'?)` : `'${k}'`;
  });
  throw new CliError(`${from}: the method has no input ${named.join(", ")}. Inputs: ${known.join(", ") || "(none)"}.`, {
    code: "INVALID_INPUT",
    details: { ...details, unknown, inputs: known },
  });
}

/** The local files among run values (FILE inputs given `@path`), and the other values. */
export function splitLocalFiles(values: Record<string, unknown>): { files: Array<[string, LocalFileInput]>; rest: Record<string, unknown> } {
  const files: Array<[string, LocalFileInput]> = [];
  const rest: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(values)) {
    if (v instanceof LocalFileInput) files.push([k, v]);
    else rest[k] = v;
  }
  return { files, rest };
}

/**
 * Apply `--input k=v` pairs (typed by the method's input types) on top of `values`, keep only
 * the method's inputs, and fail INVALID_INPUT for one the method does not have or MISSING_INPUT
 * when a required one is absent (`from` names the source in the message).
 */
export function resolveInputValues(
  inputs: MethodField[],
  given: Record<string, unknown>,
  pairs: readonly string[],
  from: string,
  details: Record<string, unknown> = {},
): Record<string, unknown> {
  assertKnownInputs(inputs, given, from, details);
  const values = applyInputPairs(inputs, given, pairs);
  const collected: Record<string, unknown> = {};
  const missing: string[] = [];
  for (const input of inputs) {
    if (values[input.code] !== undefined) collected[input.code] = values[input.code];
    else if (input.required) missing.push(input.code);
  }
  if (missing.length > 0) {
    throw new CliError(`${from} is missing required input(s): ${missing.join(", ")}.`, {
      code: "MISSING_INPUT",
      details: { ...details, missing },
    });
  }
  return collected;
}

export class InputCollector {
  /**
   * `source`: `--inputs <file|json>`; `pairs`: repeatable `--input k=v`, applied
   * on top (typed by the method's input types). With neither, prompts (human
   * mode only).
   */
  static async collect(
    inputs: MethodField[],
    source?: string,
    pairs: readonly string[] = [],
  ): Promise<Record<string, unknown>> {
    const collected: Record<string, unknown> = {};

    if (source || pairs.length > 0) {
      const values: Record<string, unknown> = source ? await readInputsArg(source) : {};
      const from = source ? (source.trimStart().startsWith("{") ? "--inputs" : `Inputs file ${source}`) : "--input";
      return resolveInputValues(inputs, values, pairs, from, source ? { path: source } : {});
    }

    if (getOutputMode() === "llm") {
      throw new CliError(
        "Interactive input collection is not supported with --llm. Provide --input <key>=<value> (repeatable) or --inputs <file|json>.",
        { code: "INTERACTIVE_NOT_SUPPORTED" },
      );
    }

    for (const input of inputs) {
      const label = input.displayName && input.displayName !== input.code
        ? `${input.displayName} (${input.code})`
        : input.code;
      const message = `${label} [${input.type}]${input.required ? " *" : ""}`;

      if (input.type === "BOOLEAN") {
        collected[input.code] = await prompts.confirm({
          message,
          initialValue: false,
        });
        continue;
      }

      const raw = await prompts.text({
        message,
        validate: (val: string) => {
          if (input.required && !val) return "This field is required.";
          if (input.type === "JSON" && val) {
            try {
              JSON.parse(val);
            } catch {
              return "Invalid JSON string.";
            }
          }
          return undefined;
        },
      });

      if (raw) {
        collected[input.code] = input.type === "JSON" ? JSON.parse(raw) : raw;
      } else {
        collected[input.code] = null;
      }
    }

    return collected;
  }
}
