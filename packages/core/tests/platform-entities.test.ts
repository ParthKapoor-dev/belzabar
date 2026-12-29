// platform/entities.ts — the shared "not found = 404 or empty 2xx" rule for raw AD chain / PD page GETs.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { CliError } from "../src/command";
import { adChainPath, fetchRawChain, fetchRawPage, pdPagePath, resolveMethodUuid } from "../src/platform";
import { fakeFetch, respond, type FakeFetch } from "../src/testing/fake-fetch";
import { withTempEnvConfig, type TempEnvConfig } from "../src/testing/env-config";

let cfg: TempEnvConfig;
let ff: FakeFetch;
const onError = (res: Response) => new CliError(`boom ${res.status}`, { code: "X_ERR" });

const OWN = "be22060c-7b01-4c14-a7c9-d4b8d25dcf47"; // a method whose own uuid is dashed
const PASTED = "4bf56e00-8eab-e401-0508-af439a15ecfb"; // a dashed spelling of a 32-hex one
const DOWN = "0b121a87-64ce-45a4-95d6-1e8a8d88f853";

beforeEach(() => {
  cfg = withTempEnvConfig({ envs: { "t-dev": { url: "https://t-dev.test" } }, activeEnv: "t-dev" });
  ff = fakeFetch({
    [`GET ${adChainPath("a1")}`]: { uuid: "a1", name: "M" },
    [`GET ${adChainPath(OWN)}`]: { uuid: OWN },
    [`GET ${adChainPath(PASTED)}`]: respond({ status: 200, text: "" }),
    [`GET ${adChainPath(DOWN)}`]: respond({ status: 403, text: "no" }),
    [`GET ${adChainPath("empty")}`]: respond({ status: 200, text: "  " }),
    [`GET ${adChainPath("null")}`]: respond({ status: 200, text: "null" }),
    [`GET ${adChainPath("html")}`]: respond({ status: 200, text: "<html>" }),
    [`GET ${pdPagePath("gone")}`]: respond({ status: 404, text: "" }),
    [`GET ${pdPagePath("down")}`]: respond({ status: 503, text: "down" }),
  }).install();
});
afterEach(() => {
  ff.restore();
  cfg.restore();
});

describe("fetchRawEntity", () => {
  test("found body", async () => {
    expect(await fetchRawChain("a1", { onError })).toEqual({ found: true, body: { uuid: "a1", name: "M" } });
  });

  test("empty and null 2xx bodies are not found", async () => {
    expect(await fetchRawChain("empty", { onError })).toEqual({ found: false, reason: "empty" });
    expect(await fetchRawChain("null", { onError })).toEqual({ found: false, reason: "empty" });
  });

  test("non-JSON 2xx: empty by default, or the caller's badJson error", async () => {
    expect(await fetchRawChain("html", { onError })).toEqual({ found: false, reason: "empty" });
    await expect(fetchRawChain("html", { onError, badJson: () => new CliError("bad", { code: "X_BAD" }) })).rejects.toMatchObject({ code: "X_BAD" });
  });

  test("404 hands back the response; other non-OK goes through onError", async () => {
    const got = await fetchRawPage("gone", { onError });
    expect(got.found).toBe(false);
    expect(!got.found && got.reason).toBe("http-404");
    await expect(fetchRawPage("down", { onError })).rejects.toMatchObject({ code: "X_ERR", message: "boom 503" });
  });
});

describe("resolveMethodUuid", () => {
  test("a 32-hex or odd id costs no request", async () => {
    expect(await resolveMethodUuid("4BF56E008EABE4010508AF439A15ECFB")).toBe("4bf56e008eabe4010508af439a15ecfb");
    expect(await resolveMethodUuid("908068b2341J909rf45fcc4ce23123e")).toBe("908068b2341J909rf45fcc4ce23123e");
    expect(ff.requests).toHaveLength(0);
  });

  test("a dashed uuid: as given when the server has it, else undashed; an error is not 'unknown'", async () => {
    expect(await resolveMethodUuid(OWN)).toBe(OWN);
    expect(await resolveMethodUuid(PASTED)).toBe("4bf56e008eabe4010508af439a15ecfb");
    expect(ff.requests).toHaveLength(2);
    await expect(resolveMethodUuid(DOWN)).rejects.toMatchObject({ code: "AD_API_ERROR" });
  });
});
