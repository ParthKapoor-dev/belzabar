// J1: an agent sandbox with its own HOME reads an empty ~/.wi-impl and got `{ envs: [] }` with no
// clue why. An empty list (and the ENV_NOT_SELECTED / INVALID_ENV that follow) now names the
// config.json that was read and says WI_IMPL_HOME points wi-impl at another one.
import { afterEach, expect, test } from "bun:test";
import { CONFIG_FILE_PATH, type NamespacedCliOptions } from "@belzabar/core";
import { loadDevCliOptions, runCliInProcess, withTempEnvConfig, type TempEnvConfig } from "@belzabar/core/testing";

const options: NamespacedCliOptions = await loadDevCliOptions();
let cfg: TempEnvConfig | null = null;
afterEach(() => {
  cfg?.restore();
  cfg = null;
});

test("envs with nothing configured: configPath, and a warning naming the file and WI_IMPL_HOME", async () => {
  cfg = withTempEnvConfig({ envs: {} });
  const r = await runCliInProcess(options, ["envs"]);
  expect(r.envelope?.ok).toBe(true);
  expect(r.envelope?.data).toMatchObject({ active: null, envs: [], configPath: CONFIG_FILE_PATH });
  const [warning] = (r.envelope?.meta?.warnings ?? []) as string[];
  expect(warning).toContain("No environments configured");
  expect(warning).toContain(CONFIG_FILE_PATH);
  expect(warning).toContain("WI_IMPL_HOME");
});

test("envs with environments: no warning", async () => {
  cfg = withTempEnvConfig({ envs: { dev: { url: "https://dev.example.test" } } });
  const r = await runCliInProcess(options, ["envs"]);
  expect(r.envelope?.meta?.warnings).toBeUndefined();
  expect(r.envelope?.data).toMatchObject({ active: "dev", configPath: CONFIG_FILE_PATH });
});

test("an env-aware command and --env with nothing configured say the same", async () => {
  cfg = withTempEnvConfig({ envs: {} });
  const r = await runCliInProcess(options, ["ad", "show", "x"]);
  expect(r.envelope?.error?.code).toBe("ENV_NOT_SELECTED");
  expect(r.envelope?.error?.message).toContain("WI_IMPL_HOME");
  const e = await runCliInProcess(options, ["ad", "show", "x", "--env", "dev"]);
  expect(e.envelope?.error?.code).toBe("INVALID_ENV");
  expect(e.envelope?.error?.message).toContain("WI_IMPL_HOME");
});
