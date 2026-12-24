import type { EnvironmentSummary } from "@openclaw/gateway-protocol";
import { afterEach, expect, it, vi } from "vitest";
import { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ApplicationGatewaySnapshot } from "../../app/gateway.ts";
import { createApplicationGateway } from "../../test-helpers/application-context.ts";
import { gatewayHelloForMethods } from "../../test-helpers/gateway-methods.ts";
import {
  loadSystemsInventory,
  projectSystemsInventory,
  type SystemsInventory,
} from "./systems-data.ts";
import { systemInfo } from "./systems.test-support.ts";

afterEach(() => vi.restoreAllMocks());

const environments: EnvironmentSummary[] = [
  { id: "gateway", type: "local", status: "available" },
  { id: "node:headless", type: "node", status: "available", label: "Same name" },
  { id: "node:offline", type: "node", status: "unavailable", label: "Same name" },
  { id: "worker:active", type: "worker", status: "available", desktop: true },
  { id: "worker:retained", type: "worker", status: "unavailable" },
];
const inventory: SystemsInventory = {
  environments,
  nodes: [
    { nodeId: "headless", connected: true },
    { nodeId: "offline", connected: false },
    { nodeId: "managed-cloud-node", connected: true },
  ],
  gatewaySystemInfo: systemInfo,
  gatewaySampledAtMs: 1,
  errors: {},
};

it("omits completed worker history while keeping running workers and unresolved cleanup", () => {
  const states = ["attached", "destroying", "orphaned", "destroyed", "failed"] as const;
  const workers: EnvironmentSummary[] = states.map((state) => ({
    id: `worker:${state}`,
    type: "worker",
    status: state === "attached" ? "available" : "unavailable",
    worker: {
      state,
      providerId: "crabbox",
      ageMs: 1_000,
      attachedSessionIds: [],
      tunnelStatus: "stopped",
    },
  }));
  const rows = projectSystemsInventory({ ...inventory, environments: workers });
  expect(rows.map((row) => row.environment.id)).toEqual([
    "worker:attached",
    "worker:destroying",
    "worker:orphaned",
  ]);
});

function setup(...responses: unknown[]) {
  const client = new GatewayBrowserClient({ url: "ws://gateway.test" });
  const request = vi.spyOn(client, "request");
  for (const response of responses) {
    request.mockImplementationOnce(() =>
      response instanceof Error ? Promise.reject(response) : Promise.resolve(response),
    );
  }
  const gateway = createApplicationGateway({
    client,
    phase: "connected",
    hello: gatewayHelloForMethods(["system.info"]),
  } as ApplicationGatewaySnapshot).gateway;
  return { request, load: (signal?: AbortSignal) => loadSystemsInventory(gateway, { signal }) };
}

it("loads canonical membership without starting optional resource reads", async () => {
  const { request, load } = setup({ environments });
  const controller = new AbortController();
  expect(await load(controller.signal)).toEqual({
    environments,
    nodes: [],
    gatewaySystemInfo: null,
    gatewaySampledAtMs: null,
    errors: {},
  });
  expect(
    request.mock.calls.map(([method, params, options]) => [method, params, options?.signal]),
  ).toEqual([["environments.list", { includeDesktopSetup: true }, controller.signal]]);
});

it("propagates inventory failure rather than synthesizing a successful list from nodes", async () => {
  const failure = new Error("Inventory unavailable");
  const { load } = setup(failure, { nodes: inventory.nodes }, systemInfo);
  await expect(load()).rejects.toBe(failure);
});
