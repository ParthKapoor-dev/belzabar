// `wi-impl cache` must send {"uuids":[…]} to BOTH invalidate routes and refuse an
// org-wide flush unless --all --yes is passed. No network: the fetcher is mocked.
import { describe, expect, test } from "bun:test";
import { errorCode } from "@belzabar/core/testing";
import command, {
  buildInvalidateBody,
  CACHE_INVALIDATE_PATHS,
  invalidateOnAllRoutes,
} from "../commands/cache/index";

const ctx = { outputMode: "llm", env: { name: "test-env" }, warn: () => {} } as any;

function mockFetcher(responder: (path: string) => Response | Error) {
  const calls: { path: string; body: any; method?: string }[] = [];
  const fetcher = async (path: string, opts: any) => {
    calls.push({ path, body: JSON.parse(opts.body), method: opts.method });
    const r = responder(path);
    if (r instanceof Error) throw r;
    return r;
  };
  return { calls, fetcher };
}

describe("cache request body", () => {
  test("uses the plural `uuids` key", () => {
    expect(buildInvalidateBody(["a", "b"], "AUTOMATION")).toEqual({ uuids: ["a", "b"], type: "AUTOMATION" });
  });

  test("POSTs the same body to both routes", async () => {
    const { calls, fetcher } = mockFetcher(() => new Response('"success"', { status: 200 }));
    const routes = await invalidateOnAllRoutes(buildInvalidateBody(["u1"], "AUTOMATION"), fetcher);
    expect(calls.map(c => c.path)).toEqual([...CACHE_INVALIDATE_PATHS]);
    expect(calls.map(c => c.path)).toEqual(["/rest/api/cache/invalidate", "/rest/api/automations/cache/invalidate"]);
    for (const c of calls) {
      expect(c.method).toBe("POST");
      expect(c.body).toEqual({ uuids: ["u1"], type: "AUTOMATION" });
      expect(c.body.uuid).toBeUndefined();
    }
    expect(routes.every(r => r.ok)).toBe(true);
  });

  test("tolerates one route failing and reports per-route results", async () => {
    const { fetcher } = mockFetcher(p =>
      p.includes("/automations/") ? new Response("No endpoint", { status: 500 }) : new Response('"success"', { status: 200 }),
    );
    const routes = await invalidateOnAllRoutes(buildInvalidateBody(["u1"], "AUTOMATION"), fetcher);
    expect(routes[0]).toMatchObject({ ok: true, status: 200 });
    expect(routes[1]).toMatchObject({ ok: false, status: 500 });
  });

  test("a thrown network error on one route is captured, not raised", async () => {
    const { fetcher } = mockFetcher(p => (p.includes("/automations/") ? new Error("ECONNRESET") : new Response("", { status: 200 })));
    const routes = await invalidateOnAllRoutes(buildInvalidateBody(["u1"], "AUTOMATION"), fetcher);
    expect(routes[1]).toMatchObject({ ok: false, status: null, error: "ECONNRESET" });
  });
});

describe("cache arg guard", () => {
  const parse = (a: string[]) => command.parseArgs!(a, ctx) as any;

  test("no uuids and no --all is refused", () => {
    expect(() => parse([])).toThrow(/--all --yes/);
  });

  test("--all without --yes is refused", () => {
    expect(() => parse(["--all"])).toThrow(/--yes/);
    expect(() => parse(["--yes"])).toThrow();
  });

  test("--all --yes is accepted", () => {
    expect(parse(["--all", "--yes"])).toMatchObject({ uuids: [], all: true, yes: true });
  });

  test("--all with uuids is refused", () => {
    expect(() => parse(["--all", "--yes", "u1"])).toThrow(/cannot be combined/);
  });

  test("a mistyped subcommand or non-uuid is INVALID_UUID, never POSTed", async () => {
    const codeOf = (a: string[]) => errorCode(() => parse(a));
    expect(codeOf(["prune"])).toBe("INVALID_UUID");
    expect(() => parse(["prune"])).toThrow(/prune-local/);
    expect(codeOf(["44014c3707d6b6d8ae848839a1c8d1e7", "not-a-uuid"])).toBe("INVALID_UUID");
    expect(parse(["44014c3707d6b6d8ae848839a1c8d1e7", "0d4a2b8c-1e2f-4a5b-8c9d-0e1f2a3b4c5d"]).uuids).toHaveLength(2);
    await expect(
      command.execute({ subcommand: "invalidate", uuids: ["prune"], type: "AUTOMATION", yes: false, all: false } as any, ctx),
    ).rejects.toThrow(/Invalid cache UUID/);
  });

  test("a built-in method's odd id is accepted; a dashed uuid is sent both ways", () => {
    expect(parse(["908068b2341J909rf45fcc4ce23123e"]).uuids).toEqual(["908068b2341J909rf45fcc4ce23123e"]);
    const dashed = "0d4a2b8c-1e2f-4a5b-8c9d-0e1f2a3b4c5d";
    expect(buildInvalidateBody([dashed], "AUTOMATION").uuids).toEqual([dashed, "0d4a2b8c1e2f4a5b8c9d0e1f2a3b4c5d"]);
  });

  // K17: a zsh "$IDS" list arrives as ONE argument.
  test("one argument holding several uuids (spaces, commas, newlines) is split", () => {
    const [a, b, c] = ["44014c3707d6b6d8ae848839a1c8d1e7", "47425344e088690ff89aa8f1e092c867", "4a1d686b87f93b1519f2b61393d4ed7a"];
    expect(parse([`${a} ${b} ${c}`]).uuids).toEqual([a, b, c]);
    expect(parse([`${a},${b}, ${c}`]).uuids).toEqual([a, b, c]);
    expect(parse([`${a}\n${b}`, c]).uuids).toEqual([a, b, c]);
    expect(errorCode(() => parse([`${a} nope`]))).toBe("INVALID_UUID");
  });

  test("--repeat defaults to one round; N is parsed; bad values are INVALID_ARGS (H2)", () => {
    const UUID = "44014c3707d6b6d8ae848839a1c8d1e7";
    expect(parse([UUID]).repeat).toBe(1);
    expect(parse(["--repeat", "6", UUID]).repeat).toBe(6);
    for (const bad of ["0", "-1", "2.5", "x", "51"]) expect(errorCode(() => parse([`--repeat=${bad}`, UUID]))).toBe("INVALID_ARGS");
  });

  test("execute refuses an empty uuid list even if parseArgs is bypassed", async () => {
    await expect(command.execute({ uuids: [], type: "AUTOMATION", yes: true, all: false } as any, ctx)).rejects.toThrow();
  });
});
