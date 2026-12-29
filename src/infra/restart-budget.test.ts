import { afterEach, expect, it, vi } from "vitest";
import { resolveGatewayRestartDrainTimeoutMs } from "./restart-budget.js";

afterEach(() => vi.unstubAllEnvs());

it.each([
  [undefined, undefined, 45_000],
  [10_000, undefined, 0],
  [15_000, undefined, 0],
  [16_000, undefined, 1_000],
  [90_000, undefined, 75_000],
  [-1, undefined, 45_000],
  [10_000, 2_000, 2_000],
  [90_000, 0, 0],
] as const)(
  "reserves shutdown time for forced restarts (replacement=%s, wait=%s, drain=%s)",
  (replacementMs, waitMs, expectedMs) => {
    vi.stubEnv(
      "OPENCLAW_TIMEOUTS",
      JSON.stringify({ "gateway.restart-replacement": replacementMs }),
    );
    expect(resolveGatewayRestartDrainTimeoutMs({ force: true, waitMs })).toBe(expectedMs);
  },
);

it("preserves an indefinite non-forced wait", () => {
  expect(resolveGatewayRestartDrainTimeoutMs({ waitMs: 0 })).toBeUndefined();
});
