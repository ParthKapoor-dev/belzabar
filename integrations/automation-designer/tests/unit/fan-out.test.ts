// J5: opt-in multi-env / multi-uuid reads. `ad state`, `ad show --compact` and
// `ad sql run` take several uuids and/or `--envs a,b`; each (env, uuid) call
// runs in its own env scope, concurrently, and lands in data.byEnv / data.byUuid.
// Single calls are unchanged.
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { CliError, Config, ok, type CommandContext } from "@belzabar/core";
import { errorCode as code, fakeFetch, runCommand, withTempEnvConfig, type FakeFetch, type TempEnvConfig } from "@belzabar/core/testing";
import { FAN_OUT_CONCURRENCY, assertEnvsAlone, fanOut, parseEnvsFlag } from "../../lib/fan-out";
import stateCommand from "../../commands/state/index";
import showCommand from "../../commands/show/index";
import sqlCommand from "../../commands/sql/index";

const ENVS = { "t-dev": { url: "https://t-dev.test" }, "t-qa": { url: "https://t-qa.test" }, "t-stage": { url: "https://t-stage.test" } };

let cfg: TempEnvConfig | null = null;
let ff: FakeFetch | null = null;
afterEach(() => {
  ff?.restore();
  ff = null;
  cfg?.restore();
  cfg = null;
});

const ctx = (over: Partial<CommandContext> = {}): CommandContext => ({
  outputMode: "llm",
  env: Config.activeEnv,
  envExplicit: false,
  verbose: false,
  binaryName: "wi-impl ad",
  commandName: "x",
  warn: () => {},
  ...over,
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("parseEnvsFlag / assertEnvsAlone", () => {
  test("full names, short names after the active env's prefix, duplicates dropped", () => {
    cfg = withTempEnvConfig({ envs: ENVS, activeEnv: "t-dev", defaultEnv: "t-dev" });
    expect(parseEnvsFlag(undefined)).toBeNull();
    expect(parseEnvsFlag("t-dev,qa, stage,t-qa")).toEqual(["t-dev", "t-qa", "t-stage"]);
  });

  test("unknown or empty → coded errors; --env with --envs is refused", () => {
    cfg = withTempEnvConfig({ envs: ENVS, activeEnv: "t-dev", defaultEnv: "t-dev" });
    expect(code(() => parseEnvsFlag("dev,nope"))).toBe("INVALID_ENV");
    expect(code(() => parseEnvsFlag(" , "))).toBe("MISSING_VALUE");
    expect(code(() => assertEnvsAlone(["t-qa"], ctx({ envExplicit: true })))).toBe("INVALID_ARGS");
    expect(() => assertEnvsAlone(["t-qa"], ctx())).not.toThrow();
    expect(() => assertEnvsAlone(null, ctx({ envExplicit: true }))).not.toThrow();
  });
});

describe("fanOut", () => {
  test("each call sees its own env (concurrent scopes); byEnv.<env>.<uuid>; the global env is untouched", async () => {
    cfg = withTempEnvConfig({ envs: ENVS, activeEnv: "t-dev", defaultEnv: "t-dev" });
    const r = await fanOut({ envs: ["t-qa", "t-stage"], uuids: ["u1", "u2"], context: ctx() }, async (uuid, c) => {
      await sleep(uuid === "u1" ? 15 : 1); // interleave the scopes
      return ok({ uuid, env: Config.activeEnv.name, base: Config.baseUrl, ctxEnv: c.env.name, explicit: c.envExplicit });
    });
    expect(r.ok).toBe(true);
    const d = r.data as any;
    expect(d).toMatchObject({ envs: ["t-qa", "t-stage"], uuids: ["u1", "u2"], calls: 4, okCount: 4, failedCount: 0 });
    for (const env of ["t-qa", "t-stage"]) {
      for (const u of ["u1", "u2"]) {
        expect(d.byEnv[env][u]).toEqual({ ok: true, data: { uuid: u, env, base: `https://${env}.test`, ctxEnv: env, explicit: true } });
      }
    }
    expect(d.byUuid).toBeUndefined();
    expect(Config.activeEnv.name).toBe("t-dev");
  });

  test("no uuids (sql): byEnv.<env> is the entry; no envs: byUuid on the active env", async () => {
    cfg = withTempEnvConfig({ envs: ENVS, activeEnv: "t-dev", defaultEnv: "t-dev" });
    const sql = await fanOut({ envs: ["t-dev", "t-qa"], uuids: null, context: ctx() }, async () => ok({ env: Config.activeEnv.name }));
    expect((sql.data as any).byEnv).toEqual({ "t-dev": { ok: true, data: { env: "t-dev" } }, "t-qa": { ok: true, data: { env: "t-qa" } } });
    const many = await fanOut({ envs: null, uuids: ["a", "b"], context: ctx() }, async (u) => ok({ u, env: Config.activeEnv.name }));
    expect(many.data).toEqual({
      calls: 2,
      okCount: 2,
      failedCount: 0,
      env: "t-dev",
      uuids: ["a", "b"],
      byUuid: { a: { ok: true, data: { u: "a", env: "t-dev" } }, b: { ok: true, data: { u: "b", env: "t-dev" } } },
    } as any);
  });

  test("a failed call is an entry error (ok stays true, a warning names it); all failed → FAN_OUT_FAILED with the data", async () => {
    cfg = withTempEnvConfig({ envs: ENVS, activeEnv: "t-dev", defaultEnv: "t-dev" });
    const warnings: string[] = [];
    const r = await fanOut({ envs: ["t-dev", "t-qa"], uuids: ["u1"], context: ctx({ warn: (m) => warnings.push(m) }) }, async (_u, c) => {
      if (Config.activeEnv.name === "t-qa") throw new CliError("not there", { code: "METHOD_NOT_FOUND", details: { uuid: "u1" } });
      c.warn("cached copy");
      return ok({ fine: true });
    });
    expect(r.ok).toBe(true);
    const d = r.data as any;
    expect(d.byEnv["t-qa"].u1).toEqual({ ok: false, error: { code: "METHOD_NOT_FOUND", message: "not there", details: { uuid: "u1" } } });
    expect(d.byEnv["t-dev"].u1).toEqual({ ok: true, data: { fine: true }, warnings: ["cached copy"] });
    expect(d).toMatchObject({ okCount: 1, failedCount: 1 });
    expect(warnings[0]).toContain("1 of 2 calls failed (t-qa u1: METHOD_NOT_FOUND)");

    const all = await fanOut({ envs: ["t-dev", "t-qa"], uuids: null, context: ctx() }, async () => {
      throw new CliError("down", { code: "ENV_UNAVAILABLE" });
    });
    expect(all.ok).toBe(false);
    if (!all.ok) {
      expect(all.error.code).toBe("FAN_OUT_FAILED");
      expect((all.data as any).failedCount).toBe(2);
    }
  });

  test(`at most ${FAN_OUT_CONCURRENCY} calls in flight`, async () => {
    cfg = withTempEnvConfig({ envs: ENVS, activeEnv: "t-dev", defaultEnv: "t-dev" });
    let active = 0;
    let peak = 0;
    const uuids = Array.from({ length: 10 }, (_, i) => `u${i}`);
    await fanOut({ envs: ["t-dev", "t-qa"], uuids, context: ctx() }, async () => {
      peak = Math.max(peak, ++active);
      await sleep(2);
      active--;
      return ok(null);
    });
    expect(peak).toBe(FAN_OUT_CONCURRENCY);
  });
});

// End to end through the runner: `ad state <uuid> --envs` reads each env's own server.
const FIX = join(import.meta.dir, "../fixtures/history");
const DRAFT = "4bdea25c480a8e9dbc1cae830cb89b68";
const draftBody = () => JSON.parse(readFileSync(join(FIX, "chain-v2-draft.json"), "utf8"));
const V2 = (host: string, u: string) => `GET https://${host}.test/rest/api/automation/chain/v2/${u}?basicInfo=false`;

describe("ad state / show / sql run: several uuids and --envs", () => {
  test("ad state <uuid> --envs: each env's own answer under data.byEnv.<env>.<uuid>", async () => {
    cfg = withTempEnvConfig({ envs: ENVS, activeEnv: "t-dev", defaultEnv: "t-dev" });
    const qa = draftBody();
    qa.steps[0].properties.customCode.inlineCode = "return 'qa';";
    ff = fakeFetch({ [V2("t-dev", DRAFT)]: draftBody(), [V2("t-qa", DRAFT)]: qa }).install();
    const r = await runCommand(stateCommand, [DRAFT, "--envs", "dev,qa"]);
    expect(r.envelope?.ok).toBe(true);
    const d = r.envelope?.data as any;
    expect(d.envs).toEqual(["t-dev", "t-qa"]);
    expect(d.byEnv["t-dev"][DRAFT].ok).toBe(true);
    expect(d.byEnv["t-dev"][DRAFT].data.state).toBe("DRAFT");
    expect(d.byEnv["t-dev"][DRAFT].data.fingerprints.draft).not.toBe(d.byEnv["t-qa"][DRAFT].data.fingerprints.draft);
    expect(ff.requests.some((q) => q.url.startsWith("https://t-qa.test/"))).toBe(true);
    // with --select, one value
    const one = await runCommand(stateCommand, [DRAFT, "--envs", "t-qa", "--select", `data.byEnv.t-qa.${DRAFT}.data.state`]);
    expect(one.stdout).toBe("DRAFT\n");
  });

  test("ad state: one uuid without --envs keeps the single shape; a missing method on one env is that entry's error", async () => {
    cfg = withTempEnvConfig({ envs: ENVS, activeEnv: "t-dev", defaultEnv: "t-dev" });
    const OTHER = "4" + "0".repeat(30) + "1";
    ff = fakeFetch([
      { method: "GET", url: V2("t-dev", DRAFT).slice(4), response: draftBody() },
      { method: "GET", url: V2("t-dev", OTHER).slice(4), response: new Response("", { status: 404 }) },
    ]).install();
    const single = await runCommand(stateCommand, [DRAFT], { env: "t-dev" });
    expect((single.envelope?.data as any).state).toBe("DRAFT");
    expect((single.envelope?.data as any).byUuid).toBeUndefined();
    const many = await runCommand(stateCommand, [DRAFT, OTHER, DRAFT], { env: "t-dev" });
    const d = many.envelope?.data as any;
    expect(d.uuids).toEqual([DRAFT, OTHER]);
    expect(d.env).toBe("t-dev");
    expect(d.byUuid[DRAFT].data.state).toBe("DRAFT");
    expect(d.byUuid[OTHER]).toMatchObject({ ok: false, error: { code: "METHOD_NOT_FOUND" } });
    expect((many.envelope?.meta.warnings as string[])[0]).toContain("1 of 2 calls failed");
  });

  test("ad state --envs with --env is INVALID_ARGS", async () => {
    cfg = withTempEnvConfig({ envs: ENVS, activeEnv: "t-dev", defaultEnv: "t-dev" });
    const r = await runCommand(stateCommand, [DRAFT, "--envs", "qa"], { env: "t-dev" });
    expect(r.envelope?.error?.code).toBe("INVALID_ARGS");
  });

  test("ad show: several uuids / --envs need --compact (and no --open / --version / files)", () => {
    cfg = withTempEnvConfig({ envs: ENVS, activeEnv: "t-dev", defaultEnv: "t-dev" });
    const parse = (argv: string[]) => showCommand.parseArgs!(argv, ctx()) as any;
    expect(code(() => parse([DRAFT, DRAFT.replace("4b", "4c")]))).toBe("INVALID_ARGS");
    expect(code(() => parse([DRAFT, "--envs", "qa"]))).toBe("INVALID_ARGS");
    expect(code(() => parse([DRAFT, "--envs", "qa", "--compact", "--open"]))).toBe("INVALID_ARGS");
    expect(parse([DRAFT, "--envs", "qa", "--compact"]).multi).toEqual({ uuids: [DRAFT], envs: ["t-qa"] });
    expect(parse([DRAFT, "--compact"]).multi).toBeUndefined();
  });

  test("ad show --compact --envs: each env's compact view", async () => {
    cfg = withTempEnvConfig({ envs: ENVS, activeEnv: "t-dev", defaultEnv: "t-dev" });
    const qa = draftBody();
    qa.name = "renamedOnQa";
    ff = fakeFetch({ [V2("t-dev", DRAFT)]: draftBody(), [V2("t-qa", DRAFT)]: qa, "GET *": new Response("", { status: 404 }) }).install();
    const r = await runCommand(showCommand, [DRAFT, "--compact", "--envs", "t-dev,t-qa"]);
    const d = r.envelope?.data as any;
    expect(d.byEnv["t-dev"][DRAFT].data.view).toBe("compact");
    expect(d.byEnv["t-qa"][DRAFT].data.name).toBe("renamedOnQa");
    expect(d.byEnv["t-dev"][DRAFT].data.name).not.toBe("renamedOnQa");
  });

  test("ad sql run --envs parses (only on run)", () => {
    cfg = withTempEnvConfig({ envs: ENVS, activeEnv: "t-dev", defaultEnv: "t-dev" });
    const parse = (argv: string[]) => sqlCommand.parseArgs!(argv, ctx()) as any;
    expect(parse(["run", "select 1", "--envs", "qa,stage"]).envs).toEqual(["t-qa", "t-stage"]);
    expect(parse(["run", "select 1"]).envs).toBeNull();
    expect(code(() => parse(["tables", "--envs", "qa"]))).toBe("UNKNOWN_FLAG");
  });

  test("ad sql run --envs: one entry per env, each from its own server", async () => {
    cfg = withTempEnvConfig({ envs: ENVS, activeEnv: "t-dev", defaultEnv: "t-dev" });
    // dev lists no database; qa's database list fails: a different error per env
    // (the other reads answer late, so the database lookup decides).
    ff = fakeFetch([
      { method: "GET", url: "https://t-dev.test/rest/api/automation-systems/db_service/auth", response: [] },
      { method: "GET", url: "https://t-qa.test/rest/api/automation-systems/db_service/auth", response: () => new Response("", { status: 404 }) },
      { method: "GET", url: /./, response: async () => { await sleep(300); return new Response("", { status: 500 }); } },
    ]).install();
    const r = await runCommand(sqlCommand, ["run", "select 1", "--db", "x", "--envs", "dev,qa"]);
    const d = r.envelope?.data as any;
    expect(r.envelope?.error?.code).toBe("FAN_OUT_FAILED");
    expect(Object.keys(d.byEnv)).toEqual(["t-dev", "t-qa"]);
    expect(d.byEnv["t-dev"].error.code).toBe("SQL_NO_DATABASES");
    expect(d.byEnv["t-qa"].error.code).toBe("SQL_DATABASES_FETCH_FAILED");
  });
});
