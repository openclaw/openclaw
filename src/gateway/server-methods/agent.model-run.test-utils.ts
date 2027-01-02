import { afterEach, describe, expect, it, vi } from "vitest";
import { GATEWAY_CLIENT_CAPS } from "../../../packages/gateway-protocol/src/client-info.js";
import { createDeferred } from "../../../test/helpers/promise.js";
import { modelRunOutputObservers } from "../../agents/model-run-output-observers.js";
import { MODEL_RUN_OUTPUT } from "../events.js";
import { createGatewayBroadcaster } from "../server-broadcast.js";
import { makeClient } from "../server-broadcast.test-helpers.js";
import { GatewayClientRegistry } from "../server/client-registry.js";
import {
  describe0AfterEach0,
  expectRecordFields,
  getAgentTestMocks,
  invokeAgent,
  makeContext,
  mockCallArg,
  operatorWriteCliClient,
  primeMainAgentRun,
  requireValue,
  waitForAgentCommandCall,
  waitForAssertion,
} from "./agent.test-harness.js";
import { getAgentTestStorePath } from "./agent.user-turn-recorder.test-support.js";

const mocks = getAgentTestMocks();

describe("one-shot Gateway inference", () => {
  afterEach(describe0AfterEach0);

  it("keeps CLI model runs out of durable and visible gateway state", async () => {
    const sessionId = "model-run-123e4567-e89b-12d3-a456-426614174000";
    const sessionKey = `agent:main:explicit:${sessionId}`;
    mocks.loadSessionEntry.mockReturnValue({
      cfg: {},
      storePath: getAgentTestStorePath(),
      entry: undefined,
      canonicalKey: sessionKey,
    });
    mocks.agentCommand.mockResolvedValue({
      payloads: [{ text: "pong" }],
      meta: { durationMs: 100 },
    });
    mocks.updateSessionStore.mockClear();
    mocks.registerAgentRunContext.mockClear();
    mocks.getLatestSubagentRunByChildSessionKey.mockClear();
    mocks.replaceSubagentRunAfterSteer.mockClear();

    const context = makeContext();
    context.getSessionEventSubscriberConnIds = () => new Set(["conn-1"]);
    await invokeAgent(
      {
        message: "Reply exactly: pong",
        agentId: "main",
        sessionId,
        sessionKey,
        modelRun: true,
        promptMode: "none",
        idempotencyKey: "test-stateless-model-run",
      },
      {
        reqId: "stateless-model-run",
        client: { ...operatorWriteCliClient(), connId: "legacy" },
        context,
      },
    );

    expectRecordFields(await waitForAgentCommandCall(), {
      modelRun: true,
      promptMode: "none",
      sessionEffects: "internal",
    });
    expect(mocks.updateSessionStore).not.toHaveBeenCalled();
    expect(context.addChatRun).not.toHaveBeenCalled();
    expect(context.broadcastToConnIds).not.toHaveBeenCalled();
    expect(mocks.getLatestSubagentRunByChildSessionKey).not.toHaveBeenCalled();
    expect(mocks.replaceSubagentRunAfterSteer).not.toHaveBeenCalled();
    expect(mocks.registerAgentRunContext).toHaveBeenCalledWith("test-stateless-model-run", {
      agentId: "main",
      isControlUiVisible: false,
      lifecycleGeneration: "test-generation",
      replyOwnedByPeerSession: false,
      peerRunJoinable: false,
    });
  });

  it("sends coalesced output only to the original opted-in request", async () => {
    primeMainAgentRun();
    const context = makeContext();
    const requester = makeClient("requester", "operator", ["operator.write"]);
    const observer = makeClient("observer", "operator", ["operator.write"]);
    for (const peer of [requester, observer]) {
      peer.client.connect = { ...operatorWriteCliClient().connect, caps: [MODEL_RUN_OUTPUT] };
    }
    const broadcaster = createGatewayBroadcaster({
      clients: new GatewayClientRegistry([requester.client, observer.client]),
    });
    context.broadcast = broadcaster.broadcast;
    context.broadcastToConnIds = broadcaster.broadcastToConnIds;
    context.getSessionEventSubscriberConnIds = () => new Set([observer.client.connId]);
    const params = {
      message: "synthetic prompt",
      sessionKey: "agent:main:main",
      idempotencyKey: "output-run",
      modelRun: true,
    };
    const finish = createDeferred();
    mocks.agentCommand.mockReturnValueOnce(
      finish.promise.then(() => ({ payloads: [{ text: "final" }], meta: { durationMs: 1 } })),
    );
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    try {
      const respond = await invokeAgent(params, {
        reqId: "original",
        context,
        client: requester.client,
      });
      expect(mockCallArg(respond, 0, 1)).toEqual({
        runId: params.idempotencyKey,
        sessionKey: params.sessionKey,
        agentId: "main",
        status: "accepted",
        acceptedAt: expect.any(Number),
      });
      const replay = await invokeAgent(params, {
        reqId: "replay",
        context,
        client: observer.client,
      });
      expect(mockCallArg(replay, 0, 1)).toMatchObject({ status: "in_flight" });
      const opts = await waitForAgentCommandCall();
      const instance = requireValue(opts.operationalRunInstance, "expected admitted instance");
      const emit = requireValue(modelRunOutputObservers.get(instance), "expected output observer");
      emit("toolcall_delta");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(requester.socket.send).not.toHaveBeenCalled();
      emit("thinking_delta");
      emit("thinking_delta");
      await vi.advanceTimersByTimeAsync(1);
      emit("text_delta");
      emit("text_delta");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(requester.socket.send.mock.calls.map(([raw]) => JSON.parse(raw))).toEqual([
        { type: "event", event: MODEL_RUN_OUTPUT, seq: 1, payload: { requestId: "original" } },
        { type: "event", event: MODEL_RUN_OUTPUT, seq: 2, payload: { requestId: "original" } },
      ]);
      emit("text_delta");
      finish.resolve();
      await waitForAssertion(() => expect(respond).toHaveBeenCalledTimes(2));
      emit("text_delta");
      await vi.advanceTimersByTimeAsync(1_000);
      expect(requester.socket.send).toHaveBeenCalledTimes(2);
      expect(observer.socket.send).not.toHaveBeenCalled();
    } finally {
      finish.resolve();
      vi.useRealTimers();
    }
  });

  it("expands configured bare aliases on the Gateway only for bare-alias-only callers and preserves post-routing lookup for existing RPCs", async () => {
    const cfg = {
      agents: {
        defaults: {
          models: {
            "vllm/main-demo": { alias: "quick" },
          },
        },
        entries: {
          main: {},
          work: {
            models: {
              "vllm/demo@home": { alias: "quick" },
            },
          },
        },
      },
    };
    mocks.loadConfigReturn = cfg;
    mocks.listAgentIds.mockReturnValue(["main", "work"]);
    const context = makeContext();
    const adminClient = {
      ...operatorWriteCliClient(),
      connect: {
        ...operatorWriteCliClient().connect,
        scopes: ["operator.admin"],
      },
    };
    const bareAliasOnlyAdminClient = {
      ...adminClient,
      connect: {
        ...adminClient.connect,
        caps: [GATEWAY_CLIENT_CAPS.MODEL_RUN_BARE_ALIAS_ONLY],
      },
    };

    for (const [label, client, rawModel, expectedProvider, expectedModel] of [
      ["rpc-bare-alias-passthrough", adminClient, "quick", undefined, "quick"],
      ["rpc-bare-literal", adminClient, "demo", undefined, "demo"],
      ["cli-alias", bareAliasOnlyAdminClient, "quick", "vllm", "demo@home"],
      ["cli-alias-profile", bareAliasOnlyAdminClient, "quick@work", "vllm", "demo@work"],
    ] as const) {
      const sessionId = `model-run-${label}`;
      const sessionKey = `agent:work:explicit:${sessionId}`;
      mocks.loadSessionEntry.mockReturnValueOnce({
        cfg,
        storePath: getAgentTestStorePath(),
        entry: undefined,
        canonicalKey: sessionKey,
      });
      mocks.agentCommand.mockResolvedValueOnce({
        payloads: [{ text: "ok" }],
        meta: { durationMs: 10 },
      });
      await invokeAgent(
        {
          message: "hi",
          agentId: "work",
          sessionId,
          sessionKey,
          model: rawModel,
          modelRun: true,
          promptMode: "none",
          idempotencyKey: `alias-${label}`,
        },
        { reqId: `alias-${label}`, client, context },
      );
      expectRecordFields(await waitForAgentCommandCall(), {
        provider: expectedProvider,
        model: expectedModel,
        modelRun: true,
      });
      mocks.agentCommand.mockClear();
    }

    for (const rawModel of ["demo", "demo@home"] as const) {
      const sessionId = `model-run-reject-${rawModel}`;
      const sessionKey = `agent:work:explicit:${sessionId}`;
      const respond = await invokeAgent(
        {
          message: "hi",
          agentId: "work",
          sessionId,
          sessionKey,
          model: rawModel,
          modelRun: true,
          promptMode: "none",
          idempotencyKey: `reject-${rawModel}`,
        },
        { reqId: `reject-${rawModel}`, client: bareAliasOnlyAdminClient, context },
      );
      expect(respond).toHaveBeenCalledWith(
        false,
        undefined,
        expect.objectContaining({
          message: "Model overrides must use the form <provider/model>.",
        }),
      );
      expect(mocks.agentCommand).not.toHaveBeenCalled();
    }
  });
});
