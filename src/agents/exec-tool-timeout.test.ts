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

  it("keeps a node model timeout below the default as its kill deadline", () => {
    expect(resolveNodeExecTimeouts(30, 1800).runTimeoutMs).toBe(30_000);
  });
});
