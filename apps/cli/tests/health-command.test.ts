// J8: a stopped env answered every command with an HTML 503 page (AD_API_ERROR "HTML page …"),
// and agents polled a server-status API by hand. `wi-impl health` says whether the env is up,
// and any Expertly call on a stopped env is ENV_UNAVAILABLE.
import { afterEach, expect, test } from "bun:test";
import { apiFetch, CliError, type NamespacedCliOptions } from "@belzabar/core";
import { fakeFetch, loadDevCliOptions, respond, runCliInProcess, withTempEnvConfig, type FakeFetch, type TempEnvConfig } from "@belzabar/core/testing";

const options: NamespacedCliOptions = await loadDevCliOptions();
const HOST = "https://dev.example.test";
const STOPPED_PAGE = respond({ status: 503, headers: { "content-type": "text/html" }, text: "<html><head><title>503 Service Temporarily Unavailable</title></head></html>" });

let cfg: TempEnvConfig | null = null;
let ff: FakeFetch | null = null;
afterEach(() => {
  ff?.restore();
  cfg?.restore();
  ff = cfg = null;
});

function env(token: string | null = "test-token") {
  cfg = withTempEnvConfig({ envs: { dev: { url: HOST, token } } });
}

test("running: front end says running, the probe answers → up, exit 0", async () => {
  env();
  ff = fakeFetch([
    { method: "GET", url: `${HOST}/_kvs_status`, response: { app: "X", kvs_status: "running" } },
    { method: "GET", url: `${HOST}/rest/api/users/me`, response: { user: { id: 2 } } },
  ]).install();
  const r = await runCliInProcess(options, ["health", "--env", "dev"]);
  expect(r.exitCode).toBe(0);
  expect(r.envelope?.data).toMatchObject({ env: "dev", up: true, state: "running", serverStatus: "running", httpStatus: 200, auth: "ok" });
});

test("stopped per the front end: ENV_UNAVAILABLE with state, and no login attempted", async () => {
  env(null);
  ff = fakeFetch([{ method: "GET", url: `${HOST}/_kvs_status`, response: { kvs_status: "stopped" } }]).install();
  const r = await runCliInProcess(options, ["health", "--env", "dev"]);
  expect(r.exitCode).toBe(1);
  expect(r.envelope?.error?.code).toBe("ENV_UNAVAILABLE");
  expect(r.envelope?.data).toMatchObject({ up: false, state: "stopped", serverStatus: "stopped" });
  expect(ff.requests.map((q) => q.url)).toEqual([`${HOST}/_kvs_status`]);
});

test("no front-end status, the app answers the gateway page: stopped (ENV_UNAVAILABLE)", async () => {
  env();
  ff = fakeFetch([
    { method: "GET", url: `${HOST}/_kvs_status`, response: respond({ status: 404, text: "nope" }) },
    { method: "GET", url: `${HOST}/rest/api/users/me`, response: STOPPED_PAGE },
  ]).install();
  const r = await runCliInProcess(options, ["health", "--env", "dev"]);
  expect(r.envelope?.error?.code).toBe("ENV_UNAVAILABLE");
  expect(r.envelope?.data).toMatchObject({ up: false, state: "stopped", serverStatus: null, httpStatus: 503 });
});

test("up but the login is refused: AUTH_FAILED with up: true", async () => {
  env(null);
  ff = fakeFetch([
    { method: "GET", url: `${HOST}/_kvs_status`, response: { kvs_status: "running" } },
    { method: "POST", url: `${HOST}/do/login`, response: respond({ status: 400, json: { errorKey: "bad" } }) },
  ]).install();
  const r = await runCliInProcess(options, ["health", "--env", "dev"]);
  expect(r.envelope?.error?.code).toBe("AUTH_FAILED");
  expect(r.envelope?.data).toMatchObject({ up: true, state: "running", auth: "AUTH_FAILED" });
});

test("any Expertly call on a stopped env (HTML 502/503) is ENV_UNAVAILABLE naming the env and wi-impl health", async () => {
  env();
  ff = fakeFetch([{ url: /\/rest\/api\/automation\/chain\//, response: STOPPED_PAGE }]).install();
  const e = await apiFetch("/rest/api/automation/chain/abc", { method: "POST", body: "{}" }).then(() => null, (x: CliError) => x);
  expect(e?.code).toBe("ENV_UNAVAILABLE");
  expect(e?.message).toContain("Environment 'dev' is unavailable (HTTP 503)");
  expect(e?.message).toContain("wi-impl health --env dev");
});

test("a JSON 503 is the app's own answer (a method can raise one), not a stopped env", async () => {
  env();
  ff = fakeFetch([{ url: /\/rest\/api\/automation\/chain\//, response: respond({ status: 503, json: { message: "raised by the method" } }) }]).install();
  const res = await apiFetch("/rest/api/automation/chain/abc", { method: "POST", body: "{}" });
  expect(res.status).toBe(503);
});

test("a login on a stopped env is ENV_UNAVAILABLE, not AUTH_FAILED", async () => {
  env(null);
  ff = fakeFetch([{ method: "POST", url: `${HOST}/do/login`, response: STOPPED_PAGE }]).install();
  const e = await apiFetch("/rest/api/users/me").then(() => null, (x: CliError) => x);
  expect(e?.code).toBe("ENV_UNAVAILABLE");
});
