// Checks of `ad test` that passed or failed wrongly (round 5: D1, D5–D8), an input's `#{…}` the
// platform could not evaluate, and the conditional exit that ended a run. The response shapes are
// live ones (2026-12-29), trimmed.
import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "fs";
import { join } from "path";
import { jsonFixtures, respond, runCommand, scratchDir } from "@belzabar/core/testing";
import runMethodCommand from "../../commands/run/index";
import testCommand from "../../commands/test/index";
import testCaseCommand from "../../commands/test-case/index";
import { compareDecimals } from "../../lib/decimal";
import { evaluateExpectation, expectationFromAssertion, parseExpectation } from "../../lib/test-cases/expect";
import { definitionRoute, fakeAdEnv } from "./helpers/fake-ad";

const DRAFT = "4252b87e4d77d2a6e8f59325550558ae";
const load = jsonFixtures(join(import.meta.dir, "../fixtures/test-cases"));
const ENV = "t-r5-checks";
const ad = fakeAdEnv({ env: ENV });
afterEach(() => ad.restore());

type Json = Record<string, any>;

/** The greeting method; `answers` gives each /chain/test response in turn (the last one repeats). */
function wire(answers: unknown[], edit?: (definition: Json) => void) {
  const method = load("draft.v1.json") as Json;
  if (edit) {
    const def = JSON.parse(method.jsonDefinition);
    edit(def);
    method.jsonDefinition = JSON.stringify(def);
  }
  let n = 0;
  const next = () => answers[Math.min(n++, answers.length - 1)];
  ad.install([
    { method: "GET", url: `/rest/api/automation/chain/${DRAFT}`, response: method },
    { method: "GET", url: `/rest/api/automation/chain/v2/${DRAFT}`, response: load("draft.v2.json") },
    { method: "GET", url: `/rest/api/automation/chain/testsuite/service-chain/${DRAFT}`, response: load("suite.json") },
    definitionRoute(),
    { method: "POST", url: "/rest/api/automation/chain/test", response: next },
    { method: "POST", url: /\/chain\/execute\//, response: next },
    { method: "POST", url: `/rest/api/automation/chain/testcases/${DRAFT}`, response: next },
  ]);
}
const posts = () => ad.ff.requests.filter((r) => r.method === "POST").length;
const hi = () => load("test-draft.json") as Json;
const run = (argv: string[]) => runCommand(testCommand, [DRAFT, ...argv], { env: ENV });
const file = (name: string, content: unknown) => {
  const path = join(scratchDir("r5-checks"), name);
  writeFileSync(path, JSON.stringify(content));
  return path;
};

describe("--cases: a key the table does not read (D1)", () => {
  test.each([
    [{ expects: ["greetingOut=x"] }, "'expects': did you mean 'expect'?"],
    [{ expected: ["greetingOut=x"] }, "did you mean 'expect'?"],
    [{ input: { name: "x" } }, "did you mean 'inputs'?"],
    [{ assertions: [{ output: "greetingOut", op: "eq", expected: "x" }] }, "run that file with --case"],
    [{ zzz: 1 }, "unknown key(s) 'zzz'. A case holds name, inputs, expect."],
    [{ expect: { status: 400 } }, "test-case file run with --case"],
  ])("%j is INVALID_CASES before anything runs", async (extra, text) => {
    wire([hi()]);
    const r = await run(["--cases", file("c.json", [{ name: "a", inputs: { name: "World" }, ...extra }]), "--yes"]);
    expect(r.envelope?.error?.code).toBe("INVALID_CASES");
    expect(r.envelope?.error?.message).toContain(text);
    expect(posts()).toBe(0);
  });
});

describe("an input the method does not have", () => {
  // a misspelt name was dropped, so the run passed with the input it meant left unset
  const typo = { name: "World", nmae: "x", zzz: 1 };
  test.each([
    ["--cases", [{ name: "a", inputs: { name: "World" } }, { name: "b", inputs: typo }], "Case 'b': "],
    ["--case", { name: "a", inputs: typo, assertions: [] }, "in.json: "],
    ["--inputs", typo, "in.json: "],
  ])("%s refuses it before anything runs", async (flag, content, from) => {
    wire([hi()]);
    const r = await run([flag, file("in.json", content), "--yes"]);
    expect(r.envelope?.error?.code).toBe("INVALID_INPUT");
    expect(r.envelope?.error?.message).toContain(`${from}the method has no input 'nmae' (did you mean 'name'?), 'zzz'. Inputs: name`);
    expect(r.envelope?.error?.details).toMatchObject({ unknown: ["nmae", "zzz"] });
    expect(posts()).toBe(0);
  });
});

describe("a case that checks nothing (D8)", () => {
  test("--cases, --case and run-suite pass it with a warning and say so", async () => {
    wire([hi()]);
    const table = await run(["--cases", file("c.json", [{ name: "a", inputs: { name: "World" } }, { name: "b", inputs: { name: "World" }, expect: ["greetingOut~=Hi"] }]), "--yes"]);
    expect(table.envelope?.ok).toBe(true);
    expect((table.envelope?.data as any).summary).toMatchObject({ passed: 2, noChecks: 1 });
    expect(String(table.envelope?.meta.warnings)).toContain("1 of 2 case(s) check nothing (no \"expect\", no --expect): a.");
    const one = await run(["--case", file("one.json", { name: "a", inputs: { name: "World" } })]);
    expect(one.envelope?.ok).toBe(true);
    expect(String(one.envelope?.meta.warnings)).toContain("checks nothing");
  });
});

describe("sizes (D5)", () => {
  const size = (outputs: Json, source: string, types: Record<string, string> = {}) => evaluateExpectation(outputs, parseExpectation(source), types);
  test("an empty list arrives as null: size 0 when the output is declared a list or object", () => {
    expect(size({ x: null }, "x.size()=0", { x: "ARRAY" }).pass).toBe(true);
    expect(size({ x: null }, "x.size()=0", { x: "JSON" }).pass).toBe(true);
    expect(size({ x: null }, "x.size()>0", { x: "ARRAY" }).pass).toBe(false);
  });
  test("a null text output still has no size (the server scores ERROR), nor has a null inside a list", () => {
    expect(size({ x: null }, "x.size()=0", { x: "STRING" })).toMatchObject({ pass: false, reason: expect.stringContaining("the value is null") });
    expect(size({ x: { a: null } }, "x.a.size()=0", { x: "OBJECT" }).pass).toBe(false);
  });
  test("text that reads as a number is measured as text", () => {
    expect(size({ x: "42" }, "x.size()=2").pass).toBe(true);
    expect(size({ x: "true" }, "x.size()=4").pass).toBe(true);
    expect(size({ x: '["a","b"]' }, "x.size()=2").pass).toBe(true);
    expect(size({ x: 42 }, "x.size()=2").pass).toBe(false);
  });
  test("--expect takes the declared type from the method", async () => {
    const empty = hi();
    delete empty.outputs[0].testResult;
    wire([empty], (d) => (d.outputs[0].type = "ARRAY"));
    expect((await run(["--input", "name=x", "--expect", "greetingOut.size()=0"])).envelope?.ok).toBe(true);
    wire([empty]);
    expect((await run(["--input", "name=x", "--expect", "greetingOut.size()=0"])).envelope?.error?.code).toBe("AD_TEST_EXPECTATION_FAILED");
  });
});

describe("numbers compare by all their digits (D8)", () => {
  const passes = (actual: unknown, source: string) => evaluateExpectation({ x: actual }, parseExpectation(source)).pass;
  test("beyond 2^53", () => {
    expect(passes("9007199254740993", "x=9007199254740993")).toBe(true);
    expect(passes("9007199254740993", "x=9007199254740992")).toBe(false);
    expect(passes("9007199254740993", "x!=9007199254740992")).toBe(true);
    expect(passes("9007199254740993", "x>9007199254740992")).toBe(true);
    expect(passes("9007199254740993", "x<=9007199254740992")).toBe(false);
    expect(passes("[9007199254740993]", "x=[9007199254740992]")).toBe(false);
    expect(evaluateExpectation({ x: "7" }, expectationFromAssertion({ output: "x", op: "eq", expected: 7 })).pass).toBe(true);
  });
  test("other forms are unchanged", () => {
    expect(passes("1.50", "x=1.5")).toBe(true);
    expect(passes(1.5, "x=1.50")).toBe(true);
    expect(passes("1e3", "x=1000")).toBe(true);
    expect(passes("007", "x=7")).toBe(false);
    expect(passes("007", "x>6")).toBe(true);
    expect(passes(-0.5, "x<0")).toBe(true);
    expect(compareDecimals("-2", "-10")).toBe(1);
    expect(compareDecimals("1e9999", "1")).toBeNull();
  });
  test("a number in the response keeps its digits", async () => {
    const big = JSON.stringify(hi()).replaceAll('"testResult":"Hi World"', '"testResult":9007199254740993');
    wire([respond({ status: 200, text: big, headers: { "content-type": "application/json" } })]);
    const r = await run(["--input", "name=x", "--expect", "greetingOut=9007199254740993"]);
    expect(r.envelope?.ok).toBe(true);
    expect((r.envelope?.data as any).outputs.greetingOut).toBe("9007199254740993");
  });
});

/** The live answer when an input's #{…} fails: the step's own row says success. */
function mismatch(): Json {
  const r = hi();
  const template = "Hi #{list[9].foo}";
  r.services[0].mappings = [];
  r.services[0].outputs[0].testResult = r.outputs[0].testResult = template;
  const status = { executed: false, message: "Mismatch in input and query", failed: true, statusCode: 500 };
  r.executionStatus = { ...r.executionStatus, ...status, failingSteps: [1], failingStepsStatuses: [{ ...status, stepIndex: 1 }] };
  return r;
}
const template = (d: Json) => (d.services[0].mappings[0].value = "Hi #{list[9].foo}");

describe("a step whose input's #{…} fails (D7, literal text)", () => {
  test("the step is named, failed in the trace, and the warning shows the input", async () => {
    wire([mismatch()], template);
    const r = await run(["--input", "name=x"]);
    expect(r.envelope?.error).toMatchObject({ code: "AD_TEST_FAILED", message: "The method execution FAILED at step 1 (HTTP 500): Mismatch in input and query." });
    const d = r.envelope?.data as any;
    expect(d.failedStep).toMatchObject({ index: 1, statusCode: 500 });
    expect(d.trace[0]).toMatchObject({ status: "failed", errorSummary: "Mismatch in input and query" });
    expect(d.literalInputs).toEqual([{ step: 1, description: "build greeting", inputs: ["Hi #{list[9].foo}"] }]);
    expect(String(r.envelope?.meta.warnings)).toContain("step 1 (build greeting): Hi #{list[9].foo}");
  });

  test("text that merely holds #{ is not flagged", async () => {
    const ok = hi();
    ok.services[0].mappings[0].testResult = ok.outputs[0].testResult = "Hi see #{name}";
    wire([ok]);
    const r = await run(["--input", "name=see #{name}"]);
    expect(r.envelope?.ok).toBe(true);
    expect(r.envelope?.data).not.toHaveProperty("literalInputs");
    expect(r.envelope?.meta.warnings ?? []).toEqual([]);
  });

  test("a run that failed with no step at all still gives its message", async () => {
    const r0 = hi();
    Object.assign(r0.executionStatus, { failed: true, statusCode: 500, message: "chain timed out" });
    wire([r0]);
    expect((await run(["--input", "name=x"])).envelope?.error?.message).toBe("The method execution FAILED (HTTP 500): chain timed out.");
  });
});

describe("a tolerated failure in a run that succeeded", () => {
  const DB = JSON.stringify({ result: { message: "Unexpected error", databaseError: 'org.springframework.jdbc.BadSqlGrammarException: bad SQL grammar [SELECT x]; nested exception is org.postgresql.util.PSQLException: ERROR: column "x" does not exist\n  Position: 8' } });
  test("no failedStep; toleratedFailures and the trace carry the database's own message", async () => {
    const r0 = hi();
    r0.services[0].executionStatus = { executed: false, failed: true, statusCode: 500, stepIndex: 1, message: DB };
    wire([r0]);
    const r = await run(["--input", "name=x"]);
    expect(r.envelope?.ok).toBe(true);
    const d = r.envelope?.data as any;
    const summary = 'Database Error: column "x" does not exist';
    expect([d.failedStep, d.toleratedFailures[0].summary, d.trace[0].errorSummary]).toEqual([null, summary, summary]);
    // a case that misses its expectation is not blamed on the tolerated step
    const table = await run(["--cases", file("c.json", [{ name: "a", inputs: { name: "x" }, expect: ["greetingOut=no"] }]), "--yes"]);
    expect((table.envelope?.data as any).cases[0]).toMatchObject({ pass: false, failedStep: null });
  });
});

describe("a tolerated failure before the refusal", () => {
  const TOLERATED = "tolerated one";
  const REFUSAL = JSON.stringify({ result: { message: "Unexpected error", status: 400, databaseError: "org.postgresql.util.PSQLException: ERROR: division by zero" } });
  /** Live shape: failingSteps [1, 2], the run's message is step 2's. */
  const answer = (first = TOLERATED) => {
    const r = hi();
    const st = (stepIndex: number, statusCode: number, message: string) => ({ executed: false, failed: true, statusCode, stepIndex, message });
    const [a, b] = [st(1, 500, first), st(2, 400, REFUSAL)];
    r.services = [{ ...r.services[0], executionStatus: a }, { orderIndex: 2, outputs: [], mappings: [], executionStatus: b }];
    r.executionStatus = { ...r.executionStatus, executed: false, failed: true, statusCode: 400, message: REFUSAL, failingSteps: [1, 2], failingStepsStatuses: [a, b] };
    return r;
  };
  const twoSteps = (d: Json) => d.services.push({ ...d.services[0], orderIndex: 2, automationId: 999, description: "refuse" });

  test("failedStep and the message name the step that ended the run; the tolerated one is apart", async () => {
    for (const first of [TOLERATED, REFUSAL]) {
      wire([answer(first)], twoSteps);
      const r = await run(["--input", "name=x"]);
      expect(r.envelope?.error?.message).toStartWith("The method execution FAILED at step 2 (HTTP 400): Database Error: division by zero. Tolerated before it: step 1 (");
      expect(r.envelope?.data).toMatchObject({ failedStep: { index: 2, statusCode: 400 }, toleratedFailures: [{ step: 1, description: "build greeting" }] });
    }
  });

  test("ad run names the same step", async () => {
    wire([respond({ status: 400, json: answer().executionStatus })]);
    const r = await runCommand(runMethodCommand, [DRAFT, "{}"], { env: ENV });
    expect(r.envelope?.error?.message).toBe("Execution failed (400) at step 2: org.postgresql.util.PSQLException: ERROR: division by zero");
  });

  test("an expected refusal matches the refusal, not the tolerated failure", async () => {
    for (const [message, ok] of [["division by zero", true], [TOLERATED, false]] as const) {
      wire([answer()], twoSteps);
      const r = await run(["--case", file("t.json", { name: "t", inputs: { name: "x" }, expect: { status: 400, message } })]);
      expect(r.envelope?.ok).toBe(ok);
    }
  });
});

describe("--repeat checks every run (D6)", () => {
  test("a later run that misses the expectation fails the command and is reported", async () => {
    const other = hi();
    other.outputs[0].testResult = "Bye";
    wire([hi(), other, hi()]);
    const r = await run(["--input", "name=World", "--repeat", "3", "--yes", "--expect", "greetingOut=Hi World"]);
    expect(r.exitCode).toBe(1);
    expect(r.envelope?.error?.code).toBe("AD_TEST_EXPECTATION_FAILED");
    expect(r.envelope?.error?.message).toStartWith("1 of 3 runs did not pass: run 2: 1 of 1 expectation(s) failed: greetingOut=Hi World");
    const rep = (r.envelope?.data as any).repeat;
    expect(rep).toMatchObject({ runs: 3, completed: 3, passed: 2, failed: 1 });
    expect(rep.failures[0]).toMatchObject({ run: 2, status: "SUCCESS", outputs: { greetingOut: "Bye" } });
  });

  test("a later failed or refused run; the others still run", async () => {
    wire([hi(), mismatch(), respond({ status: 400, json: { failed: true, statusCode: 400, message: "bad" } }), hi()]);
    const r = await run(["--input", "name=World", "--repeat", "4", "--yes"]);
    expect(r.envelope?.error?.code).toBe("AD_TEST_FAILED");
    expect((r.envelope?.data as any).repeat).toMatchObject({ completed: 4, passed: 2, failed: 2, failures: [{ run: 2, code: "AD_TEST_FAILED" }, { run: 3, code: "TEST_EXECUTION_FAILED", status: "ERROR" }] });
  });

  test("ad run --repeat: a later failure keeps the other runs' times", async () => {
    wire([{ ok: 1 }, respond({ status: 400, json: { failed: true, statusCode: 400, message: "denied" } }), { ok: 1 }]);
    const r = await runCommand(runMethodCommand, [DRAFT, "{}", "--repeat", "3", "--yes"], { env: ENV });
    expect(r.exitCode).toBe(1);
    expect(r.envelope?.error).toMatchObject({ code: "EXECUTION_FAILED", message: "1 of 3 runs failed: run 2: Execution failed (400): denied" });
    expect(r.envelope?.data).toMatchObject({ response: { ok: 1 }, repeat: { runs: 3, completed: 2, failed: 1 } });
  });
});

test("--case expecting the route's own refusal of a missing input passes (D2)", async () => {
  wire([respond({ status: 400, json: { failed: true, statusCode: 400, message: "The following inputs are mandatory name" } })]);
  const r = await run(["--case", file("r.json", { name: "r", inputs: {}, expect: { status: 400, message: "mandatory name" } })]);
  expect(r.envelope?.ok).toBe(true);
  expect((r.envelope?.data as any).expectedFailure.pass).toBe(true);
});

describe("a conditional exit", () => {
  const exiting = (result: string) => {
    const r = hi();
    r.services[0].forceReturnTestConditionResult = result;
    return r;
  };
  const exitIf = (d: Json) => Object.assign(d.services[0], { forceReturnConditionMode: "advance", forceReturnConditionExpression: "#{name} eq 'x'", forceExitStatusCode: "404" });

  test("exitedAt names the step and its configured code; the run stays a success", async () => {
    wire([exiting("true")], exitIf);
    const r = await run(["--input", "name=x"]);
    expect(r.envelope?.ok).toBe(true);
    expect(r.envelope?.data).toMatchObject({ statusCode: 200, exitedAt: { step: 1, description: "build greeting" } });
    expect(String((r.envelope?.data as any).exitedAt.code)).toBe("404");
  });

  test("run-suite --wait rows carry it", async () => {
    wire([exiting("true")], exitIf);
    const r = await runCommand(testCaseCommand, ["run-suite", DRAFT, "--wait", "--yes"], { env: ENV });
    expect((r.envelope?.data as any).cases[0].exitedAt).toMatchObject({ step: 1, description: "build greeting" });
  });

  test("a condition that was false, or not reported, says nothing", async () => {
    for (const answer of [exiting("false"), hi()]) {
      wire([answer], exitIf);
      expect((await run(["--input", "name=x"])).envelope?.data).not.toHaveProperty("exitedAt");
    }
  });
});

describe("test-case create", () => {
  test("a list points to bulk", async () => {
    wire([{}]);
    const r = await runCommand(testCaseCommand, ["create", DRAFT, "--file", file("l.json", [{ name: "a" }]), "--yes"], { env: ENV });
    expect(r.envelope?.error?.code).toBe("AD_TESTCASE_INVALID");
    expect(r.envelope?.error?.message).toContain("test-case bulk");
  });

  test("a 400 carries the server's reason", async () => {
    wire([respond({ status: 400, json: { url: "x", errorMessage: "JSON parse error: Cannot deserialize value" } })]);
    const r = await runCommand(testCaseCommand, ["create", DRAFT, "--file", file("n.json", { name: "r5.new", inputs: { name: "x" } }), "--yes"], { env: ENV });
    expect(r.envelope?.error?.code).toBe("AD_API_ERROR");
    expect(r.envelope?.error?.message).toMatch(/^400.* on \/rest\/.*: JSON parse error: Cannot deserialize value$/);
  });
});
