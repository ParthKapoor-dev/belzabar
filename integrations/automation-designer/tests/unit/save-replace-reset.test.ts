// L11 / K20: `ad save --replace-with <spec>` (a compact spec replaces the
// draft's contract and steps) and `ad reset-draft` (the published body is
// copied onto the draft). Pure builders plus both commands end to end against
// a fake env (fakeFetch).
import { afterEach, describe, expect, test } from "bun:test";
import { writeFileSync } from "fs";
import { join } from "path";
import { runCommand, scratchDir } from "@belzabar/core/testing";
import saveCommand from "../../commands/save/index";
import resetCommand from "../../commands/reset-draft/index";
import { replaceOverlay } from "../../lib/save/replace";
import { buildResetBody } from "../../lib/save/reset";
import { verifyStructural } from "../../lib/save/pipeline";
import { __setValidatorsForTests } from "../../lib/save/validation";
import { planV2Overlay } from "../../lib/serialize/v2";
import { emptyCatalog } from "../../lib/serialize/compact";
import { carryLegacyLoops, legacyLoops, v1Definition } from "../../lib/v1-only";
import { fingerprintMethod, storedBodyFingerprint } from "../../lib/fingerprint";
import { parseV2Method } from "../../lib/parser/v2";
import type { V2MethodResponse } from "../../lib/types/v2-wire";
import { compiledCacheRoutes, fakeAdEnv, v2Store } from "./helpers/fake-ad";

const DIR = `${import.meta.dir}/../fixtures/real-v2`;
const U = "41bb1b438875bd8b994196db1f12b7c2"; // DRAFT; inputs code, stage_name, application_type; 11 steps
const PUB = "0000000000000000000000000000beef";
const base = (): V2MethodResponse => structuredClone(require(`${DIR}/${U}.v2.json`));

const ad = fakeAdEnv();
afterEach(() => {
  ad.restore();
  __setValidatorsForTests();
});

const CODE_STEP = { code: "console.log(JSON.stringify({res: 1}))", outputs: ["res"] };
const specFile = (spec: unknown): string => {
  const p = join(scratchDir("ad-replace"), `s-${Math.random().toString(36).slice(2)}.json`);
  writeFileSync(p, JSON.stringify(spec));
  return p;
};

describe("replaceOverlay (L11)", () => {
  test("removes every fetched step and every field the spec does not list, then adds the spec's", () => {
    const live = base();
    live.inputs![0]!.description = "old text";
    (live.inputs![1] as any).defaultValue = "x";
    (live.inputs![1] as any).required = true;
    const o = replaceOverlay({ inputs: ["code", "stage_name", { key: "limit", type: "INTEGER", required: true }], outputs: ["res"], steps: [CODE_STEP] }, live) as any;
    const ops = o.ops as any[];
    expect(ops.filter((x) => x.op === "remove-step").map((x) => x.step)).toEqual(live.steps!.map((_, i) => i + 1));
    expect(ops.filter((x) => x.op === "remove-input").map((x) => x.key)).toEqual(["application_type"]);
    // kept keys are reset to the create defaults; a stored description / default is cleared
    expect(ops.find((x) => x.op === "set-input" && x.key === "code")).toEqual({ op: "set-input", name: "code", type: "STRING", required: false, description: "", key: "code" });
    expect(ops.find((x) => x.op === "set-input" && x.key === "stage_name")).toMatchObject({ required: false, default: null });
    expect(ops.find((x) => x.op === "set-input" && x.key === "limit")).toMatchObject({ type: "INTEGER", required: true });
    expect(ops.find((x) => x.op === "set-output")).toEqual({ op: "set-output", name: "res", type: "STRING", key: "res" });
    expect(ops.filter((x) => x.op === "add-step").map((x) => x.step)).toEqual([CODE_STEP]);
    expect("name" in o).toBe(false); // the name stays unless the spec sets one
  });

  test("plans on the live body: kept inputs keep their uuid, the new body has only the spec's steps", () => {
    const live = base();
    const plan = planV2Overlay(live, replaceOverlay({ name: "renamed", inputs: ["code"], steps: [CODE_STEP, CODE_STEP] }, live), { catalog: emptyCatalog() });
    expect(plan.body.name).toBe("renamed");
    expect(plan.body.inputs!.map((i) => [i.key, i.uuid])).toEqual([["code", live.inputs![0]!.uuid]]);
    expect(plan.body.steps).toHaveLength(2);
    expect(plan.structural!.order).toEqual([null, null]);
    expect(plan.body.metadata).toEqual(live.metadata);
    expect(plan.body.uuid).toBe(live.uuid);
  });

  test("a legacy V1 loop of a replaced step is not carried (K1)", () => {
    const FIX = `${import.meta.dir}/../fixtures/legacy-loop`;
    const live: V2MethodResponse = structuredClone(require(`${FIX}/v2.json`));
    const loops = legacyLoops(v1Definition(structuredClone(require(`${FIX}/v1.json`))), live.steps);
    expect(loops).toHaveLength(1);
    const overlay = replaceOverlay({ steps: [CODE_STEP] }, live);
    expect(carryLegacyLoops(planV2Overlay(live, overlay, { catalog: emptyCatalog() }), loops, overlay)).toEqual([]);
  });

  test("refuses another category, raw V2 steps and unknown keys", () => {
    const live = base();
    const code = (f: () => unknown) => {
      try {
        f();
      } catch (e: any) {
        return e.code;
      }
      return null;
    };
    expect(code(() => replaceOverlay({ category: "Elsewhere", steps: [] }, live))).toBe("AD_SPEC_INVALID");
    expect(code(() => replaceOverlay({ category: live.metadata.service!.name, steps: [] }, live))).toBeNull();
    expect(code(() => replaceOverlay({ category: live.metadata.service!.id, steps: [] }, live))).toBeNull();
    expect(code(() => replaceOverlay({ steps: [live.steps![0]] }, live))).toBe("AD_SPEC_INVALID");
    expect(code(() => replaceOverlay({ metadata: {} }, live))).toBe("AD_SPEC_UNKNOWN_KEY");
  });
});

describe("verifyStructural: a cleared field", () => {
  test("a null sent that reads back absent landed (set-input default: null)", () => {
    const sent = { inputs: [{ key: "n", defaultValue: null }] };
    expect(verifyStructural("u", sent, { inputs: [{ key: "n" }] }, ["inputs[0]"])).toEqual([]);
    expect(() => verifyStructural("u", sent, { inputs: [{ key: "n", defaultValue: 2 }] }, ["inputs[0]"])).toThrow();
  });
});

describe("ad save --replace-with", () => {
  function wire() {
    const s = v2Store(U, base());
    ad.install([
      ...s.routes,
      { method: "GET", url: `/rest/api/automation/chain/${U}`, response: () => ({ uuid: U, jsonDefinition: "{}" }) },
      ...compiledCacheRoutes(),
    ]);
    return s;
  }

  test("saves the spec's contract and steps on the draft, verified", async () => {
    const s = wire();
    const r = await runCommand(saveCommand, ["--replace-with", specFile({ inputs: ["code"], outputs: ["res"], steps: [CODE_STEP] }), "--uuid", U, "--yes"], { env: "t-dev" });
    expect(r.envelope?.ok).toBe(true);
    const sent = s.posts[0]!;
    expect(sent.uuid).toBe(base().uuid);
    expect(sent.name).toBe(base().name);
    expect(sent.steps).toHaveLength(1);
    expect(sent.steps![0]!.properties!.type).toBe("CUSTOM_CODE");
    expect(sent.inputs!.map((i) => i.key)).toEqual(["code"]);
    expect(sent.outputs!.map((o) => o.key)).toEqual(["res"]);
    expect("testSuite" in sent).toBe(false);
  });

  test("--dry-run writes nothing; an overlay file beside it is refused", async () => {
    const s = wire();
    const r = await runCommand(saveCommand, ["--replace-with", specFile({ steps: [CODE_STEP] }), "--uuid", U, "--dry-run"], { env: "t-dev" });
    expect(r.envelope?.ok).toBe(true);
    expect((r.envelope!.data as any).order).toEqual(["new#1"]);
    expect(s.posts).toHaveLength(0);
    const both = await runCommand(saveCommand, [specFile({}), "--replace-with", specFile({ steps: [] }), "--uuid", U, "--yes"], { env: "t-dev" });
    expect(both.envelope?.error?.code).toBe("INVALID_ARGUMENT");
  });
});

/** The published copy: another step 2 code, an input the draft lacks, a callee mapping kept as stored, a scope. */
function publishedCopy(): V2MethodResponse {
  const p = base();
  p.uuid = PUB;
  p.metadata = { ...p.metadata, state: "PUBLISHED", referenceId: `${U}    ` } as never;
  (p as any).automationState = "PUBLISHED";
  p.steps = p.steps!.map((s) => ({ ...s, id: `${String(s.id ?? "").trim()}ff` }));
  p.steps![1]!.properties!.customCode!.inlineCode = "console.log('published')";
  p.inputs = [...p.inputs!.map((i) => ({ ...i, uuid: `pub-${i.key}` })), { uuid: "pub-extra", key: "extra", name: "extra", type: "STRING", required: false, properties: [], encodingType: "NONE" } as never];
  p.steps![0]!.inputs![0]!.combineInput = false;
  p.steps![3]!.outputs!.push({ uuid: "gone-uuid", key: "removedByCallee", fieldCode: "kept_as_published", name: "kept_as_published" } as never);
  (p as any).permissions = { permissionSet: ["PUBLISHED_VIEWER"], methodScope: "INTERNAL_SERVICE", allowedCategories: [] };
  (p as any).changelogs = [{ id: "pub-log" }];
  return p;
}

function draftCopy(): V2MethodResponse {
  const d = base();
  d.metadata = { ...d.metadata, referenceId: `${PUB}    ` } as never;
  (d as any).changelogs = [{ id: "draft-log" }];
  (d as any).permissions = { permissionSet: ["EDIT_AUTOMATION_METHOD"], methodScope: null, allowedCategories: [] };
  return d;
}

describe("buildResetBody (K20)", () => {
  test("published content under the draft's identity", () => {
    const d = draftCopy();
    const p = publishedCopy();
    const b = buildResetBody(d, p) as any;
    expect(b.uuid).toBe(d.uuid);
    expect(b.automationApiId).toBe(d.automationApiId);
    expect(b.metadata.state).toBe(d.metadata.state);
    expect(b.metadata.referenceId).toBe(d.metadata.referenceId);
    expect(b.metadata.version).toEqual(d.metadata.version);
    expect(b.changelogs).toEqual([{ id: "draft-log" }]);
    expect(b.permissions).toEqual({ permissionSet: ["EDIT_AUTOMATION_METHOD"], methodScope: "INTERNAL_SERVICE", allowedCategories: [] });
    // content as published, copied as stored
    expect(b.steps[1].properties.customCode.inlineCode).toBe("console.log('published')");
    expect(b.steps[0].inputs[0].combineInput).toBe(false);
    expect(b.steps[3].outputs.map((o: any) => o.key)).toContain("removedByCallee");
    // ids: the draft's input uuids by key (new key: minted by the server), step ids by position
    expect(b.inputs.map((i: any) => i.uuid)).toEqual([...d.inputs!.map((i) => i.uuid), undefined]);
    expect(b.steps.map((s: any) => s.id)).toEqual(d.steps!.map((s) => s.id));
    // the draft now fingerprints as the published copy (what `ad state` compares)
    const fp = (raw: V2MethodResponse) => parseV2Method(raw, { env: "t-dev" });
    expect(fingerprintMethod(fp(b))).toBe(fingerprintMethod(fp(p)));
    expect(storedBodyFingerprint(fp(b))).toBe(storedBodyFingerprint(fp(p)));
  });
});

describe("ad reset-draft", () => {
  function wire(draft = draftCopy(), published = publishedCopy()) {
    const s = v2Store(U, draft);
    ad.install([
      s.routes[0]!,
      { method: "GET", url: `/rest/api/automation/chain/v2/${PUB}?basicInfo=false`, response: () => structuredClone(published) },
      s.routes[1]!,
      { method: "GET", url: `/rest/api/automation/chain/${U}`, response: () => ({ uuid: U, jsonDefinition: "{}" }) },
      ...compiledCacheRoutes(),
    ]);
    return s;
  }

  test("copies the published body onto the draft and verifies it in sync", async () => {
    const s = wire();
    const r = await runCommand(resetCommand, [U, "--yes"], { env: "t-dev" });
    expect(r.envelope?.ok).toBe(true);
    const d = r.envelope!.data as any;
    expect(d).toMatchObject({ action: "RESET", draftUuid: U, publishedUuid: PUB, inSync: true, bodyDiffers: false });
    expect(d.changes.length).toBeGreaterThan(0);
    expect(s.posts).toHaveLength(1);
    expect(s.posts[0]!.uuid).toBe(U);
    expect("testSuite" in s.posts[0]!).toBe(false);
    expect(ad.ff.requests.filter((q) => q.url.endsWith("cache/invalidate"))).toHaveLength(2);
  });

  test("the published uuid resolves to its draft", async () => {
    const s = wire();
    const r = await runCommand(resetCommand, [PUB, "--yes"], { env: "t-dev" });
    expect(r.envelope?.ok).toBe(true);
    expect((r.envelope!.data as any).switchedFromPublished).toBe(true);
    expect(s.posts[0]!.uuid).toBe(U);
  });

  test("a server that drops part of the copy fails the verify", async () => {
    // the server keeps only the first step of the copy
    const drop =v2Store(U, draftCopy(), { onPost: (b) => ({ ...b, steps: b.steps!.slice(0, 1) }) });
    ad.install([
      drop.routes[0]!,
      { method: "GET", url: `/rest/api/automation/chain/v2/${PUB}?basicInfo=false`, response: () => publishedCopy() },
      drop.routes[1]!,
      { method: "GET", url: `/rest/api/automation/chain/${U}`, response: () => ({ uuid: U, jsonDefinition: "{}" }) },
      ...compiledCacheRoutes(),
    ]);
    const r = await runCommand(resetCommand, [U, "--yes"], { env: "t-dev" });
    expect(r.envelope?.error?.code).toBe("AD_SAVE_VERIFY_FAILED");
    expect((r.envelope!.error!.details as any).contentDiff.length).toBeGreaterThan(0);
  });

  test("--dry-run and an already-reset draft write nothing; --llm needs --yes", async () => {
    const s = wire();
    const dry = await runCommand(resetCommand, [U, "--dry-run"], { env: "t-dev" });
    expect(dry.envelope?.data).toMatchObject({ action: "DRY_RUN", inSync: false, bodyDiffers: true });
    const llm = await runCommand(resetCommand, [U, "--llm"], { env: "t-dev" });
    expect(llm.envelope?.error?.code).toBe("AD_CONFIRMATION_REQUIRED");
    expect(s.posts).toHaveLength(0);
    const same = wire(buildResetBody(draftCopy(), publishedCopy()));
    const r = await runCommand(resetCommand, [U, "--yes"], { env: "t-dev" });
    expect(r.envelope?.data).toMatchObject({ action: "UNCHANGED", inSync: true, bodyDiffers: false });
    expect(same.posts).toHaveLength(0);
  });

  test("a never-published draft is refused", async () => {
    const s = v2Store(U, base());
    ad.install([...s.routes, ...compiledCacheRoutes()]);
    const r = await runCommand(resetCommand, [U, "--yes"], { env: "t-dev" });
    expect(r.envelope?.error?.code).toBe("AD_RESET_NO_PUBLISHED");
    expect(s.posts).toHaveLength(0);
  });
});
