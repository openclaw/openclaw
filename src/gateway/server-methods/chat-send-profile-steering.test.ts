import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import {
  assertAdmittedRunOperatorAuthority,
  type AdmittedRunOperatorAuthority,
} from "../../agents/admitted-run-context.js";
import {
  resolveAgentQuestionGatewayCall,
  type AgentQuestionDispatcher,
} from "../../agents/harness/gateway-question-dispatch.js";
import { registerAgentSessionLoopTestLifecycle } from "../../agents/sessions/agent-session-loop-correctness.test-support.js";
import {
  listSessionPendingInputs,
  loadTranscriptEventsSync,
} from "../../config/sessions/session-accessor.js";
import * as controllerDiagnostics from "../../sessions/session-controller.diagnostics.js";
import {
  beginReplyMessageInjectionTarget,
  captureReplyMessageInjectionTarget,
} from "../../sessions/session-controller.js";
import { captureSessionTarget } from "../../sessions/session-controller.lifecycle.js";
import {
  beginSessionControllerSourceInjection,
  retireSessionControllerInput,
} from "../../sessions/session-controller.mailbox-source.js";
import { claimSessionControllerTask } from "../../sessions/session-controller.mailbox-task.js";
import { reserveSessionControllerSource } from "../../sessions/session-controller.mailbox.js";
import { createExpectedProfileBinding } from "../expected-profile.js";
import { dispatchInboundMessageMock, installGatewayTestHooks } from "../test-helpers.js";
import { bindChatProfile } from "./chat-send-admission-fixtures.test-support.js";
import { bindSteeringTools } from "./chat-send-authority.test-support.js";
import { useBrowserFollowupFixture } from "./chat-send-pending-inputs.test-support.js";

installGatewayTestHooks();
registerAgentSessionLoopTestLifecycle();
const createFixture = useBrowserFollowupFixture();
type Fixture = Awaited<ReturnType<typeof createFixture>>;
type Operation = NonNullable<Fixture["activeRun"]>;

function activeOperation(fixture: Fixture) {
  const operation = fixture.activeRun;
  if (!operation) {
    throw new Error("Expected the steering fixture to own an active run");
  }
  return operation;
}

function backend(runId: string, toolAuthorityFingerprint: string, cancel: () => void) {
  return { kind: "embedded" as const, runId, toolAuthorityFingerprint, cancel };
}

function expectUntouched(fixture: Fixture, operation: Operation, cancel: ReturnType<typeof vi.fn>) {
  expect(cancel).not.toHaveBeenCalled();
  expect(operation.result).toBeNull();
  expect(loadTranscriptEventsSync(fixture.scope)).toEqual(fixture.activeTranscript);
}

it.for([
  { ahead: "a message in preparation", waits: true },
  { ahead: "a person's waiting message", state: "waiting", person: true, waits: true },
  { ahead: "a message the agent has but has not read", state: "submitted", waits: false },
  { ahead: "a command result in preparation", person: false, waits: false },
  { ahead: "a waiting command result", state: "waiting", person: false, waits: false },
  { ahead: "a waiting helper report", state: "waiting", waits: false },
  { ahead: "a waiting result (unknown sender)", state: "waiting", unknown: true, waits: true },
])("makes an ordinary browser send wait behind $ahead: $waits", async (row) => {
  await using fixture = await createFixture();
  if (!row.unknown) {
    bindChatProfile(fixture.client, "ordinary-send@example.test");
  }
  const { sessionKey, storePath, sessionId, agentId } = fixture.scope;
  const earlier = reserveSessionControllerSource(sessionKey, {
    policy: { mode: "followup" },
    target: captureSessionTarget({
      storeScope: storePath,
      sessionKey,
      incarnation: sessionId,
      agentId,
    }),
  });
  earlier.fromPerson = row.person;
  const turn =
    row.state === "waiting"
      ? claimSessionControllerTask(earlier, () => {}).catch(() => undefined)
      : undefined;
  const injection =
    row.state === "submitted" ? beginSessionControllerSourceInjection(earlier) : undefined;
  await injection?.admit();
  injection?.submitted();
  try {
    const ack = await fixture.send();
    expect(ack.mock.calls[0]?.[0]).toBe(true);
    await fixture.dispatchedRecorder;
    expect(dispatchInboundMessageMock).toHaveBeenCalledWith(
      expect.objectContaining({
        replyOptions: expect.objectContaining({
          queueModeOverride: row.waits ? "followup" : undefined,
        }),
      }),
    );
  } finally {
    injection?.finish(false);
    retireSessionControllerInput(earlier);
    await turn;
  }
});

it.for([
  { change: "same profile", boundary: "native" },
  { change: "target closed", boundary: "native" },
  { change: "same profile", boundary: "mailbox" },
] as const)(
  "keeps bound native V2 steering on its captured owner ($change at $boundary)",
  async ({ change, boundary }, { signal }) => {
    await using fixture = await createFixture();
    fixture.params.queueMode = "steer";
    const operation = activeOperation(fixture);
    const { profile } = bindChatProfile(fixture.client, "native-steering@example.test", true);
    const fingerprint = "native-steering-tools";
    bindSteeringTools(operation, fingerprint);
    operation.setPhase("running");
    const entered = createDeferred();
    const release = createDeferred();
    const finished = createDeferred();
    const consumption = createDeferred();
    const decision = createDeferred();
    const finishDecision = vi.fn(decision.resolve);
    const takeDecision = vi.fn(() => finishDecision);
    const terminal = createDeferred();
    const nativeEntered = vi.fn();
    const enqueued = vi.fn();
    const cancel = vi.fn();
    const older =
      boundary === "mailbox"
        ? reserveSessionControllerSource(fixture.scope.sessionKey, {
            policy: { mode: "followup" },
            target: captureSessionTarget({
              storeScope: fixture.scope.storePath,
              sessionKey: fixture.scope.sessionKey,
              incarnation: fixture.scope.sessionId,
              agentId: fixture.scope.agentId,
            }),
          })
        : undefined;
    const logPhase = controllerDiagnostics.logSessionControllerPhase;
    const phaseObserver = vi
      .spyOn(controllerDiagnostics, "logSessionControllerPhase")
      .mockImplementation((event) => {
        logPhase(event);
        if (
          older &&
          event.phase === "injection-predecessor" &&
          event.status === "waiting" &&
          event.sourceId === fixture.params.idempotencyKey
        ) {
          entered.resolve();
        }
      });
    vi.mocked(fixture.context.broadcast).mockImplementation((event, payload) => {
      if (
        event === "chat" &&
        isRecord(payload) &&
        payload.runId === fixture.params.idempotencyKey &&
        (payload.state === "final" || payload.state === "error")
      ) {
        terminal.resolve();
      }
    });
    operation.attachBackend({
      ...backend("native-steering-owner", fingerprint, cancel),
      messageInjectionV2: {
        version: 2,
        isAvailable: () => true,
        queueMessage: async (text, options, assertCurrent) => {
          nativeEntered();
          if (!older) {
            entered.resolve();
          }
          try {
            await withinTest(release.promise, signal);
            assertCurrent();
            enqueued(text);
            options?.onQueueAccepted?.(true);
            await withinTest(consumption.promise, signal);
          } finally {
            finished.resolve();
          }
        },
      },
    });
    const request = fixture.send(undefined, {
      expectedProfileId: profile.id,
      takeSessionInterventionDecision: takeDecision,
    });
    try {
      const respond = await withinTest(request, signal);
      expect(respond.mock.calls[0]).toMatchObject({ 0: true, 1: { status: "started" } });
      await withinTest(entered.promise, signal);
      expect(takeDecision).toHaveBeenCalledOnce();
      expect(finishDecision).not.toHaveBeenCalled();
      if (older) {
        expect(older.mailbox.owner.active).toBe(operation);
        expect(older.injectionOrder.resolved).toBe(false);
        expect(nativeEntered).not.toHaveBeenCalled();
      }
      expect(enqueued).not.toHaveBeenCalled();
      expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
      if (change === "target closed") {
        operation.complete();
      }
      release.resolve();
      if (older) {
        retireSessionControllerInput(older);
      }
      await withinTest(decision.promise, signal);
      consumption.resolve();
      await withinTest(finished.promise, signal);
      expect(nativeEntered).toHaveBeenCalledOnce();
      if (change === "same profile") {
        await withinTest(terminal.promise, signal);
        expect(enqueued).toHaveBeenCalledExactlyOnceWith(fixture.approvedContent);
        expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
        expect(operation.result).toBeNull();
      } else {
        await withinTest(fixture.dispatchedRecorder, signal);
        expect(enqueued).not.toHaveBeenCalled();
        expect(dispatchInboundMessageMock).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            replyOptions: expect.objectContaining({
              operatorAuthority: expect.objectContaining({ profileId: profile.id }),
              messageInjectionDisposition: "rejected",
            }),
          }),
        );
      }
      expect(cancel).not.toHaveBeenCalled();
      expect(fixture.client).not.toHaveProperty("invalidated", true);
      await fixture.finishDispatch();
      expect(respond).toHaveBeenCalledOnce();
      expect(fixture.context.broadcast).not.toHaveBeenCalledWith(
        "chat",
        expect.objectContaining({ runId: fixture.params.idempotencyKey, state: "error" }),
        expect.anything(),
      );
    } finally {
      consumption.resolve();
      phaseObserver.mockRestore();
      if (older) {
        retireSessionControllerInput(older);
      }
      release.resolve();
      await request;
    }
  },
);

it.each(["backend", "question dispatcher"] as const)(
  "queues original operator input without an explicit profile binding when the %s is V1",
  async (sink) => {
    await using fixture = await createFixture({ preserveContent: true });
    fixture.params.queueMode = "steer";
    const { profile } = bindChatProfile(fixture.client, "v1-steering@example.test", true);
    const operation = activeOperation(fixture);
    const fingerprint = "v1-steering-tools";
    let originalOperatorAuthority: AdmittedRunOperatorAuthority | undefined;
    bindSteeringTools(operation, fingerprint, {
      project: (incoming) => {
        originalOperatorAuthority = incoming.operatorAuthority;
        return fingerprint;
      },
    });
    operation.setPhase("running");
    const write = vi.fn(async () => undefined);
    const questionCall = resolveAgentQuestionGatewayCall(write);
    const cancel = vi.fn();
    operation.attachBackend({
      ...backend("v1-backing-run", fingerprint, cancel),
      ...(sink === "backend"
        ? {
            messageInjection: {
              isAvailable: () => true,
              queueMessage: async (_text, options) => {
                await write();
                await options?.userTurnTranscriptRecorder?.persistApproved();
              },
            },
          }
        : {
            messageInjectionV2: {
              version: 2,
              isAvailable: () => true,
              queueMessage: async (_text, options, assertCurrent, kind) => {
                await questionCall(
                  "question.resolve",
                  {},
                  {},
                  { dispatchAuthority: { version: 2, kind, assertCurrent } },
                );
                await options?.userTurnTranscriptRecorder?.persistApproved();
              },
            },
          }),
    });
    const respond = await fixture.send(undefined, {});
    expect(operation.result).toBeNull();
    expect(write).not.toHaveBeenCalled();
    expect(respond).toHaveBeenCalledOnce();
    expect(respond.mock.calls[0]).toMatchObject({ 0: true, 1: { status: "started" } });
    await fixture.dispatchedRecorder;
    expect(dispatchInboundMessageMock).toHaveBeenCalledOnce();
    const dispatched = dispatchInboundMessageMock.mock.calls[0]?.[0];
    if (!isRecord(dispatched) || !isRecord(dispatched.replyOptions)) {
      throw new Error("Expected normal followup dispatch after unsupported steering");
    }
    expect(dispatched.replyOptions.messageInjectionDisposition).toBe("rejected");
    expect(dispatched.replyOptions.messageInjectionRejection).toMatchObject({
      status: "rejected",
      reason: sink === "backend" ? "guarded_injection_unsupported" : "injection_unavailable",
    });
    const authority = dispatched.replyOptions.operatorAuthority;
    assertAdmittedRunOperatorAuthority(authority);
    expect(authority).toBe(originalOperatorAuthority);
    expect(authority).toMatchObject({
      profileId: profile.id,
      scopes: fixture.client.connect.scopes,
    });
    expect(await listSessionPendingInputs(fixture.scope)).toMatchObject({
      total: 1,
      items: [{ state: "queued", runId: fixture.params.idempotencyKey }],
    });
    expectUntouched(fixture, operation, cancel);
    await fixture.finishDispatch();
  },
);

it.each([false, true])(
  "fences deferred custom question cancellation after a profile merge (bound: %s)",
  async (bound) => {
    await using fixture = await createFixture();
    const entered = createDeferred();
    const release = createDeferred();
    let outcome: Promise<unknown> | undefined;
    try {
      const { profile, merge } = bindChatProfile(fixture.client, "deferred-source@example.test");
      const binding = (await createExpectedProfileBinding(profile.id, fixture.client))!;
      const write = vi.fn();
      const questionCall = resolveAgentQuestionGatewayCall({
        version: 2,
        call: async ({ authority }: Parameters<AgentQuestionDispatcher["call"]>[0]) => {
          entered.resolve();
          await release.promise;
          if (authority.kind === "source-bound") {
            authority.assertCurrent();
          }
          write();
          return {};
        },
      });
      const cancelBacking = vi.fn();
      const operation = activeOperation(fixture);
      operation.setPhase("running");
      operation.attachBackend({
        ...backend("deferred-backing-run", "active-tools", cancelBacking),
        messageInjectionV2: {
          version: 2,
          isAvailable: () => true,
          queueMessage: async () => {
            throw new Error("Expected question cancellation, not steering");
          },
          cancelPendingUserInput: async (_resolvedBy, assertCurrent, kind) => {
            await questionCall(
              "question.resolve",
              {},
              {},
              { dispatchAuthority: { version: 2, kind, assertCurrent } },
            );
            return true;
          },
        },
      });
      const target = captureReplyMessageInjectionTarget(operation)!;
      const attempt = await beginReplyMessageInjectionTarget(target, "answer", {
        isInboundUserMessage: true,
        toolAuthorityFingerprint: "active-tools",
        pendingInputAuthorityFingerprint: "active-tools",
        images: [{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" }],
        ...(bound ? { assertCurrent: binding.assertCurrent } : {}),
      });
      outcome = attempt.outcome.catch((error: unknown) => error);
      await Promise.race([entered.promise, outcome]);
      expect(write).not.toHaveBeenCalled();
      merge();
      release.resolve();
      const result = await outcome;
      expect(write).toHaveBeenCalledTimes(bound ? 0 : 1);
      if (bound) {
        expect(result).toMatchObject({
          status: "failed",
          error: {
            error: { details: { reason: "EXPECTED_PROFILE_MISMATCH", execution: "not_started" } },
          },
        });
      } else {
        expect(result).toMatchObject({ status: "rejected" });
      }
      expectUntouched(fixture, operation, cancelBacking);
    } finally {
      release.resolve();
      await outcome;
    }
  },
);
