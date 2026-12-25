import { describe, expect, it } from "vitest";
import { homeVisibleAtStartup } from "./home-session.ts";

const hello = (sessionCap?: string) => ({ auth: sessionCap ? { sessionCap } : {} });

describe("homeVisibleAtStartup", () => {
  it("follows the current hello once it arrives", () => {
    expect(homeVisibleAtStartup(hello(), null)).toBe(true);
    expect(homeVisibleAtStartup(hello("invited"), { sessionCap: undefined })).toBe(false);
  });

  it("keeps Home for a returning owner before the hello", () => {
    expect(homeVisibleAtStartup(null, {})).toBe(true);
    expect(homeVisibleAtStartup(null, { sessionCap: "all" })).toBe(true);
  });

  it("keeps Home out before the hello for a restricted or unknown account", () => {
    for (const sessionCap of ["invited", "view", "none"]) {
      expect(homeVisibleAtStartup(null, { sessionCap })).toBe(false);
    }
    expect(homeVisibleAtStartup(null, null)).toBe(false);
  });
});
