import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import * as agentDirRegistry from "../agents/agent-dir-registry.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import { buildColdStartAgentLocalStatuses } from "./status.scan.bootstrap-shared.js";

describe("cold-start status agent roster", () => {
  it("lists the implicit default without registering directory watches", () => {
    using register = vi.spyOn(agentDirRegistry, "registerResolvedAgentDir").mockReturnValue(false);
    const snapshot = buildColdStartAgentLocalStatuses({});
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

  it("keeps the configured roster and custom agent directory", () => {
    const agentDir = path.resolve("custom-ops");
    const snapshot = buildColdStartAgentLocalStatuses({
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

  it("preserves a configured compatibility owner", () => {
    const snapshot = buildColdStartAgentLocalStatuses({
      agents: {
        ownership: "explicit",
        defaults: { systemAgent: { agentId: "main" } },
        entries: { ops: {}, main: {} },
      },
    });
    expect(snapshot.defaultId).toBe("main");
  });
});
