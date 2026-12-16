// J10: a ticket's files were reachable only by curl against the v1 API. `tw attachments` lists
// them (v1 `/tasks/{id}/files.json`) and `--download <dir>` saves them, following the site's
// redirect to storage without sending the tw-auth cookie there.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { join } from "path";
import { BELZ_CONFIG_DIR } from "@belzabar/core";
import { fakeFetch, respond, runCommand, withTempEnvConfig, type FakeFetch, type TempEnvConfig } from "@belzabar/core/testing";
import * as attachmentsModule from "../../commands/attachments/index";

/** `tw` is not env-aware (bin/options NOT_ENV_AWARE_NAMESPACES). */
const attachments = { ...attachmentsModule, envAware: false };
import { saveTeamworkSession } from "../../lib/auth";

const SITE = "https://tw.example.test";
const STORE = "https://store.example.test";

/** The v1 listing's shape (keys as the site sends them; values invented). */
const v1File = (id: number, name: string, size: number, version = 1) => ({
  id: String(id),
  originalName: name,
  name,
  size: String(size),
  version: String(version),
  "uploaded-date": "2026-07-30T12:35:56Z",
  "uploaded-by-user-first-name": "User",
  "uploaded-by-user-last-name": "0001",
  description: "",
});
const LISTING = { project: { id: "1", files: [v1File(11, "spec.md", 5), v1File(12, "data.xlsx", 3, 2), v1File(13, "spec.md", 4)] } };

let ff: FakeFetch | null = null;
let cfg: TempEnvConfig | null = null;
let dir = "";
beforeEach(async () => {
  cfg = withTempEnvConfig({ envs: {}, teamwork: { baseUrl: SITE, email: "me@example.test", password: "p", passwordEncoding: "plain" } });
  await saveTeamworkSession({ twAuth: "cookie-1" });
  dir = mkdtempSync(join(tmpdir(), "tw-files-"));
});
afterEach(() => {
  ff?.restore();
  cfg?.restore();
  ff = cfg = null;
  rmSync(dir, { recursive: true, force: true });
  rmSync(join(BELZ_CONFIG_DIR, "sessions", "teamwork.json"), { force: true });
});

function site(extra: Array<{ method?: string; url: string | RegExp; response: unknown }> = []) {
  ff = fakeFetch([
    { method: "GET", url: `${SITE}/tasks/123/files.json`, response: LISTING },
    ...extra,
  ]).install();
  return ff;
}

test("lists the task's files with numbers, uploader and version", async () => {
  site();
  const r = await runCommand(attachments, ["123"]);
  expect(r.envelope?.ok).toBe(true);
  expect(r.envelope?.data).toMatchObject({ taskId: 123, total: 3 });
  expect((r.envelope?.data as any).attachments[1]).toEqual({
    id: 12, name: "data.xlsx", size: 3, version: 2, uploadedAt: "2026-07-30T12:35:56Z", uploadedBy: "User 0001", description: "",
  });
});

test("--download follows the redirect to storage (no cookie there) and keeps same-named files apart", async () => {
  const f = site([
    { method: "GET", url: /action=viewFile&fileId=11&v=1/, response: respond({ status: 302, headers: { location: `${STORE}/a/spec.md?sig=x` } }) },
    { method: "GET", url: /action=viewFile&fileId=12&v=2/, response: respond({ status: 302, headers: { location: "/TWFiles/12/data.xlsx" } }) },
    { method: "GET", url: `${SITE}/TWFiles/12/data.xlsx`, response: respond({ status: 302, headers: { location: `${STORE}/b/data.xlsx?sig=y` } }) },
    { method: "GET", url: /action=viewFile&fileId=13&v=1/, response: respond({ status: 302, headers: { location: `${STORE}/c/spec.md?sig=z` } }) },
    { method: "GET", url: `${STORE}/a/spec.md?sig=x`, response: respond({ status: 200, headers: { "content-type": "text/markdown" }, text: "hello" }) },
    { method: "GET", url: `${STORE}/b/data.xlsx?sig=y`, response: respond({ status: 200, text: "xyz" }) },
    { method: "GET", url: `${STORE}/c/spec.md?sig=z`, response: respond({ status: 200, text: "spec" }) },
  ]);
  const out = join(dir, "files");
  const r = await runCommand(attachments, ["123", "--download", out]);
  expect(r.envelope?.ok).toBe(true);
  const rows = (r.envelope?.data as any).downloaded as Array<{ name: string; path: string; bytes: number }>;
  expect(rows.map((x) => [x.path.slice(out.length + 1), x.bytes])).toEqual([["spec-11.md", 5], ["data.xlsx", 3], ["spec-13.md", 4]]);
  expect(readFileSync(join(out, "spec-11.md"), "utf8")).toBe("hello");
  for (const q of f.requests) {
    if (q.url.startsWith(STORE)) expect(q.headers["cookie"]).toBeUndefined();
    else expect(q.headers["cookie"]).toBe("tw-auth=cookie-1");
  }
});

test("an existing target is FILE_EXISTS before anything is downloaded; --force overwrites", async () => {
  const f = site([
    { method: "GET", url: /action=viewFile/, response: respond({ status: 200, text: "new" }) },
  ]);
  writeFileSync(join(dir, "data.xlsx"), "old");
  const r = await runCommand(attachments, ["123", "--download", dir]);
  expect(r.envelope?.error?.code).toBe("FILE_EXISTS");
  expect(f.requests.filter((q) => q.url.includes("viewFile"))).toHaveLength(0);
  const forced = await runCommand(attachments, ["123", "--download", dir, "--force"]);
  expect(forced.envelope?.ok).toBe(true);
  expect(readFileSync(join(dir, "data.xlsx"), "utf8")).toBe("new");
});

test("an unknown task is TW_NOT_FOUND; --force without --download is refused", async () => {
  ff = fakeFetch([{ method: "GET", url: `${SITE}/tasks/9/files.json`, response: respond({ status: 404, text: "" }) }]).install();
  expect((await runCommand(attachments, ["9"])).envelope?.error?.code).toBe("TW_NOT_FOUND");
  expect((await runCommand(attachments, ["9", "--force"])).envelope?.error?.code).toBe("INVALID_ARGUMENT");
  expect(existsSync(join(dir, "x"))).toBe(false);
});
