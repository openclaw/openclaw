import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred, withinTest } from "../../../test/helpers/promise.js";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { createEnteredGate } from "../../agents/entered-gate.test-support.js";
import type { dispatchInboundMessage } from "../../auto-reply/dispatch.js";
import { getRuntimeConfig } from "../../config/config.js";
import { resolveStateDir } from "../../config/paths.js";
import { setRuntimeConfigSnapshot } from "../../config/runtime-snapshot.js";
import * as sessionAccessor from "../../config/sessions/session-accessor.js";
import {
  listSessionPendingInputs,
  loadSessionEntry,
  patchSessionEntryCore,
} from "../../config/sessions/session-accessor.js";
import { prepareSqliteScope } from "../../config/sessions/session-accessor.sqlite-scope.js";
import * as involvementStore from "../../config/sessions/session-involvement-store.js";
import {
  captureSessionQueuedInputsForRestart,
  readSessionQueuedInputPage,
} from "../../config/sessions/session-pending-input-history.js";
import { parseSessionPendingInputMessage } from "../../config/sessions/session-pending-input-value.js";
import {
  addSessionMember,
  readSessionMembersInWorker,
  removeSessionMember,
} from "../../config/sessions/session-sharing-store.js";
import { rotateAgentEventLifecycleGeneration } from "../../infra/agent-events.js";
import * as workerAdmission from "../../infra/sqlite-worker-operation-admission.js";
import { sqliteWorkerOwnerProbe } from "../../infra/sqlite-worker-owner-probe.test-support.js";
import type { UserTurnTranscriptRecorder } from "../../sessions/user-turn-transcript.js";
import { prepareUserProfileCatalog } from "../../state/user-profile-list.js";
import { ensureOpenClawIdInvitePlaceholder } from "../../state/user-profile-openclaw-id.worker.js";
import { setDisplayName, setUserProfileRole } from "../../state/user-profile-writes.worker.js";
import { ensureProfileForEmail } from "../../state/user-profiles.js";
import { createTestGatewayScheduler } from "../../test-utils/gateway-scheduler-clock.js";
import { useUserProfileCatalogForTest } from "../../test-utils/user-profile-catalog.js";
import { prepareGatewayRecipientProfile } from "../expected-profile.js";
import { createMentionInbox } from "../mention-inbox.js";
import { readMentionInbox, dismissMentionInbox } from "../mention-inbox.test-support.js";
import {
  createOperatorRecoveryFixture,
  pairedOperator,
} from "../operator-run-recovery.test-support.js";
import { continueSessionQueuedInputs } from "../queued-chat-inputs.js";
import { handleGatewayRequest } from "../server-methods.js";
import { persistRunningSessionsForRestart } from "../session-restart-resume.js";
import * as sharingTargetRead from "../session-sharing-target-read.js";
import { dispatchInboundMessageMock, installGatewayTestHooks, testState } from "../test-helpers.js";
import { useBrowserFollowupFixture } from "./chat-send-pending-inputs.test-support.js";
import type { GatewayClient, RespondFn } from "./types.js";
installGatewayTestHooks();
const createBrowserFollowupFixture = useBrowserFollowupFixture();
const prepareProfileCatalog = useUserProfileCatalogForTest();
beforeEach(() => prepareProfileCatalog());

function expectStarted(respond: RespondFn, payload: Record<string, unknown> = {}) {
  expect(respond).toHaveBeenCalledWith(
    true,
    expect.objectContaining({ status: "started", ...payload }),
    undefined,
    expect.anything(),
  );
}

type FollowupFixture = Awaited<ReturnType<typeof createBrowserFollowupFixture>>;
const pending = (fixture: FollowupFixture) => listSessionPendingInputs(fixture.scope);
function expectNotStarted(respond: RespondFn) {
  expect(respond).toHaveBeenCalledOnce();
  expect(respond).not.toHaveBeenCalledWith(
    true,
    expect.objectContaining({ status: "started" }),
    undefined,
    expect.anything(),
  );
}
async function expectUncommitted(fixture: FollowupFixture) {
  expect(await pending(fixture)).toEqual({ items: [], total: 0 });
  expect(fixture.readTranscript()).toEqual(fixture.activeTranscript);
}
function holdResumedDispatch() {
  const recorder = createDeferred<UserTurnTranscriptRecorder>();
  const release = createDeferred();
  dispatchInboundMessageMock.mockImplementation(async (options: unknown) => {
    const { replyOptions } = options as Parameters<typeof dispatchInboundMessage>[0];
    if (replyOptions?.userTurnTranscriptRecorder) {
      recorder.resolve(replyOptions.userTurnTranscriptRecorder);
    }
    await release.promise;
    return {};
  });
  return { recorder: recorder.promise, release: () => release.resolve() };
}
async function admitPending(fixture: FollowupFixture) {
  expectStarted(await fixture.send());
  const recorder = await fixture.dispatchedRecorder;
  const { items, total } = await pending(fixture);
  expect(total).toBe(1);
  expect(items[0]).toBeDefined();
  return { recorder, original: items[0] };
}

describe("committed human mentions", () => {
  async function createMentionFixture(
    options: {
      active?: boolean;
      preserveContent?: boolean;
      guest?: boolean;
      creator?: "alice" | "carol";
      agentTurn?: boolean;
    } = {},
  ) {
    const createProfile = (name: string) => {
      const profile = ensureProfileForEmail(`${name.toLowerCase()}@mentions.example.test`);
      setDisplayName(profile.id, name);
      return { profileId: profile.id, displayName: name, hasAvatar: false, updatedAt: 1 };
    };
    const alice = createProfile("Alice"),
      bob = createProfile("Bob"),
      carol = createProfile("Carol");
    const { creator, agentTurn, ...sessionOptions } = options;
    if (agentTurn) {
      testState.agentsConfig = { entries: { main: { identity: { name: "Robo" } } } };
    }
    const fixture = await createBrowserFollowupFixture({
      preserveContent: true,
      ...sessionOptions,
      ...(creator
        ? {
            createdActor: {
              type: "human",
              source: "profile",
              id: creator === "alice" ? alice.profileId : carol.profileId,
            } as const,
          }
        : {}),
      ...(options.guest
        ? {
            sessionKey: "agent:main:dashboard:guest-mentions",
            createdActor: { type: "human", source: "profile", id: alice.profileId },
          }
        : {}),
    });
    fixture.client.authenticatedUserProfile = alice;
    const bobClient = { ...fixture.client, connId: "bob-one", authenticatedUserProfile: bob };
    const carolClient = { ...fixture.client, connId: "carol", authenticatedUserProfile: carol };
    const profileCatalog = await prepareUserProfileCatalog();
    for (const client of [fixture.client, bobClient, carolClient]) {
      prepareGatewayRecipientProfile(client);
    }
    const mentionBroadcast = vi.fn();
    const inbox = createMentionInbox({
      scheduler: createTestGatewayScheduler(),
      gatewayInstanceId: "chat-mention-commit-test",
      getRuntimeConfig,
      getClients: () => [fixture.client, bobClient, carolClient],
      broadcastToConnIds: mentionBroadcast,
    });
    fixture.context.mentionInbox = inbox;
    fixture.params.message = "@Bob could you review this?";
    if (agentTurn) {
      fixture.params.message += " Robo, please review too.";
    }
    fixture.params.mentions = [{ profileId: bob.profileId, start: 0, end: 4 }];
    const read = async (client: GatewayClient = bobClient) =>
      (await readMentionInbox(inbox, client)).items;
    const cleanup = () =>
      fixture
        .cleanup()
        .then(() => inbox.dispose())
        .finally(profileCatalog.release);
    return {
      ...fixture,
      bobClient,
      carolClient,
      inbox,
      read,
      mentionBroadcast,
      cleanup,
      [Symbol.asyncDispose]: cleanup,
    };
  }

  async function createGuestMentionFixture() {
    const fixture = await createMentionFixture({ active: false, guest: true });
    await patchSessionEntryCore(fixture.scope, () => ({ displayName: "Guest mentions" }));
    const cfg = getRuntimeConfig();
    setRuntimeConfigSnapshot({
      ...cfg,
      gateway: {
        ...cfg.gateway,
        roles: {
          default: "guest",
          definitions: {
            administrator: {
              agents: "*",
              scopes: ["operator.admin"],
              sessions: { others: "write" },
            },
            disabled: { agents: [], scopes: [], sessions: { others: "none" } },
            guest: {
              agents: ["main"],
              scopes: ["operator.sessions.read", "operator.sessions.write"],
              sessions: { others: "none" },
            },
          },
        },
      },
    });
    fixture.client.connect = {
      ...fixture.client.connect,
      scopes: ["operator.sessions.read", "operator.sessions.write"],
    };
    setUserProfileRole(fixture.bobClient.authenticatedUserProfile.profileId, "administrator");
    const request = async (method: string, params: Record<string, unknown>) => {
      const respond = vi.fn<RespondFn>();
      await handleGatewayRequest({
        req: { type: "req", id: "guest-mention", method, params },
        client: fixture.client,
        context: fixture.context,
        isWebchatConnect: () => true,
        respond,
      });
      return respond;
    };
    return { ...fixture, request };
  }

  it("lets a session-only guest look up and send a mention through the dispatcher", async () => {
    await using fixture = await createGuestMentionFixture();
    const lookup = await fixture.request("users.mentionable", {
      sessionKey: fixture.scope.sessionKey,
      query: "Bob",
    });
    expect(lookup).toHaveBeenCalledWith(
      true,
      {
        users: [
          {
            profileId: fixture.bobClient.authenticatedUserProfile.profileId,
            displayName: "Bob",
            avatarUrl: expect.stringContaining(
              `/api/users/${fixture.bobClient.authenticatedUserProfile.profileId}/avatar`,
            ),
            online: true,
          },
        ],
        truncated: false,
      },
      undefined,
    );
    expectStarted(await fixture.send(vi.fn(), {}));
    await fixture.finishDispatch();
    expect(await fixture.read()).toMatchObject([
      {
        senderProfileId: fixture.client.authenticatedUserProfile?.profileId,
        excerpt: fixture.params.message,
      },
    ]);
  });

  it("labels an invited placeholder only for clients that advertise it", async () => {
    await using fixture = await createGuestMentionFixture();
    const placeholder = ensureOpenClawIdInvitePlaceholder(
      { name: "dana@example.test", role: "administrator", reuseProfileIds: [] },
      {},
    );
    const lookup = async (caps: string[]) => {
      fixture.client.connect = { ...fixture.client.connect, caps };
      const respond = await fixture.request("users.mentionable", {
        sessionKey: fixture.scope.sessionKey,
        query: "dana",
      });
      return (respond.mock.lastCall![1] as { users: Array<Record<string, unknown>> }).users;
    };
    expect(await lookup(["invite-pending-profiles"])).toEqual([
      expect.objectContaining({ profileId: placeholder.id, invitePending: true, online: false }),
    ]);
    expect((await lookup([]))[0]?.invitePending).toBeUndefined();
  });

  it("keeps session-only mention lookup and sending within current authority", async () => {
    await using fixture = await createGuestMentionFixture();
    const rejected = (response: RespondFn) => {
      expect(response).toHaveBeenCalledOnce();
      expect(response).toHaveBeenCalledWith(false, undefined, expect.anything());
    };
    for (const method of ["users.list", "cron.list"]) {
      rejected(await fixture.request(method, {}));
    }
    expect(await fixture.request("system-presence", {})).toHaveBeenCalledWith(
      true,
      expect.any(Array),
      undefined,
    );
    rejected(await fixture.request("users.mentionable", { sessionKey: "unrelated" }));
    rejected(await fixture.send(vi.fn(), {}, { ...fixture.params, sessionKey: "unrelated" }));
    setUserProfileRole(fixture.bobClient.authenticatedUserProfile.profileId, "guest");
    const unavailableRecipient = await fixture.send(vi.fn(), {});
    expect(unavailableRecipient).toHaveBeenCalledWith(
      false,
      undefined,
      expect.objectContaining({
        code: "INVALID_REQUEST",
        message: "One or more mentioned people are unavailable. Select the recipients again.",
      }),
    );
    await expectUncommitted(fixture);
    setUserProfileRole(fixture.bobClient.authenticatedUserProfile.profileId, "administrator");
    fixture.client.invalidated = true;
    rejected(await fixture.request("users.mentionable", { sessionKey: fixture.scope.sessionKey }));
    rejected(await fixture.send(vi.fn(), {}));
    fixture.client.invalidated = false;
    const prepareRead = sharingTargetRead.prepareSessionSharingRead;
    for (const method of ["users.mentionable", "chat.send"] as const) {
      const gate = createEnteredGate();
      const held = vi
        .spyOn(sharingTargetRead, "prepareSessionSharingRead")
        .mockImplementationOnce(async (params) => {
          const prepared = await prepareRead(params);
          await gate.hold();
          return prepared;
        });
      const inFlight =
        method === "users.mentionable"
          ? fixture.request(method, { sessionKey: fixture.scope.sessionKey })
          : fixture.send(vi.fn(), {});
      try {
        await Promise.race([
          gate.entered,
          inFlight.then(() => {
            throw new Error(`${method} completed before the held preparation`);
          }),
        ]);
        setUserProfileRole(fixture.client.authenticatedUserProfile!.profileId, "disabled");
        gate.release();
        expect(await inFlight).toHaveBeenCalledWith(
          false,
          undefined,
          expect.objectContaining({ code: "FORBIDDEN" }),
        );
        await expectUncommitted(fixture);
        expect(await fixture.read()).toEqual([]);
      } finally {
        gate.release();
        held.mockRestore();
        await inFlight;
        setUserProfileRole(fixture.client.authenticatedUserProfile!.profileId, "guest");
      }
    }
  });

  async function createInvitationFixture(
    options: {
      active?: boolean;
      preserveContent?: boolean;
      creator?: "alice" | "carol";
      agentTurn?: boolean;
    } = {},
  ) {
    const fixture = await createMentionFixture({ creator: "alice", agentTurn: true, ...options });
    const aliceId = fixture.client.authenticatedUserProfile!.profileId;
    const bobId = fixture.bobClient.authenticatedUserProfile.profileId;
    const cfg = getRuntimeConfig();
    setRuntimeConfigSnapshot({
      ...cfg,
      gateway: {
        ...cfg.gateway,
        roles: {
          default: "staff",
          definitions: {
            staff: {
              agents: "*",
              scopes: ["operator.read", "operator.write"],
              sessions: { others: "write" },
            },
            guest: {
              agents: "*",
              scopes: ["operator.sessions.read", "operator.sessions.write"],
              sessions: { others: "invited" },
            },
          },
        },
      },
    });
    setUserProfileRole(bobId, "guest");
    for (const client of [fixture.client, fixture.bobClient, fixture.carolClient]) {
      client.connect = {
        ...client.connect,
        scopes:
          client === fixture.bobClient
            ? ["operator.sessions.read", "operator.sessions.write"]
            : ["operator.read", "operator.write"],
      };
      prepareGatewayRecipientProfile(client);
    }
    expect(loadSessionEntry(fixture.scope)?.createdActor?.id).toBe(
      options.creator === "carol"
        ? fixture.carolClient.authenticatedUserProfile.profileId
        : aliceId,
    );
    return {
      ...fixture,
      aliceId,
      bobId,
      members: async () => (await readSessionMembersInWorker(fixture.scope)).members,
    };
  }

  it("leaves transcript fencing to the commit owner and retains admitted invitation permission", async () => {
    await using fixture = await createInvitationFixture();
    const entry = loadSessionEntry(fixture.scope);
    if (!entry) {
      throw new Error("Expected the fixture session entry");
    }
    const target = { ...fixture.scope, entry: { ...entry } };
    const prepared = fixture.inbox.prepareInvitation(fixture.client, target, [
      { profileId: fixture.bobId, token: "@Bob" },
    ]);
    if (!prepared) {
      throw new Error("Expected a prepared invitation");
    }
    const writerEntry = prepared.invitation.expectedEntry.sessionId;
    target.entry.sessionId = "refreshed-caller-description";
    expect(() => prepared.assertCurrent()).not.toThrow();
    expect(prepared.invitation.expectedEntry.sessionId).toBe(writerEntry);
    setUserProfileRole(fixture.bobId, "staff");
    expect(() => prepared.assertCurrent()).not.toThrow();
  });

  it("invites a guest at the original human commit and never regrants a removed membership on replay", async () => {
    await using fixture = await createInvitationFixture({ agentTurn: false });
    const record = vi.spyOn(fixture.inbox, "recordCommittedInputAsync");
    const atAck = vi.fn(() => ({
      transcript: fixture.readTranscript(),
      notifications: fixture.mentionBroadcast.mock.calls.length,
    }));
    expectStarted(await fixture.send(vi.fn<RespondFn>(() => void atAck())));
    expect(atAck).toHaveReturnedWith({ transcript: fixture.activeTranscript, notifications: 0 });
    await fixture.finishDispatch();
    const committed = fixture
      .readTranscript()
      .filter(isRecord)
      .filter(
        (event) =>
          isRecord(event.message) &&
          event.message.idempotencyKey === `${fixture.params.idempotencyKey}:user`,
      );
    expect(committed).toHaveLength(1);
    expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
    expect(await fixture.read()).toHaveLength(1);
    expect(await fixture.members()).toEqual([
      expect.objectContaining({ identityId: fixture.bobId, addedBy: fixture.aliceId }),
    ]);
    const call = record.mock.calls[0]!;
    expect(call[1]).toBeDefined();
    await removeSessionMember(fixture.scope, fixture.bobId, undefined, fixture.scope.sessionId);
    await expect(fixture.inbox.recordCommittedInputAsync(...call)).rejects.toThrow(
      "may not get an Inbox notification",
    );
    expect(await fixture.members()).toEqual([]);
    expect(await fixture.read()).toEqual([]);
  });

  it("does not add a member back who was removed while the message waited", async () => {
    await using fixture = await createInvitationFixture();
    await addSessionMember(fixture.scope, {
      identityId: fixture.bobId,
      addedBy: fixture.aliceId,
    });
    const { recorder } = await admitPending(fixture);
    await removeSessionMember(fixture.scope, fixture.bobId, undefined, fixture.scope.sessionId);
    const committed = await recorder.persistApproved();
    expect(committed?.appended).toBe(true);
    expect(await fixture.members()).toEqual([]);
    await fixture.finishDispatch();
  });

  it("notifies someone who can already read the chat", async () => {
    await using fixture = await createInvitationFixture({ agentTurn: false });
    await addSessionMember(fixture.scope, { identityId: fixture.bobId, addedBy: fixture.aliceId });
    fixture.params.mentionsNotifyOnly = true;
    expectStarted(await fixture.send());
    await fixture.finishDispatch();
    expect(await fixture.read()).toHaveLength(1);
    expect(await fixture.members()).toHaveLength(1);
  });

  it("notifies without inviting and still recognizes an accepted message", async () => {
    await using fixture = await createInvitationFixture({ agentTurn: false });
    fixture.params.mentionsNotifyOnly = true;
    const refused = vi.fn<RespondFn>();
    await fixture.send(refused);
    expect(refused).toHaveBeenCalledExactlyOnceWith(
      false,
      undefined,
      expect.objectContaining({ message: expect.stringContaining("can't open this chat") }),
    );
    expect(await fixture.members()).toEqual([]);

    delete fixture.params.mentionsNotifyOnly;
    expectStarted(await fixture.send());
    await fixture.finishDispatch();
    expect(await fixture.members()).toHaveLength(1);
    await removeSessionMember(fixture.scope, fixture.bobId, undefined, fixture.scope.sessionId);

    fixture.params.mentionsNotifyOnly = true;
    const repeated = vi.fn<RespondFn>();
    await fixture.send(repeated);
    expect(repeated.mock.calls[0]?.[0]).toBe(true);
    expect(await fixture.members()).toEqual([]);
  });

  it.each(["plain text", "rewritten", "non-manager"] as const)(
    "does not invite from %s mentions",
    async (kind) => {
      await using fixture = await createInvitationFixture({
        preserveContent: kind !== "rewritten",
        creator: kind === "non-manager" ? "carol" : "alice",
      });
      if (kind === "plain text") {
        delete fixture.params.mentions;
      }
      const ack = await fixture.send();
      if (kind === "non-manager") {
        expectNotStarted(ack);
        expect(ack.mock.calls[0]?.[2]).toMatchObject({
          message: "One or more mentioned people are unavailable. Select the recipients again.",
        });
        await expectUncommitted(fixture);
      } else {
        expectStarted(ack);
        const committed = await (await fixture.dispatchedRecorder).persistApproved();
        expect(committed?.message["__openclaw"]?.humanMentions).toBeUndefined();
      }
      expect(await fixture.read()).toEqual([]);
      expect(await fixture.members()).toEqual([]);
    },
  );

  it("keeps a queued invitation when the run finishes before Inbox delivery", async () => {
    await using fixture = await createInvitationFixture();
    const deliver = createDeferred();
    const record = fixture.inbox.recordCommittedInputAsync.bind(fixture.inbox);
    let notification: Promise<void> | undefined;
    vi.spyOn(fixture.inbox, "recordCommittedInputAsync").mockImplementationOnce((...args) => {
      notification = deliver.promise.then(() => record(...args));
      return notification;
    });
    try {
      expectStarted(await fixture.send());
      const recorder = await fixture.dispatchedRecorder;
      expect((await recorder.persistApproved())?.appended).toBe(true);
      expect(await fixture.members()).toEqual([
        expect.objectContaining({ identityId: fixture.bobId, addedBy: fixture.aliceId }),
      ]);
      expect(await fixture.read()).toEqual([]);
      expect(recorder.isPendingInputConsumed?.()).toBe(true);
      recorder.finishPendingInput?.("interrupted", "failed");
      await recorder.waitForPendingInputSettlement?.();
      fixture.releaseDispatch();
      fixture.activeRun?.complete();
      deliver.resolve();
      await notification;
      await fixture.finishDispatch();
      expect(await fixture.read()).toHaveLength(1);
      expect(fixture.mentionBroadcast).not.toHaveBeenCalledWith(
        "mentions.failed",
        expect.anything(),
        expect.anything(),
      );
    } finally {
      deliver.resolve();
      await notification;
    }
  });

  it.each([false, true])(
    "refuses the original message when invitation preparation fails (queued: %s)",
    async (active) => {
      await using fixture = await createInvitationFixture({ active });
      const failure = new Error("Invitation preparation unavailable");
      vi.spyOn(fixture.inbox, "prepareInvitation").mockImplementation(() => {
        throw failure;
      });
      const ack = await fixture.send();
      expectNotStarted(ack);
      expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
      await fixture.finishDispatch();
      expect(fixture.readTranscript()).toEqual(fixture.activeTranscript);
      expect(await pending(fixture)).toMatchObject({
        total: active ? 1 : 0,
        items: active ? [{ state: "cancelled" }] : [],
      });
      expect(await fixture.members()).toEqual([]);
      expect(
        loadSessionEntry(fixture.scope)?.profileInvolvement?.profiles[fixture.bobId],
      ).toBeUndefined();
      expect(await fixture.read()).toEqual([]);
      expect(fixture.mentionBroadcast).not.toHaveBeenCalledWith(
        "mentions.failed",
        expect.anything(),
        expect.anything(),
      );
    },
  );

  it("commits an admitted invitation when the sender loses admin authority at the original commit", async () => {
    await using fixture = await createInvitationFixture({ creator: "carol" });
    const cfg = getRuntimeConfig();
    const roles = cfg.gateway!.roles!;
    setRuntimeConfigSnapshot({
      ...cfg,
      gateway: {
        ...cfg.gateway,
        roles: {
          ...roles,
          definitions: {
            ...roles.definitions,
            administrator: {
              agents: "*",
              scopes: ["operator.admin"],
              sessions: { others: "write" },
            },
          },
        },
      },
    });
    setUserProfileRole(fixture.aliceId, "administrator");
    fixture.client.connect.scopes = ["operator.admin"];
    prepareGatewayRecipientProfile(fixture.client);
    expectStarted(await fixture.send());
    const recorder = await fixture.dispatchedRecorder;
    let revoked = false;
    const observe = sqliteWorkerOwnerProbe.admission(workerAdmission, (request, grant, admit) => {
      const admission = isRecord(request.facts) ? request.facts.publication : undefined;
      const actorPublication =
        isRecord(admission) &&
        admission.kind === "session-actor-admission" &&
        admission.final === true
          ? admission.publication
          : undefined;
      const publication =
        isRecord(actorPublication) && actorPublication.kind === "session-actor-outcome"
          ? actorPublication.publication
          : actorPublication;
      if (
        !revoked &&
        request.stage === "commit" &&
        isRecord(publication) &&
        publication.kind === "session-turn"
      ) {
        revoked = true;
        setUserProfileRole(fixture.aliceId, "staff");
      }
      admit(request, grant);
    });
    try {
      expect((await recorder.persistApproved())?.appended).toBe(true);
    } finally {
      observe.mockRestore();
    }
    expect(revoked).toBe(true);
    expect(recorder.hasPersisted()).toBe(true);
    expect(await fixture.members()).toEqual([
      expect.objectContaining({ identityId: fixture.bobId, addedBy: fixture.aliceId }),
    ]);
    expect(fixture.readTranscript()).not.toEqual(fixture.activeTranscript);
  });

  it.each([false, true])(
    "reports notification failure while preserving the posted message and invitation (queued: %s)",
    async (active) => {
      await using fixture = await createInvitationFixture({ active });
      const update = vi
        .spyOn(involvementStore, "updateSessionProfileInvolvementAsync")
        .mockRejectedValueOnce(new Error("Inbox worker unavailable"));
      try {
        expectStarted(await fixture.send());
        const recorder = await fixture.dispatchedRecorder;
        if (active) {
          await recorder.persistApproved();
        }
        expect(recorder.hasPersisted()).toBe(true);
        await fixture.finishDispatch();
        expect(await fixture.read()).toEqual([]);
        expect(fixture.readTranscript()).toContainEqual(
          expect.objectContaining({
            type: "message",
            message: expect.objectContaining({
              role: "user",
              content: fixture.params.message,
            }),
          }),
        );
        expect(await fixture.members()).toEqual([
          expect.objectContaining({ identityId: fixture.bobId, addedBy: fixture.aliceId }),
        ]);
        expect(fixture.mentionBroadcast).toHaveBeenCalledWith(
          "mentions.failed",
          expect.objectContaining({
            sessionKey: fixture.scope.sessionKey,
            errorMessage:
              "Your message was posted, but the people you mentioned may not get an Inbox notification. You don’t need to post it again.",
          }),
          new Set([fixture.client.connId]),
        );
      } finally {
        update.mockRestore();
      }
    },
  );

  it("reports a recipient revoked after posting instead of silently committing a partial mention", async () => {
    await using fixture = await createInvitationFixture();
    const carolId = fixture.carolClient.authenticatedUserProfile.profileId;
    fixture.params.message = "@Bob @Carol please review this. Robo, please review too.";
    fixture.params.mentions = [
      { profileId: fixture.bobId, start: 0, end: 4 },
      { profileId: carolId, start: 5, end: 11 },
    ];
    const record = fixture.inbox.recordCommittedInputAsync.bind(fixture.inbox);
    vi.spyOn(fixture.inbox, "recordCommittedInputAsync").mockImplementationOnce((...args) => {
      const cfg = getRuntimeConfig();
      const roles = cfg.gateway!.roles!;
      setRuntimeConfigSnapshot({
        ...cfg,
        gateway: {
          ...cfg.gateway,
          roles: {
            ...roles,
            definitions: {
              ...roles.definitions,
              guest: { ...roles.definitions.guest!, scopes: [] },
            },
          },
        },
      });
      return record(...args);
    });
    expectStarted(await fixture.send());
    expect((await (await fixture.dispatchedRecorder).persistApproved())?.appended).toBe(true);
    expect(await fixture.read(fixture.carolClient)).toEqual([]);
    expect(await fixture.members()).toEqual([
      expect.objectContaining({ identityId: fixture.bobId, addedBy: fixture.aliceId }),
    ]);
    expect(loadSessionEntry(fixture.scope)?.profileInvolvement?.profiles[carolId]).toBeUndefined();
    expect(fixture.mentionBroadcast).toHaveBeenCalledWith(
      "mentions.failed",
      expect.objectContaining({
        errorMessage: expect.stringContaining("Your message was posted"),
      }),
      new Set([fixture.client.connId]),
    );
  });

  it("creates recipient-only mentions at original message commit, never at the queued ACK", async () => {
    await using fixture = await createMentionFixture();
    const atAck = vi.fn(() => ({
      transcript: fixture.readTranscript(),
      notifications: fixture.mentionBroadcast.mock.calls.length,
    }));
    const ack = await fixture.send(vi.fn<RespondFn>(() => void atAck()));
    expectStarted(ack);
    expect(atAck).toHaveReturnedWith({ transcript: fixture.activeTranscript, notifications: 0 });
    const sql = observeHostDataSql();
    try {
      await fixture.finishDispatch();
      await fixture.read();
      const sqlArgs = sql.calls.flatMap((call) => call.mock.calls).flat();
      expect(
        sqlArgs.filter(
          (value) => typeof value === "string" && value.startsWith("notifications.mentions."),
        ),
      ).toEqual([]);
      expect(
        sql.queries.filter((query) =>
          /\b(?:insert\s+into|update|delete\s+from)\s+["`]?session_nodes\b/i.test(query),
        ),
      ).toEqual([]);
    } finally {
      sql.restore();
    }
    const committed = fixture
      .readTranscript()
      .filter(isRecord)
      .find(
        (event) =>
          isRecord(event.message) &&
          event.message.idempotencyKey === `${fixture.params.idempotencyKey}:user`,
      );
    expect(committed).toBeDefined();
    expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
    expect(
      loadSessionEntry(fixture.scope)?.profileInvolvement?.profiles[
        fixture.bobClient.authenticatedUserProfile.profileId
      ],
    ).toMatchObject({ hidden: false, lastMention: { sequence: expect.any(Number) } });
    expect(await fixture.read()).toMatchObject([
      {
        messageId: committed?.id,
        senderProfileId: fixture.client.authenticatedUserProfile?.profileId,
        excerpt: fixture.params.message,
      },
    ]);
    expect(await fixture.read(fixture.client)).toEqual([]);
    expect(await fixture.read(fixture.carolClient)).toEqual([]);
    const id = (await fixture.read())[0]?.id;
    expect(id).toBeDefined();
    await dismissMentionInbox(fixture.inbox, fixture.bobClient, id ? [id] : []);
    await fixture.send();
    expect(await fixture.read()).toEqual([]);
  });

  it("includes an idle first commit in the Inbox before ACK without waiting for the agent", async () => {
    await using fixture = await createMentionFixture({ active: false });
    let atAck = 0;
    const ack = await fixture.send(
      vi.fn((ok) => {
        if (ok) {
          atAck = fixture.mentionBroadcast.mock.calls.filter(
            ([event, , recipients]) => event === "mentions.changed" && recipients.has("bob-one"),
          ).length;
        }
      }),
    );
    expectStarted(ack, { messageSeq: 2 });
    expect(atAck).toBe(1);
    await fixture.finishDispatch();
    expect(await fixture.read()).toHaveLength(1);
  });

  it("does not notify when approval replaces the selected token", async () => {
    await using fixture = await createMentionFixture({ preserveContent: false });
    await fixture.send();
    await fixture.finishDispatch();
    const committed = fixture.readTranscript().at(-1);
    expect(committed).toMatchObject({ message: { content: fixture.approvedContent } });
    expect(committed).not.toHaveProperty("message.__openclaw.humanMentions");
    expect(await fixture.read()).toEqual([]);
  });

  it.each(["retained", "expired"] as const)(
    "rejects changed recipients with %s RAM identity while preserving the queued original",
    async (identity) => {
      await using fixture = await createMentionFixture();
      await fixture.send();
      if (identity === "expired") {
        fixture.context.dedupe.clear();
      }
      fixture.params.mentions = [
        { profileId: fixture.carolClient.authenticatedUserProfile.profileId, start: 0, end: 4 },
      ];
      const originalRead = sessionAccessor.readSessionSubmittedInput;
      const comparisonSql: string[] = [];
      const read = vi
        .spyOn(sessionAccessor, "readSessionSubmittedInput")
        .mockImplementation(async (...args) => {
          const sql = observeHostDataSql();
          try {
            return await originalRead(...args);
          } finally {
            comparisonSql.push(...sql.queries);
            sql.restore();
          }
        });
      try {
        const replay = await fixture.send();
        expect(replay).toHaveBeenCalledWith(
          false,
          undefined,
          expect.objectContaining({ details: { reason: "chat-request-conflict" } }),
        );
        expect(read).toHaveBeenCalledTimes(identity === "expired" ? 1 : 0);
        expect(comparisonSql).toEqual([]);
      } finally {
        read.mockRestore();
      }
      await fixture.finishDispatch();
      expect(await fixture.read()).toHaveLength(1);
      expect(await fixture.read(fixture.carolClient)).toEqual([]);
    },
  );

  it.for([
    "invite",
    "invite, notification fails",
    "notify only, then removed",
    "member, then removed",
  ] as const)(
    "restores a queued human mention with its original offsets (%s)",
    async (mode, { signal }) => {
      const notificationFailure = mode === "invite, notification fails";
      const removed = mode.endsWith("then removed");
      await using fixture = await createInvitationFixture();
      if (removed) {
        await addSessionMember(fixture.scope, {
          identityId: fixture.bobId,
          addedBy: fixture.aliceId,
        });
        if (mode === "notify only, then removed") {
          fixture.params.mentionsNotifyOnly = true;
        }
      }
      const sourceFixture = await createOperatorRecoveryFixture({
        stateDir: resolveStateDir(),
        context: fixture.context,
        profileId: fixture.aliceId,
        config: getRuntimeConfig(),
        ...fixture.scope,
        scopes: [...(fixture.client.connect.scopes ?? [])],
        device: pairedOperator(),
      });
      Object.assign(fixture.client, sourceFixture.client);
      fixture.client.internal!.operatorAccessAuthority = null;
      fixture.params.message = "hello\n\n@Bob please review";
      fixture.params.mentions = [{ profileId: fixture.bobId, start: 7, end: 11 }];
      await admitPending(fixture);
      expect(await fixture.members()).toHaveLength(removed ? 1 : 0);
      if (removed) {
        await removeSessionMember(fixture.scope, fixture.bobId, undefined, fixture.scope.sessionId);
      }
      const approvalCount = fixture.beforeApprove.mock.calls.length;
      const physical = await prepareSqliteScope(fixture.scope);
      if (!physical.path) {
        throw new Error("Expected queued input database");
      }
      const target = { ...fixture.scope, storePath: physical.path };
      const captured = await captureSessionQueuedInputsForRestart(target, [target]);
      expect(captured.queuedInputIds).toHaveLength(1);
      await persistRunningSessionsForRestart({ cfg: getRuntimeConfig() });
      expect(loadSessionEntry(fixture.scope)?.resumeAfterRestart).toEqual({
        operatorSource: { kind: "unavailable", reason: "no-source" },
      });
      rotateAgentEventLifecycleGeneration();
      await fixture.finishDispatch();
      await patchSessionEntryCore(fixture.scope, () => ({ status: "done" }));
      fixture.context.dedupe.clear();

      const { rows } = await readSessionQueuedInputPage(target);
      const row = rows[0];
      if (!row) {
        throw new Error("Expected a captured graceful-restart input");
      }
      expect(row.request_hash).toMatch(/^request:/);
      expect(JSON.parse(row.origin_source_json!)).toMatchObject({
        kind: "gateway",
        snapshot: { profileId: fixture.aliceId },
      });
      const message = parseSessionPendingInputMessage(row.message_json);
      expect(message["__openclaw"]?.humanMentions).toEqual(fixture.params.mentions);
      const held = holdResumedDispatch();
      try {
        await continueSessionQueuedInputs(fixture.context, target, {
          signal,
          assertCurrent: () => signal.throwIfAborted(),
        });
        const resumed = await withinTest(held.recorder, signal);
        if (notificationFailure) {
          vi.spyOn(involvementStore, "updateSessionProfileInvolvementAsync").mockRejectedValueOnce(
            new Error("Inbox worker unavailable after recovery"),
          );
        }
        const committed = await resumed.persistApproved();
        expect(committed?.appended).toBe(true);
        expect(committed?.message.content).toBe(fixture.params.message);
        expect(committed?.message["__openclaw"]?.humanMentions).toEqual(fixture.params.mentions);
        expect(fixture.beforeApprove).toHaveBeenCalledTimes(approvalCount);
        if (removed) {
          expect(await fixture.members()).toEqual([]);
          return;
        }
        expect(await fixture.members()).toEqual([
          expect.objectContaining({ identityId: fixture.bobId, addedBy: fixture.aliceId }),
        ]);
        expect(await fixture.read()).toHaveLength(notificationFailure ? 0 : 1);
        if (notificationFailure) {
          expect(fixture.mentionBroadcast).toHaveBeenCalledWith(
            "mentions.failed",
            expect.objectContaining({
              sessionKey: fixture.scope.sessionKey,
              errorMessage: expect.stringContaining("may not get an Inbox notification"),
            }),
            new Set([fixture.client.connId]),
          );
        }
        await removeSessionMember(fixture.scope, fixture.bobId, undefined, fixture.scope.sessionId);
        await resumed.persistApproved();
        expect(await fixture.members()).toEqual([]);
      } finally {
        held.release();
        await fixture.finishDispatch();
      }
    },
  );
  it.each(["sender", "payload", "cancelled"] as const)(
    "never re-adopts recorded input when its %s changes",
    async (change) => {
      testState.agentsConfig = { entries: { main: { identity: { name: "Robo" } } } };
      await using fixture = await createMentionFixture({ preserveContent: true });
      fixture.params.message += " Robo, please review too.";
      const { recorder, original } = await admitPending(fixture);
      if (change === "cancelled") {
        recorder?.finishPendingInput?.("cancelled", "failed");
        await recorder.waitForPendingInputSettlement?.();
      }
      rotateAgentEventLifecycleGeneration();
      await fixture.finishDispatch();
      fixture.context.dedupe.clear();
      dispatchInboundMessageMock.mockClear();
      await patchSessionEntryCore(fixture.scope, () => ({ status: "done" }));
      if (change === "sender") {
        fixture.client.authenticatedUserProfile = fixture.bobClient.authenticatedUserProfile;
      } else if (change === "payload") {
        fixture.params.message += " Changed request.";
      }
      const response = await fixture.send();
      expect(response.mock.calls[0]?.[0]).toBe(false);
      if (change === "sender") {
        expect(response).toHaveBeenCalledWith(
          false,
          undefined,
          expect.objectContaining({
            code: "INVALID_REQUEST",
            message: "One or more mentioned people are unavailable. Select the recipients again.",
          }),
        );
      } else if (change === "payload") {
        expect(response).toHaveBeenCalledWith(
          false,
          undefined,
          expect.objectContaining({ details: { reason: "chat-request-conflict" } }),
        );
      } else {
        expect(response).toHaveBeenCalledWith(
          false,
          undefined,
          expect.objectContaining({
            code: "INVALID_REQUEST",
            details: { reason: "chat-input-cancelled", endCause: "failed" },
          }),
        );
      }
      expect(dispatchInboundMessageMock).not.toHaveBeenCalled();
      expect((await pending(fixture)).items).toEqual([
        { ...original, state: "cancelled", endCause: change === "cancelled" ? "failed" : "reset" },
      ]);
      expect(fixture.readTranscript()).toEqual(fixture.activeTranscript);
    },
  );
});
