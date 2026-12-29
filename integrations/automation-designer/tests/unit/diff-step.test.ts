// D33: is step 3 of one method the same SQL as step 4 of another? Before,
// both methods had to be dumped and the step bodies cut out and diffed by
// hand. `ad diff <uuidA> <uuidB> --step <nA>[:<nB>]` compares one step of each.
import { afterAll, afterEach, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { readFileSync } from "fs";
import type { CommandContext } from "@belzabar/core";
import { errorCode as code, runCommand, scratchDir, withTempEnvConfig } from "@belzabar/core/testing";
import diffCommand from "../../commands/diff/index";
import { adApi } from "../../lib/api/index";

const parse = (argv: string[]) => diffCommand.parseArgs!(argv, {} as CommandContext) as any;

let prevTmp: string | undefined;
beforeAll(() => {
  prevTmp = process.env.TMPDIR;
  process.env.TMPDIR = scratchDir("wi-impl-ad-diff-step-");
});
afterAll(() => {
  if (prevTmp === undefined) delete process.env.TMPDIR;
  else process.env.TMPDIR = prevTmp;
});
const spies: Array<{ mockRestore(): void }> = [];
afterEach(() => {
  while (spies.length) spies.pop()!.mockRestore();
});

const A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const sqlStep = (orderIndex: number, sql: string, description = "") => ({
  kind: "SQL",
  orderIndex,
  description,
  operation: "read",
  sql,
  sqlEncoding: "NONE",
  inputs: [],
  outputs: [],
  account: { name: "DB" },
  raw: { orderIndex, sql },
});
const method = (uuid: string, name: string, steps: unknown[]) => ({
  uuid,
  name,
  state: "DRAFT",
  sourceVersion: "v1",
  category: { name: "C" },
  inputs: [],
  variables: [],
  outputs: [],
  parsedSteps: steps,
});

function stubMethods() {
  const methods: Record<string, unknown> = {
    [A]: method(A, "getQuery", [sqlStep(1, "select 1"), sqlStep(2, "select 2"), sqlStep(3, "select a\nfrom t\nwhere x = 1", "query")]),
    [B]: method(B, "students.getQuery", [sqlStep(1, "select 1"), sqlStep(2, "select 2"), sqlStep(3, "select 3"), sqlStep(4, "select a\nfrom t\nwhere x = 2", "copied")]),
  };
  spies.push(spyOn(adApi, "fetchMethod").mockImplementation(async (uuid: string) => structuredClone(methods[uuid]) as any));
}

describe("parseArgs", () => {
  test("--step <n> and <nA>:<nB>; a second uuid needs --step", () => {
    expect(parse([A, B, "--step", "3:4"])).toMatchObject({ mode: "step", uuid: A, other: B, step: { left: 3, right: 4 } });
    expect(parse([A, B, "--step", "2"])).toMatchObject({ step: { left: 2, right: 2 } });
    expect(parse([A, "--step", "1:2"])).toMatchObject({ mode: "step", uuid: A, step: { left: 1, right: 2 } });
    expect(parse([A, "--step", "1:2"]).other).toBeUndefined();
    expect(code(() => parse([A, B]))).toBe("MISSING_STEP");
    expect(code(() => parse([A, B, "--step", "x"]))).toBe("INVALID_STEP");
    expect(code(() => parse([A, B, "--step", "0"]))).toBe("INVALID_STEP");
    expect(code(() => parse([A, B, "--step", "1", "--cross-env"]))).toBe("INVALID_ARGS");
  });
});

describe("ad diff --step", () => {
  test("one step of each method: the SQL line diff and the differing paths", async () => {
    using _cfg = withTempEnvConfig({ envs: { "t-dev": { url: "https://t.test" } } });
    stubMethods();
    const r = await runCommand(diffCommand, [A, B, "--step", "3:4"], { env: "t-dev" });
    expect(r.envelope?.ok).toBe(true);
    const data = r.envelope!.data as any;
    expect(data).toMatchObject({ mode: "step", changed: true, editor: null, differences: ["$.body.sql"] });
    expect(data.step.left).toMatchObject({ uuid: A, name: "getQuery", step: 3, kind: "SQL", description: "query" });
    expect(data.step.right).toMatchObject({ uuid: B, name: "students.getQuery", step: 4, description: "copied" });
    expect(data.step.sameBody).toBe(false);
    expect(data.step.textDiff).toEqual(["@@ -1,3 +1,3 @@", " select a", " from t", "-where x = 1", "+where x = 2"]);
    expect(readFileSync(data.left.path, "utf8")).toBe("select a\nfrom t\nwhere x = 1");
    expect(data.left.path.endsWith(".sql")).toBe(true);
  });

  test("the same SQL (description aside) is unchanged", async () => {
    using _cfg = withTempEnvConfig({ envs: { "t-dev": { url: "https://t.test" } } });
    stubMethods();
    const r = await runCommand(diffCommand, [A, B, "--step", "2"], { env: "t-dev" });
    const data = r.envelope!.data as any;
    expect(data.changed).toBe(false);
    expect(data.step.sameBody).toBe(true);
    expect(data.step.textDiff).toEqual([]);
  });

  test("call steps have no body text: sameBody is whether the steps are identical", async () => {
    using _cfg = withTempEnvConfig({ envs: { "t-dev": { url: "https://t.test" } } });
    const call = (orderIndex: number, methodName: string) => ({ ...sqlStep(orderIndex, ""), kind: "EXISTING_SERVICE", serviceName: "Svc", methodName });
    spies.push(spyOn(adApi, "fetchMethod").mockImplementation(async (uuid: string) => method(uuid, "m", [call(1, "a.b"), call(2, "a.b"), call(3, "c.d")]) as any));
    const step = async (pair: string) => ((await runCommand(diffCommand, [A, "--step", pair], { env: "t-dev" })).envelope!.data as any);
    expect(await step("1:2")).toMatchObject({ changed: false, step: { sameBody: true, textDiff: [] } });
    expect(await step("1:3")).toMatchObject({ changed: true, step: { sameBody: false } });
  });

  test("two steps of one method: one read", async () => {
    using _cfg = withTempEnvConfig({ envs: { "t-dev": { url: "https://t.test" } } });
    stubMethods();
    const r = await runCommand(diffCommand, [A, "--step", "1:2"], { env: "t-dev" });
    expect((r.envelope!.data as any).step.right).toMatchObject({ uuid: A, step: 2 });
    expect((adApi.fetchMethod as any).mock.calls.length).toBe(1);
  });

  test("a step the method does not have: STEP_NOT_FOUND with the count", async () => {
    using _cfg = withTempEnvConfig({ envs: { "t-dev": { url: "https://t.test" } } });
    stubMethods();
    const r = await runCommand(diffCommand, [A, B, "--step", "3:9"], { env: "t-dev" });
    expect(r.envelope?.error?.code).toBe("STEP_NOT_FOUND");
    expect(r.envelope?.error?.message).toContain("students.getQuery has no step 9 (it has 4)");
  });
});
