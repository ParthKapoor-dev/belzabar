// `rd run` and `rd download`: they run the report as saved (its env-local
// datasource ids), need --env, and turn the server's shapes into rows / a file.
import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { runCommand, scratchDir } from "@belzabar/core/testing";
import download from "../../commands/download/index";
import run from "../../commands/run/index";
import { CATEGORY, COLUMNS, DOWNLOAD_NAME, DS, fakeRdEnv, RD_ENV, REPORT_ID, storedReport } from "./fake-rd";

const rd = fakeRdEnv();
afterEach(() => rd.restore());

describe("rd run", () => {
  test("needs --env", async () => {
    rd.install();
    const r = await runCommand(run, [REPORT_ID]);
    expect(r.envelope?.error?.code).toBe("ENV_REQUIRED_FOR_WRITE");
    expect(rd.reports.get(REPORT_ID)!.executions).toBe(0);
  });

  test("runs the saved definition and returns rows keyed by column", async () => {
    rd.install();
    const r = await runCommand(run, [REPORT_ID, "--limit", "5", "--count"], { env: RD_ENV });
    expect(r.envelope?.error ?? null).toBeNull();
    expect(r.envelope?.data).toMatchObject({
      columns: ["Day", "Total"],
      rows: [
        { Day: "2026-01-01", Total: "5" },
        { Day: "2026-01-02", Total: "7" },
      ],
      returned: 2,
      totalRows: 2,
    });
    const sent = JSON.parse(rd.lastRun!);
    expect(sent).toMatchObject({ dataSourceId: DS.id, dataSourceCategoryUuid: CATEGORY.uuid, name: "Orders by day" });
    expect(sent.filters).toHaveLength(1);
    expect(rd.ff.requests.find((q) => q.method === "POST")!.url).toContain("offset=0&limit=5");
  });

  test("a report without a datasource is RD_NO_DATASOURCE, before any run", async () => {
    rd.reports.set(REPORT_ID, storedReport({ configuration: {} }));
    rd.install();
    const r = await runCommand(run, [REPORT_ID], { env: RD_ENV });
    expect(r.envelope?.error?.code).toBe("RD_NO_DATASOURCE");
    expect(rd.reports.get(REPORT_ID)!.executions).toBe(0);
  });
});

test("an older report without a category uuid runs with its saved ids only", async () => {
  const { dataSourceCategoryUuid: _, ...cfg } = storedReport().configuration;
  rd.reports.set(REPORT_ID, storedReport({ configuration: cfg }));
  rd.install();
  const r = await runCommand(run, [REPORT_ID], { env: RD_ENV });
  expect(r.envelope?.error ?? null).toBeNull();
  const sent = JSON.parse(rd.lastRun!);
  expect(sent.dataSourceId).toBe(DS.id);
  expect(sent.dataSourceCategoryUuid).toBeUndefined();
});

describe("rd download", () => {
  test("queues the export, polls until ready and saves the file", async () => {
    rd.install();
    rd.exportPolls = 1;
    const out = join(scratchDir("rd-dl"), "r.csv");
    const r = await runCommand(download, [REPORT_ID, "--out", out], { env: RD_ENV });
    expect(r.envelope?.data).toMatchObject({ format: "csv", requestId: "req1", emailed: false, path: out });
    expect(readFileSync(out, "utf8")).toBe("Day,Total\n2026-01-01,5\n");
    const fileGet = rd.ff.requests.find((q) => q.url.startsWith("https://files.example.test"))!;
    expect(fileGet.headers["authorization"]).toBeUndefined();
    expect(rd.ff.requests.find((q) => q.url.includes("/content?"))!.url).toContain("format=CSV");
    const poll = rd.ff.requests.find((q) => q.url.includes("/reports/download/"))!;
    expect(poll.headers["content-type"]).toBe("application/json");
  });

  test("sends the report's downloadFilename and reports the file name the server gave", async () => {
    rd.install();
    const out = join(scratchDir("rd-dl"), "r.csv");
    const r = await runCommand(download, [REPORT_ID, "--out", out], { env: RD_ENV });
    expect(JSON.parse(rd.lastRun!).downloadFilename).toBe(DOWNLOAD_NAME);
    expect(r.envelope?.data).toMatchObject({ path: out, fileName: `${DOWNLOAD_NAME}.csv` });
  });

  test("a title with a long dash downloads: the name sent is ISO-8859-1 (G7)", async () => {
    const { downloadFilename: _, ...cfg } = storedReport().configuration;
    rd.reports.set(REPORT_ID, storedReport({ title: "Orders \u2013 by day \u201cnew\u201d caf\u00e9 \u0151", configuration: cfg }));
    rd.install();
    const out = join(scratchDir("rd-dl"), "r.csv");
    const r = await runCommand(download, [REPORT_ID, "--out", out], { env: RD_ENV });
    expect(r.envelope?.error ?? null).toBeNull();
    expect(JSON.parse(rd.lastRun!).downloadFilename).toBe("Orders - by day 'new' caf\u00e9 o");
    expect(r.envelope?.data).toMatchObject({ fileName: "Orders - by day 'new' caf\u00e9 o.csv" });
  });

  test("J14: a file download that stalls mid-body fails HTTP_TIMEOUT instead of hanging (it had no timeout)", async () => {
    const enc = new TextEncoder();
    rd.install([
      {
        method: "GET",
        url: /^https:\/\/files\.example\.test\//,
        response: () => new Response(new ReadableStream({ start(c) { c.enqueue(enc.encode("Day,Total\n")); } }), { status: 200 }),
      },
    ]);
    const prev = process.env.WI_IMPL_HTTP_TIMEOUT_MS;
    process.env.WI_IMPL_HTTP_TIMEOUT_MS = "40";
    try {
      const r = await runCommand(download, [REPORT_ID, "--out", join(scratchDir("rd-dl"), "r.csv")], { env: RD_ENV });
      expect(r.envelope?.error?.code).toBe("HTTP_TIMEOUT");
    } finally {
      if (prev === undefined) delete process.env.WI_IMPL_HTTP_TIMEOUT_MS;
      else process.env.WI_IMPL_HTTP_TIMEOUT_MS = prev;
    }
  });

  test("a refused file passes the store's error text through (G7)", async () => {
    rd.install([
      {
        method: "GET",
        url: /\/rest\/api\/reports\/download\/req1$/,
        response: () => ({ fileURL: `https://files.example.test/dl/r.csv?response-content-disposition=${encodeURIComponent('attachment;filename="a \u2013 b.csv"')}` }),
      },
    ]);
    const r = await runCommand(download, [REPORT_ID, "--out", join(scratchDir("rd-dl"), "r.csv")], { env: RD_ENV });
    expect(r.envelope?.error?.code).toBe("RD_DOWNLOAD_FAILED");
    expect(r.envelope?.error?.message).toBe("Downloading the export failed: HTTP 400: Header value cannot be represented using ISO-8859-1.");
  });

  test("a FAILED export stops at once and names the columns the datasource did not return (G6)", async () => {
    const extra = { id: "333", data: [], name: "Region", type: "STRING", label: "Region", width: 150, starred: false, filterable: false, reportable: true };
    rd.reports.set(REPORT_ID, storedReport({ configuration: { ...storedReport().configuration, columns: [...COLUMNS, extra] } }));
    rd.install();
    rd.exportState = "FAILED";
    const started = Date.now();
    const r = await runCommand(download, [REPORT_ID, "--wait", "60"], { env: RD_ENV });
    expect(Date.now() - started).toBeLessThan(5000);
    expect(r.envelope?.error?.code).toBe("RD_EXPORT_FAILED");
    expect(r.envelope?.error?.message).toContain("state FAILED");
    expect(r.envelope?.error?.message).toContain("Report columns not returned by the datasource: Region");
    expect(r.envelope?.error?.details).toMatchObject({ state: "FAILED", missingColumns: ["Region"] });
    expect(rd.ff.requests.filter((q) => q.url.includes("/reports/download/"))).toHaveLength(1);
  });

  test("a FAILED export with every column returned says only that", async () => {
    rd.install();
    rd.exportState = "FAILED";
    const r = await runCommand(download, [REPORT_ID], { env: RD_ENV });
    expect(r.envelope?.error?.code).toBe("RD_EXPORT_FAILED");
    expect(r.envelope?.error?.details).toMatchObject({ missingColumns: [] });
  });

  test("xlsx maps to the server's XL format", async () => {
    rd.install();
    const out = join(scratchDir("rd-dl"), "r.xlsx");
    await runCommand(download, [REPORT_ID, "--format", "xlsx", "-o", out], { env: RD_ENV });
    expect(rd.ff.requests.find((q) => q.url.includes("/content?"))!.url).toContain("format=XL");
  });
});
