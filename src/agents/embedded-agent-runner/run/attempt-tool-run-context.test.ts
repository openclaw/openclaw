import { expect, it } from "vitest";
import { createVerifiedDiscordSourceScope } from "../../../channels/inbound-event/verified-requester-source.js";
import { withSessionControllerOwner } from "../../../sessions/session-controller.context.js";
import { createReplyOperation } from "../../../sessions/session-controller.js";
import { runWithSessionControllerCleanup } from "../../../sessions/session-controller.owner-context.js";
import { steerSessionControllerOperation } from "../../../sessions/session-controller.steer.js";
import { buildEmbeddedAttemptToolRunContext } from "./attempt-tool-run-context.js";

it("projects originating capabilities without copying execution or session ownership", () => {
  const capabilities = {
    clientCaps: ["inline-widgets"],
    gatewayUiCommandTarget: { connId: "requester-tab", profileId: "requester" },
    pinnedWidgetAuthoring: true,
    toolBindings: { browser: { kind: "tab", tabId: 7 } },
    memberRoleIds: ["maintainer-role"],
    approvalReviewerDeviceId: "reviewer-device",
    taskSuggestionDeliveryMode: "gateway" as const,
  };
  const input = {
    ...structuredClone(capabilities),
    chatId: "native-conversation",
    sessionKey: "agent:main:dashboard:current",
    sessionId: "source-session",
    runId: "source-run",
    onYield: () => undefined,
    provider: "custom",
    modelId: "alias",
    model: { provider: "custom", id: "resolved-model", headers: { "x-private": "fixture" } },
  };
  const context = buildEmbeddedAttemptToolRunContext(input);
  input.model.id = "next-model";

  expect(context).toMatchObject({
    ...capabilities,
    nativeChannelId: "native-conversation",
  });
  for (const ownedField of ["sessionKey", "sessionId", "runId", "onYield", "model"]) {
    expect(context).not.toHaveProperty(ownedField);
  }
  expect(context.requesterModel).toEqual({ provider: "custom", model: "resolved-model" });
});

it("carries runtime toolsAllow into coding tool construction", () => {
  const facts = {
    trigger: "manual" as const,
    jobId: "job-1",
    memoryFlushWritePath: "memory/log.md",
  };
  const toolsAllow = ["memory_search", "memory_get"];
  expect(
    buildEmbeddedAttemptToolRunContext({ ...facts, toolsAllow: [...toolsAllow] }),
  ).toMatchObject({
    ...facts,
    runtimeToolAllowlist: toolsAllow,
  });
});

it("keeps forced tools and frozen traces equivalent when overriding without a copy", () => {
  const attempt = {
    toolsAllow: ["read"],
    forceMessageTool: false,
    trace: { traceId: "11111111111111111111111111111111" },
    replyOperation: { acceptedSteeredInboundAudio: false },
  };
  const overrides = {
    forceMessageTool: true,
    trace: { traceId: "22222222222222222222222222222222" },
  };
  const legacy = buildEmbeddedAttemptToolRunContext({ ...attempt, ...overrides });
  const direct = buildEmbeddedAttemptToolRunContext(attempt, overrides);
  const { hasCurrentInboundAudio: legacyAudio, ...legacyFacts } = legacy;
  const { hasCurrentInboundAudio: directAudio, ...directFacts } = direct;
  expect(directFacts).toEqual(legacyFacts);
  expect(direct.runtimeToolAllowlist).toEqual(["read", "message"]);
  expect(direct.trace?.traceId).toBe("22222222222222222222222222222222");
  overrides.trace.traceId = "33333333333333333333333333333333";
  expect(direct.trace?.traceId).toBe("22222222222222222222222222222222");
  expect([legacyAudio(), directAudio()]).toEqual([false, false]);
  attempt.replyOperation.acceptedSteeredInboundAudio = true;
  expect([legacyAudio(), directAudio()]).toEqual([true, true]);
  expect(attempt.forceMessageTool).toBe(false);
});

it("reads accepted steering at execution without crossing operation owners", () => {
  const replyOperation = { acceptedSteeredInboundAudio: false };
  const attempt = { currentInboundAudio: false, replyOperation };
  const context = buildEmbeddedAttemptToolRunContext(attempt);
  expect(context.hasCurrentInboundAudio?.()).toBe(false);

  attempt.replyOperation = { acceptedSteeredInboundAudio: true };
  expect(context.hasCurrentInboundAudio?.()).toBe(false);

  replyOperation.acceptedSteeredInboundAudio = true;
  expect(context.hasCurrentInboundAudio?.()).toBe(true);
  const next = buildEmbeddedAttemptToolRunContext({
    currentInboundAudio: false,
    replyOperation: { acceptedSteeredInboundAudio: false },
  });
  expect(next.hasCurrentInboundAudio()).toBe(false);
});

it("captures host-owned audio for the matching turn without lending it to detached work", () => {
  const identity = { sessionId: "audio-context", sessionKey: "agent:main:audio-context" };
  const operation = createReplyOperation({ ...identity, resetTriggered: false });
  try {
    withSessionControllerOwner(operation, () => {
      const context = buildEmbeddedAttemptToolRunContext(identity);
      const foreign = buildEmbeddedAttemptToolRunContext({ ...identity, sessionId: "other" });
      const detached = runWithSessionControllerCleanup(() =>
        buildEmbeddedAttemptToolRunContext(identity),
      );
      expect(context.hasCurrentInboundAudio()).toBe(false);
      operation.markSteeredInputAccepted({ inboundAudio: true });
      const audio = [context, foreign, detached].map((value) => value.hasCurrentInboundAudio());
      expect(audio).toEqual([true, false, false]);
    });
  } finally {
    operation.complete();
  }
});

it("projects a guarded source reader, not a requester snapshot", () => {
  const source = {
    version: 1,
    provider: "discord",
    accountId: "test-account",
    senderId: "original-sender",
    channelId: "native-channel",
    guildId: "test-guild",
    channelType: 0,
  } as const;
  const scope = createVerifiedDiscordSourceScope(source);
  const context = buildEmbeddedAttemptToolRunContext({ verifiedDiscordSourceScope: scope });
  const retained = context.readVerifiedDiscordSource;
  expect(buildEmbeddedAttemptToolRunContext({}).readVerifiedDiscordSource).toBeUndefined();
  expect(retained?.()).toBeUndefined();
  scope.attach(() => true);
  expect(retained?.()).toEqual(source);
  expect(Object.isFrozen(retained?.())).toBe(true);
  scope.close();
  expect(retained?.()).toBeUndefined();
});

it("adopts transcribed voice steering accepted by a direct turn after tool construction", async () => {
  const identity = { sessionId: "direct-audio", sessionKey: "agent:main:direct-audio" };
  const operation = createReplyOperation({
    ...identity,
    resetTriggered: false,
    turnKind: "direct",
  });
  operation.setPhase("running");
  const injected: string[] = [];
  operation.attachBackend({
    kind: "embedded",
    runId: "direct-audio-run",
    cancel() {},
    messageInjectionV2: {
      version: 2,
      isAvailable: () => true,
      queueMessage: async (text) => {
        injected.push(text);
      },
    },
  });
  try {
    const context = withSessionControllerOwner(operation, () =>
      buildEmbeddedAttemptToolRunContext(identity),
    );
    expect(context.hasCurrentInboundAudio()).toBe(false);
    await expect(
      steerSessionControllerOperation({
        operation,
        text: "[Audio]\nTranscript: use the other thread",
        options: { inboundAudio: true },
      }),
    ).resolves.toMatchObject({ status: "accepted" });
    expect(injected).toEqual(["[Audio]\nTranscript: use the other thread"]);
    expect(context.hasCurrentInboundAudio()).toBe(true);
  } finally {
    operation.complete();
  }
});
