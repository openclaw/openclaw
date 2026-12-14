import { describe, expect, it } from "vitest";
import { isSystemdStartLimitHit } from "./service-runtime.js";

describe("isSystemdStartLimitHit", () => {
  it("does not counter-detect the deliberate EX_CONFIG (78) no-restart exit", () => {
    expect(
      isSystemdStartLimitHit({
        status: "stopped",
        state: "failed",
        lastExitStatus: 78,
        systemd: { result: "exit-code", nRestarts: 5, startLimitBurst: 5 },
      }),
    ).toBe(false);
  });

  it("keeps Result=start-limit-hit authoritative even after a config (78) exit", () => {
    expect(
      isSystemdStartLimitHit({
        status: "stopped",
        state: "failed",
        lastExitStatus: 78,
        systemd: { result: "start-limit-hit", nRestarts: 5, startLimitBurst: 5 },
      }),
    ).toBe(true);
  });

  it("does not flag a single failed exit below the start limit", () => {
    expect(
      isSystemdStartLimitHit({
        status: "stopped",
        state: "failed",
        systemd: { result: "exit-code", nRestarts: 1, startLimitBurst: 5 },
      }),
    ).toBe(false);
  });

  it("returns false without systemd supervision data or runtime", () => {
    expect(isSystemdStartLimitHit({ status: "stopped", state: "failed" })).toBe(false);
    expect(isSystemdStartLimitHit(undefined)).toBe(false);
  });
});
