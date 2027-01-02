import { afterEach, describe, expect, it, vi } from "vitest";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  loadSessionEntryReadOnly,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import { clearAgentRunContext, registerAgentRunContext } from "../../infra/agent-run-registry.js";
import * as updateStatusState from "../../infra/update-status-state.js";
import {
  createDiagnosticEmbeddedRunOwner,
  closeDiagnosticEmbeddedRunOwner,
} from "../../logging/diagnostic-run-activity.js";
import {
  initializeGlobalHookRunner,
  resetGlobalHookRunner,
} from "../../plugins/hook-runner-global.js";
import type { PluginHookAgentContext } from "../../plugins/hook-types.js";
import { createMockPluginRegistry } from "../../plugins/hooks.test-fixtures.js";
import { enqueuePluginNextTurnInjection } from "../../plugins/host-hook-state.js";
import { clearActivePluginRegistry, setActivePluginRegistry } from "../../plugins/runtime.js";
import { createPluginRecord } from "../../plugins/status.test-helpers.js";
import { createReplyOperation } from "../../sessions/session-controller.operation.js";
import { createSessionControllerWatchdog } from "../../sessions/session-controller.watchdog.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import * as bashProcessDurable from "../bash-process-durable.js";
import {
  clearTestEmbeddedRun,
  createEmbeddedRunHandle,
  registerTestEmbeddedRun,
} from "../embedded-agent-runner/runs.test-support.js";
import { forgetPromptBuildDrainCacheForRun } from "../plugin-turn-context.js";
import { withAgentPromptProjects } from "../prompt-projects.js";
import { withGatewayToolCallerIdentity } from "../tools/gateway-caller-context.js";
import { awaitAgentHarnessAgentEndHook } from "./lifecycle-hook-helpers.js";
import { resolveAgentHarnessBeforePromptBuildResult as buildBase } from "./prompt-compaction-hook-helpers.js";

function buildPrompt(overrides: Partial<Parameters<typeof buildBase>[0]>) {
  return buildBase({
    prompt: "hello",
    developerInstructions: "base",
    messages: [],
    ctx: {},
    ...overrides,
  });
}

type Hook = Parameters<typeof createMockPluginRegistry>[0][number];
function promptHook(handler: Hook["handler"], options: Partial<Omit<Hook, "handler">> = {}): Hook {
  return { hookName: "before_prompt_build", handler, ...options };
}
function installHooks(...hooks: Hook[]) {
  initializeGlobalHookRunner(createMockPluginRegistry(hooks));
}

function toolAuthority(activeToolNames = () => ["memory_search"]) {
  return { fingerprint: "synthetic", activeToolNames, assertActive: () => undefined };
}

afterEach(async () => {
  resetGlobalHookRunner();
  await clearActivePluginRegistry();
  forgetPromptBuildDrainCacheForRun("harness-injection-run");
});

describe("resolveAgentHarnessBeforePromptBuildResult", () => {
  it("stops deferring a stall when a native handle cancels during prompt assembly", async () => {
    const ctx = {
      agentId: "main",
      sessionKey: "agent:main:prompt",
      sessionId: "native-prompt",
      runId: "prompt-run",
    };
    const operation = createReplyOperation({ ...ctx, resetTriggered: false });
    const watchdogAttempt = operation.watchdog.attachAttempt({ assertCurrent() {} });
    const diagnosticOwner = createDiagnosticEmbeddedRunOwner({ ...ctx, watchdogAttempt });
    const controller = new AbortController();
    const handle = {
      ...createEmbeddedRunHandle({ runId: ctx.runId, abort: () => controller.abort() }),
      diagnosticOwner,
      isAborted: () => controller.signal.aborted,
    };
    const entered = createDeferredCore();
    const finish = createDeferredCore();
    installHooks(
      promptHook(async () => {
        entered.resolve();
        await finish.promise;
        return {};
      }),
    );
    registerTestEmbeddedRun(
      ctx.sessionId,
      handle,
      ctx.sessionKey,
      undefined,
      ctx.agentId,
      operation,
    );
    const pending = withGatewayToolCallerIdentity(
      {
        ...ctx,
        operationalRunInstance: { runId: ctx.runId, instanceId: "native-instance" },
        watchdogAttempt,
      },
      () => buildPrompt({ ctx }),
    );
    try {
      await entered.promise;
      expect(operation.watchdog.snapshot().waits).toHaveLength(1);
      handle.abort();
      expect(operation.abortSignal.aborted).toBe(false);
      expect(operation.watchdog.snapshot().waits).toEqual([]);
    } finally {
      finish.resolve();
      await pending;
      clearTestEmbeddedRun(ctx.sessionId, handle, ctx.sessionKey);
      closeDiagnosticEmbeddedRunOwner(diagnosticOwner);
      operation.complete();
    }
  });

  it("protects the admitted caller's prompt waits and retains its pinned instructions on retry", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "performance"] });
    vi.setSystemTime(0);
    const watchdog = createSessionControllerWatchdog({
      startedAtMs: 0,
      isCurrent: () => true,
      readPhase: () => "active",
      requestStop: () => "blocked",
      expireCleanup: () => "blocked",
    });
    watchdog.progress("semantic", "tool:completed");
    const stallAt = watchdog.snapshot().semanticDeadlineAtMs;
    const first = createDeferredCore();
    const entered = createDeferredCore();
    const second = createDeferredCore();
    const authorized = createDeferredCore();
    const index = vi.fn(() => ({ appendSystemContext: "Pinned index" }));
    const ctx = { agentId: "main", sessionKey: "agent:main:prompt", runId: "prompt-run" };
    const caller = {
      ...ctx,
      operationalRunInstance: { runId: ctx.runId, instanceId: "prompt-instance" },
      watchdogAttempt: watchdog.attachAttempt({ assertCurrent() {} }),
    };
    const build = (runId: string) =>
      withGatewayToolCallerIdentity(caller, () =>
        buildPrompt({ ctx: { ...ctx, runId }, toolAuthority: toolAuthority() }),
      );
    const observeWaits = vi.fn(() => watchdog.snapshot().waits);
    const probe = async () => {
      await Promise.resolve();
      observeWaits();
    };
    installHooks(
      { hookName: "agent_turn_prepare", timeoutMs: 30, handler: probe },
      promptHook(
        async () => {
          entered.resolve();
          await first.promise;
          return { prependContext: "initial" };
        },
        { timeoutMs: stallAt + 20 },
      ),
      promptHook(index, { pluginId: "knowledge", registrationId: "standing-memory-index" }),
      promptHook(
        async () => {
          authorized.resolve();
          await second.promise;
          return { appendContext: "late" };
        },
        { pluginId: "knowledge", registrationId: "claim-search", requiresToolAuthority: true },
      ),
    );
    registerAgentRunContext(ctx.runId, ctx);
    const pending = build(ctx.runId);
    try {
      await entered.promise;
      expect(observeWaits).toHaveReturnedWith([]);
      expect(watchdog.decide(stallAt)).toMatchObject({
        action: "observe",
        reason: "deferred_maintenance",
        deadlineAtMs: stallAt + 20,
      });
      caller.watchdogAttempt.setExecutionDeadline(stallAt + 1);
      expect(watchdog.decide(stallAt + 1).reason).toBe("execution_deadline");
      caller.watchdogAttempt.setExecutionDeadline(undefined);
      await vi.advanceTimersByTimeAsync(stallAt);
      first.resolve();
      await authorized.promise;
      expect(watchdog.snapshot().waits).toEqual([
        { kind: "deferred_maintenance", deadlineAtMs: stallAt + 1_000 },
      ]);
      expect(watchdog.decide(stallAt + 1_000)).toMatchObject({
        reason: "progress",
        deadlineAtMs: 2 * stallAt,
      });
      expect(watchdog.snapshot()).toMatchObject({
        semanticProgressAtMs: 0,
        lastProgressReason: "tool:completed",
      });
      await vi.advanceTimersByTimeAsync(1_000);
      const initial = await pending;
      expect(initial.prompt).toBe("initial\n\nhello");
      expect(initial.developerInstructions).toContain("Pinned index");
      expect(watchdog.snapshot().waits).toEqual([]);
      expect(watchdog.decide(2 * stallAt)).toMatchObject({
        reason: "semantic_stall",
        deadlineAtMs: 2 * stallAt,
      });

      second.resolve();
      index.mockImplementationOnce(() => {
        vi.advanceTimersByTime(2);
        return { appendSystemContext: "Pinned index" };
      });
      await expect(build(ctx.runId)).resolves.toEqual(initial);
      expect(index).toHaveBeenLastCalledWith(
        expect.anything(),
        expect.objectContaining({ hookInvocation: expect.objectContaining({ cacheOnly: true }) }),
      );

      observeWaits.mockClear();
      installHooks(promptHook(probe));
      await build("another-run");
      expect(observeWaits).toHaveReturnedWith([]);
    } finally {
      first.resolve();
      second.resolve();
      await pending;
      clearAgentRunContext(ctx.runId);
      watchdog.close();
      vi.useRealTimers();
    }
  });

  it("delivers queued injections without prompt hooks and reuses them within the run", async () => {
    await withOpenClawTestState({ label: "harness-injection" }, async (state) => {
      const storePath = state.path("sessions.json");
      const config = { agents: { entries: { main: {} } }, session: { store: storePath } };
      await state.writeConfig(config);
      setRuntimeConfigSnapshot(config);
      const sessionKey = "agent:main:main";
      const registry = createMockPluginRegistry([]);
      registry.plugins.push(createPluginRecord({ id: "injector", status: "loaded" }));
      setActivePluginRegistry(registry);
      await replaceSessionEntry(
        { sessionKey, storePath },
        { sessionId: "session-1", updatedAt: Date.now() },
      );
      expect(
        await enqueuePluginNextTurnInjection({
          cfg: config,
          pluginId: "injector",
          injection: { sessionKey, text: "queued workflow context" },
        }),
      ).toMatchObject({ enqueued: true });
      const build = () =>
        buildPrompt({
          ctx: { config, sessionKey, agentId: "main", runId: "harness-injection-run" },
        });
      const first = await build();
      expect(first.prompt.match(/queued workflow context/g)).toHaveLength(1);
      await awaitAgentHarnessAgentEndHook({
        event: { runId: "harness-injection-run", messages: [], success: false },
        ctx: { runId: "harness-injection-run", sessionKey, agentId: "main" },
      });
      expect((await build()).prompt).toBe(first.prompt);
      expect(
        loadSessionEntryReadOnly({ sessionKey, storePath })?.pluginNextTurnInjections,
      ).toBeUndefined();
    });
  });

  it.each([
    { content: undefined, expected: "hello" },
    { content: "hello", expected: "hello" },
    {
      content: [
        { type: "text", text: "What do you remember" },
        { type: "image", mimeType: "image/png", data: "synthetic-image" },
        { type: "text", text: "about my preferences?" },
      ],
      expected: "What do you remember\nabout my preferences?",
    },
  ] satisfies { content: PersistedUserTurnMessage["content"] | undefined; expected: string }[])(
    "preserves admitted content and identity through projected prompts: $content",
    async ({ content, expected }) => {
      const handler = vi.fn(async (_event: unknown) => undefined);
      const history = [{ role: "user", content: "Earlier request" }];
      const ctx = {
        trigger: "user",
        accountId: "account-a",
        channel: "telegram",
        channelId: "chat-a",
        senderId: "sender-a",
        chatId: "chat-a",
        channelContext: { sender: { id: "sender-a" }, chat: { id: "chat-a" } },
      } satisfies Parameters<typeof buildBase>[0]["ctx"];
      const expectedContext = structuredClone(ctx);
      installHooks(promptHook(handler), promptHook(handler, { requiresToolAuthority: true }));
      const result = await buildPrompt({
        ctx,
        prompt: "Current message: hello",
        currentInboundContext: {
          text: "Prior conversation: remember my preference",
          promptJoiner: "\n",
        },
        currentUserMessage:
          content === undefined ? "hello" : { content, idempotencyKey: "original:user" },
        currentUserMessageId: content === undefined ? "message-1" : undefined,
        messages: async () => history,
        toolAuthority: toolAuthority(),
      });
      expect(result.prompt).toBe(
        "Prior conversation: remember my preference\nCurrent message: hello",
      );
      expect(result.promptInputRange).toEqual({ start: 0, end: result.prompt.length });
      expect(handler).toHaveBeenCalledTimes(2);
      for (const [event] of handler.mock.calls) {
        expect(event).toMatchObject({
          currentUserMessage: expected,
          currentUserMessageId: content === undefined ? "message-1" : "original:user",
          prompt: expect.stringContaining("Prior conversation:"),
          messages: history,
        });
      }
      expect(handler).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining(expectedContext),
      );
    },
  );

  it("isolates nested prompt history across authorized rebuilds", async () => {
    const messages = [
      {
        role: "assistant",
        content: [{ type: "toolCall", arguments: { nested: { value: "original" } } }],
        __openclaw: { upstreamUserText: "x".repeat(1024 * 1024), mirrorIdentity: "synthetic" },
      },
    ];
    const retained: (typeof messages)[] = [];
    installHooks(
      promptHook(
        (event) => {
          expect(event).not.toHaveProperty("currentUserMessage");
          expect(event).not.toHaveProperty("currentUserMessageId");
          const snapshot = (event as { messages: typeof messages }).messages;
          expect(snapshot[0]!["__openclaw"]).toEqual({ mirrorIdentity: "synthetic" });
          expect(snapshot[0]!.content[0]!.arguments.nested.value).toBe("original");
          retained.push(snapshot);
          snapshot[0]!.content[0]!.arguments.nested.value = "immediate mutation";
          return { prependContext: "contribution" };
        },
        { requiresToolAuthority: true },
      ),
    );
    const build = () =>
      buildPrompt({
        messages,
        toolAuthority: toolAuthority(() => ["read"]),
      });
    expect((await build()).prompt).toBe("contribution\n\nhello");
    expect(messages[0]!.content[0]!.arguments.nested.value).toBe("original");
    retained[0]![0]!.content[0]!.arguments.nested.value = "retained mutation";
    expect((await build()).prompt).toBe("contribution\n\nhello");
    expect(retained[0]).not.toBe(retained[1]);
    expect(messages[0]!.content[0]!.arguments.nested.value).toBe("original");
  });
  it("re-runs authorized enrichment for each fallback candidate of one turn", async () => {
    const eligibleModels = new Set(["primary", "fallback"]);
    const seen: unknown[] = [];
    installHooks(
      promptHook(
        (event, ctx) => {
          const { modelId } = ctx as PluginHookAgentContext;
          seen.push([modelId, (event as { continuity?: unknown }).continuity]);
          return eligibleModels.has(modelId ?? "")
            ? { prependContext: `private recall for ${modelId}` }
            : undefined;
        },
        { requiresToolAuthority: true },
      ),
    );
    const build = (modelId: string, state: "resumed" | "invalidated") =>
      buildPrompt({
        ctx: { sessionKey: "agent:main:main", sessionId: "session-1", modelId },
        toolAuthority: toolAuthority(),
        continuity: { state, history: "none" },
      });
    const prompts = await withAgentPromptProjects(async () => {
      const primary = (await build("primary", "resumed")).prompt;
      const fallback = (await build("fallback", "invalidated")).prompt;
      eligibleModels.clear();
      return [primary, fallback, (await build("fallback", "invalidated")).prompt];
    });
    expect(prompts).toEqual([
      "private recall for primary\n\nhello",
      "private recall for fallback\n\nhello",
      "hello",
    ]);
    expect(seen).toEqual([
      ["primary", { state: "resumed", history: "none" }],
      ["fallback", { state: "invalidated", history: "none" }],
      ["fallback", { state: "invalidated", history: "none" }],
    ]);
  });
  it("preserves registration chaining while isolating prepare and authorized dispatches", async () => {
    const messages = [{ role: "user", content: [{ type: "text", text: "original" }] }];
    const calls: string[] = [];
    let activeToolNames: string[] = [];
    const mutate = (event: unknown, expected: string, next: string) => {
      const snapshot = (event as { messages: typeof messages }).messages;
      expect(snapshot[0]!.content[0]!.text).toBe(expected);
      snapshot[0]!.content[0]!.text = next;
      calls.push(next);
      return { prependContext: next };
    };
    installHooks(
      promptHook((event) => mutate(event, "original", "prepare"), {
        hookName: "agent_turn_prepare",
      }),
      promptHook(
        (event) => ({
          ...mutate(event, "original", "first"),
          toolsAllow: ["message"],
        }),
        { priority: 10 },
      ),
      promptHook((event) => mutate(event, "first", "second"), { priority: 0 }),
      promptHook(
        (event, ctx) => {
          expect((ctx as PluginHookAgentContext).toolAuthority?.allows("memory_search")).toBe(
            false,
          );
          return mutate(event, "original", "authorized");
        },
        {
          requiresToolAuthority: true,
        },
      ),
    );
    const result = await buildPrompt({
      messages,
      developerInstructions: {
        build: ({ toolsAllow }) => {
          calls.push("build");
          activeToolNames = toolsAllow ?? [];
          return "base instructions";
        },
      },
      toolAuthority: toolAuthority(() => activeToolNames),
    });
    expect(calls).toEqual(["prepare", "first", "second", "build", "authorized"]);
    expect(result.prompt).toBe("prepare\n\nfirst\n\nsecond\n\nauthorized\n\nhello");
    expect(result).not.toHaveProperty("systemPromptReplaced");
    expect(messages[0]!.content[0]!.text).toBe("original");
  });
  it("classifies restrictive globs before building system instructions", async () => {
    const toolsAllow = ["read*"];
    installHooks(
      promptHook(() => ({
        appendSystemContext: "after replacement",
        prependSystemContext: "before replacement",
        systemPrompt: "hook replacement",
        toolsAllow,
      })),
    );
    const build = vi.fn(() => "policy-filtered base");

    const result = await buildPrompt({
      prompt: "answer directly",
      developerInstructions: { build },
    });

    expect(build).toHaveBeenCalledWith({ toolsAllow, hasToolRestrictions: true });
    expect(result).toMatchObject({
      toolsAllow,
      systemPromptReplaced: true,
      threadDeveloperInstructions: "hook replacement",
      turnDeveloperInstructions:
        "---\n\nOpenClaw plugin-injected system context. This block is not workspace file content.\n\nbefore replacement\n\n---\n\n---\n\nOpenClaw plugin-injected system context. This block is not workspace file content.\n\nafter replacement\n\n---",
      developerInstructions:
        "---\n\nOpenClaw plugin-injected system context. This block is not workspace file content.\n\nbefore replacement\n\n---\n\nhook replacement\n\n---\n\nOpenClaw plugin-injected system context. This block is not workspace file content.\n\nafter replacement\n\n---",
    });
    expect(result.developerInstructions).not.toContain("policy-filtered base");
  });

  it("injects the pending-update exec hint for eligible harnesses without changing cached instructions", async () => {
    const now = Date.now();
    const needle = "A Gateway update restart is pending.";
    const scheduleSpy = vi.spyOn(updateStatusState, "getUpdateSchedule");
    const durableSpy = vi
      .spyOn(bashProcessDurable, "canStartDurableExecProcess")
      .mockResolvedValue(true);
    const active = {
      channel: "stable",
      autoEnabled: true,
      campaign: {
        id: "camp-h",
        state: "countdown",
        announcedAtMs: now - 1_000,
        applyAtMs: now + 60_000,
        forceAtMs: now + 900_000,
        updatedAtMs: now,
      },
    } satisfies NonNullable<ReturnType<typeof updateStatusState.getUpdateSchedule>>;
    const ctx = { agentId: "main", sessionKey: "agent:main:main", config: {} };
    const toolNames = () => ["exec", "process"];
    try {
      scheduleSpy.mockReturnValue(active);

      const inline = await buildPrompt({
        developerInstructions: "cached",
        ctx,
        execContext: { toolNames },
      });
      expect(inline.developerInstructions).toBe("cached");
      expect(inline.prompt.startsWith("hello")).toBe(true);
      expect(inline.prompt).toContain("OpenClaw runtime context:");
      expect(inline.prompt).toContain(needle);
      expect(inline.prompt).toContain("non-PTY `exec` work");
      expect(inline.promptInputRange).toEqual({ start: 0, end: 5 });

      expect(
        (await buildPrompt({ ctx, toolAuthority: toolAuthority(() => ["exec", "process"]) }))
          .prompt,
      ).toBe("hello");

      expect(
        (await buildPrompt({ ctx: { ...ctx, sandboxed: true }, execContext: { toolNames } }))
          .prompt,
      ).toBe("hello");
      expect(
        (
          await buildPrompt({
            ctx: { ...ctx, sandboxed: true },
            execContext: {
              toolNames,
              bashElevated: { enabled: true, allowed: true, defaultLevel: "on" },
            },
          })
        ).prompt,
      ).toContain(needle);
      expect(
        (
          await buildPrompt({
            ctx,
            execContext: { toolNames, execOverrides: { host: "node" } },
          })
        ).prompt,
      ).toBe("hello");
    } finally {
      scheduleSpy.mockRestore();
      durableSpy.mockRestore();
    }
  });
});
