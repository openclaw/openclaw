import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GatewayOperatorRoleDefinition } from "../../config/types.gateway.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { GatewayClient } from "../../gateway/server-methods/types.js";
import {
  admittedSessionSend,
  type PreparedSessionMutationFacts,
} from "../../gateway/session-sharing-policy.js";
import { rolePolicyConfig, sharingPolicyClient } from "../../gateway/session-sharing.test-utils.js";
import * as agentRuns from "../../infra/agent-run-registry.js";
import { chatRef } from "../../sessions/chat-ref.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { expectCollected } from "../../test-utils/retention.js";
import {
  createTestAdmittedRunContext,
  createTestOperatorAuthority,
} from "../admitted-run-context.test-support.js";
import {
  readFollowupRequest,
  SessionFollowupCompletion,
} from "../subagents/completion/session-followup-completion.js";
import type { FollowupRequest } from "../subagents/completion/session-followup-completion.types.js";
import { prepareSessionsSendFollowup } from "./sessions-send-followup-custody.js";
import {
  dispatchSessionsSendFollowup,
  startSessionsSendFollowup,
} from "./sessions-send-followup.js";
import { startSessionsSendReplyFlow } from "./sessions-send-reply-flow.js";
import * as sendDelivery from "./sessions-send-tool.delivery.js";
vi.mock("./sessions-send-reply-flow.js", () => ({ startSessionsSendReplyFlow: vi.fn() }));
const mocks = vi.hoisted(() => ({
  caller: vi.fn(),
  config: vi.fn<() => OpenClawConfig>(),
  client: vi.fn<() => GatewayClient | null>(),
  capture: vi.fn(),
  prepare: vi.fn(),
  profile: vi.fn(),
  release: vi.fn(),
}));
vi.mock("../../config/config.js", () => ({ getRuntimeConfig: mocks.config }));
vi.mock("../../gateway/server-plugin-in-process-dispatch.js", () => ({
  captureOperatorToolGatewayContinuationContext: mocks.capture,
}));
vi.mock("../../gateway/session-sharing-preparation.js", () => ({
  prepareSessionMutationFacts: mocks.prepare,
}));
vi.mock("../../plugins/runtime/gateway-request-scope.js", () => ({
  getPluginRuntimeGatewayRequestScope: () => ({ client: mocks.client() }),
}));
vi.mock("../../state/user-channel-identity-operations.js", () => ({
  prepareUserProfileRoleAuthority: mocks.profile,
}));
// mock-isolation: the test controls the admitted requester and its session source.
vi.mock("./gateway-caller-context.js", () => ({
  getGatewayToolCallerIdentity: mocks.caller,
  resolveGatewayToolOperatorSelection: () => ({
    operatorAuthority: undefined,
    assertCurrent: () => {},
  }),
}));
const input = {
  runId: "followup",
  requesterAgentId: "main",
  requesterSessionKey: "agent:main:requester",
  targetAgentId: "main",
  targetSessionKey: "agent:main:worker",
};
const facts = new Map<string, PreparedSessionMutationFacts>();
const active: FollowupRequest[] = [];
const storageOwner = { agentId: "main", storePath: "/synthetic/agent.sqlite" };
const storageTarget = (canonicalKey: string) => ({
  ...storageOwner,
  canonicalKey,
});
beforeEach(() => {
  mocks.caller.mockReturnValue({ agentId: "main", sessionKey: "agent:main:requester" });
  mocks.config.mockReturnValue({ ...rolePolicyConfig(), agents: { entries: { main: {} } } });
  mocks.client.mockReturnValue(sharingPolicyClient({ user: "requester" }));
  mocks.profile.mockResolvedValue({
    profileId: "requester",
    role: "view",
    aliases: ["requester"],
    isCurrent: () => true,
  });
  mocks.capture.mockResolvedValue({
    assertCurrent: () => {},
    signal: new AbortController().signal,
    release: mocks.release,
    run: (work: () => unknown) => work(),
  });
  facts.clear();
  for (const sessionKey of [input.requesterSessionKey, input.targetSessionKey]) {
    facts.set(sessionKey, {
      membership: new Set(["requester"]),
      target: {
        ...storageTarget(sessionKey),
        storeKey: sessionKey,
        storeKeys: [sessionKey],
        entry: {
          sessionId: sessionKey + "-id",
          lifecycleRevision: "one",
          updatedAt: 1,
          visibility: "read-only",
          createdActor: {
            type: "human",
            source: "profile",
            id: sessionKey === input.requesterSessionKey ? "requester" : "other",
          },
        },
      },
    });
  }
  mocks.prepare.mockImplementation(async ({ sessionKey }: { sessionKey: string }) => ({
    storageTarget: storageTarget(sessionKey),
    readCurrent: () => facts.get(sessionKey),
    release: () => {},
  }));
});
afterEach(() => {
  for (const request of active.splice(0)) {
    request.completion?.close();
    request.custody.release();
  }
  agentRuns.clearAgentRunContext("followup-parent");
  vi.clearAllMocks();
});
async function prepare(extra?: {
  admittedChild: { sessionId: string; lifecycleRevision: string };
}) {
  const request = await prepareSessionsSendFollowup({ ...input, ...extra });
  if (!request) {
    throw new Error("Expected admitted followup custody");
  }
  active.push(request);
  return request;
}
function target() {
  return facts.get(input.targetSessionKey)!;
}
describe("followup retained session authorization", () => {
  it("retains exact requester incarnation and route when an accepted start loses its ACK", async () => {
    const request = await prepare();
    const completion = SessionFollowupCompletion.bind(request);
    const close = vi.spyOn(completion, "close");
    const callGateway = vi.fn(async () => {
      expect(readFollowupRequest(input.runId, input.targetSessionKey)).toBe(request);
      completion.markAccepted(input.runId);
      request.completion = completion;
      throw new Error("accepted but transport ACK lost");
    });
    const { runId, ...keys } = input;
    const requesterSession = { sessionId: "requester-id", lifecycleRevision: "requester-revision" };
    const replyContext = {
      ...keys,
      callGateway,
      displayKey: input.targetSessionKey,
      replyTimeoutMs: 30000,
      replyMode: "one-way" as const,
      requesterSession,
      requesterDeliveryGeneration: chatRef({
        ...storageOwner,
        sessionKey: input.requesterSessionKey,
      }),
      requesterOrigin: {
        channel: "telegram",
        to: "chat-123",
        accountId: "account-1",
        threadId: "thread-7",
      },
      requesterChannel: "telegram",
    };
    const result = await startSessionsSendFollowup(
      request,
      {
        cfg: mocks.config(),
        callGateway,
        runId,
        sessionKey: input.targetSessionKey,
        sessionStoreTarget: storageTarget(input.targetSessionKey),
        sendParams: {
          agentId: "main",
          message: "followup",
          sourceReplyDeliveryMode: "message_tool_only",
          inputProvenance: { kind: "inter_session", sourceSessionKey: input.requesterSessionKey },
        },
      },
      replyContext,
    );
    expect(result.start).toMatchObject({
      ok: false,
      result: { details: { sentBeforeError: true } },
    });
    expect(callGateway).toHaveBeenCalledTimes(1);
    expect(startSessionsSendReplyFlow).toHaveBeenCalledTimes(1);
    expect(startSessionsSendReplyFlow).toHaveBeenCalledWith(
      expect.objectContaining({
        ...replyContext,
        completion,
        runId,
        skip: false,
        notifyRequesterOnWaitFailure: true,
      }),
    );
    expect(close).not.toHaveBeenCalled();
    expect(completion.accepted).toBe(true);
    completion.assertExecutionCurrent(input.runId);
  });

  it("drops dispatch inputs when the retained child admission closes", async () => {
    let heldByTarget: (() => void) | undefined;
    const activeDelivery = vi
      .spyOn(sendDelivery, "trySessionsSendActiveRunDelivery")
      .mockResolvedValue({});
    const start = vi
      .spyOn(sendDelivery, "startSessionsSendAgentRun")
      .mockImplementation(async (params) => {
        heldByTarget = params.assertDispatchCurrent;
        heldByTarget?.();
        return { ok: false, result: { content: [], details: { status: "error" } } };
      });
    try {
      const inputs = await (async () => {
        const params: Parameters<typeof dispatchSessionsSendFollowup>[0] = {
          cfg: mocks.config(),
          callGateway: async () => {
            throw new Error("Unexpected transport call");
          },
          runId: input.runId,
          sessionKey: input.targetSessionKey,
          sessionStoreTarget: storageTarget(input.targetSessionKey),
          sendParams: {
            agentId: "main",
            message: "followup",
            inputProvenance: { kind: "inter_session", sourceSessionKey: input.requesterSessionKey },
            sourceReplyDeliveryMode: "message_tool_only",
          },
        };
        await dispatchSessionsSendFollowup(
          params,
          {
            ...input,
            callGateway: params.callGateway,
            displayKey: input.targetSessionKey,
            replyTimeoutMs: 0,
            replyMode: "one-way",
            requesterSession: { sessionId: "requester-id", lifecycleRevision: "one" },
          },
          {
            message: "followup",
            ownChild: true,
            nativeChild: true,
            requesterSessionKey: input.requesterSessionKey,
            requesterAgentId: "main",
            requesterTurnRunId: "requester-turn",
          },
        );
        return new WeakRef(params);
      })();
      activeDelivery.mockClear();
      start.mockClear();
      expect(heldByTarget).toThrow("Child followup admission was closed.");
      await expectCollected(inputs);
      expect(heldByTarget).toThrow("Child followup admission was closed.");
    } finally {
      activeDelivery.mockRestore();
      start.mockRestore();
    }
  });

  it("stops a retained completion when membership is removed", async () => {
    const request = await prepare();
    const completion = SessionFollowupCompletion.bind(request);
    request.completion = completion;
    completion.markAccepted(input.runId);
    target().membership = new Set();
    sessionChanges.emit({ sessionKey: input.targetSessionKey });
    expect(request.custody.signal.aborted).toBe(false);
    expect(() => request.custody.assertCurrent()).toThrow("Followup session access was revoked");
    target().membership = new Set(["requester"]);
    await expect(completion.settle(input.runId, { status: "ok" })).rejects.toThrow(
      "Followup session access was revoked",
    );
  });

  it("stops when the retained requester profile changes without reacquiring it", async () => {
    let current = true;
    mocks.profile.mockResolvedValue({
      profileId: "requester",
      aliases: ["requester"],
      isCurrent: () => current,
    });
    const request = await prepare();
    expect(() => request.custody.assertCurrent()).not.toThrow();
    current = false;
    expect(() => request.custody.assertCurrent()).toThrow("requester profile is unavailable");
    expect(mocks.profile).toHaveBeenCalledOnce();
    expect(mocks.prepare).toHaveBeenCalledTimes(2);
  });

  it.each([
    "unchanged",
    "child visibility",
    "child membership",
    "read-only invitation",
    "transient membership",
    "parent visibility",
  ] as const)("handles a host-admitted child return after %s", async (change) => {
    const initialMember = change === "child membership";
    const role = {
      agents: "*",
      scopes: ["operator.sessions.write"],
      sessions: {
        others: "view",
        ...(change === "read-only invitation" ? { maxInvitedAccess: "send" as const } : {}),
      },
    } satisfies GatewayOperatorRoleDefinition;
    const authority = createTestOperatorAuthority({
      profileId: "requester",
      scopes: ["operator.sessions.write"],
      source: {},
      invocation: {
        [admittedSessionSend]: {
          agentId: "main",
          sessionKey: input.requesterSessionKey,
          sessionId: input.requesterSessionKey + "-id",
        },
      },
      readCurrentRoleFacts: () => ({ assignedRole: "view", policy: role }),
    });
    const client = sharingPolicyClient({ user: "requester", scopes: ["operator.sessions.write"] });
    client.internal = { operatorRunAuthority: authority };
    mocks.client.mockReturnValue(client);
    mocks.capture.mockResolvedValue({
      operatorAuthority: authority,
      assertCurrent: () => {},
      signal: new AbortController().signal,
      release: mocks.release,
      run: (work: () => unknown) => work(),
    });
    const { operationalRunInstance } = createTestAdmittedRunContext("followup-parent");
    agentRuns.registerAgentRunContext("followup-parent", {
      agentId: "main",
      sessionKey: input.requesterSessionKey,
      sessionId: input.requesterSessionKey + "-id",
    });
    mocks.caller.mockReturnValue({
      agentId: "main",
      sessionKey: input.requesterSessionKey,
      operationalRunInstance,
      operatorAuthority: authority,
      receiptAuthority: () => {},
    });
    const parent = facts.get(input.requesterSessionKey)!;
    parent.membership = new Set();
    Object.assign(parent.target!.entry, {
      visibility: "shared",
      createdActor: { type: "human", source: "profile", id: "other" },
    });
    target().membership = new Set(initialMember ? ["requester"] : []);
    Object.assign(target().target!.entry, {
      visibility: "shared",
      spawnedBy: input.requesterSessionKey,
    });
    const request = await prepare({
      admittedChild: { sessionId: input.targetSessionKey + "-id", lifecycleRevision: "one" },
    });
    agentRuns.clearAgentRunContext("followup-parent");
    const completion = SessionFollowupCompletion.bind(request);
    request.completion = completion;
    completion.markAccepted(input.runId);
    sessionChanges.emit({
      sessionKey: input.targetSessionKey,
      agentId: "main",
      storePath: "/synthetic/another.sqlite",
      facts: {
        kind: "member",
        sessionId: input.targetSessionKey + "-id",
        identityId: "requester",
        present: false,
      },
    });
    expect(() => request.custody.assertCurrent()).not.toThrow();
    if (change === "unchanged") {
      await expect(completion.settle(input.runId, { status: "ok" })).resolves.toMatchObject({
        kind: "terminal",
      });
      completion.finishExecution(input.runId);
      await expect(completion.take()).resolves.toMatchObject({ status: "ok" });
      expect(mocks.profile).toHaveBeenCalledOnce();
      expect(mocks.prepare).toHaveBeenCalledTimes(2);
      return;
    }
    if (change === "child membership") {
      target().membership = new Set();
    } else if (change === "child visibility") {
      target().target!.entry.visibility = "draft";
    } else if (change === "read-only invitation") {
      target().membership = new Set(["requester"]);
      target().memberAccess = { requester: "read" };
    } else if (change === "transient membership") {
      for (const present of [true, false]) {
        sessionChanges.emit({
          sessionKey: input.targetSessionKey,
          agentId: "main",
          storePath: storageOwner.storePath,
          facts: {
            kind: "member",
            sessionId: input.targetSessionKey + "-id",
            identityId: "requester",
            present,
          },
        });
      }
    } else {
      parent.target!.entry.visibility = "draft";
    }
    expect(() => request.custody.assertCurrent()).toThrow("Followup session access was revoked");
    if (change === "read-only invitation") {
      target().membership = new Set();
      target().memberAccess = {};
      expect(() => request.custody.assertCurrent()).toThrow("Followup session access was revoked");
    }
    await expect(completion.settle(input.runId, { status: "ok" })).rejects.toThrow(
      "Followup session access was revoked",
    );
    expect(mocks.profile).toHaveBeenCalledOnce();
    expect(mocks.prepare).toHaveBeenCalledTimes(2);
  });

  it("refuses delivery to an archived conversation", async () => {
    const request = await prepare();
    target().target!.entry.archivedAt = 2;
    sessionChanges.emit({ sessionKey: input.targetSessionKey });
    expect(() => request.custody.assertCurrent()).toThrow("Followup conversation changed.");
  });
  it("refuses missing captured authority rather than selecting a System caller", async () => {
    mocks.capture.mockReturnValue(undefined);
    await expect(prepareSessionsSendFollowup(input)).rejects.toThrow("in-process caller custody");
    expect(mocks.prepare).not.toHaveBeenCalled();
  });
});
