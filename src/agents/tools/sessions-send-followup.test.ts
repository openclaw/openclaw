import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import type { GatewayClient } from "../../gateway/server-methods/types.js";
import type { PreparedSessionMutationFacts } from "../../gateway/session-sharing-policy.js";
import { rolePolicyConfig, sharingPolicyClient } from "../../gateway/session-sharing.test-utils.js";
import { sessionChanges } from "../../sessions/session-row-changes.js";
import { expectCollected } from "../../test-utils/retention.js";
import * as subagentRegistry from "../subagents/registry/subagent-registry.js";
import type { AgentToolGatewayRequestCaller } from "./in-process-gateway.js";
import { prepareSessionsSendFollowup } from "./sessions-send-followup-custody.js";
import { dispatchSessionsSendFollowup } from "./sessions-send-followup.js";
import * as sendDelivery from "./sessions-send-tool.delivery.js";
const mocks = vi.hoisted(() => ({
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
vi.mock("../../plugins/runtime/gateway-request-scope.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../plugins/runtime/gateway-request-scope.js")>()),
  getPluginRuntimeGatewayRequestScope: () => ({ client: mocks.client() }),
}));
vi.mock("../../state/user-channel-identity-operations.js", () => ({
  prepareUserProfileRoleAuthority: mocks.profile,
}));
// mock-isolation: a fixed requester caller with no admitted run, so no tool-caller session source applies.
vi.mock("./gateway-caller-context.js", () => ({
  getGatewayToolCallerIdentity: () => ({ agentId: "main", sessionKey: "agent:main:requester" }),
  resolveGatewayToolOperatorSelection: () => ({
    operatorAuthority: undefined,
    assertCurrent: () => {},
  }),
}));
const runId = "followup";
const input = {
  requesterAgentId: "main",
  requesterSessionKey: "agent:main:requester",
  targetAgentId: "main",
  targetSessionKey: "agent:main:worker",
};
const facts = new Map<string, PreparedSessionMutationFacts>();
const active: NonNullable<Awaited<ReturnType<typeof prepareSessionsSendFollowup>>>[] = [];
const storageOwner = { agentId: "main", storePath: "/synthetic/agent.sqlite" };
const storageTarget = (canonicalKey: string) => ({
  ...storageOwner,
  canonicalKey,
});
beforeEach(() => {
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
    request.release();
  }
  vi.clearAllMocks();
});
async function prepare() {
  const request = await prepareSessionsSendFollowup(input);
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
  it("registers the owed reply with its exact requester when an accepted start loses its ACK", async () => {
    const runWithRequester = vi.fn((work: () => unknown) => work());
    mocks.capture.mockResolvedValue({
      assertCurrent: () => {},
      signal: new AbortController().signal,
      release: mocks.release,
      requesterOrigin: { sessionKey: input.requesterSessionKey, senderId: "owner" },
      run: (work: () => unknown) => work(),
      runWithRequester,
    });
    const register = vi.spyOn(subagentRegistry, "registerSubagentRun").mockResolvedValue(undefined);
    const callGateway = vi.fn(async (request: { onAccepted?: (payload: unknown) => void }) => {
      request.onAccepted?.({ status: "accepted", runId });
      throw new Error("accepted but transport ACK lost");
    });
    const requesterSession = { sessionId: "requester-id", lifecycleRevision: "requester-revision" };
    const requesterOrigin = {
      channel: "telegram",
      to: "chat-123",
      accountId: "account-1",
      threadId: "thread-7",
    };
    try {
      const result = await dispatchSessionsSendFollowup(
        {
          cfg: mocks.config(),
          callGateway: callGateway as unknown as AgentToolGatewayRequestCaller,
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
        {
          ...input,
          callGateway: callGateway as unknown as AgentToolGatewayRequestCaller,
          displayKey: input.targetSessionKey,
          replyTimeoutMs: 30000,
          replyMode: "one-way",
          requesterSession,
          requesterOrigin,
          requesterChannel: "telegram",
        },
        {
          message: "followup",
          ownChild: true,
          requesterSessionKey: input.requesterSessionKey,
          requesterAgentId: "main",
          supervised: true,
        },
      );
      expect(result.start).toMatchObject({ ok: true, runId, targetDisposition: "queued" });
      expect(callGateway).toHaveBeenCalledTimes(1);
      expect(register).not.toHaveBeenCalled();
      expect(mocks.release).not.toHaveBeenCalled();
      await result.heldReply!.register!();
      expect(runWithRequester).toHaveBeenCalledTimes(1);
      expect(register.mock.calls.map(([run]) => run)).toEqual([
        expect.objectContaining({
          runId,
          childSessionKey: input.targetSessionKey,
          requesterSessionKey: input.requesterSessionKey,
          requesterAgentId: "main",
          requesterOrigin,
          completionTarget: "parent",
          expectsCompletionMessage: true,
          completionRequesterSessionId: requesterSession.sessionId,
          completionRequesterLifecycleRevision: requesterSession.lifecycleRevision,
        }),
      ]);
      result.heldReply!.release();
      expect(mocks.release).toHaveBeenCalledTimes(1);
      expect(() => result.heldReply!.register!()).toThrow("custody was released");
    } finally {
      register.mockRestore();
    }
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
          runId,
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
            supervised: true,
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

  it("retains admitted access after membership changes", async () => {
    const request = await prepare();
    target().membership = new Set();
    sessionChanges.emit({ sessionKey: input.targetSessionKey });
    expect(() => request.assertCurrent()).not.toThrow();
  });

  it("refuses delivery to an archived conversation", async () => {
    const request = await prepare();
    target().target!.entry.archivedAt = 2;
    sessionChanges.emit({ sessionKey: input.targetSessionKey });
    expect(() => request.assertCurrent()).toThrow("Followup conversation changed.");
  });
  it("refuses missing captured authority rather than selecting a System caller", async () => {
    mocks.capture.mockReturnValue(undefined);
    await expect(prepareSessionsSendFollowup(input)).rejects.toThrow("in-process caller custody");
    expect(mocks.prepare).not.toHaveBeenCalled();
  });
});
