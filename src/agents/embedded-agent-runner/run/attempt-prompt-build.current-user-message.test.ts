import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  clearRuntimeConfigSnapshot,
  setRuntimeConfigSnapshot,
} from "../../../config/runtime-snapshot.js";
import type { PluginHookBeforePromptBuildEvent } from "../../../plugins/hook-before-agent-start.types.js";
import { createHookRunner } from "../../../plugins/hooks.js";
import type { PersistedUserTurnMessage } from "../../../sessions/user-turn-input.types.js";
import type { UserTurnTranscriptRecorder } from "../../../sessions/user-turn-transcript.types.js";
import { prepareSystemAgentRunAdmission } from "../../admitted-run-context.js";
import { forgetPromptBuildDrainCacheForRun } from "../../plugin-turn-context.js";
import {
  createTestSession,
  registerAgentSessionLoopTestLifecycle,
  testModel,
} from "../../sessions/agent-session-loop-correctness.test-support.js";
import { createStubTool } from "../../test-helpers/agent-tool-stubs.js";
import { prepareEmbeddedAttemptPromptAssembly } from "./attempt-prompt-build.js";
import type { EmbeddedRunAttemptParams } from "./types.js";

type PromptAssemblyInput = Parameters<typeof prepareEmbeddedAttemptPromptAssembly>[0];

vi.mock("../../../plugins/host-hook-state.js", () => ({
  drainPluginNextTurnInjectionContext: vi.fn(async () => ({ queuedInjections: [] })),
}));

registerAgentSessionLoopTestLifecycle();

afterEach(() => {
  vi.restoreAllMocks();
  clearRuntimeConfigSnapshot();
});

function createRecorderStub(
  message?: PersistedUserTurnMessage,
  options?: { persistedMessage?: PersistedUserTurnMessage },
) {
  const resolveMessage = vi.fn(async () => message);
  const getPersistedMessage = vi.fn(() => options?.persistedMessage);
  const recorder = {
    message,
    resolveMessage,
    getPersistedMessage,
    getAdmissionReceipt: () => undefined,
  } as unknown as UserTurnTranscriptRecorder;
  return { recorder, resolveMessage, getPersistedMessage };
}

async function runAssemblyWithPromptHooks({
  attempt: attemptOverrides = {},
  isRawModelRun = false,
  preparedUserTurnMessage,
  priorMessages,
}: {
  attempt?: Partial<EmbeddedRunAttemptParams>;
  isRawModelRun?: boolean;
  preparedUserTurnMessage?: PersistedUserTurnMessage;
  priorMessages?: PromptAssemblyInput["activeSession"]["messages"];
} = {}) {
  const runId = "current-user-msg-test";
  const config = attemptOverrides.config ?? {};
  setRuntimeConfigSnapshot(config);
  const { session, sessionManager } = await createTestSession({
    customTools: [createStubTool("read")],
  });
  if (priorMessages) {
    session.agent.state.messages = priorMessages;
  }
  const admission = prepareSystemAgentRunAdmission(config, runId, "main", "current-user-msg-test");
  onTestFinished(() => {
    admission.close();
    forgetPromptBuildDrainCacheForRun(runId);
  });

  const standardEvents: PluginHookBeforePromptBuildEvent[] = [];
  const authorizedEvents: PluginHookBeforePromptBuildEvent[] = [];
  const hookRunner = createHookRunner({
    hooks: [],
    plugins: [],
    typedHooks: [
      {
        pluginId: "standard-memory-plugin",
        hookName: "before_prompt_build",
        source: "test",
        handler: async (event: PluginHookBeforePromptBuildEvent) => {
          standardEvents.push(event);
          return { prependContext: "[Standard hook context]" };
        },
      },
      {
        pluginId: "authorized-memory-plugin",
        hookName: "before_prompt_build",
        source: "test",
        requiresToolAuthority: true,
        handler: async (event: PluginHookBeforePromptBuildEvent) => {
          authorizedEvents.push(event);
          return { appendContext: "[Authorized hook context]" };
        },
      },
    ],
  });

  const attempt: PromptAssemblyInput["attempt"] = {
    admittedRunContext: await admission.admit("embedded"),
    config,
    model: testModel,
    provider: testModel.provider,
    prompt: "Remember our deploy target is Fly.",
    runId,
    sessionId: runId,
    sessionKey: `agent:main:${runId}`,
    sessionPersistence: "detached",
    toolAuthorityFingerprint: "authority-test",
    trigger: "user",
    workspaceDir: "/tmp/current-user-msg-test",
    ...attemptOverrides,
  };

  await prepareEmbeddedAttemptPromptAssembly({
    attempt,
    activeSession: session,
    sessionManager,
    hookRunner,
    hookAgentId: "main",
    diagnosticTrace: { traceId: "11111111111111111111111111111111" },
    isRawModelRun,
    ...(preparedUserTurnMessage ? { preparedUserTurnMessage } : {}),
    sessionAgentId: "main",
    runtimeModel: testModel.id,
    systemPromptText: "Base system prompt",
    runAbortSignal: new AbortController().signal,
    hasBaselineTools: () => session.getActiveToolNames().length > 0,
    applyPromptBuildToolsAllow: () => [],
    setActiveSessionSystemPrompt: () => {},
  });

  return { standardEvents, authorizedEvents };
}

describe("embedded runner currentUserMessage propagation", () => {
  it("passes preparedUserTurnMessage text and idempotencyKey without calling resolveMessage", async () => {
    const { recorder, resolveMessage } = createRecorderStub({
      role: "user",
      content: "Should not call resolveMessage",
      timestamp: 100,
      idempotencyKey: "ignored-key",
    });
    const preparedUserTurnMessage: PersistedUserTurnMessage = {
      role: "user",
      content: "Switch the Atlas deploy target to Fly.",
      timestamp: 200,
      idempotencyKey: "msg-direct-1",
      provenance: { kind: "external_user", sourceChannel: "webchat" },
    };

    const { standardEvents, authorizedEvents } = await runAssemblyWithPromptHooks({
      attempt: {
        prompt: "Conversation info:\nSwitch the Atlas deploy target to Fly.",
        userTurnTranscriptRecorder: recorder,
      },
      preparedUserTurnMessage,
      priorMessages: [
        { role: "user", content: "Old question", timestamp: 50 },
        {
          role: "assistant",
          content: [{ type: "text", text: "Old answer" }],
          api: "openai-responses",
          provider: "openai",
          model: "gpt-test",
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: "stop",
          timestamp: 60,
        },
      ],
    });

    expect(resolveMessage).not.toHaveBeenCalled();
    expect(standardEvents).toHaveLength(1);
    expect(authorizedEvents).toHaveLength(1);
    for (const event of [...standardEvents, ...authorizedEvents]) {
      expect(event.currentUserMessage).toBe("Switch the Atlas deploy target to Fly.");
      expect(event.currentUserMessageId).toBe("msg-direct-1");
      expect(event.currentUserMessage).not.toContain("Conversation info:");
      expect(event.currentUserMessage).not.toContain("Old question");
    }
  });

  it("joins multi-part text blocks from preparedUserTurnMessage and skips non-text parts", async () => {
    const preparedUserTurnMessage: PersistedUserTurnMessage = {
      role: "user",
      content: [
        { type: "text", text: "First line" },
        { type: "image", mimeType: "image/png", data: "aW1hZ2U=" },
        { type: "text", text: "Second line" },
      ],
      timestamp: 200,
      idempotencyKey: "msg-parts-1",
    };

    const { standardEvents, authorizedEvents } = await runAssemblyWithPromptHooks({
      attempt: { prompt: "[media attached]\nFirst line\nSecond line" },
      preparedUserTurnMessage,
    });

    for (const event of [...standardEvents, ...authorizedEvents]) {
      expect(event.currentUserMessage).toBe("First line\nSecond line");
      expect(event.currentUserMessageId).toBe("msg-parts-1");
    }
  });

  it("emits empty string currentUserMessage for image-only preparedUserTurnMessage", async () => {
    const preparedUserTurnMessage: PersistedUserTurnMessage = {
      role: "user",
      content: [{ type: "image", mimeType: "image/png", data: "aW1hZ2U=" }],
      timestamp: 200,
      idempotencyKey: "msg-image-only",
    };

    const { standardEvents, authorizedEvents } = await runAssemblyWithPromptHooks({
      attempt: { prompt: "[media attached: /tmp/a.png (image/png)]" },
      preparedUserTurnMessage,
    });

    for (const event of [...standardEvents, ...authorizedEvents]) {
      expect(event.currentUserMessage).toBe("");
      expect(event.currentUserMessageId).toBe("msg-image-only");
    }
  });

  it("falls back synchronously to userTurnTranscriptRecorder.message when preparedUserTurnMessage is omitted", async () => {
    const { recorder, resolveMessage } = createRecorderStub({
      role: "user",
      content: "Channel turn raw body",
      timestamp: 300,
      idempotencyKey: "msg-channel-1",
      provenance: { kind: "external_user", sourceChannel: "telegram" },
    });

    const { standardEvents, authorizedEvents } = await runAssemblyWithPromptHooks({
      attempt: {
        prompt: "[Telegram] Channel turn raw body",
        userTurnTranscriptRecorder: recorder,
      },
    });

    expect(resolveMessage).not.toHaveBeenCalled();
    for (const event of [...standardEvents, ...authorizedEvents]) {
      expect(event.currentUserMessage).toBe("Channel turn raw body");
      expect(event.currentUserMessageId).toBe("msg-channel-1");
    }
  });

  it("preserves persisted request text and idempotencyKey on plugin reload continuation", async () => {
    const persistedMessage: PersistedUserTurnMessage = {
      role: "user",
      content: "Recall the Orion launch checklist",
      timestamp: 300,
      idempotencyKey: "msg-reload-1",
      provenance: { kind: "external_user", sourceChannel: "webchat" },
    };
    const { recorder, resolveMessage, getPersistedMessage } = createRecorderStub(persistedMessage, {
      persistedMessage,
    });

    const { standardEvents, authorizedEvents } = await runAssemblyWithPromptHooks({
      attempt: {
        prompt: "A plugin was reloaded while you were working. Continue.",
        pluginRuntimeRefreshUserPrompt: "Fallback prompt",
        skipPreparedUserTurnMessage: true,
        userTurnTranscriptRecorder: recorder,
      },
    });

    expect(resolveMessage).not.toHaveBeenCalled();
    expect(getPersistedMessage).toHaveBeenCalled();
    for (const event of [...standardEvents, ...authorizedEvents]) {
      expect(event.currentUserMessage).toBe("Recall the Orion launch checklist");
      expect(event.currentUserMessageId).toBe("msg-reload-1");
    }
  });

  it("fails closed on plugin reload continuation when persisted message is excluded or internal", async () => {
    const excludedMessage: PersistedUserTurnMessage = {
      role: "user",
      content: "Secret turn",
      timestamp: 300,
      idempotencyKey: "msg-reload-excluded",
      excludeFromContext: true,
    };
    const { recorder } = createRecorderStub(excludedMessage, {
      persistedMessage: excludedMessage,
    });

    const { standardEvents, authorizedEvents } = await runAssemblyWithPromptHooks({
      attempt: {
        prompt: "A plugin was reloaded while you were working. Continue.",
        pluginRuntimeRefreshUserPrompt: "Should not leak",
        skipPreparedUserTurnMessage: true,
        userTurnTranscriptRecorder: recorder,
      },
    });

    for (const event of [...standardEvents, ...authorizedEvents]) {
      expect(event).not.toHaveProperty("currentUserMessage");
      expect(event).not.toHaveProperty("currentUserMessageId");
    }
  });

  it("uses pluginRuntimeRefreshUserPrompt on plugin reload continuation when no message is persisted yet", async () => {
    const { recorder, resolveMessage } = createRecorderStub({
      role: "user",
      content: "Old recorder body",
      timestamp: 300,
      idempotencyKey: "old-id",
    });

    const { standardEvents, authorizedEvents } = await runAssemblyWithPromptHooks({
      attempt: {
        prompt: "A plugin was reloaded while you were working. Continue.",
        pluginRuntimeRefreshUserPrompt: "Recall the Orion launch checklist",
        skipPreparedUserTurnMessage: true,
        userTurnTranscriptRecorder: recorder,
      },
    });

    expect(resolveMessage).not.toHaveBeenCalled();
    for (const event of [...standardEvents, ...authorizedEvents]) {
      expect(event.currentUserMessage).toBe("Recall the Orion launch checklist");
      expect(event).not.toHaveProperty("currentUserMessageId");
    }
  });

  it("falls back to pre-notice transcriptPrompt or relayedPrompt when no prepared message is present", async () => {
    const withTranscript = await runAssemblyWithPromptHooks({
      attempt: {
        prompt: "Use SQLite for sessions.\n\n[Failed to load 1 attached image]",
        transcriptPrompt: "Use SQLite for sessions.",
      },
    });
    for (const event of [...withTranscript.standardEvents, ...withTranscript.authorizedEvents]) {
      expect(event.currentUserMessage).toBe("Use SQLite for sessions.");
      expect(event).not.toHaveProperty("currentUserMessageId");
    }

    const withRelayed = await runAssemblyWithPromptHooks({
      attempt: {
        prompt: "Direct prompt without recorder",
      },
    });
    for (const event of [...withRelayed.standardEvents, ...withRelayed.authorizedEvents]) {
      expect(event.currentUserMessage).toBe("Direct prompt without recorder");
      expect(event).not.toHaveProperty("currentUserMessageId");
    }
  });

  it("omits currentUserMessage on tainted turns", async () => {
    const { standardEvents, authorizedEvents } = await runAssemblyWithPromptHooks({
      attempt: {
        isTurnTainted: () => true,
        pluginRuntimeRefreshUserPrompt: "Should not surface when tainted",
      },
      preparedUserTurnMessage: {
        role: "user",
        content: "Tainted user text",
        timestamp: 200,
        idempotencyKey: "msg-tainted",
      },
    });

    expect(standardEvents).toHaveLength(1);
    expect(authorizedEvents).toHaveLength(1);
    for (const event of [...standardEvents, ...authorizedEvents]) {
      expect(event).not.toHaveProperty("currentUserMessage");
      expect(event).not.toHaveProperty("currentUserMessageId");
    }
  });

  it.each(["cron", "event", "manual", "memory", "overflow"] as const)(
    "omits currentUserMessage on non-user trigger=%s",
    async (trigger) => {
      const { standardEvents, authorizedEvents } = await runAssemblyWithPromptHooks({
        attempt: { trigger },
        preparedUserTurnMessage: {
          role: "user",
          content: "Should be gated",
          timestamp: 200,
          idempotencyKey: "msg-trigger",
        },
      });

      expect(standardEvents).toHaveLength(1);
      expect(authorizedEvents).toHaveLength(1);
      for (const event of [...standardEvents, ...authorizedEvents]) {
        expect(event).not.toHaveProperty("currentUserMessage");
        expect(event).not.toHaveProperty("currentUserMessageId");
      }
    },
  );

  it("omits currentUserMessage when internalEvents are present", async () => {
    const { standardEvents, authorizedEvents } = await runAssemblyWithPromptHooks({
      attempt: {
        internalEvents: [
          {
            type: "task_completion",
            source: "subagent",
            childSessionKey: "agent:main:sub-1",
            announceType: "subagent task",
            taskLabel: "subagent task",
            status: "ok",
            statusLabel: "completed successfully",
            result: "done",
            statsLine: "1 step",
            replyInstruction: "summarize",
          },
        ],
      },
      preparedUserTurnMessage: {
        role: "user",
        content: "Internal event turn",
        timestamp: 200,
        idempotencyKey: "msg-internal-events",
      },
    });

    expect(standardEvents).toHaveLength(1);
    expect(authorizedEvents).toHaveLength(1);
    for (const event of [...standardEvents, ...authorizedEvents]) {
      expect(event).not.toHaveProperty("currentUserMessage");
      expect(event).not.toHaveProperty("currentUserMessageId");
    }
  });

  it.each([
    { kind: "internal_system", sourceTool: "cron_execution" },
    { kind: "inter_session", sourceSessionKey: "agent:main:a", sourceTool: "sessions_send" },
  ] as const)("omits currentUserMessage for attempt inputProvenance=$kind", async (provenance) => {
    const { standardEvents, authorizedEvents } = await runAssemblyWithPromptHooks({
      attempt: { inputProvenance: provenance },
      preparedUserTurnMessage: {
        role: "user",
        content: "Provenance blocked",
        timestamp: 200,
        idempotencyKey: "msg-prov",
      },
    });

    expect(standardEvents).toHaveLength(1);
    expect(authorizedEvents).toHaveLength(1);
    for (const event of [...standardEvents, ...authorizedEvents]) {
      expect(event).not.toHaveProperty("currentUserMessage");
      expect(event).not.toHaveProperty("currentUserMessageId");
    }
  });

  it("fails closed when preparedUserTurnMessage has excludeFromContext=true", async () => {
    const { standardEvents, authorizedEvents } = await runAssemblyWithPromptHooks({
      attempt: { prompt: "Should not leak via relayedPrompt" },
      preparedUserTurnMessage: {
        role: "user",
        content: "Excluded secret turn",
        timestamp: 200,
        idempotencyKey: "msg-excluded",
        excludeFromContext: true,
      },
    });

    expect(standardEvents).toHaveLength(1);
    expect(authorizedEvents).toHaveLength(1);
    for (const event of [...standardEvents, ...authorizedEvents]) {
      expect(event).not.toHaveProperty("currentUserMessage");
      expect(event).not.toHaveProperty("currentUserMessageId");
    }
  });

  it.each([
    { kind: "internal_system", sourceTool: "exec" },
    { kind: "inter_session", sourceSessionKey: "agent:main:a", sourceTool: "sessions_send" },
  ] as const)(
    "fails closed when preparedUserTurnMessage has non-external provenance=$kind",
    async (provenance) => {
      const { standardEvents, authorizedEvents } = await runAssemblyWithPromptHooks({
        attempt: { prompt: "Should not leak via relayedPrompt" },
        preparedUserTurnMessage: {
          role: "user",
          content: "Internal message",
          timestamp: 200,
          idempotencyKey: "msg-internal-msg",
          provenance,
        },
      });

      expect(standardEvents).toHaveLength(1);
      expect(authorizedEvents).toHaveLength(1);
      for (const event of [...standardEvents, ...authorizedEvents]) {
        expect(event).not.toHaveProperty("currentUserMessage");
        expect(event).not.toHaveProperty("currentUserMessageId");
      }
    },
  );

  it("omits currentUserMessage when skipPreparedUserTurnMessage is true without refresh prompt", async () => {
    const { recorder, resolveMessage } = createRecorderStub({
      role: "user",
      content: "Already persisted",
      timestamp: 200,
      idempotencyKey: "msg-skip",
    });

    const { standardEvents, authorizedEvents } = await runAssemblyWithPromptHooks({
      attempt: {
        prompt: "Continue.",
        skipPreparedUserTurnMessage: true,
        userTurnTranscriptRecorder: recorder,
      },
    });

    expect(resolveMessage).not.toHaveBeenCalled();
    expect(standardEvents).toHaveLength(1);
    expect(authorizedEvents).toHaveLength(1);
    for (const event of [...standardEvents, ...authorizedEvents]) {
      expect(event).not.toHaveProperty("currentUserMessage");
      expect(event).not.toHaveProperty("currentUserMessageId");
    }
  });

  it("preserves persisted request text and idempotencyKey during replayCurrentTranscript without calling resolveMessage", async () => {
    const persistedMessage: PersistedUserTurnMessage = {
      role: "user",
      content: "Switch the Atlas deploy target to Fly.",
      timestamp: 200,
      idempotencyKey: "msg-replay-1",
      provenance: { kind: "external_user", sourceChannel: "webchat" },
    };
    const { recorder, resolveMessage, getPersistedMessage } = createRecorderStub(persistedMessage, {
      persistedMessage,
    });

    const { standardEvents, authorizedEvents } = await runAssemblyWithPromptHooks({
      attempt: {
        prompt: "Retry prompt wrapper",
        replayCurrentTranscript: true,
        userTurnTranscriptRecorder: recorder,
      },
    });

    expect(resolveMessage).not.toHaveBeenCalled();
    expect(getPersistedMessage).toHaveBeenCalled();
    for (const event of [...standardEvents, ...authorizedEvents]) {
      expect(event.currentUserMessage).toBe("Switch the Atlas deploy target to Fly.");
      expect(event.currentUserMessageId).toBe("msg-replay-1");
    }
  });

  it("preserves empty string and idempotencyKey for persisted image-only input during replayCurrentTranscript", async () => {
    const persistedImageOnly: PersistedUserTurnMessage = {
      role: "user",
      content: [{ type: "image", mimeType: "image/png", data: "aW1hZ2U=" }],
      timestamp: 200,
      idempotencyKey: "msg-replay-image",
    };
    const { recorder, resolveMessage } = createRecorderStub(persistedImageOnly, {
      persistedMessage: persistedImageOnly,
    });

    const { standardEvents, authorizedEvents } = await runAssemblyWithPromptHooks({
      attempt: {
        prompt: "[media attached: /tmp/a.png (image/png)]",
        replayCurrentTranscript: true,
        userTurnTranscriptRecorder: recorder,
      },
    });

    expect(resolveMessage).not.toHaveBeenCalled();
    for (const event of [...standardEvents, ...authorizedEvents]) {
      expect(event.currentUserMessage).toBe("");
      expect(event.currentUserMessageId).toBe("msg-replay-image");
    }
  });

  it.each([
    {
      label: "excludeFromContext=true",
      message: {
        role: "user" as const,
        content: "Excluded replay turn",
        timestamp: 200,
        idempotencyKey: "msg-replay-excluded",
        excludeFromContext: true as const,
      },
    },
    {
      label: "non-external provenance",
      message: {
        role: "user" as const,
        content: "Internal replay turn",
        timestamp: 200,
        idempotencyKey: "msg-replay-internal",
        provenance: { kind: "internal_system" as const, sourceTool: "exec" },
      },
    },
  ])(
    "fails closed during replayCurrentTranscript when persisted message has $label",
    async ({ message }) => {
      const { recorder, resolveMessage } = createRecorderStub(message, {
        persistedMessage: message,
      });

      const { standardEvents, authorizedEvents } = await runAssemblyWithPromptHooks({
        attempt: {
          prompt: "Retry prompt wrapper",
          replayCurrentTranscript: true,
          userTurnTranscriptRecorder: recorder,
        },
      });

      expect(resolveMessage).not.toHaveBeenCalled();
      for (const event of [...standardEvents, ...authorizedEvents]) {
        expect(event).not.toHaveProperty("currentUserMessage");
        expect(event).not.toHaveProperty("currentUserMessageId");
      }
    },
  );

  it("omits currentUserMessage on replayCurrentTranscript when recorder has no persisted message and preserves no-recorder fallback", async () => {
    const { recorder, resolveMessage } = createRecorderStub({
      role: "user",
      content: "Unpersisted recorder body",
      timestamp: 200,
      idempotencyKey: "msg-unpersisted",
    });

    const withUnpersistedRecorder = await runAssemblyWithPromptHooks({
      attempt: {
        prompt: "Retry prompt",
        replayCurrentTranscript: true,
        userTurnTranscriptRecorder: recorder,
      },
    });

    expect(resolveMessage).not.toHaveBeenCalled();
    for (const event of [
      ...withUnpersistedRecorder.standardEvents,
      ...withUnpersistedRecorder.authorizedEvents,
    ]) {
      expect(event).not.toHaveProperty("currentUserMessage");
      expect(event).not.toHaveProperty("currentUserMessageId");
    }

    const withoutRecorder = await runAssemblyWithPromptHooks({
      attempt: {
        prompt: "Retry prompt without recorder",
        replayCurrentTranscript: true,
      },
    });
    for (const event of [...withoutRecorder.standardEvents, ...withoutRecorder.authorizedEvents]) {
      expect(event.currentUserMessage).toBe("Retry prompt without recorder");
      expect(event).not.toHaveProperty("currentUserMessageId");
    }
  });

  it("never invokes prompt hooks or emits currentUserMessage on raw model runs or settled-tool-finalization", async () => {
    const rawRun = await runAssemblyWithPromptHooks({
      isRawModelRun: true,
      preparedUserTurnMessage: {
        role: "user",
        content: "Raw model run",
        timestamp: 200,
        idempotencyKey: "msg-raw",
      },
    });
    expect(rawRun.standardEvents).toEqual([]);
    expect(rawRun.authorizedEvents).toEqual([]);

    const finalizationRun = await runAssemblyWithPromptHooks({
      attempt: { operation: "settled-tool-finalization" },
      preparedUserTurnMessage: {
        role: "user",
        content: "Settled finalization",
        timestamp: 200,
        idempotencyKey: "msg-finalization",
      },
    });
    expect(finalizationRun.standardEvents).toEqual([]);
    expect(finalizationRun.authorizedEvents).toEqual([]);
  });
});
