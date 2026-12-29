// L9: the binding function that fills a variable (a node's event handler,
// also inside a table's cell layout) and editor-generated variables are
// searched by `show --find` and shown by `--var-detail`. Over the real Student
// Application page, whose derived `checkEligibilityPrograms` is a `return []`
// stub that a button's click handler fills (and an HTTP body sends).
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rmSync } from "fs";
import { join } from "path";
import { BELZ_CONFIG_DIR } from "@belzabar/core";
import show from "../../commands/show/index";
import { walkConfig } from "../../lib/config-walk";
import { findInCode, varDetail } from "../../lib/extract";
import { parsePage } from "../../lib/parser/index";
import { ENV, run, startFakePd, type FakePd } from "./helpers/fake-pd";
import { loadReal } from "./helpers/real";
import type { RawPageResponse } from "../../lib/types/wire";

const APP = "4cba8f39eb92d136694dadc4e7f2a811";
const real = parsePage(loadReal(APP));
const STUB = "checkEligibilityPrograms";
const BUTTON = "__node_id_16099_549707_361712_938538";
const NAV = "$$navigationUrl706891599441_91375801613";

describe("walkConfig handlers", () => {
  test("a layout node's handler names the variable it fills, with its code", () => {
    const h = walkConfig(real).handlers.find((x) => x.variable === STUB);
    expect(h).toMatchObject({ nodeId: BUTTON, component: "button", event: "click", field: "events.click[3]", target: `this.${STUB}` });
    expect(h!.code[0]).toContain("selectedApplicableChoices");
  });

  test("handlers inside a table's cell layout belong to the table node", () => {
    const h = walkConfig(real).handlers.find((x) => x.field.startsWith("props.columns["));
    expect(h).toMatchObject({ component: "exp-data-table", field: expect.stringMatching(/cellLayout\[\d+\].*events\./) });
  });
});

describe("varDetail", () => {
  test("a derived stub lists the handler that fills it (writers)", () => {
    const d = varDetail(real, STUB)!;
    expect(d.spec).toMatch(/return \[\];/);
    expect(d.writers).toEqual([expect.objectContaining({ via: "event", nodeId: BUTTON, field: "events.click[3]" })]);
    expect((d.writers![0] as { code: string[] }).code[0]).toContain("eligibilityData");
  });

  test("HTTP writers are listed too; nothing writes → no writers key", () => {
    const call = real.httpRequests.find((c) => c.successMappings.length > 0)!;
    const target = call.successMappings[0]!.variable;
    expect(varDetail(real, target)!.writers).toContainEqual(expect.objectContaining({ via: "http", callIndex: call.index, on: "success" }));
    const unwritten = real.derived.find((d) => !varDetail(real, d.name)!.writers)!;
    expect(varDetail(real, unwritten.name)).not.toHaveProperty("writers");
  });

  test("a generated variable (a link's URL builder) is shown with its spec", () => {
    expect(varDetail(real, NAV)).toMatchObject({ kind: "generated", type: "String", from: ["studentIdFromAddStudentChild"], spec: expect.stringContaining("studentdetails?") });
  });
});

describe("findInCode", () => {
  test("event handler code is searched: the match names the variable and the node", () => {
    const hits = findInCode(real, "selectedApplicableChoices").filter((m) => m.name === STUB);
    expect(hits[0]).toMatchObject({ where: "event", nodeId: BUTTON, field: "events.click[3][1]", line: expect.any(Number) });
  });

  test("one search by the variable's name finds its filler and the HTTP body that sends it", () => {
    const hits = findInCode(real, STUB);
    expect(hits).toContainEqual(expect.objectContaining({ where: "event", field: "events.click[3][0]", text: `this.${STUB}` }));
    expect(hits).toContainEqual(expect.objectContaining({ where: "http", field: "request.body", text: expect.stringContaining(`{%${STUB}%}`) }));
  });

  test("generated variable code is searched", () => {
    expect(findInCode(real, "studentdetails?")).toContainEqual(expect.objectContaining({ where: "generated", name: NAV, field: "spec" }));
  });
});

describe("pd show over the fake server", () => {
  let pd: FakePd;
  beforeEach(() => {
    rmSync(join(BELZ_CONFIG_DIR, "cache", "pages", ENV), { recursive: true, force: true });
    pd = startFakePd([{ ...loadReal(APP), referenceId: null } as RawPageResponse]);
  });
  afterEach(() => pd.restore());

  test("--var-detail carries writers; --find returns the handler line", async () => {
    const detail = (await run(show, [APP, "--var-detail", STUB, "--force"])).envelope!.data as any;
    expect(detail.varDetail.writers[0]).toMatchObject({ via: "event", nodeId: BUTTON });
    const found = (await run(show, [APP, "--find", "selectedApplicableChoices", "--force"])).envelope!.data as any;
    expect(found.find.code).toContainEqual(expect.objectContaining({ where: "event", name: STUB, nodeId: BUTTON }));
    expect(found.find.total).toBe(found.find.matches.length + found.find.code.length);
  });
});
