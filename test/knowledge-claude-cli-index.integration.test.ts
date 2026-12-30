import { expect, it, vi } from "vitest";
import {
  memoryIndexFixture,
  memoryFixture,
  useTestTempDirs,
} from "../extensions/knowledge/test-api.js";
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
import {
  PROJECT_MEMORY_BUDGET_MS,
  ProjectMemoryBudget,
} from "../src/plugins/project-memory-budget.js";

const tempDirs = useTestTempDirs();

it("keeps the Claude CLI system prompt byte-identical as its history window slides, then refreshes after a transcript trim", async () => {
  const f = await memoryFixture(tempDirs);
  const garden = await f.save("Initial garden note");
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

  const prepare = async (sessionEntry = entry, projectMemoryBudget?: ProjectMemoryBudget) => {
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
      projectMemoryBudget,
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

  const oldest = Date.now() - 120_000;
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
    {
      attribution: "Owner",
      excerpt: claim,
      items: [{ kind: "decision", text: claim, subject: garden.id }],
    },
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
  expect(trimmed.systemPrompt).toContain(`  - decision: ${claim}`);

  const prepareWithBudget = async (remainingMs = 0, sessionEntry = trimmedEntry) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const budget = new ProjectMemoryBudget();
      await budget.run(async () => {
        vi.advanceTimersByTime(PROJECT_MEMORY_BUDGET_MS - remainingMs);
      });
      const turn = prepare(sessionEntry, budget);
      await vi.advanceTimersByTimeAsync(remainingMs + 1);
      return await turn;
    } finally {
      vi.useRealTimers();
    }
  };

  let saveFinished = false;
  const busySave = Promise.resolve(f.save("Another garden note")).finally(() => {
    saveFinished = true;
  });
  try {
    const warm = await prepareWithBudget(10);
    expect(saveFinished).toBe(false);
    expect(warm.systemPrompt, "remaining budget must return the pinned index during a save").toBe(
      trimmed.systemPrompt,
    );
    const busy = await prepareWithBudget();
    expect(saveFinished).toBe(false);
    expect(busy.systemPrompt, "spent budget must return the pinned index during a save").toBe(
      trimmed.systemPrompt,
    );
  } finally {
    await busySave;
  }

  const withdrawNote = async (id: string) =>
    f.service.withdraw({ ...f.fence(await f.current(id)), reason: "No longer valid" }, f.tool);
  const temporary = await f.save("Temporary garden note");
  expect((await withdrawNote(temporary.id)).state).toBe("published");
  expect((await prepare(trimmedEntry)).systemPrompt).toBe(trimmed.systemPrompt);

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
  expect((await prepareWithBudget()).systemPrompt).not.toContain("## Knowledge Index");
  expect((await prepareWithBudget(0, entry)).systemPrompt).not.toContain("## Knowledge Index");
  const refreshed = await prepare(trimmedEntry);
  expect(refreshed.promptCacheEpoch).toBe(trimmed.promptCacheEpoch);
  expect(refreshed.systemPrompt).not.toContain(claim);
  expect(refreshed.systemPrompt).toBe(first.systemPrompt);
  expect((await prepare()).systemPrompt).not.toContain(claim);
});

it("returns and pins a cold index with an unrelated save queued behind the render", async () => {
  const f = await memoryIndexFixture(tempDirs);
  await f.put("old_withdrawal", { lifecycle: "withdrawn" });
  await f.put("budget_note", { title: "Budget note" });
  const onFirstUse = vi.fn();
  f.stores.onFirstUse = onFirstUse;
  const rendered = Promise.withResolvers<void>();
  const releaseSave = Promise.withResolvers<void>();
  const call = f.runtime.client.call.bind(f.runtime.client);
  let reads = 0;
  let queuedSave: Promise<void> | undefined;
  const spy = vi.spyOn(f.runtime.client, "call").mockImplementation(async (...args) => {
    if (args[0] === "memoryIndex") {
      ++reads;
    }
    const result = await call(...args);
    if (args[0] === "memoryIndex" && !queuedSave) {
      queuedSave = f.runtime.enqueue(f.access.assertCurrent, async () => {
        await releaseSave.promise;
        await f.put("queued_note", { title: "Queued note" });
      });
      rendered.resolve();
    }
    return result;
  });

  const hooks: Parameters<typeof createHookRunnerWithRegistry>[0] = [];
  f.api.on = (hookName, handler, options) => {
    if (options?.registrationId === "standing-memory-index") {
      hooks.push({
        pluginId: "knowledge",
        hookName,
        handler: (...args) => Reflect.apply(handler, undefined, args),
        ...options,
      });
    }
  };
  f.registerMemoryIndexHook(f.api, f.stores);
  const { runner } = createHookRunnerWithRegistry(hooks);
  const turn = (projectMemoryBudget: ProjectMemoryBudget) =>
    resolvePromptBuildHookResult({
      config: {},
      prompt: "Latest turn",
      messages: [],
      promptCacheEpoch: "budget-epoch",
      hookCtx: {
        agentId: "main",
        sessionId: "budget-session",
        sessionKey: "agent:main:budget-test",
        memoryAudience: { kind: "owner-private", agentId: "main" },
      },
      hookRunner: runner,
      projectMemoryBudget,
    });

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
  try {
    const budget = new ProjectMemoryBudget();
    await budget.run(async () => vi.advanceTimersByTime(PROJECT_MEMORY_BUDGET_MS - 10));
    const pending = turn(budget);
    await rendered.promise;
    await vi.advanceTimersByTimeAsync(11);
    const prompt = await pending;
    expect(prompt?.appendSystemContext ?? "").toContain("Budget note");
    expect((await turn(budget))?.appendSystemContext).toBe(prompt?.appendSystemContext);
  } finally {
    vi.useRealTimers();
    spy.mockRestore();
    releaseSave.resolve();
    await queuedSave;
  }
  expect(reads).toBe(1);
  expect(onFirstUse).toHaveBeenCalledOnce();
});
