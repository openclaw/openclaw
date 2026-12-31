import { describe, expect, it, vi } from "vitest";
import type { AgentCompactionConfig } from "../config/types.agent-defaults.js";
import {
  applyAgentCompactionSettingsFromConfig as applySettings,
  DEFAULT_AGENT_COMPACTION_RESERVE_TOKENS_FLOOR as reserveFloor,
} from "./agent-settings.js";
import { SettingsManager } from "./sessions/settings-manager.js";

function compactionConfig(compaction: AgentCompactionConfig) {
  return { agents: { defaults: { compaction } } };
}
const settingsWithReserve = (reserveTokens: number, enabled?: boolean) =>
  SettingsManager.inMemory({
    compaction: { reserveTokens, ...(enabled === undefined ? {} : { enabled }) },
  });
function applyReserve(
  reserveTokens?: number,
  contextTokenBudget?: number,
  compaction?: AgentCompactionConfig,
) {
  const settingsManager =
    reserveTokens === undefined ? SettingsManager.inMemory() : settingsWithReserve(reserveTokens);
  const applyOverrides = vi.spyOn(settingsManager, "applyOverrides");
  applySettings({
    settingsManager,
    contextTokenBudget,
    cfg: compaction && compactionConfig(compaction),
  });
  return { settingsManager, applyOverrides };
}

describe("applyAgentCompactionSettingsFromConfig", () => {
  it.each([false, true])("applies compaction.enabled=%s idempotently", (configuredEnabled) => {
    const settingsManager = settingsWithReserve(20_000, !configuredEnabled);
    const setCompactionEnabled = vi.spyOn(settingsManager, "setCompactionEnabled");
    const cfg = compactionConfig({ enabled: configuredEnabled });
    applySettings({ settingsManager, cfg });
    expect(settingsManager.getCompactionEnabled()).toBe(configuredEnabled);
    applySettings({ settingsManager, cfg });

    expect(setCompactionEnabled).toHaveBeenCalledExactlyOnceWith(configuredEnabled);
    expect(settingsManager.getCompactionEnabled()).toBe(configuredEnabled);
  });

  it("preserves the embedded project setting when compaction.enabled is omitted", () => {
    const settingsManager = settingsWithReserve(20_000, false);
    const setCompactionEnabled = vi.spyOn(settingsManager, "setCompactionEnabled");

    applySettings({ settingsManager, cfg: compactionConfig({}) });

    expect(settingsManager.getCompactionEnabled()).toBe(false);
    expect(setCompactionEnabled).not.toHaveBeenCalled();
  });

  it("can restore reserveTokens after a simulated resource loader reload drops them below floor", () => {
    const { settingsManager, applyOverrides } = applyReserve(16_384, 100_000);
    expect(settingsManager.getCompactionReserveTokens()).toBe(reserveFloor);
    expect(applyOverrides).toHaveBeenCalledWith({ compaction: { reserveTokens: reserveFloor } });

    settingsManager.applyOverrides({ compaction: { reserveTokens: 16_384 } });
    applySettings({ settingsManager, contextTokenBudget: 100_000 });
    expect(settingsManager.getCompactionReserveTokens()).toBe(reserveFloor);
  });

  it("does not override when already above floor", () => {
    const { settingsManager, applyOverrides } = applyReserve(32_000, undefined, {});
    expect(settingsManager.getCompactionReserveTokens()).toBe(32_000);
    expect(applyOverrides).not.toHaveBeenCalled();
  });

  it("applies keepRecentTokens when explicitly configured", () => {
    const { settingsManager, applyOverrides } = applyReserve(20_000, undefined, {
      keepRecentTokens: 15_000,
    });
    expect(settingsManager.getCompactionKeepRecentTokens()).toBe(15_000);
    expect(applyOverrides).toHaveBeenCalledWith({
      compaction: { keepRecentTokens: 15_000 },
    });
  });

  it.each([undefined, 0])("keeps the fallback tail for keepRecentTokens=%s", (keepRecentTokens) => {
    const { settingsManager, applyOverrides } = applyReserve(25_000, undefined, {
      keepRecentTokens,
    });
    expect(settingsManager.getCompactionKeepRecentTokens()).toBe(20_000);
    expect(applyOverrides).not.toHaveBeenCalled();
  });

  it("caps the effective reserve so small-context models do not compact at token one", () => {
    const { settingsManager, applyOverrides } = applyReserve(undefined, 16_384);
    expect(applyOverrides).toHaveBeenCalledWith({
      compaction: { reserveTokens: 4_096 },
    });
    expect(settingsManager.getCompactionSettings()).toEqual({
      enabled: true,
      reserveTokens: 4_096,
      keepRecentTokens: 20_000,
    });
  });

  it.each<[number | undefined, number | undefined, number]>([
    [2_048, 16_384, 4_096],
    [undefined, undefined, reserveFloor],
    [16_384, 200_000, reserveFloor],
  ])("raises reserve %s to %s-context floor %s", (initial, budget, expected) => {
    const { settingsManager, applyOverrides } = applyReserve(initial, budget);
    expect(settingsManager.getCompactionReserveTokens()).toBe(expected);
    expect(applyOverrides).toHaveBeenCalledWith({ compaction: { reserveTokens: expected } });
  });
});
