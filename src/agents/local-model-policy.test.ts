import { expect, it, vi } from "vitest";
import {
  resolveLocalModelPreloadOnChatOpen,
  resolveLocalModelUnloadAfterMs,
} from "./local-model-policy.js";

const power = vi.hoisted(() => ({ read: vi.fn(() => "battery" as const) }));
vi.mock("../infra/host-power.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../infra/host-power.js")>()),
  getHostPowerSource: power.read,
}));

it("uses the defaults, the current power source, and skips the reading when both match", () => {
  expect(resolveLocalModelUnloadAfterMs({})).toBe(600_000);
  const custom = { models: { localModels: { unloadAfterMs: { onBattery: 300_000 } } } };
  expect(resolveLocalModelUnloadAfterMs(custom)).toBe(300_000);
  power.read.mockClear();
  const same = { models: { localModels: { unloadAfterMs: { pluggedIn: 5, onBattery: 5 } } } };
  expect(resolveLocalModelUnloadAfterMs(same)).toBe(5);
  expect(resolveLocalModelPreloadOnChatOpen({})).toBe(true);
  expect(power.read).not.toHaveBeenCalled();
  const preload = { models: { localModels: { preloadOnChatOpen: { onBattery: false } } } };
  expect(resolveLocalModelPreloadOnChatOpen(preload)).toBe(false);
});
