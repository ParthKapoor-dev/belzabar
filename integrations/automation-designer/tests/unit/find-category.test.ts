// `ad find --category X` returned only a count, `--raw` ignored
// --category, `ad categories` had no filter, and a deleted method stayed in
// the cached index until `--refresh`. Real "Example services" listing fixture.
import { describe, expect, test } from "bun:test";
import { fakeFetch, fixture, respond, runCommand, withTempEnvConfig } from "@belzabar/core/testing";
import findCommand from "../../commands/find/index";
import categoriesCommand from "../../commands/categories/index";
import * as v2 from "../../lib/api/v2";
import servicesCommand from "../../commands/services/index";
import { addMethodToIndex, dropMethodIndex, loadOrBuildMethodFinderIndex, type MethodFinderIndex } from "../../lib/method-finder";
import { finderIndexStore } from "@belzabar/core";
import { METHOD_FINDER_INDEX } from "@belzabar/core/platform";

const FIX = `${import.meta.dir}/../fixtures`;
const CAT = "4423ad307059bc3fc6859804c9bd12e0"; // "Example services"
const OTHER = "4c1eb487ee7f4be7c4bfb246809bce25";
const ENVS = { envs: { "t-dev": { url: "https://t.test" } }, activeEnv: "t-dev" };
const GONE = "48e5d8bec3f5d7b5d689914d3b36aed8";

function routes() {
  return {
    "GET /rest/api/automation/services*": respond({
      json: {
        result: [
          { id: 40, uuid: `${CAT}    `, name: "Example services", label: "Example services" },
          { id: 15, uuid: OTHER, name: "Schools" },
        ],
      },
    }),
    [`GET /rest/api/automation/methods?categoryUuid=${CAT}*`]: fixture(`${FIX}/callers/methods-example-services.json`),
    [`GET /rest/api/automation/methods?categoryUuid=${OTHER}*`]: respond({ json: { methodList: [] } }),
    // a deleted method: V2 answers 200 + empty body
    [`GET /rest/api/automation/chain/v2/${GONE}*`]: respond({ text: "" }),
  };
}

/** The live server: a listing that does not say which category the caller is in omits every scoped method. */
function scopedListing(req: Request) {
  const row = (uuid: string, name: string, scope: string, automationState = "PUBLISHED") =>
    ({ uuid, aliasName: name, automationState, scope, automationApiUuid: `${uuid.slice(0, 31)}f`, jsonDefinition: JSON.stringify({ name, services: [] }) });
  const all = [
    row("1".repeat(32), "open.one", "UNRESTRICTED"),
    row("2".repeat(32), "inner.all", "INTERNAL_ALL_SERVICE"),
    row("3".repeat(32), "inner.own", "INTERNAL_SERVICE", "DRAFT"),
  ];
  const from = new URL(req.url).searchParams.get("currentCategoryUuid");
  return respond({ json: { methodList: all.filter((m) => m.scope === "UNRESTRICTED" || from === OTHER) } });
}

describe("methods with an internal scope", () => {
  const scoped = () => ({
    ...routes(),
    [`GET /rest/api/automation/methods?categoryUuid=${OTHER}*`]: scopedListing,
    "GET /rest/api/automation-systems/Schools/automation-apis": respond({ json: [{ uri: "open.one", uuid: "a".repeat(32), serviceChainId: 5, state: "PUBLISHED" }] }),
  });

  test("find lists them (drafts too) and says their scope", async () => {
    using _cfg = withTempEnvConfig(ENVS);
    using _ff = fakeFetch(scoped()).install();
    const r = await runCommand(findCommand, ["--exact", "inner.all", "inner.own", "open.one", "--refresh"], { env: "t-dev" });
    const results = (r.envelope?.data as any).results;
    expect(results.map((x: any) => x.found)).toEqual([true, true, true]);
    expect(results.map((x: any) => x.methods[0].scope)).toEqual(["INTERNAL_ALL_SERVICE", "INTERNAL_SERVICE", undefined]);
    const s = (await runCommand(findCommand, ["inner.all"], { env: "t-dev" })).envelope?.data as any;
    expect(s.matches[0]).toMatchObject({ name: "inner.all", scope: "INTERNAL_ALL_SERVICE" });
  });

  test("an index from before they were listed is rebuilt, not reused", async () => {
    using _cfg = withTempEnvConfig(ENVS);
    using _ff = fakeFetch(scoped()).install();
    const { index } = await loadOrBuildMethodFinderIndex({ refresh: true });
    await finderIndexStore<MethodFinderIndex>(METHOD_FINDER_INDEX).save({ ...index, schemaVersion: 2, methods: [] });
    const r = await runCommand(findCommand, ["--exact", "inner.all"], { env: "t-dev" });
    expect((r.envelope?.data as any).results[0].found).toBe(true);
  });

  test("ad services <category> adds the published ones from the index; without an index it says they are missing", async () => {
    using _cfg = withTempEnvConfig(ENVS);
    using _ff = fakeFetch(scoped()).install();
    await dropMethodIndex("t-dev");
    const before = await runCommand(servicesCommand, ["Schools"], { env: "t-dev" });
    expect((before.envelope?.data as any).total).toBe(1);
    expect(JSON.stringify(before.envelope?.meta.warnings)).toContain("internal scope");
    await loadOrBuildMethodFinderIndex({ refresh: true });
    const after = (await runCommand(servicesCommand, ["Schools"], { env: "t-dev" })).envelope?.data as any;
    expect(after.methods.map((m: any) => [m.method, m.scope])).toEqual([["inner.all", "INTERNAL_ALL_SERVICE"], ["open.one", undefined]]);
  });
});

describe("ad find --category", () => {
  test("without a query lists the category's methods (name prefix, id or uuid)", async () => {
    using _cfg = withTempEnvConfig(ENVS);
    using _ff = fakeFetch(routes()).install();
    await runCommand(findCommand, ["--refresh"], { env: "t-dev" });
    for (const ref of ["example", "40", CAT]) {
      const r = await runCommand(findCommand, ["--category", ref, "--limit", "5"], { env: "t-dev" });
      const d = r.envelope?.data as any;
      expect(d.categories.map((c: any) => c.name)).toEqual(["Example services"]);
      expect(d.totalMethods).toBe(12);
      expect(d.methods).toHaveLength(5);
      expect(d.methods[0]).toMatchObject({ category: "Example services" });
      expect(d.methods[0].uuid).toMatch(/^[0-9a-f]{32}$/);
    }
    // no --category: counts only, as before
    expect((await runCommand(findCommand, [], { env: "t-dev" })).envelope?.data).not.toHaveProperty("methods");
  });

  test("F8: --fields serviceId,serviceUuid reads the ids a PD page stores from the API contract", async () => {
    using _cfg = withTempEnvConfig(ENVS);
    using _ff = fakeFetch({
      ...routes(),
      "GET /rest/api/automation-systems/Example%20services/automation-apis/Blank%20method": respond({
        json: { id: 4850, serviceChainId: 4693, serviceChainUID: "4BD3EEDB07E1DB50FF59A4709366D025  " },
      }),
      "GET /rest/api/automation-systems/*": respond({ json: {} }),
    }).install();
    const r = await runCommand(findCommand, ["--category", "Example services", "--fields", "name,serviceId,serviceUuid", "--refresh"], { env: "t-dev" });
    const methods = (r.envelope?.data as any).methods as Array<Record<string, unknown>>;
    expect(methods.find((m) => m.name === "Blank method")).toEqual({ name: "Blank method", serviceId: 4693, serviceUuid: "4bd3eedb07e1db50ff59a4709366d025" });
    expect(methods.find((m) => m.name !== "Blank method")).toMatchObject({ serviceIdNote: expect.stringContaining("no service chain id") });
    // not picked → no contract reads
    const plain = await runCommand(findCommand, ["--category", "Example services", "--fields", "name"], { env: "t-dev" });
    expect(JSON.stringify(plain.envelope?.data)).not.toContain("serviceId");
  });

  test("--raw is scoped by --category", async () => {
    using _cfg = withTempEnvConfig(ENVS);
    using _ff = fakeFetch(routes()).install();
    const r = await runCommand(findCommand, ["--category", "Schools", "--raw", "--refresh"], { env: "t-dev" });
    const raw = (r.envelope?.data as any).raw;
    expect(raw.index.categories.map((c: any) => c.name)).toEqual(["Schools"]);
    expect(raw.index.methods).toEqual([]);
    const q = await runCommand(findCommand, ["a", "--category", "Schools", "--raw"], { env: "t-dev" });
    expect((q.envelope?.data as any).raw.index.methods).toEqual([]);
  });

  test("a method whose V2 read is METHOD_NOT_FOUND leaves the cached index at once", async () => {
    using _cfg = withTempEnvConfig(ENVS);
    using _ff = fakeFetch(routes()).install();
    await runCommand(findCommand, ["--refresh"], { env: "t-dev" });
    const before = await runCommand(findCommand, ["--category", "40", "--limit", "50"], { env: "t-dev" });
    expect((before.envelope?.data as any).methods.map((m: any) => m.uuid)).toContain(GONE);
    await expect(v2.fetchRawMethod(GONE)).rejects.toMatchObject({ code: "METHOD_NOT_FOUND" });
    const after = await runCommand(findCommand, ["--category", "40", "--limit", "50"], { env: "t-dev" });
    const d = after.envelope?.data as any;
    expect(d.cache.source).toBe("cache");
    expect(d.methods.map((m: any) => m.uuid)).not.toContain(GONE);
    expect(d.totalMethods).toBe(11);
    expect(d.categories[0].methods).toBe(11);
  });
});

describe("a method wi-impl created is in the cached index at once", () => {
  test("addMethodToIndex (called by ad create) → find --category lists it", async () => {
    using _cfg = withTempEnvConfig(ENVS);
    using _ff = fakeFetch(routes()).install();
    await runCommand(findCommand, ["--refresh"], { env: "t-dev" });
    const NEW = "4fffffffffffffffffffffffffffffff";
    await addMethodToIndex("t-dev", { uuid: NEW, name: "belz_tst_new", categoryUuid: OTHER, categoryName: "Schools", summary: "s" });
    await addMethodToIndex("t-dev", { uuid: NEW, name: "belz_tst_new", categoryUuid: OTHER, categoryName: "Schools" }); // idempotent
    const d = (await runCommand(findCommand, ["--category", "Schools"], { env: "t-dev" })).envelope?.data as any;
    expect(d.cache.source).toBe("cache");
    expect(d.methods).toEqual([expect.objectContaining({ name: "belz_tst_new", uuid: NEW, state: "DRAFT" })]);
    expect(d.categories[0].methods).toBe(1);
  });
});

describe("ad categories --search", () => {
  test("filters by name/label substring, id or uuid", async () => {
    using _cfg = withTempEnvConfig(ENVS);
    using _ff = fakeFetch({
      "GET /rest/api/automation/chain/category?fetchSystemServices=false": fixture(`${FIX}/categories/chain-category.json`),
      "GET /rest/api/automation/chain/category?fetchSystemServices=true": fixture(`${FIX}/categories/chain-category-system.json`),
    }).install();
    const r = await runCommand(categoriesCommand, ["--search", "TEST-TESTER"], { env: "t-dev" });
    const d = r.envelope?.data as any;
    expect(d.categories.map((c: any) => c.name)).toEqual(["Test-Tester"]);
    expect(d.total).toBe(1);
    const byId = await runCommand(categoriesCommand, ["--search", "1135"], { env: "t-dev" });
    expect((byId.envelope?.data as any).categories.map((c: any) => c.id)).toEqual([1135]);
  });
});
