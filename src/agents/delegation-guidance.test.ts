import { describe, expect, it } from "vitest";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import {
  buildDelegationGuidanceSection,
  buildSubagentPromptGuidance,
  resolveMainSessionDelegationMode,
} from "./delegation-guidance.js";

function delegationConfig(
  delegationMode: "prefer" | "suggest",
  agentMode?: "prefer" | "suggest",
  agentId = "main",
): OpenClawConfig {
  return {
    agents: {
      defaults: { subagents: { delegationMode } },
      ...(agentMode
        ? { entries: { [agentId]: { subagents: { delegationMode: agentMode } } } }
        : {}),
    },
  };
}

describe("resolveMainSessionDelegationMode", () => {
  it.each([
    ["agent:main:main", "prefer"],
    ["agent:main:slack:channel:C01234567", "suggest"],
    ["agent:main:inbox", "prefer", { session: { mainKey: "inbox" } }],
    ["global", "prefer", { session: { scope: "global" } }],
    ["agent:main:dashboard:project", "prefer", delegationConfig("prefer")],
    ["agent:main:main", "suggest", delegationConfig("suggest")],
    [
      "agent:coordinator:dashboard:project",
      "prefer",
      delegationConfig("suggest", "prefer", "coordinator"),
      "coordinator",
    ],
    ["agent:main:main", "suggest", delegationConfig("prefer", "suggest")],
  ] satisfies [string, "prefer" | "suggest", OpenClawConfig?, string?][])(
    "resolves %s to %s",
    (sessionKey, expected, config = {}, agentId = "main") => {
      expect(resolveMainSessionDelegationMode({ config, agentId, sessionKey })).toBe(expected);
    },
  );
});

describe("buildSubagentPromptGuidance", () => {
  it.each([true, false])(
    "preserves automation collection guidance with yield available (collection=%s)",
    (canCollect) => {
      const guidance = buildSubagentPromptGuidance({
        mode: "prefer",
        isMinimal: false,
        availableTools: new Set([
          "sessions_spawn",
          "sessions_yield",
          ...(canCollect ? ["agents_wait"] : []),
        ]),
        sessionKey: "agent:main:cron:nightly-job:run:run-1",
        resolveToolName: (name) => name,
      });

      expect(guidance.inTurnCollectionGuidance).toContain(
        canCollect ? "collect=true` and wait with `agents_wait`" : "complete that work directly",
      );
      expect(guidance.inTurnCollectionGuidance).toContain(
        "`sessions_yield` ends this turn; the scheduler delivers that output",
      );
      const section = guidance.delegationSection.join("\n");
      expect(section).toContain(guidance.inTurnCollectionGuidance);
      expect(section).not.toContain("When you need announced results before replying");
      expect(section).not.toContain("Announcing spawns notify when the run ends");
    },
  );

  it("renders the same session routing whether or not the turn holds the task-suggestion grant", () => {
    const render = (granted: boolean) =>
      buildSubagentPromptGuidance({
        mode: "prefer",
        isMinimal: false,
        availableTools: new Set([
          "sessions_spawn",
          "sessions_create",
          ...(granted ? ["suggest_task", "dismiss_task"] : []),
        ]),
        sessionKey: "agent:main:dashboard:project",
        resolveToolName: (name) => name,
      }).delegationSection.join("\n");

    expect(render(true)).toContain("## Session routing");
    expect(render(true)).toContain("independent session or task: `sessions_create`");
    expect(render(true)).toContain("Sidebar if allowed: `sessions_spawn` visible, no group.");
    expect(render(true)).toContain("confirmed work outside the current task");
    expect(render(true)).toContain("proactively use `suggest_task`");
    expect(render(true)).toContain("only when available this turn");
    expect(render(true)).toBe(render(false));
  });

  it("omits session routing and suggest_task when no delegation or task-suggestion tools exist", () => {
    const guidance = buildSubagentPromptGuidance({
      mode: "suggest",
      isMinimal: false,
      availableTools: new Set(["read", "write", "edit", "exec", "process"]),
      resolveToolName: (name) => name,
    });

    expect(guidance.delegationSection).toEqual([]);
  });
});

describe("buildDelegationGuidanceSection", () => {
  const buildSection = (
    overrides: Partial<Parameters<typeof buildDelegationGuidanceSection>[0]> = {},
  ) =>
    buildDelegationGuidanceSection({
      mode: "prefer",
      isMinimal: false,
      hiddenDelegationTool: "native `spawn_agent`",
      hasVisibleSessionSpawn: true,
      hasSessionsYield: true,
      hasSubagentsList: true,
      hasSessionsSend: true,
      ...overrides,
    });

  it.each(["`sessions_spawn`", "native `spawn_agent`"])("injects %s", (hiddenDelegationTool) => {
    expect(buildSection({ hiddenDelegationTool }).join("\n")).toContain(
      `delegate via ${hiddenDelegationTool}`,
    );
  });

  it.each([false, true])(
    "keeps builds and tests with the parent (workerPlacement=%s)",
    (workerPlacement) => {
      const section = buildSection(
        workerPlacement ? { workerPlacement, hiddenDelegationTool: "" } : {},
      ).join("\n");
      expect(section).toContain(
        "when asked, for independent parallel work, or if you lack the tool",
      );
      expect(section).toContain(
        "Otherwise run your own builds, tests, and sequential work; collect long ones in the parent.",
      );
      expect(section).not.toContain("Run your own builds and tests;");
      expect(section).not.toContain("long builds/test runs");
    },
  );

  it.each([
    ["hasVisibleSessionSpawn", "`sessions_spawn` with `visible=true`"],
    ["hasSessionsSend", "`sessions_send`"],
    ["hasSessionsYield", "`sessions_yield`"],
    ["hasSubagentsList", "`subagents(action=list)`"],
  ] as const)("mentions %s only when enabled", (flag, marker) => {
    expect(buildSection().join("\n")).toContain(marker);
    expect(buildSection({ [flag]: false }).join("\n")).not.toContain(marker);
  });

  it.each([
    [
      "minimal prompts, even with session creation",
      {
        isMinimal: true,
        sessionsCreateToolName: "sessions_create",
        suggestTaskToolName: "suggest_task",
      },
    ],
    ["suggest mode without session routing tools", { mode: "suggest" }],
    ["no usable delegation tool", { hiddenDelegationTool: "", hasVisibleSessionSpawn: false }],
  ] as const)("omits the section for %s", (_name, overrides) => {
    expect(buildSection(overrides)).toEqual([]);
  });
});
