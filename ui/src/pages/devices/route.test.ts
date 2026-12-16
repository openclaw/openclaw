/* @vitest-environment jsdom */

import { expect, it, onTestFinished, vi } from "vitest";
import type { ApplicationContext } from "../../app/context.ts";
import { createRuntimeConfigCapability } from "../../lib/config/runtime-config-capability.ts";
import { createApplicationGatewaySnapshot } from "../../test-helpers/application-context-fixtures.ts";
import { createApplicationGateway } from "../../test-helpers/application-context.ts";
import { createTestGatewayClient } from "../../test-helpers/gateway-client.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import { createRouteLoaderOptions } from "../../test-helpers/route-loader-options.ts";
import { page } from "./route.ts";

it("returns inventory while shared configuration is still pending", async () => {
  const policy = Promise.withResolvers<never>();
  const client = createTestGatewayClient(async (method) => {
    if (method === "node.list") {
      return { nodes: [{ nodeId: "available-node" }] };
    }
    if (method === "device.pair.list") {
      return { pending: [], paired: [] };
    }
    if (method === "exec.approvals.get") {
      return { hash: "fixture", file: { version: 1 } };
    }
    return policy.promise;
  });
  const harness = createApplicationGateway(
    createApplicationGatewaySnapshot({ client, phase: "connected" }),
  );
  const runtimeConfig = createRuntimeConfigCapability(harness.gateway);
  onTestFinished(() => runtimeConfig.dispose());
  vi.spyOn(runtimeConfig, "refresh").mockReturnValue(policy.promise);
  const context = { gateway: harness.gateway, runtimeConfig } as ApplicationContext;
  let inventory: unknown;
  void Promise.resolve(
    page.loader!(
      context,
      createRouteLoaderOptions({ pathname: "/settings/devices", search: "", hash: "" }),
    ),
  ).then((data) => {
    inventory = data;
  });
  await vi.waitFor(() =>
    expect(inventory).toMatchObject({
      devices: { nodes: [{ nodeId: "available-node" }], devicesList: { paired: [] } },
    }),
  );
});

it("loads Devices from the connection current after the route module yield", async () => {
  const response = (nodeId: string) => async (method: string) => {
    if (method === "node.list") {
      return { nodes: [{ id: nodeId }] };
    }
    if (method === "device.pair.list") {
      return { pending: [], paired: [] };
    }
    if (method === "exec.approvals.get") {
      return { hash: "fixture", file: { version: 1 } };
    }
    throw new Error(`Unexpected Devices request: ${method}`);
  };
  const oldRequest = vi.fn(response("old-node"));
  const currentRequest = vi.fn(response("current-node"));
  const oldClient = createTestGatewayClient(oldRequest);
  const currentClient = createTestGatewayClient(currentRequest);
  const harness = createApplicationGateway(
    createApplicationGatewaySnapshot({
      client: oldClient,
      phase: "connected",
      assistantAgentId: "main",
      sessionKey: "agent:main:main",
    }),
  );
  const runtimeConfig = createRuntimeConfigCapability(harness.gateway);
  onTestFinished(() => runtimeConfig.dispose());
  vi.spyOn(runtimeConfig, "refresh").mockResolvedValue(undefined);
  const context = {
    gateway: harness.gateway,
    runtimeConfig,
  } as ApplicationContext;

  if (!page.loader) {
    throw new Error("Devices route has no loader");
  }
  const pending = page.loader(
    context,
    createRouteLoaderOptions({ pathname: "/devices", search: "", hash: "" }),
  );
  harness.publish({ ...harness.gateway.snapshot, client: currentClient });
  const data = await pending;

  expect(oldRequest).not.toHaveBeenCalled();
  expect(currentRequest).toHaveBeenCalledWith("node.list", {});
  expect(data).toMatchObject({
    gateway: harness.gateway,
    gatewaySnapshot: harness.gateway.snapshot,
    devices: { client: currentClient, nodes: [{ id: "current-node" }] },
  });
});

it("does not request nodes for a connection without operator.read", async () => {
  const request = vi.fn(async (method: string) => {
    if (method === "device.pair.list") {
      return { pending: [], paired: [] };
    }
    throw new Error(`Unexpected Devices request: ${method}`);
  });
  const harness = createApplicationGateway(
    createApplicationGatewaySnapshot({
      client: createTestGatewayClient(request),
      phase: "connected",
      hello: gatewayHelloForMethods([], ["operator.sessions.read", "operator.pairing"]),
    }),
  );
  const context = { gateway: harness.gateway } as ApplicationContext;

  const data = await page.loader!(
    context,
    createRouteLoaderOptions({ pathname: "/devices", search: "", hash: "" }),
  );

  expect(request.mock.calls.map(([method]) => method)).toEqual(["device.pair.list"]);
  expect(data).toMatchObject({ devices: { nodes: [], devicesList: { paired: [] } } });
});
