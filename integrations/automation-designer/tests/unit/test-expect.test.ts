// `ad test --expect` expressions and the test-case assertion encoding
// (advance-mode SpEL `#{out} op literal`, api-endpoints.md §8.5).
import { describe, expect, test } from "bun:test";
import {
  assertOp,
  assertionExpression,
  assertionFromExpectation,
  assertionFromWire,
  assertionToWire,
  evaluateExpectation,
  expectationFromAssertion,
  legacyAssertionProblem,
  parseExpectation,
} from "../../lib/test-cases/expect";

const run = (outputs: Record<string, unknown>, e: string) => evaluateExpectation(outputs, parseExpectation(e));

describe("parseExpectation", () => {
  test.each([
    ["out=Hello World", "eq", "Hello World"],
    ["out!=x", "neq", "x"],
    ["out~=Wor", "contains", "Wor"],
    ["count>=3", "ge", 3],
    ["count<=3", "le", 3],
    ["count>3", "gt", 3],
    ["count<3", "lt", 3],
    ["flag=true", "eq", true],
    ["n=null", "eq", null],
    ["obj={\"a\":1}", "eq", { a: 1 }],
    ["s='42'", "eq", "42"],
    ["s=", "eq", ""],
  ])("%s", (src, op, expected) => {
    const e = parseExpectation(src);
    expect(e.op).toBe(op as any);
    expect(e.expected).toEqual(expected);
  });

  test("path into a JSON output", () => {
    expect(parseExpectation("res.rows[0].id=7").path).toEqual(["rows", 0, "id"]);
  });

  test("bad input fails with INVALID_EXPECTATION", () => {
    for (const bad of ["=x", "out", "1out=x", "n>abc"]) {
      expect(() => parseExpectation(bad)).toThrow(expect.objectContaining({ code: "INVALID_EXPECTATION" }));
    }
  });
});

describe("evaluateExpectation", () => {
  const out = { greetingOut: "Hello World", count: "42", json: '{"rows":[{"id":7}],"ok":true}', arr: "[1,2,3]", nul: null };

  test("text outputs compare to typed values", () => {
    expect(run(out, "greetingOut=Hello World").pass).toBe(true);
    expect(run(out, "count=42").pass).toBe(true); // "42" (wire text) == 42
    expect(run(out, "count='42'").pass).toBe(true);
    expect(run(out, "count>41").pass).toBe(true);
    expect(run(out, "count<=41").pass).toBe(false);
    expect(run(out, "greetingOut!=Hello").pass).toBe(true);
    expect(run(out, "greetingOut~=World").pass).toBe(true);
    expect(run(out, "nul=null").pass).toBe(true);
  });

  test("JSON outputs: whole value, path, contains", () => {
    expect(run(out, 'json={"ok":true,"rows":[{"id":7}]}').pass).toBe(true);
    expect(run(out, "json.rows[0].id=7").pass).toBe(true);
    expect(run(out, "json.ok=true").pass).toBe(true);
    expect(run(out, "arr~=2").pass).toBe(true);
    expect(run(out, "arr~=9").pass).toBe(false);
  });

  test("a double-quoted value is a JSON string: quotes, backslashes and line breaks are decoded (B8)", () => {
    const said = { msg: 'Say "hi"', esc: 'Say \\"hi\\"', path: "C:\\tmp", two: "a\nb" };
    expect(parseExpectation('msg="Say \\"hi\\""').expected).toBe('Say "hi"');
    expect(run(said, 'msg="Say \\"hi\\""').pass).toBe(true); // the correct text passes
    expect(run(said, 'esc="Say \\"hi\\""').pass).toBe(false); // the still-escaped text fails
    expect(run(said, 'path="C:\\\\tmp"').pass).toBe(true);
    expect(run(said, 'two="a\\nb"').pass).toBe(true);
    // single quotes stay as typed
    expect(run(said, "esc='Say \\\"hi\\\"'").pass).toBe(true);
  });

  test("a quoted JSON text matches the output wi-impl parsed from that text ('{}' vs {})", () => {
    // the wire's text '{}' / '[1,2]' is parsed into an object / list before comparing
    const parsed = { obj: {}, list: [1, 2], o: { a: 1 } };
    expect(run(parsed, "obj='{}'").pass).toBe(true);
    expect(run(parsed, 'obj="{}"').pass).toBe(true);
    expect(run(parsed, "list='[1,2]'").pass).toBe(true);
    expect(run(parsed, "o='{\"a\":1}'").pass).toBe(true);
    expect(run(parsed, "o='{\"a\":2}'").pass).toBe(false);
    expect(run(parsed, "obj='x'").pass).toBe(false);
    expect(run(parsed, "obj!='{}'").pass).toBe(false);
  });

  test("failures carry a reason", () => {
    const r = run(out, "greetingOut=Hello Mars");
    expect(r).toMatchObject({ pass: false, actual: "Hello World" });
    expect(r.reason).toContain("Hello Mars");
    expect(run(out, "missing=1").reason).toContain("not in the result");
    expect(run(out, "json.rows[5].id=1").reason).toContain("not found");
    expect(run(out, "greetingOut>1").reason).toBe("actual value is not a number");
  });
});

describe("assertions ↔ SpEL (UI encoding)", () => {
  test("scalar values; strings quoted with '' escapes", () => {
    const a = assertionFromExpectation(parseExpectation("greetingOut=O'Brien"));
    expect(assertionExpression(a)).toBe("#{greetingOut} eq 'O''Brien'");
    expect(assertionToWire(a)).toEqual({ mode: "advance", conditionExpression: "#{greetingOut} eq 'O''Brien'", conditions: null });
    expect(assertionExpression(assertionFromExpectation(parseExpectation("n>5")))).toBe("#{n} gt 5");
    expect(assertionExpression(assertionFromExpectation(parseExpectation("n='5'")))).toBe("#{n} eq '5'");
    // the forms the server evaluates (`neq` and infix `contains` score ERROR there)
    expect(assertionExpression(assertionFromExpectation(parseExpectation("b!=false")))).toBe("#{b} ne false");
    expect(assertionExpression(assertionFromExpectation(parseExpectation("rows~=O'Neil")))).toBe("#{rows.toString()}.contains('O''Neil') eq true");
    expect(assertionExpression(assertionFromExpectation(parseExpectation("rows.size()=3")))).toBe("#{rows.size()} eq 3");
    expect(assertionExpression(assertionFromExpectation(parseExpectation("rows[0].label=alpha")))).toBe("#{rows[0].label} eq 'alpha'");
  });

  test("UI-unsupported shapes are refused", () => {
    for (const bad of ["a.b-c=1", "n>=1", "o={\"a\":1}"]) {
      expect(() => assertionFromExpectation(parseExpectation(bad))).toThrow(expect.objectContaining({ code: "INVALID_ASSERTION" }));
    }
    // the hint must not suggest the out.path form the error just refused
    let msg = "";
    try {
      assertionFromExpectation(parseExpectation("a.b-c=1"));
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain("Invalid assertion");
    expect(msg).toContain("out.size()=n");
  });

  test("read back: structured when parseable, raw otherwise", () => {
    expect(assertionFromWire({ mode: "advance", conditionExpression: "#{greetingOut.toString()}.contains('O''Brien') eq true" })).toEqual({
      output: "greetingOut",
      op: "contains",
      expected: "O'Brien",
    });
    expect(assertionFromWire({ mode: "advance", conditionExpression: "#{n} ne 5" })).toEqual({ output: "n", op: "neq", expected: 5 });
    expect(assertionFromWire({ mode: "advance", conditionExpression: "#{rows.size()} eq 19" })).toEqual({ output: "rows.size()", op: "eq", expected: 19 });
    expect(assertionFromWire({ mode: "advance", conditionExpression: "#{rows[0].c} eq 'x'" })).toEqual({ output: "rows[0].c", op: "eq", expected: "x" });
    expect(assertionFromWire({ mode: "advance", conditionExpression: "#{n} gt -1.5" })).toEqual({ output: "n", op: "gt", expected: -1.5 });
    expect(assertionFromWire({ mode: "advance", conditionExpression: "#{a} eq #{b}" })).toEqual({ expression: "#{a} eq #{b}" });
    expect(assertionFromWire({ mode: "basic", conditionExpression: "#{a} eq 'x'", conditions: '[{"x":1}]' })).toEqual({
      expression: "#{a} eq 'x'",
      mode: "basic",
      conditions: [{ x: 1 }],
    });
  });

  test("a structured assertion evaluates like --expect", () => {
    const e = expectationFromAssertion({ output: "greetingOut", op: "eq", expected: "Hello World" });
    expect(evaluateExpectation({ greetingOut: "Hello World" }, e).pass).toBe(true);
    const q = expectationFromAssertion({ output: "n", op: "eq", expected: "42" });
    expect(evaluateExpectation({ n: 42 }, q).pass).toBe(true);
  });
});

describe("feedback fixes: list contains, .size(), empty outputs, legacy stored forms", () => {
  const rows = [{ label: "alpha O'Neil" }, { label: "beta" }];
  test("~= on a list matches text inside an item (was: only an item equal to the text)", () => {
    expect(run({ rows }, "rows~=O'Neil").pass).toBe(true);
    expect(run({ rows: ["1397726,O'Neil,121 Brookwood Dr"] }, "rows~=Brookwood").pass).toBe(true);
    expect(run({ rows }, "rows~=gamma").pass).toBe(false);
  });

  test(".size() on a list, on JSON text and after a path", () => {
    expect(run({ rows }, "rows.size()=2").pass).toBe(true);
    expect(run({ rows: JSON.stringify(rows) }, "rows.size()>1").pass).toBe(true);
    expect(run({ rows }, "rows[0].label.size()=12").pass).toBe(true);
    const bad = run({ n: 5 }, "n.size()=1");
    expect(bad.pass).toBe(false);
    expect(bad.reason).toContain("no size");
  });

  test("a stored path / .size() assertion evaluates locally", () => {
    const a = assertionFromExpectation(parseExpectation("rows.size()=2"));
    expect(evaluateExpectation({ rows }, expectationFromAssertion(a)).pass).toBe(true);
    const b = assertionFromExpectation(parseExpectation("rows[1].label=beta"));
    expect(evaluateExpectation({ rows }, expectationFromAssertion(b)).pass).toBe(true);
    const c = assertionFromWire({ conditionExpression: "#{rows.toString()}.contains('O''Neil') eq true" });
    expect(evaluateExpectation({ rows }, expectationFromAssertion(c as Parameters<typeof expectationFromAssertion>[0])).pass).toBe(true);
  });

  test("an empty or null output (no testResult on the wire, read as null) equals '' and null", () => {
    expect(run({ reason: null }, "reason=").pass).toBe(true);
    expect(run({ reason: null }, "reason=''").pass).toBe(true);
    expect(run({ reason: null }, "reason=null").pass).toBe(true);
    expect(run({ reason: null }, "reason=x").pass).toBe(false);
  });

  test("the neq / infix contains forms earlier versions stored are flagged", () => {
    expect(legacyAssertionProblem(assertionFromWire({ conditionExpression: "#{count} neq 5" }))).toContain("`ne`");
    expect(legacyAssertionProblem(assertionFromWire({ conditionExpression: "#{rows} contains 'enrp'" }))).toContain(".contains('v') eq true");
    expect(legacyAssertionProblem(assertionFromWire({ conditionExpression: "#{count} ne 5" }))).toBeNull();
    expect(legacyAssertionProblem(assertionFromWire({ conditionExpression: "#{a} eq #{b}" }))).toBeNull();
  });
});

// K12: "does not contain", and list / {} equality, in the forms the server's own
// test route scored PASS/FAIL correctly (live 2026-11-26).
describe("does not contain; list and {} equality", () => {
  const stored = (s: string) => assertionExpression(assertionFromExpectation(parseExpectation(s)));

  test("!~= parses, evaluates and is stored as contains(…) eq false", () => {
    expect(parseExpectation("out!~=zzz")).toMatchObject({ output: "out", op: "notContains", expected: "zzz" });
    expect(run({ out: "Hello x" }, "out!~=zzz").pass).toBe(true);
    expect(run({ out: "Hello x" }, "out!~=Hello").pass).toBe(false);
    expect(run({ out: ["a", "b"] }, "out!~=q").pass).toBe(true);
    expect(run({ out: ["a", "b"] }, "out!~=a").pass).toBe(false);
    expect(stored("out!~=O'Neil")).toBe("#{out.toString()}.contains('O''Neil') eq false");
    expect(assertionFromWire({ conditionExpression: "#{out.toString()}.contains('O''Neil') eq false" })).toEqual({ output: "out", op: "notContains", expected: "O'Neil" });
  });

  test("a list or {} is stored as #{out.toString()} eq|ne '<compact JSON>' and reads back structured", () => {
    expect(stored('list=["a","b"]')).toBe(`#{list.toString()} eq '["a","b"]'`);
    expect(stored("list!=[]")).toBe("#{list.toString()} ne '[]'");
    expect(stored("obj={}")).toBe("#{obj.toString()} eq '{}'");
    expect(stored(`items=[{"label":"O'Neil"}]`)).toBe(`#{items.toString()} eq '[{"label":"O''Neil"}]'`);
    expect(assertionFromWire({ conditionExpression: `#{items.toString()} eq '[{"label":"O''Neil"}]'` })).toEqual({
      output: "items",
      op: "eq",
      expected: [{ label: "O'Neil" }],
    });
    expect(assertionFromWire({ conditionExpression: "#{obj.toString()} ne '{}'" })).toEqual({ output: "obj", op: "neq", expected: {} });
    // other toString() comparisons stay raw
    expect(assertionFromWire({ conditionExpression: "#{s.toString()} eq 'abc'" })).toEqual({ expression: "#{s.toString()} eq 'abc'" });
    expect(assertionFromWire({ conditionExpression: `#{l.toString()} eq '[ "a" ]'` })).toEqual({ expression: `#{l.toString()} eq '[ "a" ]'` });
  });

  test("stored list / {} assertions evaluate locally like the server", () => {
    const ev = (outputs: Record<string, unknown>, s: string) =>
      evaluateExpectation(outputs, expectationFromAssertion(assertionFromExpectation(parseExpectation(s)))).pass;
    expect(ev({ list: ["a", "b"] }, 'list=["a","b"]')).toBe(true);
    expect(ev({ list: ["a", "b"] }, 'list=["b","a"]')).toBe(false);
    expect(ev({ list: '["a","b"]' }, 'list=["a","b"]')).toBe(true);
    expect(ev({ list: [] }, "list=[]")).toBe(true);
    expect(ev({ list: ["a"] }, "list!=[]")).toBe(true);
    expect(ev({ obj: {} }, "obj={}")).toBe(true);
    expect(ev({ obj: { k: 1 } }, "obj={}")).toBe(false);
    // the test route leaves an empty list / object without a value (read as null)
    expect(ev({ list: null }, "list=[]")).toBe(true);
    expect(ev({ obj: null }, "obj={}")).toBe(true);
    expect(ev({ list: null }, "list!=[]")).toBe(false);
    expect(run({ s: null }, "s='[]'").pass).toBe(false);
  });

  test("a non-empty object, or a list with another operator, is refused", () => {
    for (const [bad, why] of [
      ['o={"programs":{}}', "Java map"],
      ['l~=["a"]', "= or != only"],
      ["l!~=[]", "= or != only"],
    ] as const) {
      expect(() => assertionFromExpectation(parseExpectation(bad))).toThrow(expect.objectContaining({ code: "INVALID_ASSERTION", message: expect.stringContaining(why) }));
    }
  });
});

test("an op named like an Object.prototype member is unknown", () => {
  expect(assertOp("ne")).toBe("neq");
  for (const op of ["constructor", "toString"]) expect(assertOp(op)).toBeNull();
});
