// A15: a case may expect the method to refuse (`expect: {status?, message?}`). Such a case
// passes when the run is refused that way; a correct refusal was always ERROR before.
// Live (sems-dev, 2026-12-16): the AD screen's scoring route answers a refused run with HTTP 400
// and scores no assertion, so wi-impl scores it; the case keeps it as a never-true assertion,
// which the server scores FAIL when the method succeeds.
import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "fs";
import { join } from "path";
import { jsonFixtures, type RecordedRequest, runCommand, scratchDir } from "@belzabar/core/testing";
import testCaseCommand from "../../commands/test-case/index";
import testCommand from "../../commands/test/index";
import { caseFromWire, caseToWire, diffCases, parseCaseInput, serializeCaseFile } from "../../lib/test-cases/case-file";
import { checkExpectedFailure, expectedFailureFromWire, expectedFailureToWire } from "../../lib/test-cases/expected-failure";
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
    // the message may be in the parsed error's detail
    expect(checkExpectedFailure(e, { failed: true, status: 400, message: "Validation failed", detail: "settingName is empty" }).pass).toBe(true);
    expect(checkExpectedFailure(e, { failed: false, status: 200, message: null }).reason).toBe("expected a refusal with status 400 and a message containing 'empty', but the method succeeded");
    expect(checkExpectedFailure(e, { failed: true, status: 403, message: "denied" }).reason).toBe("expected a refusal with status 400 and a message containing 'empty', got status 403 and message 'denied'");
    expect(checkExpectedFailure({ status: 400 }, { failed: true, status: 400, message: "anything" }).pass).toBe(true);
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
