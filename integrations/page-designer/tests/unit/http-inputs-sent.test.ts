// `pd show --http --fields inputs` / `--http-detail`: what the request body really sends.
import { describe, expect, test } from "bun:test";
import { httpDetail, inputsOf } from "../../lib/extract";
import { bodyEntries } from "../../lib/parser/http-body";
import { parsePage } from "../../lib/parser/index";
import type { RawPageResponse } from "../../lib/types/wire";

const input = (fieldCode: string, bindingVariable: string | null = null, value: unknown = null) => ({ fieldCode, bindingVariable, value, isBinding: bindingVariable !== null });
const pageWith = (body: string, inputState: unknown[]) =>
  parsePage({
    id: "a0000000000000000000000000000001",
    name: "p",
    status: "DRAFT",
    configuration: JSON.stringify({
      httpRequests: { userDefined: [{ meta: { serviceCall: { label: "Search", callId: "c1", inputState } }, handler: { success: [], error: [] }, request: { url: "/x", method: "POST", body }, trigger: [] }] },
    }),
  } as unknown as RawPageResponse);

describe("inputsOf", () => {
  test("sent, not sent, literal null, text null, a value the metadata lacks, body-only", () => {
    const page = pageWith(
      '{"code": {%code%},"same": {%pageContext.same%},"stage": null,"map": "null","fixed": "true","form": {%requestEvent1.grade%},"extra": {%x%}}',
      [input("code", "{%code%}"), input("same", "{%same%}"), input("stage"), input("map"), input("fixed", null, true), input("form"), input("epStageId")],
    );
    const inputs = inputsOf(page.httpRequests[0]!);
    expect(inputs).toEqual([
      { fieldCode: "code", bindingVariable: "{%code%}", sent: true },
      { fieldCode: "same", bindingVariable: "{%same%}", sent: true },
      { fieldCode: "stage", bindingVariable: "", sent: true, sendsNull: true },
      { fieldCode: "map", bindingVariable: "", sent: true, bodyValue: '"null"' },
      { fieldCode: "fixed", bindingVariable: "true", sent: true },
      { fieldCode: "form", bindingVariable: "", sent: true, bodyValue: "{%requestEvent1.grade%}" },
      { fieldCode: "epStageId", bindingVariable: "", sent: false },
      { fieldCode: "extra", bindingVariable: "{%x%}", sent: true, bodyOnly: true },
    ]);
    expect(httpDetail(page, 1)!.inputBindings).toEqual(inputs);
  });

  test("an unreadable body makes no claim", () => {
    expect(inputsOf(pageWith("{%payload%}", [input("a")]).httpRequests[0]!)).toEqual([{ fieldCode: "a", bindingVariable: "" }]);
  });
});

describe("bodyEntries", () => {
  const keys = (body: string | null) => {
    const e = bodyEntries(body);
    return e && [...e.keys()];
  };

  test("commas, braces and quoted keys inside values are not keys", () => {
    const body = `{"a": (function(){
      const o = {"x": 1, y: [2, 3]}; // it's "b": 1, }
      /* "c": } */
      return o.x > 1 ? "}," : \`\${ {k: "}"}.k },\`;
    })(),"b": {%v%}?.[0]?.id || {%w%},"re": {%s%}.replace(/[/"},]/g, ""),"half": {%n%} / 2,"last": ["p", "q"] }`;
    expect(keys(body)).toEqual(["a", "b", "re", "half", "last"]);
    expect(bodyEntries(body)!.get("half")).toBe("{%n%} / 2");
  });

  test("empty object; not an object literal, unquoted key or cut off → null", () => {
    expect(keys("{}")).toEqual([]);
    expect(keys("{ }")).toEqual([]);
    for (const b of [null, "", "{%payload%}", "[1]", "{a: 1}", '{"a": (1', '{"a": 1} x']) expect(keys(b)).toBeNull();
  });
});
