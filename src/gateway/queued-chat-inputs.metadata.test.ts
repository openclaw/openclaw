import { collectNestedErrorCandidates } from "@openclaw/normalization-core/error-coercion";
import { expectDefined } from "@openclaw/normalization-core/expect";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { beforeEach, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../test/helpers/promise.js";
import { createTestCheckpoint } from "../agents/entered-gate.test-support.js";
import { createAgentRunRestartAbortError } from "../agents/run-termination.js";
import type { dispatchInboundMessage } from "../auto-reply/dispatch.js";
import { createQueueSettings, createQueueTestRun } from "../auto-reply/reply/queue.test-helpers.js";
import { enqueueFollowupRun } from "../auto-reply/reply/queue/enqueue.js";
import { clearFollowupQueue } from "../auto-reply/reply/queue/state.js";
import * as sessionEvents from "../auto-reply/reply/session-event-handoff.js";
import { getRequesterProfile } from "../auto-reply/requester-profile.js";
import { getRuntimeConfig } from "../config/config.js";
import { resolveStateDir } from "../config/paths.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import {
  appendSessionTranscriptReport,
  appendTranscriptMessage,
  listSessionPendingInputs,
  patchSessionEntryCore,
  replaceSessionEntry,
} from "../config/sessions/session-accessor.js";
import * as pendingInputs from "../config/sessions/session-accessor.pending-inputs.js";
import * as owners from "../config/sessions/session-accessor.sqlite-pending-inputs.js";
import { prepareSqliteScope } from "../config/sessions/session-accessor.sqlite-scope.js";
import { captureCommandWorker } from "../config/sessions/session-native-binding.execution.test-support.js";
import * as inputHistory from "../config/sessions/session-pending-input-history.js";
import {
  captureSessionQueuedInputsForRestart,
  readSessionQueuedInputPage,
} from "../config/sessions/session-pending-input-history.js";
import { dismissRetiredSessionPendingInputs } from "../config/sessions/session-pending-input-withdrawal.js";
import { interceptPendingInputWorker } from "../config/sessions/session-pending-input.test-support.js";
import { addSessionMember } from "../config/sessions/session-sharing-store.js";
import { loadSessionTranscriptEvents } from "../config/sessions/session-transcript-events.js";
import { makeCronJob } from "../cron/delivery.test-helpers.js";
import {
  getAgentEventLifecycleGeneration,
  rotateAgentEventLifecycleGeneration,
} from "../infra/agent-events.js";
import * as backoff from "../infra/backoff.js";
import { GatewayOperatorAccessUnavailableError } from "../infra/operator-authority-error.js";
import { GatewayDispatchUnavailableError } from "../infra/restart-recovery-errors.js";
import {
  wrapSqliteWorkerError,
  hasSqliteWorkerOutcomeUnknown,
} from "../infra/sqlite-worker-contract.js";
import type { SqliteWorkerOperationAdmission } from "../infra/sqlite-worker-operation-admission.js";
import {
  GatewayDrainingError,
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
} from "../process/gateway-work-admission.js";
import { createReplyOperation } from "../sessions/session-controller.js";
import { captureSessionTarget } from "../sessions/session-controller.lifecycle.js";
import {
  bindSessionControllerSource,
  releaseSessionControllerClaim,
  submitSessionControllerTask,
  type SessionControllerMailboxClaim,
} from "../sessions/session-controller.mailbox.js";
import { isRpcSourceWaitingForTurn } from "../sessions/session-controller.rpc-sources.js";
import { rpcSourceTesting } from "../sessions/session-lifecycle-admission.test-support.js";
import { buildPersistedUserTurnMessage } from "../sessions/user-turn-transcript.message.js";
import { createAgentDatabaseStartupObservation } from "../state/agent-database-startup-observation.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import * as agentExecution from "../state/openclaw-agent-execution.js";
import { setDisplayName, setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { useUserProfileCatalogForTest } from "../test-utils/user-profile-catalog.js";
import * as cronTarget from "./cron-job-turn-target.js";
import { errorShapeFromError } from "./error-shape.js";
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
import { refusePendingInputCommit } from "./pending-input-commit.test-support.js";
import { continueSessionQueuedInputs } from "./queued-chat-inputs.js";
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
import type { RespondFn } from "./server-methods/types.js";
import { GatewayRequestEntryLifetime } from "./server-request-entry.js";
import { workAdmissionUnavailableError } from "./server-request-lifecycle.js";
import {
  persistRunningSessionsForRestart,
  resumeMarkedSessions,
} from "./session-restart-resume.js";
import { dispatchInboundMessageMock, installGatewayTestHooks } from "./test-helpers.js";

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

async function createFixture(sessionKey?: string) {
  const profile = ensureProfileForEmail("queued-metadata-author@example.test");
  setDisplayName(profile.id, "Queued author");
  const fixture = await createBrowserFollowupFixture({
    preserveContent: true,
    sessionKey,
    createdActor: { type: "human", source: "profile", id: profile.id },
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
    scopes: ["operator.read", "operator.write", "operator.admin"],
    device: pairedOperator(),
  });
  Object.assign(fixture.client, source.client);
  fixture.client.internal!.operatorAccessAuthority = null;
  return { fixture, profile };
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

async function expectUnconfirmedStop(request: Promise<unknown>, reason: string) {
  await expect(request).rejects.toSatisfy((error: unknown) => {
    const result = errorShapeFromError("UNAVAILABLE", error, { retryable: true });
    expect(result.retryable).toBe(false);
    expect(result.message).toMatch(/may still run.*check.*before resending or restarting/i);
    expect(result.message).not.toContain(reason);
    expect(error).toMatchObject({ cause: { message: expect.stringContaining(reason) } });
    return true;
  });
}

function stopRecoveringInput(fixture: Fixture, respond: RespondFn, id: string, remove = false) {
  const params = {
    sessionKey: fixture.scope.sessionKey,
    runId: fixture.params.idempotencyKey,
    userInitiated: true,
    ...(remove ? { discardPendingInput: true } : {}),
  };
  return handleChatAbortRequest({
    params,
    req: { type: "req", id, method: "chat.abort", params },
    client: fixture.client,
    context: fixture.context,
    respond,
    isWebchatConnect: () => true,
  });
}

it.for(["stop", "remove", "refuse", "dismiss"] as const)(
  "settles recovering input at the stage boundary: %s",
  async (scenario, { signal }) => {
    const created = await createFixture();
    await using fixture = created.fixture;
    expectStarted(await fixture.send());
    const later = "next-after-dismissal";
    if (scenario === "dismiss") {
      expectStarted(
        await fixture.send(
          undefined,
          {},
          { ...fixture.params, idempotencyKey: later, message: "Next message" },
        ),
      );
    }
    const retained = await retireOriginalInputs(fixture);
    const runId = fixture.params.idempotencyKey;
    const entered = createTestCheckpoint();
    const release = createDeferred();
    const stage = pendingInputs.stageSessionPendingInput;
    const spy = vi
      .spyOn(pendingInputs, "stageSessionPendingInput")
      .mockImplementationOnce(async (scope, options) => {
        expect(options.runId).toBe(runId);
        entered.resolve();
        await release.promise;
        return stage(scope, options);
      });
    const lifetime = new AbortController();
    using dispatch = vi.spyOn(inProcess, "dispatchGatewayRequestInProcess");
    const replay = continueSessionQueuedInputs(fixture.context, retained.target, {
      ...retained,
      signal: lifetime.signal,
    });
    using lost = scenario === "dismiss" ? loseStopReceipt(runId, "committed") : undefined;

    const respond = vi.fn<RespondFn>();
    try {
      await entered.waitBefore(replay, "Recovery did not stage the accepted input", signal);

      const refusal =
        scenario === "refuse"
          ? refusePendingInputCommit({
              operation: "finish",
              runId,
              sessionId: fixture.scope.sessionId,
              message: "finish refused",
            })
          : undefined;
      try {
        const stop = stopRecoveringInput(fixture, respond, "stop-recovery", scenario === "remove");
        if (lost) {
          await expect(stop).rejects.toSatisfy(hasSqliteWorkerOutcomeUnknown);
          expect(respond).not.toHaveBeenCalled();
          const id = expectDefined(retained.queuedInputIds[0], "Missing input");
          await expect(
            dismissRetiredSessionPendingInputs(
              fixture.scope,
              [id],
              () => retained.assertCurrent(),
              {
                profileId: created.profile.id,
              },
            ),
          ).resolves.toMatchObject({ kind: "dismissed", inputIds: [id] });
          expect(
            (await listSessionPendingInputs(fixture.scope)).items.find((row) => row.id === id),
          ).toMatchObject({
            id,
            state: "cancelled",
            endCause: "delete",
            message: { display: false },
          });
          expect(lost.finishes).toBe(1);
        } else if (scenario === "refuse") {
          await expectUnconfirmedStop(stop, "finish refused");
          expect(respond).not.toHaveBeenCalled();
        } else {
          await stop;
          expect(respond).toHaveBeenCalledWith(true, { ok: true, aborted: true, runIds: [runId] });
          expect((await listSessionPendingInputs(fixture.scope)).items).toMatchObject([
            { runId, state: "cancelled", endCause: scenario === "remove" ? "delete" : "user-stop" },
          ]);
        }
      } finally {
        refusal?.mockRestore();
      }
    } finally {
      release.resolve();
      spy.mockRestore();
      try {
        const pending = await replay;
        if (scenario === "refuse" || scenario === "dismiss") {
          await expectDefined(pending, "Stop refusal must defer recovery").resume();
        }
      } finally {
        lifetime.abort();
        await fixture.finishDispatch();
      }
    }
    const deferred = await replay;
    if (scenario === "remove" || scenario === "stop") {
      expect(deferred).toBeUndefined();
    }
    if (lost) {
      expect(lost.finishes).toBe(1);
      expect(
        dispatch.mock.calls.map(([, p]) => (isRecord(p) ? p.idempotencyKey : undefined)),
      ).toEqual([runId, later]);
    } else {
      expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
    }
    expect(
      owners.hasRegisteredSessionPendingInputOwner(retained.target.storePath, {
        input_id: retained.queuedInputIds[0]!,
        session_key: fixture.scope.sessionKey,
        session_id: fixture.scope.sessionId,
      }),
    ).toBe(false);
  },
);

it("releases a recovered input committed before Stop but published later", async ({ signal }) => {
  const created = await createFixture();
  await using fixture = created.fixture;
  expectStarted(await fixture.send());
  const retained = await retireOriginalInputs(fixture);
  const runId = fixture.params.idempotencyKey;
  const entered = createTestCheckpoint();
  const release = createDeferred();
  let registered: boolean;
  const observe = vi.spyOn(owners, "registerSessionPendingInputOwner");
  const spy = interceptPendingInputWorker((worker) => ({
    execute: async (command, options) => {
      const result = await worker.execute(command, options);
      if (
        command.type === "session.actor.acceptInput" &&
        isRecord(command.input) &&
        command.input.phaseId === `accept:${runId}`
      ) {
        entered.resolve();
        await release.promise;
      }
      return result;
    },
  }));
  const replay = continueSessionQueuedInputs(fixture.context, retained.target, retained);
  const respond = vi.fn<RespondFn>();
  try {
    await entered.waitBefore(replay, "Did not encounter stage publication", signal);
    const source = expectDefined(rpcSourceTesting.get(runId), "Missing replay source");
    expect(observe).not.toHaveBeenCalled();
    const onAbort = () => release.resolve();
    source.input.abortSignal.addEventListener("abort", onAbort, { once: true });
    try {
      const stop = stopRecoveringInput(fixture, respond, "late-stop");
      await expect(stop).rejects.toSatisfy((error: unknown) => {
        expect(errorShapeFromError("UNAVAILABLE", error)).toMatchObject({
          message: expect.stringMatching(/may still run.*check.*before resending or restarting/i),
          retryable: false,
        });
        return (
          error instanceof Error &&
          error.cause instanceof Error &&
          error.cause.message.includes("lost its accepted owner")
        );
      });
      expect(respond).not.toHaveBeenCalled();
    } finally {
      source.input.abortSignal.removeEventListener("abort", onAbort);
    }
  } finally {
    release.resolve();
    spy.mockRestore();
    const pending = await replay;
    await pending?.resume();
    await fixture.finishDispatch();
    registered = observe.mock.calls.some(([owner]) => owner.inputId === retained.queuedInputIds[0]);
    observe.mockRestore();
  }
  expect(registered).toBe(true);
  expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
  expect(
    owners.hasRegisteredSessionPendingInputOwner(retained.target.storePath, {
      input_id: retained.queuedInputIds[0]!,
      session_key: fixture.scope.sessionKey,
      session_id: fixture.scope.sessionId,
    }),
  ).toBe(false);
});

it.for(["slash", "refusal"] as const)(
  "honors recovery cancellation during preparation: %s",
  async (scenario, { signal }) => {
    const created = await createFixture();
    await using fixture = created.fixture;
    expectStarted(await fixture.send());
    const runId = fixture.params.idempotencyKey;
    const later = "later-queued-message";
    if (scenario === "refusal") {
      expectStarted(
        await fixture.send(
          undefined,
          {},
          {
            ...fixture.params,
            idempotencyKey: later,
            message: "Please handle this after the first message.",
          },
        ),
      );
    }
    const retained = await retireOriginalInputs(fixture);
    const entered = createTestCheckpoint();
    const release = createDeferred();
    const prepare = attachments.prepareChatSendAttachments;
    using preparation = vi
      .spyOn(attachments, "prepareChatSendAttachments")
      .mockImplementationOnce(async (params) => {
        expect(params.session.clientRunId).toBe(runId);
        entered.resolve();
        await release.promise;
        return prepare(params);
      });
    using dispatch = vi.spyOn(inProcess, "dispatchGatewayRequestInProcess");
    const replay = continueSessionQueuedInputs(fixture.context, retained.target, retained);
    let refused: Promise<unknown> | undefined;
    try {
      await entered.waitBefore(replay, "Did not start replay preparation", signal);
      expect(preparation).toHaveBeenCalledOnce();
      if (scenario === "slash") {
        const response = await fixture.send(vi.fn(), undefined, {
          ...fixture.params,
          message: "/stop",
          idempotencyKey: "stop-during-replay",
        });
        expect(response.mock.calls[0]?.slice(0, 2)).toEqual([
          true,
          expect.objectContaining({ aborted: true, runIds: expect.arrayContaining([runId]) }),
        ]);
        expect((await listSessionPendingInputs(fixture.scope)).items).toMatchObject([
          { runId, state: "cancelled", endCause: "user-stop" },
        ]);
      } else {
        using _ = refusePendingInputCommit({
          operation: "finish",
          runId,
          sessionId: fixture.scope.sessionId,
          message: "recovery cancellation refused",
        });
        const respond = vi.fn<RespondFn>();
        refused = stopRecoveringInput(fixture, respond, "refuse-stop");
        await Promise.allSettled([refused]);
        expect(respond).not.toHaveBeenCalled();
      }
    } finally {
      release.resolve();
      await replay;
      if (scenario === "slash") {
        await fixture.finishDispatch();
      }
    }
    if (scenario === "refusal") {
      expect(dispatch.mock.settledResults[0]?.type).toBe("fulfilled");
      const sentRunIds = () =>
        dispatch.mock.calls.map(([, params]) =>
          isRecord(params) ? params.idempotencyKey : undefined,
        );
      expect(sentRunIds()).toEqual([runId]);
      expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
      const blocked = expectDefined(await replay, "Expected cancellation to block recovery");
      expect(blocked.error).toMatchObject({
        message: expect.stringContaining("recovery cancellation refused"),
      });
      expect((await listSessionPendingInputs(fixture.scope)).items).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ runId, state: "queued" }),
          expect.objectContaining({ runId: later, state: "queued" }),
        ]),
      );
      dispatchInboundMessageMock.mockImplementation(async (input) => {
        await input.replyOptions?.userTurnTranscriptRecorder?.persistApproved();
        return {};
      });
      await blocked.resume();
      await fixture.finishDispatch();
      expect(sentRunIds()).toEqual([runId, later]);
      expect(dispatchInboundMessageMock).toHaveBeenCalledTimes(1);
      expect((await listSessionPendingInputs(fixture.scope)).items).toMatchObject([
        { runId, state: "cancelled", endCause: "user-stop" },
      ]);
      await blocked.resume();
      await fixture.finishDispatch();
      expect(sentRunIds()).toEqual([runId, later]);
      expect(dispatchInboundMessageMock).toHaveBeenCalledTimes(1);
      await expectUnconfirmedStop(
        expectDefined(refused, "Missing Stop request"),
        "recovery cancellation refused",
      );
    } else {
      expect(await replay).toBeUndefined();
      expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
    }
  },
);

it.for([
  { when: "before", deferred: false, workerExit: false },
  { when: "after", deferred: false, workerExit: false },
  { when: "before", deferred: true, workerExit: false },
  { when: "after", deferred: true, workerExit: false },
  { when: "after", deferred: false, workerExit: true },
  { when: "after", deferred: false, workerExit: true, clear: true },
  { when: "after", deferred: false, workerExit: "grant" },
] as const)(
  "resumes later work when Stop fails $when adoption (initial deferral: $deferred, worker exit: $workerExit, clear: $clear)",
  async (scenario, { signal }) => {
    const { when, deferred, workerExit } = scenario;
    const created = await createFixture();
    await using fixture = created.fixture;
    const runId = fixture.params.idempotencyKey;
    const later = "later-idle-recovery";
    expectStarted(await fixture.send());
    expectStarted(
      await fixture.send(
        undefined,
        {},
        { ...fixture.params, idempotencyKey: later, message: "After cancellation" },
      ),
    );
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
    const entered = createTestCheckpoint();
    const release = createDeferred();
    const wake = createDeferred();
    const delays: number[] = [];
    const realSleep = backoff.sleepWithAbort;
    using clock = vi.spyOn(backoff, "sleepWithAbort").mockImplementation((ms, sig, ...args) => {
      if (sig !== lifetime.signal) {
        return realSleep(ms, sig, ...args);
      }
      delays.push(ms);
      return wake.promise;
    });
    const before = attachments.prepareChatSendAttachments;
    const after = dashboardAuthority.createChatSendDashboardAuthority;
    const hold = async () => {
      entered.resolve();
      await release.promise;
    };
    using preparation =
      when === "before"
        ? vi
            .spyOn(attachments, "prepareChatSendAttachments")
            .mockImplementationOnce(async (params) => {
              await hold();
              return before(params);
            })
        : vi
            .spyOn(dashboardAuthority, "createChatSendDashboardAuthority")
            .mockImplementationOnce(async (params) => {
              await hold();
              return after(params);
            });
    using dispatch = vi.spyOn(inProcess, "dispatchGatewayRequestInProcess");
    const sent = () =>
      dispatch.mock.calls.map(([, params]) =>
        isRecord(params) ? params.idempotencyKey : undefined,
      );
    dispatchInboundMessageMock.mockImplementation(async (input) => {
      await input.replyOptions?.userTurnTranscriptRecorder?.persistApproved();
      return {};
    });
    using restore = vi.spyOn(operatorRecovery, "restoreGatewayQueuedOperatorRecovery");
    if (deferred) {
      restore.mockRejectedValueOnce(new GatewayOperatorAccessUnavailableError());
    }
    const startup = resumeMarkedSessions({
      context: fixture.context,
      signal: lifetime.signal,
      log: fixture.context.logGateway,
    });
    let attempt: Promise<unknown> = startup;
    try {
      if (deferred) {
        await startup;
        expect(restore).toHaveBeenCalledOnce();
        expect(delays).toEqual([]);
        attempt = fixture.send(
          undefined,
          {},
          {
            ...fixture.params,
            idempotencyKey: "trigger-resume",
            message: "New input during recovery",
          },
        );
        void attempt.catch(() => {});
      }
      await entered.waitBefore(attempt, "Startup never attempted B", signal);
      expect(preparation).toHaveBeenCalledOnce();
      {
        const memoryFailure =
          workerExit && !("clear" in scenario)
            ? Object.assign(new Error("PRIVATE_WORKER"), { code: "ERR_WORKER_OUT_OF_MEMORY" })
            : undefined;
        using terminate = workerExit
          ? captureCommandWorker("session.pendingInputs.mutate", memoryFailure)
          : undefined;
        let stopped: Promise<number> | undefined;
        using _ = refusePendingInputCommit({
          operation: "finish",
          runId,
          sessionId: fixture.scope.sessionId,
          message: "idle write refused",
          atGrant: workerExit === "grant",
          beforeRefusal: () => {
            stopped = terminate?.();
          },
        });
        const respond = vi.fn<RespondFn>();
        const params = { sessionKey: fixture.scope.sessionKey };
        const request =
          "clear" in scenario
            ? handleChatAbortRequest({
                params,
                req: { type: "req", id: "clear-queue", method: "chat.abort", params },
                client: fixture.client,
                context: fixture.context,
                respond,
                isWebchatConnect: () => true,
              })
            : stopRecoveringInput(fixture, respond, "idle-stop");
        if (terminate) {
          await expect(request).rejects.toSatisfy((error: unknown) => {
            const shape = errorShapeFromError("UNAVAILABLE", error, { retryable: true });
            expect(shape.retryable).toBe(false);
            expect(shape.message).not.toContain("PRIVATE_WORKER");
            expect(shape.message).toMatch(/may still run/i);
            if (memoryFailure) {
              expect(shape.message).toMatch(/storage worker ran out of memory.*operator/i);
            } else {
              expect(shape.message).not.toMatch(/out of memory/i);
            }
            return true;
          });
          await expectDefined(stopped, "Stop did not reach the worker commit");
        } else {
          await expectUnconfirmedStop(request, "idle write refused");
        }
        expect(respond).not.toHaveBeenCalled();
      }
      release.resolve();
      if (deferred) {
        await expect(attempt).rejects.toThrow(/idle write refused/);
      } else {
        await startup;
      }
      expect(sent()).toEqual([runId]);
      expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
      expect(delays).toEqual([250]);
      expect(clock).toHaveBeenCalled();
      const owner = fixture.context.agentDatabaseStartup;
      const prepare = owner.waitForAgentPreparation;
      const resumed = createDeferred();
      using replay = vi
        .spyOn(owner, "waitForAgentPreparation")
        .mockImplementationOnce((...args) => {
          const work = prepare(...args);
          resumed.resolve(expectDefined(work, "Expected a pending recovery"));
          return work;
        });
      wake.resolve();
      await withinTest(resumed.promise, signal);
      expect(replay).toHaveBeenCalledWith(
        fixture.scope.agentId,
        expect.objectContaining({ forInput: true, sessionKey: fixture.scope.sessionKey }),
      );
      expect(owner.hasPendingAgents).toBe(false);
      await fixture.finishDispatch();
      expect(sent()).toEqual([runId, later]);
      expect(dispatchInboundMessageMock).toHaveBeenCalledTimes(1);
      expect((await listSessionPendingInputs(fixture.scope)).items).toMatchObject([
        { runId, state: "cancelled", endCause: "user-stop" },
      ]);
    } finally {
      lifetime.abort();
      release.resolve();
      wake.resolve();
      await Promise.allSettled([startup, attempt]);
      fixture.context.agentDatabaseStartup = undefined;
    }
  },
);

function holdActiveReply(scope: Fixture["scope"]) {
  const active = createReplyOperation({
    ...scope,
    target: captureSessionTarget({
      storeScope: scope.storePath,
      sessionKey: scope.sessionKey,
      incarnation: scope.sessionId,
      agentId: scope.agentId,
    }),
    resetTriggered: false,
  });
  active.attachBackend({
    kind: "embedded",
    supportsTranscriptCommitWait: true,
    runId: "holding-replay",
    cancel: vi.fn(),
    messageInjection: { isAvailable: () => false, queueMessage: vi.fn() },
  });

  return active;
}

function prepareRecoveredDispatch(fixture: Fixture, preparingLater: boolean, delivered: string[]) {
  const { scope } = fixture;
  const runId = fixture.params.idempotencyKey;
  const queued = createTestCheckpoint();
  dispatchInboundMessageMock.mockImplementation(async (input) => {
    const options = input.replyOptions;
    if (preparingLater && options?.runId === runId) {
      const source = expectDefined(rpcSourceTesting.get(runId), "Missing first source");
      const run = createQueueTestRun(
        { prompt: fixture.params.message },
        { sessionId: scope.sessionId, agentId: scope.agentId, sessionKey: scope.sessionKey },
      );
      run.abortSignal = source.input.abortSignal;
      run.turnAdoptionLifecycle = options.turnAdoptionLifecycle;
      bindSessionControllerSource(source.input, run);
      expect(
        enqueueFollowupRun(
          scope.sessionKey,
          run,
          createQueueSettings({ mode: "followup" }),
          "none",
          async () => {},
          false,
        ),
      ).toBe(true);
      queued.resolve();
      return {
        deferredToActiveRun: "followup",
        queuedFinal: false,
        counts: { tool: 0, block: 0, final: 0 },
      };
    }
    delivered.push(expectDefined(options?.runId, "Missing dispatched input"));
    await options?.userTurnTranscriptRecorder?.persistApproved();
    return {};
  });

  return queued;
}

function loseStopReceipt(runId: string, outcome: "queued" | "committed", wrapped = false) {
  const lostReply = wrapSqliteWorkerError("Unconfirmed cancellation", "outcome-unknown");
  let omitSource = false;
  let omittedInput: string | undefined;
  let finishes = 0;
  let restore: (() => void) | undefined;
  const hook = interceptPendingInputWorker((worker, context) => {
    let finishing = false;
    let observed: SqliteWorkerOperationAdmission | undefined;
    context.onAdmission = (value) => {
      if (finishing) {
        observed = value;
      }
    };
    return {
      execute: async (command, options) => {
        finishing =
          command.type === "session.pendingInputs.mutate" &&
          isRecord(command.input) &&
          command.input.kind === "finish" &&
          command.input.runId === runId;
        if (!finishing) {
          const result = await worker.execute(command, options);
          if (
            omitSource &&
            command.type === "session.pendingInputs.read" &&
            isRecord(result) &&
            result.kind === "source" &&
            isRecord(result.pending) &&
            result.pending.run_id === runId &&
            result.pending.state === "queued"
          ) {
            omitSource = false;
            omittedInput = String(result.pending.input_id);
            return { ...result, pending: undefined };
          }
          return result;
        }
        finishes++;
        if (outcome === "committed") {
          await worker.execute(command, options);
          const receipt = expectDefined(observed, "Missing original worker admission");
          expect(receipt.settlement?.kind).toBe("completed");
          const spy = vi
            .spyOn(receipt, "settlement", "get")
            .mockReturnValue({ ...receipt.settlement, kind: "unknown" });
          restore = () => spy.mockRestore();
        }
        throw wrapped ? new Error("Lost worker reply", { cause: lostReply }) : lostReply;
      },
    };
  });

  return {
    lostReply,
    omitNextSource() {
      omitSource = true;
    },
    get omittedInput() {
      return omittedInput;
    },
    get finishes() {
      return finishes;
    },
    [Symbol.dispose]() {
      restore?.();
      hook.mockRestore();
    },
  };
}

it.for([
  { outcome: "queued", stage: "first" },
  { outcome: "committed", stage: "first" },
  { outcome: "queued", stage: "restore" },
  { outcome: "queued", stage: "wrapped" },
  { outcome: "queued", stage: "replacement" },
  { outcome: "committed", stage: "replacement" },
  { outcome: "committed", stage: "restore" },
  { outcome: "committed", stage: "cleanup" },
  { outcome: "queued", stage: "prepared" },
  { outcome: "committed", stage: "prepared" },
  { outcome: "queued", stage: "script" },
  { outcome: "committed", stage: "script" },
] as const)(
  "checks a $outcome receipt after an uncertain Stop before letting later work through ($stage)",
  async ({ outcome, stage }, { signal }) => {
    const started = stage !== "first";
    const script = stage === "script";
    const preparingLater = stage === "prepared" || script;
    const created = await createFixture();
    await using fixture = created.fixture;
    const runId = fixture.params.idempotencyKey;
    const later = "younger-pending-input";
    expectStarted(await fixture.send());
    const wake = script
      ? expectDefined(
          await pendingInputs.stageSessionPendingInput(fixture.scope, {
            runId: later,
            scriptWakeOrigin: {
              kind: "script-wake",
              jobId: later,
              jobRevision: "one",
              policy: "{}",
            },
            message: buildPersistedUserTurnMessage({
              text: "Scheduled follow-up",
              idempotencyKey: later,
              provenance: { kind: "internal_system", sourceTool: "cron" },
            }),
            assertCurrent() {},
            trackCompletion: false,
          }),
          "Missing script receipt",
        )
      : undefined;
    if (!wake) {
      expectStarted(
        await fixture.send(
          undefined,
          {},
          { ...fixture.params, idempotencyKey: later, message: "Please do this afterward" },
        ),
      );
    }
    const retained = await retireOriginalInputs(fixture);
    wake?.finish("interrupted", "failed");
    await wake?.settled?.();
    const id = expectDefined(retained.queuedInputIds[0], "Missing stopped input");
    const entered = createTestCheckpoint();
    const release = createDeferred();
    const { scope } = fixture;
    const active = started ? holdActiveReply(scope) : undefined;
    const hold = async () => {
      entered.resolve();
      await release.promise;
    };
    const delivered: string[] = [];
    const readJob = vi.fn(async () => {
      await hold();
      return makeCronJob({
        id: later,
        payload: { kind: "script", script: "return { notify: 'Scheduled follow-up' }" },
      });
    });
    const replayContext = script
      ? { ...fixture.context, cron: { ...fixture.context.cron, readJob } }
      : fixture.context;
    using target = script
      ? vi.spyOn(cronTarget, "captureCronJobTurnTarget").mockResolvedValue({
          ...retained.target,
          generation: getAgentEventLifecycleGeneration(),
          retainedScriptWake: { jobId: later, jobRevision: "one" },
          deliveryContext: { channel: "webchat" },
        })
      : undefined;
    using handoff = script
      ? vi
          .spyOn(sessionEvents, "enqueueSessionEventForHost")
          .mockImplementation((_text, options) => {
            delivered.push(
              expectDefined(options.recoverScriptWake, "Missing recovered wake").row.run_id,
            );
            return {
              id: later,
              cancel: () => false,
              accepted: Promise.resolve({ ok: true }),
              settled: Promise.resolve({
                status: "cancelled",
                executionStarted: false,
                delivered: false,
              }),
            };
          })
      : undefined;
    const recover = operatorRecovery.restoreGatewayQueuedOperatorRecovery;
    const after = dashboardAuthority.createChatSendDashboardAuthority;
    using prep =
      stage === "restore" || stage === "cleanup" || stage === "replacement" || stage === "wrapped"
        ? vi
            .spyOn(operatorRecovery, "restoreGatewayQueuedOperatorRecovery")
            .mockImplementationOnce(recover)
            .mockImplementationOnce(async (params) => {
              await hold();
              return recover(params);
            })
        : vi
            .spyOn(dashboardAuthority, "createChatSendDashboardAuthority")
            .mockImplementation(async (params) => {
              if (
                params.admission.sourceRef.input ===
                rpcSourceTesting.get(preparingLater ? later : runId)?.input
              ) {
                await hold();
              }
              return after(params);
            });
    using dispatch = vi.spyOn(inProcess, "dispatchGatewayRequestInProcess");
    const sent = () =>
      dispatch.mock.calls.map(([, p]) => (isRecord(p) ? p.idempotencyKey : undefined));
    const queued = prepareRecoveredDispatch(fixture, preparingLater, delivered);
    using fault = loseStopReceipt(runId, outcome, stage === "wrapped");
    const lifetime = new AbortController();
    const replay = continueSessionQueuedInputs(replayContext, retained.target, {
      ...retained,
      signal: lifetime.signal,
    });
    try {
      await entered.waitBefore(replay, "Never reached recovery", signal);
      if (preparingLater) {
        await queued.waitBefore(replay, "Earlier input never enqueued", signal);
      }
      expect(prep).toHaveBeenCalledTimes(started && !script ? 2 : 1);
      if (started) {
        const source = expectDefined(rpcSourceTesting.get(runId), "Missing queued source");
        expect(isRpcSourceWaitingForTurn(source)).toBe(true);
      }
      const respond = vi.fn<RespondFn>();
      const cleanup = new Error("Executor release failed");
      const capture = agentExecution.captureOpenClawAgentDatabaseExecutionAsync;
      using releaseFailure =
        stage === "cleanup"
          ? vi
              .spyOn(agentExecution, "captureOpenClawAgentDatabaseExecutionAsync")
              .mockImplementation(async (...args) => {
                const executor = await capture(...args);
                const close = executor.release.bind(executor);
                const run = executor.runExisting.bind(executor);
                let lost = false;
                executor.runExisting = async (...params) => {
                  try {
                    return await run(...params);
                  } catch (error) {
                    lost = collectNestedErrorCandidates(error).includes(fault.lostReply);
                    throw error;
                  }
                };
                executor.release = async () => {
                  await close();
                  if (lost) {
                    throw cleanup;
                  }
                };
                return executor;
              })
          : undefined;
      await expect(stopRecoveringInput(fixture, respond, "uncertain")).rejects.toSatisfy(
        (error: unknown) => {
          if (releaseFailure) {
            const causes = collectNestedErrorCandidates(error);
            expect(causes).toContain(fault.lostReply);
            expect(causes).toContain(cleanup);
          }
          return hasSqliteWorkerOutcomeUnknown(error);
        },
      );
      expect(respond).not.toHaveBeenCalled();
      release.resolve();
      const blocked = expectDefined(await replay, "Expected a deferred cancellation");
      active?.complete();
      if (script) {
        expect(target).toHaveBeenCalledOnce();
        expect(handoff).not.toHaveBeenCalled();
      }
      expect(delivered).toEqual([]);
      const attempted = stage === "prepared" ? [runId, later] : [runId];
      expect(sent()).toEqual(attempted);
      const first = (await listSessionPendingInputs(fixture.scope)).items.find(
        (row) => row.runId === runId,
      );
      expect(first?.state).toBe(outcome === "committed" ? "cancelled" : "queued");
      expect(
        owners.hasRegisteredSessionPendingInputOwner(retained.target.storePath, {
          input_id: id,
          session_key: fixture.scope.sessionKey,
          session_id: fixture.scope.sessionId,
        }),
      ).toBe(true);
      expect(
        (await readSessionQueuedInputPage(retained.target)).rows.map((row) => row.run_id),
      ).toEqual([later]);
      if (stage === "replacement") {
        await replaceSessionEntry(
          { agentId: scope.agentId, storePath: scope.storePath, sessionKey: scope.sessionKey },
          { sessionId: "next-session", updatedAt: Date.now() },
        );
        await blocked.resume();
        expect(blocked.retryInBackground).toBe(false);
        expect(delivered).toEqual([]);
        expect(fault.finishes).toBe(1);
        expect(
          owners.hasRegisteredSessionPendingInputOwner(retained.target.storePath, {
            input_id: id,
            session_key: fixture.scope.sessionKey,
            session_id: fixture.scope.sessionId,
          }),
        ).toBe(false);
        return;
      }
      if (stage === "wrapped") {
        using missing = vi
          .spyOn(inputHistory, "readSessionPendingInput")
          .mockResolvedValueOnce(undefined);
        await expect(blocked.resume()).rejects.toThrow(/earlier message cancellation/);
        expect(missing).toHaveBeenCalledWith(
          expect.objectContaining({ sessionId: scope.sessionId }),
          id,
        );
        expect(blocked.retryInBackground).toBe(true);
        expect(delivered).toEqual([]);
        expect(fault.finishes).toBe(1);
      }
      if (stage === "restore" && outcome === "queued") {
        fault.omitNextSource();
        await expect(blocked.resume()).rejects.toBe(fault.lostReply);
        expect(fault.omittedInput).toBe(id);
        expect(blocked.retryInBackground).toBe(true);
        expect(delivered).toEqual([]);
        expect(fault.finishes).toBe(1);
      }
      const result = await Promise.allSettled([blocked.resume()]);
      if (outcome === "committed") {
        await fixture.finishDispatch();
      }
      expect(fault.finishes).toBe(1);
      expect(sent()).toEqual(
        outcome === "committed" && !script ? [...attempted, later] : attempted,
      );
      expect(delivered).toEqual(outcome === "committed" ? [later] : []);
      expect(result[0]?.status).toBe(outcome === "committed" ? "fulfilled" : "rejected");
      expect(blocked.retryInBackground).toBe(outcome !== "committed");
      if (stage === "cleanup") {
        await expect(
          dismissRetiredSessionPendingInputs(fixture.scope, [id], () => retained.assertCurrent(), {
            profileId: created.profile.id,
          }),
        ).resolves.toMatchObject({ kind: "dismissed", inputIds: [id] });
        expect(
          (await listSessionPendingInputs(fixture.scope)).items.find((row) => row.id === id),
        ).toMatchObject({ state: "cancelled", endCause: "delete", message: { display: false } });
      }
      expect(
        owners.hasRegisteredSessionPendingInputOwner(retained.target.storePath, {
          input_id: id,
          session_key: fixture.scope.sessionKey,
          session_id: fixture.scope.sessionId,
        }),
      ).toBe(outcome !== "committed");
    } finally {
      lifetime.abort();
      release.resolve();
      active?.complete();
      if (preparingLater) {
        clearFollowupQueue(scope.sessionKey, "reset");
      }
      await Promise.allSettled([replay]);
      await fixture.finishDispatch();
    }
    if (outcome === "queued") {
      expect(
        (await listSessionPendingInputs(scope)).items.find((row) => row.runId === runId)?.state,
      ).toBe("queued");
    }
  },
);

it.for(["restore", "before adoption", "younger failure", "two Stops"] as const)(
  "holds the mailbox during replay: %s",
  async (stage, { signal }) => {
    const early = stage === "before adoption";
    const both = stage === "two Stops";
    const created = await createFixture();
    await using fixture = created.fixture;
    const { scope, context } = fixture;
    const runId = fixture.params.idempotencyKey;
    expectStarted(await fixture.send());
    expectStarted(
      await fixture.send(
        undefined,
        {},
        { ...fixture.params, idempotencyKey: "later-replay", message: "Afterward" },
      ),
    );
    const retained = await retireOriginalInputs(fixture);
    const active = holdActiveReply(scope);
    const delivered: string[] = [];
    const queued = prepareRecoveredDispatch(fixture, !early, delivered);
    const entered = createTestCheckpoint();
    const release = createDeferred();
    const recover = operatorRecovery.restoreGatewayQueuedOperatorRecovery;
    const prepare = attachments.prepareChatSendAttachments;
    const dashboard = dashboardAuthority.createChatSendDashboardAuthority;
    const hold = async () => {
      entered.resolve();
      await release.promise;
    };
    using prep = early
      ? vi.spyOn(attachments, "prepareChatSendAttachments").mockImplementationOnce(async (p) => {
          await hold();
          return prepare(p);
        })
      : both
        ? vi
            .spyOn(dashboardAuthority, "createChatSendDashboardAuthority")
            .mockImplementationOnce(dashboard)
            .mockImplementationOnce(async (p) => {
              await hold();
              return dashboard(p);
            })
        : vi
            .spyOn(operatorRecovery, "restoreGatewayQueuedOperatorRecovery")
            .mockImplementationOnce(recover)
            .mockImplementationOnce(async (p) => {
              await hold();
              if (stage === "younger failure") {
                throw new Error("Later input rejected");
              }
              return recover(p);
            });
    const writing = createTestCheckpoint();
    const refused = createDeferred();
    const attempts: string[] = [];
    let unavailable = true;
    using _ = interceptPendingInputWorker((worker) => ({
      execute: async (command, options) => {
        if (
          unavailable &&
          command.type === "session.pendingInputs.mutate" &&
          isRecord(command.input) &&
          command.input.kind === "finish"
        ) {
          attempts.push(String(command.input.runId));
          if (both && command.input.runId === runId) {
            writing.resolve();
            await refused.promise;
          }
          throw new Error("write unavailable");
        }
        return worker.execute(command, options);
      },
    }));
    const next = new AbortController();
    let claim: SessionControllerMailboxClaim | undefined;
    const lifetime = new AbortController();
    const replay = continueSessionQueuedInputs(context, retained.target, {
      ...retained,
      signal: lifetime.signal,
    });
    try {
      await entered.waitBefore(replay, "No later admission", signal);
      if (!early) {
        await queued.waitBefore(replay, "No first input", signal);
      }
      const source = expectDefined(rpcSourceTesting.get(runId), "Missing first source");
      expect(isRpcSourceWaitingForTurn(source)).toBe(true);
      const start = vi.fn((owned: SessionControllerMailboxClaim) => {
        claim = owned;
      });
      const task = submitSessionControllerTask(scope.sessionKey, {
        target: source.input.target,
        signal: next.signal,
        start,
      });
      void task.catch(() => {});
      const respond = vi.fn<RespondFn>();
      const first = stopRecoveringInput(fixture, respond, "stop-while-restoring");
      void first.catch(() => {});
      if (both) {
        await writing.waitBefore(first, "No older cancellation", signal);
        const other = expectDefined(rpcSourceTesting.get("later-replay"), "Missing later source");
        const cancelling = createTestCheckpoint();
        other.input.abortSignal.addEventListener("abort", () => cancelling.resolve(), {
          once: true,
        });
        release.resolve();
        const params = { sessionKey: scope.sessionKey, runId: "later-replay", userInitiated: true };
        const second = handleChatAbortRequest({
          params,
          req: { type: "req", id: "stop-later", method: "chat.abort", params },
          client: fixture.client,
          context,
          respond,
          isWebchatConnect: () => true,
        });
        void second.catch(() => {});
        await cancelling.waitBefore(second, "Later input was not stopped", signal);
        refused.resolve();
        await expectUnconfirmedStop(second, "write unavailable");
      }
      await expectUnconfirmedStop(first, "write unavailable");
      expect(respond).not.toHaveBeenCalled();
      active.complete();
      const rows = await listSessionPendingInputs(scope);
      expect(rows.items.map((row) => row.state)).toEqual(["queued", "queued"]);
      expect(prep).toHaveBeenCalledTimes(early ? 1 : 2);
      expect(start).not.toHaveBeenCalled();
      expect(delivered).toEqual([]);
      release.resolve();
      const blocked = expectDefined(await replay, "missing deferred stop");
      expect(start).not.toHaveBeenCalled();
      expect(blocked.retryInBackground).toBe(true);
      expect(attempts).toEqual(
        both || stage === "younger failure" ? [runId, "later-replay"] : [runId],
      );
      unavailable = false;
      const resumed = blocked.resume();
      if (both) {
        await resumed;
        expect((await listSessionPendingInputs(scope)).items).toMatchObject([
          { runId, state: "cancelled", endCause: "user-stop" },
          { runId: "later-replay", state: "cancelled", endCause: "user-stop" },
        ]);
      }
      await withinTest(task, signal);
      expect(start).toHaveBeenCalledOnce();
      expect(
        (await listSessionPendingInputs(scope)).items.find((r) => r.runId === runId),
      ).toMatchObject({ state: "cancelled", endCause: "user-stop" });
      releaseSessionControllerClaim(expectDefined(claim, "missing claim"));
      claim = undefined;
      await resumed;
      await fixture.finishDispatch();
      expect(delivered).toEqual(both ? [] : ["later-replay"]);
    } finally {
      refused.resolve();
      lifetime.abort();
      next.abort();
      if (claim) {
        releaseSessionControllerClaim(claim);
      }
      release.resolve();
      active.complete();
      clearFollowupQueue(scope.sessionKey, "reset");
      await Promise.allSettled([replay]);
      await fixture.finishDispatch();
    }
  },
);

it.for(["worker exit", "deferred worker exit", "queued", "committed"] as const)(
  "keeps the next turn behind a failed Stop while replay is idle: %s",
  async (outcome, { signal }) => {
    const created = await createFixture();
    await using fixture = created.fixture;
    const { scope, context } = fixture;
    const runId = fixture.params.idempotencyKey;
    expectStarted(await fixture.send());
    const deferred = outcome === "deferred worker exit";
    const later = "access-waiting";
    if (deferred) {
      expectStarted(
        await fixture.send(
          undefined,
          {},
          { ...fixture.params, idempotencyKey: later, message: "Later" },
        ),
      );
    }
    const retained = await retireOriginalInputs(fixture);
    const recover = operatorRecovery.restoreGatewayQueuedOperatorRecovery;
    const unavailable = new GatewayOperatorAccessUnavailableError();
    using admission = deferred
      ? vi
          .spyOn(operatorRecovery, "restoreGatewayQueuedOperatorRecovery")
          .mockImplementationOnce(recover)
          .mockRejectedValue(unavailable)
      : undefined;
    await patchSessionEntryCore(retained.target, () => ({
      resumeAfterRestart: undefined,
      lifecycleRunId: undefined,
      status: "done",
    }));
    setRuntimeConfigSnapshot({ ...getRuntimeConfig(), session: { store: scope.storePath } });
    const lifetime = new AbortController();
    context.agentDatabaseStartup = createAgentDatabaseStartupObservation(
      new Map(),
      lifetime.signal,
    );
    const active = holdActiveReply(scope);
    const delivered: string[] = [];
    const queued = prepareRecoveredDispatch(fixture, true, delivered);
    const next = new AbortController();
    const retry = createDeferred();
    const checked = createDeferred();
    const release = createDeferred();
    const sleep = backoff.sleepWithAbort;
    let waiting = false;
    using clock = vi.spyOn(backoff, "sleepWithAbort").mockImplementation((ms, sig, ...args) => {
      if (sig !== lifetime.signal) {
        return sleep(ms, sig, ...args);
      }
      if (!waiting) {
        waiting = true;
        return retry.promise;
      }
      checked.resolve();
      return release.promise;
    });
    let claim: SessionControllerMailboxClaim | undefined;
    try {
      await resumeMarkedSessions({ context, signal: lifetime.signal, log: context.logGateway });
      await withinTest(queued.promise, signal);
      if (admission) {
        expect(admission).toHaveBeenCalledTimes(2);
      }
      const source = expectDefined(rpcSourceTesting.get(runId), "Missing queued source");
      expect(isRpcSourceWaitingForTurn(source)).toBe(true);
      const respond = vi.fn<RespondFn>();
      using fault =
        outcome === "queued" || outcome === "committed"
          ? loseStopReceipt(runId, outcome)
          : undefined;
      if (!fault) {
        using terminate = captureCommandWorker("session.pendingInputs.mutate");
        let stopped: Promise<number> | undefined;
        using _ = refusePendingInputCommit({
          operation: "finish",
          runId,
          sessionId: scope.sessionId,
          message: "late refusal",
          beforeRefusal: () => {
            stopped = terminate();
          },
        });
        await expect(stopRecoveringInput(fixture, respond, "late-exit")).rejects.toThrow();
        await expectDefined(stopped, "Stop did not reach the worker commit");
      } else {
        await expect(stopRecoveringInput(fixture, respond, "late-unknown")).rejects.toSatisfy(
          hasSqliteWorkerOutcomeUnknown,
        );
      }
      expect(respond).not.toHaveBeenCalled();
      const start = vi.fn((owned: SessionControllerMailboxClaim) => {
        claim = owned;
      });
      const task = submitSessionControllerTask(scope.sessionKey, {
        target: source.input.target,
        signal: next.signal,
        start,
      });
      void task.catch(() => {});
      active.complete();
      const read = async () =>
        (await listSessionPendingInputs(scope)).items.filter((row) => row.runId === runId);
      expect(await read()).toMatchObject([
        { runId, state: outcome === "committed" ? "cancelled" : "queued" },
      ]);
      expect(start).not.toHaveBeenCalled();
      expect(clock).toHaveBeenCalled();
      if (admission) {
        await expect(
          context.agentDatabaseStartup.waitForAgentPreparation(scope.agentId, {
            forInput: true,
            sessionKey: scope.sessionKey,
            signal,
          }),
        ).rejects.toBe(unavailable);
        expect(admission).toHaveBeenCalledTimes(2);
      }
      retry.resolve();
      if (outcome === "queued") {
        await withinTest(checked.promise, signal);
        expect(start).not.toHaveBeenCalled();
        expect(await read()).toMatchObject([{ runId, state: "queued" }]);
      } else {
        await withinTest(task, signal);
        expect(start).toHaveBeenCalledOnce();
        expect(await read()).toMatchObject([{ runId, state: "cancelled", endCause: "user-stop" }]);
      }
      if (admission) {
        expect(admission).toHaveBeenCalledTimes(2);
        expect(
          (await listSessionPendingInputs(scope)).items.find((row) => row.runId === later)?.state,
        ).toBe("queued");
        releaseSessionControllerClaim(expectDefined(claim, "Missing successor claim"));
        claim = undefined;
        admission.mockImplementation(recover);
        const resume = () =>
          context.agentDatabaseStartup?.waitForAgentPreparation(scope.agentId, {
            forInput: true,
            sessionKey: scope.sessionKey,
            signal,
          });
        await resume();
        await fixture.finishDispatch();
        await resume();
        expect(admission).toHaveBeenCalledTimes(3);
        expect(delivered).toEqual([later]);
      }
      if (fault) {
        expect(fault.finishes).toBe(1);
      }
    } finally {
      next.abort();
      if (claim) {
        releaseSessionControllerClaim(claim);
      }
      lifetime.abort();
      retry.resolve();
      release.resolve();
      active.complete();
      clearFollowupQueue(scope.sessionKey, "reset");
      context.agentDatabaseStartup = undefined;
      await fixture.finishDispatch();
    }
  },
);
