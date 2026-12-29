// platform/ids.ts — one canonical method uuid for every command, plus the shared id guards.
import { describe, expect, test } from "bun:test";
import { isMethodId, methodUuidKey, normalizeUuid, resolveMethodRef } from "../src/platform";

const U = "4bf56e008eabe4010508af439a15ecfb";
const DASHED = "4bf56e00-8eab-e401-0508-af439a15ecfb";

describe("resolveMethodRef", () => {
  const accepted: Array<[string, string]> = [
    ["plain", U],
    ["padded like the wire", `${U}    `],
    ["leading space + tab", ` \t${U}`],
    ["upper case", U.toUpperCase()],
    ["AD URL", `https://acme-dev.qa.expertly.example/automation-designer/Test-Tester/${U}`],
    ["AD URL, trailing slash", `https://acme-dev.qa.expertly.example/automation-designer/Test-Tester/${U}/`],
    ["AD URL with query + hash", `https://acme-dev.qa.expertly.example/automation-designer/Test%20Cat/${U}?tab=1#step-3`],
    ["AD URL without scheme", `acme-dev.qa.expertly.example/automation-designer/Test-Tester/${U}`],
    ["padded URL", `  https://x.test/automation-designer/Cat/${U.toUpperCase()}  `],
  ];
  for (const [name, input] of accepted) {
    test(`accepts ${name}`, () => expect(resolveMethodRef(input)).toBe(U));
  }

  test("a dashed uuid keeps its dashes (some methods' own uuid has them), lower-cased", () => {
    for (const input of [DASHED, DASHED.toUpperCase(), `https://x.test/automation-designer/Cat/${DASHED}`]) expect(resolveMethodRef(input)).toBe(DASHED);
  });

  // Built-in methods' ids on a live env: 31-32 letters and digits, matched case-sensitively.
  test("a built-in method's odd id is kept exactly", () => {
    for (const id of ["908068b2341J909rf45fcc4ce23123e", "e1fee4a4af123ed56GTH170f40037bef", "a1oh9k99c0e74kfo0d1p012e8286384c"]) {
      expect(resolveMethodRef(` ${id}  `)).toBe(id);
      expect(resolveMethodRef(`https://x.test/automation-designer/Cat/${id}`)).toBe(id);
    }
  });

  const rejected: Array<[string, string]> = [
    ["empty", ""],
    ["31 hex", U.slice(1)],
    ["33 letters and digits", "zzf56e008eabe4010508af439a15ecfb0"],
    ["a 31-letter method name", "getStudentEnrollmentDetailsById"],
    ["an odd id with punctuation", "908068b2341J909rf45fcc4ce2312_e"],
    ["numeric chain id", "20037"],
    ["URL without uuid", "https://acme-dev.qa.expertly.example/automation-designer/Test-Tester"],
    ["uuid with inner space", "4bf56e008eab e4010508af439a15ecfb"],
  ];
  for (const [name, input] of rejected) {
    test(`rejects ${name} with INVALID_UUID`, () => {
      expect(() => resolveMethodRef(input)).toThrow(expect.objectContaining({ code: "INVALID_UUID" }));
    });
  }
});

describe("normalizeUuid", () => {
  test("trims padding, keeps case and dashes; empty → null", () => {
    expect(normalizeUuid("4037ada88a1a3ac30a1c9e63b6b0eed6    ")).toBe("4037ada88a1a3ac30a1c9e63b6b0eed6");
    expect(normalizeUuid("cbde649a-7385-4c1b-a57a-41f7f023590b")).toBe("cbde649a-7385-4c1b-a57a-41f7f023590b");
    expect(normalizeUuid("   ")).toBeNull();
    expect(normalizeUuid(null)).toBeNull();
  });
});

describe("id guards", () => {
  test("methodUuidKey folds the case of hex only; isMethodId takes every form", () => {
    expect(methodUuidKey(` ${U.toUpperCase()}  `)).toBe(U);
    expect(methodUuidKey(DASHED.toUpperCase())).toBe(DASHED);
    expect(methodUuidKey("908068b2341J909rf45fcc4ce23123e ")).toBe("908068b2341J909rf45fcc4ce23123e");
    expect([U, DASHED, "908068b2341J909rf45fcc4ce23123e"].every(isMethodId)).toBe(true);
    expect(isMethodId("prune")).toBe(false);
  });

  test("isHex32 / isEntityId / canonicalUuid", async () => {
    const { canonicalUuid, isEntityId, isHex32 } = await import("../src/platform");
    expect(isHex32(U.toUpperCase())).toBe(true);
    expect(isHex32(`${U} `)).toBe(false);
    expect(isEntityId("4bf56e00-8eab-e401-0508-af439a15ecfb")).toBe(true);
    expect(isEntityId("123")).toBe(false);
    expect(canonicalUuid("4BF56E00-8eab-e401-0508-af439a15ecfb")).toBe(U);
  });
});
