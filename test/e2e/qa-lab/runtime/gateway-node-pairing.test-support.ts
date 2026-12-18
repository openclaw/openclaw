import { setTimeout as sleep } from "node:timers/promises";
import type { GatewayClient } from "openclaw/plugin-sdk/gateway-runtime";
import type { QaGatewayChild } from "../../../../extensions/qa-lab/api.js";
import {
  GATEWAY_CLIENT_MODES,
  GATEWAY_CLIENT_NAMES,
} from "../../../../packages/gateway-protocol/src/client-info.js";
import type { DeviceIdentity } from "../../../../src/infra/device-identity.js";
import { acquireGatewayTestClient } from "../../../helpers/gateway-client.js";

const DEFAULT_NODE_PAIRING_TIMEOUT_MS = 20_000;

export type GatewayNodeConnection = Pick<QaGatewayChild, "logs" | "runtimeEnv" | "token" | "wsUrl">;

type PendingNodePairing = {
  requestId?: string;
  nodeId?: string;
};

type ConnectGatewayNodeClientParams = {
  gateway: GatewayNodeConnection;
  requestTimeoutMs?: number;
  ignoreClose?: Parameters<typeof acquireGatewayTestClient>[1]["ignoreClose"];
} & Omit<Parameters<typeof acquireGatewayTestClient>[0], "url" | "token" | "env">;

export function isPairingRequired(error: unknown): boolean {
  const details =
    error && typeof error === "object"
      ? (error as { details?: { code?: unknown } }).details
      : undefined;
  return details?.code === "PAIRING_REQUIRED" || String(error).includes("PAIRING_REQUIRED");
}

export async function connectGatewayNodeClient(
  params: ConnectGatewayNodeClientParams,
): Promise<GatewayClient> {
  const {
    gateway,
    requestTimeoutMs = DEFAULT_NODE_PAIRING_TIMEOUT_MS,
    ignoreClose,
    ...options
  } = params;
  return await acquireGatewayTestClient(
    {
      ...options,
      url: gateway.wsUrl,
      token: gateway.token,
      env: gateway.runtimeEnv,
      clientVersion: options.clientVersion ?? "1.0.0",
      platform: options.platform ?? process.platform,
      requestTimeoutMs,
    },
    {
      timeoutMs: requestTimeoutMs,
      timeoutMessage: `Gateway client connection timed out:\n${gateway.logs()}`,
      closeMessage: "Gateway closed",
      unrefTimeout: true,
      ignoreClose,
    },
  );
}

export async function connectGatewayNodeOperator(
  gateway: GatewayNodeConnection,
  options?: {
    clientDisplayName?: string;
    requestTimeoutMs?: number;
  },
): Promise<GatewayClient> {
  return await connectGatewayNodeClient({
    gateway,
    role: "operator",
    clientName: GATEWAY_CLIENT_NAMES.GATEWAY_CLIENT,
    clientDisplayName: options?.clientDisplayName ?? "Gateway node QA operator",
    mode: GATEWAY_CLIENT_MODES.BACKEND,
    scopes: ["operator.admin", "operator.pairing", "operator.read", "operator.write"],
    deviceIdentity: null,
    requestTimeoutMs: options?.requestTimeoutMs,
  });
}

async function waitForPendingRequestId<TEntry extends { requestId?: string }>(
  readPending: () => Promise<TEntry[] | undefined>,
  matches: (entry: TEntry) => boolean,
  timeoutMs: number,
  label: string,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const requestId = (await readPending())?.find(matches)?.requestId;
      if (requestId) {
        return requestId;
      }
      lastError = undefined;
    } catch (error) {
      lastError = error;
    }
    await sleep(100);
  }
  if (lastError !== undefined) {
    throw lastError;
  }
  throw new Error(`Timed out waiting for pending ${label}`);
}

export async function readPendingNodePairings(
  operator: GatewayClient,
  requestTimeoutMs = DEFAULT_NODE_PAIRING_TIMEOUT_MS,
): Promise<PendingNodePairing[]> {
  const nodes = await operator.request<{ pending?: PendingNodePairing[] }>(
    "node.pair.list",
    {},
    { timeoutMs: requestTimeoutMs },
  );
  return nodes.pending ?? [];
}

async function approvePendingNodePairing(
  operator: GatewayClient,
  nodeId: string,
  options?: {
    requestTimeoutMs?: number;
    onNodeApproved?: (approval: unknown, requestId: string) => void | Promise<void>;
  },
): Promise<void> {
  const requestTimeoutMs = options?.requestTimeoutMs ?? DEFAULT_NODE_PAIRING_TIMEOUT_MS;
  const deviceRequestId = await waitForPendingRequestId(
    async () => {
      const devices = await operator.request<{
        pending?: Array<{ requestId?: string; deviceId?: string; role?: string }>;
      }>("device.pair.list", {}, { timeoutMs: requestTimeoutMs });
      return devices.pending;
    },
    (entry) => entry.deviceId === nodeId || entry.role === "node",
    requestTimeoutMs,
    `device pairing request for ${nodeId}`,
  );
  await operator.request(
    "device.pair.approve",
    { requestId: deviceRequestId },
    { timeoutMs: requestTimeoutMs },
  );

  const nodeRequestId = await waitForPendingRequestId(
    () => readPendingNodePairings(operator, requestTimeoutMs),
    (entry) => entry.nodeId === nodeId,
    requestTimeoutMs,
    `node pairing request for ${nodeId}`,
  );
  const approval = await operator.request(
    "node.pair.approve",
    { requestId: nodeRequestId },
    { timeoutMs: requestTimeoutMs },
  );
  await options?.onNodeApproved?.(approval, nodeRequestId);
}

export async function approvePendingNodeSurface(
  operator: GatewayClient,
  nodeId: string,
  options?: {
    requestTimeoutMs?: number;
    onNodeApproved?: (approval: unknown, requestId: string) => void | Promise<void>;
  },
): Promise<void> {
  const requestTimeoutMs = options?.requestTimeoutMs ?? DEFAULT_NODE_PAIRING_TIMEOUT_MS;
  for (const pending of await readPendingNodePairings(operator, requestTimeoutMs)) {
    if (pending.nodeId !== nodeId || !pending.requestId) {
      continue;
    }
    const approval = await operator.request(
      "node.pair.approve",
      { requestId: pending.requestId },
      { timeoutMs: requestTimeoutMs },
    );
    await options?.onNodeApproved?.(approval, pending.requestId);
  }
}

export async function connectPairedGatewayNode(
  params: Omit<ConnectGatewayNodeClientParams, "role" | "mode" | "scopes" | "deviceIdentity"> & {
    identity: DeviceIdentity;
    operator?: GatewayClient;
    onNodeApproved?: (approval: unknown, requestId: string) => void | Promise<void>;
  },
): Promise<GatewayClient> {
  const { identity, operator, onNodeApproved, ...clientParams } = params;
  const connect = () =>
    connectGatewayNodeClient({
      ...clientParams,
      role: "node",
      mode: GATEWAY_CLIENT_MODES.NODE,
      scopes: [],
      deviceIdentity: identity,
    });
  try {
    return await connect();
  } catch (error) {
    if (!operator || !isPairingRequired(error)) {
      throw error;
    }
    await approvePendingNodePairing(operator, identity.deviceId, {
      requestTimeoutMs: clientParams.requestTimeoutMs,
      onNodeApproved,
    });
    return await connect();
  }
}
