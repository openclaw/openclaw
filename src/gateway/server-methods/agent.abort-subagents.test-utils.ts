import { expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import {
  getSubagentRunByChildSessionKey,
  registerSubagentRun,
  resetSubagentRegistryForTests,
} from "../../agents/subagents/registry/subagent-registry.test-helpers.js";
import { releaseSwarmRun } from "../../agents/subagents/swarm/swarm-scheduler.js";
import {
  enqueueSwarmRun,
  observeSwarmSchedulerWork,
} from "../../agents/subagents/swarm/swarm-scheduler.lifecycle.test-support.js";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { replaceSessionEntry } from "../../config/sessions/session-accessor.js";
import { createReplyOperation } from "../../sessions/session-controller.js";
import { rpcSourceTesting } from "../../sessions/session-lifecycle-admission.test-support.js";
import {
  getAgentTestMocks,
  operatorWriteCliClient,
  makeContext,
  waitForAssertion,
  expectRecordFields,
  mockCallArg,
  invokeAgent,
  prime,
} from "./agent.test-harness.js";
import {
  handleChatAbortRequest,
  handleChatAbortRequestWithLifecycle,
} from "./chat-abort-handler.js";
import { handleChatAbortRpc } from "./chat-abort-rpc.js";

const mocks = getAgentTestMocks();

export function registerAgentAbortSubagentTests() {
  it.each([
    { name: "announcing", expectsCompletionMessage: true, collect: false },
    { name: "nonannouncing", expectsCompletionMessage: false, collect: false },
    { name: "unspecified completion", expectsCompletionMessage: undefined, collect: false },
    { name: "collector", expectsCompletionMessage: false, collect: true },
    {
      name: "collector partial persistence error",
      expectsCompletionMessage: false,
      collect: true,
      releaseOnParent: true,
      partialFailure: true,
    },
    {
      name: "collector session cascade partial persistence error",
      expectsCompletionMessage: false,
      collect: true,
      releaseOnParent: true,
      partialFailure: true,
      cascade: true,
    },
    {
      name: "collector parent signal",
      expectsCompletionMessage: false,
      collect: true,
      releaseOnParent: true,
    },
  ])(
    "chat.abort by runId kills only registered children of its non-admin owner: $name",
    async ({ expectsCompletionMessage, collect, releaseOnParent, partialFailure, cascade }) => {
      prime();
      const schedulerWork = observeSwarmSchedulerWork();
      const registryResult = createDeferred<{ status: "timeout" }>();
      mocks.registryCallGateway.mockReturnValue(registryResult.promise);
      const agentResult = createDeferred<{
        payloads: Array<{ text: string }>;
        meta: { durationMs: number };
      }>();
      let parentSettlement: Promise<unknown> | undefined;
      let abort: Promise<void> | undefined;
      const abortObserved = createDeferred();
      let capturedSignal: AbortSignal | undefined;
      mocks.agentCommand.mockImplementationOnce((opts: { abortSignal?: AbortSignal }) => {
        capturedSignal = opts.abortSignal;
        capturedSignal?.addEventListener("abort", () => abortObserved.resolve(), { once: true });
        return agentResult.promise;
      });

      const context = makeContext();
      const client = {
        ...operatorWriteCliClient(["operator.read", "operator.write"]),
        connId: "owner-conn",
      };
      const runId = "idem-abort-owned-subagents";
      const ownedChildSessionKey = "agent:main:subagent:owned-by-aborted-turn";
      const queuedChildSessionKey = "agent:main:subagent:queued-by-aborted-turn";
      const unrelatedChildSessionKey = "agent:main:subagent:owned-by-other-turn";
      let childOperation: ReturnType<typeof createReplyOperation> | undefined;
      try {
        await invokeAgent(
          {
            message: "hi",
            agentId: "main",
            sessionKey: "agent:main:main",
            idempotencyKey: runId,
          },
          { context, reqId: runId, client },
        );
        const parentSource = rpcSourceTesting.get(runId);
        expect(parentSource).toBeDefined();
        parentSettlement = Promise.all([
          parentSource?.input.settlement.promise,
          parentSource?.input.claim?.operation?.ownerSettlement,
        ]);
        for (const [childSessionKey, requesterTurnRunId, queued, sessionId] of [
          [ownedChildSessionKey, runId, false, "active-collector-session"],
          ...(collect
            ? [[queuedChildSessionKey, runId, true, "queued-collector-session"] as const]
            : []),
          [unrelatedChildSessionKey, "other-parent-turn", false, "unrelated-child-session"],
        ] as const) {
          await registerSubagentRun({
            runId: childSessionKey,
            childSessionKey,
            childAgentId: "main",
            sessionEntry: { sessionId },
            controllerSessionKey:
              cascade && requesterTurnRunId !== runId ? "agent:main:other" : "agent:main:main",
            requesterSessionKey: "agent:main:main",
            requesterDisplayKey: "main",
            requesterAgentId: "main",
            requesterTurnRunId,
            task: requesterTurnRunId,
            cleanup: "keep",
            expectsCompletionMessage,
            collect,
            queued,
          });
        }

        const queuedDispatch = vi.fn(async () => {});
        const unselectedDispatch = vi.fn(async () => {});
        if (collect) {
          const sessionId = "active-collector-session";
          await replaceSessionEntry(
            {
              storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
              sessionKey: ownedChildSessionKey,
            },
            { sessionId, updatedAt: Date.now() },
          );
          childOperation = createReplyOperation({
            sessionKey: ownedChildSessionKey,
            sessionId,
            resetTriggered: false,
          });
          childOperation.attachBackend({
            kind: "embedded",
            runId: ownedChildSessionKey,
            isStreaming: () => true,
            cancel: () => {
              if (!releaseOnParent) {
                expect(releaseSwarmRun(ownedChildSessionKey)).toBe(true);
              }
              // A cooperative producer settles after accepting cancellation.
              void Promise.resolve().then(() => childOperation?.complete());
            },
          });
          if (releaseOnParent) {
            capturedSignal?.addEventListener(
              "abort",
              () => {
                expect(releaseSwarmRun(ownedChildSessionKey)).toBe(true);
              },
              { once: true },
            );
          }
          enqueueSwarmRun({
            groupId: "abort-owned-collectors",
            runId: queuedChildSessionKey,
            maxConcurrent: 1,
            activeRunIds: [ownedChildSessionKey],
            start: queuedDispatch,
            onStartFailure: () => true,
          });
          enqueueSwarmRun({
            groupId: "abort-owned-collectors",
            runId: unrelatedChildSessionKey,
            maxConcurrent: 1,
            activeRunIds: [],
            start: unselectedDispatch,
            onStartFailure: () => true,
          });
        }
        const foreignRespond = vi.fn();
        await handleChatAbortRequest({
          params: { sessionKey: "agent:main:main", runId },
          respond: foreignRespond as never,
          context,
          req: { type: "req", id: "foreign-abort-req", method: "chat.abort" },
          client: { ...client, connId: "foreign-conn" },
          isWebchatConnect: () => false,
        });
        expect(mockCallArg(foreignRespond)).toBe(false);
        expect(capturedSignal?.aborted).toBe(false);
        expect(
          (await getSubagentRunByChildSessionKey(ownedChildSessionKey))?.execution.status,
        ).toBe("running");
        if (collect) {
          expect(
            (await getSubagentRunByChildSessionKey(queuedChildSessionKey))?.execution.status,
          ).toBe("queued");
          expect(queuedDispatch).not.toHaveBeenCalled();
        }
        const abortRespond = vi.fn();
        const partialPersistenceError = new Error("partial persistence failed");
        if (partialFailure) {
          context.chatRunState.getOrCreate(runId).buffer = "partial";
          mocks.loadSessionEntry.mockImplementationOnce(() => {
            throw partialPersistenceError;
          });
        }
        abort = handleChatAbortRequestWithLifecycle(
          {
            params: { sessionKey: "agent:main:main", ...(cascade ? {} : { runId }) },
            respond: abortRespond as never,
            context,
            req: { type: "req", id: "abort-req", method: "chat.abort" },
            client,
            isWebchatConnect: () => false,
          },
          cascade ? { cascadeDescendants: true } : {},
        );

        await Promise.race([abortObserved.promise, abort]);
        expect(capturedSignal?.aborted).toBe(true);
        expect(rpcSourceTesting.get(runId)).toBe(parentSource);
        expect(abortRespond).not.toHaveBeenCalled();
        agentResult.resolve({ payloads: [], meta: { durationMs: 1 } });

        if (partialFailure) {
          await expect(abort).rejects.toBe(partialPersistenceError);
          await expect(abort).rejects.toThrow("partial persistence failed");
        } else {
          await abort;
          expect(mockCallArg(abortRespond)).toBe(true);
          expectRecordFields(mockCallArg(abortRespond, 0, 1), { aborted: true, runIds: [runId] });
        }
        expect(capturedSignal?.aborted).toBe(true);
        expect(await getSubagentRunByChildSessionKey(ownedChildSessionKey)).toMatchObject({
          endedReason: "subagent-killed",
          killReconciliation: { suppressTaskDelivery: true },
        });
        expect(
          (await getSubagentRunByChildSessionKey(unrelatedChildSessionKey))?.execution.endedAt,
        ).toBeUndefined();
        if (collect) {
          expect(await getSubagentRunByChildSessionKey(queuedChildSessionKey)).toMatchObject({
            execution: { status: "terminal" },
            endedReason: "subagent-killed",
          });
          expect(childOperation?.abortSignal.aborted).toBe(true);
          await Promise.resolve();
          expect(queuedDispatch).not.toHaveBeenCalled();
          await waitForAssertion(() => expect(unselectedDispatch).toHaveBeenCalledOnce());
        }
      } finally {
        const parentSource = rpcSourceTesting.get(runId);
        const remaining = Promise.all([
          parentSource?.input.settlement.promise,
          parentSource?.input.claim?.operation?.ownerSettlement,
        ]);
        agentResult.resolve({ payloads: [], meta: { durationMs: 1 } });
        registryResult.resolve({ status: "timeout" });
        childOperation?.complete();
        try {
          await Promise.allSettled([abort]);
          await Promise.all([parentSettlement, remaining, childOperation?.ownerSettlement]);
          expect(rpcSourceTesting.has(runId)).toBe(false);
          await registryResult.promise;
        } finally {
          await schedulerWork.close();
          await resetSubagentRegistryForTests();
        }
      }
    },
  );

  it.each(["session", "exact run"] as const)(
    "a %s chat.abort stops every live descendant of the stopped turn",
    async (scope) => {
      prime();
      const registryResult = createDeferred<{ status: "timeout" }>();
      mocks.registryCallGateway.mockReturnValue(registryResult.promise);
      const agentResult = createDeferred<{ payloads: []; meta: { durationMs: number } }>();
      const parentAborted = createDeferred();
      mocks.agentCommand.mockImplementationOnce((opts: { abortSignal?: AbortSignal }) => {
        opts.abortSignal?.addEventListener("abort", () => parentAborted.resolve(), { once: true });
        return agentResult.promise;
      });
      const context = makeContext();
      const client = {
        ...operatorWriteCliClient(["operator.read", "operator.write"]),
        connId: "owner-conn",
      };
      const runId = `idem-${scope.replace(" ", "-")}-descendants`;
      const child = "agent:main:subagent:stopped-turn-child";
      const grandchild = "agent:main:subagent:stopped-turn-grandchild";
      const streams: Array<{
        key: string;
        operation: ReturnType<typeof createReplyOperation>;
        cancel: ReturnType<typeof vi.fn>;
      }> = [];
      let abort: Promise<void> | undefined;
      try {
        await invokeAgent(
          { message: "hi", agentId: "main", sessionKey: "agent:main:main", idempotencyKey: runId },
          { context, reqId: runId, client },
        );
        for (const [childSessionKey, requesterSessionKey, requesterTurnRunId] of [
          [child, "agent:main:main", runId],
          [grandchild, child, child],
        ] as const) {
          const sessionId = `${childSessionKey.split(":").at(-1)}-session`;
          await registerSubagentRun({
            runId: childSessionKey,
            childSessionKey,
            childAgentId: "main",
            sessionEntry: { sessionId },
            controllerSessionKey: requesterSessionKey,
            requesterSessionKey,
            requesterDisplayKey: requesterSessionKey,
            requesterAgentId: "main",
            requesterTurnRunId,
            task: "hold",
            cleanup: "keep",
            expectsCompletionMessage: true,
          });
          await replaceSessionEntry(
            {
              storePath: resolveSessionStorePathCore(undefined, { agentId: "main" }),
              sessionKey: childSessionKey,
            },
            { sessionId, updatedAt: Date.now() },
          );
          // A live provider stream: it is released only through its backend cancel.
          const operation = createReplyOperation({
            sessionKey: childSessionKey,
            sessionId,
            resetTriggered: false,
          });
          const cancel = vi.fn(() => {
            void Promise.resolve().then(() => operation.complete());
          });
          operation.attachBackend({
            kind: "embedded",
            runId: childSessionKey,
            isStreaming: () => true,
            cancel,
          });
          streams.push({ key: childSessionKey, operation, cancel });
        }

        const respond = vi.fn();
        // The registered chat.abort handler, as every Gateway client calls it.
        abort = handleChatAbortRpc({
          params: { sessionKey: "agent:main:main", ...(scope === "exact run" ? { runId } : {}) },
          respond: respond as never,
          context,
          req: { type: "req", id: `abort-${scope}`, method: "chat.abort" },
          client,
          isWebchatConnect: () => false,
        });
        await Promise.race([parentAborted.promise, abort]);
        agentResult.resolve({ payloads: [], meta: { durationMs: 1 } });
        await abort;

        expect(mockCallArg(respond)).toBe(true);
        expectRecordFields(mockCallArg(respond, 0, 1), { aborted: true });
        for (const { key, cancel } of streams) {
          expect(cancel, key).toHaveBeenCalled();
          const run = await getSubagentRunByChildSessionKey(key);
          expect(run?.execution.status, key).not.toBe("running");
          expect(run?.endedReason, key).toBe("subagent-killed");
        }
      } finally {
        agentResult.resolve({ payloads: [], meta: { durationMs: 1 } });
        registryResult.resolve({ status: "timeout" });
        for (const { operation } of streams) {
          operation.complete();
        }
        try {
          await Promise.allSettled([abort, ...streams.map((s) => s.operation.ownerSettlement)]);
        } finally {
          await resetSubagentRegistryForTests();
        }
      }
    },
  );

  it("starts the next abort fixture without previously registered child runs", async () => {
    expect(
      await getSubagentRunByChildSessionKey("agent:main:subagent:owned-by-other-turn"),
    ).toBeNull();
  });
}
