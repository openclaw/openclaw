import { describe, expect, it } from "vitest";
import { resolveExecLifetime, resolveNodeExecTimeouts } from "./exec-tool-timeout.js";

describe("resolveExecLifetime", () => {
  it.each([
    ["shorter model value with a handle only ends the wait", 30, true, 1800, 30_000],
    ["longer model value extends the kill deadline", 3600, true, 3600, undefined],
    ["0 disables the kill deadline", 0, true, 0, undefined],
    ["omitted model value uses the default", undefined, true, 1800, undefined],
    ["without a handle the model value stays the kill deadline", 30, false, 30, undefined],
  ] as const)("%s", (_name, timeoutSec, canReturnHandle, killAfterSec, returnAfterMs) => {
    expect(resolveExecLifetime(timeoutSec, 1800, canReturnHandle)).toEqual({
      killAfterSec,
      ...(returnAfterMs === undefined ? {} : { returnAfterMs }),
    });
  });

  it.each([
    [5, undefined, 5_000, 10_000, 15_000],
    [5, "app", 5_000, 30_000, 35_000],
    [30, "app", 30_000, 55_000, 60_000],
    [undefined, "app", 120_000, 145_000, 150_000],
    [0, "app", 0, 125_000, 130_000],
    [0, "app", 0, 140_000, 145_000, 15_000, 125_000],
    [60, "app", 60_000, 2_147_483_647, 2_147_483_647, 2_147_483_647],
    [2_147_483, "app", 2_147_483_000, 2_147_483_647, 2_147_483_647],
  ] as const)(
    "keeps the command deadline separate from the %s second %s node transport",
    (
      seconds,
      host,
      runTimeoutMs,
      invokeDeadlineMs,
      invokeWaitMs,
      probeMs?: number,
      companionInvokeReserveMs?: number,
    ) => {
      expect(resolveNodeExecTimeouts(seconds, 120, host, probeMs)).toEqual({
        runTimeoutMs,
        invokeDeadlineMs,
        invokeWaitMs,
        companionInvokeReserveMs,
      });
    },
  );
});
