import { expect, it } from "vitest";
import { effectiveBrowserRelayAuthRelease } from "./auth-release.js";

it("keeps an unqualified source runtime strict", () => {
  expect(effectiveBrowserRelayAuthRelease()).toEqual({
    phase: "strict",
    minimumAuthVersion: 3,
    v2ExpiresAt: null,
    rehearsal: false,
  });
});
