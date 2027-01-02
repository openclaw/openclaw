import { EventEmitter } from "node:events";
import { afterEach, assert, describe, expect, it, vi } from "vitest";
import { WebSocket } from "ws";
import {
  GATEWAY_CLIENT_IDS,
  GATEWAY_CLIENT_MODES,
} from "../../../../packages/gateway-protocol/src/client-info.js";
import { gatewayOperatorAccessError } from "../../../../packages/gateway-protocol/src/connect-error-details.js";
import { WorkerTaskError } from "../../../infra/worker-task-pool.js";
import { createEmptyPluginRegistry } from "../../../plugins/registry-empty.js";
import {
  captureActivePluginRegistrySnapshot,
  rollbackStagedPluginRegistry,
  stageActivePluginRegistry,
} from "../../../plugins/runtime.js";
import { createPluginRecord } from "../../../plugins/status.test-helpers.js";
import { getAsyncWorkSignal, trackAsyncWork } from "../../../shared/async-work-scope.js";
import { createDeferredCore } from "../../../shared/deferred.js";
import { invalidateGatewayDeviceRevocation } from "../../device-revocation.js";
import { errorShapeFromError } from "../../error-shape.js";
import { NodeRegistry } from "../../node-registry.js";
import {
  GatewayOperatorAccessDeniedError,
  GatewayOperatorAccessUnavailableError,
  resolvePreparedGatewayOperatorAccessAuthority,
} from "../../operator-access-policy.js";
import { handleGatewayRequest as dispatchGatewayRequest } from "../../server-methods.js";
import { createLazyCoreHandlers } from "../../server-methods/lazy-core-handlers.js";
import type { GatewayRequestOptions } from "../../server-methods/types.js";
import { withUsageRequestBudget } from "../../server-methods/usage-session-loading.js";
import { dispatchProfile } from "../client-fixtures.test-support.js";
import type { GatewayWsClient } from "../ws-types.js";
import { createRequestGate } from "./authenticated-request-dispatch.fixtures.test-support.js";
import {
  createDispatchTestHarness,
  createOperatorWsClient,
  requestFrame,
} from "./authenticated-request-dispatch.test-support.js";

const handleGatewayRequest = vi.hoisted(() => vi.fn());

vi.mock("./authenticated-request-dispatch.server-methods.runtime.js", () => ({
  handleGatewayRequest,
}));

const activeRegistries = new Set<NodeRegistry>();
const controlUi = { id: GATEWAY_CLIENT_IDS.CONTROL_UI, mode: GATEWAY_CLIENT_MODES.UI };
const cli = { id: GATEWAY_CLIENT_IDS.CLI, mode: GATEWAY_CLIENT_MODES.CLI };
const nodeParams = { nodeId: "paired-node", command: "ollama.chat" };

afterEach(() => {
  for (const registry of activeRegistries) {
    registry.unregister("paired-node-connection");
  }
  activeRegistries.clear();
  handleGatewayRequest.mockReset();
});

function createPairedNode(withError = false) {
  const frames: string[] = [];
  let frameArrived = createDeferredCore();
  const waitForFrameCount = async (count: number) => {
    while (frames.length < count) {
      await frameArrived.promise;
    }
  };
  const registry = new NodeRegistry();
  activeRegistries.add(registry);
  registry.register(
    {
      connId: "paired-node-connection",
      socket: {
        readyState: WebSocket.OPEN,
        send(frame: string | Buffer) {
          frames.push(frame.toString());
          frameArrived.resolve();
          frameArrived = createDeferredCore();
        },
      },
      connect: {
        client: { id: GATEWAY_CLIENT_IDS.NODE_HOST, mode: "node" },
        device: { id: "paired-node" },
        caps: ["local-inference"],
        commands: ["ollama.chat"],
      },
    } as GatewayWsClient,
    { pairingIdentity: "paired-node-identity" },
  );
  handleGatewayRequest.mockImplementation(async (options: GatewayRequestOptions) => {
    const result = await registry.invoke({
      ...nodeParams,
      timeoutMs: 10_000,
      signal: options.signal,
    });
    options.respond(
      result.ok,
      result.payload,
      withError && result.error
        ? {
            code: result.error.code ?? "UNAVAILABLE",
            message: result.error.message ?? "node invocation failed",
          }
        : undefined,
    );
  });
  const complete = (id: string) =>
    registry.handleInvokeResult({
      id,
      nodeId: "paired-node",
      connId: "paired-node-connection",
      ok: true,
    });
  return { registry, frames, waitForFrameCount, complete };
}

const nodeRequest = (id: string) =>
  requestFrame(id, "node.invoke", { ...nodeParams, idempotencyKey: id });

function createDispatcher(
  clientInfo: Pick<GatewayWsClient["connect"]["client"], "id" | "mode"> = cli,
) {
  const socket = new EventEmitter();
  const client = createOperatorWsClient({
    connId: "operator-connection",
    socket,
    clientInfo,
    scopes: ["operator.write"],
  });
  const harness = createDispatchTestHarness({ connId: client.connId });
  return { socket, client, ...harness };
}

it.each(["sessions.usage", "usage.cost"])(
  "gives %s callers a narrower date range to try after a transcript worker OOM",
  async (method) => {
    const { client, dispatcher, awaitResponseFrame } = createDispatcher();
    handleGatewayRequest.mockRejectedValueOnce(
      new WorkerTaskError("Worker terminated [task=sessionTranscript.usage-cost]", "unavailable", {
        cause: Object.assign(new Error("JS heap out of memory"), {
          code: "ERR_WORKER_OUT_OF_MEMORY",
        }),
      }),
    );
    await dispatcher.dispatch(requestFrame("oom", method), client);
    expect(await awaitResponseFrame("oom")).toMatchObject({
      ok: false,
      error: {
        code: "UNAVAILABLE",
        message:
          "OpenClaw reached its memory limit while reading usage. Narrow the date range and try again.",
      },
    });
  },
);

it.each(["admission", "preparation", "handler", "handler-response", "response"])(
  "reports a policy error at %s without closing or promising a retry after execution",
  async (phase) => {
    const client = createOperatorWsClient();
    const grant = new AbortController();
    let failing = true;
    let unavailable = phase === "admission";
    const assertCurrent = () => {
      grant.signal.throwIfAborted();
      if (unavailable) {
        throw new GatewayOperatorAccessUnavailableError();
      }
    };
    client.internal = {
      operatorAccessAuthority: {
        signal: grant.signal,
        assertCurrent,
      },
    };
    let effects = 0;
    const handler = vi.fn((options: GatewayRequestOptions) => {
      if (!failing) {
        options.respond(true, { recovered: true });
        return;
      }
      effects++;
      if (phase === "handler") {
        throw new GatewayOperatorAccessUnavailableError();
      }
      if (phase === "handler-response") {
        options.respond(
          false,
          undefined,
          errorShapeFromError("UNAVAILABLE", new GatewayOperatorAccessUnavailableError()),
        );
        return;
      }
      unavailable = phase === "response";
      options.respond(true, { privateResult: "must not disclose" });
    });
    const fixture = createDispatchTestHarness({
      extraHandlers: createLazyCoreHandlers({
        methods: ["health"],
        loadHandlers: async () => {
          unavailable = failing && phase === "preparation";
          assertCurrent();
          return { health: handler };
        },
      }),
    });
    handleGatewayRequest.mockImplementation(dispatchGatewayRequest);
    await fixture.dispatcher.dispatch(requestFrame("failed", "health"), client);
    const beforeExecution = phase === "admission" || phase === "preparation";
    expect(await fixture.awaitResponseFrame("failed")).toMatchObject({
      ok: false,
      error: {
        code: "UNAVAILABLE",
        retryable: beforeExecution,
        details: { code: "OPERATOR_ACCESS_UNAVAILABLE" },
      },
    });
    expect(effects).toBe(beforeExecution ? 0 : 1);
    if (!beforeExecution) {
      expect((await fixture.awaitResponseFrame("failed")).error?.message).toContain(
        "may have completed",
      );
    }
    expect((await fixture.awaitResponseFrame("failed")).payload).toBeUndefined();
    expect(fixture.close).not.toHaveBeenCalled();
    expect(grant.signal.aborted).toBe(false);
    unavailable = false;
    failing = false;
    await fixture.dispatcher.dispatch(requestFrame("recovered", "health"), client);
    expect(await fixture.awaitResponseFrame("recovered")).toMatchObject({
      ok: true,
      payload: { recovered: true },
    });
    expect(fixture.close).not.toHaveBeenCalled();
  },
);

describe("authenticated WebSocket request cancellation", () => {
  it("retains the paired device until background usage work settles", async () => {
    const { client, dispatcher, socket } = createDispatcher();
    client.connect.device = {
      id: "reader",
      publicKey: "key",
      signature: "signature",
      signedAt: 1,
      nonce: "nonce",
    };
    const release = createDeferredCore();
    let refresh: AbortSignal | undefined;
    let revoke: (() => void) | undefined;
    handleGatewayRequest.mockImplementationOnce(async (request: GatewayRequestOptions) => {
      revoke = () => invalidateGatewayDeviceRevocation(request.context, "reader", "operator");
      const handler = withUsageRequestBudget(async ({ respond }, budget) => {
        await budget.read(
          async () => {
            refresh = getAsyncWorkSignal();
            void trackAsyncWork(() => release.promise);
          },
          () => undefined,
        );
        respond(true, { cacheStatus: { status: "refreshing" } });
      });
      await handler({ ...request, params: {} });
    });
    try {
      await dispatcher.dispatch(requestFrame("usage", "sessions.usage", { range: "all" }), client);
      socket.emit("close", 1000, Buffer.alloc(0));
      expect(refresh?.aborted).toBe(false);
      revoke?.();
      expect(refresh?.aborted).toBe(true);
    } finally {
      release.resolve();
    }
  });

  it.each([
    ["sent", true],
    ["sent", false],
    ["unavailable", true],
  ] as const)(
    "keeps a usage refresh only after a successful reply (%s, ok=%s)",
    async (kind, ok) => {
      const { client, dispatcher, socket, send } = createDispatcher();
      const connection = new AbortController();
      const grant = new AbortController();
      client.connectionSignal = connection.signal;
      client.internal = {
        operatorAccessAuthority: {
          signal: grant.signal,
          assertCurrent: () => grant.signal.throwIfAborted(),
        },
      };
      send.mockReturnValueOnce({ kind });
      let refresh: AbortSignal | undefined;
      handleGatewayRequest.mockImplementationOnce(
        async ({ signal, respond }: GatewayRequestOptions) => {
          refresh = signal;
          respond(ok, { cacheStatus: { status: "refreshing" } });
        },
      );
      await dispatcher.dispatch(requestFrame("usage", "sessions.usage", { range: "all" }), client);
      connection.abort();
      socket.emit("close", 1000, Buffer.alloc(0));
      expect(refresh?.aborted).toBe(!ok || kind !== "sent");
      grant.abort();
      expect(refresh?.aborted).toBe(true);
      expect(socket.listenerCount("close")).toBe(0);
    },
  );

  it.each([
    ["plugins.reload", { plugins: [{ pluginId: "demo" }] }, false],
    ["plugins.reload", { plugins: [{ pluginId: "demo" }], waitForDrain: true }, true],
    ["sessions.usage", { range: "all" }, true],
  ] as const)(
    "binds request-owned %s work to disconnect (%j, cancelled=%s)",
    async (method, params, cancelled) => {
      const { socket, client, dispatcher } = createDispatcher(controlUi);
      const gate = createRequestGate();
      let signal: AbortSignal | undefined;
      handleGatewayRequest.mockImplementation(async (options: GatewayRequestOptions) => {
        signal = options.signal;
        await gate.wait();
      });
      const dispatch = dispatcher.dispatch(requestFrame("disconnect-work", method, params), client);
      await gate.during(dispatch, () => {
        socket.emit("close", 1000, Buffer.alloc(0));
        if (cancelled) {
          expect(signal?.aborted).toBe(true);
        } else {
          expect(signal).toBeUndefined();
        }
      });
      expect(socket.listenerCount("close")).toBe(0);
    },
  );

  it.each([
    ["after the connection closed", true],
    ["while the connection is open", false],
  ] as const)("logs a handler failure %s at the matching level", async (_state, disconnect) => {
    const { client, dispatcher, logGateway, awaitResponseFrame } = createDispatcher(controlUi);
    const connection = new AbortController();
    client.connectionSignal = connection.signal;
    const gate = createRequestGate();
    handleGatewayRequest.mockImplementation(async () => {
      await gate.wait();
      throw new Error("Gateway requester profile changed");
    });
    const dispatch = dispatcher.dispatch(requestFrame("catalog", "models.list"), client);
    await gate.during(dispatch, () => {
      if (disconnect) {
        connection.abort();
      }
    });
    expect(logGateway.error).toHaveBeenCalledTimes(disconnect ? 0 : 1);
    expect(logGateway.debug).toHaveBeenCalledTimes(disconnect ? 1 : 0);
    expect(await awaitResponseFrame("catalog")).toMatchObject({
      ok: false,
      error: { code: "UNAVAILABLE", message: "Error: Gateway requester profile changed" },
    });
  });

  it("cancels only access-bound work after a grant ends, including after ordinary disconnect", async () => {
    const { registry, frames, waitForFrameCount, complete } = createPairedNode();
    const guest = createDispatcher(controlUi);
    const staff = createDispatcher(controlUi);
    const profile = dispatchProfile("same-person");
    guest.client.authenticatedUserProfile = profile;
    staff.client.authenticatedUserProfile = profile;
    const grant = new AbortController();
    guest.client.internal = {
      operatorAccessAuthority: {
        signal: grant.signal,
        assertCurrent: () => grant.signal.throwIfAborted(),
      },
    };
    const request = (id: string) =>
      requestFrame(id, "test.access-lifetime", { sessionKey: "agent:main:shared" });
    const guestDispatch = guest.dispatcher.dispatch(request("guest"), guest.client);
    await waitForFrameCount(1);
    const staffDispatch = staff.dispatcher.dispatch(request("staff"), staff.client);
    try {
      await waitForFrameCount(2);
      guest.socket.emit("close", 1006, Buffer.alloc(0));
      expect(frames).toHaveLength(2);
      grant.abort(new Error("Grant ended"));
      await waitForFrameCount(3);
      const guestRequest = JSON.parse(frames[0] ?? "{}") as { payload: { id: string } };
      const staffRequest = JSON.parse(frames[1] ?? "{}") as { payload: { id: string } };
      expect(JSON.parse(frames[2] ?? "{}")).toMatchObject({
        event: "node.invoke.cancel",
        payload: { invokeId: guestRequest.payload.id },
      });
      expect(complete(staffRequest.payload.id)).toBe(true);
      await staff.awaitResponseFrame("staff");
      expect(staff.close).not.toHaveBeenCalled();
    } finally {
      registry.unregister("paired-node-connection");
      await Promise.all([guestDispatch, staffDispatch]);
    }
  });

  it.each([
    ["CLI", cli, true],
    ["control UI", controlUi, false],
  ] as const)(
    "preserves %s node invocation policy on socket close",
    async (_name, info, cancel) => {
      const { registry, frames, waitForFrameCount, complete } = createPairedNode(cancel);
      const { socket, awaitResponseFrame, client, dispatcher } = createDispatcher(info);
      const dispatch = dispatcher.dispatch(nodeRequest("inference"), client);
      try {
        await waitForFrameCount(1);
        expect(socket.listenerCount("close")).toBe(Number(cancel));
        socket.emit("close", 1000, Buffer.alloc(0));
        const request = JSON.parse(frames[0] ?? "{}") as { payload?: { id?: string } };
        if (cancel) {
          await waitForFrameCount(2);
          expect(JSON.parse(frames[1] ?? "{}")).toMatchObject({
            event: "node.invoke.cancel",
            payload: { invokeId: request.payload?.id, nodeId: "paired-node" },
          });
          await awaitResponseFrame("inference");
        } else {
          expect(handleGatewayRequest.mock.calls[0]?.[0]).not.toHaveProperty("signal");
          expect(frames).toHaveLength(1);
          expect(complete(request.payload?.id ?? "")).toBe(true);
        }
      } finally {
        socket.emit("close", 1000, Buffer.alloc(0));
        registry.unregister("paired-node-connection");
        await dispatch;
      }
      expect(socket.listenerCount("close")).toBe(0);
    },
  );
});

it.each([
  ["question answer", { answers: { destination: ["Home"] } }],
  ["communication approval", { answers: { communication: ["Allow once"] } }],
] as const)(
  "refuses the next %s at request start after an assertion-only policy revokes access",
  async (_kind, answers) => {
    let revoked = false;
    const registry = createEmptyPluginRegistry();
    registry.plugins.push(createPluginRecord({ id: "assertion-only-access" }));
    registry.gatewayAccessPolicies.push({
      pluginId: "assertion-only-access",
      source: "fixture",
      policy: {
        authorize: () => ({
          signal: new AbortController().signal,
          assertCurrent: () => {
            if (revoked) {
              throw new GatewayOperatorAccessDeniedError("grant-revoked");
            }
          },
        }),
      },
    });
    const previous = captureActivePluginRegistrySnapshot();
    stageActivePluginRegistry(registry, null, "default");
    try {
      const authority = resolvePreparedGatewayOperatorAccessAuthority(
        { profileId: "person", emails: [], role: null, isCurrent: () => true },
        {},
      );
      assert(authority);
      const { client, dispatcher, awaitResponseFrame, close, setCloseCause } =
        createDispatcher(controlUi);
      client.internal = { operatorAccessAuthority: authority };
      handleGatewayRequest.mockImplementation((options: GatewayRequestOptions) =>
        options.respond(true, { status: "answered" }),
      );
      const resolve = (id: string) =>
        requestFrame(id, "question.resolve", { id: "pending-question", ...answers });

      await dispatcher.dispatch(resolve("first"), client);
      expect(await awaitResponseFrame("first")).toMatchObject({ ok: true });
      revoked = true;
      expect(authority.signal.aborted).toBe(false);
      await dispatcher.dispatch(resolve("second"), client);

      const denial = gatewayOperatorAccessError("grant-revoked");
      expect(handleGatewayRequest).toHaveBeenCalledOnce();
      expect(client.invalidated).toBe(true);
      expect(setCloseCause).toHaveBeenCalledWith("operator-access-closed", {
        accessCause: "grant-revoked",
      });
      expect(close).toHaveBeenCalledWith(4001, denial.message);
    } finally {
      rollbackStagedPluginRegistry(previous);
    }
  },
);
