// E14: `sql explain` refused a step's SQL with `#{…}` blocks (the server
// evaluates them), so a plan comparison needed a hand-rendered copy. The common
// forms are now rendered from --param; the rest are named, never guessed.
// Live (Test-Parth scratch method, 2026-12-16): #{QUOTE.SQL:x} reaches the
// database as the bind parameter :x (5 typed integer, a JSON list as '[1,2]'),
// #{x} is spliced as the value's text.
import { describe, expect, test } from "bun:test";
import { CliError } from "@belzabar/core";
import { errorCode as code } from "@belzabar/core/testing";
import sqlCommand from "../../commands/sql";
import { parseSqlParams, renderSpel, renderSpelOrThrow } from "../../lib/sql/spel-render";

const parse = (argv: string[]) => sqlCommand.parseArgs!(argv, {} as any) as any;

describe("parseSqlParams", () => {
  test("JSON values keep their type, anything else is text", () => {
    expect(parseSqlParams(["n=5", "b=true", "z=null", 'code="5"', "name=O'Brien", "f=1=1", "ids=[1,2]", "e="])).toEqual({
      n: 5,
      b: true,
      z: null,
      code: "5",
      name: "O'Brien",
      f: "1=1",
      ids: [1, 2],
      e: "",
    });
  });
  test("not name=value: SQL_PARAM_INVALID", () => {
    expect(code(() => parseSqlParams(["=5"]))).toBe("SQL_PARAM_INVALID");
    expect(code(() => parseSqlParams(["n"]))).toBe("SQL_PARAM_INVALID");
  });
});

describe("renderSpel", () => {
  test("#{QUOTE.SQL:x} becomes a literal; #{x} the value's text", () => {
    const r = renderSpel("where a = #{QUOTE.SQL:name} and b = #{ QUOTE.SQL : n } and c in (#{ids}) and #{filter} and d = #{QUOTE.SQL:z} and j = #{QUOTE.SQL:ids}", {
      name: "O'Brien",
      n: 5,
      ids: [1, 2],
      filter: "1=1",
      z: null,
    });
    expect(r.sql).toBe("where a = 'O''Brien' and b = 5 and c in ([1,2]) and 1=1 and d = NULL and j = '[1,2]'");
    expect(r.unrendered).toEqual([]);
    expect(r.rendered[0]).toEqual({ placeholder: "#{QUOTE.SQL:name}", as: "'O''Brien'" });
  });
  test("paths into a value", () => {
    expect(renderSpel("#{s.id} #{rows[1].name}", { s: { id: 7 }, rows: [{}, { name: "x" }] }).sql).toBe("7 x");
  });
  test("an expression or a missing value is left and named", () => {
    const r = renderSpel("limit #{n.size()} offset #{QUOTE.SQL:missing}", { n: [1] });
    expect(r.sql).toBe("limit #{n.size()} offset #{QUOTE.SQL:missing}");
    expect(r.unrendered.map((u) => u.placeholder)).toEqual(["#{n.size()}", "#{QUOTE.SQL:missing}"]);
    expect(r.unrendered[1]!.reason).toContain("no --param for 'missing'");
  });
  test("renderSpelOrThrow: SQL_SPEL_UNRENDERED lists every block it could not render", () => {
    let err: CliError | undefined;
    try {
      renderSpelOrThrow("a = #{a} and b = #{b.trim()}", { a: 1 });
    } catch (e) {
      err = e as CliError;
    }
    expect(err?.code).toBe("SQL_SPEL_UNRENDERED");
    expect(err?.message).toContain("Could not render 1 of 2");
    expect(err?.message).toContain("#{b.trim()}");
  });
});

describe("sql explain --param", () => {
  test("renders before the gates; statement stays as given, query is what is sent", () => {
    const p = parse(["explain", "select * from t where id = #{QUOTE.SQL:id} and #{f}", "--param", "id=5", "--param", "f=1=1"]);
    expect(p.query).toBe("EXPLAIN select * from t where id = 5 and 1=1");
    expect(p.explain.statement).toBe("select * from t where id = #{QUOTE.SQL:id} and #{f}");
    expect(p.explain.rendered).toHaveLength(2);
  });
  test("without --param: SQL_SPEL_UNRENDERED, not a bare read-only refusal", () => {
    expect(code(() => parse(["explain", "select * from t where id = #{QUOTE.SQL:id}"]))).toBe("SQL_SPEL_UNRENDERED");
  });
  test("a rendered write still passes the gates (a value cannot smuggle a statement)", () => {
    expect(code(() => parse(["explain", "select 1 where #{f}", "--param", "f=true; delete from t"]))).toBe("SQL_NOT_READ_ONLY");
    expect(code(() => parse(["explain", "select 1 where #{f}", "--analyze", "--param", "f=1=1) x; update t set a=1 --"]))).toBe("SQL_NOT_READ_ONLY");
  });
});
