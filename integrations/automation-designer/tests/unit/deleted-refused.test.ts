// The server still runs a soft-deleted method (test, suite and execute routes),
// and its V1 body is the same as before the delete. Live: `ad test`, `ad test
// --cases`, `run-suite --wait` and `ad run` executed it (ok:true), and `history
// restore` sent its write. Only the method's automation API is gone, so that is
// what every run or write on a V1 read checks first.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { jsonFixtures, respond, runCommand, type RecordedRequest } from "@belzabar/core/testing";
import testCommand from "../../commands/test/index";
import testCaseCommand from "../../commands/test-case/index";
import runCommandModule from "../../commands/run/index";
import historyCommand from "../../commands/history/index";
import changelogCommand from "../../commands/changelog/index";
import saveSuiteCommand from "../../commands/save-suite/index";
import { definitionRoute, ENV, fakeAdEnv } from "./helpers/fake-ad";

const load = jsonFixtures(join(import.meta.dir, "../fixtures/test-cases"));
const DRAFT = "4252b87e4d77d2a6e8f59325550558ae";
const API = "4310000000000000000000000000beef";

const ad = fakeAdEnv();
afterEach(() => ad.restore());

/** The V1 record names API (the server pads uuids with spaces); `api` answers its lookup. */
function wire(api: unknown, record: Record<string, unknown> = { automationApiUuid: `${API}    ` }) {
  const { automationApiUuid: _drop, ...body } = load("draft.v1.json");
  return ad.install([
    { method: "GET", url: `/rest/api/automation/chain/${DRAFT}`, response: { ...body, ...record } },
    { method: "GET", url: `/rest/api/automation/chain/${API}`, response: api },
    { method: "GET", url: `/rest/api/automation/chain/testsuite/service-chain/${DRAFT}`, response: load("suite.json") },
    definitionRoute(),
    { method: "POST", url: "/rest/api/automation/chain/test", response: load("test-draft.json") },
    { method: "POST", url: "/rest/api/automation/chain/testsuite/execute", response: { result: "initiated" } },
    { method: "POST", url: /chain\/execute\//, response: { greetingOut: "x" } },
  ]);
}

const gone = respond({ text: "" });
const posts = () => ad.ff.requests.filter((q: RecordedRequest) => q.method !== "GET");

describe("a soft-deleted method is refused before anything runs", () => {
  const cases = join(mkdtempSync(join(tmpdir(), "wi-impl-deleted-")), "cases.json");
  writeFileSync(cases, JSON.stringify([{ inputs: { name: "x" } }]));
  const commands: Array<[string, unknown, string[]]> = [
    ["test", testCommand, [DRAFT, "--input", "name=x"]],
    ["test --cases", testCommand, [DRAFT, "--cases", cases, "--yes"]],
    ["run-suite --wait", testCaseCommand, ["run-suite", DRAFT, "--wait", "--yes"]],
    ["run-suite", testCaseCommand, ["run-suite", DRAFT, "--yes"]],
    ["run", runCommandModule, [DRAFT, "{}"]],
    ["history restore", historyCommand, ["restore", DRAFT, "--version", "1", "--yes"]],
    ["changelog note", changelogCommand, [DRAFT, "--note", "x", "--yes"]],
    ["save-suite", saveSuiteCommand, [DRAFT, "--name", "suite-x", "--inputs", "x.json"]],
  ];
  for (const [label, command, argv] of commands) {
    test(`ad ${label} → METHOD_NOT_FOUND {deleted: true}, no POST`, async () => {
      wire(gone);
      const r = await runCommand(command as typeof testCommand, argv, { env: ENV });
      expect(r.envelope?.error?.code).toBe("METHOD_NOT_FOUND");
      expect(r.envelope?.error?.details).toMatchObject({ uuid: DRAFT, deleted: true });
      expect(posts()).toEqual([]);
    });
  }
});

describe("a live method is never called deleted", () => {
  const answers: Array<[string, unknown]> = [
    ["its API record is there", { uuid: API, uri: "x" }],
    ["the API read fails", respond({ status: 500, text: "" })],
    ["the API read answers a login page", respond({ text: "<html>login</html>" })],
    ["the API read answers 404", respond({ status: 404, text: "" })],
  ];
  for (const [label, answer] of answers) {
    test(`it runs when ${label}`, async () => {
      wire(answer);
      const r = await runCommand(testCommand, [DRAFT, "--input", "name=x"], { env: ENV });
      expect(r.envelope?.ok).toBe(true);
      expect(posts()).toHaveLength(1);
    });
  }
  test("a record that names no automation API runs, with no lookup", async () => {
    wire(gone, {});
    expect((await runCommand(testCommand, [DRAFT, "--input", "name=x"], { env: ENV })).envelope?.ok).toBe(true);
    expect(ad.ff.requests.some((q) => q.url.includes(API))).toBe(false);
  });
});
