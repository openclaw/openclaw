import "./agent-runner-execution.test-support.js";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mainSessionTarget } from "../../../test/helpers/main-session-target.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import { prepareCliPromptImagePayload } from "../../agents/cli-runner/helpers.js";
import type { RunCliAgentParams } from "../../agents/cli-runner/types.js";
import {
  buildPromptImageFailureNotice,
  detectAndLoadPromptImages,
} from "../../agents/embedded-agent-runner/run/images.js";
import { FailoverError } from "../../agents/failover-error.js";
import { registerGeneratedMediaTaskActivity } from "../../agents/media-generation-activity.js";
import { resetGeneratedMediaTaskActivityForTests } from "../../agents/media-generation-activity.test-support.js";
import type { SessionEntry } from "../../config/sessions.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { resetPluginRuntimeStateForTest, setActivePluginRegistry } from "../../plugins/runtime.js";
import { createUserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import {
  createSqliteTranscriptTarget,
  readTranscriptMessages,
} from "../../sessions/user-turn-transcript.test-support.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { withOpenClawTestState } from "../../test-utils/openclaw-test-state.js";
import type { TemplateContext } from "../templating.js";
import { createTestUserTurnRecorder } from "./agent-runner-execution.transcript.test-support.js";

const {
  createCliFollowupRun: createCliRun,
  createMinimalRunAgentTurnParams,
  expectMockCallArgFields,
  getExecuteAgentTurnForTest,
  makeTestSessionStorePath,
  requireMockCall,
  requireRecord,
  setupAgentRunnerExecutionTestState,
} = await import("./agent-runner-execution.test-support.js");
const state = await setupAgentRunnerExecutionTestState();
const { installSessionPlacementAdmissionProvider } =
  await import("../../agents/session-placement-admission.js");

afterEach(resetGeneratedMediaTaskActivityForTests);

function rejectUnexpectedCompactionSuccessor(): never {
  throw new Error("Unexpected compaction successor during CLI session routing test");
}

describe("executeAgentTurn: CLI session routing", () => {
  it.each([{ provider: "webchat", messageId: "rpc-run-id", currentMessageId: undefined }])(
    "carries prepared route facts without leaking $provider identity into replies",
    async ({ provider, messageId, currentMessageId }) => {
      const { isInternalMessageChannel } = await vi.importActual<
        typeof import("../../utils/message-channel.js")
      >("../../utils/message-channel.js");
      state.isInternalMessageChannelMock.mockImplementation((channel) =>
        isInternalMessageChannel(typeof channel === "string" ? channel : undefined),
      );
      const followupRun = createCliRun("claude-cli", "claude-sonnet-4-6");
      state.runCliAgentMock.mockResolvedValueOnce({
        payloads: [{ text: "done" }],
        meta: {},
      });
      followupRun.originatingThreadId = 42;
      followupRun.run.conversationToolPolicy = {
        allow: ["read", "sessions_spawn"],
        deny: ["exec"],
      };
      followupRun.run.execOverrides = { host: "node", node: "mac-a" };
      followupRun.run.bashElevated = { enabled: true, allowed: true, defaultLevel: "full" };
      followupRun.run.runtimePolicySessionKey = "agent:main:telegram:default:direct:sender-static";
      followupRun.run.thinkingCatalog = [
        {
          provider: "claude-cli",
          id: "claude-sonnet-4-6",
          contextWindow: 400_000,
          contextTokens: 321_000,
          input: ["text", "image"],
        },
      ];

      const executeAgentTurn = await getExecuteAgentTurnForTest();
      const result = await executeAgentTurn(
        createMinimalRunAgentTurnParams({
          followupRun,
          sessionCtx: {
            Provider: provider,
            OriginatingChannel: "telegram",
            OriginatingTo: "12345",
            MessageSid: messageId,
            MessageThreadId: "stale-topic",
          } as unknown as TemplateContext,
        }),
      );

      expect(result.kind).toBe("success");
      expectMockCallArgFields(state.runCliAgentMock, 0, "CLI run params", {
        modelContextWindow: 400_000,
        modelContextTokens: 321_000,
        currentThreadTs: "42",
        currentMessageId,
        conversationToolPolicy: { allow: ["read", "sessions_spawn"], deny: ["exec"] },
        execOverrides: { host: "node", node: "mac-a" },
        bashElevated: { enabled: true, allowed: true, defaultLevel: "full" },
        runtimePolicySessionKey: "agent:main:telegram:default:direct:sender-static",
      });
    },
  );

  async function runSlackCliTurn(sessionCtx: Record<string, unknown>) {
    setActivePluginRegistry(
      createTestRegistry([
        {
          pluginId: "slack",
          plugin: {
            ...createChannelTestPluginBase({ id: "slack" }),
            threading: {
              buildToolContext: ({
                context,
              }: {
                context: {
                  To?: string;
                  CurrentMessageId?: string | number;
                  MessageThreadId?: string | number;
                  ReplyToMode?: string;
                };
              }) => {
                const threadTs =
                  context.MessageThreadId != null ? String(context.MessageThreadId) : undefined;
                return {
                  currentChannelId: context.To,
                  currentMessagingTarget: "channel:team",
                  currentThreadTs: threadTs ?? String(context.CurrentMessageId),
                  replyToMode: threadTs ? "all" : context.ReplyToMode,
                  sameChannelThreadRequired: threadTs !== undefined,
                };
              },
            },
          },
          source: "test",
        },
      ]),
    );
    try {
      const followupRun = createCliRun("claude-cli", "claude-opus-4-7");
      state.runCliAgentMock.mockResolvedValueOnce({
        payloads: [{ text: "done" }],
        meta: {},
      });
      const executeAgentTurn = await getExecuteAgentTurnForTest();
      const result = await executeAgentTurn(
        createMinimalRunAgentTurnParams({
          followupRun,
          sessionCtx: {
            Provider: "slack",
            OriginatingChannel: "slack",
            OriginatingTo: "channel:C123",
            ChatType: "channel",
            MessageSid: "1700000000.000200",
            ReplyToMode: "off",
            ...sessionCtx,
          } as unknown as TemplateContext,
        }),
      );
      expect(result.kind).toBe("success");
    } finally {
      resetPluginRuntimeStateForTest();
    }
  }

  it("passes the channel ID, adapter alias and thread to the CLI together", async () => {
    await runSlackCliTurn({ MessageThreadId: "1700000000.000100" });

    expectMockCallArgFields(state.runCliAgentMock, 0, "CLI run params", {
      currentChannelId: "channel:C123",
      currentMessagingTarget: "channel:team",
      currentThreadTs: "1700000000.000100",
      replyToMode: "all",
    });
  });

  it("sends a stranded-reply retry as host input without changing its provenance (#206304)", async () => {
    const executeAgentTurn = await getExecuteAgentTurnForTest();
    const human = createCliRun("claude-cli", "claude-opus-5");
    human.run.inputProvenance = { kind: "external_user" };
    const retry = { ...human, strandedReplyRetry: true };
    for (const followupRun of [human, retry]) {
      state.runCliAgentMock.mockResolvedValueOnce({ payloads: [{ text: "done" }], meta: {} });
      await executeAgentTurn(createMinimalRunAgentTurnParams({ followupRun }));
    }
    const [humanParams, retryParams] = state.runCliAgentMock.mock.calls.map(([p]) => p);
    expect(humanParams?.promptOrigin).toBeUndefined();
    expect(retryParams).toMatchObject({
      promptOrigin: "host",
      inputProvenance: { kind: "external_user" },
    });
  });

  it.each([false, true])(
    "keeps a refused recording visible but only replays dispatched sound (sent: %s)",
    async (sent) => {
      await withOpenClawTestState({ label: "recording-refusal" }, async ({ workspaceDir }) => {
        const target = createSqliteTranscriptTarget({ dir: workspaceDir });
        const media = [
          { url: "media://inbound/clip.wav", contentType: "audio/wav", nativeAudio: true as const },
        ];
        const recorder = createUserTurnTranscriptRecorder({
          target,
          message: {
            role: "user",
            content: "listen",
            timestamp: 1,
            idempotencyKey: "recording:user",
            __openclaw: { media, chatSendRuntime: { recordingRevision: "original" } },
          },
        });
        await recorder.persistApproved();
        if (sent) {
          recorder.markSentToProvider?.();
        }
        const followupRun = createCliRun("claude-cli", "claude-opus-5");
        followupRun.media = media;
        followupRun.userTurnTranscriptRecorder = recorder;
        const execute = await getExecuteAgentTurnForTest();
        const result = await execute(createMinimalRunAgentTurnParams({ followupRun }));
        expect(result.kind).toBe("final");
        expect(state.runCliAgentMock).not.toHaveBeenCalled();
        const messages = await readTranscriptMessages(target);
        expect(messages).toMatchObject([{ role: "user", __openclaw: { media } }]);
        expect(messages[0]?.excludeFromContext).toBe(sent ? undefined : true);
      });
    },
  );

  it("keeps a promoted file on a CLI attempt without passing the display caption", async () => {
    const followupRun = createCliRun("claude-cli", "claude-opus-5");
    followupRun.run.config = {
      ...followupRun.run.config,
      tools: { media: { audio: { enabled: false } } },
    };
    const url = "media://inbound/clip.wav";
    followupRun.media = [
      {
        url,
        contentType: "audio/wav",
        nativeAudio: true,
        audioUpload: true,
        audioCaption: "DISPLAY ONLY",
      },
    ];
    state.runCliAgentMock.mockResolvedValueOnce({ payloads: [{ text: "done" }], meta: {} });
    const execute = await getExecuteAgentTurnForTest();
    await execute({ ...createMinimalRunAgentTurnParams({ followupRun }), commandBody: "listen" });
    const request = state.runCliAgentMock.mock.calls[0]?.[0];
    expect(request?.prompt).toContain("listen");
    expect(request?.prompt).toContain(url);
    expect(request?.prompt).not.toContain("DISPLAY ONLY");
    expect(request?.media?.[0]?.nativeAudio).toBeUndefined();
  });

  it("keeps prepared current-turn images aligned with CLI media facts", async () => {
    const followupRun = createCliRun("claude-cli", "claude-opus-5");
    const images = [
      {
        type: "image" as const,
        data: "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAEUlEQVR42mP4z8DwH4QZYAwAR8oH+Rq28akAAAAASUVORK5CYII=",
        mimeType: "image/png",
      },
    ];
    const imageOrder = ["inline" as const];
    const media = [{ path: "/openclaw-test-missing/current.png", contentType: "image/png" }];
    const mediaImageLayout = {
      slots: [{ kind: "inline" as const, factIndex: 0 }],
      suppressedFactIndexes: [],
    };
    state.runCliAgentMock.mockImplementationOnce(async (params: RunCliAgentParams) => {
      expect(params.modelHasVision).toBe(true);
      const internalParams = params as RunCliAgentParams & {
        mediaImageLayout?: typeof mediaImageLayout;
      };
      const degraded = await prepareCliPromptImagePayload({
        backend: { command: "claude" },
        prompt: params.prompt,
        imagePrompt: params.prompt,
        workspaceDir: params.workspaceDir,
        images: [...images, ...images],
        imageOrder: [...imageOrder, ...imageOrder],
        media,
      });
      expect(degraded.prompt).toContain(buildPromptImageFailureNotice(1));

      const reconciled = await detectAndLoadPromptImages({
        prompt: params.prompt,
        media: params.media,
        workspaceDir: params.workspaceDir,
        model: { input: ["text", "image"] },
        existingImages: params.images,
        imageOrder: params.imageOrder,
        mediaImageLayout: internalParams.mediaImageLayout,
      });
      expect(reconciled).toMatchObject({
        failedMediaCount: 0,
        images,
      });
      return {
        payloads: [{ text: "described" }],
        meta: {},
      };
    });
    followupRun.run.thinkingCatalog = [
      {
        provider: "claude-cli",
        id: "claude-opus-5",
        input: ["text", "image"],
      },
    ];
    const preparedFollowupRun = followupRun as typeof followupRun & {
      currentTurnImagesPrepared?: true;
      mediaImageLayout?: typeof mediaImageLayout;
    };
    preparedFollowupRun.currentTurnImagesPrepared = true;
    preparedFollowupRun.mediaImageLayout = mediaImageLayout;
    followupRun.images = images;
    followupRun.imageOrder = imageOrder;
    followupRun.media = media;

    const executeAgentTurn = await getExecuteAgentTurnForTest();
    const result = await executeAgentTurn(
      createMinimalRunAgentTurnParams({
        followupRun,
        sessionCtx: {
          Provider: "telegram",
          MessageSid: "msg",
          media,
        } as unknown as TemplateContext,
      }),
    );

    expect(result.kind).toBe("success");
    expectMockCallArgFields(state.runCliAgentMock, 0, "CLI run params", {
      images,
      imageOrder,
      mediaImageLayout,
      media,
    });
  });

  it("passes prepared CLI user turns to the runtime persistence boundary", async () => {
    const followupRun = createCliRun("codex-cli", "gpt-5.4");
    state.runCliAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "final" }],
      meta: {},
    });

    const executeAgentTurn = await getExecuteAgentTurnForTest();
    const preparedUserTurnMessage = {
      role: "user",
      content: "describe this",
      MediaPath: "/tmp/image.png",
      MediaPaths: ["/tmp/image.png"],
      MediaType: "image/png",
      MediaTypes: ["image/png"],
    } as never;
    followupRun.userTurnTranscriptRecorder = createTestUserTurnRecorder(preparedUserTurnMessage);
    const storePath = makeTestSessionStorePath();
    const sessionEntry: SessionEntry = {
      sessionId: "session",
      sessionFile: path.join(path.dirname(storePath), "session.jsonl"),
      updatedAt: 1,
    };
    await replaceSessionEntry({ sessionKey: "agent:main:main", storePath }, sessionEntry);
    const activeSessionStore = { main: sessionEntry };

    await replaceSessionEntry({ sessionKey: "main", storePath }, sessionEntry);
    const result = await executeAgentTurn({
      ...createMinimalRunAgentTurnParams({ followupRun }),
      commandBody: "runtime prompt",
      transcriptCommandBody: "display prompt",
      activeSessionStore,
      storePath,
      getActiveSessionEntry: () => activeSessionStore.main,
    });

    expect(result.kind).toBe("success");
    expect(state.runCliAgentMock).toHaveBeenCalledOnce();
    expectMockCallArgFields(state.runCliAgentMock, 0, "CLI runtime", {
      sessionKey: "main",
      agentId: "main",
      sessionId: "session",
      suppressNextUserMessagePersistence: false,
      persistAssistantTranscript: true,
      storePath,
      sessionTarget: mainSessionTarget("session", "main", storePath),
    });
    const call = requireMockCall(state.runCliAgentMock, 0, "CLI runtime");
    const callParams = requireRecord(call[0], "CLI runtime");
    expect(callParams.userTurnTranscriptRecorder).toEqual(expect.any(Object));
    expect(requireRecord(callParams.userTurnTranscriptRecorder, "user turn recorder").message).toBe(
      preparedUserTurnMessage,
    );
    expect(callParams.onUserMessagePersisted).toEqual(expect.any(Function));
  });

  it("reuses CLI sessions for room-event turns", async () => {
    const followupRun = createCliRun("codex-cli", "gpt-5.4");
    state.runCliAgentMock.mockResolvedValueOnce({
      payloads: [{ text: "ambient" }],
      meta: {
        agentMeta: {
          sessionId: "existing-cli-session",
          cliSessionBinding: {
            sessionId: "existing-cli-session",
            authProfileId: "profile",
          },
        },
      },
    });

    const executeAgentTurn = await getExecuteAgentTurnForTest();
    followupRun.currentInboundEventKind = "room_event";
    followupRun.run.suppressTranscriptOnlyAssistantPersistence = true;
    const sessionEntry = {
      cliSessionBindings: {
        "codex-cli": { sessionId: "existing-cli-session" },
      },
    } as unknown as SessionEntry;
    const activeSessionStore = { main: sessionEntry };

    const result = await executeAgentTurn({
      ...createMinimalRunAgentTurnParams({ followupRun }),
      activeSessionStore,
      getActiveSessionEntry: () => sessionEntry,
    });

    expect(result.kind).toBe("success");
    expectMockCallArgFields(state.runCliAgentMock, 0, "CLI run params", {
      currentInboundEventKind: "room_event",
      persistAssistantTranscript: true,
      cliSessionId: "existing-cli-session",
      cliSessionBinding: {
        sessionId: "existing-cli-session",
      },
    });
    if (result.kind !== "success") {
      throw new Error("expected success");
    }
    expect(result.runResult.meta?.agentMeta?.sessionId).toBe("existing-cli-session");
    expect(result.runResult.meta?.agentMeta?.cliSessionBinding).toEqual({
      sessionId: "existing-cli-session",
      authProfileId: "profile",
    });
  });

  it.each([
    {
      scenario: "returned replacement",
      text: "ambient",
      agentMeta: {
        sessionId: "transient-cli-session",
        cliSessionBinding: {
          sessionId: "transient-cli-session",
          authProfileId: "profile",
        },
        clearCliSessionBinding: true,
      },
    },
    {
      scenario: "unflushed replacement",
      text: "handled",
      agentMeta: {
        sessionId: "",
        provider: "codex-cli",
        model: "gpt-5.4",
        clearCliSessionBinding: true,
      },
    },
  ])(
    "clears room-event CLI bindings for $scenario before placement release",
    async ({ text, agentMeta }) => {
      const followupRun = createCliRun("codex-cli", "gpt-5.4");
      state.runCliAgentMock.mockResolvedValueOnce({
        payloads: [{ text }],
        meta: { agentMeta },
      });

      const executeAgentTurn = await getExecuteAgentTurnForTest();
      followupRun.currentInboundEventKind = "room_event";
      const sessionEntry = {
        cliSessionBindings: {
          "codex-cli": { sessionId: "existing-cli-session" },
        },
      } as unknown as SessionEntry;
      const activeSessionStore = { main: sessionEntry };
      let cleanupObservedBeforePlacementRelease = false;
      const restoreAdmission = installSessionPlacementAdmissionProvider({
        assertCompactionSuccessorAllowed: rejectUnexpectedCompactionSuccessor,
        executeLocalTurn: async (_claim, runLocal) => {
          const resultLocal = await runLocal();
          expect(activeSessionStore.main.cliSessionBindings?.["codex-cli"]).toBeUndefined();
          cleanupObservedBeforePlacementRelease = true;
          return resultLocal;
        },
        executeTurn: async (_claim, _params, runLocal) => await runLocal(),
      });

      let result: Awaited<ReturnType<typeof executeAgentTurn>>;
      try {
        result = await executeAgentTurn({
          ...createMinimalRunAgentTurnParams({ followupRun }),
          activeSessionStore,
          getActiveSessionEntry: () => sessionEntry,
        });
      } finally {
        restoreAdmission();
      }

      expect(result.kind).toBe("success");
      expect(cleanupObservedBeforePlacementRelease).toBe(true);
      expectMockCallArgFields(state.runCliAgentMock, 0, "CLI run params", {
        currentInboundEventKind: "room_event",
        cliSessionId: "existing-cli-session",
        cliSessionBinding: {
          sessionId: "existing-cli-session",
        },
      });
      if (result.kind !== "success") {
        throw new Error("expected success");
      }
      expect(result.runResult.meta?.agentMeta?.sessionId).toBe("");
      expect(result.runResult.meta?.agentMeta?.cliSessionBinding).toBeUndefined();
      expect(result.runResult.meta?.agentMeta?.clearCliSessionBinding).toBeUndefined();
      expect(activeSessionStore.main.cliSessionBindings?.["codex-cli"]).toBeUndefined();
    },
  );

  it("preserves a reused binding after an operator aborts a channel turn", async () => {
    const sessionKey = "agent:main:direct:aborted-run";
    state.runCliAgentMock.mockRejectedValueOnce(
      Object.assign(new Error("CLI run aborted"), { name: "AbortError" }),
    );

    const followupRun = createCliRun("claude-cli", "claude-opus-4-8");
    const sessionEntry = {
      sessionId: "openclaw-session",
      updatedAt: 1,
      cliSessionBindings: { "claude-cli": { sessionId: "aborted-session" } },
      cliSessionIds: { "claude-cli": "aborted-session" },
      claudeCliSessionId: "aborted-session",
    } as SessionEntry;
    const activeSessionStore = { [sessionKey]: sessionEntry };
    const executeAgentTurn = await getExecuteAgentTurnForTest();

    await executeAgentTurn({
      ...createMinimalRunAgentTurnParams({ followupRun }),
      sessionKey,
      activeSessionStore,
      getActiveSessionEntry: () => sessionEntry,
    });

    expect(sessionEntry.cliSessionBindings?.["claude-cli"]?.sessionId).toBe("aborted-session");
    expect(sessionEntry.cliSessionIds?.["claude-cli"]).toBe("aborted-session");
    expect(sessionEntry.claudeCliSessionId).toBe("aborted-session");
  });

  it("does not attribute media from an earlier admitted turn to a queued failure", async () => {
    const sessionKey = "agent:main:cron:media-job:run:run-queued";
    const followupRun = createCliRun("claude-cli", "claude-opus-4-8");
    state.runCliAgentMock.mockRejectedValueOnce(
      new FailoverError("queued session expired", {
        reason: "session_expired",
        provider: "claude-cli",
        model: "claude-opus-4-8",
      }),
    );

    const { resolve: releaseAdmission, promise: admissionGate } = createDeferred();
    const { resolve: notifyAdmissionWait, promise: admissionWait } = createDeferred();
    const restoreAdmission = installSessionPlacementAdmissionProvider({
      assertCompactionSuccessorAllowed: rejectUnexpectedCompactionSuccessor,
      executeLocalTurn: async (_claim, runLocal) => {
        notifyAdmissionWait();
        await admissionGate;
        return await runLocal();
      },
      executeTurn: async (_claim, _params, runLocal) => await runLocal(),
    });

    const sessionEntry = {
      sessionId: "openclaw-session",
      updatedAt: 1,
      cliSessionBindings: { "claude-cli": { sessionId: "queued-stale-session" } },
      cliSessionIds: { "claude-cli": "queued-stale-session" },
      claudeCliSessionId: "queued-stale-session",
    } as SessionEntry;
    const activeSessionStore = { [sessionKey]: sessionEntry };
    const executeAgentTurn = await getExecuteAgentTurnForTest();

    try {
      const runPromise = executeAgentTurn({
        ...createMinimalRunAgentTurnParams({ followupRun }),
        sessionKey,
        activeSessionStore,
        getActiveSessionEntry: () => sessionEntry,
      });
      await admissionWait;
      registerGeneratedMediaTaskActivity("tool:image_generate:earlier-turn", sessionKey);
      releaseAdmission();
      const result = await runPromise;

      expect(result.kind).toBe("final");
      expect(state.runCliAgentMock.mock.calls[0]?.[0]).toMatchObject({
        cliSessionId: "queued-stale-session",
      });
      expect(sessionEntry.cliSessionBindings?.["claude-cli"]).toBeUndefined();
      expect(sessionEntry.cliSessionIds?.["claude-cli"]).toBeUndefined();
      expect(sessionEntry.claudeCliSessionId).toBeUndefined();
    } finally {
      releaseAdmission();
      restoreAdmission();
    }
  });
});
