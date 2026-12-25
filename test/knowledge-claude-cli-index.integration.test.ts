import { expect, it } from "vitest";
import { memoryFixture, useTestTempDirs } from "../extensions/knowledge/test-api.js";
import { buildDefaultTestCliBackend } from "../src/agents/cli-runner.test-helpers.js";
import { prepareCliTurnHookContext } from "../src/agents/cli-runner/prepare-hook-context.js";
import {
  finalizeCliSystemPrompt,
  prepareCliTurnPromptContext,
} from "../src/agents/cli-runner/prompt-context.js";
import { loadCliSessionHistoryMessages } from "../src/agents/cli-runner/session-history.js";
import type { RunCliAgentParams } from "../src/agents/cli-runner/types.js";
import { resolvePromptBuildHookResult } from "../src/agents/embedded-agent-runner/run/attempt-prompt-helpers.js";
import { SessionManager } from "../src/agents/sessions/session-manager.js";
import { projectManuallyCompactedSessionEntry } from "../src/config/sessions/session-manual-compact-entry.js";
import { createHookRunnerWithRegistry } from "../src/plugins/hooks.test-fixtures.js";

const tempDirs = useTestTempDirs();

it("keeps the Claude CLI system prompt byte-identical as its history window slides, then refreshes after a transcript trim", async () => {
  const f = await memoryFixture(tempDirs);
  await f.save("Initial garden note");
  const { runner } = createHookRunnerWithRegistry([
    {
      pluginId: "knowledge",
      hookName: "before_prompt_build",
      handler: f.hooks.before_prompt_build,
      registrationId: "standing-memory-index",
      timeoutMs: 1_000,
    },
  ]);
  const sessionManager = SessionManager.inMemory();
  const sessionId = f.sessionId;
  const sessionKey = f.context.authority.sessionKey;
  const entry: NonNullable<RunCliAgentParams["sessionEntry"]> = { sessionId, updatedAt: 0 };
  const agentId = "main";
  const prompt = "Latest turn";
  const provider = "claude-cli";
  const modelId = "claude-sonnet-4-6";
  const modelDisplay = `${provider}/${modelId}`;
  const backend = buildDefaultTestCliBackend({ systemPromptWhen: "always" }).config;

  const prepare = async (sessionEntry = entry) => {
    using resources = new DisposableStack();
    const run: RunCliAgentParams = {
      runId: "test-turn",
      sessionId,
      sessionKey,
      sessionFile: "in-memory",
      sessionManager,
      sessionEntry,
      workspaceDir: f.root,
      provider,
      model: modelId,
      prompt,
      timeoutMs: 1_000,
    };
    const { promptBuildHookContext, promptCacheEpoch } = await prepareCliTurnHookContext(run, {
      agentId,
      workspaceDir: run.workspaceDir,
      modelId,
      contextTokenBudget: 1_000,
      skip: true,
      resources,
    });
    const messages = await loadCliSessionHistoryMessages(run);
    const hookResult = await resolvePromptBuildHookResult({
      config: {},
      prompt,
      messages,
      promptCacheEpoch,
      hookCtx: {
        ...promptBuildHookContext,
        memoryAudience: f.context.authority.audience,
        assertMemoryAudienceCurrent: f.context.assertCurrent,
      },
      hookRunner: runner,
    });
    const turn = await prepareCliTurnPromptContext({
      cfg: {},
      agentId,
      sessionKey,
      sessionEntry,
      backend,
      backendId: provider,
      isNewSession: true,
      privateContext: true,
      capabilityToolNames: new Set(),
      prompt,
      systemPrompt: "Base system instructions.",
      context: [],
      prependContext: [],
      hookResult,
    });
    return {
      systemPrompt: finalizeCliSystemPrompt(turn.systemPrompt, {
        modelDisplay,
        backendResolved: {},
        params: { sessionEntry },
      }),
      messages,
      promptCacheEpoch,
    };
  };

  const oldest = Date.now();
  const later = oldest + 60_000;
  const append = (timestamp: number) =>
    sessionManager.appendMessageAsync({ role: "user", content: "Prior turn", timestamp });
  await append(oldest);
  for (let i = 2; i <= 100; i++) {
    await append(later);
  }
  const first = await prepare();
  expect(first.promptCacheEpoch).toBeDefined();
  expect(first.messages).toHaveLength(100);
  expect(first.messages[0]).toMatchObject({ timestamp: oldest });
  expect(first.systemPrompt.includes("Initial garden note")).toBe(true);

  const claim = "The garden club meets every Tuesday.";
  f.tool.tool.resolveUserMessageExcerpt = (quote: string) => (quote === claim ? quote : undefined);
  const saved = await f.service.remember(
    { attribution: "Owner", excerpt: claim, items: [{ kind: "fact", text: claim }] },
    f.tool,
  );
  expect(saved.items).toHaveLength(1);
  await append(later);
  const slid = await prepare();
  expect(slid.promptCacheEpoch).toBe(first.promptCacheEpoch);
  expect(slid.messages).toHaveLength(100);
  expect(slid.messages[0]).toMatchObject({ timestamp: later });
  expect(
    slid.systemPrompt.includes(claim),
    "a newly saved claim leaked into the sliding-window prompt",
  ).toBe(false);
  expect(
    slid.systemPrompt === first.systemPrompt,
    "system prompt bytes should remain identical",
  ).toBe(true);

  const trimmedEntry = projectManuallyCompactedSessionEntry(entry);
  const trimmed = await prepare(trimmedEntry);
  expect(trimmed.promptCacheEpoch).not.toBe(first.promptCacheEpoch);
  expect(trimmed.systemPrompt).not.toBe(first.systemPrompt);
  expect(trimmed.systemPrompt).toContain(claim);

  const target = f.fence(await f.current(saved.items[0]!.id));
  const otherChat = {
    ...f.tool,
    tool: { ...f.tool.tool, sessionKey: "agent:main:other-chat" },
  };
  const withdraw = (fence: typeof target) =>
    f.service.withdraw({ ...fence, reason: "Meeting cancelled" }, otherChat);
  await expect(
    withdraw({ ...target, expectedRevision: target.expectedRevision + 1 }),
  ).rejects.toThrow();
  expect((await prepare(trimmedEntry)).systemPrompt).toBe(trimmed.systemPrompt);

  expect((await withdraw(target)).state).toBe("published");
  const refreshed = await prepare(trimmedEntry);
  expect(refreshed.promptCacheEpoch).toBe(trimmed.promptCacheEpoch);
  expect(refreshed.systemPrompt).not.toContain(claim);
  expect((await prepare()).systemPrompt).toBe(first.systemPrompt);
});
