import * as runtimeEnv from "openclaw/plugin-sdk/runtime-env";
import { expect, it, vi } from "vitest";
import { browserRelayV2DeadlineDelay } from "./auth-release.js";

it("admits v2 only from build time through the last millisecond of the 14-day grace", () => {
  using build = vi.spyOn(runtimeEnv, "resolveRuntimeServiceBuiltAt");
  build.mockReturnValue("2030-01-01T00:00:00.000Z");
  const deadline = Date.parse("2030-01-15T00:00:00.000Z");
  expect(browserRelayV2DeadlineDelay(deadline - 1)).toBe(1);
  expect(browserRelayV2DeadlineDelay(deadline)).toBeNull();
  expect(browserRelayV2DeadlineDelay(Date.parse("2029-12-31"))).toBeNull();
  build.mockReturnValue(null);
  expect(browserRelayV2DeadlineDelay(deadline)).toBeNull();
});
