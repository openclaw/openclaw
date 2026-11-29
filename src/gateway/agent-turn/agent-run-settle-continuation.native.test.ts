import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { createAdmittedRunOperatorAuthority } from "../../agents/admitted-run-context.js";
import { buildAgentRunTerminalOutcome } from "../../agents/agent-run-terminal-outcome.js";
import { createAgentRunRestartAbortError } from "../../agents/run-termination.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import { buildRequesterSettleWakeIdentity } from "../../agents/subagents/registry/subagent-requester-settle-identity.js";
import { makeAgentAssistantMessage } from "../../agents/test-helpers/agent-message-fixtures.js";
import {
  loadSessionEntry,
  loadTranscriptEvents,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import * as pendingInputs from "../../config/sessions/session-accessor.pending-inputs.js";
import { isIndexedSessionEntry } from "../../config/sessions/session-entry-codec.js";
import { useTempSessionsFixture } from "../../config/sessions/test-helpers.js";
import { rotateAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { withSessionTurn } from "../../sessions/session-controller.admission.js";
import { rpcSourceTesting } from "../../sessions/session-lifecycle-admission.test-support.js";
import { completeUserTurnProcessing } from "../../sessions/user-turn-transcript-processing.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-transcript.types.js";
import {
  ensureCanonicalUserProfileForEmail,
  setCanonicalUserProfileDisplayName,
} from "../../state/user-profile-writes.js";
import { createSyntheticPluginRuntimeClient } from "../server-plugin-runtime-client.js";
import { withSessionSendDelivery } from "../session-send-delivery.js";
import { dispatchAgentRunFromGateway } from "./agent-run-dispatch.js";
import { createAgentTurnTestContext } from "./agent-run-dispatch.test-support.js";
import {
  prepareAgentRunUserTurn,
  reconcileAgentRunUserTurnCompletion as reconcileCompletion,
  releasePreparedAgentRunUserTurn as release,
  releasePreparedAgentRunUserTurnAfterFailure as releaseAfterFailure,
} from "./agent-run-user-turn.js";
import { createTestRpcSource, testRpcSourceController } from "./rpc-source.test-support.js";

const reads = vi.hoisted(() => ({ command: vi.fn() }));
// mock-isolation: Keep model/tools outside this regression; the Gateway terminal dispatcher stays native.
vi.mock("../../commands/agent.js", () => ({ agentCommandFromGatewayIngress: reads.command }));

type TurnParams = Parameters<typeof prepareAgentRunUserTurn>[0];
type Recorder = NonNullable<Awaited<ReturnType<typeof prepareAgentRunUserTurn>>["recorder"]>;
function makeTurnParams(
  target: { sessionKey: string; sessionId: string; storePath: string },
  message: string,
  runId: string,
  overrides: Partial<Omit<TurnParams, "request">> & {
    request?: Partial<TurnParams["request"]>;
  } = {},
): TurnParams {
  return {
    assertCurrent: () => {},
    onUserTurnMediaPersisted: () => {},
    cfg: { session: { store: target.storePath } },
    resolvedSessionKey: target.sessionKey,
    admittedSessionId: target.sessionId,
    activeSessionAgentId: "main",
    suppressVisibleSessionEffects: false,
    requestedPromptPersistenceSuppression: false,
    canUseInternalRuntimeHandoff: false,
    message,
    effectiveTranscriptInputText: message,
    images: [],
    offloadedRefs: [],
    runId,
    client: null,
    senderIsOwner: false,
    context: createAgentTurnTestContext(),
    ...overrides,
    request: { message, idempotencyKey: runId, ...overrides.request },
  };
}
async function withTurn<T>(params: TurnParams, body: (recorder: Recorder) => Promise<T>) {
  const turn = await prepareAgentRunUserTurn(params);
  try {
    return await body(expectDefined(turn.recorder, "prepared recorder"));
  } finally {
    await release(turn);
  }
}

const fixture = useTempSessionsFixture("settle-continuation-native-");
async function expectUserInputs(scope: Parameters<typeof loadTranscriptEvents>[0], count: number) {
  const users = (await loadTranscriptEvents(scope)).filter(
    (entry) =>
      isIndexedSessionEntry(entry) && entry.type === "message" && entry.message.role === "user",
  );
  expect(users).toHaveLength(count);
}

describe("requester-settle processing survives later user turns", () => {
  const sessionKey = "agent:main:settle-continuation";
  const sessionId = "settle-continuation-session";
  const sourceSessionKey = "agent:main:subagent:completed-child";
  const runId = "announce:requester-settle:main:agent:main:settle-continuation:child:yield-1";
  const message = "Synthesize the completed child result";
  const request = { message, idempotencyKey: runId, deliver: false };
  const scope = () => ({ agentId: "main", sessionKey, sessionId, storePath: fixture.storePath() });
  const preparationContext = createAgentTurnTestContext();
  const logGateway = { ...preparationContext.logGateway, warn: vi.fn() };
  const prepare = (overrides: Partial<Parameters<typeof prepareAgentRunUserTurn>[0]> = {}) =>
    prepareAgentRunUserTurn(
      makeTurnParams(scope(), message, runId, {
        assertCompletionCurrent: () => {},
        settleWakeReplay: { sourceSessionKeys: [sourceSessionKey], assertCurrent: () => {} },
        getAbortStopReason: () => "rpc",
        sessionEntry: loadSessionEntry(scope()) ?? undefined,
        request,
        inputProvenance: {
          kind: "inter_session",
          sourceSessionKey,
          sourceTool: "subagent_settle",
          sourceChannel: "internal",
        },
        context: { ...preparationContext, logGateway },
        ...overrides,
      }),
    );
  const assistant = (stopReason: "toolUse" | "stop", text = "") => ({
    ...makeAgentAssistantMessage({ content: [{ type: "text", text }], timestamp: 2, stopReason }),
    __openclaw: { runId },
  });
  const register = (instanceId: string) => {
    const entry = createTestRpcSource(
      { sessionKey, sessionId, operationalRunInstance: { runId, instanceId } },
      runId,
    );
    rpcSourceTesting.set(runId, entry);
    return entry;
  };
  const completedPayload = { status: "ok", summary: "completed", inputProcessingCompleted: true };
  type Prepared = Awaited<ReturnType<typeof prepare>>;
  const dispatch = (turn: Prepared, entry: ReturnType<typeof createTestRpcSource>) => {
    const controller = testRpcSourceController(entry);
    const cleanupAbortController = vi.fn(() => {
      rpcSourceTesting.deleteExpected(runId, entry);
    });
    const emitFinal = vi.fn();
    const execute = () =>
      dispatchAgentRunFromGateway({
        admittedRunEntry: entry,
        ingressOpts: {
          message: turn.message,
          sessionKey,
          allowModelOverride: false,
          userTurnTranscriptRecorder: turn.recorder,
          abortSignal: controller.signal,
        },
        runId,
        dedupeKeys: [],
        abortController: controller,
        cleanupAbortController,
        io: { emitAcceptance: vi.fn(), emitFinal },
        context: createAgentTurnTestContext(),
      });
    return { entry, controller, cleanupAbortController, emitFinal, execute };
  };
  const completion = (turn: Prepared) => turn.recorder!.getProcessingCompletion!();
  const complete = (
    turn: Prepared,
    outcome: Parameters<typeof buildAgentRunTerminalOutcome>[0] = { status: "ok" },
  ) => completeUserTurnProcessing(turn.recorder, buildAgentRunTerminalOutcome(outcome));
  const reconciliation = (turn: Prepared) => {
    const io = { emitAcceptance: vi.fn(), emitFinal: vi.fn() };
    const cleanup = vi.fn(async () => {});
    return { io, cleanup, result: reconcileCompletion(turn, { runId }, cleanup, io) };
  };
  const expectAcknowledgement = async (turn: Prepared, payload: Record<string, unknown>) => {
    const { io, cleanup, result } = reconciliation(turn);
    await result;
    expect(cleanup).toHaveBeenCalledOnce();
    expect(io.emitAcceptance).toHaveBeenCalledWith([true, { runId, ...payload }, undefined], {
      runId,
    });
  };
  const expectNoReconciliation = (turn: Prepared) => {
    expect(completion(turn)).toBeUndefined();
    const { io, cleanup, result } = reconciliation(turn);
    expect(result).toBeUndefined();
    expect(cleanup).not.toHaveBeenCalled();
    expect(io.emitAcceptance).not.toHaveBeenCalled();
  };
  const appendNewerTurn = async (manager: SessionManager, key: string, text: string) => {
    const user: PersistedUserTurnMessage = {
      role: "user",
      content: text,
      timestamp: 3,
      idempotencyKey: key,
    };
    await manager.appendMessageAsync(user);
    await manager.appendMessageAsync(assistant("stop", `${text} finished`));
  };
  const expectCompletedReplay = async (
    before: Awaited<ReturnType<typeof loadTranscriptEvents>>,
    prepareReplay = prepare,
    count = 1,
  ) => {
    rotateAgentEventLifecycleGeneration();
    for (let duplicate = 0; duplicate < count; duplicate++) {
      const replay = await prepareReplay();
      expect(completion(replay)).toMatchObject({ reason: "completed", status: "ok" });
      await expectAcknowledgement(replay, completedPayload);
      expect(await loadTranscriptEvents(scope())).toEqual(before);
      await release(replay);
    }
    expect(await loadTranscriptEvents(scope())).toEqual(before);
  };
  beforeEach(async () => {
    logGateway.warn.mockClear();
    reads.command.mockReset().mockResolvedValue({ payloads: [], meta: { yielded: true } });
    const entry = { sessionId, updatedAt: 1 };
    await upsertSessionEntryCore(scope(), entry);
  });

  it.each(["completed", "stopped", "transient"] as const)(
    "retains direct completion receipt across %s without private or settle flags",
    async (outcome) => {
      const controller = new AbortController();
      const direct = (abortSignal?: AbortSignal) =>
        prepare({
          abortSignal,
          privateCompletion: undefined,
          settleWakeReplay: undefined,
          inputProvenance: {
            kind: "inter_session",
            sourceSessionKey,
            sourceTool: "subagent_announce",
          },
          request: {
            ...request,
            internalEvents: [
              {
                type: "task_completion",
                source: "subagent",
                childSessionKey: sourceSessionKey,
                announceType: "completion",
                taskLabel: "synthetic child",
                status: "ok",
                statusLabel: "completed",
                result: "synthetic result",
                replyInstruction: "Report result",
              },
            ],
          },
        });
      const original = await direct(controller.signal);
      if (outcome === "stopped") {
        controller.abort();
        await original.recorder!.waitForPendingInputSettlement!();
        expect(completion(original)).toMatchObject({ reason: "cancelled", stopReason: "rpc" });
      }
      if (outcome === "completed") {
        await original.recorder!.persistApproved();
        await complete(original);
      }
      if (outcome === "transient") {
        await releaseAfterFailure(original, new Error("Synthetic pre-consumption failure"));
      } else {
        await release(original);
      }
      rotateAgentEventLifecycleGeneration();
      const replay = await direct();
      if (outcome === "transient") {
        expectNoReconciliation(replay);
        expect(await replay.recorder!.persistApproved()).toMatchObject({ appended: true });
        await complete(replay);
      } else {
        expect(completion(replay)).toMatchObject({
          reason: outcome === "stopped" ? "cancelled" : outcome,
        });
      }
      await release(replay);
      const before = await loadTranscriptEvents(scope());
      const duplicate = await direct();
      expect(completion(duplicate)).toMatchObject({
        reason: outcome === "stopped" ? "cancelled" : "completed",
      });
      expect(await loadTranscriptEvents(scope())).toEqual(before);
      await release(duplicate);
    },
  );

  it.each([false, true])(
    "reconciles prior private input but admits a fresh deliverable continuation (private=%s)",
    async (privateCompletion) => {
      const boundRequest = { ...request, expectedExistingSessionId: sessionId };
      const original = await prepare({
        privateCompletion: privateCompletion ? true : undefined,
        request: boundRequest,
      });
      await original.recorder!.persistApproved();
      await complete(original);
      await release(original);
      rotateAgentEventLifecycleGeneration();
      const retryRunId = buildRequesterSettleWakeIdentity({
        requesterSessionKey: sessionKey,
        requesterAgentId: "main",
        batchRunIds: ["child"],
        rearmGeneration: 1,
        hasPrivateCompletion: privateCompletion,
        retainedWake: { status: "pending", attemptCount: 1, nextAttemptAt: 30_000 },
      }).runId;
      expect(retryRunId).toBe(privateCompletion ? runId : `${runId}:retry-1`);
      const retryMessage = privateCompletion
        ? message
        : `${message}. Continue from the current transcript.`;
      const retry = await prepare({
        privateCompletion: privateCompletion ? true : undefined,
        runId: retryRunId,
        request: { ...boundRequest, idempotencyKey: retryRunId, message: retryMessage },
        message: retryMessage,
        effectiveTranscriptInputText: retryMessage,
      });
      if (privateCompletion) {
        await expectAcknowledgement(retry, completedPayload);
      } else {
        expectNoReconciliation(retry);
        expect(await retry.recorder!.persistApproved()).toMatchObject({ appended: true });
        await complete(retry);
      }
      await release(retry);
      await expectUserInputs(scope(), privateCompletion ? 1 : 2);
      expect(reads.command).not.toHaveBeenCalled();
    },
  );

  it("reconciles one completed yielded input after two newer finished turns without reopening it", async () => {
    const original = await prepare();
    const persisted = await original.recorder!.persistApproved();
    const manager = await SessionManager.openAsync(scope(), fixture.sessionsDir());
    await manager.appendMessageAsync(assistant("toolUse"));
    await manager.appendCustomMessageEntryAsync("openclaw.sessions_yield", "", false, { runId });
    const entry = register("settle-native-instance");
    const { emitFinal, execute } = dispatch(original, entry);
    await execute();
    expect(emitFinal).toHaveBeenCalledWith(
      [true, expect.objectContaining({ status: "ok", inputProcessingCompleted: true }), undefined],
      { runId },
    );
    const completed = completion(original);
    await release(original);
    for (const key of ["newer-one:user", "newer-two:user"]) {
      await appendNewerTurn(manager, key, "New user request");
    }
    const before = await loadTranscriptEvents(scope());
    expect(
      await manager.appendMessageWithTranscriptAnchorAsync(
        original.recorder!.getPendingInputMessage!()!,
      ),
    ).toMatchObject({ entryId: persisted?.messageId, appended: false });
    expect(completed).toMatchObject({ reason: "completed", status: "ok" });
    await expectCompletedReplay(before, prepare, 2);
    expect(reads.command).toHaveBeenCalledOnce();
  });

  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])(
    "durably cancels settlement (private=%s, consumed=%s) without acknowledging success",
    async (privateCompletion, consumed) => {
      const controller = new AbortController();
      const original = await prepare({
        abortSignal: controller.signal,
        privateCompletion: privateCompletion ? true : undefined,
        request: { ...request, expectedExistingSessionId: sessionId },
      });
      if (consumed) {
        await original.recorder!.persistApproved();
      }
      controller.abort();
      await original.recorder!.waitForPendingInputSettlement!();
      expect(completion(original)).toMatchObject({ reason: "cancelled", status: "error" });
      await release(original, "cancelled");
      rotateAgentEventLifecycleGeneration();
      const replay = await prepare();
      expect(completion(replay)).toMatchObject({ reason: "cancelled" });
      await expectAcknowledgement(replay, {
        status: "error",
        summary: "cancelled",
        stopReason: "rpc",
      });
      expect(reads.command).not.toHaveBeenCalled();
      await release(replay, "cancelled");
    },
  );

  it.each([false, true])("reopens interrupted completion input (direct=%s)", async (direct) => {
    const prepareCompletion = (overrides: Partial<TurnParams> = {}) =>
      prepare({
        ...(direct
          ? {
              settleWakeReplay: undefined,
              subagentCompletions: [{ runId: "child", sessionKey: sourceSessionKey }],
            }
          : {}),
        ...overrides,
      });
    const controller = new AbortController();
    const original = await prepareCompletion({ abortSignal: controller.signal });
    await original.recorder!.persistApproved();
    controller.abort(createAgentRunRestartAbortError());
    await original.recorder!.waitForPendingInputSettlement!();
    expect(completion(original)).toMatchObject({ reason: "cancelled", stopReason: "restart" });
    await release(original, "interrupted");
    rotateAgentEventLifecycleGeneration();
    const replay = await prepareCompletion();
    expectNoReconciliation(replay);
    await replay.recorder!.persistApproved();
    await expectUserInputs(scope(), 1);
    await complete(replay);
    await release(replay);
    await expectCompletedReplay(await loadTranscriptEvents(scope()), prepareCompletion);
  });

  it("cannot publish a cancellation after losing completion authority", async () => {
    let current = true;
    const controller = new AbortController();
    const original = await prepare({
      abortSignal: controller.signal,
      assertCompletionCurrent: () => {
        if (!current) {
          throw new Error("completion authority revoked");
        }
      },
    });
    await original.recorder!.persistApproved();
    const before = await loadTranscriptEvents(scope());
    current = false;
    controller.abort();
    await expect(original.recorder!.waitForPendingInputSettlement!()).rejects.toThrow(
      "completion authority revoked",
    );
    expect(logGateway.warn).toHaveBeenCalledExactlyOnceWith(
      expect.stringContaining("completion authority revoked"),
    );
    expect(completion(original)).toBeUndefined();
    await expect(complete(original)).rejects.toThrow("completion authority revoked");
    expect(await loadTranscriptEvents(scope())).toEqual(before);
    await expect(release(original)).rejects.toThrow("completion authority revoked");
  });
  it.each([false, true])(
    "retains timeout input until its producer settles (classified=%s)",
    async (classified) => {
      const entry = register("settle-timeout-instance");
      const controller = testRpcSourceController(entry);
      const original = await prepare({
        abortSignal: controller.signal,
        getAbortStopReason: () => "timeout",
      });
      const { cleanupAbortController, emitFinal, execute } = dispatch(original, entry);
      await original.recorder!.persistApproved();
      const producerEntered = createDeferred();
      const finishProducer = createDeferred();
      reads.command.mockImplementationOnce(async () => {
        producerEntered.resolve();
        await finishProducer.promise;
        return {
          payloads: [],
          meta: {
            aborted: true,
            ...(classified ? { timeoutPhase: "provider", providerStarted: true } : {}),
          },
        };
      });
      const execution = withSessionTurn(
        { sessionKey, sessionId, target: entry.input.target, controllerInput: entry.input },
        execute,
      );
      try {
        await awaitGateBeforeSettlement(
          producerEntered.promise,
          execution,
          "Timeout continuation did not enter its producer",
        );
        controller.abort(new DOMException("Synthetic producer deadline", "TimeoutError"));
        await original.recorder!.waitForPendingInputSettlement!();
        expect(completion(original)).toBeUndefined();
        expect(cleanupAbortController).not.toHaveBeenCalled();
        expect(emitFinal).not.toHaveBeenCalled();
        finishProducer.resolve();
        await execution;
        await original.recorder!.waitForPendingInputSettlement!();
        expect(completion(original)).toMatchObject({
          status: "timeout",
          reason: classified ? "hard_timeout" : "timed_out",
        });
        expect(cleanupAbortController).toHaveBeenCalledOnce();
      } finally {
        finishProducer.resolve();
        await execution;
        await release(original);
      }
      rotateAgentEventLifecycleGeneration();
      const replay = await prepare();
      // Timeouts remain nonfinal; they must not become a successful duplicate acknowledgement.
      expectNoReconciliation(replay);
      await release(replay);
    },
  );

  it("preserves live peer-delivery success and duplicate reconciliation", async () => {
    const delivery: Parameters<typeof withSessionSendDelivery>[0]["delivery"] = {
      version: 1,
      runId,
      source: { agentId: "main", sessionId: "peer-source", sessionKey: sourceSessionKey },
      target: { agentId: "main", sessionId, sessionKey },
      sandboxed: false,
      message: "Peer result",
    };
    const preparePeer = () =>
      withSessionSendDelivery({ delivery }, () =>
        prepare({
          settleWakeReplay: undefined,
          inputProvenance: { kind: "inter_session", sourceSessionKey, sourceTool: "sessions_send" },
        }),
      );
    const original = await preparePeer();
    await original.recorder!.persistApproved();
    expect(
      original.recorder!.getPendingInputMessage!()?.["__openclaw"]?.sessionSendDelivery,
    ).toBeUndefined();
    await complete(original);
    await release(original);
    const before = await loadTranscriptEvents(scope());
    await expectCompletedReplay(before, preparePeer);
    expect(reads.command).not.toHaveBeenCalled();
  });
});

it("keeps the committed child target and later owner metadata through input persistence", async () => {
  const sessionKey = "agent:main:subagent:fresh-child";
  const sessionId = "fresh-child-session";
  const sessionEntry = { sessionId, updatedAt: 1, label: "Created child" };
  const target = { agentId: "main", sessionKey, sessionId, storePath: fixture.storePath() };
  await upsertSessionEntryCore(target, sessionEntry);
  await upsertSessionEntryCore(target, { ...sessionEntry, updatedAt: 2, label: "Renamed child" });
  const reroutedTarget = {
    ...target,
    sessionId: "unrelated-session",
    storePath: path.resolve(fixture.sessionsDir(), "../../../rerouted/sessions.json"),
  };
  await upsertSessionEntryCore(reroutedTarget, {
    sessionId: reroutedTarget.sessionId,
    updatedAt: 1,
  });
  const params = makeTurnParams(target, "Child task", "fresh-child-run", {
    cfg: { session: { store: reroutedTarget.storePath } },
    sessionEntry,
    freshChildStorePath: target.storePath,
  });
  await withTurn(params, async (recorder) => {
    expect(recorder.getPendingInputMessage?.()).toMatchObject({ content: "Child task" });
    expect(await loadTranscriptEvents(target)).toEqual([]);
    expect(await recorder.persistApproved()).toMatchObject({ appended: true });
    expect(await recorder.persistApproved()).toMatchObject({ appended: true });
    const messages = (await loadTranscriptEvents(target)).filter(
      (event) => isIndexedSessionEntry(event) && event.type === "message",
    );
    expect(messages).toMatchObject([{ message: { role: "user", content: "Child task" } }]);
    expect(loadSessionEntry(target)).toMatchObject({ sessionId, label: "Renamed child" });
    expect(await loadTranscriptEvents(reroutedTarget)).toEqual([]);
  });
});

it("persists subagent completion handoff prompts as hidden inter-session turns", async () => {
  const sessionKey = "agent:main:completion-handoff";
  const sessionId = "completion-handoff-session";
  const target = { agentId: "main", sessionKey, sessionId, storePath: fixture.storePath() };
  await upsertSessionEntryCore(target, { sessionId, updatedAt: 1 });
  const provenance = {
    kind: "inter_session" as const,
    sourceSessionKey: "agent:main:subagent:child",
    sourceTool: "subagent_announce",
  };
  const message = "Continue the OpenClaw runtime event.";
  const params = makeTurnParams(target, message, "announce:completion-handoff", {
    inputProvenance: provenance,
    request: {
      internalEvents: [
        {
          type: "task_completion",
          source: "subagent",
          childSessionKey: provenance.sourceSessionKey,
          childSessionId: "child-session-id",
          announceType: "completion",
          taskLabel: "child task",
          status: "ok",
          statusLabel: "completed",
          result: "child result",
          replyInstruction: "Deliver the child result.",
        },
      ],
    },
  });
  // The completion's runtime context is saved after this turn; replay needs the turn itself.
  await withTurn(params, async (recorder) => {
    expect(await recorder.persistApproved()).toMatchObject({ appended: true });
  });
  const messages = (await loadTranscriptEvents(target)).filter(
    (event) => isIndexedSessionEntry(event) && event.type === "message",
  );
  expect(messages).toMatchObject([
    { message: { role: "user", display: false, content: message, provenance } },
  ]);
});

it.each([
  { originalName: "Original requester", restored: false },
  { originalName: null, restored: false },
  { originalName: "Original requester", restored: true },
])(
  "retains accepted sender presentation (name=$originalName, restored=$restored)",
  async ({ originalName, restored }) => {
    const sessionKey = "agent:main:private-sender";
    const sessionId = "private-sender-session";
    const runId = "announce:private-sender";
    const target = { agentId: "main", sessionKey, sessionId, storePath: fixture.storePath() };
    await upsertSessionEntryCore(target, { sessionId, updatedAt: 1 });
    const profileOptions = {
      path: path.resolve(fixture.sessionsDir(), "../../../state/openclaw.sqlite"),
    };
    const profile = await ensureCanonicalUserProfileForEmail(
      "private-sender@example.test",
      profileOptions,
    );
    const rename = (name: string | null) =>
      setCanonicalUserProfileDisplayName(profile.id, name, profileOptions);
    const { profile: original } = await rename(originalName);
    const clientFor = (displayName: string | null, profileId = profile.id, resumed = false) =>
      createSyntheticPluginRuntimeClient({
        operatorRunAuthority: resumed
          ? createAdmittedRunOperatorAuthority({ profileId, scopes: [], assertCurrent() {} })
          : undefined,
        agentToolCaller: resumed
          ? undefined
          : {
              agentId: "main",
              sessionKey,
              requesterOrigin: {
                sessionKey,
                operatorProfileId: profileId,
                messageProvider: "webchat",
                chatType: "direct",
                senderId: profileId,
              },
            },
        authenticatedUserProfile: resumed
          ? undefined
          : {
              profileId,
              displayName,
              avatarRevision: "0",
              hasAvatar: false,
              updatedAt: original.updatedAt,
            },
      });
    const params = makeTurnParams(target, "Retained private result", runId, {
      privateCompletion: true,
      request: {
        expectedExistingSessionId: sessionId,
        deliver: false,
      },
      inputProvenance: {
        kind: "inter_session",
        sourceTool: "subagent_announce",
        sourceSessionKey: "agent:main:subagent:sender-child",
      },
      client: clientFor(original.displayName),
    });
    await withTurn(params, async (recorder) => {
      const input = expectDefined(recorder.getPendingInputMessage?.(), "accepted input");
      expect(input["__openclaw"]).toMatchObject({ senderId: profile.id, senderIsOwner: false });
      if (originalName === null) {
        expect(input["__openclaw"]).not.toHaveProperty("senderName");
      } else {
        expect(input["__openclaw"]).toHaveProperty("senderName", originalName);
      }
      const { profile: renamed } = await rename("Renamed requester");
      const retryParams = {
        ...params,
        client: clientFor(renamed.displayName, profile.id, restored),
      };
      expect(recorder.getPendingInputMessage?.()).toEqual(input);
      const retained = await pendingInputs.listSessionPendingInputs(target);
      expect(retained.items).toMatchObject([{ state: "queued", message: input }]);
      const prepareAndRelease = (candidate: TurnParams) => withTurn(candidate, async () => {});
      // A renamed connection still matches the accepted input, but cannot take its live custody.
      await expect(prepareAndRelease(retryParams)).rejects.toThrow("already admitted");
      for (const mismatch of [
        { message: "Changed result", effectiveTranscriptInputText: "Changed result" },
        { client: clientFor(original.displayName, "different-profile", restored) },
      ]) {
        await expect(prepareAndRelease({ ...retryParams, ...mismatch })).rejects.toThrow(
          "conflicts with the accepted input",
        );
      }
      const readSubmitted = pendingInputs.readSessionSubmittedInput;
      let current = true;
      using _ = vi
        .spyOn(pendingInputs, "readSessionSubmittedInput")
        .mockImplementationOnce(async (...args) => {
          const submitted = await readSubmitted(...args);
          current = false;
          return submitted;
        });
      await expect(
        prepareAndRelease({
          ...retryParams,
          assertCurrent: () => {
            if (!current) {
              throw new Error("Private source revoked");
            }
          },
        }),
      ).rejects.toThrow("Private source revoked");
      expect(await pendingInputs.listSessionPendingInputs(target)).toEqual(retained);
      expect(await loadTranscriptEvents(target)).toEqual([]);
    });
  },
);
