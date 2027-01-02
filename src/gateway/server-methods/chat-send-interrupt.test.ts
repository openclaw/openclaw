import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { assert, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { registerAgentSessionLoopTestLifecycle } from "../../agents/sessions/agent-session-loop-correctness.test-support.js";
import {
  appendTranscriptMessage,
  listSessionPendingInputs,
  readSessionSubmittedInput,
} from "../../config/sessions/session-accessor.js";
import {
  resolveSqliteScope,
  toDatabaseOptions,
} from "../../config/sessions/session-accessor.sqlite-scope.js";
import { readSessionTranscriptAnchorsAsync } from "../../config/sessions/session-transcript-anchor-read.js";
import { waitForSessionTranscriptIndexReconcile } from "../../config/sessions/session-transcript-reconcile.js";
import { controllerSource, controllerTarget } from "../../sessions/controller-core.test-support.js";
import {
  releaseSessionControllerClaim,
  retireSessionControllerInput,
  tryClaimSessionControllerTask,
} from "../../sessions/session-controller.mailbox.js";
import { captureSessionControllerInterruptBefore } from "../../sessions/session-controller.stop-runtime.js";
import {
  captureSessionControllerStop,
  stopSession,
} from "../../sessions/session-controller.stop.js";
import { createChatAbortSignalReason } from "../chat-abort.js";
import { createChatAbortMarker } from "../server-chat-state.js";
import { pendingChatSendDedupeKey } from "../server-shared.js";
import { dispatchInboundMessageMock, installGatewayTestHooks } from "../test-helpers.js";
import * as admission from "./chat-send-admission-context.js";
import { useBrowserFollowupFixture } from "./chat-send-pending-inputs.test-support.js";

installGatewayTestHooks();
registerAgentSessionLoopTestLifecycle();
const createFixture = useBrowserFollowupFixture();

it.each([false, true])(
  "interrupts only after accepting a recording (late tool call: %s)",
  async (advance) => {
    await using fixture = await createFixture();
    const seed = fixture.activeTranscript.at(-1);
    assert(isRecord(seed) && typeof seed.id === "string" && fixture.activeRun);
    const cfg = fixture.context.getRuntimeConfig();
    fixture.context.getRuntimeConfig = () => ({
      ...cfg,
      agents: { defaults: { model: { primary: "fixture/fixture" } } },
      messages: { queue: { mode: "interrupt" } },
      gateway: { controlUi: { experimental: { audioRecordings: true } } },
    });
    fixture.context.readPreparedModelsList = async () => {
      if (advance) {
        const call = { type: "toolCall", id: "call", name: "read", arguments: {} };
        await appendTranscriptMessage(fixture.scope, {
          message: { role: "assistant", content: [call], timestamp: 2 },
        });
      }
      return {
        models: [{ provider: "fixture", id: "fixture", name: "Audio", input: ["text", "audio"] }],
      };
    };
    const content = "UklGRiYAAABXQVZFZm10IBAAAAABAAEAIlYAAESsAAACABAAZGF0YQIAAAAAAA==";
    fixture.params.expectedSessionId = fixture.scope.sessionId;
    fixture.params.expectedLeafEntryId = seed.id;
    fixture.params.attachments = [{ type: "native-audio", mimeType: "audio/wav", content }];
    const respond = await fixture.send();
    expect(fixture.activeRun.abortSignal.aborted).toBe(!advance);
    if (!advance) {
      expect(respond.mock.calls[0]).toMatchObject({ 0: true, 1: { interruptedActiveRun: true } });
      return;
    }
    expect(respond.mock.calls[0]).toMatchObject({
      0: false,
      2: { details: { reason: "active-leaf-changed" } },
    });
    expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
  },
);

it("leaves the active run intact when replacement session settings are stale", async () => {
  await using fixture = await createFixture();
  const active = fixture.activeRun;
  assert(active, "Expected an active fixture run");
  fixture.params.queueMode = "interrupt";
  fixture.params.expectedPermissionMode = "full";

  const respond = await fixture.send();

  expect(respond.mock.calls[0]).toMatchObject({
    0: false,
    2: { code: "INVALID_REQUEST", details: { reason: "session-settings-changed" } },
  });
  expect(active.abortSignal.aborted).toBe(false);
  expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
});

it.each(["active", "preparing", "arriving"])(
  "keeps an idle-only send retryable during %s work",
  async (state) => {
    await using fixture = await createFixture({
      active: state === "active",
      preserveContent: true,
    });
    const { sessionId, sessionKey, storePath } = fixture.scope;
    const target = controllerTarget(storePath, sessionKey, sessionId);
    let competitor = state === "preparing" ? controllerSource(target) : undefined;
    const seed = fixture.activeTranscript.at(-1);
    assert(isRecord(seed) && typeof seed.id === "string");
    fixture.params.requireIdle = true;
    fixture.params.expectedSessionId = sessionId;
    fixture.params.expectedLeafEntryId = seed.id;
    const preparing = createDeferred();
    const release = createDeferred();
    const prepare = admission.prepareChatSendAcpMetadata;
    using observation = vi.spyOn(admission, "prepareChatSendAcpMetadata");
    observation.mockImplementationOnce(async (...args) => {
      preparing.resolve();
      await release.promise;
      return prepare(...args);
    });
    const pending = fixture.send();
    try {
      await Promise.race([preparing.promise, pending]);
      if (state === "arriving") {
        competitor = controllerSource(target);
        release.resolve();
        await pending;
      } else {
        const capture = captureSessionControllerStop({ targets: [target] });
        stopSession({ source: "client-session", capture });
        expect((competitor ?? fixture.activeRun)?.abortSignal.aborted).toBe(true);
      }
    } finally {
      if (competitor) {
        retireSessionControllerInput(competitor);
      }
      release.resolve();
    }
    observation.mockRestore();
    expect((await pending).mock.calls[0]).toMatchObject({
      0: false,
      2: { retryable: true, details: { reason: "chat-session-busy" } },
    });
    await fixture.finishDispatch();
    expect((await fixture.send()).mock.calls[0]).toMatchObject({
      0: true,
      1: { status: "started" },
    });
  },
);

it.each([
  "retry first",
  "original first",
  "cache evicted",
  "expired proof",
  "replaced during retry",
  "branch changed",
  "concurrent Retry",
  "expired reservation",
  "busy",
])("keeps one durable guarded submission after a pre-admission stop (%s)", async (scenario) => {
  await using fixture = await createFixture({
    active: false,
    preserveContent: true,
    persistDuringDispatch: true,
  });
  const { scope, params, context, send, finishDispatch } = fixture;
  const { sessionId, sessionKey, storePath } = scope;
  const seed = fixture.activeTranscript.at(-1);
  assert(isRecord(seed) && typeof seed.id === "string");
  const parentId = seed.id;
  const append = (eventId: string) =>
    appendTranscriptMessage(scope, {
      eventId,
      parentId,
      message: { role: "assistant", content: "Previous reply." },
    });
  await append("selected");
  const original = {
    ...params,
    requireIdle: true as const,
    expectedSessionId: sessionId,
    expectedLeafEntryId: "selected",
  };
  const submit = (request = original) => send(undefined, undefined, request);
  const before = fixture.readTranscript();
  const preparing = createDeferred();
  const release = createDeferred();
  const prepare = admission.prepareChatSendAcpMetadata;
  using gate = vi.spyOn(admission, "prepareChatSendAcpMetadata");
  gate.mockImplementationOnce(async (...args) => {
    preparing.resolve();
    await release.promise;
    return prepare(...args);
  });
  const pending = submit();
  try {
    await Promise.race([preparing.promise, pending]);
    if (scenario === "expired reservation") {
      const key = pendingChatSendDedupeKey(original.idempotencyKey);
      const current = context.dedupe.get(key);
      assert(current && isRecord(current.payload));
      context.dedupe.set(key, { ...current, payload: { ...current.payload, expiresAtMs: 1 } });
    } else {
      const capture = captureSessionControllerStop({
        targets: [controllerTarget(storePath, sessionKey, sessionId)],
      });
      const reason = createChatAbortSignalReason("rpc", "user-stop");
      expect(stopSession({ source: "client-session", capture, reason }).queuedCancelled).toBe(1);
    }
  } finally {
    release.resolve();
  }
  expect((await pending).mock.calls[0]?.[1]).toMatchObject({
    status: "timeout",
    summary: "aborted",
  });
  expect(fixture.readTranscript()).toEqual(before);
  expect((await listSessionPendingInputs(scope)).total).toBe(0);
  if (scenario === "cache evicted") {
    context.dedupe.clear();
  }
  const replay = (await submit()).mock.calls[0]?.[1];
  assert(isRecord(replay));
  expect(replay).toMatchObject({
    runId: original.idempotencyKey,
    status: "timeout",
    summary: "aborted",
    stopReason: scenario === "expired reservation" ? "timeout" : "rpc",
    endedAt: expect.any(Number),
    retryAbortedAttempt: expect.any(String),
  });
  expect(replay).not.toHaveProperty("messageSeq");
  assert(typeof replay.retryAbortedAttempt === "string");
  const retry = { ...original, retryAbortedAttempt: replay.retryAbortedAttempt };
  expect((await submit()).mock.calls[0]?.[1]).toEqual(replay);
  const stale = { ...original, retryAbortedAttempt: "previous-attempt" };
  expect((await submit(stale)).mock.calls[0]?.[1]).toEqual(replay);
  expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
  if (scenario === "replaced during retry") {
    const replacement = createChatAbortMarker();
    gate.mockImplementationOnce(async (...args) => {
      context.chatRunState.getOrCreate(original.idempotencyKey).abortMarker = replacement;
      return prepare(...args);
    });
    expect((await submit(retry)).mock.calls[0]?.[0]).toBe(false);
    expect(context.chatRunState.runs.get(original.idempotencyKey)?.abortMarker).toBe(replacement);
    expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
    expect((await listSessionPendingInputs(scope)).total).toBe(0);
    expect(fixture.readTranscript()).toEqual(before);
    return;
  }
  if (scenario === "branch changed") {
    await append("sibling");
    await waitForSessionTranscriptIndexReconcile(toDatabaseOptions(resolveSqliteScope(scope)));
    const facts = await readSessionTranscriptAnchorsAsync(scope, {
      entryIds: [],
      activePathEntryId: "selected",
    });
    expect(facts.onActivePath).toBe(false);
    expect((await submit(retry)).mock.calls[0]?.[2]?.details).toMatchObject({
      reason: "active-leaf-changed",
    });
    expect(context.chatRunState.hasAbortMarker(original.idempotencyKey)).toBe(true);
    expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
    return;
  }
  if (scenario === "busy") {
    const other = controllerSource(controllerTarget(storePath, sessionKey, sessionId));
    try {
      expect((await submit(retry)).mock.calls[0]?.[2]).toMatchObject({
        retryable: true,
        details: { reason: "chat-session-busy" },
      });
      expect(context.chatRunState.hasAbortMarker(original.idempotencyKey)).toBe(true);
      expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
    } finally {
      retireSessionControllerInput(other);
    }
  }
  const forgetVolatileState = () => {
    context.dedupe.clear();
    context.chatRunState.clear();
  };
  if (scenario === "expired proof") {
    forgetVolatileState();
    expect((await submit(retry)).mock.calls[0]?.[0]).toBe(false);
    expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
    expect(fixture.readTranscript()).toEqual(before);
    return;
  }
  const originalFirst = scenario === "original first";
  if (originalFirst) {
    forgetVolatileState();
  }
  const responses = await Promise.all(
    scenario === "concurrent Retry"
      ? [submit(retry), submit(retry)]
      : [submit(originalFirst ? original : retry)],
  );
  expect(responses.map((reply) => reply.mock.calls[0])).toContainEqual(
    expect.objectContaining({
      0: true,
      1: expect.objectContaining({ status: "started", runId: original.idempotencyKey }),
    }),
  );
  await finishDispatch();
  expect(Boolean(await readSessionSubmittedInput(scope, original.idempotencyKey + ":user"))).toBe(
    true,
  );
  const saved = fixture.readTranscript();
  if (!originalFirst) {
    forgetVolatileState();
  }
  expect((await submit(originalFirst ? retry : original)).mock.calls[0]?.[0]).toBe(true);
  await finishDispatch();
  expect(dispatchInboundMessageMock).toHaveBeenCalledOnce();
  expect(fixture.readTranscript()).toEqual(saved);
});

it("cancels an earlier admission before it owns a reply operation", async () => {
  await using fixture = await createFixture({ active: false });
  const cancelled = vi.fn();
  const { storePath, sessionKey, sessionId } = fixture.scope;
  const pending = controllerSource(controllerTarget(storePath, sessionKey, sessionId), {
    adapter: { cancel: cancelled },
  });
  fixture.params.queueMode = "interrupt";
  const decide = vi.fn(() => pending.abortSignal.aborted);
  try {
    const respond = await fixture.send(undefined, {
      takeSessionInterventionDecision: vi.fn().mockReturnValueOnce(decide),
    });
    expect(decide.mock.results).toMatchObject([{ type: "return", value: true }]);
    expect(cancelled).toHaveBeenCalledOnce();
    expect(pending.abortSignal.aborted).toBe(true);
    expect(respond.mock.calls[0]).toMatchObject({
      0: true,
      1: { status: "started", interruptedActiveRun: true },
    });
  } finally {
    retireSessionControllerInput(pending);
  }
});

it("captures earlier claimed admissions without capturing another incarnation or later arrivals", () => {
  const store = "/synthetic/chat-interrupt/sessions.json";
  const key = "agent:main:interrupt-capture";
  const target = controllerTarget(store, key, "current-session");
  const reserve = (incarnation = target.incarnation) =>
    controllerSource(controllerTarget(store, key, incarnation));
  const previous = reserve();
  const claim = tryClaimSessionControllerTask(previous);
  assert(claim);
  const otherIncarnation = reserve("previous-session");
  const incoming = reserve();
  const capture = captureSessionControllerInterruptBefore(incoming);
  assert(capture, "Expected the earlier admission to be captured");
  const successor = reserve();
  try {
    expect(stopSession({ source: "interrupt", capture }).aborted).toBe(true);
    expect(
      [previous, otherIncarnation, incoming, successor].map((input) => input.abortSignal.aborted),
    ).toEqual([true, false, false, false]);
  } finally {
    releaseSessionControllerClaim(claim);
    for (const input of [otherIncarnation, previous, incoming, successor]) {
      retireSessionControllerInput(input);
    }
  }
});

it("acknowledges an interrupt while a finalizing owner refuses cancellation", async () => {
  await using fixture = await createFixture();
  const active = fixture.activeRun;
  assert(active, "Expected an active fixture run");
  const cleanup = createDeferred();
  using _ = { [Symbol.dispose]: cleanup.resolve };
  active.registerExecutionCleanup(() => cleanup.promise);
  const settled = vi.fn();
  void active.ownerSettlement.then(settled);
  const cancel = vi.fn();
  active.attachBackend({ kind: "embedded", cancel });
  active.freezeAbort();
  fixture.params.queueMode = "interrupt";
  const respond = await fixture.send();
  expect(cancel).not.toHaveBeenCalled();
  expect(active.abortSignal.aborted).toBe(false);
  expect(settled).not.toHaveBeenCalled();
  const payload = respond.mock.calls[0]?.[1];
  expect(respond.mock.calls[0]).toMatchObject({ 0: true, 1: { status: "started" } });
  expect(payload).not.toHaveProperty("interruptedActiveRun");
}, 10_000);
