import { expect, it } from "vitest";
import { clearAllCliSessions } from "../../config/sessions/cli-session-binding.js";
import { prepareCliTurnHookContext } from "./prepare-hook-context.js";
import type { RunCliAgentParams } from "./types.js";

it("gives CLI prompt-build hooks the device of a user turn only", async () => {
  const build = async (run: Partial<RunCliAgentParams>) => {
    using resources = new DisposableStack();
    const prepared = await prepareCliTurnHookContext(
      { runId: "run-1", approvalReviewerDeviceId: "device-1", ...run } as RunCliAgentParams,
      {
        agentId: "main",
        workspaceDir: "/tmp/workspace",
        modelId: "model",
        contextTokenBudget: 1000,
        skip: true,
        resources,
      },
    );
    return prepared.promptBuildHookContext.requesterDeviceId;
  };
  await expect(build({ trigger: "user" })).resolves.toBe("device-1");
  await expect(build({ trigger: "cron" })).resolves.toBeUndefined();
});

it("sets an epoch only for Claude CLI with a session entry", async () => {
  const entry = {
    sessionId: "session",
    updatedAt: 0,
    lifecycleRevision: "revision",
    cliSessionIds: { "claude-cli": "native" },
  };
  const prepare = async (provider: string, sessionEntry?: RunCliAgentParams["sessionEntry"]) => {
    using resources = new DisposableStack();
    const { promptCacheEpoch } = await prepareCliTurnHookContext(
      { provider, sessionId: "session", sessionEntry } as RunCliAgentParams,
      {
        agentId: "main",
        workspaceDir: "/tmp/workspace",
        modelId: "model",
        contextTokenBudget: 1000,
        skip: true,
        resources,
      },
    );
    return promptCacheEpoch;
  };
  await expect(prepare("claude-cli")).resolves.toBeUndefined();
  await expect(prepare("codex-cli", entry)).resolves.toBeUndefined();
  const epoch = await prepare("claude-cli", entry);
  expect(epoch).toBeDefined();
  await expect(prepare("claude-cli", { ...entry, lifecycleRevision: "new" })).resolves.not.toBe(
    epoch,
  );
  await expect(prepare("claude-cli", { ...entry, compactionCount: 1 })).resolves.not.toBe(epoch);

  const softReset = { ...entry, updatedAt: 1 };
  await expect(prepare("claude-cli", softReset)).resolves.toBe(epoch);
  clearAllCliSessions(softReset);
  await expect(prepare("claude-cli", softReset)).resolves.toBe(epoch);
});
