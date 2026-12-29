import { apiFetch, CliError, type CommandModule, type CommandResult, defineArgs, failWithData, ok, printErr, redactSecrets, redactString } from "@belzabar/core";
import { AD_YES_FLAG } from "../../lib/args/common";
import { requireConfirmation } from "../../lib/args/confirm";
import { repeatStats, type RepeatFailure, type RepeatStats } from "../../lib/repeat";
import { executionError } from "../../lib/exec-error";
import { readStream } from "../../lib/stream-parser";
import { fetchLiveMethod } from "../../lib/view-fetch";
import { AD_LONG_OP_TIMEOUT_MS } from "../../lib/api/v1";
import { resolveMethodUuid } from "@belzabar/core/platform";
import { calleeDrafts, ranVersionOf, runWarnings, unpublishedDraftOf, type RanVersion } from "../../lib/run-context";
import { applyInputPairs, splitLocalFiles } from "../../lib/input-collector";
import type { HydratedMethod, MethodState } from "../../lib/types/common";

interface RunMethodArgs {
  publishedId: string;
  payloadArg?: string;
  /** --input k=v pairs, applied on top of the payload (a FILE input takes @path). */
  inputPairs: string[];
  raw: boolean;
  stream: boolean;
  repeat: number;
  yes: boolean;
}

interface RunMethodData {
  publishedId: string;
  /** State of the uuid passed. null if it could not be read. */
  inputState: MethodState | null;
  /**
   * When a DRAFT uuid was passed: its published copy (null: never published).
   * The execute endpoint runs the uuid's OWN saved body, so a draft uuid runs
   * the draft (unpublished changes included), not this copy (verified live).
   */
  publishedUuid?: string | null;
  /** The copy that ran (the uuid's own body): `PUBLISHED v47`; null if it could not be read. */
  ranVersion: RanVersion | null;
  path: string;
  payloadType: string;
  /** "multipart" when a FILE input was given as a local file (uploaded as a file part); else "json". */
  bodyFormat: "json" | "multipart";
  response: unknown;
  responseFormat: "json" | "text" | "stream";
  /** Progressive chunks — present only when responseFormat === "stream". */
  streamChunks?: string[];
  /** Final envelope of a streaming response — present only when streaming. */
  finalResponse?: unknown;
  /** --repeat N: every run's times (response is the first run's). serverMs: executionStatus.totalExecutionTime. failures: the later runs that failed. */
  repeat?: { runs: number; completed: number; failed: number; failures: RepeatFailure[]; serverMs: RepeatStats | null; wallMs: RepeatStats };
  raw?: {
    payload: unknown;
  };
}

/** A response's `executionStatus.totalExecutionTime` in ms, when it has one. */
function serverMs(json: unknown): number | null {
  const t = (json as { executionStatus?: { totalExecutionTime?: { time?: unknown; unit?: unknown } } } | null)?.executionStatus?.totalExecutionTime;
  if (!t || typeof t.time !== "number") return null;
  return t.unit === "seconds" ? t.time * 1000 : t.unit === "nanoseconds" ? t.time / 1e6 : t.time;
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
};

async function resolvePayload(payloadArg?: string): Promise<unknown> {
  if (!payloadArg) {
    return {};
  }

  // Inline JSON is never a file name: a long one would fail the file lookup (ENAMETOOLONG).
  const trimmed = payloadArg.trimStart();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.parse(payloadArg);
    } catch (err) {
      throw new CliError(`Payload argument starts with ${trimmed[0]} but is not valid JSON: ${(err as Error).message}`, { code: "INVALID_PAYLOAD" });
    }
  }

  const file = Bun.file(payloadArg);
  if (await file.exists()) {
    try {
      return await file.json();
    } catch (err) {
      throw new CliError(`Payload file ${payloadArg} is not valid JSON: ${(err as Error).message}`, { code: "INVALID_PAYLOAD", details: { path: payloadArg } });
    }
  }

  try {
    return JSON.parse(payloadArg);
  } catch {
    throw new CliError("Payload argument is neither a valid file path nor valid JSON string.", {
      code: "INVALID_PAYLOAD",
    });
  }
}

/**
 * Same redaction as `ad test`: credentials in the output (a file link's live
 * `?token=…`, echoed auth headers, JWTs) become [REDACTED], so a saved
 * baseline never holds a working login. Only header keys are blanked: a
 * method's own `token` / `password` output fields are data.
 */
function redact<T>(value: T): T {
  return redactSecrets(value, { keys: "headers" });
}

const isObjPayload = (p: unknown): p is Record<string, unknown> => !!p && typeof p === "object" && !Array.isArray(p);

/**
 * The execute route's upload body, as an app page sends it (live): one multipart field per
 * input, each local file as a file part named by its input; other values as text (JSON text for
 * a non-string), a null input left out.
 */
export function uploadForm(files: Array<[string, { part(): File }]>, rest: Record<string, unknown>): FormData {
  const form = new FormData();
  for (const [k, v] of Object.entries(rest)) {
    if (v === null || v === undefined) continue;
    form.append(k, typeof v === "string" ? v : JSON.stringify(v));
  }
  for (const [k, f] of files) form.append(k, f.part());
  return form;
}

export const args = defineArgs({
  command: "wi-impl ad run",
  positionals: [
    { name: "published-id", required: true, missingCode: "MISSING_PUBLISHED_ID", missingMessage: "Missing Published ID." },
    { name: "payload" },
  ],
  flags: {
    ...AD_YES_FLAG,
    raw: { type: "boolean" },
    stream: { type: "boolean" },
    repeat: { type: "number", integer: true, min: 1, max: 100, default: 1 },
    input: { type: "string", repeatable: true },
  },
  exclusive: [["stream", "repeat"]],
});

const command: CommandModule<RunMethodArgs, RunMethodData> = {
  // Executes a live method with real side effects: explicit --env required.
  writes: true,
  parseArgs(argv) {
    const { positionals, flags } = args.parse(argv);
    return {
      publishedId: positionals.publishedId,
      payloadArg: positionals.payload,
      inputPairs: flags.input,
      raw: flags.raw,
      stream: flags.stream,
      repeat: flags.repeat,
      yes: flags.yes,
    };
  },
  async execute({ publishedId: idArg, payloadArg, inputPairs, raw, stream, repeat, yes }, context) {
    const publishedId = await resolveMethodUuid(idArg);
    let payload = await resolvePayload(payloadArg);

    // A DRAFT uuid executes the draft's own saved body (unpublished changes
    // included), not the published copy: say so, and name the published copy.
    let inputState: MethodState | null = null;
    let publishedUuid: string | null | undefined;
    let ranVersion: RanVersion | null = null;
    let method: HydratedMethod | null = null;
    try {
      const m = await fetchLiveMethod(publishedId);
      method = m;
      inputState = m.state;
      ranVersion = ranVersionOf(m);
      // a published uuid whose draft moved on, and callees whose drafts do not run here
      const [own, callees] = await Promise.all([unpublishedDraftOf(m), calleeDrafts(m)]);
      for (const w of runWarnings(m, own, callees)) context.warn(w);
      if (m.state === "DRAFT") {
        publishedUuid = (m.referenceId ?? "").trim() || null;
        context.warn(
          publishedUuid
            ? `${publishedId} is a DRAFT: this runs the draft's saved body (unpublished changes included), not the published copy ${publishedUuid}. Pass ${publishedUuid} to run what is published.`
            : `${publishedId} is a DRAFT that was never published: this runs the draft's saved body.`,
        );
      }
    } catch (e) {
      if (e instanceof CliError && e.code === "METHOD_NOT_FOUND") throw e;
      // state unknown — execute anyway (reported as inputState:null)
    }
    if (inputPairs.length > 0) {
      if (!method) throw new CliError(`--input needs the method's inputs, and ${publishedId} could not be read.`, { code: "METHOD_UNREADABLE" });
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        throw new CliError("--input applies on top of a JSON object payload; this payload is not an object.", { code: "INVALID_PAYLOAD" });
      }
      payload = applyInputPairs(method.inputs, payload as Record<string, unknown>, inputPairs);
    } else if (!payloadArg) {
      context.warn("No payload provided. Using empty object '{}'.");
    }
    const upload = isObjPayload(payload) ? splitLocalFiles(payload) : null;
    const multipart = !!upload && upload.files.length > 0;
    if (multipart) {
      context.warn(
        `${upload!.files.map(([k]) => k).join(", ")} is uploaded as a file, so the request is multipart (as an app page sends an upload): ` +
          "every other input reaches the method as text (a JSON list or object as its JSON text, true as 'true').",
      );
    }

    if (repeat > 1) {
      await requireConfirmation({
        yes,
        outputMode: context.outputMode,
        action: `execute the method ${repeat} times (--repeat), with real side effects every time`,
        details: [["Method", `${publishedId}${ranVersion ? ` (${ranVersion.label})` : ""}`]],
      });
    }

    const path = `/rest/api/automation/chain/execute/${publishedId}?encrypted=true`;
    const execute = async () => {
      const res = await apiFetch(path, {
        method: "POST",
        authMode: "Raw",
        ...(stream ? { headers: { Accept: "application/stream+json" } } : {}),
        body: multipart ? uploadForm(upload!.files, upload!.rest) : JSON.stringify(payload),
        // Long-running methods. For a stream the limit is an idle deadline between lines: it
        // stays open as long as the method runs and keeps writing, but a dead one cannot hang.
        timeoutMs: AD_LONG_OP_TIMEOUT_MS,
      });
      // error.message carries the method's own message and failing step; details.body is the
      // decoded (redacted) body, or, when long, details.bodyFile holds it whole.
      if (!res.ok) throw await executionError(res, { code: "EXECUTION_FAILED", label: "Execution failed", path, tag: "ad-run" });
      return res;
    };
    const started = Date.now();
    const response = await execute();

    const payloadType = Array.isArray(payload) ? "array" : typeof payload;
    // Streaming is strictly opt-in: without --stream the response is always
    // handled by the buffered JSON/text path, exactly as before this flag existed.
    const contentType = response.headers.get("content-type") ?? "";
    const isStream = stream && contentType.includes("stream+json");

    if (isStream) {
      const result = await readStream(response, (line) => {
        if (context.outputMode === "human") {
          process.stderr.write(`  ⟩ ${redactString(line)}\n`);
        }
      });
      const final = redact(result.final);
      const data: RunMethodData = {
        publishedId,
        inputState,
        ...(publishedUuid !== undefined ? { publishedUuid } : {}),
        ranVersion,
        path,
        payloadType,
        bodyFormat: multipart ? "multipart" : "json",
        response: final,
        responseFormat: "stream",
        streamChunks: result.chunks.map(redactString),
        finalResponse: final,
      };
      if (raw) data.raw = { payload };
      return ok(data);
    }

    const text = await response.text();
    let timing: RunMethodData["repeat"];
    if (repeat > 1) {
      const wall = [Date.now() - started];
      const failures: RepeatFailure[] = [];
      const server = [serverMs(parseJson(text))];
      for (let i = 1; i < repeat; i++) {
        const t0 = Date.now();
        let again: string;
        try {
          again = await (await execute()).text();
        } catch (err) {
          // the runs so far are kept; anything but the method's own failure (login, network) stops the rest
          if (!(err instanceof CliError)) throw err;
          failures.push({ run: i + 1, code: err.code, message: err.message, details: err.details });
          printErr(`run ${i + 1}/${repeat}: FAILED (${err.message}), wall ${Date.now() - t0}ms`);
          if (err.code !== "EXECUTION_FAILED") break;
          continue;
        }
        wall.push(Date.now() - t0);
        server.push(serverMs(parseJson(again)));
        printErr(`run ${i + 1}/${repeat}: server ${server.at(-1) != null ? `${Math.round(server.at(-1)!)}ms` : "-"}, wall ${wall.at(-1)}ms`);
      }
      const known = server.filter((x): x is number => x != null);
      timing = { runs: repeat, completed: wall.length, failed: failures.length, failures, serverMs: known.length ? repeatStats(known) : null, wallMs: repeatStats(wall) };
    }
    // a later run that failed fails the command (the first run's failure threw already)
    const done = (data: RunMethodData): CommandResult<RunMethodData> => {
      if (timing) data.repeat = timing;
      if (raw) data.raw = { payload };
      if (!timing || timing.failed === 0) return ok(data);
      const last = timing.failures.at(-1)!;
      const notRun = last.code === "EXECUTION_FAILED" ? 0 : repeat - last.run;
      return failWithData(
        last.code,
        `${timing.failed} of ${repeat} runs failed: ${timing.failures.map((f) => `run ${f.run}: ${f.message}`).join(" | ")}${notRun > 0 ? `; stopped there, ${notRun} not run` : ""}`,
        data,
        { details: { runs: timing.failures } },
      );
    };
    try {
      const json = JSON.parse(text);
      const data: RunMethodData = {
        publishedId,
        inputState,
        ...(publishedUuid !== undefined ? { publishedUuid } : {}),
        ranVersion,
        path,
        payloadType,
        bodyFormat: multipart ? "multipart" : "json",
        response: redact(json),
        responseFormat: "json",
      };
      return done(data);
    } catch {
      const data: RunMethodData = {
        publishedId,
        inputState,
        ...(publishedUuid !== undefined ? { publishedUuid } : {}),
        ranVersion,
        path,
        payloadType,
        bodyFormat: multipart ? "multipart" : "json",
        response: redactString(text),
        responseFormat: "text",
      };
      return done(data);
    }
  },
  presentHuman(envelope, ui) {
    const data = envelope.data as RunMethodData | null;
    if (!data) return;
    ui.success(`Method executed: ${data.publishedId}${data.ranVersion ? ` (${data.ranVersion.label})` : ""}`);
    ui.table(
      ["Property", "Value"],
      [
        ["Path", data.path],
        ["Payload Type", data.payloadType],
        ["Response Format", data.responseFormat],
      ]
    );
    if (data.responseFormat === "stream" && data.streamChunks && data.streamChunks.length > 0) {
      ui.section(`Stream Chunks (${data.streamChunks.length})`);
      for (const chunk of data.streamChunks) ui.text(chunk);
    }
    if (data.repeat) {
      const r = data.repeat;
      const line = (x: RepeatStats | null) => (x ? `min ${Math.round(x.min)}ms, median ${Math.round(x.median)}ms, max ${Math.round(x.max)}ms` : "-");
      ui.section(`Repeat (${r.runs} runs)`);
      for (const f of r.failures) ui.error(`Run ${f.run}: ${f.message}`);
      ui.text(`Server time: ${line(r.serverMs)}`);
      ui.text(`Wall time:   ${line(r.wallMs)}`);
    }
    ui.section(data.responseFormat === "stream" ? "Final Response" : "Execution Result");
    ui.object(data.response);
    if (data.raw) {
      ui.section("Raw Data");
      ui.object(data.raw);
    }
  },
};

export default command;
