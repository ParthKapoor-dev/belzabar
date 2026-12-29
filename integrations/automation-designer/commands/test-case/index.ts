import { resolve } from "path";
import { CliError, type CommandModule, defineSubcommands, failWithData, isObj, ok, readJsonInput } from "@belzabar/core";
import { adApi } from "../../lib/api/index";
import { AD_YES_FLAG } from "../../lib/args/common";
import { logIntent, requireConfirmation } from "../../lib/args/confirm";
import { fetchLiveMethod } from "../../lib/view-fetch";
import { resolveMethodUuid } from "@belzabar/core/platform";
import { loadTestSuite, type TestSuiteSummary } from "../../lib/test-suite";
import { caseToWire, parseCaseInput, type CaseFile } from "../../lib/test-cases/case-file";
import { assertionFromExpectation, parseExpectation } from "../../lib/test-cases/expect";
import { methodDirFor, readCaseFiles, readMethodMeta, writeMethodDir, type MethodMeta, type WriteResult } from "../../lib/test-cases/files";
import {
  applySync,
  blockingProblems,
  checkCaseContract,
  checkCaseNameLengths,
  checkPersisted,
  coerceInputValue,
  contractError,
  createCase,
  dropUnknownInputs,
  duplicateProblems,
  fetchSuite,
  planSync,
  storedInputsWarning,
  textBracesWarning,
  updateCase,
  verifyError,
  type CaseCheck,
  type ContractProblem,
  type SuiteSnapshot,
  type SyncItem,
  WRITE_ACTIONS,
} from "../../lib/test-cases/suite";
import { runSuiteCases, type SuiteRunSummary } from "../../lib/test-cases/run-suite";
import { failureLine } from "../../lib/test-run";
import { splitInputPair } from "../../lib/input-collector";
import type { HydratedMethod } from "../../lib/types/common";

type Action = "list" | "create" | "update" | "delete" | "bulk" | "run-suite" | "delete-suite" | "export" | "sync";

interface CaseFlags {
  filePath?: string;
  name?: string;
  description?: string;
  /** Unset when not given (keeps parse results minimal). */
  inputs?: string[];
  asserts?: string[];
}

interface TestCaseArgs extends CaseFlags {
  action: Action;
  chainUuid?: string;
  testCaseId?: string;
  testSuiteId?: string;
  dir?: string;
  apply?: boolean;
  prune?: boolean;
  dryRun?: boolean;
  dropUnknownInputs?: boolean;
  wait?: boolean;
  /** run-suite --wait: run only these case names (`--case`, repeatable) / names containing this text (`--match`). */
  caseNames?: string[];
  match?: string;
  yes: boolean;
}

interface WriteData {
  action: "create" | "update" | "bulk";
  chainUuid: string;
  /** create / update: the case written (also in checks[0].id). */
  id?: string | null;
  /** Every written case read back from the suite and compared with what was sent. */
  verified: boolean;
  checks: CaseCheck[];
  warnings: ContractProblem[];
  /** update: a description in --file that differs from the server's; the API keeps the old one. */
  descriptionKept?: { requested: string; current: string };
  response?: unknown;
}

/** `create --dry-run`: the body that would be POSTed (the exact stored SpEL in assertions[].conditionExpression). */
interface CreateDryRunData {
  action: "create";
  dryRun: true;
  chainUuid: string;
  name: string;
  body: Record<string, unknown>;
  warnings: ContractProblem[];
}

interface ExportData {
  action: "export";
  chainUuid: string;
  methodDir: string;
  method: MethodMeta;
  total: number;
  files: WriteResult;
  /** Contract problems of the exported cases (stale inputs, text inputs holding "{}"). */
  warnings: ContractProblem[];
}

/** `export` without --dir: the suite itself, printed as JSON (a backup `bulk --file` takes back). */
interface ExportStdoutData {
  action: "export";
  chainUuid: string;
  env: string;
  method: MethodMeta;
  total: number;
  cases: CaseFile[];
  warnings: ContractProblem[];
}

interface SyncData {
  action: "sync";
  chainUuid: string;
  methodDir: string;
  applied: boolean;
  counts: Record<string, number>;
  plan: SyncItem[];
  problems: ContractProblem[];
  /** --drop-unknown-inputs: inputs left out because the method no longer declares them. */
  droppedInputs?: Array<{ case: string; key: string }>;
  /** Cases whose file description differs from the server's: the API cannot change it, so it is not written. */
  descriptionNotApplied?: string[];
  notes?: string[];
  checks?: CaseCheck[];
  verified?: boolean;
}

/** `list` returns the same structured summary as `ad test-cases`; other writes return the server response. */
type TestCaseData =
  | ({ action: "list" } & TestSuiteSummary)
  | WriteData
  | CreateDryRunData
  | ExportData
  | ExportStdoutData
  | SyncData
  | RunSuiteWaitData
  | DeleteData
  | { action: "run-suite" | "delete-suite"; response: unknown; hint?: string };

/**
 * `delete`: which env it ran on and, with --uuid, which method's suite and case
 * (a migrated method keeps its uuid and case ids on every env).
 */
interface DeleteData {
  action: "delete";
  env: string;
  testCaseId: string;
  chainUuid?: string;
  method?: string;
  testSuiteId?: string | null;
  name?: string;
  response: unknown;
}

/** `run-suite --wait`: every active case run now through /chain/test, assertions evaluated by wi-impl. */
interface RunSuiteWaitData extends SuiteRunSummary {
  action: "run-suite";
  mode: "wait";
  chainUuid: string;
  testSuiteId: string | null;
  /** Active cases left out by --case / --match. */
  skipped: number;
}

const UUID = { name: "uuid", required: true, missingCode: "MISSING_UUID", missingMessage: "Missing <uuid>." } as const;
const TC_ID = { name: "test-case-id", required: true, missingCode: "MISSING_TC_ID", missingMessage: "Missing <testCaseId>." } as const;
const CASE_FLAGS = {
  file: { type: "string" },
  input: { type: "string", repeatable: true },
  assert: { type: "string", repeatable: true },
} as const;

export const args = defineSubcommands(
  {
    list: { positionals: [UUID], flags: {} },
    create: {
      positionals: [UUID],
      flags: { ...CASE_FLAGS, name: { type: "string" }, description: { type: "string", allowEmpty: true }, "dry-run": { type: "boolean" }, ...AD_YES_FLAG },
      requireOneOf: [["file", "name"]],
      codes: { MISSING_FLAG: "MISSING_FILE", MISSING_SUBCOMMAND: "MISSING_ACTION", UNKNOWN_SUBCOMMAND: "INVALID_ACTION" },
    },
    update: {
      positionals: [UUID, TC_ID],
      flags: { ...CASE_FLAGS, ...AD_YES_FLAG },
      requireOneOf: [["file", "input", "assert"]],
    },
    delete: { positionals: [TC_ID], flags: { uuid: { type: "string" }, ...AD_YES_FLAG } },
    bulk: {
      positionals: [UUID],
      flags: { file: { type: "string", required: true, missingCode: "MISSING_FILE", missingMessage: "Missing --file argument." }, ...AD_YES_FLAG },
    },
    "run-suite": {
      positionals: [UUID],
      flags: { wait: { type: "boolean" }, case: { type: "string", repeatable: true }, match: { type: "string" }, ...AD_YES_FLAG },
    },
    "delete-suite": {
      positionals: [{ name: "test-suite-id", required: true, missingCode: "MISSING_SUITE_ID", missingMessage: "Missing <testSuiteId>." }],
      flags: { ...AD_YES_FLAG },
    },
    export: {
      positionals: [UUID],
      flags: {
        dir: { type: "string" },
        prune: { type: "boolean" },
      },
    },
    sync: {
      positionals: [{ name: "dir", required: true, missingCode: "MISSING_DIR", missingMessage: "Missing <methodDir>." }],
      flags: { uuid: { type: "string" }, apply: { type: "boolean" }, prune: { type: "boolean" }, "drop-unknown-inputs": { type: "boolean" }, ...AD_YES_FLAG },
    },
  },
  {
    command: "wi-impl ad test-case",
    codes: { MISSING_SUBCOMMAND: "MISSING_ACTION", UNKNOWN_SUBCOMMAND: "INVALID_ACTION" },
    missingMessage: "Usage: wi-impl ad test-case <list|create|update|delete|bulk|run-suite|delete-suite|export|sync> ...",
  },
);

/** Repeatable flag values, or undefined when none were given. */
const some = (v: string[]): string[] | undefined => (v.length > 0 ? v : undefined);

function readJson(path: string): Promise<unknown> {
  return readJsonInput(path, {
    unreadable: (err) => new CliError(`Cannot read ${path}: ${String(err)}`, { code: "FILE_NOT_FOUND" }),
    invalid: (err) => new CliError(`${path} is not valid JSON: ${String(err)}`, { code: "INVALID_JSON" }),
  });
}

/**
 * The case a create/update describes: --file, then --name/--description/--input/--assert on top.
 * On update (`base`), a file without "description" keeps the current one.
 */
async function buildCase(f: CaseFlags, method: HydratedMethod, warn: (m: string) => void, base?: CaseFile): Promise<CaseFile> {
  let c: CaseFile = base ? structuredClone(base) : { name: "", description: "", inputs: {}, assertions: [] };
  if (f.filePath) {
    const json = await readJson(f.filePath);
    c = parseCaseInput(json, f.filePath, warn);
    if (base && !(isObj(json) && typeof json.description === "string")) c.description = base.description;
  }
  if (f.name !== undefined) c.name = f.name;
  if (f.description !== undefined) c.description = f.description;
  const types = new Map(method.inputs.map((i) => [i.code, String(i.type ?? "")]));
  for (const s of f.inputs ?? []) {
    const [k, v] = splitInputPair(s);
    c.inputs[k] = coerceInputValue(v, types.get(k));
    if (c.inputExtras?.[k]) delete c.inputExtras[k];
  }
  // --assert replaces the file's / current assertions only when given.
  if (f.asserts && f.asserts.length > 0) {
    const fromFlags = f.asserts.map((s) => assertionFromExpectation(parseExpectation(s)));
    c.assertions = f.filePath ? [...c.assertions, ...fromFlags] : fromFlags;
  }
  if (!c.name.trim()) throw new CliError("A test case needs a name (--name or \"name\" in --file).", { code: "AD_TESTCASE_INVALID" });
  checkCaseNameLengths([c]);
  return c;
}

function contract(cases: CaseFile[], method: HydratedMethod, warn: (m: string) => void): ContractProblem[] {
  const all = cases.flatMap((c) => checkCaseContract(c, method));
  const blocking = blockingProblems(all);
  if (blocking.length > 0) throw contractError(blocking, method.name);
  for (const w of [textBracesWarning(all), storedInputsWarning(all)]) if (w) warn(w);
  return all;
}

const RUN_SUITE_ASYNC_HINT =
  "The server runs the suite in the background and reports only by e-mail: `ad test-report` does not track it and the " +
  "suite's executionStatus ignores assertions. Use `ad test-case run-suite <uuid> --wait` for a per-case pass/fail result.";

/** The active cases `--case` / `--match` pick (all of them when neither is given). */
function selectCases(suite: SuiteSnapshot, names: string[] | undefined, match: string | undefined, methodName: string): SuiteSnapshot {
  if (!names && match === undefined) return suite;
  const available = suite.cases.map((c) => c.file.name);
  const missing = (names ?? []).filter((n) => !available.includes(n));
  if (missing.length > 0) {
    throw new CliError(`No active test case named ${missing.map((n) => `'${n}'`).join(", ")} on ${methodName}.`, {
      code: "AD_TESTCASE_NOT_FOUND",
      details: { missing, available },
    });
  }
  const cases = suite.cases.filter((c) => (names?.includes(c.file.name) ?? false) || (match !== undefined && c.file.name.includes(match)));
  if (cases.length === 0) {
    throw new CliError(`No active test case of ${methodName} has '${match}' in its name.`, { code: "AD_TESTCASE_NONE", details: { match, available } });
  }
  return { ...suite, cases };
}

async function fetchContract(uuid: string): Promise<HydratedMethod> {
  return adApi.fetchMethod(uuid, "v2");
}

const command: CommandModule<TestCaseArgs, TestCaseData> = {
  writes: (a) => (!["list", "export", "sync"].includes(a.action) && !a.dryRun) || (a.action === "sync" && !!a.apply),
  // a sync plan and a create --dry-run preview writes on the target env
  requiresEnv: (a) => a.action === "sync" || !!a.dryRun,
  // export without --dir prints the suite JSON itself, so `> backup.json` saves it (an explicit --llm keeps the envelope)
  humanByDefault: (a) => a.action === "export" && a.dir === undefined,
  parseArgs(argv) {
    const p = args.parse(argv);
    const base = { yes: false };
    switch (p.subcommand) {
      case "list":
        return { ...base, action: "list", chainUuid: p.positionals.uuid };
      case "create":
        for (const s of p.flags.assert) assertionFromExpectation(parseExpectation(s));
        return {
          ...base,
          action: "create",
          chainUuid: p.positionals.uuid,
          filePath: p.flags.file,
          name: p.flags.name,
          description: p.flags.description,
          inputs: some(p.flags.input),
          asserts: some(p.flags.assert),
          dryRun: p.flags.dryRun || undefined,
          yes: p.flags.yes,
        };
      case "update":
        for (const s of p.flags.assert) assertionFromExpectation(parseExpectation(s));
        return {
          ...base,
          action: "update",
          chainUuid: p.positionals.uuid,
          testCaseId: p.positionals.testCaseId,
          filePath: p.flags.file,
          inputs: some(p.flags.input),
          asserts: some(p.flags.assert),
          yes: p.flags.yes,
        };
      case "bulk":
        return { ...base, action: "bulk", chainUuid: p.positionals.uuid, filePath: p.flags.file, yes: p.flags.yes };
      case "run-suite":
        if ((p.flags.case.length > 0 || p.flags.match !== undefined) && !p.flags.wait) {
          throw new CliError("--case and --match need --wait (the server's own suite run always runs every case).", { code: "INVALID_ARGUMENT" });
        }
        return {
          ...base,
          action: "run-suite",
          chainUuid: p.positionals.uuid,
          wait: p.flags.wait || undefined,
          caseNames: some(p.flags.case),
          match: p.flags.match,
          yes: p.flags.yes,
        };
      case "delete":
        return { ...base, action: "delete", testCaseId: p.positionals.testCaseId, chainUuid: p.flags.uuid, yes: p.flags.yes };
      case "delete-suite":
        return { ...base, action: "delete-suite", testSuiteId: p.positionals.testSuiteId, yes: p.flags.yes };
      case "export":
        if (p.flags.prune && p.flags.dir === undefined) throw new CliError("--prune needs --dir (it deletes stale case files there).", { code: "INVALID_ARGUMENT" });
        return { ...base, action: "export", chainUuid: p.positionals.uuid, dir: p.flags.dir, prune: p.flags.prune || undefined };
      case "sync":
        return {
          ...base,
          action: "sync",
          dir: p.positionals.dir,
          chainUuid: p.flags.uuid,
          apply: p.flags.apply || undefined,
          prune: p.flags.prune || undefined,
          dropUnknownInputs: p.flags.dropUnknownInputs || undefined,
          yes: p.flags.yes,
        };
    }
  },
  async execute(rawArgs, context) {
    const args = rawArgs.chainUuid ? { ...rawArgs, chainUuid: await resolveMethodUuid(rawArgs.chainUuid) } : rawArgs;
    const confirm = (action: string, details: Array<[string, string]>) =>
      requireConfirmation({ yes: args.yes, outputMode: context.outputMode, action, details });

    switch (args.action) {
      case "list": {
        const uuid = args.chainUuid!;
        return ok<TestCaseData>({ action: "list", ...(await loadTestSuite(uuid)) });
      }

      case "create": {
        const uuid = args.chainUuid!;
        const method = await fetchContract(uuid);
        const c = await buildCase(args, method, context.warn);
        const warnings = contract([c], method, context.warn);
        const before = await fetchSuite(uuid);
        if (before.cases.some((s) => s.file.name === c.name)) {
          throw new CliError(`A test case named '${c.name}' already exists on ${method.name}; use \`test-case update\` or \`test-case sync\`.`, {
            code: "AD_TESTCASE_EXISTS",
            details: { name: c.name, ids: before.cases.filter((s) => s.file.name === c.name).map((s) => s.id) },
          });
        }
        if (args.dryRun) {
          return ok<TestCaseData>({ action: "create", dryRun: true, chainUuid: uuid, name: c.name, body: caseToWire(c), warnings });
        }
        await confirm(`create test case '${c.name}' on ${method.name}`, [
          ["Method UUID", uuid],
          ["Test case", c.name],
          ["Inputs", Object.keys(c.inputs).join(", ") || "(none)"],
          ["Assertions", String(c.assertions.length)],
        ]);
        logIntent("POST", `/rest/api/automation/chain/testcases/${uuid}`, { name: c.name });
        const id = await createCase(uuid, c);
        const check = checkPersisted(c, await fetchSuite(uuid), id);
        const data: WriteData = { action: "create", chainUuid: uuid, id: check.id, verified: check.verified, checks: [check], warnings };
        if (!check.verified) return failWithData("AD_TESTCASE_VERIFY_FAILED", verifyError([check]).message, data);
        return ok<TestCaseData>(data);
      }

      case "update": {
        const uuid = args.chainUuid!;
        const id = args.testCaseId!;
        const [method, suite] = await Promise.all([fetchContract(uuid), fetchSuite(uuid)]);
        const current = suite.cases.find((s) => s.id === id);
        if (!current) {
          throw new CliError(`Test case ${id} is not in ${method.name}'s suite.`, { code: "AD_TESTCASE_NOT_FOUND", details: { id, uuid } });
        }
        const c = await buildCase(args, method, context.warn, current.file);
        // PUT replaces inputs + assertions only; the server keeps name/description (live),
        // and a deleted case's name is never released, so they cannot be changed at all.
        // Another name is refused (it names another case); another description is kept
        // as it is on the server, with a warning, and the rest is still updated.
        if (c.name !== current.file.name) {
          throw new CliError(
            "A test case's name cannot be changed through the API (PUT answers 200 and keeps the old value; " +
              "DELETE is soft and never releases the name). Keep the current name, or create a case under a new name.",
            { code: "AD_TESTCASE_FIELD_NOT_UPDATABLE", details: { fields: ["name"], id, current: { name: current.file.name, description: current.file.description } } },
          );
        }
        let descriptionKept: WriteData["descriptionKept"];
        if (c.description !== current.file.description) {
          descriptionKept = { requested: c.description, current: current.file.description };
          c.description = current.file.description;
          context.warn(
            `The description of '${c.name}' was not changed: the API keeps a case's description. ` +
              "To change it, create the case under a new name (`test-case create`) and delete this one.",
          );
        }
        const warnings = contract([c], method, context.warn);
        await confirm(`update test case ${id} ('${c.name}')`, [
          ["Method UUID", uuid],
          ["Test case ID", id],
          ["Inputs", Object.keys(c.inputs).join(", ") || "(none)"],
          ["Assertions", String(c.assertions.length)],
        ]);
        logIntent("PUT", `/rest/api/automation/chain/testcases/${uuid}/${id}`, { name: c.name });
        await updateCase(uuid, id, c);
        const check = checkPersisted(c, await fetchSuite(uuid), id);
        const data: WriteData = { action: "update", chainUuid: uuid, id, verified: check.verified, checks: [check], warnings };
        if (descriptionKept) data.descriptionKept = descriptionKept;
        if (!check.verified) return failWithData("AD_TESTCASE_VERIFY_FAILED", verifyError([check]).message, data);
        return ok<TestCaseData>(data);
      }

      case "delete": {
        const id = args.testCaseId!;
        const data: DeleteData = { action: "delete", env: context.env.name, testCaseId: id, response: { deleted: id } };
        // --uuid: check the case is in that method's suite on this env before deleting it
        if (args.chainUuid) {
          const uuid = args.chainUuid;
          const [method, suite] = await Promise.all([fetchContract(uuid), fetchSuite(uuid)]);
          const hit = suite.cases.find((c) => c.id === id);
          if (!hit) {
            throw new CliError(`Test case ${id} is not in ${method.name}'s suite on ${context.env.name}; nothing deleted.`, {
              code: "AD_TESTCASE_NOT_FOUND",
              details: { id, uuid, env: context.env.name, testSuiteId: suite.testSuiteId },
            });
          }
          Object.assign(data, { chainUuid: uuid, method: method.name, testSuiteId: suite.testSuiteId, name: hit.file.name });
        }
        await confirm(`delete test case ${id}${data.name ? ` ('${data.name}' of ${data.method})` : ""} on ${context.env.name}`, [
          ["Env", context.env.name],
          ["Test case ID", id],
          ...(data.method ? ([["Method", `${data.method} (${data.chainUuid})`], ["Suite ID", data.testSuiteId ?? "(none)"]] as Array<[string, string]>) : []),
        ]);
        logIntent("DELETE", `/rest/api/automation/chain/testcases/${id}`, {});
        await adApi.deleteTestCase(id);
        return ok<TestCaseData>(data);
      }

      case "bulk": {
        const uuid = args.chainUuid!;
        const json = await readJson(args.filePath!);
        // an `export` backup (no --dir) holds its cases under "cases"
        const body = isObj(json) && Array.isArray(json.cases) ? json.cases : json;
        if (!Array.isArray(body)) throw new CliError(`${args.filePath} must hold an array of test cases (or an \`export\` backup).`, { code: "AD_TESTCASE_INVALID" });
        const cases = body.map((b, i) => parseCaseInput(b, `${args.filePath}[${i}]`, context.warn));
        checkCaseNameLengths(cases);
        const method = await fetchContract(uuid);
        const warnings = contract(cases, method, context.warn);
        const before = await fetchSuite(uuid);
        const taken = cases.filter((c) => before.cases.some((s) => s.file.name === c.name)).map((c) => c.name);
        const dupes = cases.filter((c, i) => cases.findIndex((d) => d.name === c.name) !== i).map((c) => c.name);
        if (taken.length > 0 || dupes.length > 0) {
          throw new CliError(`Test case name(s) already used: ${[...new Set([...taken, ...dupes])].join(", ")}. Use \`test-case sync\` to update existing cases.`, {
            code: "AD_TESTCASE_EXISTS",
            details: { existing: taken, duplicatedInFile: dupes },
          });
        }
        await confirm(`bulk-create ${cases.length} test cases on ${method.name}`, [
          ["Method UUID", uuid],
          ["File", args.filePath!],
          ["Count", String(cases.length)],
        ]);
        // The /testcases/bulk route takes {fieldCode: string} inputs only (400 on the UI body):
        // create one by one, each fully encoded.
        logIntent("POST", `/rest/api/automation/chain/testcases/${uuid} (x${cases.length})`, { count: cases.length });
        const ids: Array<string | null> = [];
        for (const c of cases) ids.push(await createCase(uuid, c));
        const suite = await fetchSuite(uuid);
        const checks = cases.map((c, i) => checkPersisted(c, suite, ids[i]));
        const data: WriteData = { action: "bulk", chainUuid: uuid, verified: checks.every((c) => c.verified), checks, warnings };
        if (!data.verified) return failWithData("AD_TESTCASE_VERIFY_FAILED", verifyError(checks).message, data);
        return ok<TestCaseData>(data);
      }

      case "run-suite": {
        if (args.wait) {
          const uuid = args.chainUuid!;
          const [method, full] = await Promise.all([fetchLiveMethod(uuid), fetchSuite(uuid)]);
          if (full.cases.length === 0) {
            await loadTestSuite(uuid); // METHOD_NOT_FOUND for an unknown / deleted uuid
            throw new CliError(`${method.name} has no active test cases to run.`, { code: "AD_TESTCASE_NONE", details: { uuid, testSuiteId: full.testSuiteId } });
          }
          const suite = selectCases(full, args.caseNames, args.match, method.name);
          await confirm(`run ${suite.cases.length} test case(s) of ${method.name} now, one execution each (real side effects)`, [
            ["Method UUID", uuid],
            ["Test cases", suite.cases.map((c) => c.file.name).join(", ")],
          ]);
          logIntent("POST", `/rest/api/automation/chain/test (x${suite.cases.length})`, { chainUuid: uuid, wait: true });
          const stale = storedInputsWarning(suite.cases.flatMap((c) => checkCaseContract(c.file, method)));
          if (stale) context.warn(stale);
          const summary = await runSuiteCases(method, suite);
          if (summary.noChecks) {
            context.warn(`${summary.noChecks} of ${summary.total} case(s) check nothing (no assertions, no expected refusal): ${summary.cases.filter((c) => c.noChecks).map((c) => c.name).join(", ")}. They pass whenever the run succeeds.`);
          }
          const skipped = full.cases.length - suite.cases.length;
          const data: RunSuiteWaitData = { action: "run-suite", mode: "wait", chainUuid: uuid, testSuiteId: suite.testSuiteId, skipped, ...summary };
          if (summary.passed < summary.total) {
            const bad = summary.cases.filter((c) => c.status !== "PASS");
            // only unevaluated assertions left: a separate code, so "not checked" never reads as a pass or a regression
            const code = summary.failed + summary.errored > 0 ? "AD_TESTCASE_SUITE_FAILED" : "AD_TESTCASE_NOT_CHECKED";
            const unchecked = summary.notChecked > 0 ? ` (NOT_CHECKED: some assertions could not be evaluated locally; see each case's unevaluated list)` : "";
            return failWithData(
              code,
              `${bad.length} of ${summary.total} test case(s) did not pass: ${bad.map((c) => `${c.name} ${c.status}`).join(", ")}${unchecked}`,
              data,
            );
          }
          return ok<TestCaseData>(data);
        }
        await fetchLiveMethod(args.chainUuid!); // the server would run a deleted method's suite
        await confirm(`run test suite for ${args.chainUuid}`, [["Method UUID", args.chainUuid!]]);
        logIntent("POST", "/rest/api/automation/chain/testsuite/execute", { chainUuid: args.chainUuid });
        const response = await adApi.runTestSuite(args.chainUuid!);
        return ok<TestCaseData>({ action: "run-suite", response, hint: RUN_SUITE_ASYNC_HINT });
      }

      case "delete-suite": {
        await confirm(`delete test suite ${args.testSuiteId}`, [["Suite ID", args.testSuiteId!]]);
        logIntent("DELETE", `/rest/api/automation/chain/testsuite/${args.testSuiteId}`, {});
        await adApi.deleteTestSuite(args.testSuiteId!);
        return ok<TestCaseData>({ action: "delete-suite", response: { deleted: args.testSuiteId } });
      }

      case "export": {
        const uuid = args.chainUuid!;
        const [method, firstRead] = await Promise.all([fetchContract(uuid), fetchSuite(uuid)]);
        // An export once came back empty and worked on a retry: an empty suite is read once more.
        let suite = firstRead;
        if (suite.cases.length === 0) {
          suite = await fetchSuite(uuid);
          context.warn(
            suite.cases.length === 0
              ? `The method has no active test cases (read twice).`
              : `The first read of the test suite came back empty; a second read found ${suite.cases.length} case(s).`,
          );
        }
        const category = method.category?.name ?? null;
        const meta: MethodMeta = {
          name: method.name,
          category,
          uuids: { [context.env.name]: uuid },
          inputs: Object.fromEntries(method.inputs.filter((i) => !i.hideInput).map((i) => [i.code, String(i.type ?? "")])),
          outputs: method.outputs.map((o) => o.code),
        };
        // every stored input is exported; one stored twice (`test-case list` counts rows) is flagged (L6)
        const warnings = [...suite.cases.flatMap((c) => checkCaseContract(c.file, method)), ...duplicateProblems(suite)];
        for (const w of [textBracesWarning(warnings), storedInputsWarning(warnings)]) if (w) context.warn(w);
        if (args.dir === undefined) {
          const cases = suite.cases.map((c) => c.file);
          return ok<TestCaseData>({ action: "export", chainUuid: uuid, env: context.env.name, method: meta, total: cases.length, cases, warnings });
        }
        const root = resolve(args.dir);
        const methodDir = methodDirFor(root, category, method.name);
        meta.uuids = { ...(readMethodMeta(methodDir)?.uuids ?? {}), ...meta.uuids };
        const files = writeMethodDir(methodDir, meta, suite.cases.map((c) => c.file), !!args.prune);
        return ok<TestCaseData>({ action: "export", chainUuid: uuid, methodDir, method: meta, total: suite.cases.length, files, warnings });
      }

      case "sync": {
        const methodDir = resolve(args.dir!);
        const meta = readMethodMeta(methodDir);
        const uuid = args.chainUuid ?? (meta?.uuids[context.env.name] ? await resolveMethodUuid(meta.uuids[context.env.name]!) : undefined);
        if (!uuid) {
          throw new CliError(
            `${methodDir}/method.json has no uuid for ${context.env.name}; pass --uuid <chainUuid> (known envs: ${Object.keys(meta?.uuids ?? {}).join(", ") || "none"}).`,
            { code: "AD_TESTCASE_NO_UUID" },
          );
        }
        const files = readCaseFiles(methodDir, context.warn).map((l) => l.file);
        checkCaseNameLengths(files);
        const [method, suite] = await Promise.all([fetchContract(uuid), fetchSuite(uuid)]);
        if (meta?.name && meta.name !== method.name) {
          context.warn(`method.json names '${meta.name}' but ${uuid} is '${method.name}' on ${context.env.name}.`);
        }
        const droppedInputs = args.dropUnknownInputs ? dropUnknownInputs(files, method) : undefined;
        const problems = files.flatMap((c) => checkCaseContract(c, method));
        const plan = planSync(files, suite, !!args.prune);
        const counts: Record<string, number> = {};
        for (const it of plan) counts[it.action] = (counts[it.action] ?? 0) + 1;
        const data: SyncData = { action: "sync", chainUuid: uuid, methodDir, applied: false, counts, plan, problems };
        if (droppedInputs) data.droppedInputs = droppedInputs;
        const braces = textBracesWarning(problems);
        if (braces) context.warn(braces);
        // the API keeps a case's description: say so instead of reporting it as synced
        const described = plan.filter((p) => p.changes?.includes("description")).map((p) => p.name);
        if (described.length > 0) {
          data.descriptionNotApplied = described;
          context.warn(
            `The description of ${described.join(", ")} differs from the server's and is not synced: the API cannot change a ` +
              "case's description. To change one, give the case a new name in its file (sync creates it) and delete the old case (--prune).",
          );
        }
        const writes = plan.filter((p) => WRITE_ACTIONS.includes(p.action));
        if (counts.create && counts.delete) {
          data.notes = [
            "A name held by a deleted case cannot be seen in advance (the suite lists only active cases); such a create fails with " +
              "AD_TESTCASE_NAME_RESERVED. --apply runs the creates and updates first and skips every delete if any of them fails.",
          ];
        }
        const hasUnknown = problems.some((p) => p.kind === "unknown-input");
        const dropHint = hasUnknown ? " Pass --drop-unknown-inputs to leave out the inputs the method no longer has." : "";
        if (!args.apply || writes.length === 0) {
          if (hasUnknown) context.warn(`Some cases have inputs ${method.name} no longer declares; --apply refuses them.${dropHint}`);
          return ok<TestCaseData>(data);
        }

        const blocking = blockingProblems(problems);
        if (blocking.length > 0) return failWithData("AD_TESTCASE_CONTRACT", contractError(blocking, method.name, dropHint).message, data);
        await confirm(`sync ${writes.length} test case change(s) to ${method.name}`, [
          ["Method UUID", uuid],
          ["Directory", methodDir],
          ...WRITE_ACTIONS.filter((k) => counts[k]).map((k): [string, string] => [k, String(counts[k])]),
        ]);
        logIntent("POST", `/rest/api/automation/chain/testcases/${uuid} (sync)`, counts);
        const written = await applySync(uuid, plan, files);
        const after = await fetchSuite(uuid);
        const planned = new Map(plan.map((p) => [p.name, p]));
        // Existing cases keep their description on the server (drift is reported, not written).
        const checks = files.map((f) => {
          const created = planned.get(f.name)?.action === "create";
          return checkPersisted(f, after, written.get(f.name) ?? planned.get(f.name)?.id, created ? [] : ["description"]);
        });
        data.applied = true;
        data.checks = checks;
        const failedItems = plan.filter((p) => p.error);
        const notDeleted = plan.filter((p) => p.action === "delete" && after.cases.some((c) => c.id === p.id)).map((p) => p.name);
        data.verified = checks.every((c) => c.verified) && notDeleted.length === 0 && failedItems.length === 0;
        if (failedItems.length > 0) {
          return failWithData(
            "AD_TESTCASE_SYNC_FAILED",
            `${failedItems.length} sync write(s) failed: ${failedItems.map((p) => `${p.action} ${p.name}: ${p.error!.message}`).join("; ")}`,
            data,
          );
        }
        if (!data.verified) return failWithData("AD_TESTCASE_VERIFY_FAILED", verifyError(checks, { notDeleted }).message, data);
        return ok<TestCaseData>(data);
      }
    }
  },
  presentHuman(envelope, ui) {
    const data = envelope.data as TestCaseData | null;
    if (!data) return;
    if (data.action === "list") {
      ui.table(
        ["Property", "Value"],
        [
          ["Method UUID", data.uuid],
          ["Suite ID", data.testSuiteId ?? "(none)"],
          ["Test Cases", data.total],
        ],
      );
      if (data.testCases.length > 0) {
        ui.table(
          ["ID", "Name", "Active", "Inputs", "Assertions"],
          data.testCases.map((c) => [c.id, c.name, c.active ? "Yes" : "No", c.inputCount, c.assertionCount]),
        );
      }
      return;
    }
    if (data.action === "create" && "dryRun" in data) {
      ui.section(`Dry run: test case '${data.name}' (nothing written)`);
      ui.object(data.body);
      for (const w of data.warnings) ui.warn(`${w.case}: ${w.kind} '${w.key}'`);
      return;
    }
    if (data.action === "create" || data.action === "update" || data.action === "bulk") {
      for (const c of data.checks) {
        if (c.verified) ui.success(`${data.action}: ${c.name} (${c.id}) — verified on read-back`);
        else ui.error(`${data.action}: ${c.name} — read-back differs: ${c.mismatched.join(", ")}`);
      }
      for (const w of data.warnings) ui.warn(`${w.case}: ${w.kind} '${w.key}'`);
      return;
    }
    if (data.action === "export" && "cases" in data) {
      ui.text(JSON.stringify(data, null, 2));
      return;
    }
    if (data.action === "export") {
      ui.success(`Exported ${data.total} test case(s) to ${data.methodDir}`);
      ui.text(`${data.files.written.length} written, ${data.files.unchanged.length} unchanged`);
      for (const s of data.files.stale) ui.warn(`${data.files.removed.includes(s) ? "removed" : "stale (not on the server; --prune removes)"}: ${s}`);
      for (const w of data.warnings) ui.warn(`${w.case}: ${w.kind} '${w.key}'`);
      return;
    }
    if (data.action === "sync") {
      ui.section(`Sync ${data.methodDir} → ${data.chainUuid}${data.applied ? "" : " (dry run)"}`);
      for (const p of data.plan) {
        const extra = p.changes ? ` [${p.changes.join(", ")}]` : p.note ? ` — ${p.note}` : "";
        ui.text(`${p.action.padEnd(9)} ${p.name}${extra}`);
      }
      for (const w of data.problems) ui.warn(`${w.case}: ${w.kind} '${w.key}'`);
      for (const x of data.droppedInputs ?? []) ui.info(`${x.case}: dropped input '${x.key}' (not declared on the method)`);
      for (const n of data.notes ?? []) ui.info(n);
      ui.text(Object.entries(data.counts).map(([k, v]) => `${k} ${v}`).join(", ") || "no test cases");
      for (const p of data.plan) if (p.error) ui.error(`${p.action} ${p.name}: ${p.error.message}`);
      if (!data.applied && data.plan.some((p) => WRITE_ACTIONS.includes(p.action))) ui.info("Dry run: re-run with --apply to write.");
      if (data.applied) {
        if (data.verified) ui.success("All synced test cases verified on read-back.");
        else ui.error("Read-back verification failed (see checks).");
      }
      return;
    }
    if (data.action === "run-suite" && "mode" in data) {
      ui.section(`Test suite ${data.chainUuid} (run now by wi-impl)`);
      for (const c of data.cases) {
        const why =
          c.status === "ERROR"
            ? ` — ${c.error ?? (c.failedStep ? failureLine(c.failedStep.parsedError) : "execution failed")}`
            : c.status === "FAIL"
              ? ` — ${[...(c.expectedFailure?.reason ? [c.expectedFailure.reason] : []), ...c.assertions.results.filter((r) => !r.pass).map((r) => `${r.expectation} (${r.reason})`)].join("; ")}`
              : "";
        const line = `${c.status.padEnd(11)} ${c.name} (${c.assertions.passed}/${c.assertions.total} assertions)${why}`;
        if (c.status === "PASS") ui.success(line);
        else if (c.status === "NOT_CHECKED") ui.warn(line);
        else ui.error(line);
        if (c.exitedAt) ui.info(`      exited early at step ${c.exitedAt.step} (${c.exitedAt.description})${c.exitedAt.code != null ? `, exit code ${c.exitedAt.code}` : ""}`);
        for (const u of c.unevaluated) ui.info(`      NOT CHECKED ${u} (wi-impl cannot evaluate it locally)`);
        for (const w of c.warnings ?? []) ui.warn(`      ${w}`);
      }
      const skipped = data.skipped > 0 ? ` (${data.skipped} not selected)` : "";
      ui.text(`${data.passed} passed, ${data.failed} failed, ${data.errored} errored, ${data.notChecked} not checked of ${data.total}${skipped}${data.noChecks ? `; ${data.noChecks} hold no checks` : ""}`);
      return;
    }
    if (data.action === "delete") {
      const where = data.method ? ` ('${data.name}') from ${data.method}'s suite ${data.testSuiteId ?? ""}` : "";
      ui.success(`Deleted test case ${data.testCaseId}${where} on ${data.env}`);
      if (!data.method) ui.info("Pass --uuid <chainUuid> to check which method's suite it belongs to before deleting.");
      return;
    }
    ui.success(`test-case ${data.action} complete`);
    if (data.action === "run-suite") {
      ui.warn(RUN_SUITE_ASYNC_HINT);
    }
    ui.section("Response");
    ui.object(data.response);
  },
};

export default command;
