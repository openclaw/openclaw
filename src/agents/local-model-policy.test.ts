import { describe, expect, it, vi } from "vitest";
import { resolveLocalModelPolicy } from "./local-model-policy.js";

const power = vi.hoisted(() => ({ read: vi.fn(() => "battery" as const) }));

vi.mock("../infra/host-power.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/host-power.js")>()),
  getHostPowerSource: power.read,
}));

describe("resolveLocalModelPolicy", () => {
  it.each(["ac", "battery"] as const)("preloads and never unloads by default on %s", (source) => {
    expect(resolveLocalModelPolicy({}, source)).toEqual({
      preloadOnChatOpen: true,
      unloadAfterMs: 0,
    });
  });

  it.each([
    ["ac", { preloadOnChatOpen: true, unloadAfterMs: 1_800_000 }],
    ["battery", { preloadOnChatOpen: false, unloadAfterMs: 300_000 }],
  ] as const)("reads the %s column", (source, expected) => {
    const config = {
      models: {
        localModels: {
          preloadOnChatOpen: { pluggedIn: true, onBattery: false },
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
      preloadOnChatOpen: true,
      unloadAfterMs: 900_000,
    });
    expect(power.read).not.toHaveBeenCalled();
    const differing = {
      models: {
        localModels: {
          preloadOnChatOpen: { onBattery: false },
          unloadAfterMs: { pluggedIn: 0, onBattery: 300_000 },
        },
      },
    };
    expect(resolveLocalModelPolicy(differing)).toEqual({
      preloadOnChatOpen: false,
      unloadAfterMs: 300_000,
    });
    expect(power.read).toHaveBeenCalledOnce();
  });

  it("reads the power source only for the value whose own columns differ", () => {
    power.read.mockClear();
    const preloadDiffers = {
      models: {
        localModels: {
          preloadOnChatOpen: { pluggedIn: true, onBattery: false },
          unloadAfterMs: { pluggedIn: 0, onBattery: 0 },
        },
      },
    };
    expect(resolveLocalModelPolicy(preloadDiffers).unloadAfterMs).toBe(0);
    const unloadDiffers = { models: { localModels: { unloadAfterMs: { onBattery: 300_000 } } } };
    expect(resolveLocalModelPolicy(unloadDiffers).preloadOnChatOpen).toBe(true);
    expect(power.read).not.toHaveBeenCalled();
  });
});
