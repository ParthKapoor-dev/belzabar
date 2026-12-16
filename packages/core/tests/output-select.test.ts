// The global `--select <path>` (J2): the parser, the path walk and the runner wiring.

import { describe, expect, test } from "bun:test";
import { fail as failResult, failWithData as failWithDataResult, ok as okResult, type CommandModule } from "../src/command";
import { parseSelectPath, selectFromEnvelope } from "../src/output/select";
import { parseGlobalFlags } from "../src/runner";
import { defineArgs } from "../src/args";
import { runCommand } from "../src/testing";
import type { CommandEnvelope } from "../src/command";

const ok = (data: unknown): CommandModule => ({ envAware: false, execute: () => okResult(data) });
const fail = (code: string, message: string): CommandModule => ({ envAware: false, execute: () => failResult(code, message) });
const failWithData = (code: string, message: string, data: unknown): CommandModule => ({
  envAware: false,
  execute: () => failWithDataResult(code, message, data),
});
const warnable = (warning: string, data: unknown): CommandModule => ({
  envAware: false,
  execute: (_a, ctx) => {
    ctx.warn(warning);
    return okResult(data);
  },
});

const envelope = (over: Partial<CommandEnvelope>): CommandEnvelope => ({
  schema: "wi-impl.x",
  version: "2.0",
  ok: true,
  command: "x",
  data: null,
  error: null,
  meta: {},
  ...over,
});

describe("parseSelectPath", () => {
  test("keys, [n] indexes and negative indexes", () => {
    expect(parseSelectPath("data.steps[0].sql")).toEqual([{ key: "data" }, { key: "steps" }, { index: 0 }, { key: "sql" }]);
    expect(parseSelectPath("data.rows[-1]")).toEqual([{ key: "data" }, { key: "rows" }, { index: -1 }]);
    expect(parseSelectPath("data")).toEqual([{ key: "data" }]);
  });

  test("malformed paths are null", () => {
    for (const bad of ["", "  ", "data.", "data..rows", ".data", "data[x]", "data[0]sql", "data["]) {
      expect(parseSelectPath(bad)).toBeNull();
    }
  });
});

describe("selectFromEnvelope", () => {
  const data = { rows: [{ id: 1 }, { id: 2 }], name: "abc", query: "select 1", count: 0, nothing: null };

  test("a string prints raw, anything else as JSON", () => {
    const e = envelope({ data });
    expect(selectFromEnvelope(e, "data.query", 0)).toEqual({ out: "select 1", err: [], exitCode: 0 });
    expect(selectFromEnvelope(e, "data.rows[1]", 0).out).toBe(JSON.stringify({ id: 2 }, null, 2));
    expect(selectFromEnvelope(e, "data.count", 0).out).toBe("0");
    expect(selectFromEnvelope(e, "data.nothing", 0).out).toBe("null");
  });

  test("length of an array or a string, numeric keys and [-1]", () => {
    const e = envelope({ data });
    expect(selectFromEnvelope(e, "data.rows.length", 0).out).toBe("2");
    expect(selectFromEnvelope(e, "data.name.length", 0).out).toBe("3");
    expect(selectFromEnvelope(e, "data.rows.0.id", 0).out).toBe("1");
    expect(selectFromEnvelope(e, "data.rows[-1].id", 0).out).toBe("2");
  });

  test("a missing path exits 1 and names the keys where it stopped", () => {
    const r = selectFromEnvelope(envelope({ data }), "data.results", 0);
    expect(r.out).toBeNull();
    expect(r.exitCode).toBe(1);
    expect(r.err[0]).toContain("SELECT_PATH_NOT_FOUND");
    expect(r.err[0]).toContain("stopped at data");
    expect(r.err[0]).toContain("rows, name, query");
    expect(selectFromEnvelope(envelope({ data }), "data.rows[5]", 0).err[0]).toContain("[0]..[1]");
  });

  test("ok:false prints the error (and details) to stderr with the command's exit code", () => {
    const e = envelope({ ok: false, data: null, error: { code: "SQL_ERROR", message: "relation x does not exist", details: { status: 500 } } });
    const r = selectFromEnvelope(e, "data.rows", 1);
    expect(r).toEqual({
      out: null,
      err: ["error: SQL_ERROR: relation x does not exist", 'details: {"status":500}'],
      exitCode: 1,
    });
    expect(selectFromEnvelope(e, "data.rows", 130).exitCode).toBe(130);
  });

  test("ok:false with an error.* path prints that value, still non-zero", () => {
    const e = envelope({ ok: false, error: { code: "SQL_ERROR", message: "boom" } });
    expect(selectFromEnvelope(e, "error.code", 1)).toEqual({ out: "SQL_ERROR", err: [], exitCode: 1 });
  });

  test("meta.warnings go to stderr", () => {
    const r = selectFromEnvelope(envelope({ data, meta: { warnings: ["cached copy"] } }), "data.count", 0);
    expect(r.err).toEqual(["warning: cached copy"]);
    expect(r.out).toBe("0");
  });
});

describe("--select global flag", () => {
  test("parsed anywhere, both spellings; implies --llm", () => {
    const a = parseGlobalFlags(["ad", "sql", "run", "q", "--select", "data.rows"]);
    expect(a.select).toBe("data.rows");
    expect(a.outputMode).toBe("llm");
    expect(a.args).toEqual(["ad", "sql", "run", "q"]);
    expect(parseGlobalFlags(["--select=data.rows.length", "envs"]).select).toBe("data.rows.length");
  });

  test("errors: no path, bad path, twice, with --human", () => {
    expect(parseGlobalFlags(["envs", "--select"]).error?.code).toBe("INVALID_ARGS");
    expect(parseGlobalFlags(["envs", "--select", "--llm"]).error?.message).toContain("requires a path");
    expect(parseGlobalFlags(["envs", "--select", "--llm"]).outputMode).toBe("llm");
    expect(parseGlobalFlags(["envs", "--select", "data..x"]).error?.message).toContain("bad path");
    expect(parseGlobalFlags(["envs", "--select", "a", "--select", "b"]).error?.message).toContain("more than once");
    expect(parseGlobalFlags(["envs", "--select", "data", "--human"]).error?.message).toContain("--human");
  });

  test("a command's value is printed instead of the envelope", async () => {
    const r = await runCommand(ok({ rows: [{ a: 1 }], query: "select 1" }), ["--select", "data.query"], { llm: false });
    expect(r.stdout).toBe("select 1\n");
    expect(r.exitCode).toBe(0);
    const n = await runCommand(ok({ rows: [{ a: 1 }] }), ["--select", "data.rows.length"], { llm: false });
    expect(n.stdout).toBe("1\n");
  });

  test("a failed command prints its error to stderr and exits non-zero (stdout empty)", async () => {
    const r = await runCommand(fail("SQL_ERROR", "relation x does not exist"), ["--select", "data.rows"], { llm: false });
    expect(r.stdout).toBe("");
    expect(r.stderr).toContain("error: SQL_ERROR: relation x does not exist");
    expect(r.exitCode).toBe(1);
    const d = await runCommand(failWithData("SQL_BATCH_FAILED", "1 of 2 failed", { results: [] }), ["--select", "data.results"], { llm: false });
    expect(d.exitCode).toBe(1);
    expect(d.stderr).toContain("SQL_BATCH_FAILED");
  });

  test("warnings reach stderr, the value stdout", async () => {
    const r = await runCommand(warnable("careful", { n: 2 }), ["--select", "data.n"], { llm: false });
    expect(r.stdout).toBe("2\n");
    expect(r.stderr).toContain("warning: careful");
  });
});

test("a --select that reaches a command parser is skipped with its value (a global flag)", () => {
  const spec = defineArgs({ command: "wi-impl t", positionals: [{ name: "q" }], flags: {} });
  expect(spec.parse(["x", "--select", "data.rows"]).positionals.q).toBe("x");
  expect(spec.parse(["--select=data", "x"]).positionals.q).toBe("x");
});
