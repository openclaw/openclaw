import path from "node:path";
import type { OpenClawConfig } from "openclaw/plugin-sdk/memory-core-host-runtime-core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { formatExtraPaths, resolveMemoryAgent } from "./cli-runtime-common.js";

describe("resolveMemoryAgent", () => {
  function explicitFleet(systemAgentId?: string): OpenClawConfig {
    return {
      agents: {
        ownership: "explicit",
        entries: { alpha: {}, ops: {} },
        ...(systemAgentId ? { defaults: { systemAgent: { agentId: systemAgentId } } } : {}),
      },
    };
  }

  it("uses a configured system agent and honors an explicit override", () => {
    const cfg = explicitFleet("ops");
    expect(resolveMemoryAgent(cfg)).toBe("ops");
    expect(resolveMemoryAgent(cfg, " alpha ")).toBe("alpha");
  });

  it.each([
    ["missing", undefined],
    ["removed", "removed-agent"],
  ])("requires agent selection when the system agent is %s", (_label, systemAgentId) => {
    expect(() => resolveMemoryAgent(explicitFleet(systemAgentId))).toThrow(
      "Multiple agents are configured",
    );
  });

  it.each([
    ["  ", "--agent must not be blank"],
    ["unknown", 'Unknown agent id "unknown"'],
  ])("rejects invalid explicit agent %j even with a system agent", (agentId, message) => {
    expect(() => resolveMemoryAgent(explicitFleet("ops"), agentId)).toThrow(message);
  });

  it("preserves implicit and marked legacy defaults and sole-agent selection", () => {
    const legacy = { agents: { entries: { alpha: {}, ops: { name: "Ops", default: true } } } };
    expect(resolveMemoryAgent({})).toBe("main");
    expect(resolveMemoryAgent(legacy)).toBe("ops");
    expect(resolveMemoryAgent({ agents: { ownership: "explicit", entries: { alpha: {} } } })).toBe(
      "alpha",
    );
  });
});

describe("formatExtraPaths", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("prints evergreen policy with and without a glob pattern", () => {
    vi.stubEnv("OPENCLAW_HOME", path.resolve("openclaw-home-fixture"));
    const workspaceDir = path.resolve("openclaw-format-fixture");
    expect(
      formatExtraPaths(workspaceDir, [
        { path: "reference", evergreen: true },
        { path: "notes", pattern: "runbooks/**/*.md", evergreen: true },
      ]),
    ).toEqual([
      `${path.join(workspaceDir, "reference")} (evergreen)`,
      `${path.join(workspaceDir, "notes")} (pattern: runbooks/**/*.md, evergreen)`,
    ]);
  });
});
