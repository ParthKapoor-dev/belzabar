// J7: guessed commands (`ad search`, `env list`) were a bare UNKNOWN_COMMAND. They now say
// "Did you mean …?" (details.suggestion). J12: zsh passes `"release matrix"` from a loop as ONE
// argument; that is now named as such, with the words passed apart.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { suggestCommand, type NamespacedCliOptions } from "@belzabar/core";
import { loadDevCliOptions, runCliInProcess, withTempEnvConfig, type TempEnvConfig } from "@belzabar/core/testing";
import { COMMAND_SYNONYMS } from "../bin/options";

const options: NamespacedCliOptions = { ...(await loadDevCliOptions()), unknownHint: () => null };
let cfg: TempEnvConfig | null = null;
beforeEach(() => {
  cfg = withTempEnvConfig({ envs: { dev: { url: "https://dev.example.test" } } });
});
afterEach(() => {
  cfg?.restore();
  cfg = null;
});

async function unknown(argv: string[]) {
  const r = await runCliInProcess(options, argv);
  expect(r.envelope?.error?.code).toBe("UNKNOWN_COMMAND");
  return r.envelope!.error!;
}

test("a listed synonym in a module: ad search → ad find", async () => {
  const e = await unknown(["ad", "search", "foo"]);
  expect(e.message).toBe("Unknown command: wi-impl ad search. Did you mean: wi-impl ad find?");
  expect(e.details).toEqual({ suggestion: "wi-impl ad find" });
});

test("a top-level synonym: env list → envs", async () => {
  const e = await unknown(["env", "list"]);
  expect(e.message).toContain("Did you mean: wi-impl envs?");
});

test("a close spelling needs no entry: ad shwo → ad show; nothing close → no suggestion", async () => {
  expect((await unknown(["ad", "shwo", "x"])).details).toEqual({ suggestion: "wi-impl ad show" });
  const none = await unknown(["ad", "zzzzzzzz"]);
  expect(none.message).toBe("Unknown command: wi-impl ad zzzzzzzz");
  expect(none.details).toBeUndefined();
});

test("one argument holding a space (zsh loop) → the words passed apart", async () => {
  const top = await unknown(["release matrix", "--help"]);
  expect(top.message).toContain("'release matrix' reached wi-impl as ONE argument");
  expect(top.details).toEqual({ suggestion: "wi-impl release matrix" });
  const inModule = await unknown(["ad", "show 4bf7"]);
  expect(inModule.details).toEqual({ suggestion: "wi-impl ad show 4bf7" });
});

test("human mode prints the suggestion under the error", async () => {
  const r = await runCliInProcess(options, ["ad", "search", "foo"], { llm: false });
  expect(r.exitCode).toBe(1);
  expect(r.stderr).toContain("Did you mean: wi-impl ad find?");
});

test("suggestCommand: a space token whose first word is not a command is not split", () => {
  expect(suggestCommand("wi-impl", "foo bar", ["ad", "envs"])).toBeNull();
});

test("every synonym names a real command, and no guess is one", () => {
  const commands = new Set<string>(Object.keys(options.topLevel));
  for (const [ns, def] of Object.entries(options.namespaces)) {
    commands.add(ns);
    for (const name of Object.keys(def.commands ?? {})) commands.add(`${ns} ${name}`);
  }
  for (const [guess, real] of Object.entries(COMMAND_SYNONYMS)) {
    expect(commands.has(real)).toBe(true);
    expect(commands.has(guess)).toBe(false);
  }
});

test("ad category <id> (a read guess) names the commands that read a category", async () => {
  const r = await runCliInProcess(options, ["ad", "category", "15"]);
  expect(r.envelope?.error?.code).toBe("INVALID_ACTION");
  expect(r.envelope?.error?.message).toContain("wi-impl ad find --category 15");
});
