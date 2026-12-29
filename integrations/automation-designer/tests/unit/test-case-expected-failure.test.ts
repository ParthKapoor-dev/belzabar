// A15: a case may expect the method to refuse (`expect: {status?, message?}`). Such a case
// passes when the run is refused that way; a correct refusal was always ERROR before.
// Live (sems-dev, 2026-12-16): the AD screen's scoring route answers a refused run with HTTP 400
// and scores no assertion, so wi-impl scores it; the case keeps it as a never-true assertion,
// which the server scores FAIL when the method succeeds.
import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "fs";
import { join } from "path";
import { CliError } from "@belzabar/core";
import { jsonFixtures, type RecordedRequest, runCommand, scratchDir } from "@belzabar/core/testing";
import testCaseCommand from "../../commands/test-case/index";
import testCommand from "../../commands/test/index";
import { caseFromWire, caseToWire, diffCases, parseCaseInput, serializeCaseFile } from "../../lib/test-cases/case-file";
import { checkExpectedFailure, errorOutcome, expectedFailureFromWire, expectedFailureToWire, runOutcome } from "../../lib/test-cases/expected-failure";
import { ErrorParser } from "../../lib/error-parser";
import { definitionRoute, fakeAdEnv } from "./helpers/fake-ad";

const FIX = join(import.meta.dir, "../fixtures");
const DRAFT = "4252b87e4d77d2a6e8f59325550558ae";
const load = jsonFixtures(join(FIX, "test-cases"));
const ENV = "t-a15-expect";

const ad = fakeAdEnv({ env: ENV });
afterEach(() => ad.restore());

describe("expected failure in a case file", () => {
  test("stored as a never-true assertion and read back into expect (quotes survive)", () => {
    const e = { status: 400, message: "can't be empty" };
    const w = expectedFailureToWire(e);
    expect(w).toEqual({ mode: "advance", conditionExpression: `#{'expected failure'} eq '{"status":400,"message":"can''t be empty"}'`, conditions: null });
    expect(expectedFailureFromWire(w)).toEqual(e);
    expect(expectedFailureFromWire({ conditionExpression: "#{out} eq 'x'" })).toBeNull();
  });

  test("case file ↔ wire: expect round-trips, sits beside the assertions and changes the compare", () => {
    const c = parseCaseInput({ name: "g.empty.refused.1", inputs: { name: "" }, expect: { status: 400 }, assertions: [{ output: "o", op: "eq", expected: null }] }, "f");
    const wire = caseToWire(c);
    expect((wire.assertions as unknown[]).length).toBe(2);
    const back = caseFromWire(wire);
    expect(back.expect).toEqual({ status: 400 });
    expect(back.assertions).toEqual([{ output: "o", op: "eq", expected: null }]);
    expect(diffCases(back, c)).toEqual([]);
    expect(diffCases(back, { ...c, expect: { status: 403 } })).toEqual(["assertions"]);
    expect(serializeCaseFile(back)).toContain('"expect": {\n    "status": 400\n  },\n  "assertions"');
  });

  test("an invalid expect is refused", () => {
    for (const bad of [{}, { status: "400" }, { status: 42 }, { message: "" }, { code: "X" }, "400"]) {
      expect(() => parseCaseInput({ name: "a", expect: bad }, "f.json")).toThrow(expect.objectContaining({ code: "AD_TESTCASE_INVALID" }));
    }
  });

  test("scoring: the right refusal passes; success or another refusal fails with the reason", () => {
    const e = { status: 400, message: "empty" };
    expect(checkExpectedFailure(e, { failed: true, status: 400, message: "settingName is empty" }).pass).toBe(true);
    // detail holds the step's source and stack: text found only there is not the message (D2)
    expect(checkExpectedFailure(e, { failed: true, status: 400, message: "Validation failed", detail: "throw new Error('empty')" }).pass).toBe(false);
    expect(checkExpectedFailure(e, { failed: false, status: 200, message: null }).reason).toBe("expected a refusal with status 400 and a message containing 'empty', but the method succeeded");
    expect(checkExpectedFailure(e, { failed: true, status: 403, message: "denied" }).reason).toBe("expected a refusal with status 400 and a message containing 'empty', got status 403 and message 'denied'");
    expect(checkExpectedFailure({ status: 400 }, { failed: true, status: 400, message: "anything" }).pass).toBe(true);
  });
});

describe("the message a refusal is matched on (D2)", () => {
  // live shape of a custom-code throw: message, source line, caret, stack, the whole step
  const thrown = (error: string) => JSON.stringify({ status: 500, status_message: "Error!", error });
  const CODE =
    "<anonymous>:8: Error: first line\nsecond line\n    };function executeJs(){ if (a) { throw new Error('other reason'); }\n                    ^\n\n" +
    "Error: first line\nsecond line\n    at executeJs (<anonymous>:8:55)\n\ncode:const consoleResults = [];function executeJs(){ throw new Error('other reason'); }";
  const outcome = (message: string, failedStep: string | null = null) =>
    runOutcome({
      success: false,
      statusCode: 500,
      failure: ErrorParser.parse({ message }),
      failedStep: failedStep === null ? null : { parsedError: ErrorParser.parse({ message: failedStep }) },
    });
  const matches = (message: string, text: string, step?: string) => checkExpectedFailure({ message: text }, outcome(message, step)).pass;

  test("custom code: every line of what was thrown, never the source, the stack or the step", () => {
    expect(outcome(thrown(CODE)).message).toBe("<anonymous>:8: Error: first line\nsecond line");
    expect(matches(thrown(CODE), "second line")).toBe(true);
    for (const leak of ["other reason", "executeJs", "consoleResults"]) expect(matches(thrown(CODE), leak)).toBe(false);
    // a thrown text has no stack section
    expect(outcome(thrown("<anonymous>:8: plain text\n    throw 'plain text'; // note\n   ^\n\ncode:x note")).message).toBe("<anonymous>:8: plain text");
  });

  test("an exit message, a JSON exit message, a database error and result.message match", () => {
    expect(matches("INVALID_NAME: name is refused\ncode: X1", "code: X1")).toBe(true);
    expect(matches('{"reason":"NOT_ALLOWED","field":"name"}', "NOT_ALLOWED")).toBe(true);
    expect(matches('{"result":{"message":"Unexpected error","databaseError":"org.postgresql.util.PSQLException: ERROR: division by zero"}}', "division by zero")).toBe(true);
    const grammar = "StatementCallback; bad SQL grammar [select 'leak' from t]; nested exception is org.postgresql.util.PSQLException: ERROR: column \"x\" does not exist";
    expect(matches(JSON.stringify({ result: { databaseError: grammar } }), 'column "x" does not exist')).toBe(true);
    expect(matches(JSON.stringify({ result: { databaseError: grammar } }), "leak")).toBe(false);
    expect(matches(JSON.stringify({ result: { message: "Student not found", stackTrace: "at a.b.C" } }), "Student not found")).toBe(true);
  });

  test("a tolerated failure in an earlier step is not the refusal", () => {
    expect(matches("denied", "denied", thrown(CODE))).toBe(true);
    expect(matches("denied", "first line", thrown(CODE))).toBe(false);
  });

  test("the route's own 400 matches on its message; a login error is never the method's status", () => {
    const e = new CliError("Execution failed (400): The following inputs are mandatory must", {
      code: "TEST_EXECUTION_FAILED",
      details: { status: 400, methodMessage: "The following inputs are mandatory must" },
    });
    expect(checkExpectedFailure({ status: 400, message: "mandatory must" }, errorOutcome(e)).pass).toBe(true);
    expect(checkExpectedFailure({ message: "Execution failed" }, errorOutcome(e)).pass).toBe(false);
    expect(checkExpectedFailure({ status: 401 }, errorOutcome(new CliError("x", { code: "AUTH_EXPIRED", details: { status: 401 } }))).pass).toBe(false);
  });
});

/** The suite with case 0 expecting a 400; /chain/test refuses `name` "" with 400, else greets. */
function wire(stored: Record<string, unknown> = { status: 400, message: "name is empty" }) {
  const suite = load("suite.json");
  suite.testCases = [suite.testCases[0]];
  suite.testCases[0].inputs = [{ fieldCode: "name", value: '{"value": ""}', defaultValue: '{"value": ""}' }];
  suite.testCases[0].assertions = [expectedFailureToWire(stored)];
  ad.install([
    { method: "GET", url: `/rest/api/automation/chain/${DRAFT}`, response: load("draft.v1.json") },
    { method: "GET", url: `/rest/api/automation/chain/testsuite/service-chain/${DRAFT}`, response: suite },
    definitionRoute(),
    {
      method: "POST",
      url: "/rest/api/automation/chain/test",
      response: (req: RecordedRequest) => {
        const entries = JSON.parse(req.body ?? "[]") as Array<[string, string]>;
        const inner = JSON.parse(JSON.parse(entries.find(([k]) => k === "body")![1]).jsonDefinition);
        const name = inner.inputs.find((i: any) => i.fieldCode === "name").testValue;
        if (name === "") {
          const status = { executed: false, failed: true, statusCode: 400, message: "name is empty", failingSteps: [1] };
          return { executionStatus: status, services: [{ automationId: 1, executionStatus: status }], outputs: [] };
        }
        return load("test-draft.json");
      },
    },
  ]);
  return suite.testCases[0];
}

describe("run-suite --wait and ad test --case score an expected failure", () => {
  test("a refusal as expected is PASS (it was ERROR)", async () => {
    wire();
    const r = await runCommand(testCaseCommand, ["run-suite", DRAFT, "--wait", "--yes"], { env: ENV });
    expect(r.envelope?.ok).toBe(true);
    const row = (r.envelope?.data as any).cases[0];
    expect(row.status).toBe("PASS");
    expect(row.expectedFailure).toMatchObject({ pass: true, actual: { failed: true, status: 400, message: "name is empty" } });
  });

  test("another status is FAIL with the reason", async () => {
    wire({ status: 403 });
    const r = await runCommand(testCaseCommand, ["run-suite", DRAFT, "--wait", "--yes"], { env: ENV });
    expect(r.envelope?.error?.code).toBe("AD_TESTCASE_SUITE_FAILED");
    const row = (r.envelope?.data as any).cases[0];
    expect(row.status).toBe("FAIL");
    expect(row.expectedFailure.reason).toBe("expected a refusal with status 403, got status 400");
  });

  test("ad test --case: the expected refusal is ok; a run that succeeds fails AD_TEST_EXPECTATION_FAILED", async () => {
    wire();
    const dir = scratchDir("a15-case");
    writeFileSync(join(dir, "refused.json"), JSON.stringify({ name: "r", inputs: { name: "" }, expect: { status: 400, message: "empty" } }));
    const ok = await runCommand(testCommand, [DRAFT, "--case", join(dir, "refused.json")], { env: ENV });
    expect(ok.envelope?.ok).toBe(true);
    expect((ok.envelope?.data as any).expectedFailure.pass).toBe(true);
    writeFileSync(join(dir, "greets.json"), JSON.stringify({ name: "g", inputs: { name: "World" }, expect: { status: 400 } }));
    const bad = await runCommand(testCommand, [DRAFT, "--case", join(dir, "greets.json")], { env: ENV });
    expect(bad.envelope?.error?.code).toBe("AD_TEST_EXPECTATION_FAILED");
    expect(bad.envelope?.error?.message).toBe("The case expects a refusal: expected a refusal with status 400, but the method succeeded.");
  });
});
