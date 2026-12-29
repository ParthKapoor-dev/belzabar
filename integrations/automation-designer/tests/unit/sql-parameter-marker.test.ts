// E3: the server reads a lone `?` and `:name` as bind parameters (Spring
// NamedParameterJdbcTemplate) and fails with "given 1 parameters but expected
// 0" / "No value registered for key '6'". They are refused before sending,
// with the escapes proven live: `??` for the jsonb operators, `[1: 6]` for slices.
import { describe, expect, test } from "bun:test";
import { CliError } from "@belzabar/core";
import { errorCode as code } from "@belzabar/core/testing";
import sqlCommand from "../../commands/sql";
import { findParameterMarkers } from "../../lib/sql/read-only";

const parse = (argv: string[]) => sqlCommand.parseArgs!(argv, {} as any) as any;

describe("findParameterMarkers", () => {
  const MARKED: Array<[string, string]> = [
    ["select * from t where details ? 'k'", "?"],
    ["select details ?| array['a'] from t", "?"],
    ["select details ?& array['a'] from t", "?"],
    ["select (arr)[1:6] from t", ":6"],
    ["select :name", ":name"],
    ["select $$ ? $$", "?"], // the server's parser does not skip dollar quotes
  ];
  for (const [sql, marker] of MARKED) {
    test(`finds ${marker} in ${JSON.stringify(sql)}`, () => expect(findParameterMarkers(sql)[0]?.marker).toBe(marker));
  }
  const CLEAN = [
    "select * from t where details ?? 'k'",
    "select details ??| array['a'] from t",
    "select (arr)[1: 6] from t",
    "select (arr)[1\\:6] from t",
    "select now()::date, x::text from t",
    "select '?' as q, ':x' as c, \"a?b\" from t",
    "select 1 -- why?\n",
    "select 1 /* :x ? */",
    "select f(a := 2)",
    "select a[1:] from t", // `:]`: ']' is a separator
  ];
  for (const sql of CLEAN) {
    test(`clean: ${JSON.stringify(sql)}`, () => expect(findParameterMarkers(sql)).toEqual([]));
  }
});

// Every statement below ran live, spliced into a method's data.read step and through `ad sql
// run` alike: Spring's parser and the PostgreSQL driver each see parameters of their own.
describe("what the server accepts (live)", () => {
  const J = `'{"a":1}'::jsonb`;
  const FAILS: Array<[string, string]> = [
    ["SELECT $$d?$$ AS q", "?"],
    ["SELECT $t$d?$t$ AS q", "?"],
    ["SELECT E'a\\'?' AS q", "?"],
    ["SELECT E'a\\'b' AS q, 'x?' AS r", "?"], // the \\' puts the parser out of step for the rest
    ["SELECT 1 AS q /* a /* b */ c? */ , 2 AS r", "?"],
    [`SELECT ${J} ? 'a' AS q`, "?"],
    [`SELECT ${J} ?| array['a'] AS q`, "?"], // the driver's own "No value specified for parameter 1"
    [`SELECT ${J} ?& array['a'] AS q`, "?"],
    [`SELECT ${J} ??? 'a' AS q`, "?"],
    [`SELECT ${J} ??&array['a'] AS q`, "&array["],
    ["SELECT 6 &3 AS q", "&3"],
    ["SELECT 6 &id AS q FROM t", "&id"],
    ["SELECT $$a:b$$ AS q", ":b$$"],
    ["SELECT $$a&b$$ AS q", "&b$$"],
    [`SELECT $$it's ok$$ AS q, ${J} ?? 'a' AS r`, ":1}"],
    ["SELECT $1$?|$1$ AS q", "?"],
  ];
  for (const [sql, marker] of FAILS) test(`refused: ${sql}`, () => expect(findParameterMarkers(sql)[0]?.marker).toBe(marker));
  const RUNS = [
    "SELECT $$d??$$ AS q",
    "SELECT $$?|$$ AS q",
    "SELECT $$?&x$$ AS q",
    "SELECT $é$?|$é$ AS q",
    "SELECT $t$d'?'$t$ AS q",
    "SELECT $$it's ?$$ AS q",
    "SELECT $$a -- ?$$ AS q",
    "SELECT $$a /* ?$$ AS q",
    "SELECT E'a?' AS q",
    "SELECT E'a\\'??' AS q",
    "SELECT E'a\\'b' AS q, 'x' AS r",
    "SELECT E'\\\\?' AS q",
    "SELECT '\\' AS q, '?' AS r",
    "SELECT 'a''?' AS q",
    "SELECT U&'d?' AS q",
    "SELECT 1 AS q /* a /* b? */ c */ , 2 AS r",
    "SELECT 1 AS q /* a /* b */ c?| */ , 2 AS r",
    "SELECT 1 AS q /* it's ? */",
    `SELECT ${J} ??| array['a'] AS q`,
    `SELECT ${J} ??|array['a'] AS q`,
    `SELECT ${J} ??& array['a'] AS q`,
    `SELECT ${J} ??'a' AS q`,
    "SELECT 6 & id AS q FROM t",
    "SELECT 'a:b&c' AS q",
    `SELECT 1 AS a$b$, ${J} ?? 'a' AS b$b$`,
  ];
  for (const sql of RUNS) test(`passes: ${sql}`, () => expect(findParameterMarkers(sql)).toEqual([]));
});

describe("refused before sending, with the hint", () => {
  test("run / explain / update / insert", () => {
    for (const argv of [
      ["run", "select * from t where details ? 'k'"],
      ["run", "select (arr)[1:6] from t"],
      ["explain", "select * from t where details ? 'k'"],
      ["update", "update t set a = 1 where details ? 'k'", "--yes"],
      ["insert", "insert into t select * from s where details ? 'k'", "--yes"],
    ]) {
      expect(code(() => parse(argv))).toBe("SQL_PARAMETER_MARKER");
    }
    const messageOf = (sql: string): string => {
      try {
        parse(["run", sql]);
        return "";
      } catch (e) {
        return (e as CliError).message;
      }
    };
    const message = messageOf("select * from t where details ? 'k'");
    expect(message).toContain("'??'");
    expect(message).not.toContain("plain '…' string");
    expect(messageOf("select (arr)[1:6] from t")).toContain("arr[1: 6]");
    expect(messageOf("select 6 &id from t")).toContain("'& id'");
    // `??` inside $$…$$ would stay two question marks: the way out is a plain string
    expect(messageOf("select $$d?$$")).toContain("plain '…' string");
  });

  test("the escapes pass", () => {
    expect(parse(["run", "select * from t where details ?? 'k'"]).action).toBe("run");
    expect(parse(["update", "update t set a = arr[1: 2] where details ?? 'k'", "--yes"]).action).toBe("update");
  });
});
