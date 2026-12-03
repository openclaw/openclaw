/** Ensures caller cancellation composes with, but never replaces, node pairing ownership. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createOperationalRunInstanceRef } from "../../agents/admitted-run-context.js";
import { onAgentEvent, type AgentEventPayload } from "../../infra/agent-events.js";
import {
  claimAgentRunDelegatedAuthority,
  releaseAgentRunDelegatedAuthority,
} from "../../infra/agent-run-registry.js";
import { NODE_WORKER_SUPERVISOR_STATUS_COMMAND } from "../../infra/node-commands.js";
import type { AgentRuntimeIdentity } from "../agent-runtime-identity-token.js";
import type { isNodeCommandAllowed } from "../node-command-policy.js";
import type { sanitizeNodeInvokeParamsForForwarding } from "../node-invoke-sanitize.js";
import type { NodeInvokeParams } from "../node-invoke.types.js";
import type { NodeRegistry } from "../node-registry.js";
import { isNodeWakeLifecycleCurrent } from "../node-wake-state.js";
import { resetNodeWakeStateForTest } from "../node-wake-state.test-support.js";
import { nodeInvokeHandlers } from "./nodes.invoke.js";
import {
  createNodeInvokeTestHarness,
  expectNodeFailure as expectFailure,
  expectNodeReply,
} from "./nodes.invoke.test-support.js";
import type { GatewayNodeInvokeStream, GatewayRequestHandlerOptions } from "./shared-types.js";

const mocks = vi.hoisted(() => ({
  getNodeDesktopService: vi.fn<
    () =>
      | {
          takeControl(nodeId: string, key: string): void;
          assertComputerInputAllowed(nodeId: string): void;
        }
      | undefined
  >(() => undefined),
  captureNodePairingGeneration: vi.fn(async (nodeId: string) => ({
    nodeId,
    key: `generation:${nodeId}:1`,
  })),
  isNodePairingGenerationCurrent: vi.fn(async () => true),
  isNodeCommandAllowed: vi.fn<typeof isNodeCommandAllowed>(() => ({ ok: true })),
  resolveNodeCommandAllowlist: vi.fn(() => new Set<string>()),
  applyPluginNodeInvokePolicy: vi.fn(async () => undefined),
  sanitizeNodeInvokeParamsForForwarding: vi.fn<typeof sanitizeNodeInvokeParamsForForwarding>(
    async ({ rawParams }) => ({ ok: true, params: rawParams }),
  ),
}));

vi.mock("../desktop/node-source-context.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../desktop/node-source-context.js")>()),
  getNodeDesktopService: mocks.getNodeDesktopService,
}));

vi.mock("../../infra/device-pairing-node-state.js", () => ({
  captureNodePairingGeneration: mocks.captureNodePairingGeneration,
  isNodePairingGenerationCurrent: mocks.isNodePairingGenerationCurrent,
}));

vi.mock("../node-command-policy.js", () => ({
  DEFAULT_DANGEROUS_NODE_COMMANDS: [],
  isForegroundRestrictedPluginNodeCommand: () => false,
  isNodeCommandAllowed: mocks.isNodeCommandAllowed,
  resolveNodeCommandAllowlist: mocks.resolveNodeCommandAllowlist,
}));

vi.mock("../node-invoke-plugin-policy.js", () => ({
  applyPluginNodeInvokePolicy: mocks.applyPluginNodeInvokePolicy,
}));

vi.mock("../node-invoke-sanitize.js", () => ({
  sanitizeNodeInvokeParamsForForwarding: mocks.sanitizeNodeInvokeParamsForForwarding,
}));

const session = {
  nodeId: "paired-node",
  connId: "paired-node-connection",
  pairingGeneration: "generation:paired-node:1",
  commands: ["ollama.chat"],
  client: { invalidated: false },
};
const connect = {
  minProtocol: 3,
  maxProtocol: 3,
  client: { id: "gateway-client", version: "internal", platform: "node", mode: "backend" },
  role: "operator",
  scopes: ["operator.admin", "operator.write"],
} satisfies NonNullable<GatewayRequestHandlerOptions["client"]>["connect"];
function createStream(isRuntimeCurrent = () => true) {
  return { onProgress: vi.fn(), onDispatchReady: vi.fn(), isRuntimeCurrent };
}
function agentClient(
  bound: boolean,
  identity: Omit<AgentRuntimeIdentity, "kind" | "agentId">,
  connection = connect,
) {
  const agentRuntimeIdentity: AgentRuntimeIdentity = {
    kind: "agentRuntime",
    agentId: "main",
    ...identity,
  };
  return { connect: connection, internal: bound ? { agentRuntimeIdentity } : undefined };
}
function streamingInvoke(
  prefix: string,
  inspect?: (params: NodeInvokeParams) => void,
  payload = {},
) {
  return vi.fn(async (params: NodeInvokeParams) => {
    inspect?.(params);
    params.onDispatchReady?.(`${prefix}-invoke`);
    params.onProgress?.(`${prefix}-progress`);
    return { ok: true, payload };
  });
}
beforeEach(() => {
  resetNodeWakeStateForTest();
  vi.clearAllMocks();
  mocks.getNodeDesktopService.mockReturnValue(undefined);
});

afterEach(() => {
  resetNodeWakeStateForTest();
});

function startNodeInvoke(options: {
  invoke: NodeRegistry["invoke"];
  signal?: AbortSignal;
  command?: string;
  config?: Record<string, unknown>;
  commands?: string[];
  client?: GatewayRequestHandlerOptions["client"];
  requestParams?: Record<string, unknown>;
  validateAgentRuntimeApprovalAuthority?: () => boolean;
}) {
  const respond = vi.fn();
  const getSession = () => ({ ...session, commands: options.commands ?? session.commands });
  const invokeNode = createNodeInvokeTestHarness({
    nodeHandlers: nodeInvokeHandlers,
    getRuntimeConfig: () => options.config ?? {},
  });
  const invocation = invokeNode({
    respond,
    requestId: "paired-inference-request",
    requestParams: {
      nodeId: "paired-node",
      command: options.command ?? "ollama.chat",
      params: { model: "node-local:small", prompt: "answer locally" },
      timeoutMs: 10_000,
      idempotencyKey: "paired-inference-idempotency-key",
      ...options.requestParams,
    },
    client: options.client ?? null,
    nodeRegistry: {
      get: getSession,
      getForPairingGeneration: getSession,
      invoke: options.invoke,
    },
    validateAgentRuntimeApprovalAuthority: options.validateAgentRuntimeApprovalAuthority,
    signal: options.signal,
  });
  return { invocation, respond };
}

function createNodeInvokeStreamClient(
  stream: GatewayNodeInvokeStream,
  options?: { synthetic?: boolean; owner?: boolean },
): NonNullable<GatewayRequestHandlerOptions["client"]> {
  return {
    connect: { ...connect, scopes: ["operator.write"] },
    internal: {
      ...(options?.synthetic === false ? {} : { syntheticClient: true }),
      ...(options?.owner === false ? {} : { pluginRuntimeOwnerId: "duplex-fixture" }),
      nodeInvokeStream: stream,
    },
  };
}

describe("node.invoke caller cancellation", () => {
  it.each([true, false])(
    "projects native permissions only into the authenticated session (bound=%s)",
    async (bound) => {
      const nativeDetails = {
        capabilities: ["accessibility", "eventPosting", "screenRecording", "computerControl"],
        state: "denied",
      };
      const nodeError = {
        code: "PERMISSION_MISSING",
        message: "Native permissions missing",
        details: nativeDetails,
      };
      const invoke = vi.fn<NodeRegistry["invoke"]>(async () => ({ ok: false, error: nodeError }));
      const run = createOperationalRunInstanceRef("permission-run");
      const authority = claimAgentRunDelegatedAuthority(run);
      const events: AgentEventPayload[] = [];
      const stop = onAgentEvent((event) => events.push(event));
      try {
        const client = agentClient(
          bound,
          {
            sessionKey: "agent:main:permission",
            operationalRunInstance: run,
            delegatedAuthority: { ...authority, kind: "local" },
          },
          {
            ...connect,
            scopes: ["operator.admin"],
            client: { ...connect.client, version: "test" },
          },
        );
        const { invocation, respond } = startNodeInvoke({
          invoke,
          client,
          command: "computer.act",
          commands: ["computer.act"],
          requestParams: { sessionKey: "agent:other:spoofed" },
          validateAgentRuntimeApprovalAuthority: () => true,
        });
        await invocation;
        const permissionMissing = {
          nodeId: "paired-node",
          command: "computer.act",
          ...nativeDetails,
        };
        expectFailure(respond, {
          message: expect.stringContaining(
            "Accessibility, Event Posting, Screen Recording, Computer Control required on node paired-node",
          ),
          details: expect.objectContaining({
            nodeError,
            permissionMissing,
          }),
        });
        const error = respond.mock.calls[0]?.[2];
        expect(error.message).toContain("Do not retry until the user confirms");
        expect(error.message.includes("shown a Grant card")).toBe(bound);
        expect(events).toEqual(
          bound
            ? [
                expect.objectContaining({
                  runId: run.runId,
                  sessionKey: "agent:main:permission",
                  stream: "notice",
                  data: { phase: "warning", kind: "permission_missing", permissionMissing },
                }),
              ]
            : [],
        );
        expect(invoke).toHaveBeenCalledOnce();
      } finally {
        stop();
        releaseAgentRunDelegatedAuthority(authority);
      }
    },
  );

  it("carries trusted plugin duplex hooks through the canonical paired dispatch", async () => {
    let runtimeCurrent = true;
    const stream = {
      ...createStream(() => runtimeCurrent),
      idleTimeoutMs: 5_000,
    };
    const invoke = streamingInvoke(
      "paired-stream",
      (params) => {
        expect(
          params.signal &&
            isNodeWakeLifecycleCurrent("paired-node", params.signal, "generation:paired-node:1"),
        ).toBe(true);
      },
      { delivered: true },
    );

    const { invocation, respond } = startNodeInvoke({
      invoke,
      client: createNodeInvokeStreamClient(stream),
    });
    await invocation;

    expect(stream.onDispatchReady).toHaveBeenCalledWith("paired-stream-invoke");
    expect(stream.onProgress).toHaveBeenCalledWith("paired-stream-progress");
    expect(invoke).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedConnId: "paired-node-connection",
        expectedPairingGeneration: "generation:paired-node:1",
        idleTimeoutMs: 5_000,
      }),
    );
    expectNodeReply(
      respond,
      expect.objectContaining({ nodeId: "paired-node", command: "ollama.chat" }),
    );

    runtimeCurrent = false;
    expect(invoke.mock.calls[0]?.[0].isDispatchAuthorized?.()).toBe(false);
  });

  it.each([
    { name: "network client", synthetic: false },
    { name: "ownerless synthetic client", owner: false },
  ])("ignores duplex hooks on an untrusted $name", async (clientOptions) => {
    const stream = createStream(() => false);
    const invoke = streamingInvoke("untrusted-stream");

    const { invocation } = startNodeInvoke({
      invoke,
      client: createNodeInvokeStreamClient(stream, clientOptions),
    });
    await invocation;

    expect(stream.onDispatchReady).not.toHaveBeenCalled();
    expect(stream.onProgress).not.toHaveBeenCalled();
    expect(invoke.mock.calls[0]?.[0].isDispatchAuthorized?.()).toBe(true);
  });

  it.each(["system.run", NODE_WORKER_SUPERVISOR_STATUS_COMMAND])(
    "does not let trusted duplex hooks bypass the %s dispatch guard",
    async (command) => {
      const privateControl = command !== "system.run";
      const message = "system.run approval could not be verified";
      if (!privateControl) {
        mocks.sanitizeNodeInvokeParamsForForwarding.mockResolvedValueOnce({ ok: false, message });
      }
      const invoke = vi.fn();
      const stream = createStream();
      const { invocation, respond } = startNodeInvoke({
        invoke,
        command,
        commands: [command],
        config: privateControl
          ? { gateway: { nodes: { commands: { allow: [command] } } } }
          : undefined,
        client: createNodeInvokeStreamClient(stream),
      });

      await invocation;

      expect(invoke).not.toHaveBeenCalled();
      expect(stream.onDispatchReady).not.toHaveBeenCalled();
      expectFailure(respond, {
        message: privateControl ? expect.stringContaining("private") : message,
      });
    },
  );

  it("cancels paired-node work without breaking pairing lifecycle identity", async () => {
    const controller = new AbortController();
    const invoke = vi.fn<NodeRegistry["invoke"]>(
      (params) =>
        new Promise((resolve) => {
          params.signal?.addEventListener(
            "abort",
            () => resolve({ ok: false, error: { code: "ABORTED", message: "canceled" } }),
            { once: true },
          );
        }),
    );
    const { invocation, respond } = startNodeInvoke({ invoke, signal: controller.signal });
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledOnce());
    const invocationSignal = invoke.mock.calls[0]?.[0].signal as AbortSignal;

    expect(invocationSignal).toBeInstanceOf(AbortSignal);
    expect(invocationSignal.aborted).toBe(false);
    expect(invocationSignal).not.toBe(controller.signal);
    controller.abort(new Error("paired inference canceled"));

    await invocation;

    expect(invocationSignal.aborted).toBe(true);
    expectFailure(respond, {
      details: expect.objectContaining({
        nodeError: expect.objectContaining({ code: "ABORTED" }),
      }),
    });
  });
});

it.each([true, false])(
  "captures outer completion source only from a bound agent (bound=%s)",
  async (bound) => {
    const invoke = vi.fn<NodeRegistry["invoke"]>(async () => ({
      ok: true,
      payload: { exitCode: 0 },
    }));
    const operationalRunInstance = createOperationalRunInstanceRef("captured-source-run");
    const client = agentClient(bound, {
      sessionKey: "agent:main:main",
      operationalRunInstance,
      delegatedAuthority: {
        kind: "local",
        operationalRunInstance,
        lifecycleGeneration: "generation",
        claimId: "claim",
      },
    });
    const { invocation, respond } = startNodeInvoke({
      invoke,
      command: "system.run",
      commands: ["system.run"],
      client,
      validateAgentRuntimeApprovalAuthority: () => true,
      requestParams: {
        sessionKey: "agent:main:main",
        turnSourceChannel: "telegram",
        turnSourceTo: "-100123:topic:42",
        turnSourceAccountId: "work",
        turnSourceThreadId: "42",
      },
    });
    await invocation;
    expect(respond.mock.calls[0]?.[0]).toBe(true);
    expect(invoke).toHaveBeenCalledOnce();
    expect(invoke.mock.calls[0]?.[0]).toMatchObject({
      turnSource: bound
        ? { channel: "telegram", to: "-100123:topic:42", accountId: "work", threadId: "42" }
        : undefined,
    });
  },
);

describe("node.invoke desktop arbitration", () => {
  const executionId = "123e4567-e89b-42d3-a456-426614174000";
  it("handles the private takeover at the source owner without forwarding it to a provider", async () => {
    const takeControl = vi.fn();
    mocks.getNodeDesktopService.mockReturnValue({
      takeControl,
      assertComputerInputAllowed: vi.fn(),
    });
    const invoke = vi.fn<NodeRegistry["invoke"]>();
    const f = startNodeInvoke({
      invoke,
      command: "computer.act",
      commands: ["computer.act"],
      client: { connId: "operator-fixture", connect },
      requestParams: { params: { action: "__take_control", executionId } },
    });
    await f.invocation;
    expect(takeControl).toHaveBeenCalledWith(
      "paired-node",
      JSON.stringify(["operator-fixture", executionId, "paired-inference-idempotency-key"]),
    );
    expect(invoke).not.toHaveBeenCalled();
    expect(mocks.applyPluginNodeInvokePolicy).not.toHaveBeenCalled();
    expectNodeReply(f.respond, expect.objectContaining({ payload: { ok: true } }));
  });
  it.each(["left_click", "screenshot"])(
    "gates input but permits observation (%s)",
    async (action) => {
      const assertComputerInputAllowed = vi.fn(() => {
        throw new Error("Computer input paused");
      });
      mocks.getNodeDesktopService.mockReturnValue({
        takeControl: vi.fn(),
        assertComputerInputAllowed,
      });
      const invoke = vi.fn<NodeRegistry["invoke"]>(async () => ({
        ok: true,
        payload: { ok: true },
      }));
      const f = startNodeInvoke({
        invoke,
        command: "computer.act",
        commands: ["computer.act"],
        requestParams: { params: { action, executionId, x: 1, y: 2 } },
      });
      await f.invocation;
      if (action === "left_click") {
        expectFailure(f.respond, { message: expect.stringContaining("Computer input paused") });
        expect(invoke).not.toHaveBeenCalled();
      } else {
        expect(assertComputerInputAllowed).not.toHaveBeenCalled();
        expect(invoke).toHaveBeenCalledOnce();
      }
    },
  );
});
