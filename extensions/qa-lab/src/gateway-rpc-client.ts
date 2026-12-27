import type { OpenClawConfig } from "openclaw/plugin-sdk/config-contracts";
import { formatErrorMessage, toErrorObject } from "openclaw/plugin-sdk/error-runtime";
import { createDeferred } from "openclaw/plugin-sdk/extension-shared";
import {
  GatewayClient,
  startGatewayClientWhenEventLoopReady,
} from "openclaw/plugin-sdk/gateway-runtime";
import { resolveTimeoutMs } from "openclaw/plugin-sdk/number-runtime";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import { formatQaGatewayLogsForError } from "./gateway-log-redaction.js";

type QaGatewayClientOptions = ConstructorParameters<typeof GatewayClient>[0];
type QaGatewayHello = Parameters<NonNullable<QaGatewayClientOptions["onHelloOk"]>>[0];
type QaGatewayReconnectPausedInfo = Parameters<
  NonNullable<QaGatewayClientOptions["onReconnectPaused"]>
>[0];

type QaGatewayRpcRequestOptions = {
  deadlineMs?: number;
  expectFinal?: boolean;
  timeoutMs?: number;
};

type QaGatewayRpcClient = {
  readonly evidenceIdentity: {
    protocol: number;
    version: string;
    buildId?: string;
    bootSequence?: number;
  } | null;
  request(method: string, rpcParams?: unknown, opts?: QaGatewayRpcRequestOptions): Promise<unknown>;
  stop(): Promise<void>;
};

type QaGatewayConnectionGate = ReturnType<typeof createQaGatewayConnectionGate>;

function resolveRequestTimeoutMs(cfg?: OpenClawConfig) {
  return resolveTimeoutMs("plugin.qa-lab.gateway-rpc.request", 20_000, cfg);
}

function createQaGatewayConnectionGate() {
  const { promise, resolve, reject } = createDeferred<void>();
  void promise.catch(() => {});
  return { connected: false, promise, reject, resolve };
}

function formatQaGatewayRpcError(error: unknown, logs: () => string) {
  const cause = toErrorObject(error, "Gateway RPC request failed");
  const details = formatErrorMessage(cause);
  return new Error(`${details}${formatQaGatewayLogsForError(logs())}`, { cause });
}

function qaGatewayDeadlineError() {
  return new Error("gateway request deadline exceeded");
}

async function waitForQaGatewayConnection(
  gate: QaGatewayConnectionGate,
  expiresAt: number,
): Promise<void> {
  const remainingMs = expiresAt - Date.now();
  if (remainingMs <= 0) {
    throw qaGatewayDeadlineError();
  }
  await raceWithTimeout(gate.promise, remainingMs, () => {
    throw qaGatewayDeadlineError();
  });
}

export async function startQaGatewayRpcClient(params: {
  cfg?: OpenClawConfig;
  wsUrl: string;
  token: string;
  password?: string;
  logs: () => string;
  deviceIdentity?: QaGatewayClientOptions["deviceIdentity"];
  scopes?: QaGatewayClientOptions["scopes"];
  onEvent?: QaGatewayClientOptions["onEvent"];
}): Promise<QaGatewayRpcClient> {
  const wrapError = (error: unknown) => formatQaGatewayRpcError(error, params.logs);
  let stopped = false;
  let connection = createQaGatewayConnectionGate();
  let lastBoot: string | undefined;
  let bootSequence: number | undefined = 0;
  let evidenceIdentity: QaGatewayRpcClient["evidenceIdentity"] = null;
  const assertNotStopped = () => {
    if (stopped) {
      throw new Error("gateway rpc client already stopped");
    }
  };

  const client = new GatewayClient({
    url: params.wsUrl,
    ...(params.password !== undefined ? { password: params.password } : { token: params.token }),
    requestTimeoutMs: resolveRequestTimeoutMs(params.cfg),
    clientName: "gateway-client",
    deviceIdentity: params.deviceIdentity ?? null,
    ...(params.deviceIdentity ? { sharedStateMode: "read-only" as const } : {}),
    mode: "backend",
    ...(params.onEvent ? { caps: ["chat-queue-status"], onEvent: params.onEvent } : {}),
    scopes: params.scopes ?? ["operator.admin"],
    onHelloOk: (hello: QaGatewayHello) => {
      const { bootId, version, buildId } = hello.server;
      if (!bootId) {
        bootSequence = undefined;
      } else if (lastBoot && lastBoot !== bootId && bootSequence !== undefined) {
        bootSequence++;
      }
      lastBoot = bootId;
      evidenceIdentity = {
        protocol: hello.protocol,
        version,
        ...(buildId ? { buildId } : {}),
        ...(bootSequence !== undefined ? { bootSequence } : {}),
      };
      connection.connected = true;
      connection.resolve();
    },
    onClose: () => {
      evidenceIdentity = null;
      if (!stopped && connection.connected) {
        connection = createQaGatewayConnectionGate();
      }
    },
    onReconnectPaused: (info: QaGatewayReconnectPausedInfo) => {
      evidenceIdentity = null;
      const error = new Error(
        `gateway reconnect paused (${info.code}): ${info.reason}${info.detailCode ? ` [${info.detailCode}]` : ""}`,
      );
      if (connection.connected) {
        connection = createQaGatewayConnectionGate();
      }
      connection.reject(error);
    },
  });

  try {
    const startupTimeoutMs = resolveTimeoutMs(
      "plugin.qa-lab.gateway-rpc.startup",
      20_000,
      params.cfg,
    );
    const startupExpiresAt = Date.now() + startupTimeoutMs;
    const readiness = await startGatewayClientWhenEventLoopReady(client, {
      timeoutMs: startupTimeoutMs,
    });
    if (!readiness.ready) {
      throw new Error("gateway event loop readiness timeout");
    }
    await waitForQaGatewayConnection(connection, startupExpiresAt);
  } catch (error) {
    stopped = true;
    await client.stopAndWait().catch(() => {});
    throw wrapError(error);
  }

  return {
    get evidenceIdentity() {
      return evidenceIdentity ? { ...evidenceIdentity } : null;
    },
    async request(method, rpcParams, opts) {
      try {
        assertNotStopped();
        const startedAt = Date.now();
        const expiresAt = Math.min(
          startedAt + (opts?.timeoutMs ?? resolveRequestTimeoutMs(params.cfg)),
          opts?.deadlineMs ?? Infinity,
        );
        await waitForQaGatewayConnection(connection, expiresAt);
        assertNotStopped();
        const remainingMs = expiresAt - Date.now();
        if (remainingMs <= 0) {
          throw qaGatewayDeadlineError();
        }
        return await client.request(method, rpcParams ?? {}, {
          expectFinal: opts?.expectFinal,
          timeoutMs: remainingMs,
        });
      } catch (error) {
        throw wrapError(error);
      }
    },
    async stop() {
      stopped = true;
      evidenceIdentity = null;
      connection.reject(new Error("gateway rpc client stopped"));
      await client.stopAndWait();
    },
  };
}
