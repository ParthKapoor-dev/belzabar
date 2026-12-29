// Built-in methods whose own uuid is dashed or not hex (the server matches a uuid exactly):
// the read commands open them, and a dashed spelling of a 32-hex uuid still works.
import { readFileSync } from "fs";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { fakeFetch, respond, runCommand, withTempEnvConfig, type FakeFetch, type TempEnvConfig } from "@belzabar/core/testing";
import grepCommand from "../../commands/grep/index";
import outputsCommand from "../../commands/outputs/index";
import showCommand from "../../commands/show/index";
import stateCommand from "../../commands/state/index";
import { CacheManager } from "../../lib/cache";
import { isMethodGone, markMethodGone } from "../../lib/method-finder";
import { counterpart } from "../../lib/test-run";

const HEX = "41bb1b438875bd8b994196db1f12b7c2";
const PASTED = "41bb1b43-8875-bd8b-9941-96db1f12b7c2";
const OWN = "be22060c-7b01-4c14-a7c9-d4b8d25dcf47";
const ODD = "908068b2341J909rf45fcc4ce23123e";
const BODY = JSON.parse(readFileSync(`${import.meta.dir}/../fixtures/real-v2/${HEX}.v2.json`, "utf8"));

let cfg: TempEnvConfig;
let ff: FakeFetch;
beforeEach(() => {
  cfg = withTempEnvConfig({ envs: { "t-dev": { url: "https://t.test" } }, activeEnv: "t-dev" });
  // Exact match only, as the server does: any other spelling is 200 with an empty body.
  ff = fakeFetch({
    "GET *": (req: { url: string }) => {
      const m = /\/automation\/chain\/(v2\/)?([^/?]+)/.exec(req.url);
      const uuid = [HEX, OWN, ODD].find((u) => u === m?.[2]);
      if (!uuid) return respond({ status: 200, text: "" });
      return respond({ json: m![1] ? { ...BODY, uuid, metadata: { ...BODY.metadata, referenceId: null } } : { uuid, version: 1 } });
    },
  }).install();
});
afterEach(() => {
  ff.restore();
  cfg.restore();
});

describe("method uuid forms", () => {
  for (const [given, uuid] of [[HEX, HEX], [PASTED, HEX], [OWN, OWN], [ODD, ODD]] as const) {
    test(`${given} opens as ${uuid}`, async () => {
      const read = async (cmd: Parameters<typeof runCommand>[0], argv: string[]) => {
        const { envelope } = await runCommand(cmd, argv, { env: "t-dev" });
        expect(envelope?.error ?? null).toBeNull();
        return envelope!.data as any;
      };
      expect((await read(showCommand, [given, "--v2"])).summary.uuid).toBe(uuid);
      expect((await read(outputsCommand, [given])).uuid).toBe(uuid);
      expect((await read(stateCommand, [given])).input.uuid).toBe(uuid);
      expect((await read(grepCommand, ["select", "--method", given])).matches[0].uuid).toBe(uuid);
    });
  }

  test("an odd id's case counts: another case neither hits its cache nor marks it gone", async () => {
    const other = ODD.toLowerCase();
    await CacheManager.save(ODD, { uuid: ODD, version: 1 } as any, "t-dev");
    expect(await CacheManager.load(ODD, "t-dev")).not.toBeNull();
    expect(await CacheManager.load(other, "t-dev")).toBeNull();
    await CacheManager.invalidate(ODD, "t-dev");
    await markMethodGone("t-dev", other);
    expect(await isMethodGone("t-dev", ODD)).toBe(false);
  });

  test("a draft's published copy keeps its odd id", () => {
    expect(counterpart({ uuid: HEX, state: "DRAFT", referenceId: `${ODD} ` } as any)).toEqual({ draftUuid: HEX, publishedUuid: ODD });
  });
});
