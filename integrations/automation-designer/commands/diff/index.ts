import { CliError, Config, defineArgs, ok, type CommandModule, type CommandResult } from "@belzabar/core";
import { spawn as nodeSpawn } from "node:child_process";
import { writeFile, mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  adApi,
  type MethodVersionSummary,
} from "../../lib/api/index";
import { diffPaths, logicOfDiffView, methodDiffView, parseVersionBody, stepBodyText, stepLogicView } from "../../lib/fingerprint";
import { lineDiff } from "../../lib/text-diff";
import { getVersionOf } from "../../lib/history";
import { fetchViewMethod } from "../../lib/view-fetch";
import { resolveMethodRef, resolveMethodUuid } from "@belzabar/core/platform";
import { traceEnvFamily } from "../../lib/trace";
import type { HydratedMethod, ParsedStep } from "../../lib/types/common";
import {
  loadOrBuildMethodFinderIndex,
  type MethodFinderMethod,
} from "../../lib/method-finder";

type Mode = "history" | "cross-env" | "step";

interface DiffArgs {
  mode: Mode;
  uuid?: string;
  /** Step mode: the second method (default: the same one). */
  other?: string;
  /** Step mode (`--step <nA>[:<nB>]`): the step of each side, by order index. */
  step?: { left: number; right: number };
  from?: number;
  to?: number;
  fromEnv?: string;
  toEnv?: string;
  clean: boolean;
  /** --editor as given; null = the default (zed in human mode, none in --llm). */
  editor: string | null;
  noEditor: boolean;
}

interface DiffSide {
  label: string;
  path: string;
}

interface DiffData {
  mode: Mode;
  uuid: string;
  left: DiffSide;
  right: DiffSide;
  /**
   * The editor that was launched; null with --no-editor, in --llm without
   * --editor, or when the editor could not be started (a warning says why).
   * Both sides are always written to disk.
   */
  editor: string | null;
  /** true: the files hold the semantic diff view; false (--raw): the full parsed method. */
  cleaned: boolean;
  /** Whether the two sides differ in the semantic view (decoded code/SQL/SpEL, contract, descriptions). */
  changed: boolean;
  /** Whether they differ in more than descriptions and the deprecation flag (what `ad state` compares). */
  logicChanged: boolean;
  /** changed without logicChanged: says so. */
  note?: string;
  /** JSON paths (in the semantic view) that differ, capped at 200. */
  differences: string[];
  /** Step mode: the two steps compared and their body text diff. */
  step?: StepDiff;
}

interface StepSide {
  uuid: string;
  name: string;
  state: string;
  step: number;
  kind: string;
  description: string;
}

interface StepDiff {
  left: StepSide;
  right: StepSide;
  /** The two body texts (SQL, code, SpEL expression) are identical; for two steps without one (a call), the steps are. */
  sameBody: boolean;
  /** Unified-diff hunks from the left body to the right ([] when equal or no body). */
  textDiff: string[];
}

export const args = defineArgs({
  command: "wi-impl ad diff",
  positionals: [{ name: "uuid" }, { name: "other" }],
  flags: {
    step: { type: "string" },
    "cross-env": { type: "boolean" },
    from: { type: "number", integer: true, min: 1 },
    to: { type: "number", integer: true, min: 1 },
    "from-env": { type: "string" },
    "to-env": { type: "string" },
    clean: { type: "boolean" },
    raw: { type: "boolean" },
    "no-editor": { type: "boolean" },
    editor: { type: "string" },
  },
});

const command: CommandModule<DiffArgs, DiffData> = {
  parseArgs(argv) {
    const { positionals, flags } = args.parse(argv);
    const step = flags.step !== undefined ? parseStepPair(flags.step) : undefined;
    if (step && (flags.crossEnv || flags.fromEnv || flags.toEnv || flags.from != null || flags.to != null)) {
      throw new CliError("--step compares a step of two methods on the current env; it does not take --from/--to or --cross-env/--from-env/--to-env.", {
        code: "INVALID_ARGS",
      });
    }
    if (positionals.other && !step) {
      throw new CliError("Two uuids compare one step of each: pass --step <nA>[:<nB>].", { code: "MISSING_STEP" });
    }
    const mode: Mode = step ? "step" : flags.crossEnv || flags.fromEnv || flags.toEnv ? "cross-env" : "history";
    return {
      mode,
      uuid: positionals.uuid,
      ...(step ? { step, ...(positionals.other ? { other: positionals.other } : {}) } : {}),
      from: flags.from,
      to: flags.to,
      fromEnv: flags.fromEnv,
      toEnv: flags.toEnv,
      clean: !flags.raw, // --raw overrides --clean
      editor: flags.editor ?? null,
      noEditor: flags.noEditor,
    };
  },

  async execute(args, context) {
    if (args.mode === "step") {
      if (!args.uuid) throw new CliError("--step needs the method uuid(s): wi-impl ad diff <uuidA> [<uuidB>] --step <nA>[:<nB>].", { code: "MISSING_UUID" });
      return executeStepDiff({ ...args, uuid: await resolveMethodUuid(args.uuid), step: args.step! }, context);
    }
    if (context.outputMode === "llm") {
      if (!args.uuid) {
        throw new CliError("UUID is required in --llm mode.", { code: "MISSING_UUID" });
      }
      if (args.mode === "history" && (args.from == null || args.to == null)) {
        throw new CliError(
          "--from and --to are required in --llm mode.",
          { code: "MISSING_VERSION" },
        );
      }
      if (args.mode === "cross-env" && (!args.fromEnv || !args.toEnv)) {
        throw new CliError(
          "--from-env and --to-env are required in --llm mode.",
          { code: "MISSING_ENV" },
        );
      }
    }

    const uuid = args.uuid ? resolveMethodRef(args.uuid) : await pickMethodInteractive(context);
    if (!uuid) {
      throw new CliError("No method selected.", { code: "NO_UUID_SELECTED" });
    }

    if (args.mode === "cross-env") {
      return executeCrossEnvDiff({ ...args, uuid }, context);
    }
    return executeHistoryDiff({ ...args, uuid: await resolveMethodUuid(uuid) }, context);
  },

  presentHuman(envelope, ui) {
    if (!envelope.ok) return;
    const data = envelope.data as DiffData;
    if (data.step) {
      const side = (s: StepSide) => `${s.name} (${s.state}) step ${s.step} [${s.kind}] ${s.description}`.trim();
      ui.table(
        ["Side", "Step", "File"],
        [
          ["left", side(data.step.left), data.left.path],
          ["right", side(data.step.right), data.right.path],
        ],
      );
      if (!data.changed) ui.success("The two steps' logic is identical.");
      else {
        ui.warn(data.step.sameBody ? "Same body text; other step settings differ:" : `${data.differences.length} difference(s) in the step's logic view:`);
        for (const p of data.differences.slice(0, 30)) ui.text(`  ${p}`);
        if (data.step.textDiff.length > 0) ui.text(data.step.textDiff.join("\n"));
      }
      return;
    }
    ui.success(
      data.editor
        ? `Opened ${data.editor} --diff for ${data.uuid.slice(0, 8)}…`
        : `Wrote both sides for ${data.uuid.slice(0, 8)}… (no editor opened)`,
    );
    ui.table(
      ["Side", "Label", "File"],
      [
        ["left", data.left.label, data.left.path],
        ["right", data.right.label, data.right.path],
      ],
    );
    if (data.changed) {
      ui.warn(`${data.differences.length} difference(s) in the logic view:`);
      for (const p of data.differences.slice(0, 30)) ui.text(`  ${p}`);
      if (data.note) ui.info(data.note);
    } else {
      ui.success("No logic differences (code, SQL, SpEL, steps and contract are identical).");
    }
    if (data.cleaned) {
      ui.text("Files hold the semantic logic view (decoded code/SQL/SpEL, no env-local ids). Pass --raw for the full parsed method.");
    }
  },
};

// ─── history mode ──────────────────────────────────────────────────────────

async function executeHistoryDiff(
  args: DiffArgs & { uuid: string },
  context: { outputMode: "human" | "llm"; warn(msg: string): void },
): Promise<CommandResult<DiffData>> {
  const current = await adApi.fetchMethod(args.uuid, "v1");
  const category = current.category?.name ?? "";
  const methodName = current.name;

  let { from, to } = args;
  if (from == null || to == null) {
    if (context.outputMode === "llm") {
      throw new CliError(
        "--from and --to are required in --llm mode.",
        { code: "MISSING_VERSION" },
      );
    }
    const versions = await adApi.historyListAll(args.uuid, { includeDraft: true });
    if (versions.length === 0) {
      throw new CliError(`No version history found for ${methodName}.`, {
        code: "NO_VERSIONS",
      });
    }
    const sorted = [...versions].sort((a, b) => b.methodVersion - a.methodVersion);
    if (from == null) from = await pickVersionInteractive(sorted, "FROM version");
    if (to == null) to = await pickVersionInteractive(sorted, "TO version");
    if (from == null || to == null) {
      throw new CliError("Version selection cancelled.", { code: "VERSION_CANCELLED" });
    }
  }

  if (from === to) {
    context.warn(`Both sides resolve to v${from} — the diff will be empty.`);
  }

  // read the versions from the chain the uuid names (draft vs published).
  const [leftFull, rightFull] = await Promise.all([
    getVersionOf(current, category, from),
    getVersionOf(current, category, to),
  ]);

  const leftParsed = parseVersionBody(leftFull);
  const rightParsed = parseVersionBody(rightFull);

  const dir = await mkdtemp(join(tmpdir(), "wi-impl-ad-diff-"));
  const leftPath = join(dir, `${shortUuid(args.uuid)}-v${from}.json`);
  const rightPath = join(dir, `${shortUuid(args.uuid)}-v${to}.json`);

  const cmp = await writeSides(leftParsed, rightParsed, leftPath, rightPath, args.clean);
  const editor = await openEditor(args, context, leftPath, rightPath);

  return ok<DiffData>({
    mode: "history",
    uuid: args.uuid,
    left: { label: `v${from}`, path: leftPath },
    right: { label: `v${to}`, path: rightPath },
    editor,
    cleaned: args.clean,
    ...cmp,
  });
}

// ─── cross-env mode ────────────────────────────────────────────────────────
// fetched IN-PROCESS (each env has its own session; Config.setActiveEnv
// switches, as `trace` does) and compared on the semantic view, so code / SQL
// / SpEL body changes show up and env-local ids / urls do not.

async function executeCrossEnvDiff(
  args: DiffArgs & { uuid: string },
  context: { outputMode: "human" | "llm"; warn(msg: string): void },
): Promise<CommandResult<DiffData>> {
  let { fromEnv, toEnv } = args;

  if (!fromEnv || !toEnv) {
    if (context.outputMode === "llm") {
      throw new CliError(
        "--from-env and --to-env are required in --llm mode.",
        { code: "MISSING_ENV" },
      );
    }
    if (!fromEnv) fromEnv = await pickEnvInteractive("FROM env");
    if (!toEnv) toEnv = await pickEnvInteractive("TO env");
    if (!fromEnv || !toEnv) {
      throw new CliError("Env selection cancelled.", { code: "ENV_CANCELLED" });
    }
  }

  const known = Object.keys(Config.getAllEnvs());
  for (const env of [fromEnv, toEnv]) {
    if (!known.includes(env)) {
      throw new CliError(`Unknown env '${env}'. Available: ${known.join(", ")}`, { code: "INVALID_ENV" });
    }
  }

  if (fromEnv === toEnv) {
    context.warn(`Both sides resolve to ${fromEnv} — the diff will be empty.`);
  }

  // Sequential: the active env is process-global.
  const left = await fetchOnEnv(args.uuid, fromEnv, context.warn);
  const right = await fetchOnEnv(args.uuid, toEnv, context.warn);

  const dir = await mkdtemp(join(tmpdir(), "wi-impl-ad-diff-"));
  const leftPath = join(dir, `${shortUuid(args.uuid)}-${fromEnv}.json`);
  const rightPath = join(dir, `${shortUuid(args.uuid)}-${toEnv}.json`);

  const cmp = await writeSides(left, right, leftPath, rightPath, args.clean);
  const editor = await openEditor(args, context, leftPath, rightPath);

  return ok<DiffData>({
    mode: "cross-env",
    uuid: args.uuid,
    left: { label: fromEnv, path: leftPath },
    right: { label: toEnv, path: rightPath },
    editor,
    cleaned: args.clean,
    ...cmp,
  });
}

/**
 * Fetch + parse the method on `env` in-process, restoring the active env afterwards.
 * Reads V2 (fresh), as `ad state` does: a V1 jsonDefinition can keep step input
 * mappings whose callee input no longer resolves on that env (a migrated body
 * naming the source env's callee-input uuids). The server drops them from V2 and
 * from runs, but the V1 parse still lists them, so a step that passes one input
 * compared equal to one that passes three. V1 only when V2 refuses the body.
 */
export async function fetchOnEnv(uuid: string, env: string, warn: (m: string) => void = () => {}): Promise<HydratedMethod> {
  const restoreEnv = Config.captureActiveEnv();
  try {
    Config.setActiveEnv(env);
    return await fetchViewMethod(await resolveMethodUuid(uuid), (m) => warn(`${env}: ${m}`));
  } catch (e) {
    if (e instanceof CliError) {
      throw new CliError(`${env}: ${e.message}`, { code: e.code, details: { env, ...(e.details as object) } });
    }
    throw e;
  } finally {
    restoreEnv();
  }
}

const NOT_LOGIC = "Only descriptions, the summary or the deprecation flag differ: the logic is the same (`ad state` counts this as in sync).";

/** Write both sides (semantic view, or the full parsed method with --raw) and compare the semantic views. */
async function writeSides(
  left: HydratedMethod,
  right: HydratedMethod,
  leftPath: string,
  rightPath: string,
  clean: boolean,
): Promise<Pick<DiffData, "changed" | "logicChanged" | "note" | "differences">> {
  const lv = methodDiffView(left);
  const rv = methodDiffView(right);
  await Promise.all([
    writeFile(leftPath, JSON.stringify(clean ? lv : left, null, 2)),
    writeFile(rightPath, JSON.stringify(clean ? rv : right, null, 2)),
  ]);
  const differences = diffPaths(lv, rv);
  const changed = differences.length > 0;
  const logicChanged = changed && diffPaths(logicOfDiffView(lv), logicOfDiffView(rv), 1).length > 0;
  return { changed, logicChanged, ...(changed && !logicChanged ? { note: NOT_LOGIC } : {}), differences };
}

// ─── step mode ─────────────────────────────────────────────────────────────
// one step of each of two methods (or two steps of one method) on the current
// env, read fresh on V2 as cross-env mode does: the decoded SQL / code / SpEL
// as a line diff, plus the step's other logic (call, mappings, outputs,
// conditions) on the semantic view.

/** `--step 3` (both sides) or `--step 3:4`. */
function parseStepPair(text: string): { left: number; right: number } {
  const m = /^\s*(\d+)\s*(?::\s*(\d+)\s*)?$/.exec(text);
  const left = m ? Number(m[1]) : 0;
  const right = m?.[2] !== undefined ? Number(m[2]) : left;
  if (left < 1 || right < 1) {
    throw new CliError(`--step '${text}' is not <n> or <nA>:<nB> (step numbers from 1, as in ad show).`, { code: "INVALID_STEP" });
  }
  return { left, right };
}

function stepOf(m: HydratedMethod, n: number): ParsedStep {
  const steps = [...m.parsedSteps].sort((a, b) => a.orderIndex - b.orderIndex);
  const s = steps.find((x) => x.orderIndex === n);
  if (!s) {
    throw new CliError(`${m.name} has no step ${n} (it has ${steps.length}).`, {
      code: "STEP_NOT_FOUND",
      details: { uuid: m.uuid, step: n, stepCount: steps.length },
    });
  }
  return s;
}

const BODY_EXT: Record<string, string> = { SQL: "sql", CUSTOM_CODE: "js", SPEL_ECHO: "txt" };

async function executeStepDiff(
  args: DiffArgs & { uuid: string; step: { left: number; right: number } },
  context: { outputMode: "human" | "llm"; warn(msg: string): void },
): Promise<CommandResult<DiffData>> {
  const otherUuid = args.other ? await resolveMethodUuid(args.other) : args.uuid;
  if (otherUuid === args.uuid && args.step.left === args.step.right) {
    context.warn(`Both sides are step ${args.step.left} of the same method — the diff will be empty.`);
  }
  const [a, b] = await Promise.all([fetchViewMethod(args.uuid, context.warn), otherUuid === args.uuid ? null : fetchViewMethod(otherUuid, context.warn)]);
  const methodB = b ?? a;
  const sa = stepOf(a, args.step.left);
  const sb = stepOf(methodB, args.step.right);
  const side = (m: HydratedMethod, s: ParsedStep, n: number): StepSide => ({
    uuid: m.uuid,
    name: m.name,
    state: m.state,
    step: n,
    kind: s.kind,
    description: s.description ?? "",
  });

  const bodyA = stepBodyText(sa);
  const bodyB = stepBodyText(sb);
  const viewA = stepLogicView(sa);
  const viewB = stepLogicView(sb);
  const differences = diffPaths(viewA, viewB);
  const textDiff = bodyA !== null && bodyB !== null ? lineDiff(bodyA, bodyB) : [];

  // the files hold the body text when both steps have one (for the editor), else the logic view.
  const dir = await mkdtemp(join(tmpdir(), "wi-impl-ad-diff-"));
  const asText = bodyA !== null && bodyB !== null && args.clean;
  const file = (m: HydratedMethod, s: ParsedStep, n: number, tag: string) =>
    join(dir, `${tag}-${shortUuid(m.uuid)}-step${n}.${asText ? BODY_EXT[s.kind] ?? "txt" : "json"}`);
  const leftPath = file(a, sa, args.step.left, "left");
  const rightPath = file(methodB, sb, args.step.right, "right");
  const content = (s: ParsedStep, view: Record<string, unknown>, body: string | null) =>
    asText ? body! : JSON.stringify(args.clean ? view : s.raw ?? s, null, 2);
  await Promise.all([writeFile(leftPath, content(sa, viewA, bodyA)), writeFile(rightPath, content(sb, viewB, bodyB))]);
  const editor = await openEditor(args, context, leftPath, rightPath);

  return ok<DiffData>({
    mode: "step",
    uuid: args.uuid,
    left: { label: `${a.name} step ${args.step.left}`, path: leftPath },
    right: { label: `${methodB.name} step ${args.step.right}`, path: rightPath },
    editor,
    cleaned: args.clean,
    changed: differences.length > 0,
    logicChanged: differences.length > 0, // the step view has no description
    differences,
    step: {
      left: side(a, sa, args.step.left),
      right: side(methodB, sb, args.step.right),
      sameBody: bodyA === null && bodyB === null ? differences.length === 0 : bodyA === bodyB,
      textDiff,
    },
  });
}

// ─── interactive pickers ───────────────────────────────────────────────────

async function pickMethodInteractive(
  context: { warn(msg: string): void },
): Promise<string | undefined> {
  const { index, source } = await loadOrBuildMethodFinderIndex({ refresh: false });
  if (source === "cache") {
    context.warn("Using cached method index. Run `wi-impl ad find --refresh` to rebuild.");
  }
  if (index.methods.length === 0) {
    throw new CliError("Method index is empty.", { code: "NO_METHODS" });
  }

  const sorted: MethodFinderMethod[] = [...index.methods].sort((a, b) =>
    a.methodName.localeCompare(b.methodName) || a.uuid.localeCompare(b.uuid),
  );
  const rows = sorted.map((m) =>
    [
      m.methodName,
      m.aliasName || "-",
      m.state,
      m.categoryName,
      m.uuid,
    ].join("\t"),
  );

  const line = await runFzf(rows, { prompt: "Method> ", withNth: "1,2,3,4" });
  if (!line) return undefined;
  const parts = line.split("\t");
  return parts[4]?.trim() || undefined;
}

async function pickVersionInteractive(
  versions: MethodVersionSummary[],
  promptLabel: string,
): Promise<number | undefined> {
  const rows = versions.map((v) =>
    [
      `v${v.methodVersion}`,
      v.addedWhen || "?",
      v.isPublished ? "PUBLISHED" : "draft",
      `by ${v.addedBy}`,
      v.methodVersionID,
    ].join("\t"),
  );
  const line = await runFzf(rows, { prompt: `${promptLabel}> `, withNth: "1,2,3,4" });
  if (!line) return undefined;
  const parts = line.split("\t");
  const versionToken = parts[0]?.trim().replace(/^v/, "");
  const num = versionToken ? parseInt(versionToken, 10) : NaN;
  return Number.isFinite(num) ? num : undefined;
}

async function pickEnvInteractive(promptLabel: string): Promise<string | undefined> {
  // The active env's project family (`acme-*` for `acme-dev` …), from the config.
  const line = await runFzf(traceEnvFamily(Config.activeEnv.name), { prompt: `${promptLabel}> ` });
  return line || undefined;
}

interface FzfOpts {
  prompt: string;
  withNth?: string;
}

function runFzf(rows: string[], opts: FzfOpts): Promise<string | undefined> {
  if (rows.length === 0) return Promise.resolve(undefined);

  const fzfArgs = [
    "--delimiter",
    "\t",
    "--prompt",
    opts.prompt,
    "--height",
    "85%",
    "--layout",
    "reverse",
    "--border",
    "--cycle",
  ];
  if (opts.withNth) fzfArgs.push("--with-nth", opts.withNth);

  return new Promise((resolve, reject) => {
    const child = nodeSpawn("fzf", fzfArgs, { stdio: ["pipe", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let missing = false;

    child.on("error", (err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") {
        missing = true;
      } else {
        reject(err);
      }
    });
    child.stdout.on("data", (c: Buffer) => {
      stdout += c.toString("utf8");
    });
    child.stderr.on("data", (c: Buffer) => {
      stderr += c.toString("utf8");
    });
    child.on("close", (code) => {
      if (missing) {
        reject(
          new CliError(
            "fzf is not installed. Install fzf, or pass UUID/--from/--to/--from-env/--to-env explicitly.",
            { code: "FZF_NOT_INSTALLED" },
          ),
        );
        return;
      }
      if (code === 130 || code === 1) {
        resolve(undefined);
        return;
      }
      if (code !== 0) {
        reject(
          new CliError(`fzf failed${stderr ? `: ${stderr.trim()}` : "."}`, {
            code: "FZF_FAILED",
          }),
        );
        return;
      }
      resolve(stdout.trim() || undefined);
    });
    child.stdin.write(rows.join("\n"));
    child.stdin.end();
  });
}

// ─── helpers ───────────────────────────────────────────────────────────────

/**
 * Launch the diff editor: never by default in --llm mode (an agent
 * run must not pop a window on the developer's desktop), and a missing
 * binary is a warning plus `editor: null`, not a crash or a false "Opened".
 */
async function openEditor(
  args: Pick<DiffArgs, "editor" | "noEditor">,
  context: { outputMode: "human" | "llm"; warn(msg: string): void },
  left: string,
  right: string,
): Promise<string | null> {
  if (args.noEditor) return null;
  const editor = args.editor ?? (context.outputMode === "llm" ? null : "zed");
  if (!editor) return null;
  const error = await spawnEditor(editor, left, right);
  if (error) {
    context.warn(`Could not start editor '${editor}' (${error}); both sides are on disk.`);
    return null;
  }
  return editor;
}

/** Resolves null once the editor process started, else the error message. */
export function spawnEditor(editor: string, left: string, right: string): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      const child = nodeSpawn(editor, ["--diff", left, right], { detached: true, stdio: "ignore" });
      child.once("error", (e) => resolve(e.message));
      child.once("spawn", () => {
        child.unref();
        resolve(null);
      });
    } catch (e) {
      resolve((e as Error).message);
    }
  });
}

function shortUuid(uuid: string): string {
  return uuid.slice(0, 8);
}

export default command;
