import {
  apiFetch,
  CliError,
  Config,
  defineArgs,
  failWithData,
  httpRequest,
  ok,
  type CommandModule,
} from "@belzabar/core";

/**
 * `wi-impl health --env <name>`: is the env up? A stopped env answers every call with an HTML
 * 503 page, so agents polled a server-status API by hand to see when it was back.
 *
 *   1. `GET /_kvs_status` (no auth): the env's front end reports the app's state
 *      (`running`, `starting`, `stopped`, …) where the platform serves it.
 *   2. `GET /rest/api/users/me` (logs in if needed): the app answers and the account works.
 */

/** Platform path where an env's front end reports the app's state, even while it is stopped. */
export const SERVER_STATUS_PATH = "/_kvs_status";
export const PROBE_PATH = "/rest/api/users/me";
const PROBE_TIMEOUT_MS = 30_000;

type State = "running" | "stopped" | "starting" | "timeout" | "unreachable" | "error" | (string & {});

interface HealthData {
  env: string;
  baseUrl: string;
  up: boolean;
  state: State;
  /** What the front end reports (`/_kvs_status`), or null where it reports nothing. */
  serverStatus: string | null;
  /** The app's answer to the probe: HTTP status, or null when there was none. */
  httpStatus: number | null;
  /** Wall time of the probe (login included when the session had expired). */
  latencyMs: number | null;
  /** `ok`, or the login failure code; null when the app did not answer. */
  auth: string | null;
  /** Why it is not up, when it is not. */
  reason?: string;
}

export const args = defineArgs({ command: "wi-impl health" });

/** `{kvs_status}` from the front end; null when the env does not serve it (or not as JSON). */
async function serverStatus(baseUrl: string): Promise<string | null> {
  try {
    const res = await httpRequest(`${baseUrl}${SERVER_STATUS_PATH}`, { method: "GET", headers: { Accept: "application/json" }, timeoutMs: 15_000 });
    if (!res.ok) {
      await res.arrayBuffer().catch(() => undefined);
      return null;
    }
    const body = (await res.json().catch(() => null)) as { kvs_status?: unknown } | null;
    return typeof body?.kvs_status === "string" ? body.kvs_status : null;
  } catch {
    return null;
  }
}

/** The probe outcome as a state; `auth` is the login failure code when the app answered but refused us. */
function stateOf(e: CliError): { state: State; auth: string | null; httpStatus: number | null } {
  const status = (e.details as { status?: unknown } | undefined)?.status;
  const httpStatus = typeof status === "number" ? status : null;
  if (e.code === "ENV_UNAVAILABLE") return { state: "stopped", auth: null, httpStatus };
  if (e.code === "HTTP_TIMEOUT") return { state: "timeout", auth: null, httpStatus: null };
  if (e.code === "HTTP_NETWORK_ERROR") return { state: "unreachable", auth: null, httpStatus: null };
  if (e.code.startsWith("AUTH_")) return { state: "running", auth: e.code, httpStatus };
  return { state: "error", auth: null, httpStatus };
}

const command: CommandModule<undefined, HealthData> = {
  parseArgs: (argv) => {
    args.parse(argv);
    return undefined;
  },
  async execute() {
    const env = Config.activeEnv.name;
    const baseUrl = Config.cleanBaseUrl;
    const reported = await serverStatus(baseUrl);
    const data: HealthData = { env, baseUrl, up: false, state: "error", serverStatus: reported, httpStatus: null, latencyMs: null, auth: null };

    // The front end says the app is not running: no point waiting on a login.
    if (reported !== null && reported !== "running") {
      return failWithData("ENV_UNAVAILABLE", `Environment '${env}' is ${reported} (its front end reports it). Run \`wi-impl health --env ${env}\` again until it is running.`, {
        ...data,
        state: reported,
        reason: `front end reports ${reported}`,
      });
    }

    const started = Date.now();
    try {
      const res = await apiFetch(PROBE_PATH, { method: "GET", timeoutMs: PROBE_TIMEOUT_MS });
      await res.arrayBuffer().catch(() => undefined);
      data.latencyMs = Date.now() - started;
      data.httpStatus = res.status;
      if (res.ok) return ok({ ...data, up: true, state: "running", auth: "ok" });
      data.reason = `the app answered HTTP ${res.status}`;
      return failWithData("ENV_UNHEALTHY", `Environment '${env}' answered HTTP ${res.status} to ${PROBE_PATH}.`, data);
    } catch (e) {
      if (!(e instanceof CliError)) throw e;
      data.latencyMs = Date.now() - started;
      const s = stateOf(e);
      Object.assign(data, s, { reason: e.message });
      // Up but our login is refused: the env is fine, the credentials are not.
      if (s.state === "running") return failWithData(e.code, `Environment '${env}' is up, but login failed: ${e.message}`, { ...data, up: true });
      return failWithData(s.state === "stopped" ? "ENV_UNAVAILABLE" : e.code, e.message, data);
    }
  },
  presentHuman(envelope, ui) {
    const d = envelope.data as HealthData | null;
    if (!d) return;
    const mark = d.up ? "up" : "DOWN";
    ui.text(`${d.env}  ${mark}  ${d.state}${d.latencyMs !== null ? `  ${d.latencyMs} ms` : ""}${d.auth && d.auth !== "ok" ? `  login: ${d.auth}` : ""}`);
    ui.kv("baseUrl", d.baseUrl);
    if (d.serverStatus !== null) ui.kv("front end reports", d.serverStatus);
  },
};

export default command;
