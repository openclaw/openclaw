import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  findSkillUsageMatch,
  recordSkillUsed,
} from "../agents/agent-tools.before-tool-call.diagnostics.js";
import {
  resetSubagentRegistryForTests,
  seedSubagentRunForReadTest,
} from "../agents/subagents/registry/subagent-registry.test-helpers.js";
import {
  registerAgentRunContext,
  resetAgentRunRegistryForTest,
} from "../infra/agent-run-registry.js";
import { useLoadingFixture } from "../skills/loading/loading.test-support.js";
import { buildSkillSnapshot } from "../skills/loading/workspace-skill-prompt.js";
import { syncWorkspaceSkills } from "../skills/loading/workspace-skill-sync.runtime.js";
import { consumeRunSkillUsage, recordRunSkillUsage } from "../skills/runtime/run-usage.js";
import { writeWorkspaceSkills } from "../skills/test-support/e2e-test-helpers.js";
import { createChatRunState } from "./server-chat-state.js";
import { findBackgroundableTurn } from "./session-background-turn.js";

const fixture = useLoadingFixture("background-turn-");

afterEach(() => {
  consumeRunSkillUsage("run-workflow");
  consumeRunSkillUsage("run-instruction");
  resetAgentRunRegistryForTest();
  return resetSubagentRegistryForTests({ persist: false });
});

describe("findBackgroundableTurn", () => {
  it("offers the workflow selected for the run even if its source changes after staging", async () => {
    const source = await fixture.createDir();
    const target = await fixture.createDir();
    const options = {
      bundledSkillsDir: path.join(source, ".bundled"),
      managedSkillsDir: path.join(source, ".managed"),
      config: { plugins: { enabled: false }, skills: { load: { watch: false } } },
    };
    const workflow = { metadata: '{"openclaw":{"kind":"workflow"}}' };
    const stock = { name: "stock-check", description: "Count stock" };
    const concise = { name: "concise-replies", description: "Reply briefly" };
    await writeWorkspaceSkills(source, [{ ...stock, ...workflow }, concise]);
    const skillsSnapshot = await buildSkillSnapshot(source, options);
    const skillUsagePaths = await syncWorkspaceSkills({
      ...options,
      sourceWorkspaceDir: source,
      targetWorkspaceDir: target,
      skillsSnapshot,
    });
    await writeWorkspaceSkills(source, [stock, { ...concise, ...workflow }]);
    for (const [runId, key, name] of [
      ["run-workflow", "a", stock.name],
      ["run-instruction", "b", concise.name],
    ] as const) {
      const sessionKey = "agent:main:dashboard:" + key;
      registerAgentRunContext(runId, { sessionKey, projectSessionActive: true });
      const match = findSkillUsageMatch({
        toolName: "read",
        toolParams: { path: path.join(target, "skills", name, "SKILL.md") },
        ctx: { skillUsagePaths },
      });
      if (!match) {
        throw new Error("Missing staged skill " + name);
      }
      recordSkillUsed({ ctx: { runId, sessionKey }, toolName: "read", match });
      expect(
        findSkillUsageMatch({
          toolName: "skills_read",
          toolParams: { name },
          ctx: { skillsSnapshot },
        })?.workflow,
      ).toBe(match.workflow);
    }
    expect(findBackgroundableTurn({}, "dashboard:a", "run-workflow")).toEqual({
      runId: "run-workflow",
      skillName: "stock-check",
      sessionKey: "agent:main:dashboard:a",
    });
    expect(findBackgroundableTurn({}, "agent:main:dashboard:b", "run-instruction")).toBeUndefined();
  });

  it("records the latest skill read and announces its workflow once", () => {
    const read = {
      runId: "run-workflow",
      name: "stock-check",
      source: "workspace",
      activation: "read",
    } as const;
    recordRunSkillUsage({ ...read, skillFile: "initial" });
    const workflow = { ...read, skillFile: "staged", workflow: true } as const;
    expect(recordRunSkillUsage(workflow)?.workflow).toBe(true);
    expect(recordRunSkillUsage(workflow)).toBeUndefined();
    expect(consumeRunSkillUsage(read.runId)).toMatchObject([{ skillFile: "staged" }]);
  });

  it("does not move a turn that already reports to another chat", () => {
    const dir = fixture.root;
    registerAgentRunContext("run-workflow", {
      sessionKey: "agent:main:dashboard:a",
      projectSessionActive: true,
    });
    recordRunSkillUsage({
      runId: "run-workflow",
      name: "stock-check",
      source: "workspace",
      activation: "read",
      workflow: true,
    });
    expect(findBackgroundableTurn({}, "dashboard:a", "finished-run")).toBeUndefined();
    expect(findBackgroundableTurn({}, "dashboard:a", "run-workflow")?.runId).toBe("run-workflow");
    const runs = createChatRunState();
    runs.registry.add("run-workflow", {
      sessionKey: "agent:main:dashboard:a",
      clientRunId: "queued",
    });
    expect(findBackgroundableTurn({}, "dashboard:a", "queued", undefined, runs)).toMatchObject({
      runId: "queued",
      executionRunId: "run-workflow",
    });
    seedSubagentRunForReadTest({
      runId: "run-workflow",
      childSessionKey: "agent:main:dashboard:a",
      requesterSessionKey: "agent:main:dashboard:copy",
      requesterStorePath: dir,
      controllerStorePath: dir,
    });

    expect(findBackgroundableTurn({}, "agent:main:dashboard:a", "run-workflow")).toBeUndefined();
  });
});
