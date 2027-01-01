import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as agentDirRegistry from "../agents/agent-dir-registry.js";
import type { OpenClawConfig } from "../config/types.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import type { AgentLocalStatusesResult } from "./status.agent-local.js";
import { createStatusGatewayProbeBudget } from "./status.gateway-probe-budget.js";
import { createStatusScanCoreBootstrap } from "./status.scan.bootstrap-shared.js";
import { baseStatusGatewaySnapshot } from "./status.test-support.js";

async function scanColdStartAgents(cfg: OpenClawConfig) {
  const bootstrap = await createStatusScanCoreBootstrap<AgentLocalStatusesResult>({
    coldStart: true,
    cfg,
    configPath: "openclaw.json",
    env: {},
    hasConfiguredChannels: false,
    opts: createStatusGatewayProbeBudget(),
    gatewaySnapshot: baseStatusGatewaySnapshot,
    getAgentLocalStatuses: async () => {
      throw new Error("Cold start must not scan local sessions");
    },
  });
  return bootstrap.agentStatusPromise;
}

describe("cold-start status agent roster", () => {
  it("lists the implicit default without registering directory watches", async () => {
    using register = vi.spyOn(agentDirRegistry, "registerResolvedAgentDir").mockReturnValue(false);
    const snapshot = await scanColdStartAgents({});
    expect(register).not.toHaveBeenCalled();
    expect(snapshot.defaultId).toBe("main");
    expect(snapshot.agents.map((agent) => agent.id)).toEqual(["main"]);
    expect(snapshot.agents[0]).toMatchObject({
      sessionsPath: resolveOpenClawAgentSqlitePath({ agentId: "main" }),
      sessionsCount: 0,
      lastUpdatedAt: null,
      lastActiveAgeMs: null,
    });
  });

  it("keeps the configured roster and custom agent directory", async () => {
    const agentDir = path.resolve("custom-ops");
    const snapshot = await scanColdStartAgents({
      agents: {
        ownership: "explicit",
        entries: { ops: { name: "Ops", agentDir }, main: { name: "Main" } },
      },
    });
    expect(snapshot.agents.map((agent) => agent.id).toSorted()).toEqual(["main", "ops"]);
    expect(snapshot.defaultId).toBeNull();
    expect(snapshot.agents.find((agent) => agent.id === "ops")?.sessionsPath).toBe(
      path.join(agentDir, "openclaw-agent.sqlite"),
    );
  });

  it("preserves a configured compatibility owner", async () => {
    const snapshot = await scanColdStartAgents({
      agents: {
        ownership: "explicit",
        defaults: { systemAgent: { agentId: "main" } },
        entries: { ops: {}, main: {} },
      },
    });
    expect(snapshot.defaultId).toBe("main");
  });
});
