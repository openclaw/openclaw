import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
  type TestContext,
} from "vitest";
import {
  awaitGateBeforeSettlement,
  createDeferred,
  withinTest,
} from "../../test/helpers/promise.js";
import { runQaGatewayTestFixture } from "../../test/helpers/qa-gateway-test-lifetime.js";
import {
  onApprovalDecision,
  type ApprovalDecisionEvent,
} from "../infra/approval-decision-events.js";
import type { ChannelApprovalKind } from "../infra/approval-types.js";
import * as pairing from "../infra/device-pairing-node-state.js";
import { resolveCanonicalPluginApprovalRequestAllowedDecisions } from "../infra/plugin-approval-canonical-decisions.js";
import {
  MAX_PLUGIN_APPROVAL_TIMEOUT_MS,
  type PluginApprovalRequestPayload,
} from "../infra/plugin-approvals.js";
import { resetPluginRuntimeStateForTest } from "../plugins/runtime.js";
import { createDeferredCore } from "../shared/deferred.js";
import {
  createTestApprovalFixture,
  createTestApprovalManager,
} from "./exec-approval-manager.test-support.js";
import {
  createApprovalRequestPolicy,
  createContext,
  createDemoPolicy,
  createNodeSession,
  createOperatorClient,
  createPolicyApprovalFixture,
  createRuntimeClient,
  DEMO_COMMAND,
  DEMO_PARAMS,
  DEMO_PLUGIN_ID,
  expectApprovalResolution,
  expectSinglePendingApproval,
  invokeDemoPolicy,
  nodeCommandsConfig,
  setDangerousDemoCommandRegistry,
} from "./node-invoke-plugin-policy.test-helpers.js";
import { NodeRegistry } from "./node-registry.js";
import { createTestNodeSocket, makeClient } from "./node-registry.test-helpers.js";
import { listPendingOperatorApprovals } from "./operator-approval-store.js";
import {
  createApprovalClient,
  createApprovalClientLookup,
} from "./server-methods/approval-request.test-support.js";
import { nodeInvokeHandlers } from "./server-methods/nodes.invoke.js";
import { invokeNodeRequest } from "./server-methods/nodes.invoke.test-support.js";
import { sharingPolicyClient } from "./session-sharing.test-utils.js";

function deliveryFixture(test: TestContext, delegated = false) {
  const fixture = createTestApprovalFixture<PluginApprovalRequestPayload>(test, {
    approvalKind: "plugin",
    ...(delegated ? { validateAgentRuntimeDelegatedAuthority: () => true } : {}),
  });
  setDangerousDemoCommandRegistry([createApprovalRequestPolicy()]);
  const { context } = createContext({
    pluginApprovalManager: fixture.manager,
    getApprovalClientConnIds: vi.fn(() => new Set<string>()),
    hasExecApprovalClients: vi.fn(() => false),
  });
  const delivered = createDeferredCore();
  const handleRequested = vi.fn<
    NonNullable<NonNullable<typeof context.pluginApprovalIosPushDelivery>["handleRequested"]>
  >(async () => {
    delivered.resolve();
    return true;
  });
  return {
    ...fixture,
    context,
    handleRequested,
    async request(start = () => invokeDemoPolicy(context, createOperatorClient())) {
      const result = await expectSinglePendingApproval(fixture.manager, context, () =>
        fixture.track(start()),
      );
      await awaitGateBeforeSettlement(
        delivered.promise,
        result.pending,
        "Approval request ended before delivery",
      );
      return result;
    },
  };
}

const hasApprovalTurnSourceRouteMock = vi.hoisted(() =>
  vi.fn(
    (params: { turnSourceChannel?: string | null; approvalKind?: ChannelApprovalKind }) =>
      params.approvalKind === "plugin" && params.turnSourceChannel === "tui",
  ),
);

vi.mock("../infra/approval-turn-source.js", () => ({
  hasApprovalTurnSourceRoute: hasApprovalTurnSourceRouteMock,
}));

describe("applyPluginNodeInvokePolicy", () => {
  let authorityScenario: Promise<void> | undefined;
  beforeEach(() => {
    resetPluginRuntimeStateForTest();
    hasApprovalTurnSourceRouteMock.mockClear();
  });

  afterEach(async () => {
    await Promise.allSettled(authorityScenario ? [authorityScenario] : []);
    authorityScenario = undefined;
    resetPluginRuntimeStateForTest();
  });

  it("dispatches an approved personal phone command through its installed policy for its owner", async () => {
    const nodeId = "personal-phone";
    const connId = "personal-phone-connection";
    const owner = "phone-owner";
    const command = "device.status";
    const { context } = createContext({ getRuntimeConfig: () => ({}) });
    const registry = new NodeRegistry({ getConfig: context.getRuntimeConfig });
    const socket = createTestNodeSocket();
    const phone = makeClient(connId, nodeId, [], {
      socket: socket as unknown as Parameters<NodeRegistry["register"]>[0]["socket"],
      platform: "ios",
      caps: ["device"],
      commands: [command],
    });
    phone.internal = { personalNodeOwnerProfileId: owner };
    const capture = vi.spyOn(pairing, "captureNodePairingGeneration").mockResolvedValue({
      nodeId,
      key: "paired",
      personalOwnerProfileId: owner,
    });
    const current = vi.spyOn(pairing, "isNodePairingGenerationCurrent").mockResolvedValue(true);
    try {
      const handle = vi.fn<Parameters<typeof createDemoPolicy>[0]>((ctx) => ctx.invokeNode());
      const policy = createDemoPolicy(handle);
      policy.policy.commands = [command];
      setDangerousDemoCommandRegistry([policy]);
      registry.register(phone, { pairingIdentity: "identity", pairingGeneration: "paired" });
      socket.send.mockImplementation((raw: string) => {
        const frame = JSON.parse(raw);
        if (frame.event === "node.invoke.request") {
          queueMicrotask(() =>
            registry.handleInvokeResult({
              nodeId,
              connId,
              id: frame.payload.id,
              ok: true,
              payloadJSON: '{"ready":true}',
            }),
          );
        }
      });
      const respond = await invokeNodeRequest(
        nodeInvokeHandlers["node.invoke"]!,
        {
          ...context,
          nodeRegistry: registry,
        },
        sharingPolicyClient({ user: owner }),
        "node.invoke",
        {
          nodeId,
          command,
          params: {},
          timeoutMs: 2000,
          idempotencyKey: "phone-status",
        },
      );
      expect(handle).toHaveBeenCalledOnce();
      expect(respond.mock.calls).toMatchObject([
        [true, { ok: true, nodeId, command, payloadJSON: '{"ready":true}' }, undefined],
      ]);
      await expect(registry.invoke({ nodeId, command })).resolves.toMatchObject({
        ok: false,
        error: { code: "FORBIDDEN" },
      });
    } finally {
      current.mockRestore();
      capture.mockRestore();
      registry.unregister(connId);
    }
  });

  it("uses only the admitted runtime to link a node approval to the call", async (testContext) => {
    const fixture = createPolicyApprovalFixture(
      testContext,
      {
        validateAgentRuntimeDelegatedAuthority: () => true,
      },
      { validateAgentRuntimeApprovalAuthority: () => true },
    );
    await fixture.run(async () => {
      const auditEvents: ApprovalDecisionEvent[] = [];
      testContext.onTestFinished(onApprovalDecision((event) => auditEvents.push(event)));
      const handle = vi.fn<Parameters<typeof createDemoPolicy>[0]>(async (ctx) => {
        const approval = await ctx.approvals?.request({
          title: "Inspect document",
          description: "Request access",
          toolCallId: "plugin-correlation",
        });
        return { ok: true, payload: { approval, toolCallId: ctx.toolCallId, runId: ctx.runId } };
      });
      setDangerousDemoCommandRegistry([createDemoPolicy(handle)]);
      const client = createRuntimeClient("run-bound");
      client.internal!.agentRuntimeIdentity!.nodeInvokeToolCallId = "call-bound";
      const { record, pending } = await fixture.request(client, {
        idempotencyKey: "forged:call-id",
        params: { toolCallId: "forged", runId: "run-forged" },
      });
      expect(record.request.toolCallId).toBe("plugin-correlation");
      expect(
        await fixture.manager.resolve(record.id, "deny", "fake display name", {
          operatorReview: { reviewerId: "reviewer-7" },
        }),
      ).toBe(true);
      await expect(pending).resolves.toMatchObject({
        ok: true,
        payload: {
          toolCallId: "call-bound",
          runId: "run-bound",
          approval: { id: record.id, decision: "deny", reviewerId: "reviewer-7" },
        },
      });
      const anonymous = await fixture.request(createOperatorClient(), {
        idempotencyKey: "run-forged:call-forged",
        params: { toolCallId: "forged" },
      });
      expect(await fixture.manager.resolve(anonymous.record.id, "deny", "fake display name")).toBe(
        true,
      );
      const second = await anonymous.pending;
      expect(second).toMatchObject({
        ok: true,
        payload: { toolCallId: undefined, runId: undefined },
      });
      expect(second).not.toHaveProperty("payload.approval.reviewerId");
      expect(auditEvents).toEqual([
        expect.objectContaining({
          stream: "approval_audit",
          runId: "run-bound",
          data: expect.objectContaining({
            kind: "plugin",
            approvalId: record.id,
            pluginId: DEMO_PLUGIN_ID,
            toolCallId: "call-bound",
            decision: "deny",
            reviewerId: "reviewer-7",
          }),
        }),
      ]);
    });
  });

  it("preserves one approval and session identity through streaming readiness recovery", async (testContext) => {
    const nodeSession = createNodeSession({ pairingGeneration: "paired-generation-1" });
    const fixture = createPolicyApprovalFixture(testContext, {}, { nodeSession });
    const { manager, invoke } = fixture;
    await fixture.run(async () => {
      const handle = vi.fn<Parameters<typeof createDemoPolicy>[0]>(async (policyContext) => {
        expect(policyContext.client?.scopes).toEqual(["operator.approvals"]);
        const approval = await policyContext.approvals?.request({
          title: "Open fixture duplex",
          description: "Approve the declared node command",
        });
        if (approval?.decision !== "allow-once") {
          return { ok: false, code: "APPROVAL_DENIED", message: "node command was not approved" };
        }
        return await policyContext.invokeNode();
      });
      setDangerousDemoCommandRegistry([createDemoPolicy(handle)]);
      let runtimeCurrent = true;
      const stream = {
        onProgress: vi.fn(),
        onDispatchReady: vi.fn(),
        idleTimeoutMs: 5_000,
        isRuntimeCurrent: () => runtimeCurrent,
      };
      invoke.mockImplementationOnce(async (params) => {
        params?.onDispatchReady?.("rejected-duplex-invoke");
        return {
          ok: false,
          error: { code: "NODE_NOT_READY", message: "Node lifecycle transition in progress" },
        };
      });
      invoke.mockImplementationOnce(async (params) => {
        params?.onDispatchReady?.("approved-duplex-invoke");
        params?.onProgress?.("approved-duplex-progress");
        return { ok: true, payload: { approved: true }, payloadJSON: null, error: null };
      });
      const { record: approval, pending: resultPromise } = await fixture.request(
        {
          ...createOperatorClient(),
          internal: {
            syntheticClient: true,
            pluginRuntimeOwnerId: DEMO_PLUGIN_ID,
            nodeInvokeApprovalSessionKey: "agent:main:paired",
            nodeInvokeStream: stream,
          },
        },
        { nodeSession, sessionKey: "agent:main:paired", nodeInvokeStream: stream },
      );
      expect(approval.request.sessionKey).toBe("agent:main:paired");
      expect(invoke).not.toHaveBeenCalled();
      expect(await manager.resolve(approval.id, "allow-once")).toBe(true);

      await expect(resultPromise).resolves.toMatchObject({ ok: true });
      expect(stream.onDispatchReady.mock.calls).toEqual([
        ["rejected-duplex-invoke"],
        ["approved-duplex-invoke"],
      ]);
      expect(stream.onProgress.mock.calls).toEqual([["approved-duplex-progress"]]);
      expect(invoke).toHaveBeenCalledTimes(2);
      expect(handle).toHaveBeenCalledOnce();
      expect(await manager.listPendingRecords()).toHaveLength(0);
      expect((await manager.getSnapshot(approval.id))?.consumedDecision).toBe("allow-once");
      expect(invoke).toHaveBeenCalledWith(
        expect.objectContaining({
          expectedConnId: "conn-1",
          expectedPairingGeneration: "paired-generation-1",
          sessionKey: "agent:main:paired",
          idleTimeoutMs: 5_000,
        }),
      );

      runtimeCurrent = false;
      expect(invoke.mock.calls[0]?.[0]?.isDispatchAuthorized?.()).toBe(false);
    });
  });

  it("does not trust a plugin-owned invocation session without host attestation", async (testContext) => {
    const fixture = createPolicyApprovalFixture(testContext);
    const { manager } = fixture;
    await fixture.run(async () => {
      setDangerousDemoCommandRegistry([createApprovalRequestPolicy()]);
      const { record: approval, pending: resultPromise } = await fixture.request(
        {
          ...createOperatorClient(),
          internal: {
            syntheticClient: true,
            pluginRuntimeOwnerId: DEMO_PLUGIN_ID,
          },
        },
        {
          sessionKey: "agent:main:plugin-asserted",
        },
      );
      expect(approval.request.sessionKey).toBeNull();
      expect(await manager.resolve(approval.id, "deny")).toBe(true);
      await expect(resultPromise).resolves.toMatchObject({ ok: true });
    });
  });

  it("fails closed when argument risk classification throws or returns invalid metadata", async () => {
    for (const classifyRisk of [
      () => {
        throw new Error("hostile argument text");
      },
      () => ({ level: "high" as const, family: "contains spaces" }),
    ]) {
      const policy = createDemoPolicy((ctx) => ctx.invokeNode());
      policy.policy.classifyRisk = classifyRisk;
      setDangerousDemoCommandRegistry([policy]);
      const { context, invoke } = createContext();

      await expect(invokeDemoPolicy(context)).resolves.toEqual({
        ok: false,
        code: "PLUGIN_POLICY_RISK_CLASSIFICATION_FAILED",
        message: `node.invoke ${DEMO_COMMAND} arguments could not be classified by plugin ${DEMO_PLUGIN_ID}`,
        details: { nodeCommandDispatched: false },
      });
      expect(invoke).not.toHaveBeenCalled();
      resetPluginRuntimeStateForTest();
    }
  });

  it.each([
    { overrideTimeoutMs: 0, expectedTimeoutMs: 250, expectedDeadlineAtMs: 1_250 },
    { overrideTimeoutMs: 80, expectedTimeoutMs: 80, expectedDeadlineAtMs: 1_080 },
  ])(
    "bounds plugin timeout override $overrideTimeoutMs by the original or earlier deadline",
    async ({ overrideTimeoutMs, expectedTimeoutMs, expectedDeadlineAtMs }) => {
      const clock = vi.spyOn(performance, "now").mockReturnValue(1_000);
      setDangerousDemoCommandRegistry([
        createDemoPolicy((ctx) => ctx.invokeNode({ timeoutMs: overrideTimeoutMs })),
      ]);
      const { context, invoke } = createContext();
      const controller = new AbortController();

      try {
        const result = await invokeDemoPolicy(context, null, {
          timeoutMs: 1_000,
          deadlineAtMs: 1_250,
          signal: controller.signal,
          resolveRemainingTimeoutMs: () => 250,
        });

        expect(result).toMatchObject({ ok: true });
        const request = invoke.mock.calls[0]?.[0];
        expect(request?.signal).toBe(controller.signal);
        expect(request?.timeoutMs).toBe(expectedTimeoutMs);
        expect(request?.deadlineAtMs).toBe(expectedDeadlineAtMs);
      } finally {
        clock.mockRestore();
      }
    },
  );

  it("marks plugin-owned work dispatched only after the node transport accepts it", async () => {
    setDangerousDemoCommandRegistry([
      createDemoPolicy((ctx) => {
        expect(ctx.node?.caps).toEqual(["demo.allowed"]);
        return ctx.invokeNode();
      }),
    ]);
    const nodeSession = createNodeSession({
      declaredCaps: ["demo.allowed", "demo.unapproved"],
      caps: ["demo.allowed"],
    });
    const { context, invoke } = createContext({ nodeSession });
    const dispatchOrder: string[] = [];
    invoke.mockImplementationOnce(async (params) => {
      dispatchOrder.push("node transport");
      params?.onDispatchReady?.("invoke-1");
      return { ok: true, payload: { ok: true, value: 1 }, payloadJSON: null, error: null };
    });

    const result = await invokeDemoPolicy(context, null, {
      nodeSession,
      onNodeCommandDispatched: () => dispatchOrder.push("dispatched"),
    });

    expect(result).toStrictEqual({ ok: true, payload: { ok: true, value: 1 }, payloadJSON: null });
    expect(dispatchOrder).toStrictEqual(["node transport", "dispatched"]);
    expect(invoke.mock.calls[0]?.[0]?.isDispatchAuthorized?.()).toBe(true);
    context.getRuntimeConfig = () => nodeCommandsConfig({ deny: [DEMO_COMMAND] });
    expect(invoke.mock.calls[0]?.[0]?.isDispatchAuthorized?.()).toBe(false);
  });

  it.each([
    { code: "TIMEOUT", options: { timeoutMs: 1_000, resolveRemainingTimeoutMs: () => 0 } },
    { code: "PAIRING_CHANGED", options: { isInvocationCurrent: async () => false } },
  ])("rejects plugin dispatch with $code before transport", async ({ code, options }) => {
    setDangerousDemoCommandRegistry([createDemoPolicy((ctx) => ctx.invokeNode())]);
    const { context, invoke } = createContext();
    expect(await invokeDemoPolicy(context, null, options)).toMatchObject({
      ok: false,
      code,
      details: { nodeCommandDispatched: false, policyDenied: false },
    });
    expect(invoke).not.toHaveBeenCalled();
  });

  it("rejects plugin dispatch when bridged approval authority closes during pairing recheck", (testContext) => {
    let active = true;
    const entered = createDeferred();
    const pairingCheck = createDeferred();
    let operation: Promise<unknown> | undefined;
    authorityScenario = runQaGatewayTestFixture(
      testContext,
      async () => {
        setDangerousDemoCommandRegistry([createDemoPolicy((ctx) => ctx.invokeNode())]);
        const { context, invoke } = createContext();
        const client = createOperatorClient();
        operation = invokeDemoPolicy(context, client, {
          isInvocationCurrent: async () => {
            entered.resolve();
            await pairingCheck.promise;
            return true;
          },
          isApprovalAuthorityActive: () => active,
        });
        await withinTest(
          awaitGateBeforeSettlement(
            entered.promise,
            operation,
            "Plugin invocation ended before pairing recheck",
          ),
          testContext.signal,
        );
        active = false;
        pairingCheck.resolve();
        await withinTest(
          expect(operation).resolves.toMatchObject({
            ok: false,
            code: "APPROVAL_AUTHORITY_CLOSED",
            details: { nodeCommandDispatched: false },
          }),
          testContext.signal,
        );
        expect(invoke).not.toHaveBeenCalled();
      },
      () => {
        active = false;
        pairingCheck.resolve();
      },
      () => Promise.allSettled(operation ? [operation] : []),
    );
    return authorityScenario;
  });

  it.each([false, true])(
    "reports actual dispatch state for a failed policy (dispatched=%s)",
    async (dispatched) => {
      setDangerousDemoCommandRegistry([
        createDemoPolicy(async (ctx) => {
          if (dispatched) {
            await ctx.invokeNode();
          }
          return {
            ok: false,
            code: "POLICY_DENIED",
            message: "policy denied",
            ...(!dispatched && { details: { nodeCommandDispatched: true, source: "policy" } }),
          };
        }),
      ]);
      const { context, invoke } = createContext();

      const result = await invokeDemoPolicy(context);

      expect(result).toMatchObject({
        ok: false,
        details: { nodeCommandDispatched: dispatched, ...(!dispatched && { source: "policy" }) },
      });
      expect(result).toHaveProperty("details.policyDenied", !dispatched);
      expect(invoke).toHaveBeenCalledTimes(dispatched ? 1 : 0);
    },
  );

  it.each([
    { name: "dispatched the command", dispatched: true, unavailable: false },
    { name: "was unavailable", dispatched: false, unavailable: true },
  ])("does not let a policy that $name mark itself as a denial", async (scenario) => {
    setDangerousDemoCommandRegistry([
      createDemoPolicy(async (ctx) => {
        if (scenario.dispatched) {
          await ctx.invokeNode();
        }
        return {
          ok: false,
          message: "policy failed",
          details: { policyDenied: true },
          ...(scenario.unavailable && { unavailable: true }),
        };
      }),
    ]);

    const result = await invokeDemoPolicy(createContext().context);

    expect(result).toHaveProperty("details.policyDenied", false);
  });

  it("routes approvals for a synthetic requester", async (testContext) => {
    const visibleConnIds = new Set(["conn-owner-approval", "conn-requester"]);
    const getApprovalClientConnIds = createApprovalClientLookup([
      createOperatorClient(),
      createOperatorClient("conn-owner-approval"),
      createApprovalClient({
        connId: "conn-other-approval",
        clientId: "client-other",
        deviceId: "device-other",
      }),
    ]);
    setDangerousDemoCommandRegistry([createApprovalRequestPolicy()]);
    const fixture = createPolicyApprovalFixture(testContext, {}, { getApprovalClientConnIds });
    const { context, manager } = fixture;
    await fixture.run(async () => {
      const requester = createOperatorClient();
      requester.internal = { syntheticClient: true };
      const { record, pending: resultPromise } = await fixture.request(requester);
      expect(record.requestedByConnId).toBe("conn-requester");
      expect(record.requestedByDeviceId).toBe("device-owner");
      expect(record.requestedByClientId).toBe("client-owner");
      expect(context.broadcast).not.toHaveBeenCalled();
      expect(context.broadcastToConnIds).toHaveBeenCalledWith(
        "plugin.approval.requested",
        expect.objectContaining({ id: record.id }),
        visibleConnIds,
        { dropIfSlow: true },
      );

      await expectApprovalResolution(resultPromise, manager, record);
    });
  });

  it.for([
    {
      name: "sanitizes reviewer-spoofing characters like the RPC ingress",
      input: {
        title: "Deploy‮yolped",
        description: "safe​text",
        toolName: "tool‮run",
        agentId: "agent​x",
      },
      expected: {
        title: "Deploy\\u{202E}yolped",
        description: "safe\\u{200B}text",
        toolName: "tool\\u{202E}run",
        agentId: "agent\\u{200B}x",
      },
    },
    {
      name: "shortens long payload fields in the middle on UTF-16 boundaries",
      input: {
        title: `${"a".repeat(30)}🚀${"c".repeat(53)}`,
        description: `${"b".repeat(511)}🚀tail`,
      },
      expected: {
        title: `${"a".repeat(30)}…[25 chars hidden]…${"c".repeat(30)}`,
        description: `${"b".repeat(246)}…[25 chars hidden]…${"b".repeat(240)}🚀tail`,
      },
    },
    {
      name: "keeps the file name of a long padded path visible",
      input: { title: `Write file: /home/u/${"./".repeat(130)}notes/report.txt` },
      expected: {
        title: "Write file: /home/u/./././././…[236 chars hidden]…./././././././notes/report.txt",
      },
    },
  ])("$name", async ({ input, expected }, testContext) => {
    const fixture = createPolicyApprovalFixture(testContext);
    const { manager } = fixture;
    await fixture.run(async () => {
      setDangerousDemoCommandRegistry([createApprovalRequestPolicy(input)]);
      const { record, pending: resultPromise } = await fixture.request();
      expect(record.request).toMatchObject(expected);

      await expectApprovalResolution(resultPromise, manager, record);
    });
  });

  it("limits explicitly one-shot node-policy approvals to allow-once or deny", async (testContext) => {
    const fixture = createPolicyApprovalFixture(testContext, {
      resolveAllowedDecisions: resolveCanonicalPluginApprovalRequestAllowedDecisions,
    });
    const { manager } = fixture;
    await fixture.run(async () => {
      setDangerousDemoCommandRegistry([
        createApprovalRequestPolicy({ allowedDecisions: ["allow-once"] }),
      ]);
      const { record, pending: resultPromise } = await fixture.request();
      expect(record.request.allowedDecisions).toEqual(["allow-once", "deny"]);
      expect(await manager.resolve(record.id, "allow-always")).toBe(false);
      expect(await manager.listPendingRecords()).toHaveLength(1);

      await expectApprovalResolution(resultPromise, manager, record);
    });
  });

  it("forwards plugin policy approvals to the originating turn source", async (testContext) => {
    const fixture = deliveryFixture(testContext, true);
    const { manager, context, handleRequested } = fixture;
    await fixture.run(async () => {
      context.forwardPluginApprovalRequest = handleRequested;
      context.validateAgentRuntimeApprovalAuthority = () => true;
      const { record, pending: resultPromise } = await fixture.request(() =>
        invokeDemoPolicy(
          context,
          createRuntimeClient("run-node-policy", "agent:main:telegram:direct:alice", {
            lifecycleGeneration: "test-generation",
            claimId: "test-claim",
          }),
          {
            sessionKey: "agent:main:spoofed",
            turnSource: { channel: "tui", to: "terminal", accountId: "default", threadId: 7 },
          },
        ),
      );
      const expectedRoute = {
        turnSourceChannel: "tui",
        turnSourceTo: "terminal",
        turnSourceAccountId: "default",
        turnSourceThreadId: 7,
      };
      expect(record.request).toMatchObject(expectedRoute);
      expect(context.broadcast).not.toHaveBeenCalled();
      expect(context.broadcastToConnIds).toHaveBeenCalledWith(
        "plugin.approval.requested",
        expect.objectContaining({ id: record.id }),
        new Set<string>(),
        { dropIfSlow: true },
      );
      expect(handleRequested).toHaveBeenCalledWith(
        expect.objectContaining({
          id: record.id,
          request: expect.objectContaining({
            ...expectedRoute,
            agentId: "main",
            sessionKey: "agent:main:telegram:direct:alice",
          }),
        }),
      );

      await expectApprovalResolution(resultPromise, manager, record);
    });
  });

  it("sends an iOS cleanup wake through the current delivery owner", async (testContext) => {
    const fixture = deliveryFixture(testContext);
    const { manager, context, handleRequested } = fixture;
    await fixture.run(async () => {
      const handleExpired = vi.fn(async () => {});
      context.pluginApprovalIosPushDelivery = { handleRequested, handleExpired };
      const { record, pending: resultPromise } = await fixture.request();
      const replacementExpired = vi.fn(async () => {});
      context.pluginApprovalIosPushDelivery = { handleExpired: replacementExpired };
      await manager.expire(record.id, "timeout");

      await expect(resultPromise).resolves.toStrictEqual({
        ok: true,
        payload: { id: record.id, decision: null },
      });
      expect(handleExpired).not.toHaveBeenCalled();
      expect(replacementExpired).toHaveBeenCalledWith(expect.objectContaining({ id: record.id }));
      expect(replacementExpired.mock.contexts).toEqual([context.pluginApprovalIosPushDelivery]);
    });
  });

  it("ignores approval routes from unsigned node.invoke clients", async (testContext) => {
    const manager = createTestApprovalManager<PluginApprovalRequestPayload>(testContext, {
      approvalKind: "plugin",
    });
    const forwardPluginApprovalRequest = vi.fn(async () => false);
    setDangerousDemoCommandRegistry([createApprovalRequestPolicy()]);
    const { context } = createContext({
      pluginApprovalManager: manager,
      getApprovalClientConnIds: vi.fn(() => new Set<string>()),
      hasExecApprovalClients: vi.fn(() => false),
      forwardPluginApprovalRequest,
    });

    const result = await invokeDemoPolicy(context, createOperatorClient(), {
      sessionKey: "agent:main:spoofed",
      turnSource: {
        channel: "telegram",
        to: "chat:other",
        accountId: "work",
        threadId: 9,
      },
    });

    expect(result).toMatchObject({ ok: true, payload: { decision: null } });
    expect(forwardPluginApprovalRequest).toHaveBeenCalledWith(
      expect.objectContaining({
        request: expect.objectContaining({
          agentId: null,
          sessionKey: null,
          turnSourceChannel: null,
          turnSourceTo: null,
          turnSourceAccountId: null,
          turnSourceThreadId: null,
        }),
      }),
    );
  });

  it("caps plugin policy approval timeouts through the shared approval policy", async (testContext) => {
    const fixture = createPolicyApprovalFixture(testContext);
    const { manager } = fixture;
    await fixture.run(async () => {
      setDangerousDemoCommandRegistry([
        createApprovalRequestPolicy({ timeoutMs: Number.MAX_SAFE_INTEGER }),
      ]);
      const { record, pending: resultPromise } = await fixture.request();
      expect(record.expiresAtMs - record.createdAtMs).toBe(MAX_PLUGIN_APPROVAL_TIMEOUT_MS);

      await expectApprovalResolution(resultPromise, manager, record);
    });
  });

  it.for(["before the prompt", "while awaiting the decision"])(
    "finishes the approval when the upload gate closes %s",
    async (stage, testContext) => {
      const fixture = createPolicyApprovalFixture(testContext);
      let uploadAllowed = stage !== "before the prompt";
      await fixture.run(async () => {
        setDangerousDemoCommandRegistry([createApprovalRequestPolicy()]);
        const { record, pending } = await fixture.request(createOperatorClient(), {
          isApprovalAuthorityActive: () => uploadAllowed,
        });
        uploadAllowed = false;

        await expectApprovalResolution(pending, fixture.manager, record);
        expect(fixture.invoke).not.toHaveBeenCalled();
      });
    },
  );

  it("fails closed when the allow-once claim cannot be consumed", async (testContext) => {
    const fixture = createPolicyApprovalFixture(testContext);
    const { manager } = fixture;
    await fixture.run(async () => {
      vi.spyOn(manager, "consumeAllowOnce").mockResolvedValue(false);
      setDangerousDemoCommandRegistry([createApprovalRequestPolicy()]);
      const { record, pending: resultPromise } = await fixture.request();
      expect(await manager.resolve(record.id, "allow-once")).toBe(true);

      await expect(resultPromise).resolves.toStrictEqual({
        ok: true,
        payload: { id: record.id, decision: null },
      });
    });
  });

  it("fails closed before routing an unrenderable persistent policy approval", async (test) => {
    const { manager, databaseOptions } = createTestApprovalFixture<PluginApprovalRequestPayload>(
      test,
      {
        approvalKind: "plugin",
        resolveAllowedDecisions: resolveCanonicalPluginApprovalRequestAllowedDecisions,
      },
    );
    setDangerousDemoCommandRegistry([
      createApprovalRequestPolicy({ title: " \t ", description: "Needs approval" }),
    ]);
    const { context, invoke } = createContext({
      pluginApprovalManager: manager,
      getApprovalClientConnIds: createApprovalClientLookup([
        createOperatorClient("conn-owner-approval"),
      ]),
    });

    await expect(invokeDemoPolicy(context, createOperatorClient())).rejects.toThrow(
      "approval cannot be persisted without a valid reviewer presentation",
    );
    expect(await manager.listPendingRecords()).toEqual([]);
    expect(await listPendingOperatorApprovals({ databaseOptions })).toEqual([]);
    expect(context.broadcast).not.toHaveBeenCalled();
    expect(context.broadcastToConnIds).not.toHaveBeenCalled();
    expect(invoke).not.toHaveBeenCalled();
  });
});

it.each([true, false])(
  "plugin dispatch snapshots only bound turn source (bound=%s)",
  async (bound) => {
    onTestFinished(() => resetPluginRuntimeStateForTest());
    const originalSource = {
      channel: "telegram",
      to: "-100123:topic:42",
      accountId: "work",
      threadId: "42",
    };
    const source = { ...originalSource };
    setDangerousDemoCommandRegistry([
      createDemoPolicy(async (ctx) => {
        source.to = "mutated-owner";
        return ctx.invokeNode({
          params: { ...DEMO_PARAMS, turnSourceTo: "payload-selected-owner" },
        });
      }),
    ]);
    const { context, invoke } = createContext({
      validateAgentRuntimeApprovalAuthority: () => true,
    });
    const client = bound
      ? createRuntimeClient("source-policy-run", "agent:main:main")
      : createOperatorClient();
    const result = await invokeDemoPolicy(context, client, {
      turnSource: source,
    });
    expect(result?.ok).toBe(true);
    expect(invoke).toHaveBeenCalledOnce();
    if (bound) {
      expect(invoke.mock.calls[0]?.[0]?.turnSource).toEqual(originalSource);
    } else {
      expect(invoke.mock.calls[0]?.[0]?.turnSource).toBeUndefined();
    }
    resetPluginRuntimeStateForTest();
  },
);
