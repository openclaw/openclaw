import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.js";
import { buildColdStartAgentLocalStatuses } from "./status.scan.bootstrap-shared.js";

describe("cold-start status agent roster", () => {
  it("lists the implicit default agent instead of an empty roster", () => {
    const snapshot = buildColdStartAgentLocalStatuses({} as OpenClawConfig);
    expect(snapshot.defaultId).toBe("main");
    expect(snapshot.agents.map((agent) => agent.id)).toEqual(["main"]);
    expect(snapshot.agents[0]).toMatchObject({
      sessionsCount: 0,
      lastUpdatedAt: null,
      lastActiveAgeMs: null,
    });
  });

  it("keeps a configured roster and points the default at one of its agents", () => {
    const cfg = {
      agents: { ownership: "explicit", entries: { ops: { name: "Ops" }, main: { name: "Main" } } },
    } as OpenClawConfig;
    const snapshot = buildColdStartAgentLocalStatuses(cfg);
    expect(snapshot.agents.map((agent) => agent.id).sort()).toEqual(["main", "ops"]);
    expect(typeof snapshot.defaultId).toBe("string");
    expect(snapshot.agents.some((agent) => agent.id === snapshot.defaultId)).toBe(true);
  });
});
