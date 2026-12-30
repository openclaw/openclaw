import { describe, expect, it, vi } from "vitest";
import { createDeferred } from "../../../test/helpers/promise.js";
import { registerAgentSessionLoopTestLifecycle } from "../../agents/sessions/agent-session-loop-correctness.test-support.js";
import type { dispatchInboundMessage } from "../../auto-reply/dispatch.js";
import type { InternalGetReplyOptions } from "../../auto-reply/reply/get-reply.types.js";
import {
  createQueueSettings,
  createQueueTestRun,
} from "../../auto-reply/reply/queue.test-helpers.js";
import { enqueueFollowupRun, reserveSteerCandidate } from "../../auto-reply/reply/queue/enqueue.js";
import {
  admitFollowupRunLifecycle,
  retireFollowupRunCancellation,
} from "../../auto-reply/reply/queue/lifecycle.js";
import { clearFollowupQueue } from "../../auto-reply/reply/queue/state.js";
import { patchSessionEntryCore } from "../../config/sessions/session-accessor.js";
import { listSessionPendingInputs } from "../../config/sessions/session-accessor.pending-inputs.js";
import { loadTranscriptEventsSync } from "../../config/sessions/session-accessor.sqlite-read.js";
import { readSessionPendingInputReceiptsInWorker as listSessionPendingInputReceipts } from "../../config/sessions/session-pending-input-receipts.js";
import * as workerAdmission from "../../infra/sqlite-worker-operation-admission.js";
import { captureSessionTarget } from "../../sessions/session-controller.lifecycle.js";
import {
  bindSessionControllerSource,
  claimSessionControllerInput,
  releaseSessionControllerClaim,
  updateSessionControllerSourcePolicy,
} from "../../sessions/session-controller.mailbox.js";
import {
  isRpcSourceQueued,
  requestRpcSourceCancellation,
  type RpcSourceRef,
} from "../../sessions/session-controller.rpc-sources.js";
import { rpcSourceTesting } from "../../sessions/session-lifecycle-admission.test-support.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { createChatAbortOps } from "../chat-abort-ops.js";
import { abortChatRunById, registerChatAbortController } from "../chat-abort.js";
import { dispatchInboundMessageMock, installGatewayTestHooks } from "../test-helpers.js";
import { handleChatAbortRequest } from "./chat-abort-handler.js";
import { readChatPendingInputs } from "./chat-pending-inputs.js";
import {
  setClientProfile,
  useBrowserFollowupFixture,
} from "./chat-send-pending-inputs.test-support.js";
import { sessionAbortHandlers } from "./sessions-abort.js";
import type { RespondFn } from "./types.js";

installGatewayTestHooks();
registerAgentSessionLoopTestLifecycle();
const createBrowserFollowupFixture = useBrowserFollowupFixture();

type FollowupFixture = Awaited<ReturnType<typeof createBrowserFollowupFixture>>;

async function startInput(
  storage: "durable" | "memory" = "durable",
  beforeSend?: (fixture: FollowupFixture) => void,
) {
  const fixture = await createBrowserFollowupFixture({ storage });
  const cleanup = async () => {
    clearFollowupQueue(fixture.scope.sessionKey, "reset");
    await fixture.cleanup();
  };
  try {
    beforeSend?.(fixture);
    await fixture.send();
    const recorder = await fixture.dispatchedRecorder;
    const runId = fixture.params.idempotencyKey;
    const active = rpcSourceTesting.get(runId);
    if (!active) {
      throw new Error("Expected the pending input's abort owner");
    }
    return {
      ...fixture,
      recorder,
      active,
      runId,
      [Symbol.asyncDispose]: cleanup,
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

function enqueueInput(fixture: FollowupFixture, source: RpcSourceRef) {
  const dispatch = dispatchInboundMessageMock.mock.calls.at(-1)?.[0] as
    | Parameters<typeof dispatchInboundMessage>[0]
    | undefined;
  const run = createQueueTestRun({ prompt: fixture.params.message });
  run.abortSignal = source.input.abortSignal;
  run.turnAdoptionLifecycle = dispatch?.replyOptions?.turnAdoptionLifecycle;
  bindSessionControllerSource(source.input, run);
  expect(run.turnAdoptionLifecycle).toBeDefined();
  expect(
    enqueueFollowupRun(
      fixture.scope.sessionKey,
      run,
      createQueueSettings({ mode: "followup" }),
      "none",
      async () => {},
      false,
    ),
  ).toBe(true);
  return run;
}

async function discardInput(
  fixture: FollowupFixture,
  respond = vi.fn<RespondFn>(),
  hasCurrentClientAuthority?: () => boolean,
) {
  const params = {
    sessionKey: fixture.scope.sessionKey,
    runId: fixture.params.idempotencyKey,
    discardPendingInput: true,
  };
  await handleChatAbortRequest({
    params,
    req: { type: "req", id: "discard-input", method: "chat.abort", params },
    client: fixture.client,
    context: fixture.context,
    respond,
    isWebchatConnect: () => true,
    hasCurrentClientAuthority,
  });
  return respond;
}

describe("queued chat input withdrawal", () => {
  it.each([
    { storage: "durable", method: "chat.abort" },
    { storage: "memory", method: "chat.abort" },
    { storage: "durable", method: "sessions.abort" },
  ] as const)(
    "$method retains the explicit user Stop fact with unconsumed input ($storage)",
    async ({ storage, method }) => {
      await using fixture = await startInput(storage);
      const { context, scope, active, runId } = fixture;
      active.input.abortSignal.addEventListener("abort", fixture.releaseDispatch, { once: true });
      const params = {
        ...(method === "chat.abort"
          ? { sessionKey: scope.sessionKey, runId }
          : { key: scope.sessionKey, clearQueued: true }),
        userInitiated: true,
      };
      const respond = vi.fn<RespondFn>();
      const handler =
        method === "chat.abort" ? handleChatAbortRequest : sessionAbortHandlers[method]!;
      await handler({
        params,
        req: { type: "req", id: "user-stop", method, params },
        client: fixture.client,
        context,
        respond,
        isWebchatConnect: () => true,
      });
      expect(respond.mock.calls[0]?.[0], JSON.stringify(respond.mock.calls[0]?.[2])).toBe(true);
      expect(respond.mock.calls[0]?.[1]).toMatchObject(
        method === "chat.abort" ? { aborted: true } : { status: "aborted" },
      );
      await fixture.finishDispatch();
      await fixture.recorder.waitForPendingInputSettlement?.();
      const page = await readChatPendingInputs(scope, { limit: 1, maxChars: 1000 });
      expect(page.items).toMatchObject([
        {
          state: "cancelled",
          endCause: "user-stop",
          message: { content: fixture.approvedContent },
        },
      ]);
      expect(fixture.readTranscript()).toEqual(fixture.activeTranscript);
    },
  );

  it("finishes admitted browser input but refuses the next start after session access changes", async () => {
    await using fixture = await createBrowserFollowupFixture({
      preserveContent: true,
      persistDuringDispatch: true,
    });
    const profile = ensureProfileForEmail("restored-custody@example.test");
    setClientProfile(fixture.client, profile);
    fixture.client.connect.scopes = ["operator.read", "operator.write"];
    const ack = await fixture.send(undefined, { expectedProfileId: profile.id });
    const recorder = await fixture.dispatchedRecorder;
    await patchSessionEntryCore(fixture.scope, () => ({ visibility: "draft" }));
    const refused = await fixture.send(
      undefined,
      { expectedProfileId: profile.id },
      { ...fixture.params, idempotencyKey: "browser-follow-up-after-revocation" },
    );
    expect(refused.mock.calls[0]).toMatchObject([
      false,
      undefined,
      { message: expect.stringContaining("session is draft for this connection") },
    ]);
    await fixture.finishDispatch();
    expect(ack).toHaveBeenCalledOnce();
    expect(ack.mock.calls[0]?.[1]).toMatchObject({ status: "started" });
    expect(recorder.getAdmissionReceipt()).toBeDefined();
    expect(await listSessionPendingInputs(fixture.scope)).toEqual({ items: [], total: 0 });
    expect(loadTranscriptEventsSync(fixture.scope)).toContainEqual(
      expect.objectContaining({
        message: expect.objectContaining({ content: fixture.params.message }),
      }),
    );
  });

  it.each([
    ["admitted", "timeout", "timeout", false],
    ["queued", "stop", "stop", false],
    ["queued", "restart", "restart", false],
    ["signal", undefined, "external_signal", false],
    ["consumed", "rpc", undefined, false],
    ["queued", "rpc", "rpc", true],
  ] as const)(
    "settles %s input (%s, %s, discard: %s) while preserving failed sends",
    async (target, stopReason, reason, discardPendingInput) => {
      await using fixture = await startInput();
      const { context, scope, active, recorder, runId } = fixture;
      if (target === "queued") {
        enqueueInput(fixture, active);
        const detached = createDeferred();
        vi.mocked(fixture.context.removeChatRun).mockImplementationOnce(() => {
          detached.resolve();
          return undefined;
        });
        fixture.releaseDispatch();
        await detached.promise;
        expect(rpcSourceTesting.get(runId)).toBe(active);
        expect(isRpcSourceQueued(active)).toBe(true);
      }
      if (target === "signal") {
        requestRpcSourceCancellation(
          active,
          new Error("Private cancellation payload must stay out of logs"),
        );
      } else {
        if (target === "consumed") {
          await recorder.persistApproved();
        }
        if (discardPendingInput) {
          expect(await discardInput(fixture)).toHaveBeenCalledWith(true, {
            ok: true,
            aborted: true,
            runIds: [runId],
          });
        } else {
          const params = {
            runId,
            stopReason,
            diagnosticReason: stopReason ?? "rpc",
          };
          const result = abortChatRunById(createChatAbortOps(context), params);
          expect(result.aborted).toBe(true);
        }
      }
      await fixture.finishDispatch();
      const disposition = "cancelled";
      const pendingState = stopReason === "restart" ? "queued" : disposition;
      const prefix = "chat pending input aborted:";
      const logs = vi
        .mocked(context.logGateway.info)
        .mock.calls.filter(([message]) => message.startsWith(prefix));
      const { sessionKey, sessionId } = scope;
      const details = { runId, sessionKey, sessionId, agentId: "main", disposition, reason };
      expect(logs).toEqual(reason ? [[`${prefix} ${reason} (${disposition})`, details]] : []);
      expect(await listSessionPendingInputs(scope)).toMatchObject(
        reason ? { items: [{ state: pendingState }], total: 1 } : { items: [], total: 0 },
      );
      if (reason) {
        const page = await readChatPendingInputs(scope, { limit: 1, maxChars: 1000 });
        expect(page.items).toHaveLength(1);
        expect(page.items[0]?.endCause).not.toBe("user-stop");
        if (pendingState === "queued") {
          expect(page.items[0]?.endCause).toBeUndefined();
        }
        if (discardPendingInput) {
          expect(page.items[0]?.message).toMatchObject({ display: false, content: [] });
          expect(JSON.stringify(page)).not.toContain(fixture.approvedContent);
        } else {
          expect(page.items[0]?.message).toMatchObject({ content: fixture.approvedContent });
        }
        expect(await listSessionPendingInputReceipts(scope, { runIds: [runId] })).toEqual([
          {
            runId,
            state: "pending",
            ...(pendingState === "cancelled" ? { cancelled: true } : {}),
          },
        ]);
        expect(loadTranscriptEventsSync(scope)).toEqual(fixture.activeTranscript);
      } else {
        expect(JSON.stringify(loadTranscriptEventsSync(scope))).toContain(fixture.approvedContent);
      }
    },
  );

  it.each(["claimed", "consumed", "queued-consumed"] as const)(
    "does not stop an input that cannot be removed ($0)",
    async (target) => {
      await using fixture = await startInput();
      const { recorder, runId, active, scope } = fixture;
      let claimed: Awaited<ReturnType<typeof claimSessionControllerInput>> | undefined;
      try {
        if (target === "queued-consumed") {
          enqueueInput(fixture, active);
        }
        if (target === "claimed") {
          fixture.activeRun?.complete();
          const run = createQueueTestRun({ prompt: fixture.params.message });
          bindSessionControllerSource(active.input, run);
          claimed = await claimSessionControllerInput(run);
        } else {
          await recorder.persistApproved();
        }
        const queuedBefore = isRpcSourceQueued(active);
        const pending = await listSessionPendingInputs(scope);
        const transcript = loadTranscriptEventsSync(scope);
        const respond = await discardInput(fixture);

        expect(respond).toHaveBeenCalledWith(true, { ok: true, aborted: false, runIds: [] });
        expect(active.input.abortSignal.aborted).toBe(false);
        expect(rpcSourceTesting.get(runId)).toBe(active);
        expect(isRpcSourceQueued(active)).toBe(queuedBefore);
        expect(await listSessionPendingInputs(scope)).toEqual(pending);
        expect(loadTranscriptEventsSync(scope)).toEqual(transcript);
      } finally {
        if (claimed) {
          releaseSessionControllerClaim(claimed);
        }
      }
    },
  );

  it.each(
    (["binding", "policy", "queue", "steer"] as const).flatMap((step) => [
      { step, removal: "accepted" as const },
      { step, removal: "refused" as const },
    ]),
  )("keeps a message whose $step meets a removal that is $removal", async ({ step, removal }) => {
    const settings = createQueueSettings({ mode: "followup", cap: 1, dropPolicy: "old" });
    const started = vi.fn(async () => {});
    const waiting = createQueueTestRun({ prompt: "Already waiting" });
    waiting.onQueueDisposition = vi.fn();
    await using fixture = await startInput("durable", ({ scope }) => {
      waiting.run = { ...waiting.run, ...scope };
      const { storePath } = scope;
      enqueueFollowupRun(scope.sessionKey, waiting, settings, "none", started, false, {
        storePath,
      });
    });
    const { active, runId, scope } = fixture;
    const { input } = active;
    expect(input.mailbox.items).toEqual([waiting]);
    const options = dispatchInboundMessageMock.mock.calls.at(-1)?.[0]?.replyOptions as
      | InternalGetReplyOptions
      | undefined;
    const run = createQueueTestRun({ prompt: fixture.params.message });
    run.abortSignal = input.abortSignal;
    run.turnAdoptionLifecycle = options?.turnAdoptionLifecycle;
    bindSessionControllerSource(input, run);
    const steps = {
      binding: () =>
        options!.onSessionPrepared!({
          sessionKey: scope.sessionKey,
          sessionId: scope.sessionId,
          storePath: scope.storePath,
        }),
      policy: () => updateSessionControllerSourcePolicy(input, settings),
      queue: () =>
        expect(enqueueFollowupRun(scope.sessionKey, run, settings, "none", started)).toBe(true),
      steer: () => {
        expect(reserveSteerCandidate(scope.sessionKey, run, settings, started)).toBeUndefined();
        expect(input.injection).toBeUndefined();
        expect(input.phase).toBe("waiting");
      },
    };
    const reached = vi.fn(steps[step]);
    const createAdmission = workerAdmission.createSqliteWorkerOperationAdmission;
    const admission = vi
      .spyOn(workerAdmission, "createSqliteWorkerOperationAdmission")
      .mockImplementation((callback, attachment) =>
        createAdmission((request, grant) => {
          if (request.stage === "commit" && input.withdrawalHolds) {
            reached();
            if (removal === "refused") {
              throw new Error("Synthetic withdrawal commit refusal");
            }
          }
          return callback(request, grant);
        }, attachment),
      );
    try {
      const respond = vi.fn<RespondFn>();
      const stopped = discardInput(fixture, respond);
      if (removal === "refused") {
        await expect(stopped).rejects.toThrow("Synthetic withdrawal commit refusal");
      } else {
        await stopped;
        expect(respond).toHaveBeenCalledWith(true, { ok: true, aborted: true, runIds: [runId] });
      }
      expect(reached).toHaveReturnedTimes(1);
      expect(started).not.toHaveBeenCalled();
      expect(waiting.onQueueDisposition).not.toHaveBeenCalled();
      expect(input.abortSignal.aborted).toBe(removal === "accepted");
      expect((await listSessionPendingInputs(scope)).items[0]?.state).toBe(
        removal === "accepted" ? "cancelled" : "queued",
      );
      expect(loadTranscriptEventsSync(scope)).toEqual(fixture.activeTranscript);
    } finally {
      admission.mockRestore();
    }
  });

  it.each(["retry", "resume", "retired", "revoked"] as const)(
    "keeps refused removal available for $0 and fences adoption through withdrawal commit",
    async (afterRefusal) => {
      await using fixture = await startInput();
      const { runId, active, scope } = fixture;
      const { sessionKey, sessionId, agentId } = scope;
      let unsubscribe: (() => void) | undefined;
      const createAdmission = workerAdmission.createSqliteWorkerOperationAdmission;
      const refusal = vi.spyOn(workerAdmission, "createSqliteWorkerOperationAdmission");
      let replacement: RpcSourceRef | undefined;
      let cleanupReplacement: (() => void) | undefined;
      let retiredAfterCommit = false;
      const published: Promise<boolean>[] = [];
      try {
        const run = enqueueInput(fixture, active);
        expect(isRpcSourceQueued(active)).toBe(true);
        let adoption: Promise<"admitted" | "aborted"> | undefined;
        const beginAdoption = () => {
          adoption = claimSessionControllerInput(run)
            .then(async (claim) => {
              try {
                await admitFollowupRunLifecycle(run);
                retireFollowupRunCancellation(run);
              } finally {
                releaseSessionControllerClaim(claim);
              }
            })
            .then(
              () => "admitted" as const,
              () => "aborted" as const,
            );
          fixture.activeRun?.complete();
        };
        let requestCurrent = true;
        unsubscribe = sessionChanges.subscribe((change) => {
          if ("sessionKey" in change && change.sessionKey === scope.sessionKey) {
            const publication = listSessionPendingInputs(scope).then(({ items }) => {
              const input = items[0];
              return input?.state === "cancelled" && input.message.display === false;
            });
            void publication.catch(() => {});
            published.push(publication);
            if (afterRefusal === "retired" && !replacement) {
              rpcSourceTesting.delete(runId);
              const registration = registerChatAbortController({
                runId,
                ...scope,
                target: captureSessionTarget({
                  storeScope: scope.storePath,
                  sessionKey,
                  incarnation: sessionId,
                  agentId,
                }),
                timeoutMs: 60_000,
              });
              replacement = registration.entry;
              cleanupReplacement = registration.cleanup;
              retiredAfterCommit = rpcSourceTesting.get(runId) !== active;
            }
            if (afterRefusal === "revoked") {
              requestCurrent = false;
            }
          }
        });
        const respond = vi.fn<RespondFn>();
        const remove = () => discardInput(fixture, respond, () => requestCurrent);

        let refuseCommit = true;
        refusal.mockImplementation((callback, attachment) =>
          createAdmission((request, grant) => {
            if (request.stage === "commit") {
              if (!refuseCommit || afterRefusal === "resume") {
                beginAdoption();
              }
              if (refuseCommit) {
                throw new Error("Synthetic withdrawal commit refusal");
              }
            }
            return callback(request, grant);
          }, attachment),
        );
        await expect(remove()).rejects.toThrow("Synthetic withdrawal commit refusal");
        expect(rpcSourceTesting.get(runId)).toBe(active);
        if (afterRefusal !== "resume") {
          expect(isRpcSourceQueued(active)).toBe(true);
        }
        expect(active.input.abortSignal.aborted).toBe(false);
        expect((await listSessionPendingInputs(scope)).items[0]?.state).toBe("queued");
        expect(published).toEqual([]);

        if (afterRefusal === "resume") {
          await expect(adoption).resolves.toBe("admitted");
          return;
        }
        refuseCommit = false;
        await remove();
        expect(respond).toHaveBeenCalledWith(true, { ok: true, aborted: true, runIds: [runId] });
        await expect(adoption).resolves.toBe("aborted");
        expect(active.input.abortSignal.aborted).toBe(true);
        if (afterRefusal === "retired") {
          expect(retiredAfterCommit).toBe(true);
          expect(replacement).toBeDefined();
        }
        if (replacement) {
          expect(replacement.input.abortSignal.aborted).toBe(false);
          expect(rpcSourceTesting.get(runId)).toBe(replacement);
        }
        expect(published.length).toBeGreaterThan(0);
        for (const result of await Promise.allSettled(published)) {
          expect(result).toEqual({ status: "fulfilled", value: true });
        }
        expect(loadTranscriptEventsSync(scope)).toEqual(fixture.activeTranscript);
      } finally {
        refusal.mockRestore();
        unsubscribe?.();
        await Promise.allSettled(published);
        cleanupReplacement?.();
      }
    },
  );
});
