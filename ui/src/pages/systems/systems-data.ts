import type {
  EnvironmentSummary,
  EnvironmentsListResult,
  SystemInfoResult,
} from "@openclaw/gateway-protocol";
import type { NodeListNode } from "../../../../src/shared/node-list-types.js";
import type { ApplicationGateway } from "../../app/gateway.ts";
export type SystemsInventory = {
  environments: EnvironmentSummary[];
  nodes: NodeListNode[];
  gatewaySystemInfo: SystemInfoResult | null;
  gatewaySampledAtMs: number | null;
  errors: { nodes?: string; systemInfo?: string };
};

export type SystemsInventoryRow = {
  environment: EnvironmentSummary;
  node?: NodeListNode;
  gatewaySystemInfo?: SystemInfoResult;
};

export async function loadSystemsInventory(
  gateway: ApplicationGateway,
  options: { signal?: AbortSignal },
): Promise<SystemsInventory | undefined> {
  const client = gateway.snapshot.client;
  if (!client) {
    return undefined;
  }
  const inventory = await client.request<EnvironmentsListResult>(
    "environments.list",
    { includeDesktopSetup: true },
    { signal: options.signal },
  );
  return {
    environments: inventory.environments,
    nodes: [],
    gatewaySystemInfo: null,
    gatewaySampledAtMs: null,
    errors: {},
  };
}

export function projectSystemsInventory(inventory: SystemsInventory): SystemsInventoryRow[] {
  return projectSystemsTelemetry(
    inventory.environments
      .filter((environment) => {
        return (
          environment.type !== "worker" ||
          (environment.worker?.state !== "destroyed" && environment.worker?.state !== "failed")
        );
      })
      .map((environment) => ({ environment })),
    inventory,
  );
}

export function projectSystemsTelemetry(
  rows: readonly SystemsInventoryRow[],
  patch: Partial<Pick<SystemsInventory, "nodes" | "gatewaySystemInfo">>,
): SystemsInventoryRow[] {
  const nodes = patch.nodes && new Map(patch.nodes.map((node) => [`node:${node.nodeId}`, node]));
  return rows.map((row) => {
    if (nodes && row.environment.type === "node") {
      return { ...row, node: nodes.get(row.environment.id) };
    }
    if (patch.gatewaySystemInfo !== undefined && row.environment.id === "gateway") {
      return { ...row, gatewaySystemInfo: patch.gatewaySystemInfo ?? undefined };
    }
    return row;
  });
}
