import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { readPluginDoctorContracts } from "../../plugins/doctor-contract-registry.js";
import type { AgentMessage } from "../runtime/index.js";
import { getHistoryLimitFromSessionKey, limitHistoryTurns } from "./history.js";

const sentinel = Number.MAX_SAFE_INTEGER;

function transcript(turns: number): AgentMessage[] {
  return Array.from({ length: turns }, (_, index) => ({
    role: "user",
    content: "turn " + index,
    timestamp: index,
  }));
}

function retained(cfg: OpenClawConfig, key: string, messages: AgentMessage[], accountId?: string) {
  return limitHistoryTurns(messages, getHistoryLimitFromSessionKey(key, cfg, { accountId }));
}

describe("Doctor preserves independent session transcript limits", () => {
  it("retains the raw inherited limit when an existing retired-mode migration materializes it", async () => {
    // Doctor accepts retired fields that are deliberately absent from the current schema.
    const cfg = {
      channels: {
        telegram: {
          historyLimit: sentinel,
          includeGroupHistoryContext: "none",
          accounts: { work: { includeGroupHistoryContext: "recent" } },
        },
      },
    } as unknown as OpenClawConfig;
    const messages = transcript(76);
    const key = "agent:main:telegram:group:-100";
    const before = retained(cfg, key, messages, "work");
    const contracts = await readPluginDoctorContracts({
      config: cfg,
      pluginIds: ["telegram"],
      surface: "configRepair",
    });
    const result = contracts.applyCompatibilityMigrations(cfg);
    expect(before).toEqual(messages);
    expect(retained(result.config, key, messages, "work")).toEqual(before);
    expect(result.config.channels?.telegram?.accounts?.work?.historyLimit).toBe(sentinel);
    expect(result.config.channels?.telegram?.historyLimit).toBe(0);
    expect(contracts.applyCompatibilityMigrations(result.config).changes).toEqual([]);
  });
});
