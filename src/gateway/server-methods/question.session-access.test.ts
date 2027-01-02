import fs from "node:fs";
import { afterEach, assert, expect, it, vi } from "vitest";
import { GATEWAY_CLIENT_CAPS } from "../../../packages/gateway-protocol/src/client-info.js";
import { gatewayOperatorAccessError } from "../../../packages/gateway-protocol/src/connect-error-details.js";
import { observeHostDataSql } from "../../../test/helpers/sqlite-statement-execution-counter.js";
import { setRuntimeConfigSnapshot } from "../../config/config.js";
import { upsertSessionEntryCore } from "../../config/sessions/session-accessor.js";
import * as sessionEntryReads from "../../config/sessions/session-entry-read-runtime.js";
import { addSessionMember } from "../../config/sessions/session-sharing-store.native.js";
import { sessionStoreLane } from "../../config/sessions/session-transcript-worker-resources.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import {
  registerAgentRunContext,
  releaseAgentRunDelegatedAuthority,
} from "../../infra/agent-run-registry.js";
import { GatewayOperatorAccessDeniedError } from "../../infra/operator-authority-error.js";
import {
  beginReplyMessageInjectionTarget,
  captureReplyMessageInjectionTarget,
} from "../../sessions/session-controller.message-injection.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { AsyncWorkScope } from "../../shared/async-work-scope.js";
import { createDeferredCore } from "../../shared/deferred.js";
import {
  closeOpenClawAgentDatabaseByPathAsync,
  resolveOpenClawAgentSqlitePath,
} from "../../state/openclaw-agent-db.js";
import {
  ensureCanonicalUserProfileForEmail,
  linkCanonicalUserProfileEmail,
} from "../../state/user-profile-writes.js";
import {
  withOpenClawTestState,
  type OpenClawTestState,
} from "../../test-utils/openclaw-test-state.js";
import { prepareGatewayRecipientProfile } from "../expected-profile.js";
import { resolveGatewayOperatorAccessAuthority } from "../operator-access-policy.js";
import { prepareGatewayOperatorRunAuthority } from "../operator-run-authority.js";
import { createGatewayBroadcaster } from "../server-broadcast.js";
import { GatewayClientRegistry } from "../server/client-registry.js";
import { bindGatewayConnectOperatorAccess } from "../server/ws-connection/connect-operator-access.js";
import type { GatewayWsClient } from "../server/ws-types.js";
import { createSessionRowProjection } from "../session-row-projection.js";
import {
  createProjectedSessionEventPredicate,
  roleClient,
  rolePolicyConfig,
} from "../session-sharing.test-utils.js";
import {
  adminRequestClient,
  broadcast,
  callQuestionRpc,
  installQuestionTestHooks,
  manager,
  requesterAuthority,
  requestParams,
  secretRequestParams,
} from "./question.test-support.js";
import { registerActiveRpcSourceForTest } from "./rpc-source-fixtures.test-support.js";
import type { GatewayClient } from "./types.js";

installQuestionTestHooks();

function invalidateQuestionReadFacts() {
  sessionChanges.invalidate({
    agentId: "main",
    sessionKey: requestParams.sessionKey,
    storePath: resolveOpenClawAgentSqlitePath({ agentId: "main" }),
    factsInvalidated: true,
  });
}

const sourceReleases = new Set<() => void>();
afterEach(() => {
  for (const release of sourceReleases) {
    release();
  }
  sourceReleases.clear();
});

function questionPeer(client: GatewayClient, connId: string) {
  const send = vi.fn();
  const socket = { readyState: 1, bufferedAmount: 0, send, close: vi.fn(), once: vi.fn() };
  const ws: GatewayWsClient = {
    ...client,
    authenticatedUserProfile: client.authenticatedUserProfile
      ? {
          ...client.authenticatedUserProfile,
          avatarRevision: client.authenticatedUserProfile.avatarRevision ?? "",
        }
      : undefined,
    connId,
    usesSharedGatewayAuth: false,
    socket: socket as unknown as GatewayWsClient["socket"],
  };
  return { ws, send };
}

function useBroadcaster(
  peers: ReturnType<typeof questionPeer>[],
  canReceiveSessionEvent?: Parameters<typeof createGatewayBroadcaster>[0]["canReceiveSessionEvent"],
) {
  const broadcaster = createGatewayBroadcaster({
    clients: new GatewayClientRegistry(peers.map(({ ws }) => ws)),
    canReceiveSessionEvent,
  });
  broadcast.mockImplementation(broadcaster.broadcast);
  return broadcaster;
}

function expectMissing(response: unknown) {
  expect(response).toMatchObject([false, undefined, { details: { reason: "QUESTION_NOT_FOUND" } }]);
}

function expectEvents(peer: ReturnType<typeof questionPeer>, events: string[]) {
  expect(peer.send).toHaveBeenCalledTimes(events.length);
  expect(peer.send.mock.calls.map(([frame]) => JSON.parse(frame).event)).toEqual(events);
}

function broadQuestionClient(client: GatewayClient): GatewayClient {
  return { ...client, connect: { ...client.connect, scopes: ["operator.questions"] } };
}

function observeAnswerWait() {
  const entered = createDeferredCore();
  const wait = manager.waitAnswer.bind(manager);
  const spy = vi.spyOn(manager, "waitAnswer").mockImplementation((...args) => {
    const result = wait(...args);
    entered.resolve();
    return result;
  });
  return { entered: entered.promise, spy };
}

async function fixture(state: OpenClawTestState) {
  const owner = roleClient("view", "question-owner");
  const viewer = roleClient("write", "question-viewer");
  const cfg = rolePolicyConfig(["guest"]);
  cfg.gateway!.roles!.definitions.view!.scopes.push("operator.questions");
  cfg.gateway!.roles!.definitions.write!.sessions.others = "view";
  cfg.gateway!.roles!.definitions.write!.scopes.push("operator.questions");
  await state.writeConfig(cfg);
  setRuntimeConfigSnapshot(cfg);
  owner.connect.scopes = ["operator.sessions.write"];
  viewer.connect.scopes = ["operator.sessions.read", "operator.sessions.write"];
  const sourceController = new AbortController();
  owner.internal = {
    ...owner.internal,
    operatorAccessAuthority: {
      signal: sourceController.signal,
      assertCurrent: () => sourceController.signal.throwIfAborted(),
    },
  };
  const source = await prepareGatewayOperatorRunAuthority({
    client: owner,
    context: { getRuntimeConfig: () => cfg },
  });
  if (!source) {
    throw new Error("Expected admitted question source");
  }
  sourceReleases.add(source.release);
  const producer: GatewayClient = {
    ...owner,
    internal: {
      ...owner.internal,
      operatorRunAuthority: source.authority,
      agentRuntimeIdentity: adminRequestClient.internal!.agentRuntimeIdentity,
    },
  };
  const entry = {
    sessionId: "question-session",
    lifecycleRevision: "question-generation",
    updatedAt: 1,
    visibility: "shared" as const,
    createdActor: {
      type: "human" as const,
      source: "profile" as const,
      id: owner.authenticatedUserProfile!.profileId,
    },
  };
  const write = (delta: Partial<SessionEntry> = {}) =>
    upsertSessionEntryCore(
      { agentId: "main", sessionKey: requestParams.sessionKey },
      { ...entry, ...delta },
    );
  await write();
  const call = (method: string, params: Record<string, unknown>, client = owner) =>
    callQuestionRpc(method, params, {
      client,
      cfg,
      registered: true,
    });
  const request = (id = "ordinary-question", client = producer) =>
    call("question.request", { ...requestParams, id, timeoutMs: 10_000 }, client);
  return { owner, viewer, producer, cfg, entry, write, call, request, sourceController };
}

function withQuestionFixture(
  run: (f: Awaited<ReturnType<typeof fixture>>, state: OpenClawTestState) => Promise<void>,
) {
  return withOpenClawTestState({ scenario: "minimal" }, async (state) => {
    await run(await fixture(state), state);
  });
}

it.each([
  { source: "peer assignment", sessionKey: "global", handedOver: false },
  { source: "handover", sessionKey: "agent:main:supervisor", handedOver: true },
])("keeps pending $source questions but routes new ones to the joined chat", (route) =>
  withQuestionFixture(async (f) => {
    const requester = { agentId: "main", sessionKey: route.sessionKey };
    if (route.handedOver) {
      await f.write({ $sidebarParentKey: route.sessionKey, $reportsToParent: route.sessionKey });
    }
    const requesterMember = roleClient("view", "requester-member");
    requesterMember.connect.scopes = ["operator.write", "operator.questions"];
    await upsertSessionEntryCore(requester, { ...f.entry, sessionId: "requesting-chat" });
    addSessionMember(requester, {
      identityId: requesterMember.authenticatedUserProfile!.profileId,
      addedBy: f.owner.authenticatedUserProfile!.profileId,
      expectedSessionId: "requesting-chat",
    });
    const sender = { agentId: "main", sessionKey: "agent:main:sender" };
    const senderMember = roleClient("view", "sender-member");
    senderMember.connect.scopes = ["operator.write", "operator.questions"];
    await upsertSessionEntryCore(sender, { ...f.entry, sessionId: "sending-chat" });
    for (const [chat, expectedSessionId] of [
      [sender, "sending-chat"],
      [{ agentId: "main", sessionKey: requestParams.sessionKey }, f.entry.sessionId],
    ] as const) {
      addSessionMember(chat, {
        identityId: senderMember.authenticatedUserProfile!.profileId,
        addedBy: f.owner.authenticatedUserProfile!.profileId,
        expectedSessionId,
      });
    }
    const projection = await createSessionRowProjection({ cfg: f.cfg });
    sourceReleases.add(() => projection.dispose());
    await projection.ensureMaterialized();
    const source = await registerActiveRpcSourceForTest(
      requestParams.runId,
      {
        operationalRunInstance: requesterAuthority.operationalRunInstance,
        questionRequester: route.handedOver ? sender : requester,
      },
      { sessionKey: requestParams.sessionKey, sessionId: f.entry.sessionId, agentId: "main" },
    );
    registerAgentRunContext(requestParams.runId, {
      replyOwnedByPeerSession: true,
      peerRunJoinable: true,
    });
    const operation = source.input.claim?.operation;
    assert(operation);
    operation.attachBackend({
      kind: "embedded",
      runId: requestParams.runId,
      terminalReplyExpectation: "optional",
      supportsUserReplyPromotion: true,
      toolAuthorityFingerprint: "same-owner",
      cancel: vi.fn(),
      messageInjectionV2: {
        version: 2,
        isAvailable: () => true,
        queueMessage: vi
          .fn(async (_text: string, _options?: { onQueueAccepted?: (ok: boolean) => void }) => {})
          .mockRejectedValueOnce(new Error("Input not accepted"))
          .mockImplementationOnce(async (_text, options) => {
            options?.onQueueAccepted?.(true);
            throw new Error("Input withdrawn");
          }),
        claimPendingUserInputAnswer: async () => true,
      },
    });
    operation.setPhase("running");
    const target = captureReplyMessageInjectionTarget(operation);
    assert(target);
    const steer = async (message: string, mayJoinPeerRun?: true) => {
      const attempt = await beginReplyMessageInjectionTarget(target, message, {
        isInboundUserMessage: true,
        fromChatWindow: true,
        mayJoinPeerRun,
        terminalReplyExpectation: "required",
        toolAuthorityFingerprint: "same-owner",
      });
      return attempt.outcome;
    };
    await expect(steer("Please use the first draft.", true)).resolves.toMatchObject({
      status: "rejected",
      reason: "runtime_rejected",
    });
    const peer = (client: GatewayClient, name: string, modern = true) =>
      questionPeer(
        {
          ...client,
          connect: {
            ...client.connect,
            caps: [
              GATEWAY_CLIENT_CAPS.QUESTION_FORM_MESSAGE,
              ...(modern ? [GATEWAY_CLIENT_CAPS.QUESTION_REQUESTER_SESSION] : []),
            ],
          },
        },
        name,
      );
    const peers = [
      [peer(f.owner, "both"), route.handedOver ? route.sessionKey : "agent:main:global"],
      [peer(broadQuestionClient(f.owner), "answer-but-no-chat-send"), null],
      [peer(requesterMember, "chat-send-but-no-worker-answer"), null],
      [peer(f.owner, "old-client", false), undefined],
      [peer(senderMember, "sender-but-no-supervisor"), route.handedOver ? sender.sessionKey : null],
    ] as const;
    useBroadcaster(peers.map(([p]) => p));
    const call = (method: string, params: Record<string, unknown>, client: GatewayClient) =>
      callQuestionRpc(method, params, { client, cfg: f.cfg, registered: true, projection });
    const id = "peer-question";
    expect((await call("question.request", { ...requestParams, id }, f.producer))[0]).toBe(true);
    const original = manager.get(id)!;
    expect(original).not.toHaveProperty("requesterSessionKey");
    for (const [p, key] of peers) {
      const expected = key === undefined ? original : { ...original, requesterSessionKey: key };
      expectEvents(p, ["question.requested"]);
      expect(JSON.parse(p.send.mock.calls[0]![0]).payload).toEqual(expected);
      expect(await call("question.get", { id }, p.ws)).toEqual([
        true,
        { question: expected },
        undefined,
      ]);
      expect(await call("question.list", {}, p.ws)).toEqual([
        true,
        { questions: [expected] },
        undefined,
      ]);
    }
    await expect(steer("Never mind.", true)).resolves.not.toMatchObject({ status: "accepted" });
    await expect(steer("The first one.")).resolves.toMatchObject({ status: "accepted" });
    const answeredId = "question-after-an-answer";
    await call("question.request", { ...requestParams, id: answeredId }, f.producer);
    expect(await call("question.get", { id: answeredId }, peers[0][0].ws)).toMatchObject([
      true,
      { question: { requesterSessionKey: peers[0][1] } },
      undefined,
    ]);
    await expect(steer("Please use the revised draft.", true)).resolves.toMatchObject({
      status: "accepted",
    });
    const nextId = "joined-chat-question";
    expect(
      await call("question.request", { ...requestParams, id: nextId }, f.producer),
    ).toMatchObject([true, { id: nextId }, undefined]);
    const [[joinedChat, peerKey]] = peers;
    const next = expect.objectContaining({
      id: nextId,
      sessionKey: requestParams.sessionKey,
      requesterSessionKey: null,
    });
    expectEvents(joinedChat, ["question.requested", "question.requested", "question.requested"]);
    expect(JSON.parse(joinedChat.send.mock.calls[2]![0]).payload).toEqual(next);
    expect(await call("question.get", { id: nextId }, joinedChat.ws)).toEqual([
      true,
      { question: next },
      undefined,
    ]);
    expect(await call("question.list", {}, joinedChat.ws)).toEqual([
      true,
      { questions: expect.arrayContaining([{ ...original, requesterSessionKey: peerKey }, next]) },
      undefined,
    ]);
  }),
);

it.each([
  { placement: "still under its supervisor", parent: "agent:main:supervisor", routed: true },
  { placement: "moved without the handover", parent: "agent:main:other", routed: false },
])("routes questions of a handed-over chat $placement", ({ parent, routed }) =>
  withQuestionFixture(async (f) => {
    await upsertSessionEntryCore(
      { agentId: "main", sessionKey: parent },
      { ...f.entry, sessionId: "parent-chat" },
    );
    await f.write({ $sidebarParentKey: parent, $reportsToParent: "agent:main:supervisor" });
    const projection = await createSessionRowProjection({ cfg: f.cfg });
    sourceReleases.add(() => projection.dispose());
    await projection.ensureMaterialized();
    await registerActiveRpcSourceForTest(
      requestParams.runId,
      { operationalRunInstance: requesterAuthority.operationalRunInstance },
      { sessionKey: requestParams.sessionKey, sessionId: f.entry.sessionId, agentId: "main" },
    );
    const viewer = questionPeer(
      {
        ...f.owner,
        connect: {
          ...f.owner.connect,
          caps: [GATEWAY_CLIENT_CAPS.QUESTION_REQUESTER_SESSION],
        },
      },
      "handover-viewer",
    );
    prepareGatewayRecipientProfile(viewer.ws);
    useBroadcaster([viewer]);
    const call = (method: string, params: Record<string, unknown>, client: GatewayClient) =>
      callQuestionRpc(method, params, { client, cfg: f.cfg, registered: true, projection });
    const id = "placement-question";
    expect((await call("question.request", { ...requestParams, id }, f.producer))[0]).toBe(true);
    const original = manager.get(id)!;
    expect(await call("question.get", { id }, viewer.ws)).toEqual([
      true,
      { question: routed ? { ...original, requesterSessionKey: parent } : original },
      undefined,
    ]);
  }),
);

it("keeps a trusted narrow question on worker-backed RPCs and fanout through label changes and completion", () =>
  withQuestionFixture(async (f) => {
    const owner = questionPeer(f.owner, "sql-owner");
    const viewer = questionPeer(f.viewer, "sql-viewer");
    const broad = questionPeer(broadQuestionClient(f.owner), "sql-broad");
    const admin = questionPeer(adminRequestClient, "sql-admin");
    const revoked = questionPeer({ ...f.viewer, invalidated: true }, "sql-revoked");
    const fallback = vi.fn(() => false);
    useBroadcaster([owner, viewer, broad, admin, revoked], fallback);
    let sql = observeHostDataSql();
    const { entered, spy: waitSpy } = observeAnswerWait();
    let settled: Promise<unknown> | undefined;
    try {
      expect(
        await f.call(
          "question.request",
          {
            ...requestParams,
            id: "trusted-route",
            agentId: "other",
            sessionKey: "agent:other:foreign",
            runId: "forged",
          },
          f.producer,
        ),
      ).toMatchObject([true, { id: "trusted-route" }, undefined]);
      expect(manager.get("trusted-route")).toMatchObject({
        agentId: "main",
        sessionKey: requestParams.sessionKey,
        runId: requestParams.runId,
      });
      expect((await f.call("question.get", { id: "trusted-route" }))[0]).toBe(true);
      expect((await f.call("question.list", {}))[0]).toBe(true);
      const waiting = f.call("question.waitAnswer", { id: "trusted-route" });
      settled = Promise.allSettled([waiting]);
      await Promise.race([entered, waiting]);
      expect(waitSpy).toHaveBeenCalledOnce();
      waitSpy.mockRestore();
      expect(sql.queries.filter((query) => /session_|transcript_/i.test(query))).toEqual([]);
      sql.restore();
      await f.write({ updatedAt: 2, label: "Renamed while answering", markedUnreadAt: 2 });
      sql = observeHostDataSql();
      const answers = { answers: { destination: ["Home"] } };
      expect(await f.call("question.resolve", { id: "trusted-route", answers })).toEqual([
        true,
        { status: "answered", answers },
        undefined,
      ]);
      releaseAgentRunDelegatedAuthority(requesterAuthority);
      expect(await waiting).toEqual([true, { status: "answered", answers }, undefined]);
      expect(await f.call("question.get", { id: "trusted-route" })).toMatchObject([
        true,
        { question: { status: "answered", answers } },
        undefined,
      ]);
      await manager.drain();
      for (const recipient of [owner, broad, admin]) {
        expectEvents(recipient, ["question.requested", "question.resolved"]);
      }
      expect(viewer.send).not.toHaveBeenCalled();
      expect(revoked.send).not.toHaveBeenCalled();
      expect(fallback).not.toHaveBeenCalled();
      expect(sql.queries.filter((query) => /session_|transcript_/i.test(query))).toEqual([]);
    } finally {
      waitSpy.mockRestore();
      sql.restore();
      manager.close();
      await settled;
      await manager.drain();
    }
  }));

it.each(["narrow", "broad"] as const)(
  "resolves a started %s answer whose access policy fails only its live assertion",
  (path) =>
    withQuestionFixture(async (f) => {
      expect((await f.request())[0]).toBe(true);
      const answerer = path === "narrow" ? f.owner : broadQuestionClient(f.owner);
      const client: GatewayClient = {
        ...answerer,
        internal: {
          ...answerer.internal,
          operatorAccessAuthority: {
            signal: new AbortController().signal,
            assertCurrent: () => {
              throw new GatewayOperatorAccessDeniedError("grant-revoked");
            },
          },
        },
      };
      const answers = { answers: { destination: ["Home"] } };
      expect(
        await f.call("question.resolve", { id: "ordinary-question", answers }, client),
      ).toEqual([true, { status: "answered", answers }, undefined]);
    }),
);

it.each(["narrow", "broad"] as const)(
  "refuses a %s answer from a connection the profile writer closed with 4001",
  (path) =>
    withOpenClawTestState({ scenario: "minimal", prepareProfileCatalog: true }, async (state) => {
      const f = await fixture(state);
      expect((await f.request())[0]).toBe(true);
      const answerer = path === "narrow" ? f.owner : broadQuestionClient(f.owner);
      const profileId = answerer.authenticatedUserProfile!.profileId;
      const authority = resolveGatewayOperatorAccessAuthority(profileId, f.cfg, {
        requireLivePolicySet: true,
      });
      assert(authority);
      const { ws: client } = questionPeer(
        { ...answerer, internal: { ...answerer.internal, operatorAccessAuthority: authority } },
        `revoked-${path}`,
      );
      const close = vi.fn();
      const handler = { close, setCloseCause: vi.fn() };
      expect(bindGatewayConnectOperatorAccess({ handler } as never, client)).toBe(true);

      const other = await ensureCanonicalUserProfileForEmail("question-successor@example.test");
      await linkCanonicalUserProfileEmail("question-owner@example.test", other.id);

      expect(client.invalidated).toBe(true);
      expect(close).toHaveBeenCalledExactlyOnceWith(
        4001,
        gatewayOperatorAccessError("profile-invalidated").message,
      );
      const answers = { answers: { destination: ["Home"] } };
      expect(
        await f.call("question.resolve", { id: "ordinary-question", answers }, client),
      ).toMatchObject([
        false,
        undefined,
        { code: "FORBIDDEN", message: "This connection lost access. Reconnect and try again." },
      ]);
      expect(manager.get("ordinary-question")?.status).toBe("pending");
    }),
);

it("fans out requester-only questions after draft visibility changes with no global event grant", () =>
  withQuestionFixture(async (f) => {
    const owner = questionPeer(f.owner, "question-owner");
    const viewer = questionPeer(f.viewer, "question-viewer");
    const broad = questionPeer(broadQuestionClient(f.owner), "broad-questions");
    const projection = await createSessionRowProjection({ cfg: f.cfg });
    sourceReleases.add(() => projection.dispose());
    await projection.ensureMaterialized();
    const broadcaster = useBroadcaster(
      [owner, viewer, broad],
      createProjectedSessionEventPredicate(f.cfg, projection),
    );
    expect((await f.request())[0]).toBe(true);
    expect(owner.send).toHaveBeenCalledOnce();
    expect(viewer.send).not.toHaveBeenCalled();
    expect(broad.send).toHaveBeenCalledOnce();
    const requested = broadcast.mock.calls.find(([event]) => event === "question.requested")!;
    const get = vi.spyOn(manager, "get");
    try {
      broadcaster.broadcast(requested[0], requested[1], requested[2]);
      expect(get).not.toHaveBeenCalled();
    } finally {
      get.mockRestore();
    }
    await f.write({ visibility: "draft" });
    owner.send.mockClear();
    viewer.send.mockClear();
    broad.send.mockClear();
    manager.resolve("ordinary-question", { answers: { destination: ["Own answer"] } });
    await manager.drain();
    expect(owner.send).toHaveBeenCalledOnce();
    expect(viewer.send).not.toHaveBeenCalled();
    expect(broad.send).toHaveBeenCalledOnce();
    const resolved = broadcast.mock.calls.find(([event]) => event === "question.resolved")!;
    manager.reset();
    manager.request({ ...requestParams, id: "ordinary-question" });
    owner.send.mockClear();
    broad.send.mockClear();
    broadcaster.broadcast(resolved[0], resolved[1], resolved[2]);
    expect(owner.send).not.toHaveBeenCalled();
    expect(broad.send).not.toHaveBeenCalled();
    for (const event of [
      "question.requested",
      "question.resolved",
      "exec.approval.requested",
      "config.changed",
    ]) {
      owner.send.mockClear();
      viewer.send.mockClear();
      broadcaster.broadcast(event, { id: "unbound" });
      expect(owner.send).not.toHaveBeenCalled();
      expect(viewer.send).not.toHaveBeenCalled();
    }
    broadcaster.broadcast("chat.metadata.changed", {});
    for (const recipient of [owner, viewer]) {
      expect(recipient.send).toHaveBeenCalledOnce();
      expect(JSON.parse(recipient.send.mock.calls[0]![0])).toMatchObject({
        event: "chat.metadata.changed",
        payload: {},
      });
    }
  }));

it.each(["ordinary", "secret"] as const)(
  "conceals privileged %s questions from narrow readers and fanout",
  (kind) =>
    withQuestionFixture(async (f) => {
      const peer = questionPeer(f.owner, "narrow-secret");
      useBroadcaster([peer]);
      const id = "privileged-question";
      const client = kind === "secret" ? adminRequestClient : broadQuestionClient(f.producer);
      const params = { ...(kind === "secret" ? secretRequestParams : requestParams), id };
      expect((await f.call("question.request", params, client))[0]).toBe(true);
      if (kind === "secret") {
        const answers = { answers: { secret_value: ["synthetic-test-value"] } };
        expect((await f.call("question.resolve", { id, answers }, client))[0]).toBe(true);
        await manager.drain();
        expect(broadcast.mock.calls.map(([event]) => event)).toEqual([
          "question.requested",
          "question.resolved",
        ]);
      } else {
        expect(manager.observe(id)?.sessionAccess).toBeDefined();
        expectMissing(await f.call("question.resolve", { id, cancel: true }));
      }
      for (const method of ["question.get", "question.waitAnswer"]) {
        expectMissing(await f.call(method, { id }));
      }
      expect(await f.call("question.list", {})).toEqual([true, { questions: [] }, undefined]);
      expect(manager.get(id)?.status).toBe(kind === "secret" ? "answered" : "pending");
      expect((await f.call("question.get", { id }, client))[0]).toBe(true);
      expect(peer.send).not.toHaveBeenCalled();
    }),
);

it.each(["pending", "answered"] as const)("retains physical store identity while %s", (status) =>
  withQuestionFixture(async (f, state) => {
    expect((await f.request())[0]).toBe(true);
    if (status === "answered") {
      manager.resolve("ordinary-question", { answers: { destination: ["Original"] } });
    }
    const observation = manager.observe("ordinary-question")!;
    const waiting = manager.waitAnswer("ordinary-question");
    const replacement = state.statePath("replacement", "catalog.sqlite");
    await upsertSessionEntryCore(
      { agentId: "main", storePath: replacement, sessionKey: requestParams.sessionKey },
      f.entry,
    );
    f.cfg.session = { ...f.cfg.session, store: replacement };
    await state.writeConfig(f.cfg);
    setRuntimeConfigSnapshot(f.cfg);
    expectMissing(await f.call("question.get", { id: "ordinary-question" }));
    expect(observation.record.status).toBe(status === "pending" ? "cancelled" : status);
    expect(await waiting).toMatchObject({ status: status === "pending" ? "cancelled" : status });
    expectMissing(await f.call("question.waitAnswer", { id: "ordinary-question" }));
    expect(manager.get("ordinary-question")?.status).toBe(
      status === "pending" ? "cancelled" : status,
    );
  }),
);

it.each(["closed claim", "absent", "incognito", "disallowed agent"] as const)(
  "refuses narrow question creation with %s before creating a record",
  (kind) =>
    withQuestionFixture(async (f, state) => {
      let client = f.producer;
      if (kind === "closed claim") {
        releaseAgentRunDelegatedAuthority(requesterAuthority);
      }
      if (kind === "disallowed agent") {
        f.cfg.gateway!.roles!.definitions.view!.agents = ["guest"];
        await state.writeConfig(f.cfg);
        setRuntimeConfigSnapshot(f.cfg);
        expect(await f.request("admitted-before-policy-change")).toMatchObject([
          false,
          undefined,
          { code: "FORBIDDEN" },
        ]);
        expect(manager.observe("admitted-before-policy-change")).toBeNull();
        const fresh = await prepareGatewayOperatorRunAuthority({
          client: f.owner,
          context: { getRuntimeConfig: () => f.cfg },
        });
        if (!fresh) {
          throw new Error("Expected fresh question source");
        }
        sourceReleases.add(fresh.release);
        client = {
          ...client,
          internal: { ...client.internal, operatorRunAuthority: fresh.authority },
        };
      }
      if (kind === "absent") {
        client = {
          ...client,
          internal: {
            ...client.internal,
            agentRuntimeIdentity: {
              ...client.internal!.agentRuntimeIdentity!,
              sessionKey: "agent:main:missing",
            },
          },
        };
      }
      if (kind === "incognito") {
        await f.write({ incognito: true });
      }
      const response = await f.call(
        "question.request",
        {
          ...requestParams,
          id: "refused-question",
        },
        client,
      );
      expect(response[0]).toBe(false);
      expect(response[1]).toBeUndefined();
      expect(manager.get("refused-question")).toBeNull();
    }),
);

it.each(["generation", "session", "reused id"] as const)(
  "rechecks held answer delivery after %s",
  (change) =>
    withQuestionFixture(async (f) => {
      const id = "ordinary-question";
      expect((await f.request(id))[0]).toBe(true);
      const { entered, spy } = observeAnswerWait();
      const observer = { ...f.owner };
      const waiting = f.call("question.waitAnswer", { id }, observer);
      const settled = Promise.allSettled([waiting]);
      const answers = { answers: { destination: ["Committed answer"] } };
      try {
        await Promise.race([entered, waiting]);
        expect(spy).toHaveBeenCalledOnce();
        if (change === "generation") {
          await f.write({ lifecycleRevision: "replacement" });
        }
        if (change === "session") {
          await f.write({ sessionId: "replacement" });
        }
        if (change === "reused id") {
          manager.reset();
          manager.request({ ...requestParams, id });
        } else {
          manager.resolve(id, answers);
        }
        const outcome = (await settled)[0];
        const error = { details: { reason: "QUESTION_NOT_FOUND" } };
        expect(outcome).toMatchObject({
          status: "fulfilled",
          value: [false, undefined, error],
        });
        expect(manager.get(id)?.status).toBe(change === "reused id" ? "pending" : "answered");
      } finally {
        manager.close();
        await settled;
        spy.mockRestore();
      }
    }),
);

it.each([
  "close",
  "reused id",
  "generation",
  "unrelated",
  "publication delay",
  "database close",
  "database replacement",
] as const)(
  "joins terminal preparation after %s without publishing stale facts or undoing the answer",
  (change) =>
    withQuestionFixture(async (f, state) => {
      const owner = questionPeer(f.owner, "held-owner");
      useBroadcaster([owner]);
      expect((await f.request())[0]).toBe(true);
      owner.send.mockClear();
      const entered = createDeferredCore();
      const release = createDeferredCore();
      invalidateQuestionReadFacts();
      const run = sessionStoreLane.pool.run.bind(sessionStoreLane.pool);
      let held = false;
      const spy = vi
        .spyOn(sessionStoreLane.pool, "run")
        .mockImplementation(async (input, options) => {
          let exact = false;
          const result = await run(async () => {
            const request = typeof input === "function" ? await input() : input;
            exact = request.kind === "session-exact-entries";
            return request;
          }, options);
          if (exact && !held) {
            held = true;
            entered.resolve();
            await release.promise;
          }
          return result;
        });
      const answer = { answers: { destination: ["Committed"] } };
      const observation = manager.observe("ordinary-question")!;
      const releaseAccess =
        change === "publication delay"
          ? vi.spyOn(observation.sessionAccess!, "release")
          : undefined;
      const waiting = manager.waitAnswer("ordinary-question");
      manager.resolve("ordinary-question", answer);
      try {
        await entered.promise;
        expect(await waiting).toEqual({ status: "answered", answers: answer });
        expect(manager.get("ordinary-question")?.status).toBe("answered");
        if (change === "publication delay") {
          await vi.advanceTimersByTimeAsync(15_001);
          expect(observation.isCurrent()).toBe(true);
          expect(releaseAccess).not.toHaveBeenCalled();
          expect(manager.get("ordinary-question")).toMatchObject({
            status: "answered",
            answers: answer,
          });
          expect(owner.send).not.toHaveBeenCalled();
        }
        if (change === "reused id") {
          manager.reset();
        }
        if (change === "close") {
          manager.close();
        }
        if (change === "reused id") {
          manager.request({ ...requestParams, id: "ordinary-question" });
        }
        if (change === "generation") {
          await f.write({ lifecycleRevision: "replacement" });
        }
        if (change === "database close") {
          await closeOpenClawAgentDatabaseByPathAsync(
            resolveOpenClawAgentSqlitePath({ agentId: "main", env: state.env }),
          );
        }
        if (change === "database replacement") {
          const replacement = state.statePath("replacement.sqlite");
          await upsertSessionEntryCore(
            { agentId: "main", storePath: replacement, sessionKey: requestParams.sessionKey },
            f.entry,
          );
          await closeOpenClawAgentDatabaseByPathAsync(replacement);
          const original = resolveOpenClawAgentSqlitePath({ agentId: "main", env: state.env });
          fs.renameSync(original, state.statePath("original.sqlite"));
          fs.copyFileSync(replacement, original);
        }
        if (change === "unrelated") {
          sessionChanges.emit({ agentId: "main", sessionKey: "agent:main:unrelated" });
        }
        release.resolve();
        await manager.drain();
        expect(owner.send).toHaveBeenCalledTimes(
          ["unrelated", "publication delay"].includes(change) ? 1 : 0,
        );
        if (change === "publication delay") {
          expect(JSON.parse(String(owner.send.mock.calls[0]?.[0]))).toMatchObject({
            type: "event",
            event: "question.resolved",
            payload: { id: "ordinary-question", status: "answered", answers: answer },
          });
        }
        if (change === "publication delay") {
          await vi.advanceTimersByTimeAsync(14_999);
          expect(observation.isCurrent()).toBe(true);
          expect(releaseAccess).not.toHaveBeenCalled();
          await vi.advanceTimersByTimeAsync(1);
          expect(manager.get("ordinary-question")).toBeNull();
          expect(releaseAccess).toHaveBeenCalledOnce();
        }
        if (change === "unrelated") {
          expect(spy).toHaveBeenCalledOnce();
        }
        if (change === "generation") {
          expect(manager.get("ordinary-question")).toMatchObject({
            status: "answered",
            answers: answer,
          });
        }
        if (change === "reused id") {
          expect(manager.get("ordinary-question")?.status).toBe("pending");
        }
      } finally {
        release.resolve();
        await manager.drain();
        spy.mockRestore();
        releaseAccess?.mockRestore();
      }
    }),
);

it("fences question.get when its observer scope closes during narrow worker preparation", () =>
  withQuestionFixture(async (f) => {
    expect((await f.request())[0]).toBe(true);
    const entered = createDeferredCore();
    const release = createDeferredCore();
    invalidateQuestionReadFacts();
    const read = sessionEntryReads.withSessionEntriesFromStoresInWorker;
    const spy = vi
      .spyOn(sessionEntryReads, "withSessionEntriesFromStoresInWorker")
      .mockImplementation(async (...args) => {
        entered.resolve();
        await release.promise;
        return read(...args);
      });
    const observer = new AsyncWorkScope();
    broadcast.mockClear();
    const request = observer.track(() =>
      f.call("question.get", { id: "ordinary-question" }, f.owner),
    );
    const result = Promise.allSettled([request]);
    try {
      await entered.promise;
      await f.write({ updatedAt: 2 });
      observer.beginClose();
      release.resolve();
      expect((await result)[0]).toMatchObject({
        status: "rejected",
        reason: { name: "AbortError" },
      });
      expect(spy).toHaveBeenCalledOnce();
      expect(manager.get("ordinary-question")?.status).toBe("pending");
      expect(broadcast).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await result;
      await observer.drain();
      spy.mockRestore();
    }
  }));

it.each(["admin", "narrow"] as const)(
  "preserves %s creation semantics when optional worker facts are unavailable",
  (kind) =>
    withQuestionFixture(async (f) => {
      const failure = new Error("question fixture worker unavailable");
      const admin = questionPeer(adminRequestClient, "optional-admin");
      const narrow = questionPeer(f.viewer, "optional-narrow");
      const fallback = vi.fn(() => {
        throw new Error("Unexpected synchronous session sharing lookup");
      });
      useBroadcaster([admin, narrow], fallback);
      const spy = vi
        .spyOn(sessionEntryReads, "withSessionEntriesFromStoresInWorker")
        .mockRejectedValue(failure);
      try {
        invalidateQuestionReadFacts();
        const client = kind === "narrow" ? f.producer : adminRequestClient;
        const request = f.call(
          "question.request",
          { ...requestParams, id: "optional-facts" },
          client,
        );
        if (kind === "narrow") {
          await expect(request).rejects.toThrow(failure);
          expect(manager.get("optional-facts")).toBeNull();
        } else {
          expect((await request)[0]).toBe(true);
          expect(manager.get("optional-facts")?.status).toBe("pending");
          expect(manager.observe("optional-facts")?.sessionAccess).toBeUndefined();
          manager.cancel("optional-facts");
          await manager.drain();
          expectEvents(admin, ["question.requested", "question.resolved"]);
          expect(manager.get("optional-facts")?.status).toBe("cancelled");
        }
        expect(narrow.send).not.toHaveBeenCalled();
        expect(fallback).not.toHaveBeenCalled();
        expect(spy).toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
    }),
);

it.each(["source", "generation"] as const)(
  "preserves current broad and admin terminal delivery after the original narrow %s retires",
  (change) =>
    withQuestionFixture(async (f) => {
      const source = f.sourceController;
      const narrow = questionPeer(f.owner, "retired-narrow");
      const handler = { close: vi.fn(), setCloseCause: vi.fn() };
      bindGatewayConnectOperatorAccess({ handler } as never, narrow.ws);
      const broad = questionPeer(broadQuestionClient(f.viewer), "retired-broad");
      const admin = questionPeer(adminRequestClient, "retired-admin");
      useBroadcaster([narrow, broad, admin]);
      expect((await f.request())[0]).toBe(true);
      for (const recipient of [narrow, broad, admin]) {
        expect(recipient.send).toHaveBeenCalledOnce();
        recipient.send.mockClear();
      }
      if (change === "source") {
        source.abort(new Error("Original producer revoked"));
        releaseAgentRunDelegatedAuthority(requesterAuthority);
      } else {
        await f.write({ lifecycleRevision: "successor" });
        manager.resolve("ordinary-question", { answers: { destination: ["Committed"] } });
      }
      await manager.drain();
      const status = change === "source" ? "cancelled" : "answered";
      expect(manager.get("ordinary-question")?.status).toBe(status);
      expect(narrow.send).not.toHaveBeenCalled();
      for (const recipient of [broad, admin]) {
        expect(recipient.send).toHaveBeenCalledOnce();
        expect(JSON.parse(recipient.send.mock.calls[0]![0])).toMatchObject({
          event: "question.resolved",
          payload: { id: "ordinary-question", status },
        });
      }
    }),
);
