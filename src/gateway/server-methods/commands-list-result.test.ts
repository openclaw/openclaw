import { describe, expect, it, vi } from "vitest";
import { hasControlCommand } from "../../auto-reply/command-detection.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { createEmptyPluginRegistry } from "../../plugins/registry-empty.js";
import { withPluginRuntimeRegistryScope } from "../../plugins/runtime/gateway-request-scope.js";

vi.mock("../../skills/discovery/chat-commands.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../skills/discovery/chat-commands.js")>();
  return {
    ...actual,
    prepareSkillCommandsForAgents: vi.fn(async () => []),
  };
});

import { buildCommandsListResult } from "./commands-list-result.js";

async function listNames(cfg: OpenClawConfig, scope: "text" | "both" = "text") {
  const result = await withPluginRuntimeRegistryScope(createEmptyPluginRegistry(), () =>
    buildCommandsListResult({ cfg, agentId: "main", scope }),
  );
  return result.commands.map((command) => command.name);
}

describe("buildCommandsListResult", () => {
  it.each(["text", "both"] as const)(
    "omits restart and update when commands.restart is false (%s scope)",
    async (scope) => {
      const disabledCfg: OpenClawConfig = { commands: { restart: false } };
      const disabledNames = await listNames(disabledCfg, scope);
      expect(disabledNames).not.toContain("restart");
      expect(disabledNames).not.toContain("update");
      expect(disabledNames).toContain("help");

      const defaultNames = await listNames({}, scope);
      expect(defaultNames).toContain("restart");
      expect(defaultNames).toContain("update");
      expect(defaultNames.length).toBe(disabledNames.length + 2);

      const enabledNames = await listNames({ commands: { restart: true } }, scope);
      expect(enabledNames).toEqual(defaultNames);
    },
  );

  it("keeps restart and update recognized as control commands when commands.restart is false", () => {
    const disabledCfg: OpenClawConfig = { commands: { restart: false } };
    expect(hasControlCommand("/restart", disabledCfg)).toBe(true);
    expect(hasControlCommand("/update", disabledCfg)).toBe(true);
  });
});
