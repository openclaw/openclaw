import path from "node:path";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { beforeEach, expect, it, vi } from "vitest";
import { createDeferred } from "../../test/helpers/promise.js";
import { createTestOperatorAuthority } from "../agents/admitted-run-context.test-support.js";
import { createEnteredGate, createTestCheckpoint } from "../agents/entered-gate.test-support.js";
import * as harnessHooks from "../agents/harness/hook-helpers.js";
import { loadRunReplyDispatchRuntime } from "../agents/prepared-run-reply-dispatch-runtime.js";
import { createAgentRunRestartAbortError } from "../agents/run-termination.js";
import type { dispatchInboundMessage } from "../auto-reply/dispatch.js";
import { formatAbortReplyText, tryFastAbortFromMessage } from "../auto-reply/reply/abort.js";
import * as sessionEvents from "../auto-reply/reply/session-event-handoff.js";
import {
  readSessionEventTargetPermissionCeiling,
  readSessionEventTargetTurnSender,
} from "../auto-reply/reply/session-event-target.js";
import { buildTestCtx } from "../auto-reply/reply/test-ctx.js";
import { getRequesterProfile } from "../auto-reply/requester-profile.js";
import { getRuntimeConfig } from "../config/config.js";
import { resolveStateDir } from "../config/paths.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import {
  appendSessionTranscriptReport,
  appendTranscriptMessage,
  listSessionPendingInputs,
  loadSessionEntryReadOnly,
  patchSessionEntryCore,
  replaceSessionEntry,
} from "../config/sessions/session-accessor.js";
import { prepareSqliteScope } from "../config/sessions/session-accessor.sqlite-scope.js";
import {
  captureSessionQueuedInputsForRestart,
  readSessionQueuedInputPage,
} from "../config/sessions/session-pending-input-history.js";
import * as pendingStore from "../config/sessions/session-pending-input-store.js";
import { interceptPendingInputWorker } from "../config/sessions/session-pending-input.test-support.js";
import { addSessionMember } from "../config/sessions/session-sharing-store.js";
import { loadSessionTranscriptEvents } from "../config/sessions/session-transcript-events.js";
import {
  getAgentEventLifecycleGeneration,
  rotateAgentEventLifecycleGeneration,
} from "../infra/agent-events.js";
import { GatewayOperatorAccessUnavailableError } from "../infra/operator-authority-error.js";
import { GatewayDispatchUnavailableError } from "../infra/restart-recovery-errors.js";
import { withPluginRuntimeGatewayContextResolver } from "../plugins/runtime/gateway-request-scope.js";
import {
  GatewayDrainingError,
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
} from "../process/gateway-work-admission.js";
import { createReplyOperation } from "../sessions/session-controller.operation.js";
import { getRpcSourceForGateway } from "../sessions/session-controller.rpc-sources.js";
import { captureSessionTarget } from "../sessions/session-controller.target.js";
import { createAgentDatabaseStartupObservation } from "../state/agent-database-startup-observation.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { setDisplayName, setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { useUserProfileCatalogForTest } from "../test-utils/user-profile-catalog.js";
import * as userTurn from "./agent-turn/agent-run-user-turn.js";
import * as sourceAdmission from "./agent-turn/agent-turn-source-admission.js";
import { prepareGatewayRecipientProfile } from "./expected-profile.js";
import { createMentionInbox } from "./mention-inbox.js";
import { readMentionInbox } from "./mention-inbox.test-support.js";
import { decodeQueuedOperatorRecoverySource } from "./operator-run-recovery-source.codec.js";
import * as operatorRecovery from "./operator-run-recovery.js";
import {
  createOperatorRecoveryFixture,
  pairedOperator,
  persistDevices,
} from "./operator-run-recovery.test-support.js";
import {
  continueSessionQueuedInputs,
  deliverUnreadSend,
  noticeUndeliveredSend,
} from "./queued-chat-inputs.js";
import * as inProcess from "./server-in-process-dispatch.js";
import { handleChatAbortRequest } from "./server-methods/chat-abort-handler.js";
import * as admissionCleanup from "./server-methods/chat-send-admission-cleanup.js";
import * as attachments from "./server-methods/chat-send-attachments.js";
import * as dashboardAuthority from "./server-methods/chat-send-dashboard-authority.js";
import {
  setClientProfile,
  useBrowserFollowupFixture,
} from "./server-methods/chat-send-pending-inputs.test-support.js";
import * as chatSession from "./server-methods/chat-send-session.js";
import { sessionAbortHandlers } from "./server-methods/sessions-abort.js";
import type { RespondFn } from "./server-methods/types.js";
import { GatewayRequestEntryLifetime } from "./server-request-entry.js";
import { workAdmissionUnavailableError } from "./server-request-lifecycle.js";
import * as resetService from "./session-reset-service.js";
import {
  persistRunningSessionsForRestart,
  resumeMarkedSessions,
} from "./session-restart-resume.js";
import { readSessionSendDeliveryAdmission } from "./session-send-delivery.js";
import {
  agentCommandMock,
  dispatchInboundMessageMock,
  installGatewayTestHooks,
} from "./test-helpers.js";

installGatewayTestHooks();
const createBrowserFollowupFixture = useBrowserFollowupFixture();
const prepareProfileCatalog = useUserProfileCatalogForTest();
beforeEach(() => prepareProfileCatalog());
type Fixture = Awaited<ReturnType<typeof createBrowserFollowupFixture>>;
type DispatchedInput = Parameters<typeof dispatchInboundMessage>[0];

function expectStarted(response: Awaited<ReturnType<Fixture["send"]>>) {
  expect(response).toHaveBeenCalledWith(
    true,
    expect.objectContaining({ status: "started" }),
    undefined,
    expect.anything(),
  );
}

async function createFixture(sessionKey?: string, scopes?: string[], creatorId?: string) {
  const profile = ensureProfileForEmail("queued-metadata-author@example.test");
  setDisplayName(profile.id, "Queued author");
  const fixture = await createBrowserFollowupFixture({
    preserveContent: true,
    sessionKey,
    createdActor: { type: "human", source: "profile", id: creatorId ?? profile.id },
  });
  setClientProfile(fixture.client, { ...profile, updatedAt: 1 }, "Queued author");
  const cfg = getRuntimeConfig();
  setRuntimeConfigSnapshot({
    ...cfg,
    gateway: {
      ...cfg.gateway,
      roles: {
        default: "administrator",
        definitions: {
          administrator: {
            agents: "*",
            scopes: ["operator.admin"],
            sessions: { others: "write" },
          },
          writer: { agents: "*", scopes: ["operator.write"], sessions: { others: "none" } },
        },
      },
    },
  });
  const source = await createOperatorRecoveryFixture({
    stateDir: resolveStateDir(),
    context: fixture.context,
    profileId: profile.id,
    config: getRuntimeConfig(),
    ...fixture.scope,
    scopes: scopes ?? ["operator.read", "operator.write", "operator.admin"],
    ...(scopes ? { clientInfo: { id: "cli" as const, mode: "cli" as const } } : {}),
    device: pairedOperator(),
  });
  Object.assign(fixture.client, source.client);
  fixture.client.internal!.operatorAccessAuthority = null;
  return { fixture, profile, source };
}

async function retireOriginalInputs(fixture: Fixture) {
  const captured = await captureSessionQueuedInputsForRestart(fixture.scope, [fixture.scope]);
  await persistRunningSessionsForRestart({ cfg: getRuntimeConfig() });
  rotateAgentEventLifecycleGeneration();
  await fixture.finishDispatch();
  fixture.context.dedupe.clear();
  dispatchInboundMessageMock.mockClear();
  const physical = await prepareSqliteScope(fixture.scope);
  if (!physical.path) {
    throw new Error("Expected the queued inputs' physical database");
  }
  return {
    queuedInputIds: captured.queuedInputIds,
    target: { ...fixture.scope, storePath: physical.path },
    signal: new AbortController().signal,
    assertCurrent() {},
  };
}

async function stopRecoveredInput(
  fixture: Fixture,
  runId: string | undefined,
  respond: RespondFn,
  target = fixture.scope,
  composer = false,
) {
  const method = composer ? "sessions.abort" : "chat.abort";
  const handler = composer ? sessionAbortHandlers[method]! : handleChatAbortRequest;
  const params = {
    ...(composer
      ? { key: target.sessionKey, agentId: target.agentId }
      : { sessionKey: target.sessionKey }),
    ...(runId ? { runId } : {}),
    userInitiated: true,
  };
  await handler({
    params,
    req: { type: "req", id: "stop-recovery", method, params },
    client: fixture.client,
    context: fixture.context,
    sessionMutationAuthorization: {
      admittedTarget: target,
      assertCurrent() {},
      assertTargetCurrent() {},
    },
    respond,
    isWebchatConnect: () => true,
  });
}

async function expectSavedStop(
  fixture: Fixture,
  runId: string,
  wholeSession = false,
  composer = false,
) {
  let atResponse: ReturnType<typeof listSessionPendingInputs> | undefined;
  const respond = vi.fn<RespondFn>(() => {
    atResponse = listSessionPendingInputs(fixture.scope);
  });
  await stopRecoveredInput(
    fixture,
    wholeSession ? undefined : runId,
    respond,
    fixture.scope,
    composer,
  );
  if (composer) {
    expect(respond).toHaveBeenCalledWith(
      true,
      { ok: true, status: "aborted", abortedRunId: runId },
      undefined,
      undefined,
    );
  } else {
    expect(respond).toHaveBeenCalledWith(true, { ok: true, aborted: true, runIds: [runId] });
  }
  const { items } = await expectDefined(atResponse, "Stop response");
  expect(items).toMatchObject([{ runId, state: "cancelled", endCause: "user-stop" }]);
  expect(items[0]?.message.display).not.toBe(false);
}

it("saves Stop before confirming a recovered message is cancelled despite a temporary lock", async ({
  signal,
}) => {
  const { fixture: created } = await createFixture();
  await using fixture = created;
  expectStarted(await fixture.send());
  const retained = await retireOriginalInputs(fixture);
  const runId = fixture.params.idempotencyKey;
  const entered = createTestCheckpoint();
  const release = createDeferred();
  const prepare = attachments.prepareChatSendAttachments;
  using cleanup = new DisposableStack();
  cleanup.use(
    vi.spyOn(attachments, "prepareChatSendAttachments").mockImplementationOnce(async (params) => {
      entered.resolve();
      await release.promise;
      return prepare(params);
    }),
  );
  const staged = createTestCheckpoint();
  const authorize = dashboardAuthority.createChatSendDashboardAuthority;
  cleanup.use(
    vi
      .spyOn(dashboardAuthority, "createChatSendDashboardAuthority")
      .mockImplementationOnce((params) => {
        staged.resolve();
        return authorize(params);
      }),
  );
  let locked = false;
  const prepareStore = pendingStore.preparePendingInputStore;
  cleanup.use(
    vi.spyOn(pendingStore, "preparePendingInputStore").mockImplementation(async (...args) => {
      const store = await prepareStore(...args);
      const mutate = store.mutate;
      store.mutate = async (...params) => {
        const [input] = params;
        if (locked && input.kind === "finish" && input.runId === runId) {
          release.resolve();
          await staged.waitBefore(replay, "Recovery did not restage the message", signal);
        }
        return mutate(...params);
      };
      return store;
    }),
  );
  cleanup.use(
    interceptPendingInputWorker((worker) => ({
      execute: async (command, options) => {
        if (
          !locked &&
          command.type === "session.pendingInputs.mutate" &&
          isRecord(command.input) &&
          command.input.kind === "finish" &&
          command.input.runId === runId
        ) {
          locked = true;
          throw Object.assign(new Error("database is locked"), { code: "SQLITE_BUSY" });
        }
        return worker.execute(command, options);
      },
    })),
  );
  const replay = continueSessionQueuedInputs(fixture.context, retained.target, retained);
  try {
    await entered.waitBefore(replay, "Recovery did not start", signal);
    await expectSavedStop(fixture, runId);
    expect(locked).toBe(true);
  } finally {
    release.resolve();
    await replay;
    await fixture.finishDispatch();
  }
  expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
});

const recoveryModes = [
  "limited",
  "rewritten reset",
  "revoked",
  "consumed",
  "delivered",
  "unsupported",
  "legacy",
  "stopped",
  "early Stop",
  "reconnected Stop",
  "registered exact Stop",
  "registered session Stop",
  "registered composer Stop",
  "retired exact Stop",
  "retired session Stop",
  "retired channel Stop",
  "session Stop",
  "channel Stop",
  "waiting Stop",
  "unsaved Stop",
  "racing Stop",
  "clearing before registration",
];

it.each(recoveryModes)(
  "recovers only an unconsumed CLI agent input under its accepted source: %s",
  async (mode) => {
    const rewrite = mode === "rewritten reset";
    const registeredStop = mode.startsWith("registered ");
    const reconnect = registeredStop || mode === "reconnected Stop" || mode === "early Stop";
    const scopes = rewrite
      ? ["operator.admin"]
      : reconnect
        ? ["operator.write"]
        : ["operator.read", "operator.write"];
    const owner = registeredStop ? ensureProfileForEmail("creator@example.test") : undefined;
    const {
      fixture: created,
      source,
      profile,
    } = await createFixture(
      mode === "limited"
        ? "agent:main:dashboard:".padEnd(513, "a")
        : "agent:main:dashboard:agent-queue",
      scopes,
      owner?.id,
    );
    await using fixture = created;
    const otherMember = { ...fixture.client, connId: "other-member" };
    if (owner) {
      const member = ensureProfileForEmail("member@example.test");
      expect(loadSessionEntryReadOnly(fixture.scope)?.createdActor).toMatchObject({ id: owner.id });
      for (const identityId of [profile.id, member.id]) {
        await addSessionMember(fixture.scope, { identityId, addedBy: owner.id });
      }
      setClientProfile(otherMember, member);
    }
    const runId = "queued-cli-agent";
    const message = rewrite
      ? "/reset the counter"
      : "/stop\n\n  Cafe\u0301  \u001b[31mred\u001b[0m\n\tlast line";
    const submitted = rewrite ? "ordinary input" : message;
    using reset = vi.spyOn(resetService, "performGatewaySessionReset");
    using hook = vi.spyOn(harnessHooks, "runAgentHarnessBeforeMessageWriteHook");
    if (rewrite) {
      hook.mockImplementationOnce(({ message: original }) =>
        original.role === "user" ? { ...original, content: message } : original,
      );
    }
    const turn = await userTurn.prepareAgentRunUserTurn({
      request: {
        message: submitted,
        idempotencyKey: runId,
        sessionKey: fixture.scope.sessionKey,
        deliver: mode === "delivered",
        thinking: "high",
        timeout: 17,
        ...(mode === "unsupported" ? { extraSystemPrompt: "Only this turn" } : {}),
      },
      client: fixture.client,
      context: fixture.context,
      cfg: getRuntimeConfig(),
      admittedOperatorAuthority: source.sourceAuthority,
      admittedSessionId: fixture.scope.sessionId,
      sessionEntry: source.entry,
      resolvedSessionKey: fixture.scope.sessionKey,
      activeSessionAgentId: fixture.scope.agentId,
      message: submitted,
      effectiveTranscriptInputText: submitted,
      runId,
      images: [],
      offloadedRefs: [],
      senderIsOwner: false,
      suppressVisibleSessionEffects: false,
      requestedPromptPersistenceSuppression: false,
      canUseInternalRuntimeHandoff: false,
      onUserTurnMediaPersisted() {},
      assertCurrent() {},
    });
    if (mode === "consumed") {
      await turn.recorder!.persistApproved();
      expect(turn.recorder!.isPendingInputConsumed?.()).toBe(true);
    }
    await userTurn.releasePreparedAgentRunUserTurn(
      turn,
      "interrupted",
      AbortSignal.abort(createAgentRunRestartAbortError()),
    );
    const retained = await retireOriginalInputs(fixture);
    if (reconnect) {
      fixture.client.connId = "reconnected";
    } else {
      fixture.client.connect.scopes = ["operator.admin"];
    }
    if (mode === "revoked") {
      persistDevices(resolveStateDir(), [], "both");
    }
    if (mode === "legacy") {
      openOpenClawAgentDatabase({ agentId: fixture.scope.agentId, path: retained.target.storePath })
        .db.prepare("UPDATE session_pending_inputs SET origin_source_json = NULL WHERE run_id = ?")
        .run(runId);
    }
    using warn = vi.spyOn(fixture.context.logGateway, "warn");
    fixture.context.loadReplyDispatchRuntime = (params) =>
      loadRunReplyDispatchRuntime({ ...params, config: getRuntimeConfig() });
    const send = inProcess.dispatchGatewayRequestInProcess;
    using dispatch = vi
      .spyOn(inProcess, "dispatchGatewayRequestInProcess")
      .mockImplementation((method, request, options) =>
        send(method, request, { ...options, expectFinal: true }),
      );
    agentCommandMock.mockClear().mockImplementationOnce(async (input) => {
      await input.userTurnTranscriptRecorder?.persistApproved();
    });
    if (mode === "clearing before registration") {
      const gate = createEnteredGate();
      const register = sourceAdmission.registerAgentTurnSourceAdmission;
      using registration = vi
        .spyOn(sourceAdmission, "registerAgentTurnSourceAdmission")
        .mockImplementationOnce(async (args) => {
          await gate.hold();
          return register(args);
        });
      let clearing = false;
      const replay = continueSessionQueuedInputs(fixture.context, retained.target, {
        ...retained,
        assertCurrent() {
          if (clearing) {
            throw new Error("Clearing preserved queue");
          }
        },
      });
      try {
        await gate.waitForEntry(replay, "Agent replay did not reach registration");
        clearing = true;
      } finally {
        gate.release();
        await expect(replay).rejects.toThrow("Clearing preserved queue");
      }
      expect(registration).toHaveBeenCalledTimes(1);
      await continueSessionQueuedInputs(fixture.context, retained.target, {
        ...retained,
        endCause: "user-stop",
      });
      await fixture.finishDispatch();
      expect(agentCommandMock).not.toHaveBeenCalled();
      expect((await listSessionPendingInputs(fixture.scope)).items).toMatchObject([
        { runId, state: "cancelled", endCause: "user-stop" },
      ]);
      return;
    }
    if (mode === "stopped" || mode.endsWith(" Stop")) {
      const gate = createEnteredGate();
      using cleanup = new DisposableStack();
      if (registeredStop) {
        const retain = sourceAdmission.retainAgentTurnOperatorRun;
        cleanup
          .use(vi.spyOn(sourceAdmission, "retainAgentTurnOperatorRun"))
          .mockImplementationOnce(async (args) => {
            await gate.hold();
            return retain(args);
          });
      } else if (reconnect || mode === "racing Stop" || mode === "retired exact Stop") {
        const register = sourceAdmission.registerAgentTurnSourceAdmission;
        cleanup
          .use(vi.spyOn(sourceAdmission, "registerAgentTurnSourceAdmission"))
          .mockImplementationOnce(async (args) => {
            await gate.hold();
            return register(args);
          });
      } else {
        const prepare = userTurn.prepareAgentRunUserTurn;
        cleanup
          .use(vi.spyOn(userTurn, "prepareAgentRunUserTurn"))
          .mockImplementationOnce(async (args) => {
            await gate.hold();
            return prepare(args);
          });
      }
      const { sessionKey, sessionId, storePath, agentId } = fixture.scope;
      const { resolveGatewayContext } = fixture.context;
      const stopChannel = () =>
        withPluginRuntimeGatewayContextResolver(resolveGatewayContext, () =>
          tryFastAbortFromMessage({
            cfg: { ...getRuntimeConfig(), session: { store: storePath } },
            ctx: buildTestCtx({
              CommandBody: "/stop",
              RawBody: "/stop",
              CommandAuthorized: true,
              Provider: "telegram",
              Surface: "telegram",
              From: "telegram:123",
              To: "telegram:123",
              SessionKey: sessionKey,
            }),
          }),
        );
      const running =
        mode === "session Stop" ||
        mode === "waiting Stop" ||
        mode === "unsaved Stop" ||
        mode === "racing Stop"
          ? withPluginRuntimeGatewayContextResolver(resolveGatewayContext, () =>
              createReplyOperation({
                ...fixture.scope,
                resetTriggered: false,
                target: captureSessionTarget({
                  storeScope: storePath,
                  sessionKey,
                  agentId,
                  incarnation: sessionId,
                }),
              }),
            )
          : undefined;
      running?.attachBackend({
        kind: "embedded",
        runId: "running-turn",
        cancel: vi.fn(),
        isStreaming: () => true,
      });
      const replay = continueSessionQueuedInputs(fixture.context, retained.target, retained);
      try {
        await gate.waitForEntry(replay, "Agent replay did not reach input preparation");
        if (mode === "early Stop") {
          const other = { ...fixture.client };
          setClientProfile(other, { id: "other-sender", updatedAt: 1 });
          for (const [client, target] of [
            [other, fixture.scope],
            [fixture.client, { ...fixture.scope, sessionKey: "agent:main:other" }],
            [fixture.client, { ...fixture.scope, sessionId: "new-session" }],
          ] as const) {
            const respond = vi.fn<RespondFn>();
            await stopRecoveredInput({ ...fixture, client }, runId, respond, target);
            expect(respond).toHaveBeenCalledWith(
              false,
              undefined,
              expect.objectContaining({ code: "INVALID_REQUEST" }),
            );
          }
          expect((await listSessionPendingInputs(fixture.scope)).items).toMatchObject([
            { runId, state: "queued" },
          ]);
          fixture.client.connect.scopes = ["operator.admin"];
        }
        if (mode === "waiting Stop" || mode === "unsaved Stop" || mode === "racing Stop") {
          const racing = mode === "racing Stop";
          const register = async () => {
            gate.release();
            await vi.waitFor(() =>
              expect(getRpcSourceForGateway(runId, resolveGatewayContext)?.input.phase).toBe(
                "waiting",
              ),
            );
          };
          if (racing) {
            fixture.client.connect.scopes = ["operator.admin"];
          } else {
            await register();
          }
          const write = pendingStore.preparePendingInputStore;
          using saving = vi.spyOn(pendingStore, "preparePendingInputStore");
          saving.mockImplementationOnce(async (...args: Parameters<typeof write>) => {
            if (racing) {
              await register();
            } else {
              running?.complete();
            }
            if (mode === "unsaved Stop") {
              throw new Error("Stop write failed");
            }
            return await write(...args);
          });
          const respond = vi.fn<RespondFn>();
          const stop = stopRecoveredInput(fixture, racing ? runId : undefined, respond);
          if (mode === "unsaved Stop") {
            await expect(stop).rejects.toThrow("Stop write failed");
            expect(respond).not.toHaveBeenCalled();
          } else {
            await stop;
            expect(respond).toHaveBeenCalledWith(true, {
              ok: true,
              aborted: true,
              runIds: [runId],
            });
            expect((await listSessionPendingInputs(fixture.scope)).items).toMatchObject([
              { runId, state: "cancelled", endCause: "user-stop" },
            ]);
          }
        } else if (registeredStop) {
          expect(getRpcSourceForGateway(runId, resolveGatewayContext)).toBeDefined();
          const composer = mode === "registered composer Stop";
          const wholeSession = composer || mode === "registered session Stop";
          const denied = vi.fn<RespondFn>();
          await stopRecoveredInput(
            { ...fixture, client: otherMember },
            wholeSession ? undefined : runId,
            denied,
            fixture.scope,
            composer,
          );
          expect(denied.mock.calls[0]?.slice(0, 3)).toEqual([
            false,
            undefined,
            expect.objectContaining({ message: "unauthorized" }),
          ]);
          expect((await listSessionPendingInputs(fixture.scope)).items).toMatchObject([
            { runId, state: "queued" },
          ]);
          await expectSavedStop(fixture, runId, wholeSession, composer);
        } else if (mode === "reconnected Stop") {
          await expectSavedStop(fixture, runId);
        } else if (mode.startsWith("retired ")) {
          const prepare = pendingStore.preparePendingInputStore;
          using store = vi
            .spyOn(pendingStore, "preparePendingInputStore")
            .mockImplementationOnce(async (...args) => {
              const pending = await prepare(...args);
              const mutate = pending.mutate;
              pending.mutate = async (...params) => {
                const receipt = await mutate(...params);
                expect(receipt.withdrawnInputId).toBeDefined();
                gate.release();
                await replay;
                return receipt;
              };
              return pending;
            });
          if (mode === "retired channel Stop") {
            const stopped = await stopChannel();
            expect(store).toHaveBeenCalled();
            expect(stopped.handled).toBe(true);
            expect(formatAbortReplyText(stopped)).toBe("⚙️ Cancelled 1 queued message.");
          } else {
            const respond = vi.fn<RespondFn>();
            await stopRecoveredInput(
              fixture,
              mode === "retired exact Stop" ? runId : undefined,
              respond,
            );
            expect(store).toHaveBeenCalled();
            expect(respond).toHaveBeenCalledWith(true, {
              ok: true,
              aborted: true,
              runIds: [runId],
            });
          }
        } else if (mode === "channel Stop") {
          const registered = expectDefined(
            getRpcSourceForGateway(runId, resolveGatewayContext),
            "registered replay",
          );
          const stopped = await stopChannel();
          expect(stopped.handled).toBe(true);
          expect(registered.input.abortSignal.aborted).toBe(true);
          expect((await listSessionPendingInputs(fixture.scope)).items).toMatchObject([
            { runId, state: "cancelled", endCause: "user-stop" },
          ]);
        } else {
          const wholeSession = mode === "session Stop";
          const waiting = getRpcSourceForGateway(runId, resolveGatewayContext);
          const respond = vi.fn<RespondFn>();
          using failure = vi.spyOn(pendingStore, "preparePendingInputStore");
          failure.mockRejectedValueOnce(new Error("Stop write failed"));
          await expect(
            stopRecoveredInput(fixture, wholeSession ? undefined : runId, respond),
          ).rejects.toThrow("Stop write failed");
          expect(respond).not.toHaveBeenCalled();
          if (running) {
            expect(running.abortSignal.aborted).toBe(true);
            expect(waiting?.input.abortSignal.aborted).toBe(true);
          } else {
            await expectSavedStop(fixture, runId);
          }
        }
      } finally {
        running?.complete();
        gate.release();
        await replay;
      }
      expect(agentCommandMock).not.toHaveBeenCalled();
      if (mode === "session Stop" || mode === "unsaved Stop") {
        return;
      }
      const next = await retireOriginalInputs(fixture);
      await continueSessionQueuedInputs(fixture.context, next.target, next);
      await fixture.finishDispatch();
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(agentCommandMock).not.toHaveBeenCalled();
      return;
    }
    await continueSessionQueuedInputs(fixture.context, retained.target, retained);
    await fixture.finishDispatch();
    if (!rewrite && mode !== "limited" && mode !== "consumed") {
      expect(dispatch).not.toHaveBeenCalled();
      expect((await listSessionPendingInputs(fixture.scope)).items).toMatchObject([
        { state: "cancelled", endCause: mode === "revoked" ? "revoked" : "restart-unrecoverable" },
      ]);
      if (mode === "legacy") {
        expect(warn).toHaveBeenCalledWith(
          expect.stringContaining(
            `Queued input ${runId} was not sent after restart: Error: Queued input has no original operator source`,
          ),
        );
      }
      return;
    }
    if (mode === "consumed") {
      expect(dispatch).not.toHaveBeenCalled();
    } else {
      expect(dispatch).toHaveBeenCalledExactlyOnceWith(
        "agent",
        expect.objectContaining({
          message,
          idempotencyKey: runId,
          thinking: "high",
          timeout: 17,
          deliver: false,
          replyChannel: "webchat",
        }),
        expect.objectContaining({
          client: expect.objectContaining({ connect: expect.objectContaining({ scopes }) }),
        }),
      );
      expect(reset).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalled();
      expect(agentCommandMock).toHaveBeenCalledTimes(1);
      if (rewrite) {
        expect(agentCommandMock.mock.calls[0]?.[0].message).toContain(message);
      }
    }
    expect(
      fixture
        .readTranscript()
        .filter((row) => JSON.stringify(row).includes(JSON.stringify(message))),
    ).toHaveLength(1);
  },
);

it("retains a recording queued before destinations were saved for an explicit resend", async () => {
  const created = await createFixture();
  await using fixture = created.fixture;
  expectStarted(await fixture.send());
  const retained = await retireOriginalInputs(fixture);
  const inputId = retained.queuedInputIds[0]!;
  const database = openOpenClawAgentDatabase({
    agentId: fixture.scope.agentId,
    path: retained.target.storePath,
  });
  const media = [{ url: "media://inbound/mic.wav", contentType: "audio/wav", nativeAudio: true }];
  database.db
    .prepare(
      "UPDATE session_pending_inputs SET message_json = json_set(message_json, '$.__openclaw.media', json(?)) WHERE input_id = ?",
    )
    .run(JSON.stringify(media), inputId);

  await continueSessionQueuedInputs(fixture.context, retained.target, retained);
  await fixture.finishDispatch();
  expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
  expect((await listSessionPendingInputs(fixture.scope)).items).toMatchObject([
    {
      id: inputId,
      state: "cancelled",
      endCause: "restart-unrecoverable",
      message: { __openclaw: { media } },
    },
  ]);
});

// Only a message the restart dropped before it ran may claim "not delivered".
it.each([
  ["restart-unrecoverable", "inter_session", false, 1],
  ["failed", "inter_session", false, 0],
  ["restart-unrecoverable", "external_user", false, 0],
  // The sender was reset after it sent: the new conversation is not told.
  ["restart-unrecoverable", "inter_session", true, 0],
] as const)(
  "tells the sessions_send sender only about a dropped message: %s, %s, reset %s",
  async (endCause, kind, senderReset, notices) => {
    const created = await createFixture();
    await using fixture = created.fixture;
    expectStarted(await fixture.send());
    const retained = await retireOriginalInputs(fixture);
    openOpenClawAgentDatabase({ agentId: fixture.scope.agentId, path: retained.target.storePath })
      .db.prepare(
        "UPDATE session_pending_inputs SET message_json = json_set(message_json, '$.provenance', json(?)) WHERE input_id = ?",
      )
      .run(
        JSON.stringify({
          kind,
          sourceTool: "sessions_send",
          sourceSessionKey: fixture.scope.sessionKey,
        }),
        retained.queuedInputIds[0]!,
      );
    if (senderReset) {
      // A reset or /new restarts sessionStartedAt after the message was accepted.
      await patchSessionEntryCore(retained.target, () => ({ sessionStartedAt: Date.now() + 1 }));
    }

    await continueSessionQueuedInputs(fixture.context, retained.target, { ...retained, endCause });
    if (senderReset) {
      const sourceSessionKey = fixture.scope.sessionKey;
      expect(fixture.context.logGateway.warn).toHaveBeenCalledWith(
        `Queued message ${fixture.params.idempotencyKey} from ${sourceSessionKey} to ${retained.target.sessionKey} was dropped at restart, and its sending chat no longer exists or was reset.`,
      );
      await noticeUndeliveredSend(fixture.context, retained.target, {
        provenance: { kind, sourceTool: "sessions_send", sourceSessionKey },
        inputId: retained.queuedInputIds[0]!,
        runId: "uncertain",
        acceptedAt: 1,
        unconfirmed: true,
      });
      expect(fixture.context.logGateway.warn).toHaveBeenCalledWith(
        `Message uncertain from ${sourceSessionKey} may not have been delivered, and its sending chat no longer exists or was reset.`,
      );
    }
    if (notices === 1) {
      // A crash after the notice, then an unrelated note, then recovery again: still one notice.
      await appendSessionTranscriptReport(retained.target, {
        kind: "custom",
        customTypes: ["openclaw.system-note"],
        selectReport: () => ({
          customType: "openclaw.system-note",
          content: "Other",
          display: true,
        }),
      });
      openOpenClawAgentDatabase({ agentId: fixture.scope.agentId, path: retained.target.storePath })
        .db.prepare(
          "UPDATE session_pending_inputs SET state = 'queued', end_cause = NULL WHERE input_id = ?",
        )
        .run(retained.queuedInputIds[0]!);
      await continueSessionQueuedInputs(fixture.context, retained.target, {
        ...retained,
        endCause,
      });
    }
    const events = await loadSessionTranscriptEvents(retained.target);
    expect(
      events.filter((event) => JSON.stringify(event).includes('"restart-undelivered-send"')),
    ).toEqual(Array.from({ length: notices }, () => expect.objectContaining({ display: false })));
    expect((await listSessionPendingInputs(fixture.scope)).items).toMatchObject([
      { state: "cancelled", endCause },
    ]);
  },
);

it.each([
  { sender: "unchanged", endCause: undefined },
  { sender: "without access", endCause: "revoked" },
  { sender: "deleted", endCause: "restart-unrecoverable" },
  { sender: "reset", endCause: "restart-unrecoverable" },
])(
  "runs a queued message from another session after the restart only when its sender is unchanged: $sender",
  async ({ sender, endCause }) => {
    const created = await createFixture();
    await using fixture = created.fixture;
    expectStarted(await fixture.send());
    const retained = await retireOriginalInputs(fixture);
    const inputId = retained.queuedInputIds[0]!;
    const provenance = {
      kind: "inter_session",
      sourceTool: "sessions_send",
      sourceSessionKey:
        sender === "deleted" ? "agent:main:deleted-sender" : fixture.scope.sessionKey,
    };
    openOpenClawAgentDatabase({ agentId: fixture.scope.agentId, path: retained.target.storePath })
      .db.prepare(
        "UPDATE session_pending_inputs SET message_json = json_remove(json_set(message_json, '$.provenance', json(?), '$.__openclaw.requesterOrigin', json(?)), '$.__openclaw.senderIdentity'), origin_source_json = json_set(origin_source_json, '$.permissionCeiling', 'read-only') WHERE input_id = ?",
      )
      .run(
        JSON.stringify(provenance),
        JSON.stringify({
          sessionKey: fixture.scope.sessionKey,
          messageProvider: "webchat",
          senderId: "visitor-7",
        }),
        inputId,
      );
    if (sender === "without access") {
      persistDevices(resolveStateDir(), [], "both");
    }
    if (sender === "reset") {
      await patchSessionEntryCore(retained.target, () => ({ sessionStartedAt: Date.now() + 1 }));
    }
    using enqueue = vi.spyOn(sessionEvents, "enqueueSessionEventForHost").mockReturnValue({
      id: "recovered-message",
      cancel: () => false,
      accepted: Promise.resolve({ ok: true }),
      settled: Promise.resolve({ status: "completed", executionStarted: true, delivered: false }),
    });

    await continueSessionQueuedInputs(fixture.context, retained.target, retained);

    expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
    expect(enqueue).toHaveBeenCalledTimes(endCause ? 0 : 1);
    if (!endCause) {
      const [text, options] = enqueue.mock.calls[0]!;
      expect(text).toBe(fixture.params.message);
      expect(options).toMatchObject({
        deliver: false,
        recoverQueuedInput: { input_id: inputId },
        recoveredInputProvenance: provenance,
      });
      expect(readSessionEventTargetPermissionCeiling(options.expectedTarget!)).toBe("read-only");
      expect(readSessionEventTargetTurnSender(options.expectedTarget!)).toMatchObject({
        senderId: "visitor-7",
      });
      return;
    }
    expect((await listSessionPendingInputs(fixture.scope)).items).toMatchObject([
      { id: inputId, state: "cancelled", endCause },
    ]);
    const events = await loadSessionTranscriptEvents(retained.target);
    expect(
      events.filter((event) => JSON.stringify(event).includes('"restart-undelivered-send"')),
    ).toHaveLength(sender === "without access" ? 1 : 0);
  },
);

it("tells the global chat of the agent that sent a queued message when its access is gone", async () => {
  const created = await createFixture();
  await using fixture = created.fixture;
  const sending = {
    agentId: "reviewer",
    sessionKey: "global",
    storePath: path.join(resolveStateDir(), "global-senders", "reviewer", "sessions.json"),
    sessionId: "reviewer-global",
  };
  await replaceSessionEntry(sending, { sessionId: sending.sessionId, updatedAt: 1 });
  expectStarted(await fixture.send());
  const retained = await retireOriginalInputs(fixture);
  openOpenClawAgentDatabase({ agentId: fixture.scope.agentId, path: retained.target.storePath })
    .db.prepare(
      "UPDATE session_pending_inputs SET message_json = json_remove(json_set(message_json, '$.provenance', json(?), '$.__openclaw.replyRecipient', json(?)), '$.__openclaw.senderIdentity') WHERE input_id = ?",
    )
    .run(
      JSON.stringify({
        kind: "inter_session",
        sourceTool: "sessions_send",
        sourceSessionKey: "global",
      }),
      JSON.stringify({ agentId: "reviewer", sessionKey: "global" }),
      retained.queuedInputIds[0]!,
    );
  persistDevices(resolveStateDir(), [], "both");
  const cfg = structuredClone(getRuntimeConfig());
  cfg.session = {
    ...cfg.session,
    scope: "global",
    store: path.join(resolveStateDir(), "global-senders", "{agentId}", "sessions.json"),
  };
  cfg.agents = { ...cfg.agents, entries: { ...cfg.agents?.entries, main: {}, reviewer: {} } };
  setRuntimeConfigSnapshot(cfg);
  fixture.context.getRuntimeConfig = () => cfg;

  await continueSessionQueuedInputs(fixture.context, retained.target, retained);

  const events = await loadSessionTranscriptEvents(sending);
  expect(
    events.filter((event) => JSON.stringify(event).includes('"restart-undelivered-send"')),
  ).toHaveLength(1);
});

it("restores participation and literal commands from durable restart custody", async () => {
  const created = await createFixture("agent:main:dashboard:participation-queue");
  await using fixture = created.fixture;
  const cfg = structuredClone(getRuntimeConfig());
  cfg.gateway!.roles!.definitions.participant = {
    agents: "*",
    scopes: ["operator.sessions.read"],
    sessions: {
      others: "invited",
      maxInvitedAccess: "send",
      invitedTools: ["read", "sessions_list"],
      invitedPermission: "guarded",
    },
  };
  setRuntimeConfigSnapshot(cfg);
  fixture.context.getRuntimeConfig = () => cfg;
  const participant = ensureProfileForEmail("queued-participant@example.test");
  setUserProfileRole(participant.id, "participant");
  const principal = await createOperatorRecoveryFixture({
    stateDir: resolveStateDir(),
    context: fixture.context,
    profileId: participant.id,
    config: cfg,
    sessionKey: "agent:main:unrelated-principal",
    scopes: ["operator.sessions.read"],
    device: pairedOperator(),
  });
  Object.assign(fixture.client, principal.client);
  fixture.client.internal!.operatorAccessAuthority = null;
  await addSessionMember(fixture.scope, {
    identityId: participant.id,
    addedBy: created.profile.id,
    access: "send",
  });
  fixture.params.message = "/stop";
  expectStarted(await fixture.send(undefined, {}));
  const retained = await retireOriginalInputs(fixture);
  const rows = (await readSessionQueuedInputPage(retained.target)).rows;
  expect(rows).toHaveLength(1);
  expect(JSON.parse(rows[0]!.message_json)["__openclaw"]?.participationCeiling).toBeUndefined();
  const source = decodeQueuedOperatorRecoverySource(JSON.parse(rows[0]!.origin_source_json!));
  expect(source).toMatchObject({
    kind: "gateway",
    snapshot: {
      version: 2,
      participationCeiling: { profileId: participant.id, tools: ["read", "sessions_list"] },
    },
  });
  if (source.kind !== "gateway") {
    throw new Error("expected retained gateway source");
  }
  const ceiling = source.snapshot.participationCeiling;
  dispatchInboundMessageMock.mockImplementation(async (input) => {
    expect(input.replyOptions).toMatchObject({
      operatorAuthority: { participationCeiling: ceiling },
      queueModeOverride: "followup",
    });
    expect(input.ctx).toMatchObject({
      CommandInterpretationSuppressed: true,
      CommandAuthorized: false,
    });
    expect(input.ctx.ApprovalReviewerDeviceId).toBeUndefined();
    await input.replyOptions?.userTurnTranscriptRecorder?.persistApproved();
    return {};
  });
  await continueSessionQueuedInputs(fixture.context, retained.target, retained);
  await fixture.finishDispatch();
  expect(dispatchInboundMessageMock).toHaveBeenCalledOnce();
  expect(JSON.stringify(fixture.readTranscript())).not.toContain("participationCeiling");
});

it("retains each accepted input's scope ceiling when the same person sends through another source", async () => {
  const created = await createFixture();
  await using fixture = created.fixture;
  const entryLifetime = new GatewayRequestEntryLifetime();
  fixture.context.requestEntryLifetime = entryLifetime;
  fixture.client.connect.scopes = ["operator.read", "operator.write"];
  expectStarted(await fixture.send(undefined, {}));
  fixture.client.connect.scopes = ["operator.admin"];
  expectStarted(
    await fixture.send(
      undefined,
      {},
      {
        ...fixture.params,
        idempotencyKey: "independent-admin-input",
      },
    ),
  );
  entryLifetime.beginClose();
  const retained = await retireOriginalInputs(fixture);
  fixture.context.requestEntryLifetime = new GatewayRequestEntryLifetime();
  const dispatchedScopes: string[][] = [];
  dispatchInboundMessageMock.mockImplementation(async (input) => {
    const authority = input.replyOptions?.operatorAuthority;
    expect(authority).toBeDefined();
    dispatchedScopes.push([...(authority?.scopes ?? [])]);
    await input.replyOptions?.userTurnTranscriptRecorder?.persistApproved();
    return {};
  });
  await continueSessionQueuedInputs(fixture.context, retained.target, retained);
  await fixture.finishDispatch();
  expect(dispatchedScopes).toEqual([["operator.read", "operator.write"], ["operator.admin"]]);
});

it.each([
  "raw restart",
  "ownership",
  "admission",
  "closed entry",
  "chat admission",
  "before handler",
  "after admission",
] as const)("defers a second restart only before chat admission: %s", async (stage) => {
  const created = await createFixture();
  await using fixture = created.fixture;
  expectStarted(await fixture.send());
  const retained = await retireOriginalInputs(fixture);
  const drain = () => {
    markGatewayRestartDraining();
    throw new GatewayDrainingError();
  };
  using restore = vi.spyOn(operatorRecovery, "restoreGatewayQueuedOperatorRecovery");
  using qualify = vi.spyOn(chatSession, "qualifyChatSendSession");
  using dispatch = vi.spyOn(inProcess, "dispatchGatewayRequestInProcess");
  using prepare = vi.spyOn(attachments, "prepareChatSendAttachments");
  const admit = admissionCleanup.prepareAdmittedChatSendDispatch;
  using setup = vi.spyOn(admissionCleanup, "prepareAdmittedChatSendDispatch");
  if (stage === "raw restart") {
    setup.mockImplementationOnce((args) => {
      args.runAbort.controller.abort(createAgentRunRestartAbortError());
      return admit(args);
    });
  } else if (stage === "admission") {
    restore.mockImplementationOnce(drain);
  } else if (stage === "chat admission") {
    qualify.mockImplementationOnce(drain);
  } else if (stage === "closed entry") {
    const lifetime = new GatewayRequestEntryLifetime();
    await lifetime.sealAndJoin();
    fixture.context.requestEntryLifetime = lifetime;
  } else if (stage === "before handler") {
    dispatch.mockImplementationOnce(drain);
  } else if (stage === "after admission") {
    prepare.mockImplementationOnce(({ respond }) => {
      markGatewayRestartDraining();
      respond(false, undefined, workAdmissionUnavailableError("chat.send"));
      return Promise.resolve({ ok: false as const });
    });
  }
  try {
    await continueSessionQueuedInputs(fixture.context, retained.target, {
      ...retained,
      ownsInput: stage === "ownership" ? drain : undefined,
    });
    expect(prepare).toHaveBeenCalledTimes(stage === "after admission" ? 1 : 0);
    expect((await listSessionPendingInputs(fixture.scope)).items).toMatchObject([
      { state: stage === "after admission" ? "cancelled" : "queued" },
    ]);
  } finally {
    resetGatewayWorkAdmission();
  }
});

it.each([
  new GatewayOperatorAccessUnavailableError(),
  new GatewayDispatchUnavailableError("chat.send", true),
])(
  "keeps accepted FIFO rows queued when restart admission is temporarily unavailable: %s",
  async (error) => {
    const created = await createFixture();
    await using fixture = created.fixture;
    expectStarted(await fixture.send());
    expectStarted(
      await fixture.send(undefined, {}, { ...fixture.params, idempotencyKey: "later-fifo-input" }),
    );
    const retained = await retireOriginalInputs(fixture);
    const restore = vi
      .spyOn(operatorRecovery, "restoreGatewayQueuedOperatorRecovery")
      .mockRejectedValueOnce(error);
    try {
      await continueSessionQueuedInputs(fixture.context, retained.target, retained);
      expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
      expect((await listSessionPendingInputs(fixture.scope)).items).toMatchObject([
        { state: "queued" },
        { state: "queued" },
      ]);
    } finally {
      restore.mockRestore();
    }
  },
);

it.each([
  new GatewayOperatorAccessUnavailableError(),
  new GatewayDispatchUnavailableError("chat.send", true),
])("keeps deferred restart input ahead of a fresh send: %s", async (error) => {
  const created = await createFixture();
  await using fixture = created.fixture;
  fixture.params.message = "OLDER_RESTART_INPUT";
  expectStarted(await fixture.send());
  const retained = await retireOriginalInputs(fixture);
  await patchSessionEntryCore(retained.target, () => ({
    resumeAfterRestart: undefined,
    lifecycleRunId: undefined,
    status: "done",
  }));
  setRuntimeConfigSnapshot({
    ...getRuntimeConfig(),
    session: { store: fixture.scope.storePath },
  });
  const lifetime = new AbortController();
  fixture.context.agentDatabaseStartup = createAgentDatabaseStartupObservation(
    new Map(),
    lifetime.signal,
  );
  let unavailable = true;
  const restoreSource = operatorRecovery.restoreGatewayQueuedOperatorRecovery;
  using restore = vi
    .spyOn(operatorRecovery, "restoreGatewayQueuedOperatorRecovery")
    .mockImplementation((params) => {
      if (unavailable) {
        return Promise.reject(error);
      }
      return restoreSource(params);
    });
  const dispatched: string[] = [];
  dispatchInboundMessageMock.mockImplementation(async (input) => {
    const body = input.ctx.RawBody ?? input.ctx.Body ?? "";
    dispatched.push(body.includes("OLDER_RESTART_INPUT") ? "older" : "fresh");
    await input.replyOptions?.userTurnTranscriptRecorder?.persistApproved();
    return {};
  });
  try {
    await resumeMarkedSessions({
      context: fixture.context,
      signal: lifetime.signal,
      log: fixture.context.logGateway,
    });
    expect(dispatched).toEqual([]);
    const fresh = {
      ...fixture.params,
      message: "FRESH_INPUT",
      idempotencyKey: "fresh-after-restart",
    };
    await expect(fixture.send(undefined, {}, fresh)).rejects.toBe(error);
    expect(dispatched).toEqual([]);
    expect((await listSessionPendingInputs(fixture.scope)).items).toMatchObject([
      { state: "queued" },
    ]);
    unavailable = false;
    expectStarted(await fixture.send(undefined, {}, fresh));
    await fixture.finishDispatch();
    expect(dispatched).toEqual(["older", "fresh"]);
    expect(restore).toHaveBeenCalledTimes(3);
    expect((await listSessionPendingInputs(fixture.scope)).items).toEqual([]);
    expect(fixture.context.agentDatabaseStartup.hasPendingAgents).toBe(false);
  } finally {
    lifetime.abort();
    fixture.context.agentDatabaseStartup = undefined;
  }
});

it("retries relinquished startup input after a post-staging authority outage exactly once", async () => {
  const created = await createFixture();
  await using fixture = created.fixture;
  expectStarted(await fixture.send());
  const retained = await retireOriginalInputs(fixture);
  const outage = new GatewayOperatorAccessUnavailableError();
  using authority = vi
    .spyOn(dashboardAuthority, "createChatSendDashboardAuthority")
    .mockRejectedValueOnce(outage);
  dispatchInboundMessageMock.mockImplementation(async (input) => {
    await input.replyOptions?.userTurnTranscriptRecorder?.persistApproved();
    return {};
  });

  const deferred = expectDefined(
    await continueSessionQueuedInputs(fixture.context, retained.target, retained),
    "deferred startup replay",
  );
  expect(deferred.error).toMatchObject({ message: outage.message });
  expect(deferred.retryScriptWake).toBe(false);
  expect(authority).toHaveBeenCalledOnce();
  expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
  expect((await readSessionQueuedInputPage(retained.target)).rows).toMatchObject([
    {
      input_id: retained.queuedInputIds[0],
      run_id: fixture.params.idempotencyKey,
      state: "queued",
      lifecycle_generation: getAgentEventLifecycleGeneration(),
    },
  ]);

  await deferred.resume();
  await fixture.finishDispatch();
  expect(dispatchInboundMessageMock).toHaveBeenCalledOnce();
  expect((await listSessionPendingInputs(fixture.scope)).items).toEqual([]);
  await deferred.resume();
  await fixture.finishDispatch();
  expect(dispatchInboundMessageMock).toHaveBeenCalledOnce();
});

it.each(["allowed", "worker opening", "different sender", "revoked device"] as const)(
  "readmits queued input through its original requester source: %s",
  async (change) => {
    const created = await createFixture();
    await using fixture = created.fixture;
    if (change === "worker opening") {
      const { handleTrustedInternalChatSend } =
        await import("./server-methods/chat-send-handler.js");
      fixture.client.internal!.agentToolCaller = {
        agentId: "research",
        sessionKey: "agent:research:dashboard:parent",
        workerMessageOwner: created.profile.id,
      };
      expectStarted(
        await fixture.send(
          undefined,
          undefined,
          {
            ...fixture.params,
            systemInputProvenance: { kind: "external_user" },
            suppressCommandInterpretation: true,
          },
          (request) =>
            handleTrustedInternalChatSend(request, undefined, { stageCreatedInput: true }),
        ),
      );
    } else {
      expectStarted(await fixture.send());
    }
    const retained = await retireOriginalInputs(fixture);
    const inputId = retained.queuedInputIds[0]!;
    if (change === "revoked device") {
      persistDevices(resolveStateDir(), [], "both");
    }
    const database = openOpenClawAgentDatabase({
      agentId: fixture.scope.agentId,
      path: retained.target.storePath,
    });
    if (change === "worker opening") {
      const [row] = (await readSessionQueuedInputPage(retained.target)).rows;
      expect(JSON.parse(row!.message_json)).toMatchObject({
        __openclaw: { senderIdentity: { type: "profile", id: created.profile.id } },
        provenance: { kind: "external_user" },
      });
      expect(row!.origin_source_json).toBeNull();
    } else if (change === "different sender") {
      const [row] = (await readSessionQueuedInputPage(retained.target)).rows;
      const source = decodeQueuedOperatorRecoverySource(JSON.parse(row!.origin_source_json!));
      if (source.kind !== "gateway") {
        throw new Error("Expected a durable Gateway operator source");
      }
      const other = ensureProfileForEmail("different-queued-author@example.test");
      database.db
        .prepare("UPDATE session_pending_inputs SET origin_source_json = ? WHERE input_id = ?")
        .run(
          JSON.stringify({ ...source, snapshot: { ...source.snapshot, profileId: other.id } }),
          inputId,
        );
    }
    if (change === "revoked device") {
      expect(
        database.db
          .prepare("SELECT origin_source_json FROM session_pending_inputs WHERE input_id = ?")
          .get(inputId)?.origin_source_json,
      ).toEqual(expect.any(String));
    }
    await continueSessionQueuedInputs(fixture.context, retained.target, retained);
    await fixture.finishDispatch();
    expect(dispatchInboundMessageMock).toHaveBeenCalledTimes(change === "allowed" ? 1 : 0);
    if (change === "allowed") {
      return;
    }
    expect((await listSessionPendingInputs(fixture.scope)).items).toMatchObject([
      {
        id: inputId,
        state: "cancelled",
        ...(change === "worker opening" ? { endCause: "restart-unrecoverable" } : {}),
        ...(change === "revoked device" ? { endCause: "revoked" } : {}),
      },
    ]);
    expect(
      database.db
        .prepare("SELECT origin_source_json FROM session_pending_inputs WHERE input_id = ?")
        .get(inputId)?.origin_source_json,
    ).toBeNull();
    expect(fixture.context.logGateway.warn).toHaveBeenCalledWith(
      expect.stringContaining("was not sent after restart"),
    );
  },
);

it.each(["original route", "writer"] as const)(
  "readmits accepted reply and runtime intent under current route permissions: %s",
  async (mode) => {
    const created = await createFixture();
    const { profile } = created;
    await using fixture = created.fixture;
    await appendTranscriptMessage(fixture.scope, {
      eventId: "quoted-answer",
      message: { role: "assistant", content: "The selected earlier answer.", timestamp: 2 },
    });
    Object.assign(fixture.params, {
      deliver: true,
      originatingChannel: "discord",
      originatingTo: "channel:queued-result",
      originatingAccountId: "queued-account",
      originatingThreadId: "queued-thread",
      replyToId: "quoted-answer",
      thinking: "high",
      fastMode: "auto",
      fastAutoOnSeconds: 7,
      timeoutMs: 90_000,
    });
    expectStarted(await fixture.send());
    const accepted = (await listSessionPendingInputs(fixture.scope)).items;
    expect(accepted).toHaveLength(1);
    const retained = await retireOriginalInputs(fixture);
    const dispatched: DispatchedInput[] = [];
    dispatchInboundMessageMock.mockImplementation(async (input) => {
      dispatched.push(input);
      expect(getRequesterProfile(input.ctx)?.id).toBe(profile.id);
      await input.replyOptions?.userTurnTranscriptRecorder?.persistApproved();
      return {};
    });
    vi.mocked(fixture.context.logGateway.warn).mockClear();
    if (mode !== "original route") {
      setUserProfileRole(profile.id, "writer");
    }
    await continueSessionQueuedInputs(fixture.context, retained.target, retained);
    await fixture.finishDispatch();
    if (mode === "writer") {
      expect(dispatched).toEqual([]);
      expect(fixture.context.logGateway.warn).toHaveBeenCalledWith(
        expect.stringContaining("originating route fields require admin scope"),
      );
      expect((await listSessionPendingInputs(fixture.scope)).items).toMatchObject([
        { id: accepted[0]!.id, state: "cancelled" },
      ]);
      return;
    }
    expect(fixture.context.logGateway.warn).not.toHaveBeenCalled();
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.ctx).toMatchObject({
      OriginatingChannel: "discord",
      OriginatingTo: "channel:queued-result",
      AccountId: "queued-account",
      MessageThreadId: "queued-thread",
      ExplicitDeliverRoute: true,
      ReplyToId: "quoted-answer",
      ReplyToBody: "The selected earlier answer.",
    });
    expect(dispatched[0]?.replyOptions).toMatchObject({
      thinkingLevelOverride: "high",
      fastModeOverride: "auto",
      fastModeAutoOnSecondsOverride: 7,
      timeoutOverrideMs: 90_000,
    });
    expect(dispatched[0]?.replyOptions?.operatorAuthority?.scopes.toSorted()).toEqual([
      "operator.admin",
      "operator.read",
      "operator.write",
    ]);
  },
);

it("publishes a retained human mention once as its freshly admitted queued principal", async () => {
  const created = await createFixture();
  const { profile } = created;
  await using fixture = created.fixture;
  const bob = ensureProfileForEmail("queued-metadata-bob@example.test");
  setDisplayName(bob.id, "Bob");
  const bobClient = { ...fixture.client, connId: "queued-mention-recipient" };
  setClientProfile(bobClient, { ...bob, updatedAt: 1 }, "Bob");
  for (const client of [fixture.client, bobClient]) {
    prepareGatewayRecipientProfile(client);
  }
  const inbox = createMentionInbox({
    scheduler: createTestGatewayScheduler(),
    gatewayInstanceId: "queued-metadata-mentions",
    getRuntimeConfig,
    getClients: () => [fixture.client, bobClient],
    broadcastToConnIds: fixture.context.broadcastToConnIds,
  });
  fixture.context.mentionInbox = inbox;
  try {
    fixture.params.message = "@Bob review the queued work.";
    fixture.params.mentions = [{ profileId: bob.id, start: 0, end: 4 }];
    expectStarted(await fixture.send());
    expect((await readMentionInbox(inbox, bobClient)).items).toEqual([]);
    const retained = await retireOriginalInputs(fixture);
    expect(retained.queuedInputIds).toHaveLength(1);
    let replayRecorder: DispatchedInput["replyOptions"];
    dispatchInboundMessageMock.mockImplementation(async (input) => {
      replayRecorder = input.replyOptions;
      expect(getRequesterProfile(input.ctx)?.id).toBe(profile.id);
      await input.replyOptions?.userTurnTranscriptRecorder?.persistApproved();
      return {};
    });
    vi.mocked(fixture.context.logGateway.warn).mockClear();
    await continueSessionQueuedInputs(fixture.context, retained.target, retained);
    await fixture.finishDispatch();
    expect(fixture.context.logGateway.warn).not.toHaveBeenCalled();
    expect(dispatchInboundMessageMock).toHaveBeenCalledOnce();
    const mentioned = (await readMentionInbox(inbox, bobClient)).items;
    expect(mentioned).toMatchObject([
      { senderProfileId: profile.id, excerpt: "@Bob review the queued work." },
    ]);
    expect((await readMentionInbox(inbox, fixture.client)).items).toEqual([]);
    await replayRecorder?.userTurnTranscriptRecorder?.persistApproved();
    await continueSessionQueuedInputs(fixture.context, retained.target, retained);
    await fixture.finishDispatch();
    expect((await readMentionInbox(inbox, bobClient)).items).toEqual(mentioned);
    expect(dispatchInboundMessageMock).toHaveBeenCalledOnce();
  } finally {
    await inbox.dispose();
  }
});

it.each(["unchanged", "reset", "deleted", "revoked", "disabled", "stopped", "consumed", "unsaved"])(
  "recovers a queued owner relay only with its original access: %s",
  async (mode) => {
    const created = await createFixture();
    await using fixture = created.fixture;
    const runId = "owner-queued";
    const key = mode === "deleted" ? "agent:main:deleted" : "agent:main:original-sender";
    const sending = { ...fixture.scope, sessionKey: key, sessionId: "sender-session" };
    if (mode !== "deleted") {
      await replaceSessionEntry(sending, {
        sessionId: sending.sessionId,
        updatedAt: 1,
        createdActor: { type: "human", source: "profile", id: created.profile.id },
      });
    }
    fixture.context.isSessionOrchestrator = () => mode !== "disabled";
    const turn = await userTurn.prepareAgentRunUserTurn({
      request: { message: fixture.params.message, idempotencyKey: runId, deliver: false },
      client: {
        ...fixture.client,
        internal: {
          ...fixture.client.internal,
          agentToolCaller: {
            agentId: "main",
            sessionKey: key,
            workerMessageOwner: created.profile.id,
            senderPermissionMode: "read-only",
          },
        },
      },
      context: fixture.context,
      cfg: getRuntimeConfig(),
      admittedOperatorAuthority:
        mode === "unsaved"
          ? createTestOperatorAuthority({
              profileId: created.profile.id,
              scopes: ["operator.admin"],
              recoverySnapshotUnavailableReason: "no-source",
            })
          : created.source.sourceAuthority,
      admittedSessionId: fixture.scope.sessionId,
      sessionEntry: created.source.entry,
      resolvedSessionKey: fixture.scope.sessionKey,
      activeSessionAgentId: fixture.scope.agentId,
      inputProvenance: { kind: "external_user", sourceTool: "sessions_send" },
      message: fixture.params.message,
      effectiveTranscriptInputText: fixture.params.message,
      runId,
      images: [],
      offloadedRefs: [],
      senderIsOwner: true,
      suppressVisibleSessionEffects: false,
      requestedPromptPersistenceSuppression: false,
      canUseInternalRuntimeHandoff: false,
      onUserTurnMediaPersisted() {},
      assertCurrent() {},
    });
    if (mode === "consumed") {
      await turn.recorder!.persistApproved();
    }
    await userTurn.releasePreparedAgentRunUserTurn(
      turn,
      "interrupted",
      AbortSignal.abort(createAgentRunRestartAbortError()),
    );
    const inputId = (await listSessionPendingInputs(fixture.scope)).items.find(
      (item) => item.runId === runId,
    )?.id;
    const retained = await retireOriginalInputs(fixture);
    if (mode !== "consumed") {
      expect(inputId).toBeDefined();
    }
    if (mode === "stopped") {
      if (!inputId) {
        throw new Error("Expected the accepted pending input before Stop");
      }
      openOpenClawAgentDatabase({ agentId: fixture.scope.agentId, path: retained.target.storePath })
        .db.prepare(
          "UPDATE session_pending_inputs SET state='cancelled', end_cause='user-stop' WHERE input_id=?",
        )
        .run(inputId);
      expect((await listSessionPendingInputs(fixture.scope)).items).toMatchObject([
        { id: inputId, endCause: "user-stop" },
      ]);
    }
    if (mode === "revoked") {
      persistDevices(resolveStateDir(), [], "both");
    }
    if (mode === "reset") {
      await patchSessionEntryCore(sending, () => ({ sessionStartedAt: Date.now() + 1 }));
    }
    if (mode === "unchanged") {
      const db = openOpenClawAgentDatabase({
        agentId: fixture.scope.agentId,
        path: retained.target.storePath,
      }).db;
      const id = expectDefined(inputId, "Expected the accepted owner input");
      const original = db
        .prepare("SELECT message_json FROM session_pending_inputs WHERE input_id=?")
        .get(id)?.message_json;
      if (typeof original !== "string") {
        throw new Error("Expected the accepted owner message");
      }
      db.prepare(
        "UPDATE session_pending_inputs SET message_json=json_set(message_json, '$.__openclaw.activeSteer', json('true')) WHERE input_id=?",
      ).run(id);
      await continueSessionQueuedInputs(fixture.context, retained.target, {
        ...retained,
        inputId: "another-input",
      });
      expect((await listSessionPendingInputs(fixture.scope)).items).toMatchObject([
        { id, state: "queued" },
      ]);
      db.prepare("UPDATE session_pending_inputs SET message_json=? WHERE input_id=?").run(
        original,
        id,
      );
    }
    fixture.context.loadReplyDispatchRuntime = (params) =>
      loadRunReplyDispatchRuntime({ ...params, config: getRuntimeConfig() });
    let executions = 0;
    agentCommandMock.mockClear().mockImplementation(async (input) => {
      executions++;
      expect(
        readSessionSendDeliveryAdmission({
          runId,
          sessionKey: fixture.scope.sessionKey,
          sessionId: fixture.scope.sessionId,
          agentId: fixture.scope.agentId,
        })?.delivery,
      ).toMatchObject({
        source: { sessionKey: key, sessionId: sending.sessionId },
        target: { sessionKey: fixture.scope.sessionKey },
      });
      expect(input.message).toBe(fixture.params.message);
      expect(input.inputProvenance).toMatchObject({
        kind: "external_user",
        sourceTool: "sessions_send",
      });
      await input.userTurnTranscriptRecorder?.persistApproved();
      return { payloads: [{ text: "done", mediaUrl: null }], meta: { durationMs: 0 } };
    });
    if (mode === "unchanged" || mode === "consumed" || mode === "stopped") {
      expect(await deliverUnreadSend(fixture.context, retained.target, runId)).toBe(
        mode !== "stopped",
      );
    }
    await continueSessionQueuedInputs(fixture.context, retained.target, retained);
    await continueSessionQueuedInputs(fixture.context, retained.target, retained);
    expect(executions, JSON.stringify(vi.mocked(fixture.context.logGateway.warn).mock.calls)).toBe(
      mode === "unchanged" ? 1 : 0,
    );
    if (mode === "unchanged" || mode === "consumed") {
      expect((await listSessionPendingInputs(fixture.scope)).items).toEqual([]);
    } else {
      expect((await listSessionPendingInputs(fixture.scope)).items).toMatchObject([
        { id: inputId, state: "cancelled" },
      ]);
      if (mode === "revoked" || mode === "disabled" || mode === "unsaved") {
        const notices = (await loadSessionTranscriptEvents(sending)).filter((e) =>
          JSON.stringify(e).includes('"owner-undelivered-send"'),
        );
        expect(notices).toMatchObject([{ display: true }]);
      }
    }
  },
);
