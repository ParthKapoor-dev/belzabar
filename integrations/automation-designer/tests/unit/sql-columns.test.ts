// D8: `select 1 as a, 2 as a` returned one column and said nothing (a row is a JSON object).
import { describe, expect, test } from "bun:test";
import { duplicateColumns, duplicateKeys } from "../../lib/sql/columns";

/** The names found when the rows hold `keys`. */
const dup = (sql: string, ...keys: string[]) => duplicateColumns(sql, [Object.fromEntries(keys.map((k) => [k, "1"]))]);

describe("duplicateColumns: the outermost select list", () => {
  test("aliases, columns, function calls, quoted names", () => {
    expect(dup("select 1 as a, 2 as a, 3 as b", "a", "b")).toEqual(["a"]);
    expect(dup("select s.id, p.id from s join p on p.id = s.pid", "id")).toEqual(["id"]);
    expect(dup("select count(*), count(x) from t", "count")).toEqual(["count"]);
    expect(dup('select 1 as "schoolId", x "schoolId" from t', "schoolId")).toEqual(["schoolId"]);
    expect(dup("with q as (select 1 as a, 2 as a2) select A, coalesce(b, ',') a from q -- , a", "a")).toEqual(["a"]);
    expect(dup("select distinct on (a) a, b as a from t", "a")).toEqual(["a"]);
  });

  test("no false alarm", () => {
    expect(dup("select a, 'a' as b, (select a from u) as c, f(a, a) from t where a = 1 order by a", "a", "b", "c", "f")).toEqual([]);
    expect(dup('select a as "X", b as x from t', "X", "x")).toEqual([]);
    expect(dup("select x is not distinct from y, y from t", "?column?", "y")).toEqual([]);
    expect(dup("select a and b, b, case when a then b end, null from t", "?column?", "b", "case")).toEqual([]);
    expect(dup("select a::text, b from t union select b, a from t", "a", "b")).toEqual([]);
    expect(dup("values (1, 2)", "column1", "column2")).toEqual([]);
    expect(duplicateColumns("select 1 as a, 2 as a where false", [])).toEqual([]);
  });
});

test("duplicateKeys: top level of a row's JSON text only", () => {
  expect(duplicateKeys('{"a":1,"a":2,"b":{"c":1,"c":2},"t":"\\"a\\": {"}')).toEqual(["a"]);
  expect(duplicateKeys('{"a":1,"b":[{"a":1},{"a":2}]}')).toEqual([]);
});
