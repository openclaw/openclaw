import { describe, expect, it, vi } from "vitest";
import { resolveLocalModelPolicy } from "./local-model-policy.js";

const power = vi.hoisted(() => ({ read: vi.fn(() => "battery" as const) }));

vi.mock("../infra/host-power.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/host-power.js")>()),
  getHostPowerSource: power.read,
}));

describe("resolveLocalModelPolicy", () => {
  it.each(["ac", "battery"] as const)("never unloads by default on %s", (source) => {
    expect(resolveLocalModelPolicy({}, source)).toEqual({
      unloadAfterMs: 0,
    });
  });

  it.each([
    ["ac", { unloadAfterMs: 1_800_000 }],
    ["battery", { unloadAfterMs: 300_000 }],
  ] as const)("reads the %s column", (source, expected) => {
    const config = {
      models: {
        localModels: {
          unloadAfterMs: { pluggedIn: 1_800_000, onBattery: 300_000 },
        },
      },
    };
    expect(resolveLocalModelPolicy(config, source)).toEqual(expected);
  });

  it("uses the default for a column that is not set", () => {
    const config = { models: { localModels: { unloadAfterMs: { onBattery: 300_000 } } } };
    expect(resolveLocalModelPolicy(config, "ac").unloadAfterMs).toBe(0);
    expect(resolveLocalModelPolicy(config, "battery").unloadAfterMs).toBe(300_000);
  });

  it("reads the current power source once, and only when the columns differ", () => {
    power.read.mockClear();
    const same = {
      models: { localModels: { unloadAfterMs: { pluggedIn: 900_000, onBattery: 900_000 } } },
    };
    expect(resolveLocalModelPolicy(same)).toEqual({
      unloadAfterMs: 900_000,
    });
    expect(power.read).not.toHaveBeenCalled();
    const differing = {
      models: {
        localModels: {
          unloadAfterMs: { pluggedIn: 0, onBattery: 300_000 },
        },
      },
    };
    expect(resolveLocalModelPolicy(differing)).toEqual({
      unloadAfterMs: 300_000,
    });
    expect(power.read).toHaveBeenCalledOnce();
  });
});
