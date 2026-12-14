import { describe, expect, it } from "vitest";
import { resolvePinnedMainDmOwnerFromAllowlist } from "./dm-policy-shared.js";

const normalizeEntry = (entry: string) =>
  entry
    .trim()
    .toLowerCase()
    .replace(/^demo:/, "") || undefined;

describe("resolvePinnedMainDmOwnerFromAllowlist", () => {
  it.each(["*", "demo:*"])("never pins a wildcard owner (%s)", (wildcard) => {
    expect(resolvePinnedMainDmOwnerFromAllowlist({ allowFrom: [wildcard], normalizeEntry })).toBe(
      null,
    );
  });

  it("pins a single configured owner", () => {
    expect(resolvePinnedMainDmOwnerFromAllowlist({ allowFrom: ["demo:U1"], normalizeEntry })).toBe(
      "u1",
    );
  });
});
