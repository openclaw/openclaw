import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { expect, it, vi } from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../../test/helpers/promise.js";
import { createOperationalRunInstanceRef } from "../../agents/admitted-run-context.js";
import {
  addSession,
  beginNotifyOnExit,
  deleteSession,
  markExited,
  markProcessAwaitedByYield,
  releaseExitWait,
  settleNotifyOnExit,
} from "../../agents/bash-process-registry.js";
import { createProcessSessionFixture } from "../../agents/bash-process-registry.test-helpers.js";
import * as runs from "../../agents/embedded-agent-runner/runs.js";
import { createEmbeddedRunHandle } from "../../agents/embedded-agent-runner/runs.test-support.js";
import { createEnteredGate } from "../../agents/entered-gate.test-support.js";
import {
  captureRequesterOrigin,
  hasSameRequesterOrigin,
  resolveRequesterPrincipalKey,
} from "../../agents/requester-origin.js";
import { withGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import type { dispatchInboundMessage } from "../../auto-reply/dispatch.js";
import type { executeAgentTurn } from "../../auto-reply/reply/agent-runner-execution.js";
import { withFullRuntimeReplyConfig } from "../../auto-reply/reply/get-reply-fast-path.js";
import * as replyRunHelpers from "../../auto-reply/reply/get-reply-run-helpers.js";
import { clearSessionQueues } from "../../auto-reply/reply/queue/cleanup.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import {
  listSessionPendingInputReceipts,
  loadSessionEntry,
  loadTranscriptEvents,
  patchSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import {
  resolveSqliteScope,
  toDatabaseOptions,
} from "../../config/sessions/session-accessor.sqlite-scope.js";
import {
  getSessionActorStorageBinding,
  type SelectedSessionActorStorageBinding,
} from "../../config/sessions/session-actor-storage-binding.js";
import { listSessionPendingInputs } from "../../config/sessions/session-pending-input-history.js";
import { rotateAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import * as runAuthority from "../../infra/agent-run-registry.js";
import * as timeline from "../../infra/diagnostics-timeline.js";
import { bindPluginGatewayAccessPolicy } from "../../plugins/gateway-access-policy-registration.js";
import { createOwnedInstance } from "../../plugins/plugin-instance.test-support.js";
import { PluginInvocationScope } from "../../plugins/plugin-invocation-scope.js";
import { withSessionTurn } from "../../sessions/session-controller.admission.js";
import { getSessionControllerOperation } from "../../sessions/session-controller.js";
import { captureSessionTarget } from "../../sessions/session-controller.lifecycle.js";
import { resumeSessionControllerMailboxes } from "../../sessions/session-controller.mailbox.js";
import { isRpcSourceQueued } from "../../sessions/session-controller.rpc-sources.js";
import { getAttachedBackend } from "../../sessions/session-controller.state.js";
import { rpcSourceTesting } from "../../sessions/session-lifecycle-admission.test-support.js";
import { onSessionLifecycleEvent } from "../../sessions/session-lifecycle-events.js";
import type { UserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.types.js";
import { refreshOpenClawAgentDatabaseSchema } from "../../state/openclaw-agent-db-schema-refresh.js";
import {
  getOpenClawAgentDatabaseValidationForTransfer,
  hasRevokedOpenClawAgentDatabaseValidation,
  invalidateOpenClawAgentDatabaseValidation,
} from "../../state/openclaw-agent-db-validation-cache.js";
import { openOpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import { setUserProfileRole } from "../../state/user-profile-writes.worker.js";
import { ensureGatewayOwnerProfile, ensureProfileForEmail } from "../../state/user-profiles.js";
import { resolvePreparedGatewayOperatorAccessAuthority } from "../operator-access-policy.js";
import { broadcastFor, createBroadcastPeer } from "../server-broadcast.test-support.js";
import { dispatchInboundMessageMock, installGatewayTestHooks } from "../test-helpers.js";
import { getTestPluginRegistry } from "../test-helpers.plugin-registry.js";
import { handleChatAbortRequest } from "./chat-abort-handler.js";
import { handleChatHistoryRequest } from "./chat-history-handler.js";
import { loadRealChatDispatch, successfulChatTurn } from "./chat-send-authority.test-support.js";
import {
  setClientProfile,
  useBrowserFollowupFixture,
} from "./chat-send-pending-inputs.test-support.js";
import * as steerTargets from "./chat-send-steer-target.js";
import { initializeSessionReadContext } from "./sessions-read-cache.test-support.js";
import type { RespondFn } from "./types.js";

installGatewayTestHooks();
const createFixture = useBrowserFollowupFixture({ gatewayScope: true });
const runtime = vi.hoisted(() => ({ execute: vi.fn<typeof executeAgentTurn>() }));
vi.mock("../../auto-reply/reply/agent-runner-execution.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../auto-reply/reply/agent-runner-execution.js")>()),
  executeAgentTurn: runtime.execute,
}));

type Fixture = Awaited<ReturnType<typeof createFixture>>;
type DispatchParams = Parameters<typeof dispatchInboundMessage>[0];
type Gate = ReturnType<typeof createDeferred<void>>;

it("delivers a queued followup after its turn's plugin invocation scope closes", async ({
  signal,
}) => {
  const fixture = await createFixture({
    active: true,
    sessionKey: "agent:main:dashboard:closed-scope-followup",
    preserveContent: true,
  });
  fixture.params.idempotencyKey = "closed-scope-followup";
  fixture.params.message = "/followup Answer this visitor.";
  const person = ensureProfileForEmail("closed-scope@example.test");
  setClientProfile(fixture.client, person);
  const { instance, record } = createOwnedInstance("visitor-access");
  const registry = getTestPluginRegistry();
  const grant = new AbortController();
  let closedChecks = 0;
  let closed = false;
  registry.plugins.push(record);
  const sourceAuthority = {
    grantId: "synthetic-visitor-grant",
    signal: grant.signal,
    assertCurrent() {
      grant.signal.throwIfAborted();
      if (closed) {
        closedChecks++;
      }
    },
  };
  registry.gatewayAccessPolicies.push({
    pluginId: record.id,
    source: "fixture",
    policy: bindPluginGatewayAccessPolicy(
      {
        authorize: () => sourceAuthority,
        resume: () => sourceAuthority,
      },
      instance,
    ),
  });
  const turnScope = new PluginInvocationScope(registry, [instance]);
  const dispatchActual = await loadRealChatDispatch();
  const config = steeringConfig(fixture);
  fixture.client.internal = {
    operatorRoleActor: { kind: "operator", profileId: person.id },
    operatorAccessAuthority: resolvePreparedGatewayOperatorAccessAuthority(
      {
        profileId: person.id,
        emails: ["closed-scope@example.test"],
        role: null,
        isCurrent: () => true,
      },
      config,
    ),
  };
  expect(fixture.client.internal.operatorAccessAuthority).not.toBeNull();
  const dispatched = createDeferred();
  const queued = createDeferred();
  const settled = createDeferred();
  const executed = createDeferred();
  const text = "Queued visitor request answered.";
  dispatchInboundMessageMock.mockImplementation((raw: unknown) => {
    const params = raw as DispatchParams;
    observeAdmission(params, queued, settled);
    return turnScope
      .run(() => {
        turnScope.release();
        closed = true;
        return dispatchActual({ ...params, cfg: config });
      })
      .finally(() => dispatched.resolve());
  });
  runtime.execute.mockReset().mockImplementation(async (params) => {
    expect(params.followupRun.operatorAuthority).toBeDefined();
    const runId = await recordInput(params);
    executed.resolve();
    return successfulChatTurn(runId, text);
  });
  try {
    const response = await fixture.send();
    expect(response.mock.calls[0]?.[1]).toMatchObject({ status: "started" });

    await withinTest(Promise.race([queued.promise, dispatched.promise]), signal);
    expect(isRpcSourceQueued(rpcSourceTesting.get(fixture.params.idempotencyKey))).toBe(true);
    fixture.activeRun!.complete();
    await withinTest(
      awaitGateBeforeSettlement(executed.promise, settled.promise, "did not execute"),
      signal,
    );
    await withinTest(settled.promise, signal);
    await withinTest(dispatched.promise, signal);
    await fixture.finishDispatch();
    expect(closedChecks).toBeGreaterThan(0);
    expect(JSON.stringify(vi.mocked(fixture.context.broadcast).mock.calls)).toContain(text);
    expect(JSON.stringify(vi.mocked(fixture.context.broadcast).mock.calls)).not.toContain(
      "policy is unavailable",
    );
  } finally {
    turnScope.release();
    fixture.activeRun?.complete();
    await fixture.cleanup();
    await instance.dispose();
  }
});

it.for([
  { ends: "the result reaches the agent", release: settleNotifyOnExit },
  { ends: "the result's turn cannot start", release: releaseExitWait },
])("keeps a followup out of the chat until $ends", async ({ release }, { signal }) => {
  const fixture = await createFixture({ active: false, preserveContent: true });
  const { scope, params } = fixture;
  params.queueMode = "followup";
  params.idempotencyKey = `sent-while-waiting:${release.name}`;
  await patchSessionEntryCore(scope, () => ({ status: undefined }));
  const command = createProcessSessionFixture({ id: "awaited-command", backgrounded: true });
  Object.assign(command, {
    agentId: scope.agentId,
    sessionKey: scope.sessionKey,
    scopeKey: scope.sessionKey,
  });
  addSession(command);
  void markProcessAwaitedByYield(command, "yielded-run");
  const dispatchActual = await loadRealChatDispatch();
  const config = steeringConfig(fixture);
  const queued = createDeferred();
  const settled = createDeferred();
  const dispatched = createDeferred();
  dispatchInboundMessageMock.mockImplementation((raw: unknown) => {
    const dispatchParams = raw as DispatchParams;
    observeAdmission(dispatchParams, queued, settled);
    return dispatchActual({ ...dispatchParams, cfg: config }).finally(() => dispatched.resolve());
  });
  runtime.execute.mockReset().mockImplementation(async (turn) => {
    return successfulChatTurn(await recordInput(turn), "Followup answered.");
  });
  const inChat = () => JSON.stringify(fixture.readTranscript()).includes(params.message);
  try {
    expect((await fixture.send()).mock.calls[0]?.[1]).toMatchObject({ status: "started" });
    await withinTest(dispatched.promise, signal);
    const source = rpcSourceTesting.get(params.idempotencyKey);
    expect(isRpcSourceQueued(source)).toBe(true);
    expect((await listSessionPendingInputs(scope)).items).toMatchObject([{ state: "queued" }]);
    expect(inChat()).toBe(false);
    expect(runtime.execute).not.toHaveBeenCalled();

    markExited(command, 0, null, "completed");
    beginNotifyOnExit(command);
    release(command);
    source!.input.mailbox.wake();
    await withinTest(settled.promise, signal);
    expect(runtime.execute).toHaveBeenCalledOnce();
    expect(inChat()).toBe(true);
  } finally {
    deleteSession(command.id);
    clearFixtureQueues(fixture);
    await fixture.cleanup();
  }
});

it.each(["followup", "steer"] as const)(
  "runs a new message in an idle chat while an earlier %s is paused",
  async (mode) => {
    const fixture = await createFixture({ active: false, preserveContent: true });
    const { scope, params } = fixture;
    await initializeSessionReadContext(fixture.context);
    const dispatchActual = await loadRealChatDispatch();
    const config = steeringConfig(fixture);
    const ran: string[] = [];
    const pausedId = `paused-${mode}`;
    const newId = `new-after-${mode}`;
    dispatchInboundMessageMock.mockImplementation((raw: unknown) =>
      dispatchActual({ ...(raw as DispatchParams), cfg: config }),
    );
    runtime.execute.mockReset().mockImplementation(async (turn) => {
      const runId = await recordInput(turn);
      ran.push(runId);
      return successfulChatTurn(runId, "Answered.");
    });
    const send = (id: string) =>
      fixture.send(undefined, undefined, {
        ...params,
        queueMode: "followup",
        idempotencyKey: id,
        message: `Message ${id}`,
      });
    try {
      await patchSessionEntryCore(scope, () => ({ status: undefined }));
      const command = createProcessSessionFixture({ id: "pausing-command", backgrounded: true });
      Object.assign(command, {
        agentId: scope.agentId,
        sessionKey: scope.sessionKey,
        scopeKey: scope.sessionKey,
      });
      addSession(command);
      void markProcessAwaitedByYield(command, "yielded-run");
      await send(pausedId);
      await vi.waitFor(() => expect(isRpcSourceQueued(rpcSourceTesting.get(pausedId))).toBe(true));
      const { input } = expectDefined(rpcSourceTesting.get(pausedId), "paused message");
      input.policy = { ...input.policy, mode };
      input.paused = true;
      markExited(command, 0, null, "completed");
      beginNotifyOnExit(command);
      settleNotifyOnExit(command);
      deleteSession(command.id);
      await send(newId);
      await vi.waitFor(() => expect(ran).toEqual([newId]), 5_000);
      const target = { sessionKey: scope.sessionKey, agentId: scope.agentId };
      resumeSessionControllerMailboxes(
        captureSessionTarget({ ...target, storeScope: `${scope.storePath}.other` }),
      );
      expect(input.paused).toBe(true);
      resumeSessionControllerMailboxes(
        captureSessionTarget({ ...target, storeScope: scope.storePath }),
      );
      await vi.waitFor(() => expect(ran).toEqual([newId, pausedId]), 5_000);
    } finally {
      clearFixtureQueues(fixture);
      await fixture.cleanup();
    }
  },
);

it("still knows what an Incognito chat waits for after the sending request has ended", async () => {
  await using fixture = await createFixture({ active: false, storage: "memory" });
  fixture.params.queueMode = "followup";
  fixture.params.idempotencyKey = "incognito-followup";
  await initializeSessionReadContext(fixture.context);
  const request = createDeferred<{
    access: SelectedSessionActorStorageBinding;
    awaitsResult: () => boolean | undefined;
  }>();
  dispatchInboundMessageMock.mockImplementation(async () => {
    const { input } = expectDefined(
      rpcSourceTesting.get(fixture.params.idempotencyKey),
      "queued Incognito message",
    );
    const inRequest = AsyncLocalStorage.snapshot();
    request.resolve({
      access: expectDefined(getSessionActorStorageBinding(fixture.scope), "request storage"),
      awaitsResult: () => inRequest(() => input.chatAwaitsResult?.()),
    });
    return {};
  });

  expect((await fixture.send()).mock.calls[0]?.[1]).toMatchObject({ status: "started" });
  const { access, awaitsResult } = await request.promise;
  expect(awaitsResult()).toBe(false);
  await fixture.finishDispatch();
  await vi.waitFor(() =>
    expect(() => access.authority.assertCurrent()).toThrow("Chat session storage admission ended"),
  );
  expect(awaitsResult()).toBe(false);
});

it.for(["completed", "failed", "cancelled"] as const)(
  "shows a reply-initialization queue until the active turn is %s",
  async (outcome, { signal }) => {
    const fixture = await createFixture({ preserveContent: true });
    const initialConnId = expectDefined(fixture.client.connId, "browser connection");
    fixture.params.idempotencyKey = `reply-initialization-${outcome}`;
    fixture.params.message = "/verbose on Explain the queued request.";
    const config = steeringConfig(fixture);
    const dispatchActual = await loadRealChatDispatch();
    const waiting = createDeferred();
    const started = createDeferred();
    const dispatched = createDeferred();
    const queued = vi.fn();
    using _ = { [Symbol.dispose]: onSessionLifecycleEvent(queued) };
    const info = vi.spyOn(fixture.context.logGateway, "info");
    const realNow = performance.now.bind(performance);
    let waitMs = 0;
    const now = vi.spyOn(performance, "now").mockImplementation(() => realNow() + waitMs);
    const observe = timeline.observeDiagnosticsTimelinePhases;
    const observing = vi
      .spyOn(timeline, "observeDiagnosticsTimelinePhases")
      .mockImplementation((name) => {
        if (name === "reply.admission.mailbox_wait") {
          waiting.resolve();
        }
        return observe(name);
      });
    dispatchInboundMessageMock.mockImplementation((raw: unknown) =>
      dispatchActual({ ...(raw as DispatchParams), cfg: config }).finally(() =>
        dispatched.resolve(),
      ),
    );
    runtime.execute.mockReset().mockImplementation(async (params) => {
      const runId = await recordInput(params);
      started.resolve();
      return successfulChatTurn(runId, "Queued request answered.");
    });
    try {
      await fixture.send();
      await withinTest(
        awaitGateBeforeSettlement(waiting.promise, dispatched.promise, "did not wait"),
        signal,
      );
      expect.soft(queued).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionKey: fixture.scope.sessionKey,
          reason: "agent.input.queued",
        }),
      );
      await initializeSessionReadContext(fixture.context);
      for (const connId of [initialConnId, "reconnected-browser"]) {
        const params = {
          sessionKey: fixture.scope.sessionKey,
          inputRunIds: [fixture.params.idempotencyKey],
        };
        const respond = vi.fn<RespondFn>();
        await handleChatHistoryRequest({
          req: { type: "req", id: connId, method: "chat.history", params },
          method: "chat.history",
          params,
          respond,
          context: fixture.context,
          client: { ...fixture.client, connId },
          isWebchatConnect: () => true,
        });
        expect.soft(respond).toHaveBeenCalledWith(
          true,
          expect.objectContaining({
            pendingInputs: expect.objectContaining({
              queuedCount: 1,
              items: [
                expect.objectContaining({ runId: fixture.params.idempotencyKey, queued: true }),
              ],
            }),
            inputReceipts: [
              { runId: fixture.params.idempotencyKey, state: "pending", queued: true },
            ],
          }),
        );
      }
      expect(runtime.execute).not.toHaveBeenCalled();
      waitMs = 594_031;
      if (outcome === "failed") {
        fixture.activeRun!.fail("run_failed", new Error("Synthetic active failure"));
      }
      if (outcome === "cancelled") {
        fixture.activeRun!.abortByUser();
      }
      fixture.activeRun!.complete();
      await withinTest(
        awaitGateBeforeSettlement(started.promise, dispatched.promise, "did not start"),
        signal,
      );
      await withinTest(dispatched.promise, signal);
      await fixture.finishDispatch();
      expect(runtime.execute).toHaveBeenCalledOnce();
      expect(info).toHaveBeenCalledWith(
        expect.stringMatching(/slow chat send .*stage=queued .*replyInitialization=\d+ms/),
      );
      expect(fixture.context.broadcastToConnIds).toHaveBeenCalledWith(
        "chat.send_timing",
        expect.objectContaining({
          runId: fixture.params.idempotencyKey,
          phase: "agent-run-started",
        }),
        new Set([initialConnId]),
        { dropIfSlow: true },
      );
      expect((await listSessionPendingInputs(fixture.scope)).items).toEqual([]);
    } finally {
      now.mockRestore();
      observing.mockRestore();
      fixture.activeRun!.complete();
      await fixture.cleanup();
    }
  },
);

it.for([
  { sender: "the same owner", delivery: "steered" },
  { sender: "the same owner during compaction", delivery: "steered" },
  { sender: "another person", delivery: "queued" },
  { sender: "a connection without admin", delivery: "queued" },
] as const)(
  "a no-login owner's turn: a message from $sender is $delivery",
  async (test, { signal }) => {
    const fixture = await createFixture({
      active: false,
      sessionKey: `agent:main:dashboard:no-login-${test.sender.replaceAll(" ", "-")}`,
      preserveContent: true,
    });
    setClientProfile(fixture.client, ensureGatewayOwnerProfile("Gateway Owner"));
    fixture.client.connect.scopes = ["operator.admin"];
    fixture.params.idempotencyKey = `no-login-turn-${test.sender.replaceAll(" ", "-")}`;
    fixture.params.message = "Start the original work.";
    const steerParams = {
      ...fixture.params,
      idempotencyKey: `no-login-followup-${test.sender.replaceAll(" ", "-")}`,
      message: "Use the revised request.",
      queueMode: "steer" as const,
    };
    const dispatchActual = await loadRealChatDispatch();
    const config = steeringConfig(fixture);
    const running = createDeferred();
    const release = createDeferred();
    const steered: string[] = [];
    const captured = createDeferred();
    const captureOriginal = steerTargets.captureChatSendReplyTargets;
    const capture = vi
      .spyOn(steerTargets, "captureChatSendReplyTargets")
      .mockImplementation((...args) => {
        const result = captureOriginal(...args);
        if (args[0].rawMessage === steerParams.message) {
          captured.resolve();
        }
        return result;
      });
    let attachReplacement: (() => void) | undefined;
    let releaseReadiness: (() => void) | undefined;
    dispatchInboundMessageMock.mockImplementation((raw: unknown) =>
      dispatchActual({ ...(raw as DispatchParams), cfg: config }),
    );
    runtime.execute.mockReset().mockImplementation(async (params) => {
      const runId = await recordInput(params);
      const operation = expectDefined(params.replyOperation, "owner turn");
      attachReplacement = () =>
        operation.attachBackend({
          kind: "embedded",
          runId,
          supportsTranscriptCommitWait: true,
          terminalReplyExpectation: params.followupRun.run.terminalReplyExpectation,
          toolAuthorityFingerprint: operation.bindToolAuthorityRoute(params.followupRun.run),
          cancel: () => {},
          messageInjectionV2: {
            version: 2,
            isAvailable: () => true,
            queueMessage: async (text, options, assertCurrent) => {
              assertCurrent();
              options?.onQueueAccepted?.(true);
              await options?.userTurnTranscriptRecorder?.persistApproved();
              steered.push(text);
            },
          },
        });
      attachReplacement();
      running.resolve();
      await release.promise;
      return successfulChatTurn(runId, "Original work finished.");
    });
    let steerSend: Promise<unknown> | undefined;
    try {
      await fixture.send();
      await withinTest(running.promise, signal);
      if (test.sender === "another person") {
        fixture.client.authenticatedUserProfile = undefined;
        fixture.client.authenticatedUserId = "another-person";
      } else if (test.sender === "a connection without admin") {
        fixture.client.connect.scopes = ["operator.read", "operator.write"];
      }
      const operation = expectDefined(
        getSessionControllerOperation(fixture.scope.sessionKey),
        "current owner",
      );
      const backend = getAttachedBackend(operation);
      if (test.sender === "the same owner during compaction") {
        releaseReadiness = operation.holdBackendReadiness();
      }
      steerSend = fixture.send(undefined, undefined, steerParams);
      void steerSend.catch(() => {});
      if (test.sender === "the same owner during compaction") {
        await withinTest(captured.promise, signal);
        expect(steered).toEqual([]);
        operation.detachBackend(expectDefined(backend, "previous receiver"));
        expectDefined(attachReplacement, "replacement receiver")();
      }
      const outcome = () =>
        steered.length > 0
          ? "steered"
          : isRpcSourceQueued(rpcSourceTesting.get(steerParams.idempotencyKey))
            ? "queued"
            : "pending";
      await expect.poll(outcome, { timeout: 20_000 }).toBe(test.delivery);
      release.resolve();
      await expect
        .poll(() => runtime.execute.mock.calls.length, { timeout: 20_000 })
        .toBe(test.delivery === "steered" ? 1 : 2);
      expect(steered).toEqual(
        test.delivery === "steered" ? [expect.stringContaining(steerParams.message)] : [],
      );
    } finally {
      releaseReadiness?.();
      release.resolve();
      capture.mockRestore();
      await steerSend?.catch(() => {});
      await fixture.finishDispatch();
      clearFixtureQueues(fixture);
      await fixture.cleanup();
    }
  },
);

function observeAdmission(params: DispatchParams, queued: Gate, settled: Gate) {
  const lifecycle = expectDefined(params.replyOptions?.turnAdoptionLifecycle, "input custody");
  const onDeferred = expectDefined(lifecycle.onDeferred, "queue admission");
  lifecycle.onDeferred = () => {
    const result = onDeferred();
    queued.resolve();
    return result;
  };
  const onSettled = lifecycle.onSettled;
  lifecycle.onSettled = async () => {
    await onSettled?.();
    settled.resolve();
  };
}

function steeringConfig({ context }: Fixture) {
  const config = withFullRuntimeReplyConfig(context.getRuntimeConfig());
  config.messages = {
    ...config.messages,
    queue: {
      mode: "steer",
      allowCollaborativeSteering: false,
      debounceMsByChannel: { webchat: 0 },
    },
  };
  context.getRuntimeConfig = () => config;
  return config;
}

function clearFixtureQueues({ scope }: Fixture) {
  clearSessionQueues(
    [scope.sessionKey],
    "reset",
    captureSessionTarget({
      storeScope: scope.storePath,
      sessionKey: scope.sessionKey,
      incarnation: scope.sessionId,
      agentId: scope.agentId,
    }),
  );
}

function expectChat(fixture: Fixture, runId: string, state: string, content: unknown[]) {
  expect(fixture.context.broadcast).toHaveBeenCalledWith(
    "chat",
    expect.objectContaining({ runId, state, message: expect.objectContaining({ content }) }),
    expect.anything(),
  );
}

async function recordInput({ followupRun, opts }: Parameters<typeof executeAgentTurn>[0]) {
  const runId = expectDefined(opts?.runId, "followup run ID");
  opts?.onAgentRunStart?.(runId);
  await expectDefined(followupRun.userTurnTranscriptRecorder, "input recorder").persistApproved();
  return runId;
}

async function createHumanSteeringFixture(prefix: "queued" | "strict", signal: AbortSignal) {
  const fixture = await createFixture({ preserveContent: true });
  const operation = expectDefined(fixture.activeRun, "incumbent reply operation");
  const alice = ensureProfileForEmail(`${prefix}-steer-alice@example.test`);
  const bob = ensureProfileForEmail(`${prefix}-steer-bob@example.test`);
  setClientProfile(fixture.client, bob);
  fixture.params.queueMode = "steer";
  fixture.params.idempotencyKey = `${prefix}-steer-bob-input`;
  const config = steeringConfig(fixture);
  if (prefix === "strict") {
    config.messages!.queue!.collaborativeSteeringFallback = "reject";
  }
  setRuntimeConfigSnapshot(config, config);
  const fingerprint = `${prefix}-steer-incumbent-tools`;
  operation.bindToolAuthoritySnapshot({
    requesterPrincipalKey: resolveRequesterPrincipalKey({ operatorProfileId: alice.id }),
    fingerprint: () => fingerprint,
    project: () => fingerprint,
  });
  operation.bindToolAuthorityRoute({ provider: "openai", model: "gpt-test" });
  operation.setPhase("running");
  const injected = vi.fn(async () => {});
  operation.attachBackend({
    kind: "embedded",
    runId: `${prefix}-steer-alice-run`,
    toolAuthorityFingerprint: fingerprint,
    cancel() {},
    messageInjectionV2: { version: 2, isAvailable: () => true, queueMessage: injected },
  });
  const started = createDeferred();
  const settled = createDeferred();
  const release = createDeferred();
  const consumed: Parameters<typeof executeAgentTurn>[0][] = [];
  runtime.execute.mockReset();
  const execute = (answer: string) =>
    runtime.execute.mockImplementation(async (params) => {
      const runId = await recordInput(params);
      consumed.push(params);
      started.resolve();
      await withinTest(release.promise, signal);
      return successfulChatTurn(runId, answer);
    });
  const drain = async () => {
    expect(isRpcSourceQueued(rpcSourceTesting.get(fixture.params.idempotencyKey))).toBe(true);
    expect(operation.result).toBeNull();
    expect(injected).not.toHaveBeenCalled();
    expect(consumed).toEqual([]);
    config.tools = { ...config.tools, deny: ["exec"] };
    setRuntimeConfigSnapshot(config, config);
    operation.complete();
    await withinTest(
      awaitGateBeforeSettlement(started.promise, settled.promise, "Queued input did not execute"),
      signal,
    );
    expect(consumed).toHaveLength(1);
    const run = consumed[0]!.followupRun;
    expect(run.operatorAuthority?.profileId).toBe(bob.id);
    expect(run.run.requesterOrigin?.operatorProfileId).toBe(bob.id);
    expect(run.run.config.tools?.deny).toEqual(["exec"]);
    expect(consumed[0]!.replyOperation?.requesterPrincipalKey).toBe(
      resolveRequesterPrincipalKey({ operatorProfileId: bob.id }),
    );
    return run;
  };
  return { fixture, operation, config, injected, release, settled, execute, drain };
}

it.for(["followup", "collect"] as const)(
  "replays a queued %s timeout without a notice",
  async (mode, { signal }) => {
    await using fixture = await createFixture({ preserveContent: true });
    const messages =
      mode === "collect"
        ? ["Check the first item.", "Check the second item."]
        : ["/followup Answer this after the current turn."];
    const requests = messages.map((message, index) => ({
      sessionKey: fixture.params.sessionKey,
      sessionId: fixture.params.sessionId,
      queueMode: mode,
      idempotencyKey: `queued-${mode}-timeout-${index}`,
      message,
    }));
    const config = steeringConfig(fixture);
    const dispatch = await loadRealChatDispatch();
    runtime.execute.mockReset().mockImplementation(async (params) => ({
      runId: await recordInput(params),
      outcome: {
        kind: "settled",
        status: "failed",
        terminalFailurePayload: { text: "Provider timed out", isError: true },
        result: {
          payloads: [],
          meta: {
            durationMs: 1000,
            timeoutPhase: "provider",
            stopReason: "timeout",
            aborted: true,
            providerStarted: true,
          },
        },
        resolved: { provider: "openai", model: "gpt-test" },
        fallback: { exhausted: false, attempts: [] },
        autoCompactionCount: 0,
      },
    }));
    const settlements: Promise<void>[] = [];
    for (const request of requests) {
      const queued = createDeferred();
      const settled = createDeferred();
      const dispatched = createDeferred();
      settlements.push(settled.promise);
      dispatchInboundMessageMock.mockImplementationOnce((raw: unknown) => {
        const params = raw as DispatchParams;
        observeAdmission(params, queued, settled);
        return dispatch({ ...params, cfg: config }).finally(() => dispatched.resolve());
      });
      await fixture.send(undefined, undefined, request);
      await withinTest(
        awaitGateBeforeSettlement(queued.promise, dispatched.promise, "Input did not queue"),
        signal,
      );
      await withinTest(dispatched.promise, signal);
    }
    fixture.activeRun!.complete();
    await withinTest(Promise.all(settlements), signal);
    await fixture.finishDispatch();
    const runIds = requests.map((request) => request.idempotencyKey);
    if (mode === "collect") {
      const recorder = runtime.execute.mock.calls[0]?.[0].followupRun.userTurnTranscriptRecorder;
      const eventId = expectDefined(recorder?.getAdmissionReceipt(), "collected turn").entryId;
      expect(await listSessionPendingInputReceipts(fixture.scope, { runIds })).toEqual(
        runIds.map((runId) => ({ runId, state: "consumed", consumedByEventId: eventId })),
      );
    }
    for (const runId of runIds) {
      expect(fixture.context.dedupe.get(`chat:${runId}`)).toMatchObject({
        ok: false,
        payload: { status: "timeout" },
      });
    }
    fixture.context.dedupe.clear();
    dispatchInboundMessageMock.mockClear();
    for (const request of requests) {
      const retry = await fixture.send(undefined, undefined, request);
      expect
        .soft(retry)
        .toHaveBeenCalledWith(
          false,
          expect.objectContaining({ runId: request.idempotencyKey, status: "error" }),
          expect.objectContaining({ code: "UNAVAILABLE" }),
          expect.objectContaining({ cached: true }),
        );
    }
    expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
    expect(runtime.execute).toHaveBeenCalledOnce();
  },
);

it("quietly queues another requester and drains once with their current policy", async ({
  signal,
}) => {
  const steering = await createHumanSteeringFixture("queued", signal);
  const { fixture, operation, config } = steering;
  fixture.params.message = "Answer Bob's separate request.";
  const dispatchActual = await loadRealChatDispatch();
  const queued = createDeferred();
  const dispatched = createDeferred();
  steering.execute("Bob's separate answer.");
  dispatchInboundMessageMock.mockImplementation(async (raw: unknown) => {
    const params = raw as DispatchParams;
    observeAdmission(params, queued, steering.settled);
    return dispatchActual({ ...params, cfg: config }).finally(() => dispatched.resolve());
  });
  try {
    await fixture.send();
    await withinTest(
      awaitGateBeforeSettlement(queued.promise, dispatched.promise, "Input did not queue"),
      signal,
    );
    await withinTest(dispatched.promise, signal);
    const messages = vi
      .mocked(fixture.context.broadcast)
      .mock.calls.filter(([event]) => event === "chat")
      .map(([, payload]) => JSON.stringify(payload));
    expect(messages.join(" ")).not.toMatch(/collaborative steering|followup|queued for a new turn/);
    await steering.drain();
    steering.release.resolve();
    await withinTest(steering.settled.promise, signal);
    expect(runtime.execute).toHaveBeenCalledOnce();
  } finally {
    steering.release.resolve();
    operation.complete();
    clearFixtureQueues(fixture);
  }
});

async function refuseQueuedFollowupWhenRequesterLosesWrite(
  signal: AbortSignal,
  options: { revokeValidation: boolean; idempotencyKey: string },
) {
  const steering = await createHumanSteeringFixture("queued", signal);
  const { fixture, operation, config } = steering;
  config.gateway = {
    ...config.gateway,
    roles: {
      default: "reader",
      definitions: {
        writer: {
          scopes: ["operator.read", "operator.write"],
          agents: "*",
          sessions: { others: "write" },
        },
        reader: { scopes: ["operator.read"], agents: "*", sessions: { others: "write" } },
      },
    },
  };
  setRuntimeConfigSnapshot(config, config);
  fixture.client.connect.scopes = ["operator.read", "operator.write"];
  const bob = ensureProfileForEmail("queued-steer-bob@example.test");
  setClientProfile(fixture.client, setUserProfileRole(bob.id, "writer"));
  fixture.params.idempotencyKey = options.idempotencyKey;
  fixture.params.message = "/followup Answer Bob's separate request.";
  const dispatchActual = await loadRealChatDispatch();
  const queued = createDeferred();
  const dispatched = createDeferred();
  steering.execute("Bob's separate answer.");
  dispatchInboundMessageMock.mockImplementation(async (raw: unknown) => {
    const params = raw as DispatchParams;
    observeAdmission(params, queued, steering.settled);
    return dispatchActual({ ...params, cfg: config }).finally(() => dispatched.resolve());
  });
  try {
    await fixture.send();
    await withinTest(dispatched.promise, signal);
    await withinTest(queued.promise, signal);
    if (options.revokeValidation) {
      revokeQueuedFollowupReadValidation(fixture.scope);
    }
    setUserProfileRole(bob.id, "reader");
    operation.complete();
    await vi.waitFor(
      async () =>
        expect(await listSessionPendingInputs(fixture.scope)).toMatchObject({
          items: [
            {
              runId: fixture.params.idempotencyKey,
              state: "cancelled",
              endCause: "policy-refused",
            },
          ],
        }),
      { timeout: 10_000 },
    );
    expect(runtime.execute).not.toHaveBeenCalled();
    await vi.waitFor(
      async () =>
        expect(await loadTranscriptEvents(fixture.scope)).toContainEqual(
          expect.objectContaining({
            customType: "run-failed-before-reply",
            display: true,
            content: expect.stringContaining(
              "OpenClaw did not run your queued request. Your role on this Gateway does not allow it.",
            ),
          }),
        ),
      { timeout: 10_000 },
    );
  } finally {
    steering.release.resolve();
    operation.complete();
    clearFixtureQueues(fixture);
  }
}

it("refuses a queued /followup when its requester loses operator.write and says why in chat", async ({
  signal,
}) => {
  await refuseQueuedFollowupWhenRequesterLosesWrite(signal, {
    revokeValidation: false,
    idempotencyKey: "demoted-steer-bob-input",
  });
});

it("preserves opt-in strict refusal and admits an explicit fresh followup", async ({ signal }) => {
  const wait = <T>(pending: PromiseLike<T>) => withinTest(pending, signal);
  const waitForGate = (...args: Parameters<typeof awaitGateBeforeSettlement>) =>
    wait(awaitGateBeforeSettlement(...args));
  const refusal =
    "Someone else’s turn is still running, and collaborative steering is disabled. Your message wasn’t queued. Resend it as /followup <message> to run it afterward.\n\nAdmins can enable collaborative steering with messages.queue.allowCollaborativeSteering: true.";
  const steering = await createHumanSteeringFixture("strict", signal);
  const { fixture, operation, config, injected } = steering;
  const queueUi = createBroadcastPeer("queue-ui", true, { caps: ["chat-queue-status"] });
  const textClient = createBroadcastPeer("text-client", true);
  const audience = broadcastFor([queueUi, textClient]);
  vi.mocked(fixture.context.broadcast).mockImplementation(audience.broadcast);
  const dispatchActual = await loadRealChatDispatch();
  const dispatched = createDeferred();
  const followupId = "strict-steer-bob-explicit-followup";
  const queued = createDeferred();
  const followupDispatched = createDeferred();
  runtime.execute.mockRejectedValue(new Error("Refused input must not execute"));
  dispatchInboundMessageMock.mockImplementation((raw: unknown) => {
    const params = raw as DispatchParams;
    const isExplicitFollowup = params.replyOptions?.runId === followupId;
    if (isExplicitFollowup) {
      observeAdmission(params, queued, steering.settled);
    }
    return dispatchActual({ ...params, cfg: config }).finally(() => {
      (isExplicitFollowup ? followupDispatched : dispatched).resolve();
    });
  });
  try {
    expect((await fixture.send()).mock.calls[0]?.[1]).toMatchObject({ status: "started" });
    await wait(dispatched.promise);
    await rpcSourceTesting.get(fixture.params.idempotencyKey)?.input.settlement.promise;
    expect(injected).not.toHaveBeenCalled();
    expect(operation.result).toBeNull();
    expect(isRpcSourceQueued(rpcSourceTesting.get(fixture.params.idempotencyKey))).toBe(false);
    expect(runtime.execute).not.toHaveBeenCalled();
    expectChat(fixture, fixture.params.idempotencyKey, "final", [
      { type: "text", text: refusal, openclawStatusNotice: true },
    ]);
    expect(
      queueUi.frames.some((frame) =>
        JSON.stringify(frame.payload).includes("Someone else’s turn is still running"),
      ),
    ).toBe(true);
    const pending = await listSessionPendingInputs(fixture.scope);
    expect(pending).toMatchObject({
      total: 1,
      items: [
        { runId: fixture.params.idempotencyKey, state: "cancelled", endCause: "policy-refused" },
      ],
    });
    for (const clearCache of [false, true]) {
      if (clearCache) {
        fixture.context.dedupe.clear();
      }
      expect(await fixture.send()).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({
          code: "INVALID_REQUEST",
          details: { reason: "chat-input-cancelled", endCause: "policy-refused" },
        }),
      );
    }
    expect(runtime.execute).not.toHaveBeenCalled();
    expect((await listSessionPendingInputs(fixture.scope)).items).toEqual(pending.items);

    const answer = "Bob's explicit followup answered.";
    steering.execute(answer);
    const followupOutcome = createDeferred();
    const broadcast = vi.mocked(fixture.context.broadcast);
    const originalBroadcast = broadcast.getMockImplementation();
    broadcast.mockImplementation((event, payload, opts) => {
      const result = originalBroadcast?.call(fixture.context, event, payload, opts);
      if (
        event === "chat" &&
        isRecord(payload) &&
        payload.runId === followupId &&
        (payload.state === "delta" || payload.state === "final" || payload.state === "error")
      ) {
        followupOutcome.resolve();
      }
      return result;
    });
    config.tools = { ...config.tools, deny: ["write"] };
    setRuntimeConfigSnapshot(config, config);
    fixture.params.idempotencyKey = followupId;
    fixture.params.message = "/followup Answer Bob's separate request.";
    expect((await fixture.send()).mock.calls[0]?.[1]).toMatchObject({ status: "started" });
    await waitForGate(
      queued.promise,
      followupDispatched.promise,
      "Explicit followup did not queue",
    );
    await wait(followupDispatched.promise);
    await wait(followupOutcome.promise);
    expectChat(fixture, followupId, "delta", [
      {
        type: "text",
        text: "Your message is queued for a new turn after the current turn finishes. It hasn’t changed the work already in progress.",
      },
    ]);
    const queuedNotice = (frame: { payload: unknown }) =>
      JSON.stringify(frame.payload).includes("Your message is queued");
    expect(textClient.frames.filter(queuedNotice)).toHaveLength(1);
    expect(queueUi.frames.filter(queuedNotice)).toEqual([]);
    expect((await listSessionPendingInputs(fixture.scope)).items).toEqual([
      ...pending.items,
      expect.objectContaining({ runId: followupId, state: "queued" }),
    ]);
    expect(fixture.context.chatRunState.resolveBuffer(followupId).text).toBe("");
    const run = await steering.drain();
    expect(run.prompt).toContain("Answer Bob's separate request.");
    expect(run.prompt).not.toContain("/followup");
    steering.release.resolve();
    await wait(steering.settled.promise);
    await fixture.finishDispatch();
    expect(textClient.frames.filter(queuedNotice)).toHaveLength(1);
    expect(queueUi.frames.filter(queuedNotice)).toEqual([]);
    expectChat(fixture, followupId, "final", [{ type: "text", text: answer }]);
    expect(queueUi.frames.some((frame) => JSON.stringify(frame.payload).includes(answer))).toBe(
      true,
    );
    expect((await listSessionPendingInputs(fixture.scope)).items).toEqual(pending.items);
    fixture.params.idempotencyKey = "strict-steer-bob-input";
    fixture.params.message = "Raw follow-up awaiting approval.";
    fixture.context.dedupe.clear();
    rotateAgentEventLifecycleGeneration();
    expect(await fixture.send()).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        code: "INVALID_REQUEST",
        details: { reason: "chat-input-cancelled", endCause: "policy-refused" },
      }),
    );
    expect(runtime.execute).toHaveBeenCalledOnce();
    expect((await listSessionPendingInputs(fixture.scope)).items).toEqual(pending.items);
  } finally {
    steering.release.resolve();
    clearFixtureQueues(fixture);
    await fixture.cleanup();
  }
});

it("pauses a saved Goal when strict collaborative steering refuses its objective", async ({
  signal,
}) => {
  const { fixture, operation, config, injected } = await createHumanSteeringFixture(
    "strict",
    signal,
  );
  await using owned = fixture;
  const queueUi = createBroadcastPeer("goal-queue-ui", true, { caps: ["chat-queue-status"] });
  const audience = broadcastFor([queueUi]);
  vi.mocked(owned.context.broadcast).mockImplementation(audience.broadcast);
  const { queueMode: _queueMode, ...base } = owned.params;
  const request = {
    ...base,
    idempotencyKey: "strict-steer-bob-goal",
    message: "Verify the release checklist.",
    intent: { kind: "session-goal-start", version: 1, issuedAtMs: Date.now() } as const,
  };
  const dispatchActual = await loadRealChatDispatch();
  const dispatched = createDeferred<Awaited<ReturnType<typeof dispatchActual>>>();
  dispatchInboundMessageMock.mockImplementationOnce((raw: unknown) =>
    dispatchActual({ ...(raw as DispatchParams), cfg: config }).then(
      (result) => {
        dispatched.resolve(result);
        return result;
      },
      (error: unknown) => {
        dispatched.reject(error);
        throw error;
      },
    ),
  );
  const ack = await owned.send(undefined, undefined, request);
  expect(ack.mock.calls[0]?.[1]).toMatchObject({ status: "started" });
  const outcome = await withinTest(dispatched.promise, signal);
  await rpcSourceTesting.get(request.idempotencyKey)?.input.settlement.promise;
  expect(loadSessionEntry(owned.scope)?.goal).toMatchObject({
    status: "paused",
    objective: request.message,
    continuationTurns: 0,
  });
  expect(operation.result).toBeNull();
  expect(injected).not.toHaveBeenCalled();
  expect(outcome).toMatchObject({ collaborativeSteeringRefused: true });
  expectChat(owned, request.idempotencyKey, "final", [
    {
      type: "text",
      text: "The Goal was saved and paused. Its objective wasn’t sent because collaborative steering is disabled for someone else’s reply. Resume the Goal when the session is idle.",
      openclawStatusNotice: true,
    },
  ]);
  expect((await listSessionPendingInputs(owned.scope)).items).toEqual([
    expect.objectContaining({
      runId: request.idempotencyKey,
      state: "cancelled",
      endCause: "policy-refused",
    }),
  ]);
  await owned.finishDispatch();
  expect(runtime.execute).not.toHaveBeenCalled();
  expect(loadSessionEntry(owned.scope)?.goal?.status).toBe("paused");
});

it.for([false, true])(
  "preserves chat.send behind a direct announce (tool_authority_mismatch, cancel=%s)",
  async (cancel, { signal }) => {
    const wait = <T>(pending: PromiseLike<T>) => withinTest(pending, signal);
    const waitForGate = (...args: Parameters<typeof awaitGateBeforeSettlement>) =>
      wait(awaitGateBeforeSettlement(...args));
    const actualRuns = await vi.importActual<typeof runs>(
      "../../agents/embedded-agent-runner/runs.js",
    );
    const embeddedRuntime = await replyRunHelpers.loadEmbeddedAgentRuntime();
    const runtimeLoader = vi
      .spyOn(replyRunHelpers, "loadEmbeddedAgentRuntime")
      .mockResolvedValue({ ...embeddedRuntime, ...actualRuns });
    const fixture = await createFixture({ preserveContent: true });
    const { scope, context, params: sendParams, client } = fixture;
    const pendingStates = async () =>
      (await listSessionPendingInputs(scope)).items.map((input) => input.state);
    fixture.activeRun?.complete();
    sendParams.queueMode = "steer";
    sendParams.idempotencyKey = `direct-followup-tool_authority_mismatch-${cancel}`;
    runtime.execute.mockReset();

    const config = steeringConfig(fixture);
    const instance = createOperationalRunInstanceRef("announce:v1:synthetic-child");
    const authority = runAuthority.claimAgentRunDelegatedAuthority(instance);
    const requesterOrigin = captureRequesterOrigin({
      sessionKey: fixture.scope.sessionKey,
      operatorProfileId: fixture.client.authenticatedUserProfile?.profileId,
    })!;
    const injected = vi.fn(async () => {});
    const handle = {
      ...createEmbeddedRunHandle({
        runId: instance.runId,
        toolAuthorityFingerprint: "announce-tools",
        supportsTranscriptCommitWait: true,
      }),
      messageInjectionV2: { version: 2 as const, isAvailable: () => true, queueMessage: injected },
    };
    const queued = createDeferred();
    const dispatched = createDeferred();
    const settled = createDeferred();
    const stopped = createDeferred();
    const clearRun = context.chatRunState.clearRun;
    const clearStoppedRun = cancel
      ? vi.spyOn(context.chatRunState, "clearRun").mockImplementation((runId) => {
          clearRun(runId);
          if (runId === sendParams.idempotencyKey) {
            stopped.resolve();
          }
        })
      : undefined;
    let stop: Promise<void> | undefined;
    let broadcastsAtStop = 0;
    const consumed: string[] = [];
    let recorder: UserTurnTranscriptRecorder | undefined;
    const directGate = createEnteredGate();
    const cleanupGate = createEnteredGate();
    const dispatchActual = await loadRealChatDispatch();
    dispatchInboundMessageMock.mockImplementation((raw: unknown) => {
      const params = raw as DispatchParams;
      recorder = params.replyOptions?.userTurnTranscriptRecorder;
      observeAdmission(params, queued, settled);
      return dispatchActual({ ...params, cfg: config }).finally(() => {
        dispatched.resolve();
      });
    });
    runtime.execute.mockImplementation(async (params) => {
      const runId = await recordInput(params);
      consumed.push(params.followupRun.prompt);
      return successfulChatTurn(runId, "Followup answered.");
    });
    let command: Promise<void> | undefined;
    try {
      command = withSessionTurn(scope, async (operation) => {
        await withGatewayToolCallerIdentity(
          {
            agentId: scope.agentId,
            sessionKey: scope.sessionKey,
            operationalRunInstance: instance,
            embeddedRunToolAuthorityBinding: () => ({
              source: "attempt",
              requesterPrincipalKey: resolveRequesterPrincipalKey(requesterOrigin),
              acceptsRequesterOrigin: (incoming) =>
                hasSameRequesterOrigin(requesterOrigin, incoming),
              assertRegistrationActive: () => {},
              assertActive: () => {},
              project: () => "human-tools",
              projectAsync: async () => "human-tools",
            }),
          },
          () =>
            runs.attachActiveEmbeddedRun(
              scope.sessionId,
              handle,
              scope.sessionKey,
              undefined,
              scope.agentId,
              expectDefined(operation, "direct turn owner"),
            ),
        );
        await wait(directGate.wait());
        runs.detachActiveEmbeddedRun(scope.sessionId, handle);
        await wait(cleanupGate.wait());
      });
      void command.catch(() => {});
      await wait(directGate.entered);
      const directOwner = expectDefined(
        getSessionControllerOperation(scope.sessionKey),
        "direct command controller owner",
      );
      const ack = await fixture.send();
      expect(ack.mock.calls[0]?.[1]).toMatchObject({ status: "started" });
      await waitForGate(
        queued.promise,
        dispatched.promise,
        "Dispatch returned without queue custody",
      );
      expect(isRpcSourceQueued(rpcSourceTesting.get(sendParams.idempotencyKey))).toBe(true);
      await wait(dispatched.promise);
      expect(getSessionControllerOperation(scope.sessionKey)).toBe(directOwner);
      expect(consumed).toEqual([]);
      expect(injected).not.toHaveBeenCalled();
      if (cancel) {
        const abortParams = { sessionKey: scope.sessionKey, runId: sendParams.idempotencyKey };
        const respond = vi.fn<RespondFn>();
        stop = handleChatAbortRequest({
          params: abortParams,
          req: { type: "req", id: "stop-queued-input", method: "chat.abort", params: abortParams },
          client,
          context,
          respond,
          isWebchatConnect: () => true,
        });
        void stop.catch(() => {});
        await waitForGate(stopped.promise, stop, "Stop completed without clearing its chat buffer");
        broadcastsAtStop = vi.mocked(context.broadcast).mock.calls.length;
        await wait(stop);
        expect(respond).toHaveBeenCalledWith(true, {
          ok: true,
          aborted: true,
          runIds: [abortParams.runId],
        });
        await wait(settled.promise);
        await expectDefined(recorder, "queued input recorder").waitForPendingInputSettlement?.();
        expect(await pendingStates()).toEqual(["cancelled"]);
      }
      directGate.release();
      await wait(cleanupGate.entered);
      expect(getSessionControllerOperation(scope.sessionKey)).toBe(directOwner);
      expect(await pendingStates()).toEqual([cancel ? "cancelled" : "queued"]);
      expect(consumed).toEqual([]);
      cleanupGate.release();
      await command;
      if (cancel) {
        expect(consumed).toEqual([]);
        await fixture.finishDispatch();
        expect(vi.mocked(context.broadcast).mock.calls.slice(broadcastsAtStop)).not.toContainEqual(
          expect.objectContaining({
            0: "chat",
            1: expect.objectContaining({ runId: sendParams.idempotencyKey, state: "delta" }),
          }),
        );
        expect(
          context.chatRunState.runs.get(sendParams.idempotencyKey)?.releaseBufferAuthority,
        ).toBeUndefined();
        return;
      }
      await wait(settled.promise);
      expect(consumed).toEqual([expect.stringContaining(sendParams.message)]);
      expect((await listSessionPendingInputs(scope)).total).toBe(0);
    } finally {
      directGate.release();
      cleanupGate.release();
      try {
        runs.detachActiveEmbeddedRun(scope.sessionId, handle);
        runAuthority.releaseAgentRunDelegatedAuthority(authority);
        await command?.catch(() => {});
        clearFixtureQueues(fixture);
        await stop?.catch(() => {});
        await fixture.cleanup();
      } finally {
        clearStoppedRun?.mockRestore();
        runtimeLoader.mockRestore();
      }
    }
  },
);

it("delivers a steer fallback queued behind a running turn after read validation is revoked", async ({
  signal,
}) => {
  const wait = <T>(pending: PromiseLike<T>) => withinTest(pending, signal);
  const waitForGate = (...args: Parameters<typeof awaitGateBeforeSettlement>) =>
    wait(awaitGateBeforeSettlement(...args));
  const actualRuns = await vi.importActual<typeof runs>(
    "../../agents/embedded-agent-runner/runs.js",
  );
  const embeddedRuntime = await replyRunHelpers.loadEmbeddedAgentRuntime();
  const runtimeLoader = vi
    .spyOn(replyRunHelpers, "loadEmbeddedAgentRuntime")
    .mockResolvedValue({ ...embeddedRuntime, ...actualRuns });
  const fixture = await createFixture({ preserveContent: true });
  const { scope, params: sendParams } = fixture;
  fixture.activeRun?.complete();
  sendParams.queueMode = "steer";
  sendParams.idempotencyKey = "steer-fallback-validation-revoked";
  sendParams.message = "Answer this after the announce turn.";
  runtime.execute.mockReset();
  const config = steeringConfig(fixture);
  const instance = createOperationalRunInstanceRef("announce:v1:validation-child");
  const authority = runAuthority.claimAgentRunDelegatedAuthority(instance);
  const requesterOrigin = captureRequesterOrigin({
    sessionKey: fixture.scope.sessionKey,
    operatorProfileId: fixture.client.authenticatedUserProfile?.profileId,
  })!;
  const handle = {
    ...createEmbeddedRunHandle({
      runId: instance.runId,
      toolAuthorityFingerprint: "announce-tools",
      supportsTranscriptCommitWait: true,
    }),
    messageInjectionV2: {
      version: 2 as const,
      isAvailable: () => true,
      queueMessage: vi.fn(async () => {}),
    },
  };
  const queued = createDeferred();
  const dispatched = createDeferred();
  const settled = createDeferred();
  const consumed: string[] = [];
  const directGate = createEnteredGate();
  const cleanupGate = createEnteredGate();
  const dispatchActual = await loadRealChatDispatch();
  dispatchInboundMessageMock.mockImplementation((raw: unknown) => {
    const params = raw as DispatchParams;
    observeAdmission(params, queued, settled);
    return dispatchActual({ ...params, cfg: config }).finally(() => {
      dispatched.resolve();
    });
  });
  runtime.execute.mockImplementation(async (params) => {
    const runId = await recordInput(params);
    consumed.push(params.followupRun.prompt);
    return successfulChatTurn(runId, "Followup answered after revocation.");
  });
  let command: Promise<void> | undefined;
  try {
    command = withSessionTurn(scope, async (operation) => {
      await withGatewayToolCallerIdentity(
        {
          agentId: scope.agentId,
          sessionKey: scope.sessionKey,
          operationalRunInstance: instance,
          embeddedRunToolAuthorityBinding: () => ({
            source: "attempt",
            requesterPrincipalKey: resolveRequesterPrincipalKey(requesterOrigin),
            acceptsRequesterOrigin: (incoming) => hasSameRequesterOrigin(requesterOrigin, incoming),
            assertRegistrationActive: () => {},
            assertActive: () => {},
            project: () => "human-tools",
            projectAsync: async () => "human-tools",
          }),
        },
        () =>
          runs.attachActiveEmbeddedRun(
            scope.sessionId,
            handle,
            scope.sessionKey,
            undefined,
            scope.agentId,
            expectDefined(operation, "direct turn owner"),
          ),
      );
      await wait(directGate.wait());
      runs.detachActiveEmbeddedRun(scope.sessionId, handle);
      await wait(cleanupGate.wait());
    });
    void command.catch(() => {});
    await wait(directGate.entered);
    expect((await fixture.send()).mock.calls[0]?.[1]).toMatchObject({ status: "started" });
    await waitForGate(
      queued.promise,
      dispatched.promise,
      "Dispatch returned without queue custody",
    );
    await wait(dispatched.promise);
    expect((await listSessionPendingInputs(scope)).items).toMatchObject([
      { runId: sendParams.idempotencyKey, state: "queued" },
    ]);
    const revoked = revokeQueuedFollowupReadValidation(scope);
    expect(hasRevokedOpenClawAgentDatabaseValidation(revoked.database.path, revoked.initial)).toBe(
      true,
    );
    directGate.release();
    await wait(cleanupGate.entered);
    expect((await listSessionPendingInputs(scope)).items).toMatchObject([{ state: "queued" }]);
    cleanupGate.release();
    await command;
    await wait(settled.promise);
    expect(consumed).toEqual([expect.stringContaining(sendParams.message)]);
    expect(countUserTranscriptEntries(await loadTranscriptEvents(scope), sendParams.message)).toBe(
      1,
    );
    expect((await listSessionPendingInputs(scope)).total).toBe(0);
    expect(
      await listSessionPendingInputReceipts(scope, { runIds: [sendParams.idempotencyKey] }),
    ).toEqual([expect.objectContaining({ runId: sendParams.idempotencyKey, state: "consumed" })]);
    const history = await readChatHistory(fixture);
    expect(countUserTranscriptEntries(historyMessages(history), sendParams.message)).toBe(1);
  } finally {
    directGate.release();
    cleanupGate.release();
    try {
      runs.detachActiveEmbeddedRun(scope.sessionId, handle);
      runAuthority.releaseAgentRunDelegatedAuthority(authority);
      await command?.catch(() => {});
      clearFixtureQueues(fixture);
      await fixture.cleanup();
    } finally {
      runtimeLoader.mockRestore();
    }
  }
});

function revokeQueuedFollowupReadValidation(scope: Fixture["scope"]) {
  const database = openOpenClawAgentDatabase(toDatabaseOptions(resolveSqliteScope(scope)));
  const initial = getOpenClawAgentDatabaseValidationForTransfer(database);
  invalidateOpenClawAgentDatabaseValidation(database.path, "a maintenance write");
  refreshOpenClawAgentDatabaseSchema(database, () => {});
  return { database, initial };
}

function countUserTranscriptEntries(events: unknown, text: string) {
  const rows = Array.isArray(events)
    ? events
    : isRecord(events) && Array.isArray(events.messages)
      ? events.messages
      : [];
  return rows.filter((event) => {
    if (!isRecord(event)) {
      return false;
    }
    const message = isRecord(event.message) ? event.message : event;
    return message.role === "user" && JSON.stringify(message.content ?? message).includes(text);
  }).length;
}

function historyMessages(history: unknown) {
  return isRecord(history) && Array.isArray(history.messages) ? history.messages : [];
}

async function readChatHistory(fixture: Fixture) {
  await initializeSessionReadContext(fixture.context);
  const params = { sessionKey: fixture.scope.sessionKey };
  const respond = vi.fn<RespondFn>();
  await handleChatHistoryRequest({
    req: { type: "req", id: "history-current", method: "chat.history", params },
    method: "chat.history",
    params,
    respond,
    context: fixture.context,
    client: { ...fixture.client, connId: "history-current" },
    isWebchatConnect: () => true,
  });
  expect(respond.mock.calls[0]?.[0], JSON.stringify(respond.mock.calls[0]?.[2])).toBe(true);
  return respond.mock.calls[0]?.[1];
}

async function queueFollowupBehindActiveTurn(
  fixture: Fixture,
  signal: AbortSignal,
  options: { message: string; idempotencyKey: string },
) {
  const wait = <T>(pending: PromiseLike<T>) => withinTest(pending, signal);
  fixture.params.queueMode = "followup";
  fixture.params.idempotencyKey = options.idempotencyKey;
  fixture.params.message = options.message;
  const config = steeringConfig(fixture);
  const dispatchActual = await loadRealChatDispatch();
  const queued = createDeferred();
  const settled = createDeferred();
  const dispatched = createDeferred();
  dispatchInboundMessageMock.mockImplementation((raw: unknown) => {
    const params = raw as DispatchParams;
    observeAdmission(params, queued, settled);
    return dispatchActual({ ...params, cfg: config }).finally(() => dispatched.resolve());
  });
  expect((await fixture.send()).mock.calls[0]?.[1]).toMatchObject({ status: "started" });
  await wait(awaitGateBeforeSettlement(queued.promise, dispatched.promise, "Input did not queue"));
  await wait(dispatched.promise);
  expect(isRpcSourceQueued(rpcSourceTesting.get(options.idempotencyKey))).toBe(true);
  expect((await listSessionPendingInputs(fixture.scope)).items).toMatchObject([
    { runId: options.idempotencyKey, state: "queued" },
  ]);
  return { settled, dispatched, wait };
}

it("re-admits a queued followup once after agent DB read validation is revoked while it waits", async ({
  signal,
}) => {
  const fixture = await createFixture({
    active: true,
    sessionKey: "agent:main:dashboard:queued-validation-recovery",
    preserveContent: true,
  });
  const message = "/followup Answer this after the current turn.";
  const answer = "Queued followup answered after validation renewal.";
  runtime.execute.mockReset().mockImplementation(async (params) => {
    return successfulChatTurn(await recordInput(params), answer);
  });
  try {
    const { settled, wait } = await queueFollowupBehindActiveTurn(fixture, signal, {
      message,
      idempotencyKey: "queued-validation-recovery",
    });
    const revoked = revokeQueuedFollowupReadValidation(fixture.scope);
    expect(hasRevokedOpenClawAgentDatabaseValidation(revoked.database.path, revoked.initial)).toBe(
      true,
    );
    fixture.activeRun!.complete();
    await wait(settled.promise);
    await fixture.finishDispatch();
    expect(runtime.execute).toHaveBeenCalledOnce();
    expect(
      countUserTranscriptEntries(await loadTranscriptEvents(fixture.scope), fixture.params.message),
    ).toBe(1);
    expect(JSON.stringify(vi.mocked(fixture.context.broadcast).mock.calls)).toContain(answer);
    expect(
      await listSessionPendingInputReceipts(fixture.scope, {
        runIds: [fixture.params.idempotencyKey],
      }),
    ).toEqual([
      expect.objectContaining({ runId: fixture.params.idempotencyKey, state: "consumed" }),
    ]);
    expect((await listSessionPendingInputs(fixture.scope)).items).toEqual([]);
    expect(
      countUserTranscriptEntries(
        historyMessages(await readChatHistory(fixture)),
        fixture.params.message,
      ),
    ).toBe(1);
  } finally {
    fixture.activeRun?.complete();
    clearFixtureQueues(fixture);
    await fixture.cleanup();
  }
});

it("refuses a queued followup after validation revocation when the sender loses write access", async ({
  signal,
}) => {
  await refuseQueuedFollowupWhenRequesterLosesWrite(signal, {
    revokeValidation: true,
    idempotencyKey: "revoked-demoted-steer-bob-input",
  });
});

it("settles a queued followup as failed when the session incarnation changes after validation revocation", async ({
  signal,
}) => {
  const fixture = await createFixture({
    active: true,
    sessionKey: "agent:main:dashboard:queued-validation-incarnation",
    preserveContent: true,
  });
  runtime.execute.mockReset().mockImplementation(async (params) => {
    return successfulChatTurn(await recordInput(params), "Should not run.");
  });
  try {
    const { settled, dispatched } = await queueFollowupBehindActiveTurn(fixture, signal, {
      message: "/followup Keep this queued until the turn ends.",
      idempotencyKey: "queued-validation-incarnation",
    });
    revokeQueuedFollowupReadValidation(fixture.scope);
    await patchSessionEntryCore(fixture.scope, () => ({ sessionId: "replacement-incarnation" }));
    fixture.activeRun!.complete();
    void settled.promise.catch(() => undefined);
    void dispatched.promise.catch(() => undefined);
    await vi.waitFor(
      async () => {
        const receipts = await listSessionPendingInputReceipts(fixture.scope, {
          runIds: [fixture.params.idempotencyKey],
        });
        expect(receipts[0]).toMatchObject({
          runId: fixture.params.idempotencyKey,
          state: "pending",
          cancelled: true,
        });
      },
      { timeout: 10_000 },
    );
    expect(runtime.execute).not.toHaveBeenCalled();
    expect(JSON.stringify(await loadTranscriptEvents(fixture.scope))).not.toContain(
      fixture.params.message,
    );
    await vi.waitFor(
      async () =>
        expect(JSON.stringify(vi.mocked(fixture.context.broadcast).mock.calls)).toContain(
          "OpenClaw did not run your queued message. This chat changed before it could start.",
        ),
      { timeout: 10_000 },
    );
    const replacementHistory = await readChatHistory(fixture);
    expect(historyMessages(replacementHistory)).toEqual([]);
    expect(JSON.stringify(historyMessages(replacementHistory))).not.toContain(
      "OpenClaw did not run your queued message. This chat changed before it could start.",
    );
    expect(JSON.stringify(historyMessages(replacementHistory))).not.toContain(
      fixture.params.idempotencyKey,
    );
    expect(JSON.stringify(historyMessages(replacementHistory))).not.toContain(
      fixture.params.message,
    );
    await fixture.finishDispatch();
  } finally {
    fixture.activeRun?.complete();
    clearFixtureQueues(fixture);
    await fixture.cleanup();
  }
});
