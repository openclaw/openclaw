import { describe, expect, it, vi } from "vitest";
import { GATEWAY_CLIENT_IDS } from "../../../packages/gateway-protocol/src/client-info.js";
import { ErrorCodes } from "../../../packages/gateway-protocol/src/index.js";
import { createDeferredCore } from "../../shared/deferred.js";
import type { AgentRuntimeIdentity } from "../agent-runtime-identity-token.js";
import type { GatewayComputerService } from "../desktop/computer-service.js";
import { computerCapabilities } from "../desktop/computer.test-support.js";
import { authorizeOperatorScopesForMethod } from "../method-scopes.js";
import { createRemoteControlUiIngressTestContext } from "../remote-control-ui.test-support.js";
import { gatewayConnect } from "../server/client-fixtures.test-support.js";
import { computerHandlers } from "./computer.js";
import type {
  GatewayClient,
  GatewayRequestContext,
  GatewayRequestHandlerOptions,
} from "./types.js";

type ComputerMethods = Pick<GatewayComputerService, "status" | "invoke">;

function createClient(identity?: AgentRuntimeIdentity): GatewayClient {
  return {
    connId: "computer-operator",
    connect: gatewayConnect(["operator.write"], { id: GATEWAY_CLIENT_IDS.CLI, mode: "cli" }),
    ...(identity ? { internal: { syntheticClient: true, agentRuntimeIdentity: identity } } : {}),
  };
}

function createIdentity(): AgentRuntimeIdentity {
  const operationalRunInstance = { instanceId: "instance-one", runId: "run-one" };
  return {
    kind: "agentRuntime",
    agentId: "main",
    sessionKey: "agent:main:computer",
    operationalRunInstance,
    delegatedAuthority: {
      kind: "local",
      operationalRunInstance,
      lifecycleGeneration: "generation-one",
      claimId: "claim-one",
    },
  };
}

async function invoke(
  method: "computer.status" | "computer.invoke",
  params: Record<string, unknown>,
  service?: ComputerMethods,
  options: Partial<Omit<GatewayRequestHandlerOptions, "context">> & {
    context?: Partial<GatewayRequestContext>;
  } = {},
) {
  const respond = vi.fn();
  const { context, ...requestOptions } = options;
  await computerHandlers[method]!({
    req: { type: "req", id: "request-one", method, params },
    params,
    respond,
    client: createClient(),
    isWebchatConnect: () => false,
    context: { gatewayComputerService: service, ...context },
    ...requestOptions,
  } as GatewayRequestHandlerOptions);
  return respond.mock.calls[0];
}
function deferredInput(ownerSignal: AbortSignal, suspendAt = 1) {
  const entered = createDeferredCore();
  const prepared = createDeferredCore();
  const owners: string[] = [];
  const sideEffect = vi.fn();
  const service = {
    status: vi.fn(),
    invoke: async (request: Parameters<GatewayComputerService["invoke"]>[0]) => {
      owners.push(request.owner);
      expect(request.ownerSignal).toBe(ownerSignal);
      expect(request.ownerSignal).not.toBe(request.signal);
      if (owners.length === suspendAt) {
        entered.resolve();
        await prepared.promise;
      }
      request.assertCurrent();
      sideEffect();
      return {};
    },
  };
  return { service, entered, prepared, owners, sideEffect };
}

const snapshot = {
  command: "screen.snapshot",
  params: {},
  generation: "provider-one",
  idempotencyKey: "snapshot-one",
};
const unavailableStatus = [true, { available: false, configured: false }];

describe("Gateway computer RPC", () => {
  it("retains one ingress execution owner across origin-free RPCs and fences deferred input", async () => {
    const grant = new AbortController();
    const binding = createRemoteControlUiIngressTestContext({
      audienceId: "computer-grant",
      signal: grant.signal,
    });
    const clientForRequest = () => {
      const client = createClient();
      delete client.connId;
      const principal = binding.resolvePrincipal();
      client.authenticatedUserProfile = principal.authenticatedUserProfile;
      client.connectionSignal = new AbortController().signal;
      client.internal = {
        remoteIngressPrincipal: principal,
        operatorRoleActor: principal.operatorRoleActor,
      };
      return client;
    };
    expect(await invoke("computer.status", {}, undefined, { client: clientForRequest() })).toEqual(
      unavailableStatus,
    );
    const { owners, entered, prepared, sideEffect, service } = deferredInput(grant.signal, 2);
    const dispatch = (params = snapshot) =>
      invoke("computer.invoke", params, service, { client: clientForRequest() });
    expect((await dispatch())?.[0]).toBe(true);
    const pending = dispatch({ ...snapshot, idempotencyKey: "snapshot-two" });
    await entered.promise;
    grant.abort();
    prepared.resolve();
    expect((await pending)?.[0]).toBe(false);
    expect(owners[0]).toBe(owners[1]);
    expect(sideEffect).toHaveBeenCalledOnce();
  });
  it("requires explicit passive discovery for desktop details", async () => {
    const service = {
      status: vi.fn(async () => ({ configured: false, available: false })),
      invoke: vi.fn(),
    };
    for (const params of [{ includeDesktop: true }, { probe: true, includeDesktop: true }]) {
      expect((await invoke("computer.status", params, service))?.[0]).toBe(false);
    }
    expect(service.status).not.toHaveBeenCalled();
    expect(
      (await invoke("computer.status", { probe: false, includeDesktop: true }, service))?.[0],
    ).toBe(true);
    expect(service.status).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ probe: false, includeDesktop: true }),
    );
  });

  it("only offers Off remotely and preserves local desktop choices", async () => {
    const desktop: import("../../../packages/gateway-protocol/src/schema/computer.js").GatewayDesktopStatus =
      {
        hostName: "Studio",
        platform: "darwin",
        target: "interactive",
        selection: "on",
        approval: "valid",
        pendingApplication: true,
        availability: "unknown",
        permissions: [],
        lastTest: null,
        actions: ["test", "repair", "off"],
      };
    const service = {
      status: async () => ({ configured: true, available: false, desktop }),
      invoke: vi.fn(),
    };
    const status = async (client: GatewayClient) =>
      (
        await invoke("computer.status", { probe: false, includeDesktop: true }, service, { client })
      )?.[1];
    expect(await status(createClient())).toMatchObject({
      desktop: { pendingApplication: true, actions: ["off"] },
    });
    expect(await status({ ...createClient(), internal: { isLocalClient: true } })).toMatchObject({
      desktop: { actions: ["test", "repair", "off"] },
    });
    desktop.actions = ["setup"];
    expect(await status(createClient())).toMatchObject({ desktop: { actions: [] } });
  });

  it("keeps the status action list readable by older clients", async () => {
    const computerUse = computerCapabilities({ id: "test", label: "Desktop", generation: "test" }, [
      "type",
      "run_steps",
    ]);
    const service = {
      status: async () => ({ configured: true, available: true, computerUse }),
      invoke: vi.fn(),
    };
    const client = createClient();
    expect((await invoke("computer.status", {}, service, { client }))?.[1]).toMatchObject({
      computerUse: { actions: ["type"] },
    });
    const current = { ...client, connect: { ...client.connect, caps: ["computer-run-steps"] } };
    expect((await invoke("computer.status", {}, service, { client: current }))?.[1]).toMatchObject({
      computerUse: { actions: ["type", "run_steps"] },
    });
  });

  it("separates readable capability discovery from computer input authority", () => {
    expect([
      authorizeOperatorScopesForMethod("computer.status", ["operator.read"]),
      authorizeOperatorScopesForMethod("computer.invoke", ["operator.read"]),
      authorizeOperatorScopesForMethod("computer.invoke", ["operator.write"]),
    ]).toEqual([
      { allowed: true },
      { allowed: false, missingScope: "operator.write" },
      { allowed: true },
    ]);
  });

  it("allows synthetic capability discovery before run admission", async () => {
    const client = createClient();
    delete client.connId;
    client.internal = { syntheticClient: true };
    const status = vi.fn(async () => ({ available: false, configured: false }));
    expect(
      await invoke("computer.status", { probe: true }, { status, invoke: vi.fn() }, { client }),
    ).toEqual(unavailableStatus);
    expect(status).toHaveBeenCalledExactlyOnceWith({ probe: true });
  });

  it.each([
    ["computer.status", { probe: "false" }, false],
    ["computer.invoke", { ...snapshot, command: "system.run" }, false],
    ["computer.invoke", { ...snapshot, owner: "forged-operator" }, false],
    ["computer.invoke", snapshot, true],
  ] as const)("rejects malformed or unadmitted %s: %j", async (method, params, synthetic) => {
    const client = createClient();
    if (synthetic) {
      client.internal = { syntheticClient: true };
    }
    const dispatch = vi.fn();
    const result = await invoke(method, params, { status: dispatch, invoke: dispatch }, { client });
    expect(result).toMatchObject([
      false,
      undefined,
      { code: synthetic ? ErrorCodes.UNAVAILABLE : ErrorCodes.INVALID_REQUEST },
    ]);
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("prevents desktop dispatch after operator disconnect during preparation", async () => {
    const client = createClient();
    const controller = new AbortController();
    const requestController = new AbortController();
    client.connectionSignal = controller.signal;
    const { entered, prepared, sideEffect, service } = deferredInput(controller.signal);
    const result = invoke("computer.invoke", snapshot, service, {
      client,
      signal: requestController.signal,
    });
    await entered.promise;
    controller.abort();
    prepared.resolve();
    expect((await result)?.[0]).toBe(false);
    expect(sideEffect).not.toHaveBeenCalled();
  });

  it("keeps run ownership stable across connections", async () => {
    const identity = createIdentity();
    const owners: string[] = [];
    const dispatch = vi.fn(async (request: Parameters<GatewayComputerService["invoke"]>[0]) => {
      expect(request.ownerSignal).toBeUndefined();
      owners.push(request.owner);
      await Promise.resolve();
      request.assertCurrent();
      return { captured: true };
    });
    const service = {
      invoke: dispatch,
      status: async () => ({ configured: true, available: true }),
    };
    const first = createClient(identity);
    first.connectionSignal = new AbortController().signal;
    const second = { ...createClient(identity), connId: "computer-next-connection" };
    for (const client of [first, second]) {
      expect(await invoke("computer.invoke", snapshot, service, { client })).toEqual([
        true,
        { payload: { captured: true } },
      ]);
    }
    expect(owners[0]).toBe(owners[1]);
  });
});
