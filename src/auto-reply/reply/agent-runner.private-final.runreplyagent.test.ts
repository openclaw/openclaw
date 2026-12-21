import path from "node:path";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { prepareAgentRunTerminalReply } from "../../agents/agent-run-terminal-reply.js";
import type { AgentRunTerminalReplySnapshot } from "../../agents/agent-run-terminal-reply.types.js";
import { hasCompletedSourceReplyDeliveryEvidence } from "../../agents/embedded-agent-runner/delivery-evidence.js";
import type { RunEmbeddedAgentInternalParams } from "../../agents/embedded-agent-runner/run/internal-params.js";
import { MISSING_REPLY_NOTICE_TEXT } from "../../agents/reply-completion.js";
import type { InboundEventKind } from "../../channels/inbound-event/kind.js";
import { setRuntimeConfigSnapshot } from "../../config/config.js";
import {
  loadSessionEntryReadOnly,
  replaceSessionEntry,
} from "../../config/sessions/session-accessor.js";
import {
  onAgentEvent as subscribeAgentEvent,
  type AgentEventPayload,
} from "../../infra/agent-events.js";
import { setActivePluginRegistry } from "../../plugins/runtime.js";
import { getSessionControllerOperation } from "../../sessions/session-controller.js";
import type { ReplyOperation } from "../../sessions/session-controller.js";
import { projectToolGrant } from "../../shared/tool-grant.js";
import {
  createChannelTestPluginBase,
  createTestRegistry,
} from "../../test-utils/channel-plugins.js";
import { withReplyDispatcher } from "../dispatch-dispatcher.js";
import {
  getReplyPayloadMetadata,
  markReplyPayloadForSourceSuppressionDelivery,
  setReplyPayloadMetadata,
  type ReplyPayload,
} from "../reply-payload.js";
import {
  rootDir,
  runEmbeddedAgentMock,
  setupAgentRunnerTestHooks,
  tempDirs,
  warnPrivateFinalSpy,
} from "./agent-runner.misc.runreplyagent.test-support.js";
import { createBaseRun } from "./agent-runner.runreplyagent.test-support.js";
import { createTestQueueSettings } from "./agent-runner.test-fixtures.js";
import { deliverFollowupDecision, resolveFollowupDeliveryDecision } from "./followup-delivery.js";
import {
  createAccounting,
  createDefaults,
  createSettledExecution,
  createTurn,
} from "./followup-delivery.test-helpers.js";
import { enqueueFollowupRun, scheduleFollowupDrain } from "./queue.js";
import type { FollowupRun } from "./queue/types.js";
import { createReplyDispatcher } from "./reply-dispatcher.js";
import { routeReply } from "./route-reply.js";
import type * as RouteReplyModule from "./route-reply.js";
import { buildTestCtx } from "./test-ctx.js";
import { createReplyParams } from "./test-helpers.js";

await vi.hoisted(async () => {
  await import("./agent-runner.misc.runreplyagent.test-support.js");
});
vi.mock("./route-reply.js", async (importOriginal) => ({
  ...(await importOriginal<typeof RouteReplyModule>()),
  routeReply: vi.fn(async () => ({ ok: true, delivered: true })),
}));
const { runReplyAgent } = await import("./agent-runner-run.js");
const { dispatchReplyFromConfig } = await import("./dispatch-from-config.js");

setupAgentRunnerTestHooks();

describe("runReplyAgent stranded message_tool_only finals (#85714)", () => {
  const strandedDiagnosticText = MISSING_REPLY_NOTICE_TEXT;

  function normalizeReplyPayloads(
    result: Awaited<ReturnType<typeof runReplyAgent>>,
  ): ReplyPayload[] {
    return result === undefined ? [] : Array.isArray(result) ? result : [result];
  }

  function expectNoRecovery() {
    expect(warnPrivateFinalSpy).not.toHaveBeenCalled();
    expect(vi.mocked(enqueueFollowupRun)).not.toHaveBeenCalled();
  }

  function expectSanitizedDiagnostic(result: Awaited<ReturnType<typeof runReplyAgent>>) {
    const payloads = normalizeReplyPayloads(result);
    const diagnostic = payloads.find((payload) => payload.text === strandedDiagnosticText);
    expect(diagnostic).toMatchObject({ isError: true, isStatusNotice: true });
    expect(getReplyPayloadMetadata(diagnostic ?? {})).toMatchObject({
      assistantTranscriptOwned: true,
      deliverDespiteSourceReplySuppression: true,
    });
    return payloads;
  }

  async function runPrivateFinalCase(params: {
    messagingToolSentTargets?: unknown[];
    messagingToolSourceReplyPayloads?: Array<{ text?: string }>;
    didDeliverSourceReplyViaMessageTool?: boolean;
    finalAssistantText?: string;
    finalAssistantRawText?: string;
    terminalReply?: AgentRunTerminalReplySnapshot;
    stopReason?: string;
    payloads?: ReplyPayload[];
    successfulCronAdds?: number;
    inboundEventKind?: InboundEventKind;
    transcriptPrompt?: string;
    summaryLine?: string;
    strandedReplyRetry?: boolean;
    persistedFallback?: boolean;
    sendPolicyDenied?: boolean;
    chatType?: "direct" | "group";
    terminalReplyExpectation?: "required" | "optional" | "result-required";
    pendingContinuation?: boolean;
    implicitContinuation?: boolean;
    intentionalTerminalCompletion?: "tool-batch";
    automaticReplies?: boolean;
    autoCompaction?: boolean;
    newSession?: boolean;
    responseUsage?: "tokens";
    onDeliberateSilentTerminalReply?: () => void;
    onObservedReplyDelivery?: () => Promise<void> | void;
    onReplyOperationOwned?: (operation: ReplyOperation) => boolean | void;
  }) {
    const tmp = tempDirs.make("openclaw-stranded-");
    const storePath = path.join(tmp, "sessions.json");
    const sessionKey = "stranded";
    const sessionEntry = {
      sessionId: "session",
      updatedAt: Date.now(),
      totalTokens: 1_000,
      ...(params.responseUsage ? { responseUsage: params.responseUsage } : {}),
      ...(params.sendPolicyDenied ? { sendPolicy: "deny" as const } : {}),
      ...(params.persistedFallback
        ? {
            providerOverride: "anthropic",
            modelOverride: "claude",
            modelOverrideSource: "auto" as const,
            modelOverrideFallbackOriginProvider: "openai",
            modelOverrideFallbackOriginModel: "gpt-4o-mini",
          }
        : {}),
    };
    await replaceSessionEntry({ storePath, sessionKey }, sessionEntry);

    const finalAssistantText = params.finalAssistantText ?? "Done — deployed v2 to staging.";
    const createRunResult = (retryDelivered?: boolean, retryText?: string) => ({
      payloads:
        retryText === undefined
          ? (params.payloads ?? [{ text: finalAssistantText }])
          : [{ text: retryText }],
      meta: {
        agentMeta: params.responseUsage ? { usage: { input: 120, output: 30 } } : {},
        finalAssistantVisibleText: retryText ?? finalAssistantText,
        stopReason: params.stopReason,
        yielded: params.pendingContinuation,
        continuationPending: params.implicitContinuation,
        intentionalTerminalCompletion: params.intentionalTerminalCompletion,
        finalAssistantRawText: retryText ?? params.finalAssistantRawText,
        terminalReply:
          params.terminalReply ??
          prepareAgentRunTerminalReply({
            rawText: retryText ?? params.finalAssistantRawText ?? finalAssistantText,
          }).terminalReply,
      },
      messagingToolSentTargets: params.messagingToolSentTargets,
      messagingToolSourceReplyPayloads: retryDelivered
        ? [{ text: finalAssistantText }]
        : params.messagingToolSourceReplyPayloads,
      didDeliverSourceReplyViaMessageTool:
        retryDelivered ?? params.didDeliverSourceReplyViaMessageTool,
      successfulCronAdds: params.successfulCronAdds,
    });

    const { sessionCtx, followupRun } = createBaseRun({
      context: {
        Provider: "whatsapp",
        OriginatingChannel: "whatsapp",
        OriginatingTo: "+15550001111",
        AccountId: "primary",
        MessageSid: "msg",
        ChatType: params.chatType ?? "direct",
        InboundEventKind: params.inboundEventKind,
      },
      followup: {
        summaryLine: params.summaryLine ?? "hello",
        strandedReplyRetry: params.strandedReplyRetry,
        toolsAllow: ["message", "read"],
        transcriptPrompt: params.transcriptPrompt,
      },
      run: {
        agentId: "main",
        agentDir: path.join(rootDir, "agent"),
        sessionKey,
        workspaceDir: tmp,
        config: {
          session: { store: storePath },
          ...(params.automaticReplies
            ? {}
            : { messages: { visibleReplies: "message_tool" as const } }),
        },
        thinkingCatalog: [{ provider: "anthropic", id: "claude", input: ["text"] }],
        thinkLevel: "low",
        reasoningLevel: "on",
        sourceReplyDeliveryMode: params.automaticReplies ? "automatic" : "message_tool_only",
        extraSystemPrompt: "Use message(action=send) for all visible replies.",
        terminalReplyExpectation:
          params.terminalReplyExpectation ??
          (params.inboundEventKind === "room_event" ? "optional" : "required"),
      },
    });

    setRuntimeConfigSnapshot(followupRun.run.config);

    let attempt = 0;
    const execute = async (queuedRun: FollowupRun, runResult = createRunResult()) => {
      const runId = `stranded-${path.basename(tmp)}-${attempt++}`;
      runEmbeddedAgentMock.mockImplementation(async (runParams: RunEmbeddedAgentInternalParams) => {
        if (params.autoCompaction) {
          runParams.onAutoCompactionSucceeded?.(1);
        }
        return runResult;
      });
      const agentEvents: AgentEventPayload[] = [];
      const unsubscribe = subscribeAgentEvent((event) => {
        if (event.runId === runId) {
          agentEvents.push(event);
        }
      });
      try {
        const result = await runReplyAgent(
          createReplyParams(queuedRun, {
            commandBody: queuedRun.prompt,
            queueKey: sessionKey,
            resolvedQueue: createTestQueueSettings({ mode: "interrupt" }),
            sessionCtx,
            sessionEntry,
            sessionStore: { [sessionKey]: sessionEntry },
            sessionKey,
            storePath,
            isNewSession: params.newSession ?? false,
            defaultModel: "anthropic/claude-opus-4-6",
            typingMode: "instant",
            resolvedVerboseLevel: params.autoCompaction || params.newSession ? "on" : "off",
            opts: {
              runId,
              ...projectToolGrant(queuedRun.toolsAllow),

              onDeliberateSilentTerminalReply: params.onDeliberateSilentTerminalReply,
              onObservedReplyDelivery: params.onObservedReplyDelivery,
              onReplyOperationOwned: params.onReplyOperationOwned,
            },
          }),
        );
        const terminalEvent = agentEvents.find(
          (event) =>
            event.stream === "lifecycle" &&
            (event.data.phase === "end" || event.data.phase === "error"),
        );
        return { result, finalAssistantText, terminalEvent, runResult };
      } finally {
        unsubscribe();
      }
    };
    return {
      ...(await execute(followupRun, createRunResult())),
      followupRun,
      storePath,
      executeRetry: (queuedRun: FollowupRun, delivered: boolean, retryText?: string) =>
        execute(queuedRun, createRunResult(delivered, retryText)),
    };
  }

  it.each([false, true])(
    "keeps an optional group private final quiet (retry=%s)",
    async (strandedReplyRetry) => {
      vi.mocked(routeReply).mockClear();
      const { result, terminalEvent } = await runPrivateFinalCase({
        chatType: "group",
        terminalReplyExpectation: "optional",
        finalAssistantText: "No response needed.",
        strandedReplyRetry,
      });
      expectNoRecovery();
      expect(terminalEvent?.data.terminalReply).toEqual({
        disposition: "visible",
        text: "No response needed.",
      });
      expect(normalizeReplyPayloads(result).some((payload) => payload.isStatusNotice)).toBe(false);
      expect(routeReply).not.toHaveBeenCalled();
    },
  );

  const visibleFinal = "Visible answer that should be delivered to the source chat.";
  it.each([
    {
      name: "raw final tags",
      params: {
        finalAssistantText: visibleFinal,
        finalAssistantRawText: `<final>${visibleFinal}</final>`,
      },
      excluded: ["<final>"],
    },
    {
      name: "reply directives",
      params: {
        finalAssistantText: `[[reply_to_current]] ${visibleFinal}`,
      },
      excluded: ["[[reply_to_current]]"],
    },
    {
      name: "trace and status payloads",
      params: {
        finalAssistantText: visibleFinal,
        payloads: [
          { text: visibleFinal },
          {
            text: "🔎 Model Input (User Role):\n```text\nsecret user trace that must not reach chat\n```",
          },
          { text: "🧩 Active Memory: status=ok query=private-context", isStatusNotice: true },
        ],
      },
      excluded: ["secret user trace", "Active Memory"],
    },
  ])("excludes $name from the recovery prompt", async ({ params, excluded }) => {
    await runPrivateFinalCase(params);
    expect(vi.mocked(enqueueFollowupRun)).toHaveBeenCalledTimes(1);
    const retryRun = vi.mocked(enqueueFollowupRun).mock.calls[0]?.[1];
    expect(retryRun?.prompt).toContain(visibleFinal);
    for (const text of excluded) {
      expect(retryRun?.prompt).not.toContain(text);
    }
  });

  it.each([
    { name: "delivered", outcome: "delivered", emptyPayloads: false },
    {
      name: "delivered after a persisted fallback without payloads",
      outcome: "delivered",
      emptyPayloads: true,
      persistedFallback: true,
    },
    { name: "missed", outcome: "missed", emptyPayloads: false },
    { name: "missed without payloads", outcome: "missed", emptyPayloads: true },
    { name: "silent", outcome: "silent", emptyPayloads: false },
    { name: "retry decides no reply is needed", outcome: "retry-silent", emptyPayloads: false },
  ])(
    "settles message-tool-only terminal outcome: $name",
    async ({ outcome, emptyPayloads, persistedFallback }) => {
      vi.mocked(enqueueFollowupRun).mockReturnValue(true);
      vi.mocked(routeReply).mockClear();
      const initial = await runPrivateFinalCase({
        finalAssistantText: outcome === "silent" ? "NO_REPLY" : "Done — deployed v2 to staging.",
        transcriptPrompt: "Deploy v2 to staging.",
        payloads: emptyPayloads ? [] : undefined,
        persistedFallback,
      });
      expect(normalizeReplyPayloads(initial.result).some((payload) => payload.isError)).toBe(false);
      if (outcome === "silent") {
        expect(initial.terminalEvent?.data.terminalReply).toEqual({ disposition: "silent" });
        expectNoRecovery();
        expect(routeReply).not.toHaveBeenCalled();
        return;
      }

      const strandedFact = { disposition: "empty", code: "message-tool-not-called" };
      expect(initial.terminalEvent?.data.terminalReply).toEqual(strandedFact);
      expect(warnPrivateFinalSpy).toHaveBeenCalledOnce();
      expect(vi.mocked(enqueueFollowupRun)).toHaveBeenCalledOnce();
      const retryRun = vi.mocked(enqueueFollowupRun).mock.calls[0]?.[1];
      assert(retryRun);
      expect(retryRun.prompt).toContain("Done — deployed v2 to staging.");
      expect(retryRun.prompt).toMatch(/^\[System\] /);
      expect(retryRun.prompt).toContain("message(action=send)");
      expect(retryRun.prompt).toContain("NO_REPLY");
      expect(retryRun.prompt).not.toBe(initial.followupRun.prompt);
      expect(retryRun.transcriptPrompt).toBeUndefined();
      expect(retryRun.userTurnTranscriptRecorder).toBeUndefined();
      expect(retryRun.currentInboundContext).toBeUndefined();
      expect(retryRun.disableCollectBatching).toBe(true);
      expect(retryRun.toolsAllow).toEqual(["message"]);
      expect(retryRun.run).toMatchObject({
        config: initial.followupRun.run.config,
        extraSystemPrompt: initial.followupRun.run.extraSystemPrompt,
        sourceReplyDeliveryMode: "message_tool_only",
        suppressNextUserMessagePersistence: true,
      });
      expect(vi.mocked(enqueueFollowupRun).mock.calls[0]?.[3]).toBe("none");
      expect(vi.mocked(enqueueFollowupRun).mock.calls[0]?.[5]).toBe(false);
      expect(vi.mocked(enqueueFollowupRun).mock.calls[0]?.[6]).toEqual({
        position: "front",
        storePath: initial.storePath,
      });

      const retry = await initial.executeRetry(
        retryRun,
        outcome === "delivered",
        outcome === "retry-silent" ? "NO_REPLY" : undefined,
      );
      expect(runEmbeddedAgentMock).toHaveBeenCalledTimes(2);
      expect(runEmbeddedAgentMock.mock.calls[1]?.[0]).toMatchObject({
        prompt: retryRun.prompt,
        toolsAllow: ["message"],
        extraSystemPrompt: initial.followupRun.run.extraSystemPrompt,
        sourceReplyDeliveryMode: "message_tool_only",
        suppressNextUserMessagePersistence: true,
      });
      expect(vi.mocked(enqueueFollowupRun)).toHaveBeenCalledOnce();
      expect(warnPrivateFinalSpy).toHaveBeenCalledOnce();
      const deliverable = normalizeReplyPayloads(retry.result).filter(
        (payload) => getReplyPayloadMetadata(payload)?.deliverDespiteSourceReplySuppression,
      );
      if (outcome === "delivered" || outcome === "retry-silent") {
        expect(deliverable).toEqual([]);
        expect(normalizeReplyPayloads(retry.result).some((payload) => payload.isError)).toBe(false);
        expect(routeReply).not.toHaveBeenCalled();
        if (outcome === "delivered") {
          expect(retry.runResult.messagingToolSourceReplyPayloads).toEqual([
            { text: "Done — deployed v2 to staging." },
          ]);
          expect(retry.terminalEvent?.data.terminalReply).toMatchObject({ disposition: "visible" });
        } else {
          expect(retry.terminalEvent?.data.terminalReply).toEqual({ disposition: "silent" });
        }
        return;
      }

      expect(retry.terminalEvent?.data.terminalReply).toEqual(strandedFact);
      expect(deliverable).toEqual([
        expect.objectContaining({
          text: MISSING_REPLY_NOTICE_TEXT,
          isError: true,
          isStatusNotice: true,
        }),
      ]);
      const notice = deliverable[0];
      assert(notice);
      expect(getReplyPayloadMetadata(notice)).toMatchObject({
        assistantTranscriptOwned: true,
        deliverDespiteSourceReplySuppression: true,
      });
      const delivered = await deliverFollowupDecision({
        decision: { kind: "deliver", payloads: deliverable },
        turn: createTurn({
          queued: { ...retryRun, originatingChannel: "whatsapp", originatingTo: "+15550001111" },
          config: retryRun.run.config,
        }),
        defaults: createDefaults(vi.fn()),
        runId: "stranded-notice",
        runFollowup: vi.fn(),
      });
      expect(delivered).toEqual({ kind: "completed", payloads: [] });
      expect(routeReply).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ payload: deliverable[0], mirror: false }),
      );
    },
  );

  it.each([
    ["yielded visible final", { pendingContinuation: true }],
    [
      "implicit continuation with no final",
      { implicitContinuation: true, finalAssistantText: "", payloads: [] },
    ],
  ] satisfies Array<[string, Parameters<typeof runPrivateFinalCase>[0]]>)(
    "does not strand a %s",
    async (_name, params) => {
      const { terminalEvent, runResult, finalAssistantText } = await runPrivateFinalCase(params);
      const expected = prepareAgentRunTerminalReply({ rawText: finalAssistantText }).terminalReply;
      expect(terminalEvent?.data.terminalReply).toEqual(expected);
      expect(runResult.meta.terminalReply).toEqual(expected);
      expectNoRecovery();
    },
  );

  it("does not recover an intentional pending-yield completion after a progress reply", async () => {
    const onObservedReplyDelivery = vi.fn();
    const { terminalEvent, runResult, result } = await runPrivateFinalCase({
      finalAssistantText: "",
      payloads: [],
      intentionalTerminalCompletion: "tool-batch",
      didDeliverSourceReplyViaMessageTool: true,
      messagingToolSentTargets: [
        {
          tool: "message",
          provider: "whatsapp",
          to: "+15550001111",
          sourceReplyFinal: false,
          text: "Working on it.",
        },
      ],
      onObservedReplyDelivery,
    });

    expectNoRecovery();
    expect(terminalEvent?.data.terminalReply).toEqual({ disposition: "empty" });
    expect(hasCompletedSourceReplyDeliveryEvidence(runResult)).toBe(false);
    expect(onObservedReplyDelivery).not.toHaveBeenCalled();
    expect(normalizeReplyPayloads(result).some((payload) => payload.isError)).toBe(false);

    const turn = createTurn();
    turn.queued.run.sourceReplyDeliveryMode = "message_tool_only";
    const execution = createSettledExecution();
    execution.outcome.result.meta.intentionalTerminalCompletion = "tool-batch";
    expect(
      await resolveFollowupDeliveryDecision({ turn, execution, accounting: createAccounting() }),
    ).toEqual({ kind: "suppress", reason: "message-tool-only" });
  });

  it("recovers an intentional empty private turn when a result is required", async () => {
    await runPrivateFinalCase({
      terminalReplyExpectation: "result-required",
      intentionalTerminalCompletion: "tool-batch",
      finalAssistantText: "",
      payloads: [],
    });
    expect(warnPrivateFinalSpy).toHaveBeenCalledTimes(1);
    expect(vi.mocked(enqueueFollowupRun)).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])(
    "keeps an earlier answer and recovers private delivery after an intentional empty turn (automatic=%s)",
    async (automaticReplies) => {
      if (!automaticReplies) {
        vi.mocked(enqueueFollowupRun).mockReturnValueOnce(true);
      }
      const earlierAnswer = setReplyPayloadMetadata(
        {
          text: "The earlier answer is complete.",
          presentation: {
            blocks: [
              {
                type: "buttons",
                buttons: [
                  {
                    label: "Open app",
                    action: {
                      type: "web-app",
                      url: "https://example.com/app?ticket=synthetic-channel-ticket",
                    },
                  },
                ],
              },
            ],
          },
        } satisfies ReplyPayload,
        { precedingInputAnswer: true },
      );
      const { result, terminalEvent, runResult, followupRun } = await runPrivateFinalCase({
        automaticReplies,
        finalAssistantText: "",
        payloads: [earlierAnswer],
        intentionalTerminalCompletion: "tool-batch",
        didDeliverSourceReplyViaMessageTool: true,
        messagingToolSentTargets: [
          {
            tool: "message",
            provider: "whatsapp",
            to: "+15550001111",
            sourceReplyFinal: false,
            text: "Working on the next input.",
          },
        ],
      });
      if (automaticReplies) {
        expectNoRecovery();
      } else {
        expect(warnPrivateFinalSpy).toHaveBeenCalledTimes(1);
        expect(vi.mocked(enqueueFollowupRun)).toHaveBeenCalledTimes(1);
        expect(vi.mocked(enqueueFollowupRun).mock.calls[0]?.[1].prompt).toContain(
          earlierAnswer.text,
        );
        expect(vi.mocked(enqueueFollowupRun).mock.calls[0]?.[1].prompt).not.toContain(
          "synthetic-channel-ticket",
        );
      }
      expect(terminalEvent?.data.terminalReply).toEqual({ disposition: "empty" });
      expect(runResult.payloads).toContainEqual(earlierAnswer);
      expect(normalizeReplyPayloads(result)).toContainEqual(
        expect.objectContaining({ text: earlierAnswer.text }),
      );
      if (!automaticReplies) {
        setActivePluginRegistry(
          createTestRegistry([
            {
              pluginId: "whatsapp",
              source: "test",
              plugin: createChannelTestPluginBase({ id: "whatsapp" }),
            },
          ]),
        );
        try {
          const deliver = vi.fn(async (_payload: ReplyPayload) => {});
          const dispatcher = createReplyDispatcher({ deliver });
          await withReplyDispatcher({
            dispatcher,
            run: () =>
              dispatchReplyFromConfig({
                ctx: buildTestCtx({
                  Body: "continue",
                  CommandBody: "continue",
                  Provider: "whatsapp",
                  Surface: "whatsapp",
                  SessionKey: "stranded",
                  From: "whatsapp:+15550001111",
                  To: "whatsapp:+15550001111",
                  AccountId: "primary",
                }),
                cfg: followupRun.run.config,
                dispatcher,
                replyOptions: {
                  ...projectToolGrant(followupRun.toolsAllow),
                  sourceReplyDeliveryMode: followupRun.run.sourceReplyDeliveryMode,
                },
                replyResolver: async () => result,
              }),
          });
          expect(deliver).not.toHaveBeenCalled();
          expect(vi.mocked(enqueueFollowupRun)).toHaveBeenCalledTimes(1);
        } finally {
          setActivePluginRegistry(createTestRegistry());
        }
      }
    },
  );

  it("recovers a stranded terminal snapshot after intentional tool completion", async () => {
    const { terminalEvent } = await runPrivateFinalCase({
      intentionalTerminalCompletion: "tool-batch",
      finalAssistantText: "",
      payloads: [],
      terminalReply: { disposition: "visible", text: "The requested summary is ready." },
    });
    expect(terminalEvent?.data.terminalReply).toEqual({
      disposition: "empty",
      code: "message-tool-not-called",
    });
    expect(warnPrivateFinalSpy).toHaveBeenCalledTimes(1);
    expect(vi.mocked(enqueueFollowupRun)).toHaveBeenCalledTimes(1);
  });

  it("keeps an immediate host notice after an intentional empty completion", async () => {
    const { result, storePath } = await runPrivateFinalCase({
      automaticReplies: true,
      autoCompaction: true,
      intentionalTerminalCompletion: "tool-batch",
      finalAssistantText: "",
      payloads: [],
    });
    expectNoRecovery();
    const payloads = normalizeReplyPayloads(result);
    expect(payloads.some((payload) => payload.text?.includes("Auto-compaction complete"))).toBe(
      true,
    );
    expect(payloads.some((payload) => payload.isError)).toBe(false);
    const notice = payloads.find((payload) => payload.text?.includes("Auto-compaction complete"));
    expect(getReplyPayloadMetadata(notice ?? {})).toMatchObject({
      hostNotice: true,
      sourceReplyFinal: false,
    });
    expect(getReplyPayloadMetadata(notice ?? {})?.pendingFinalDeliveryCompletion).toBeUndefined();
    expect(
      loadSessionEntryReadOnly({ storePath, sessionKey: "stranded" })?.pendingFinalDelivery,
    ).toBeUndefined();
  });

  it("keeps a new-session notice out of final-answer custody", async () => {
    const { result, storePath } = await runPrivateFinalCase({
      automaticReplies: true,
      newSession: true,
      intentionalTerminalCompletion: "tool-batch",
      finalAssistantText: "",
      payloads: [],
    });
    const notice = normalizeReplyPayloads(result).find((payload) =>
      payload.text?.includes("New session:"),
    );
    expect(notice).toBeDefined();
    expect(getReplyPayloadMetadata(notice ?? {})).toMatchObject({
      hostNotice: true,
      sourceReplyFinal: false,
    });
    expect(getReplyPayloadMetadata(notice ?? {})?.pendingFinalDeliveryCompletion).toBeUndefined();
    expect(
      loadSessionEntryReadOnly({ storePath, sessionKey: "stranded" })?.pendingFinalDelivery,
    ).toBeUndefined();
  });

  it("keeps terminal error notices in durable final delivery", async () => {
    const { result, storePath } = await runPrivateFinalCase({
      automaticReplies: true,
      finalAssistantText: "",
      payloads: [],
    });
    const notice = normalizeReplyPayloads(result).find((payload) => payload.isError);
    expect(notice).toBeDefined();
    expect(getReplyPayloadMetadata(notice ?? {})?.pendingFinalDeliveryCompletion).toBeDefined();
    expect(
      loadSessionEntryReadOnly({ storePath, sessionKey: "stranded" })?.pendingFinalDelivery,
    ).toMatchObject({ kind: "replayable", text: MISSING_REPLY_NOTICE_TEXT });
  });

  it("keeps usage outside final-answer custody on an intentional empty turn", async () => {
    const { result, storePath } = await runPrivateFinalCase({
      automaticReplies: true,
      responseUsage: "tokens",
      intentionalTerminalCompletion: "tool-batch",
      finalAssistantText: "",
      payloads: [],
    });
    const notice = normalizeReplyPayloads(result).find(
      (payload) => payload.text === "Usage: 120 in / 30 out",
    );
    expect(notice).toMatchObject({ isStatusNotice: true });
    expect(getReplyPayloadMetadata(notice ?? {})?.pendingFinalDeliveryCompletion).toBeUndefined();
    expect(
      loadSessionEntryReadOnly({ storePath, sessionKey: "stranded" })?.pendingFinalDelivery,
    ).toBeUndefined();
  });

  it("preserves durable delivery for an unrelated status notice", async () => {
    const text = "The fallback model is ready.";
    const { result, storePath } = await runPrivateFinalCase({
      automaticReplies: true,
      finalAssistantText: text,
      payloads: [{ text, isStatusNotice: true }],
    });
    const notice = normalizeReplyPayloads(result).find((payload) => payload.text === text);
    expect(notice).toBeDefined();
    expect(getReplyPayloadMetadata(notice ?? {})?.pendingFinalDeliveryCompletion).toBeDefined();
    expect(
      loadSessionEntryReadOnly({ storePath, sessionKey: "stranded" })?.pendingFinalDelivery,
    ).toMatchObject({ kind: "replayable", text: expect.stringContaining(text) });
  });

  it("persists retained final text after intentional tool completion", async () => {
    const text = "The requested summary is ready.";
    const { result, storePath } = await runPrivateFinalCase({
      automaticReplies: true,
      autoCompaction: true,
      intentionalTerminalCompletion: "tool-batch",
      finalAssistantText: text,
    });
    expectNoRecovery();
    const payload = normalizeReplyPayloads(result).find((entry) => entry.text === text);
    expect(payload).toBeDefined();
    expect(getReplyPayloadMetadata(payload ?? {})?.pendingFinalDeliveryCompletion).toBeDefined();
    expect(
      loadSessionEntryReadOnly({ storePath, sessionKey: "stranded" })?.pendingFinalDelivery,
    ).toMatchObject({ kind: "replayable", text });
  });

  it.each([
    { name: "unspecified final", sourceReplyFinal: undefined, params: {} },
    { name: "progress", sourceReplyFinal: false, params: {} },
    { name: "final", sourceReplyFinal: true, params: {} },
    {
      name: "intentional stop with text",
      sourceReplyFinal: false,
      params: { intentionalTerminalCompletion: "tool-batch" },
    },
    {
      name: "intentional stop with location",
      sourceReplyFinal: false,
      params: {
        intentionalTerminalCompletion: "tool-batch",
        finalAssistantText: "",
        payloads: [{ location: { latitude: 0, longitude: 0 } }],
      },
    },
    {
      name: "intentional stop with media",
      sourceReplyFinal: false,
      params: {
        intentionalTerminalCompletion: "tool-batch",
        finalAssistantText: "",
        payloads: [{ mediaUrl: "https://example.invalid/answer.png" }],
      },
    },
  ] satisfies Array<{
    name: string;
    sourceReplyFinal: boolean | undefined;
    params: Parameters<typeof runPrivateFinalCase>[0];
  }>)("attests only terminal source delivery: $name", async ({ sourceReplyFinal, params }) => {
    const onObservedReplyDelivery = vi.fn(async () => {});
    const { terminalEvent, finalAssistantText } = await runPrivateFinalCase({
      didDeliverSourceReplyViaMessageTool: true,
      onObservedReplyDelivery,
      ...params,
      messagingToolSentTargets:
        sourceReplyFinal === undefined
          ? undefined
          : [
              {
                tool: "message",
                provider: "whatsapp",
                to: "+15550001111",
                sourceReplyFinal,
                ...(sourceReplyFinal ? {} : { text: "Working on it." }),
              },
            ],
    });
    if (sourceReplyFinal === false) {
      expect(warnPrivateFinalSpy).toHaveBeenCalledTimes(1);
      expect(vi.mocked(enqueueFollowupRun)).toHaveBeenCalledTimes(1);
      expect(onObservedReplyDelivery).not.toHaveBeenCalled();
    } else {
      expectNoRecovery();
      if (sourceReplyFinal === undefined) {
        expect(terminalEvent?.data.terminalReply).toEqual({
          disposition: "visible",
          text: finalAssistantText,
        });
        expect(onObservedReplyDelivery).toHaveBeenCalledTimes(1);
      }
    }
  });

  it("does not recover a source-owned retry terminal reply before delivery", async () => {
    const text =
      "The requested action completed once. This recovered answer contains the result of the completed work and is ready for delivery to the original conversation. No completed action needs to run again.";
    const { result } = await runPrivateFinalCase({
      finalAssistantText: text,
      payloads: [markReplyPayloadForSourceSuppressionDelivery({ text })],
      strandedReplyRetry: true,
    });

    const payloads = normalizeReplyPayloads(result);
    expect(payloads).toEqual([expect.objectContaining({ text })]);
    const [payload] = payloads;
    assert(payload);
    expect(getReplyPayloadMetadata(payload)?.deliverDespiteSourceReplySuppression).toBe(true);
    expect(vi.mocked(enqueueFollowupRun)).not.toHaveBeenCalled();
  });

  it("surfaces a canonical failure despite a private partial reply", async () => {
    const privateText =
      "Private partial output before the provider failed. These internal notes describe unfinished work and must stay private. They are not a completed answer or a substitute for the terminal failure.";
    const { result } = await runPrivateFinalCase({
      finalAssistantText: privateText,
      stopReason: "error",
    });

    const deliverable = normalizeReplyPayloads(result).filter(
      (payload) => getReplyPayloadMetadata(payload)?.deliverDespiteSourceReplySuppression === true,
    );
    expect(deliverable).toEqual([expect.objectContaining({ isError: true })]);
    expect(deliverable[0]?.text).not.toBe(privateText);
    expect(vi.mocked(enqueueFollowupRun)).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: "non-source message",
      params: {
        messagingToolSentTargets: [{ tool: "message", provider: "whatsapp", to: "+15559998888" }],
      },
    },
    { name: "cron side effect", params: { successfulCronAdds: 1 } },
    { name: "user-controlled retry marker", params: { summaryLine: "stranded-reply-retry" } },
  ])("does not accept $name as source delivery or retry authority", async ({ params }) => {
    await runPrivateFinalCase(params);
    expect(warnPrivateFinalSpy).toHaveBeenCalledTimes(1);
    expect(vi.mocked(enqueueFollowupRun)).toHaveBeenCalledTimes(1);
  });

  it.each(["required", "optional"] as const)(
    "accounts for a %s NO_REPLY turn when metadata payloads remain",
    async (terminalReplyExpectation) => {
      const onDeliberateSilentTerminalReply = vi.fn();
      const { result } = await runPrivateFinalCase({
        terminalReplyExpectation,
        finalAssistantText: "NO_REPLY",
        finalAssistantRawText: "NO_REPLY",
        onDeliberateSilentTerminalReply,
        payloads: [{ text: "Auto-compaction complete (count 1).", isStatusNotice: true }],
      });
      const payloads = normalizeReplyPayloads(result);
      expect(payloads).toEqual([]);
      expect(onDeliberateSilentTerminalReply).toHaveBeenCalledOnce();
      expectNoRecovery();
    },
  );

  it("records a retained reply deduplicated after NO_REPLY", async () => {
    const text = "The earlier answer is complete.";
    const onObservedReplyDelivery = vi.fn();
    const { result } = await runPrivateFinalCase({
      automaticReplies: true,
      finalAssistantText: "NO_REPLY",
      finalAssistantRawText: "NO_REPLY",
      payloads: [setReplyPayloadMetadata({ text }, { precedingInputAnswer: true })],
      messagingToolSentTargets: [
        {
          tool: "message",
          provider: "whatsapp",
          to: "+15550001111",
          text,
          sourceReplyFinal: false,
        },
      ],
      onObservedReplyDelivery,
    });
    expect(normalizeReplyPayloads(result)).toEqual([]);
    expect(onObservedReplyDelivery).toHaveBeenCalledOnce();
    expectNoRecovery();
  });

  it("returns one missing-answer notice if the retry cannot be enqueued", async () => {
    vi.mocked(enqueueFollowupRun).mockReturnValueOnce(false);
    const { result, finalAssistantText } = await runPrivateFinalCase({});
    expect(warnPrivateFinalSpy).toHaveBeenCalledOnce();
    expect(vi.mocked(enqueueFollowupRun)).toHaveBeenCalledOnce();
    const payloads = expectSanitizedDiagnostic(result);
    expect(payloads.filter((payload) => payload.text === MISSING_REPLY_NOTICE_TEXT)).toHaveLength(
      1,
    );
    const original = payloads.find((payload) => payload.text === finalAssistantText);
    expect(original).toBeDefined();
    expect(getReplyPayloadMetadata(original ?? {})?.deliverDespiteSourceReplySuppression).not.toBe(
      true,
    );
  });

  it.each([false, true])(
    "diagnoses empty retry output only without source delivery (delivered=%s)",
    async (delivered) => {
      const { result } = await runPrivateFinalCase({
        summaryLine: "stranded-reply-retry",
        strandedReplyRetry: true,
        finalAssistantText: "",
        messagingToolSourceReplyPayloads: delivered
          ? [{ text: "visible recovered reply" }]
          : undefined,
      });
      if (delivered) {
        expect(
          normalizeReplyPayloads(result).some((payload) => payload.text === strandedDiagnosticText),
        ).toBe(false);
      } else {
        expectNoRecovery();
        expectSanitizedDiagnostic(result);
      }
    },
  );

  it("schedules the stranded-reply retry drain only after the active reply operation clears", async () => {
    const sessionKey = "stranded";
    const onReplyOperationOwned = vi.fn<(operation: ReplyOperation) => boolean>(() => true);
    vi.mocked(enqueueFollowupRun).mockReturnValueOnce(true);

    vi.mocked(scheduleFollowupDrain).mockImplementation((key) => {
      expect(key).toBe(sessionKey);
      expect(getSessionControllerOperation(sessionKey)).toBeUndefined();
    });

    await runPrivateFinalCase({ onReplyOperationOwned });
    const replyOperation = onReplyOperationOwned.mock.calls[0]?.[0];
    assert(replyOperation);

    expect(vi.mocked(enqueueFollowupRun)).toHaveBeenCalledTimes(1);
    expect(getSessionControllerOperation(sessionKey)).toBe(replyOperation);
    expect(scheduleFollowupDrain).not.toHaveBeenCalled();

    replyOperation.complete();

    expect(scheduleFollowupDrain).toHaveBeenCalledTimes(1);
  });
});

describe("completed Telegram message-tool reply usage (#178404)", () => {
  afterEach(() => setActivePluginRegistry(createTestRegistry()));

  it.each(["tokens", "full", "off"] as const)(
    "handles %s usage without disclosing the private final",
    async (responseUsage) => {
      const sessionKey = "agent:main:telegram:direct:123";
      const storePath = path.join(rootDir, `sessions-${responseUsage}.json`);
      const sessionEntry = { sessionId: "session", updatedAt: 1, responseUsage };
      await replaceSessionEntry({ sessionKey, storePath }, sessionEntry);
      const cfg = {
        session: { store: storePath },
        messages: { visibleReplies: "message_tool" as const },
        channels: { telegram: { enabled: true } },
      };
      setActivePluginRegistry(
        createTestRegistry([
          {
            pluginId: "telegram",
            source: "test",
            plugin: createChannelTestPluginBase({ id: "telegram" }),
          },
        ]),
      );
      const privateFinal = "Private completion text must not reach Telegram.";
      runEmbeddedAgentMock.mockResolvedValue({
        payloads: [{ text: privateFinal }],
        meta: {
          agentMeta: { usage: { input: 120, output: 30 } },
          finalAssistantVisibleText: privateFinal,
          terminalReply: prepareAgentRunTerminalReply({ rawText: privateFinal }).terminalReply,
        },
        sourceReplyDeliveryState: "delivered",
        didDeliverSourceReplyViaMessageTool: true,
        messagingToolSentTargets: [
          {
            tool: "message",
            provider: "telegram",
            to: "123",
            sourceReplyFinal: true,
            text: "Already delivered answer",
          },
        ],
      });
      const delivered: ReplyPayload[] = [];
      const dispatcher = createReplyDispatcher({
        deliver: async (payload) => {
          delivered.push(payload);
        },
      });
      const ctx = buildTestCtx({
        Body: "hello",
        Provider: "telegram",
        Surface: "telegram",
        From: "telegram:123",
        To: "telegram:123",
        OriginatingChannel: "telegram",
        OriginatingTo: "123",
        SessionKey: sessionKey,
        AccountId: "default",
        MessageSid: `inbound-${responseUsage}`,
      });
      const result = await createBaseRun({
        context: ctx,
        run: {
          config: cfg,
          sessionKey,
          messageProvider: "telegram",
          sourceReplyDeliveryMode: "message_tool_only",
        },
        reply: {
          sessionEntry,
          sessionStore: { [sessionKey]: sessionEntry },
          sessionKey,
          storePath,
        },
      }).run();
      await withReplyDispatcher({
        dispatcher,
        run: () =>
          dispatchReplyFromConfig({
            ctx,
            cfg,
            dispatcher,
            replyResolver: async () => result,
          }),
      });

      if (responseUsage === "off") {
        expect(delivered).toEqual([]);
      } else {
        expect(delivered).toHaveLength(1);
        expect(delivered[0]).toMatchObject({ text: expect.any(String), isStatusNotice: true });
        const footer = delivered[0];
        assert(footer);
        expect(getReplyPayloadMetadata(footer)?.responseUsageLine).toBe(footer.text);
        if (responseUsage === "tokens") {
          expect(footer.text).toBe("Usage: 120 in / 30 out");
        } else {
          expect(footer.text).toContain("claude");
        }
      }
      expect(JSON.stringify(delivered)).not.toContain(privateFinal);
      expect(JSON.stringify(delivered)).not.toContain("Already delivered answer");
    },
  );
});

describe("resolveFollowupDeliveryDecision usage footer", () => {
  it.each([
    {
      name: "a completed message-tool-only source reply",
      deliveredViaMessageTool: true,
      expectUsageFooter: true,
    },
    {
      name: "no completed message-tool-only source reply",
      deliveredViaMessageTool: false,
      expectUsageFooter: false,
    },
  ] as const)(
    "handles usage for $name without replaying private final text",
    async ({ deliveredViaMessageTool, expectUsageFooter }) => {
      const privateFinalText = "This is the private final answer.";
      const turn = createTurn({ config: { messages: { responseUsage: "full" } } });
      turn.queued.run.sourceReplyDeliveryMode = "message_tool_only";
      turn.queued.run.messageProvider = "telegram";
      turn.queued.originatingChannel = "telegram";
      turn.queued.originatingTo = "123456";
      turn.queued.originatingChatType = "direct";
      turn.session.current = () => ({
        sessionId: "session",
        updatedAt: 1,
        responseUsage: "full",
      });

      const execution = createSettledExecution(privateFinalText);
      execution.outcome.result.didDeliverSourceReplyViaMessageTool = deliveredViaMessageTool;
      expect(hasCompletedSourceReplyDeliveryEvidence(execution.outcome.result)).toBe(
        deliveredViaMessageTool,
      );
      const decision = await resolveFollowupDeliveryDecision({
        turn,
        execution,
        accounting: createAccounting([{ text: privateFinalText }], {
          usage: { input: 120, output: 35, total: 155 },
        }),
      });

      const deliveredPayloads = decision.kind === "deliver" ? decision.payloads : [];
      expect(deliveredPayloads).toHaveLength(expectUsageFooter ? 1 : 0);
      if (expectUsageFooter) {
        const footer = deliveredPayloads[0];
        assert(footer);
        expect(footer).toMatchObject({ isStatusNotice: true, text: expect.any(String) });
        expect(getReplyPayloadMetadata(footer)?.deliverDespiteSourceReplySuppression).toBe(true);
      }
      expect(deliveredPayloads.map((payload) => payload.text)).not.toContain(privateFinalText);
    },
  );
});
