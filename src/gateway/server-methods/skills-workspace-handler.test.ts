import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { resolveSkillsAgentWorkspace } from "./skills-workspace-handler.js";
import type { GatewayRequestContext } from "./types.js";

function context(config: OpenClawConfig): GatewayRequestContext {
  return { getRuntimeConfig: () => config } as GatewayRequestContext;
}

describe("resolveSkillsAgentWorkspace", () => {
  const config: OpenClawConfig = {
    agents: {
      ownership: "explicit",
      entries: { ops: {}, research: {} },
    },
  };

  it("returns typed selection-required when an explicit fleet omits agentId", () => {
    const result = resolveSkillsAgentWorkspace({}, context(config));

    expect(result).toMatchObject({
      ok: false,
      error: { code: "INVALID_REQUEST", message: expect.stringContaining("agent") },
    });
  });

  it("uses the explicitly selected agent workspace", () => {
    const result = resolveSkillsAgentWorkspace({ agentId: "research" }, context(config));

    expect(result).toMatchObject({ ok: true, agentId: "research" });
  });

  it("rejects a selector that only matches after rewriting or is blank", () => {
    for (const agentId of ["research 中文", "   "]) {
      expect(resolveSkillsAgentWorkspace({ agentId }, context(config))).toMatchObject({
        ok: false,
        error: { code: "INVALID_REQUEST", message: `unknown agent id "${agentId}"` },
      });
    }
    expect(resolveSkillsAgentWorkspace({ agentId: "RESEARCH" }, context(config))).toMatchObject({
      ok: true,
      agentId: "research",
    });
  });
});
