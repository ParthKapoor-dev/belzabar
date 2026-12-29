// E5: the read operation returns every value as text (count "7", boolean
// "t", jsonb "{\"a\": 1}"). `sql run --typed` sends the statement wrapped in
// to_json and parses the rows back with their JSON types; the default output
// is unchanged. The typed cell below is the live shape (testing_db, 2026-12-16).
import { afterEach, describe, expect, test } from "bun:test";
import { errorCode as code, fakeFetch, runCommand, withTempEnvConfig, type FakeFetch, type TempEnvConfig } from "@belzabar/core/testing";
import sqlCommand from "../../commands/sql";
import { resetExecutableCategoryCache } from "../../lib/sql/api";
import { buildTypedSql, readTypedRows } from "../../lib/sql/typed";

const parse = (argv: string[]) => sqlCommand.parseArgs!(argv, {} as any) as any;

const LIVE_CELL = '{"count":1,"b":true,"j":{"a": 1},"n":1.50,"big":9007199254740993,"z":null,"arr":[1,2],"t":"x"}';
const ROW = "wi_impl_typed_row";

describe("buildTypedSql", () => {
  test("wraps the statement as a subquery; a trailing -- comment stays closed", () => {
    expect(buildTypedSql("select 1 as a -- note")).toBe(`select to_json(${ROW}) as ${ROW} from (\nselect 1 as a -- note\n) ${ROW}`);
    expect(buildTypedSql("with x as (select 1) select * from x;")).toContain("\nwith x as (select 1) select * from x\n");
    expect(buildTypedSql("values (1)")).toContain("values (1)");
    expect(buildTypedSql("(select 1)")).toContain("(select 1)");
  });
  test("EXPLAIN and SHOW cannot be a subquery: SQL_TYPED_UNSUPPORTED", () => {
    expect(code(() => buildTypedSql("show timezone"))).toBe("SQL_TYPED_UNSUPPORTED");
    expect(code(() => buildTypedSql("explain select 1"))).toBe("SQL_TYPED_UNSUPPORTED");
  });
});

describe("readTypedRows", () => {
  test("numbers, booleans, nulls, arrays and json keep their type; a big integer stays exact text", () => {
    expect(readTypedRows([{ [ROW]: LIVE_CELL }])).toEqual([
      { count: 1, b: true, j: { a: 1 }, n: 1.5, big: "9007199254740993", z: null, arr: [1, 2], t: "x" },
    ]);
  });
});

describe("numbers JSON cannot hold", () => {
  test("a long numeric keeps every digit; an equal value stays a number (D8)", () => {
    const cell = '{"n":0.12345678901234567890123,"m":12345678901234567.25,"x":1.50,"e":1e2,"f":0.1}';
    expect(readTypedRows([{ [ROW]: cell }])).toEqual([{ n: "0.12345678901234567890123", m: "12345678901234567.25", x: 1.5, e: 100, f: 0.1 }]);
  });
});

describe("parseArgs", () => {
  test("--typed is opt-in; each statement is checked", () => {
    expect(parse(["run", "select 1"]).typed).toBeUndefined();
    expect(parse(["run", "select 1", "--typed"]).typed).toBe(true);
    expect(code(() => parse(["run", "select 1; show timezone", "--typed"]))).toBe("SQL_TYPED_UNSUPPORTED");
  });
});

let ff: FakeFetch | null = null;
let cfg: TempEnvConfig | null = null;
afterEach(() => {
  ff?.restore();
  cfg?.restore();
  ff = cfg = null;
  resetExecutableCategoryCache();
});

const TEMPLATE = {
  id: 1,
  uuid: "tpl",
  category: { id: 7 },
  jsonDefinition: JSON.stringify({ services: [{ automationApiId: 19, mappings: [{ encodingType: "BASE_64", value: "" }] }] }),
};
const rowsResponse = (rows: unknown[]) => ({
  services: [{ executionStatus: { failed: false }, outputs: [{ testResult: JSON.stringify(rows) }] }],
  executionStatus: { failed: false, statusCode: 200 },
});

function postedQuery(req: { body: string | null }): string {
  const entries = JSON.parse(req.body ?? "[]") as Array<[string, string]>;
  const payload = JSON.parse(entries.find(([k]) => k === "body")![1]);
  return Buffer.from(JSON.parse(payload.jsonDefinition).services[0].mappings[0].value as string, "base64").toString("utf8");
}

function install(answer: (sent: string) => unknown) {
  cfg = withTempEnvConfig({ envs: { dev: { url: "https://dev.example.test" } }, activeEnv: "dev" });
  ff = fakeFetch([
    { method: "GET", url: "/rest/api/automation-systems/db_service/auth", response: [{ id: 215, nickname: "testing_db" }] },
    { method: "GET", url: "/rest/api/automation-systems/db_service/automation-apis/select", response: { id: 19, methodUUID: "tpl" } },
    { method: "GET", url: "/rest/api/automation/chain/tpl", response: TEMPLATE },
    { method: "GET", url: /chain\/category/, response: [{ id: 7, name: "Helpers", accessMode: "PUBLIC" }] },
    { method: "POST", url: "/rest/api/automation/chain/test", response: (req: { body: string | null }) => answer(postedQuery(req)) },
  ]).install();
}

describe("execute", () => {
  test("default output unchanged: the statement is sent as is, values stay text", async () => {
    const sent: string[] = [];
    install((q) => (sent.push(q), rowsResponse([{ count: "1", b: "t" }])));
    const r = await runCommand(sqlCommand, ["run", "select count(*), true as b", "--db", "testing_db"], { commandName: "sql", env: "dev" });
    expect(sent).toEqual(["select count(*), true as b"]);
    expect((r.envelope!.data as any).rows).toEqual([{ count: "1", b: "t" }]);
    expect(r.envelope!.data).not.toHaveProperty("typed");
  });

  test("--typed: wrapped statement sent, rows typed, query is the statement as given", async () => {
    const sent: string[] = [];
    install((q) => (sent.push(q), rowsResponse([{ [ROW]: LIVE_CELL }])));
    const r = await runCommand(sqlCommand, ["run", "select 1", "--typed", "--db", "testing_db"], { commandName: "sql", env: "dev" });
    expect(sent).toEqual([buildTypedSql("select 1")]);
    const data = r.envelope!.data as any;
    expect(data).toMatchObject({ action: "run", typed: true, query: "select 1", rowCount: 1 });
    expect(data.rows[0]).toMatchObject({ count: 1, b: true, j: { a: 1 }, big: "9007199254740993" });
  });

  test("--typed batch: every statement typed", async () => {
    install((q) => rowsResponse([{ [ROW]: q.includes("select 1") ? '{"a":1}' : '{"b":false}' }]));
    const r = await runCommand(sqlCommand, ["run", "select 1 as a; select false as b", "--typed", "--db", "testing_db"], { commandName: "sql", env: "dev" });
    const data = r.envelope!.data as any;
    expect(data.typed).toBe(true);
    expect(data.results.map((x: any) => x.rows)).toEqual([[{ a: 1 }], [{ b: false }]]);
  });
});
