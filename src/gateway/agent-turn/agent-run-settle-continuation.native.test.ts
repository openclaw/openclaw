import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../../test/helpers/promise.js";
import { buildAgentRunTerminalOutcome } from "../../agents/agent-run-terminal-outcome.js";
import { createAgentRunRestartAbortError } from "../../agents/run-termination.js";
import { SessionManager } from "../../agents/sessions/session-manager.js";
import { makeAgentAssistantMessage } from "../../agents/test-helpers/agent-message-fixtures.js";
import {
  loadSessionEntry,
  loadTranscriptEvents,
  upsertSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { isIndexedSessionEntry } from "../../config/sessions/session-entry-codec.js";
import { useTempSessionsFixture } from "../../config/sessions/test-helpers.js";
import { rotateAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import { withSessionTurn } from "../../sessions/session-controller.admission.js";
import { rpcSourceTesting } from "../../sessions/session-lifecycle-admission.test-support.js";
import type { PersistedUserTurnMessage } from "../../sessions/user-turn-input.types.js";
import { completeUserTurnProcessing } from "../../sessions/user-turn-transcript-processing.js";
import { withSessionSendDelivery } from "../session-send-delivery.js";
import { dispatchAgentRunFromGateway } from "./agent-run-dispatch.js";
import { createAgentTurnTestContext } from "./agent-run-dispatch.test-support.js";
import {
  prepareAgentRunUserTurn,
  reconcileAgentRunUserTurnCompletion as reconcileCompletion,
  releasePreparedAgentRunUserTurn as release,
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
  },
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

describe("peer message processing survives later user turns", () => {
  const sessionKey = "agent:main:settle-continuation";
  const sessionId = "settle-continuation-session";
  const sourceSessionKey = "agent:main:peer";
  const runId = "peer-message-run";
  const message = "Peer result";
  const request = { message, idempotencyKey: runId, deliver: false };
  const scope = () => ({ agentId: "main", sessionKey, sessionId, storePath: fixture.storePath() });
  const preparationContext = createAgentTurnTestContext();
  const delivery = (): Parameters<typeof withSessionSendDelivery>[0]["delivery"] => ({
    version: 1,
    runId,
    source: { agentId: "main", sessionId: "peer-source", sessionKey: sourceSessionKey },
    target: { agentId: "main", sessionId, sessionKey },
    sandboxed: false,
    message,
  });
  const prepare = (overrides: Partial<Parameters<typeof prepareAgentRunUserTurn>[0]> = {}) =>
    withSessionSendDelivery({ delivery: delivery() }, () =>
      prepareAgentRunUserTurn(
        makeTurnParams(scope(), message, runId, {
          assertCompletionCurrent: () => {},
          getAbortStopReason: () => "rpc",
          sessionEntry: loadSessionEntry(scope()) ?? undefined,
          request,
          inputProvenance: { kind: "inter_session", sourceSessionKey, sourceTool: "sessions_send" },
          context: preparationContext,
          ...overrides,
        }),
      ),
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
    count = 1,
  ) => {
    rotateAgentEventLifecycleGeneration();
    for (let duplicate = 0; duplicate < count; duplicate++) {
      const replay = await prepare();
      expect(completion(replay)).toMatchObject({ reason: "completed", status: "ok" });
      await expectAcknowledgement(replay, completedPayload);
      expect(await loadTranscriptEvents(scope())).toEqual(before);
      await release(replay);
    }
    expect(await loadTranscriptEvents(scope())).toEqual(before);
  };
  beforeEach(async () => {
    reads.command.mockReset().mockResolvedValue({ payloads: [], meta: { yielded: true } });
    const entry = { sessionId, updatedAt: 1 };
    await upsertSessionEntryCore(scope(), entry);
  });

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
    await expectCompletedReplay(before, 2);
    expect(reads.command).toHaveBeenCalledOnce();
  });

  it("reopens the same consumed input after the shutdown owner interrupts it", async () => {
    const controller = new AbortController();
    const original = await prepare({ abortSignal: controller.signal });
    await original.recorder!.persistApproved();
    controller.abort(createAgentRunRestartAbortError());
    await original.recorder!.waitForPendingInputSettlement!();
    await release(original, "interrupted");
    rotateAgentEventLifecycleGeneration();
    const replay = await prepare();
    expectNoReconciliation(replay);
    await replay.recorder!.persistApproved();
    await expectUserInputs(scope(), 1);
    await complete(replay);
    await release(replay);
    await expectCompletedReplay(await loadTranscriptEvents(scope()));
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
      expectNoReconciliation(replay);
      await release(replay);
    },
  );

  it("preserves live peer-delivery success and duplicate reconciliation", async () => {
    const original = await prepare();
    await original.recorder!.persistApproved();
    expect(
      original.recorder!.getPendingInputMessage!()?.["__openclaw"]?.sessionSendDelivery,
    ).toBeUndefined();
    await complete(original);
    await release(original);
    const before = await loadTranscriptEvents(scope());
    await expectCompletedReplay(before);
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

it("persists a helper's own message as a hidden inter-session turn", async () => {
  const sessionKey = "agent:main:helper-message";
  const sessionId = "helper-message-session";
  const target = { agentId: "main", sessionKey, sessionId, storePath: fixture.storePath() };
  await upsertSessionEntryCore(target, { sessionId, updatedAt: 1 });
  const provenance = {
    kind: "inter_session" as const,
    sourceSessionKey: "agent:main:subagent:child",
    sourceTool: "sessions_send",
    sourceRole: "subagent" as const,
  };
  const message = "The first half is ready.";
  const params = makeTurnParams(target, message, "helper-message", {
    inputProvenance: provenance,
  });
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
