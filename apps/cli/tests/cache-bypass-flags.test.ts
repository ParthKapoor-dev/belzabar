// J6: the cache-bypass flag had two names (`ad show --force`, `ad find --refresh`) and the other
// spelling was UNKNOWN_FLAG. Every command with one now accepts both, with the same meaning.
import { expect, test } from "bun:test";
import type { AnyArgsDef } from "@belzabar/core";
import { REGISTRIES } from "../bin/options";

/**
 * Commands whose `--force` / `--refresh` bypasses a local cache (not release freeze, update or
 * file get, where --force overwrites), the key their spec declares, and argv that parses.
 */
const CACHE_BYPASS: Array<[registry: string, command: string, key: "force" | "refresh", argv: string[]]> = [
  ["integrations/automation-designer", "show", "force", ["x"]],
  ["integrations/automation-designer", "find", "refresh", ["x"]],
  ["integrations/automation-designer", "grep", "refresh", ["x", "--all"]],
  ["integrations/automation-designer", "callers", "refresh", ["x"]],
  ["integrations/page-designer", "show", "force", ["x"]],
  ["integrations/page-designer", "analyze", "force", ["x"]],
  ["integrations/page-designer", "translations", "force", ["x"]],
  ["integrations/page-designer", "page-deps", "force", ["x"]],
  ["integrations/page-designer", "find-ad-methods", "force", ["x"]],
  ["integrations/page-designer", "find", "refresh", ["x"]],
  ["integrations/migrations", "profiles", "refresh", []],
];

test.each(CACHE_BYPASS)("%s %s: --force and --refresh are the same flag", (dir, name, key, argv) => {
  const def = (REGISTRIES[dir]![name]!.module as { args: AnyArgsDef }).args;
  const flag = (a: string[]) => (def.parse(a).flags as Record<string, unknown>)[key];
  for (const spelling of ["--force", "--refresh"]) expect(flag([...argv, spelling])).toBe(true);
  expect(flag(argv)).toBe(false);
});
