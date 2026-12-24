import { expectDefined } from "@openclaw/normalization-core/expect";
import { beforeEach, expect, it, vi } from "vitest";
import { awaitGateBeforeSettlement, createDeferred } from "../../test/helpers/promise.js";
import {
  createAgentRunDirectAbortError,
  createAgentRunRestartAbortError,
} from "../agents/run-termination.js";
import type { dispatchInboundMessage } from "../auto-reply/dispatch.js";
import { getRequesterProfile } from "../auto-reply/requester-profile.js";
import { getRuntimeConfig } from "../config/config.js";
import { resolveStateDir } from "../config/paths.js";
import { setRuntimeConfigSnapshot } from "../config/runtime-snapshot.js";
import {
  appendSessionTranscriptReport,
  appendTranscriptMessage,
  listSessionPendingInputs,
  patchSessionEntryCore,
} from "../config/sessions/session-accessor.js";
import { prepareSqliteScope } from "../config/sessions/session-accessor.sqlite-scope.js";
import {
  captureSessionQueuedInputsForRestart,
  readSessionQueuedInputPage,
} from "../config/sessions/session-pending-input-history.js";
import * as pendingInputStore from "../config/sessions/session-pending-input-store.js";
import { addSessionMember } from "../config/sessions/session-sharing-store.js";
import { loadSessionTranscriptEvents } from "../config/sessions/session-transcript-events.js";
import {
  getAgentEventLifecycleGeneration,
  rotateAgentEventLifecycleGeneration,
} from "../infra/agent-events.js";
import { GatewayOperatorAccessUnavailableError } from "../infra/operator-authority-error.js";
import { GatewayDispatchUnavailableError } from "../infra/restart-recovery-errors.js";
import {
  GatewayDrainingError,
  markGatewayRestartDraining,
  resetGatewayWorkAdmission,
} from "../process/gateway-work-admission.js";
import {
  getRpcSource,
  requestRpcSourceCancellation,
} from "../sessions/session-controller.rpc-sources.js";
import * as turnMedia from "../sessions/user-turn-transcript-media.js";
import { createAgentDatabaseStartupObservation } from "../state/agent-database-startup-observation.js";
import { openOpenClawAgentDatabase } from "../state/openclaw-agent-db.js";
import { setDisplayName, setUserProfileRole } from "../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../state/user-profiles.js";
import { createTestGatewayScheduler } from "../test-utils/gateway-scheduler-clock.js";
import { useUserProfileCatalogForTest } from "../test-utils/user-profile-catalog.js";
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
    ).toHaveLength(notices);
    expect((await listSessionPendingInputs(fixture.scope)).items).toMatchObject([
      { state: "cancelled", endCause },
    ]);
  },
);

it.each(["current", "revoked at signal"] as const)(
  "stops a recovered input before its recorder reattaches (%s)",
  async (access) => {
    const created = await createFixture();
    await using fixture = created.fixture;
    expectStarted(await fixture.send());
    const retained = await retireOriginalInputs(fixture);
    const entered = createDeferred();
    const release = createDeferred();
    const stage = turnMedia.stageUserTurnPendingInput;
    using staging = vi
      .spyOn(turnMedia, "stageUserTurnPendingInput")
      .mockImplementation(async (...args) => {
        entered.resolve();
        await release.promise;
        return stage(...args);
      });
    const replay = continueSessionQueuedInputs(fixture.context, retained.target, retained);
    try {
      await awaitGateBeforeSettlement(entered.promise, replay, "Replay did not reach staging");
      const params = {
        sessionKey: fixture.scope.sessionKey,
        runId: fixture.params.idempotencyKey,
        userInitiated: true,
      };
      const source = expectDefined(getRpcSource(params.runId), "recovering input");
      const respond = vi.fn();
      const stop = (authority: AbortSignal) =>
        handleChatAbortRequest({
          sessionMutationCommitGuard: () => authority.throwIfAborted(),
          params,
          req: { type: "req", id: "stop-recovery", method: "chat.abort", params },
          client: fixture.client,
          context: fixture.context,
          respond,
          isWebchatConnect: () => true,
        });
      const revoked = new Error("Stop requester lost access");
      await expect(stop(AbortSignal.abort(revoked))).rejects.toThrow(revoked);
      expect(source.input.abortSignal.aborted).toBe(false);
      expect(respond).not.toHaveBeenCalled();
      expect((await readSessionQueuedInputPage(retained.target)).rows).toMatchObject([
        { input_id: retained.queuedInputIds[0], run_id: params.runId, state: "queued" },
      ]);
      const authority = new AbortController();
      if (access === "revoked at signal") {
        source.input.abortSignal.addEventListener("abort", () => authority.abort(revoked), {
          once: true,
        });
      }
      await stop(authority.signal);
      if (access === "revoked at signal") {
        expect(respond.mock.calls[0]?.slice(0, 3)).toEqual([
          false,
          undefined,
          expect.objectContaining({
            code: "UNAVAILABLE",
            message: expect.stringContaining(revoked.message),
          }),
        ]);
      } else {
        expect(respond.mock.calls[0]?.slice(0, 2)).toEqual([
          true,
          expect.objectContaining({ aborted: true }),
        ]);
      }
      expect(source.input.abortSignal.aborted).toBe(true);
      expect((await listSessionPendingInputs(fixture.scope)).items).toMatchObject([
        { state: "cancelled", endCause: "user-stop" },
      ]);
    } finally {
      release.resolve();
      await replay;
    }
    expect(staging).toHaveBeenCalledOnce();
    expect((await readSessionQueuedInputPage(retained.target)).rows).toEqual([]);
    expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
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
  ["saved", "admission"],
  ["refused", "admission"],
  ["refused", "attachments"],
] as const)(
  "settles an accepted Stop before recovery moves past its message (%s during %s)",
  async (write, stage) => {
    const created = await createFixture();
    await using fixture = created.fixture;
    expectStarted(await fixture.send());
    const later = { ...fixture.params, message: "LATER_INPUT", idempotencyKey: "later-input" };
    expectStarted(await fixture.send(undefined, {}, later));
    const retained = await retireOriginalInputs(fixture);
    const stoppedRunId = fixture.params.idempotencyKey;
    let stopped: Promise<PromiseSettledResult<void>[]> | undefined;
    const refused = new Error("Refused recovered Stop write");
    const drained = new GatewayDrainingError();
    using store = vi.spyOn(pendingInputStore, "preparePendingInputStore");
    const stop = () => {
      if (write === "refused") {
        store.mockRejectedValueOnce(refused);
      }
      const source = expectDefined(getRpcSource(stoppedRunId), "recovering input");
      requestRpcSourceCancellation(source, createAgentRunDirectAbortError("user-stop"));
      stopped = Promise.allSettled([source.adapter.queuedInputCancellation]);
    };
    const admit = admissionCleanup.prepareAdmittedChatSendDispatch;
    using setup = vi.spyOn(admissionCleanup, "prepareAdmittedChatSendDispatch");
    const prepareAttachments = attachments.prepareChatSendAttachments;
    using prepare = vi.spyOn(attachments, "prepareChatSendAttachments");
    if (stage === "admission") {
      setup.mockImplementationOnce(async (args) => {
        stop();
        await expect(admit(args)).rejects.toThrow();
        markGatewayRestartDraining();
        throw drained;
      });
    } else {
      prepare.mockImplementationOnce((args) => {
        stop();
        return prepareAttachments(args);
      });
    }
    const states = async () =>
      Object.fromEntries(
        (await listSessionPendingInputs(fixture.scope)).items.map(({ runId, state, endCause }) => [
          runId,
          endCause ? `${state}: ${endCause}` : state,
        ]),
      );
    try {
      const deferred = expectDefined(
        await continueSessionQueuedInputs(fixture.context, retained.target, retained),
        "deferred queue",
      );
      expect(deferred.error === refused).toBe(write === "refused");
      expect(await stopped).toMatchObject([
        write === "saved" ? { status: "fulfilled" } : { status: "rejected", reason: refused },
      ]);
      expect(await states()).toEqual({
        [stoppedRunId]: write === "saved" ? "cancelled: user-stop" : "queued",
        [later.idempotencyKey]: "queued",
      });
      expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
      if (write === "saved") {
        resetGatewayWorkAdmission();
        const dispatched: string[] = [];
        dispatchInboundMessageMock.mockImplementation(async (input) => {
          dispatched.push(input.ctx.RawBody ?? input.ctx.Body ?? "");
          await input.replyOptions?.userTurnTranscriptRecorder?.persistApproved();
          return {};
        });
        await deferred.resume();
        await fixture.finishDispatch();
        expect(dispatched).toEqual([expect.stringContaining(later.message)]);
      }
    } finally {
      resetGatewayWorkAdmission();
    }
  },
);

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
