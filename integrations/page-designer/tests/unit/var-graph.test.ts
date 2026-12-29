// `show --var-graph` called live variables dead and `show --find` returned 0
// for text the config contains: both looked only at a node's top-level string
// props, so `this.x`, `datatable.bindings`, `field.[options]`, `loop` and
// table cell layouts were invisible.
import { describe, expect, test } from "bun:test";
import show from "../../commands/show/index";
import { variableRefs } from "../../lib/config-walk";
import { errorVariables, findInCode, findKeys, searchNodes, varDetail } from "../../lib/extract";
import { parsePage } from "../../lib/parser/index";
import { buildVarGraph } from "../../lib/var-graph";
import { cleanInner, page, run, startFakePd } from "./helpers/fake-pd";
import { loadReal, REAL_FILES } from "./helpers/real";

const ID = "a0000000000000000000000000000011";
const v = (name: string) => ({ name, type: "Any", initialValue: null });

const inner = cleanInner({
  inputs: ["fromParent"],
  styles: ".onlyInStyles { color: red }",
  layout: {
    id: "__root", name: "div", props: {},
    children: [
      {
        id: "table", name: "exp-data-table",
        props: {
          datatable: { bindings: { "[items]": "this.rows" } },
          columns: [{
            key: "a",
            cellLayout: [{
              name: "span",
              props: { "[innerHTML]": "{%cellLabel%}" },
              events: { click: [["pageContext.clicked", "(function (data) { data.pageContext.assigned = data.pageContext.usedInCode; })"]] },
            }],
          }],
        },
      },
      { id: "field", name: "exp-form-field", props: {}, field: { "[options]": "{%choices | sort%}", "[(value)]": "{%picked%}" } },
      { id: "list", name: "div", loop: "this.loopRows", props: { "[isVisible]": "!${this.hidden} && {%flags.on%}.includes('quoted')" } },
    ],
  },
  variables: {
    generated: [],
    userDefined: [
      ...["rows", "cellLabel", "clicked", "assigned", "usedInCode", "choices", "picked", "loopRows", "hidden", "flags", "quoted",
        "unused", "row", "destructured", "fromParent", "body", "loading"].map(v),
      { name: "sum", from: ["body"], spec: "(function (params) { const { destructured } = params.pageContext; return 1; })" },
      { name: "effect", from: ["body"], sideEffect: true, spec: "(function () {})" },
    ],
  },
  httpRequests: {
    generated: [],
    userDefined: [{
      meta: { serviceCall: { callId: "c1", label: "Load", inputState: [] } },
      request: { url: "/rest/api/automation/chain/execute/x1", method: "POST", body: '{"a": {%body%}}' },
      handler: { success: [["{%rows%}", "get('$bodyJson')"]], inProgress: "pageContext.loading" },
      trigger: ["this.clicked"],
    }],
  },
});
const p = parsePage(page(ID, inner));
const graph = new Map(buildVarGraph(p).map((e) => [e.name, e]));
const g = (name: string) => graph.get(name)!;

describe("buildVarGraph readers and writers", () => {
  test("bindings below the top-level props are readers", () => {
    expect(g("rows").readByBindings).toEqual([{ nodeId: "table", tagName: "exp-data-table", prop: "datatable.bindings.[items]" }]);
    expect(g("cellLabel").readByBindings).toEqual([{ nodeId: "table", tagName: "exp-data-table", prop: "columns[0].cellLayout[0].props.[innerHTML]" }]);
    expect(g("choices").readByBindings).toEqual([{ nodeId: "field", tagName: "exp-form-field", prop: "field.[options]" }]);
    expect(g("loopRows").readByBindings).toEqual([{ nodeId: "list", tagName: "div", prop: "loop" }]);
    for (const name of ["hidden", "flags"]) expect(g(name).readByBindings).toEqual([{ nodeId: "list", tagName: "div", prop: "[isVisible]" }]);
  });

  test("handlers in a cell layout write; their code reads and assigns", () => {
    expect(g("clicked")).toMatchObject({ writtenByEvents: [{ nodeId: "table", event: "click" }], readByHttpTriggers: [{ callLabel: "Load", callIndex: 1 }] });
    expect(g("assigned")).toMatchObject({ writtenByEvents: [{ nodeId: "table", event: "click" }], noKnownReader: true, dead: false });
    expect(g("usedInCode").readByCode).toEqual([{ where: "event", name: "table", field: "props.columns[0].cellLayout[0].events.click[0][1]" }]);
  });

  test("[(value)] writes and reads; HTTP body and `pageContext.x` handlers count", () => {
    expect(g("picked").writtenByEvents).toEqual([{ nodeId: "field", event: "[(value)]" }]);
    expect(g("picked").readByBindings).toHaveLength(1);
    expect(g("body")).toMatchObject({ readByCode: [{ where: "http", name: "#1 Load", field: "request.body" }], derivedDependents: ["sum", "effect"] });
    expect(g("loading").writtenByHttp).toEqual([{ callLabel: "Load", callIndex: 1, on: "inProgress" }]);
  });
});

describe("dead vs no known reader", () => {
  test("dead only when nothing else mentions the name (`row` is not `rows`)", () => {
    const dead = [...graph.values()].filter((e) => e.dead).map((e) => e.name);
    expect(dead).toEqual(["unused", "row", "sum"]);
  });

  test("an unclassified mention is reported with its path", () => {
    expect(g("destructured")).toMatchObject({ dead: false, noKnownReader: true, mentionedAt: ["variables.userDefined[17].spec"] });
    expect(g("quoted")).toMatchObject({ dead: false, mentionedAt: ["layout.children[2].props.[isVisible]"] });
    expect(g("fromParent")).toMatchObject({ dead: false, mentionedAt: ["inputs[0]"] });
    expect(g("effect")).toMatchObject({ dead: false, noKnownReader: true, sideEffect: true });
    expect(g("rows")).not.toHaveProperty("noKnownReader");
  });

  test("on every real page a dead variable's name occurs only in its own entry", () => {
    for (const id of REAL_FILES) {
      const real = parsePage(loadReal(id));
      for (const { name } of buildVarGraph(real).filter((e) => e.dead)) {
        const copy = JSON.parse(real.rawConfigurationString) as { variables: Record<string, Array<{ name?: string }>> };
        for (const [k, list] of Object.entries(copy.variables)) copy.variables[k] = list.filter((e) => e.name !== name);
        expect(JSON.stringify(copy)).not.toMatch(new RegExp(`(?<![\\w$])${name.replace(/\$/g, "\\$")}(?![\\w$])`));
      }
    }
  });
});

describe("--var-detail and --http agree with the graph", () => {
  test("bindingReferences and writers of every binding form", () => {
    expect(varDetail(p, "rows")!.bindingReferences).toEqual(["binding", "http-handler"]);
    expect(varDetail(p, "loopRows")!.bindingReferences).toEqual(["binding"]);
    expect(varDetail(p, "usedInCode")!.bindingReferences).toEqual(["code"]);
    expect(varDetail(p, "loading")).toMatchObject({ bindingReferences: ["http-inProgress"], writers: [{ via: "http", callIndex: 1, on: "inProgress" }] });
    expect(varDetail(p, "picked")!.writers).toEqual([{ via: "binding", nodeId: "field", event: "[(value)]" }]);
    expect(varDetail(p, "unused")).toMatchObject({ bindingReferences: [] });
    expect(varDetail(p, "unused")).not.toHaveProperty("writers");
  });

  test("a name stored with a stray space is still found", () => {
    const spaced = parsePage(page(ID, cleanInner({
      layout: { id: "__root", name: "div", props: { "[a]": "{% spaced%}", "[b]": "this.spaced" }, children: [] },
      variables: { generated: [], userDefined: [v(" spaced")] },
    })));
    expect(buildVarGraph(spaced)[0]!.readByBindings.map((r) => r.prop)).toEqual(["[a]", "[b]"]);
  });

  test("on every real page", () => {
    for (const id of REAL_FILES) {
      const real = parsePage(loadReal(id));
      for (const [i, e] of buildVarGraph(real).entries()) {
        if (i % 12) continue; // each varDetail walks the whole config
        const d = varDetail(real, e.name)!;
        const used = e.readByBindings.length + e.readByCode.length + e.readByHttpTriggers.length + e.derivedDependents.length > 0;
        expect([id, e.name, d.bindingReferences.some((r) => !r.startsWith("http-") || r === "http-trigger")]).toEqual([id, e.name, used || e.writtenByHttp.length > 0 && d.bindingReferences.includes("binding")]);
        expect([id, e.name, !!d.writers]).toEqual([id, e.name, e.writtenByHttp.length + e.writtenByEvents.length + e.writtenByCode.length > 0]);
        const calls = (test: (c: (typeof real.httpRequests)[number]) => boolean) => real.httpRequests.filter(test).map((c) => c.index);
        const graph = (...on: string[]) => [...new Set(e.writtenByHttp.filter((w) => on.includes(w.on)).map((w) => w.callIndex))];
        expect(calls((c) => c.successMappings.some((m) => m.variable.split(/[.[]/)[0] === e.name))).toEqual(graph("success", "data"));
        expect(calls((c) => errorVariables(c).includes(e.name))).toEqual(graph("error"));
        expect(calls((c) => c.inProgressVar === e.name)).toEqual(graph("inProgress"));
        expect(calls((c) => c.triggers.includes(e.name))).toEqual([...new Set(e.readByHttpTriggers.map((t) => t.callIndex))]);
      }
    }
  });
});

describe("variableRefs", () => {
  test("reads, writes, and what is neither", () => {
    const refs = (s: string) => ({ reads: [...variableRefs(s).reads], writes: [...variableRefs(s).writes] });
    expect(refs("$api.setVariableValue('a', $api.getVariableValue('b'))")).toEqual({ reads: ["b"], writes: ["a"] });
    expect(refs("{%a%} = $event?.['x']")).toEqual({ reads: [], writes: ["a"] });
    expect(refs("pageContext.a == 1 && pageContext['b']")).toEqual({ reads: ["a", "b"], writes: [] });
    expect(refs("url.searchParams.get('a')")).toEqual({ reads: [], writes: [] });
  });
});

describe("--find covers the whole config", () => {
  test("nested bindings, styles, component inputs and keys are found", () => {
    expect(searchNodes(p, "cellLabel").matches).toEqual([expect.objectContaining({ id: "table", fields: ["props.columns[0].cellLayout[0].props.[innerHTML]"] })]);
    expect(searchNodes(p, "this.rows").matches[0]!.fields).toEqual(["props.datatable.bindings.[items]"]);
    expect(findInCode(p, "onlyInStyles")).toEqual([expect.objectContaining({ where: "styles" })]);
    expect(findInCode(p, "fromParent")).toContainEqual({ where: "other", name: "inputs", field: "inputs[0]", text: "fromParent" });
    expect(findKeys(p, "[items]")).toEqual([{ key: "[items]", count: 1, path: "layout.children[0].props.datatable.bindings.[items]" }]);
  });

  test("an exact component match also names the other nodes that contain the text", () => {
    const withText = structuredClone(inner) as any;
    withText.layout.children[2].props.title = "the span";
    withText.layout.children.push({ id: "s", name: "span", props: {} });
    expect(searchNodes(parsePage(page(ID, withText)), "span")).toMatchObject({ matches: [{ id: "s", match: "component" }], alsoIn: ["table", "list"] });
  });

  test("a query spanning lines and a match far into a long line show the match", () => {
    const code = parsePage(page(ID, cleanInner({ styles: `a\nb${"x".repeat(400)}needle` })));
    expect(findInCode(code, "a\nb")).toHaveLength(1);
    expect(findInCode(code, "needle")[0]).toMatchObject({ line: 2, text: expect.stringContaining("needle") });
  });

  test("hit / no hit equals a plain text search of the raw config, on every real page", () => {
    for (const id of REAL_FILES) {
      const real = parsePage(loadReal(id));
      const text = real.rawConfigurationString.replace(/\\[nrt]/g, " ").toLowerCase();
      const names = [...real.variables, ...real.derived].map((x) => x.name);
      for (const name of [...names, "getVariableValue", "cellLayout", "no-such-text-xyz"]) {
        const hits = searchNodes(real, name).matches.length + findInCode(real, name).length + findKeys(real, name).length;
        expect([id, name, hits > 0]).toEqual([id, name, text.includes(name.toLowerCase())]);
      }
    }
  });
});

test("pd show: JSON has dead; --find total 0 only when the text is absent; the human graph says why", async () => {
  const pd = startFakePd([page(ID, inner)]);
  try {
    const data = (await run(show, [ID, "--var-graph", "--find", "[items]", "--force"])).envelope!.data as any;
    expect(data.varGraph.find((e: any) => e.name === "unused").dead).toBe(true);
    expect(data.varGraph.find((e: any) => e.name === "rows").dead).toBe(false);
    expect(data.find).toMatchObject({ total: 1, matches: [], code: [], keys: [{ key: "[items]" }] });
    const lines: string[] = [];
    const ui = new Proxy({}, { get: () => (...a: unknown[]) => void lines.push(String(a[0])) });
    show.presentHuman!({ ok: true, data } as any, ui as any);
    expect(lines).toContain("  ? no known reader (mentioned at inputs[0])");
    expect(lines.filter((l) => l.includes("⚠ dead"))).toHaveLength(3);
  } finally {
    pd.restore();
  }
});
