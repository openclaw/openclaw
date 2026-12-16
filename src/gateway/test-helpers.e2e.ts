// Gateway E2E test helpers.
// Starts gateway servers, connects test clients, and handles device-auth fixtures.
import { writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { rawDataToString } from "@openclaw/gateway-client/websocket-data";
import {
  collectNestedErrorCandidates,
  toErrorObject,
} from "@openclaw/normalization-core/error-coercion";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { buildDeviceAuthPayloadV3 } from "../../packages/gateway-client/src/device-auth.js";
import { resolvePreauthHandshakeTimeoutMs } from "../../packages/gateway-client/src/timeouts.js";
import { WebSocket, type RawData } from "../../packages/gateway-client/src/websocket.js";
import {
  type HelloOk,
  type ModelCatalogTarget,
  PROTOCOL_VERSION,
} from "../../packages/gateway-protocol/src/index.js";
import { acquireGatewayTestClient } from "../../test/helpers/gateway-client.js";
import {
  acquireGatewayTestWebSocket,
  closeGatewayTestWebSocket,
} from "../../test/helpers/gateway-websocket.js";
import { runQaGatewayFixture } from "../../test/helpers/qa-gateway-cleanup.js";
import { clearConfigCache, clearRuntimeConfigSnapshot } from "../config/config.js";
import { clearSessionStoreCacheForTest } from "../config/sessions/store-writer-state.js";
import {
  type DeviceIdentity,
  loadOrCreateDeviceIdentity,
  publicKeyRawBase64UrlFromPem,
  signDevicePayload,
} from "../infra/device-identity.js";
import { captureEnv } from "../test-utils/env.js";
import { acquireTestPortBlock, type TestPortClaim } from "../test-utils/port-claims.js";
import {
  GATEWAY_CLIENT_MODES,
  GATEWAY_CLIENT_NAMES,
  type GatewayClientMode,
  type GatewayClientName,
} from "../utils/message-channel.js";
import type { GatewayClient, GatewayClientOptions } from "./client.js";
import { GatewayStartupCleanupError } from "./server-shutdown.js";
import { startGatewayServer, type GatewayServer, type GatewayServerOptions } from "./server.js";
import { GATEWAY_STARTUP_MUTATED_ENV_KEYS } from "./test-helpers.env.js";
import { reserveGatewayTestListener, startClaimedGateway } from "./test-helpers.listener.js";

/** Connect a GatewayClient with test defaults and resolve after hello-ok. */
export async function connectGatewayClient(params: {
  url: string;
  token?: string;
  deviceToken?: string;
  origin?: string;
  edgeAuthHeaders?: Readonly<Record<string, string>>;
  tlsFingerprint?: string;
  clientName?: GatewayClientName;
  modelCatalog?: ModelCatalogTarget;
  clientDisplayName?: string;
  clientVersion?: string;
  mode?: GatewayClientMode;
  platform?: string;
  deviceFamily?: string;
  role?: "operator" | "node";
  scopes?: string[];
  caps?: string[];
  commands?: string[];
  permissions?: Record<string, boolean>;
  instanceId?: string;
  deviceIdentity?: DeviceIdentity | null;
  onEvent?: (evt: { event?: string; payload?: unknown }) => void;
  onHelloOk?: (hello: HelloOk) => void;
  onClose?: GatewayClientOptions["onClose"];
  connectChallengeTimeoutMs?: number;
  preauthHandshakeTimeoutMs?: number;
  requestTimeoutMs?: number;
  minProtocol?: number;
  maxProtocol?: number;
  timeoutMs?: number;
  timeoutMessage?: string;
  signal?: AbortSignal;
  verifyCleanup?: (cleanup: () => Promise<void>) => Promise<void>;
}) {
  params.signal?.throwIfAborted();
  const role = params.role ?? "operator";
  const scopes = params.scopes ?? (role === "node" ? [] : undefined);
  const platform = params.platform ?? process.platform;
  const identityRoot = process.env.OPENCLAW_STATE_DIR ?? process.env.HOME ?? os.tmpdir();
  const deviceIdentity =
    params.deviceIdentity === null
      ? null
      : (params.deviceIdentity ??
        loadOrCreateDeviceIdentity({
          path: (() => {
            const safe = normalizeLowercaseStringOrEmpty(
              `${params.clientName ?? GATEWAY_CLIENT_NAMES.TEST}-${params.mode ?? GATEWAY_CLIENT_MODES.TEST}-${platform}-${params.deviceFamily ?? "none"}-${role}`.replace(
                /[^a-zA-Z0-9._-]+/g,
                "_",
              ),
            );
            return path.join(
              identityRoot,
              "test-device-identities",
              safe,
              "client",
              "credentials.sqlite",
            );
          })(),
        }));
  return await acquireGatewayTestClient(
    {
      url: params.url,
      token: params.token,
      deviceToken: params.deviceToken,
      origin: params.origin,
      edgeAuthHeaders: params.edgeAuthHeaders,
      tlsFingerprint: params.tlsFingerprint,
      ...(params.connectChallengeTimeoutMs !== undefined
        ? { connectChallengeTimeoutMs: params.connectChallengeTimeoutMs }
        : {}),
      preauthHandshakeTimeoutMs: params.preauthHandshakeTimeoutMs ?? params.timeoutMs,
      ...(params.requestTimeoutMs !== undefined
        ? { requestTimeoutMs: params.requestTimeoutMs }
        : {}),
      minProtocol: params.minProtocol,
      maxProtocol: params.maxProtocol,
      clientName: params.clientName ?? GATEWAY_CLIENT_NAMES.TEST,
      modelCatalog: params.modelCatalog,
      clientDisplayName: params.clientDisplayName ?? "vitest",
      clientVersion: params.clientVersion ?? "dev",
      platform,
      deviceFamily: params.deviceFamily,
      mode: params.mode ?? GATEWAY_CLIENT_MODES.TEST,
      role,
      scopes,
      caps: params.caps,
      commands: params.commands,
      permissions: params.permissions,
      instanceId: params.instanceId,
      deviceIdentity,
      onEvent: params.onEvent,
      onHelloOk: params.onHelloOk,
      onClose: params.onClose,
    },
    {
      timeoutMs:
        params.timeoutMs ??
        (params.signal ? undefined : resolvePreauthHandshakeTimeoutMs() + 5_000),
      timeoutMessage: params.timeoutMessage ?? "gateway connect timeout",
      closeMessage: "gateway closed during connect",
      unrefTimeout: true,
      signal: params.signal,
      verifyCleanup: params.verifyCleanup,
    },
  );
}

/** Join a connected GatewayClient's bounded stop contract. */
export async function disconnectGatewayClient(client: GatewayClient): Promise<void> {
  await client.stopAndWait();
}

/** A bare timeout ends one observation, not the accepted chat turn. */
export async function waitForTestChatRun(
  client: GatewayClient,
  runId: string,
  signal: AbortSignal,
) {
  for (;;) {
    const result = await client.request<{ runId: string; status: string; error?: string }>(
      "agent.wait",
      { runId, timeoutMs: 30_000 },
      { timeoutMs: null, signal },
    );
    if (!isDeepStrictEqual(result, { runId, status: "timeout" })) {
      return result;
    }
  }
}

type DeviceAuthConnectResponse = {
  type: "res";
  id: string;
  ok: boolean;
  error?: { message?: string };
};

function waitForDeviceAuthMessage<T>(
  ws: WebSocket,
  read: (data: RawData) => T | undefined,
  timeoutMessage: string,
): Promise<T> {
  const message = new Promise<T>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      ws.off("message", onMessage);
      ws.off("close", onClose);
      ws.off("error", onError);
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const onClose = (code: number, reason: Buffer) =>
      onError(new Error(`closed ${code}: ${rawDataToString(reason)}`));
    const onMessage = (data: RawData) => {
      try {
        const value = read(data);
        if (value !== undefined) {
          cleanup();
          resolve(value);
        }
      } catch (error) {
        onError(toErrorObject(error, "Device-auth response reader failed"));
      }
    };
    const timer = setTimeout(() => onError(new Error(timeoutMessage)), 5_000);
    ws.on("message", onMessage);
    ws.once("close", onClose);
    ws.once("error", onError);
  });
  // The challenge starts before open; retain the original waiter even when
  // another acquisition fails first, then join it during socket cleanup.
  void message.catch(() => {});
  return message;
}

export async function connectDeviceAuthReq(params: { url: string; token?: string }) {
  const ws = new WebSocket(params.url);
  const connectNoncePromise = waitForDeviceAuthMessage(
    ws,
    (data) => {
      try {
        const obj = JSON.parse(rawDataToString(data)) as {
          type?: unknown;
          event?: unknown;
          payload?: { nonce?: unknown } | null;
        };
        if (obj.type !== "event" || obj.event !== "connect.challenge") {
          return undefined;
        }
        const nonce = obj.payload?.nonce;
        return typeof nonce === "string" && nonce.trim().length > 0 ? nonce.trim() : undefined;
      } catch {
        return undefined;
      }
    },
    "timeout waiting for connect challenge",
  );
  const opening = acquireGatewayTestWebSocket(ws, 5_000);
  let connectResponsePromise: Promise<DeviceAuthConnectResponse> | undefined;
  const response = (async () => {
    // The challenge budget starts at construction, including time spent opening.
    const [, connectNonce] = await Promise.all([opening, connectNoncePromise]);
    const identity = loadOrCreateDeviceIdentity();
    const signedAtMs = Date.now();
    const platform = process.platform;
    const payload = buildDeviceAuthPayloadV3({
      deviceId: identity.deviceId,
      clientId: GATEWAY_CLIENT_NAMES.TEST,
      clientMode: GATEWAY_CLIENT_MODES.TEST,
      role: "operator",
      scopes: [],
      signedAtMs,
      token: params.token ?? null,
      nonce: connectNonce,
      platform,
    });
    const device = {
      id: identity.deviceId,
      publicKey: publicKeyRawBase64UrlFromPem(identity.publicKeyPem),
      signature: signDevicePayload(identity.privateKeyPem, payload),
      signedAt: signedAtMs,
      nonce: connectNonce,
    };
    ws.send(
      JSON.stringify({
        type: "req",
        id: "c1",
        method: "connect",
        params: {
          minProtocol: PROTOCOL_VERSION,
          maxProtocol: PROTOCOL_VERSION,
          client: {
            id: GATEWAY_CLIENT_NAMES.TEST,
            displayName: "vitest",
            version: "dev",
            platform,
            mode: GATEWAY_CLIENT_MODES.TEST,
          },
          caps: [],
          auth: params.token ? { token: params.token } : undefined,
          device,
        },
      }),
    );
    connectResponsePromise = waitForDeviceAuthMessage(
      ws,
      (data) => {
        const obj = JSON.parse(rawDataToString(data)) as { type?: unknown; id?: unknown };
        return obj?.type === "res" && obj?.id === "c1"
          ? (obj as DeviceAuthConnectResponse)
          : undefined;
      },
      "timeout",
    );
    return await connectResponsePromise;
  })();
  await runQaGatewayFixture(
    async () => {
      await response;
    },
    () => closeGatewayTestWebSocket(ws),
    async () => {
      await Promise.allSettled([opening, connectNoncePromise, connectResponsePromise]);
    },
  );
  return await response;
}

export async function startGatewayWithClient(
  params: {
    cfg: unknown;
    configPath: string;
    token?: string;
    auth?: GatewayServerOptions["auth"];
    edgeAuthHeaders?: Readonly<Record<string, string>>;
    secure?: boolean;
    tlsFingerprint?: string;
    clientName?: GatewayClientName;
    deviceIdentity?: DeviceIdentity | null;
    modelCatalog?: ModelCatalogTarget;
    mode?: GatewayClientMode;
    origin?: string;
    clientDisplayName?: string;
    scopes?: string[];
    caps?: string[];
    onEvent?: (evt: { event?: string; payload?: unknown }) => void;
    beforeConnect?: (server: GatewayServer) => void | Promise<void>;
    connectSignal?: AbortSignal;
    sidecarStartup?: GatewayServerOptions["sidecarStartup"];
    hotReloadRecovery?: GatewayServerOptions["hotReloadRecovery"];
    channelAutostartSuppression?: GatewayServerOptions["channelAutostartSuppression"];
    tryRecoverChannelAutostartSuppression?: GatewayServerOptions["tryRecoverChannelAutostartSuppression"];
  } & ({ port?: number; portClaim?: never } | { port?: never; portClaim: TestPortClaim }),
) {
  const gatewayStartupEnv = captureEnv([
    ...GATEWAY_STARTUP_MUTATED_ENV_KEYS,
    "OPENCLAW_CONFIG_PATH",
  ]);
  let server: Awaited<ReturnType<typeof startGatewayServer>> | undefined;
  let listener: Awaited<ReturnType<typeof reserveGatewayTestListener>> | undefined;
  try {
    await writeFile(params.configPath, `${JSON.stringify(params.cfg, null, 2)}\n`);
    process.env.OPENCLAW_CONFIG_PATH = params.configPath;
    clearRuntimeConfigSnapshot();
    clearConfigCache();
    clearSessionStoreCacheForTest();

    // The retained listener is HTTP-only; TLS must create its own secure server.
    const secureClaim = params.secure
      ? (params.portClaim ??
        (await acquireTestPortBlock({ port: params.port, offsets: [0, 1, 2, 3, 4] })))
      : undefined;
    listener = secureClaim
      ? undefined
      : await reserveGatewayTestListener(params.portClaim ?? params.port);
    const port = secureClaim?.port ?? listener!.port;
    const start = () =>
      startGatewayServer(port, {
        bind: "loopback",
        auth: params.auth ?? { mode: "token", token: params.token },
        controlUiEnabled: false,
        sidecarStartup: params.sidecarStartup,
        hotReloadRecovery: params.hotReloadRecovery,
        channelAutostartSuppression: params.channelAutostartSuppression,
        tryRecoverChannelAutostartSuppression: params.tryRecoverChannelAutostartSuppression,
      });
    const startedServer = secureClaim
      ? await startClaimedGateway(secureClaim, start)
      : await listener!.start(start);
    server = startedServer;
    await params.beforeConnect?.(startedServer);
    const client = await connectGatewayClient({
      url: `${params.secure ? "wss" : "ws"}://127.0.0.1:${port}`,
      token: params.token,
      edgeAuthHeaders: params.edgeAuthHeaders,
      tlsFingerprint: params.tlsFingerprint,
      clientName: params.clientName,
      deviceIdentity: params.deviceIdentity,
      modelCatalog: params.modelCatalog,
      mode: params.mode,
      origin: params.origin,
      clientDisplayName: params.clientDisplayName,
      scopes: params.scopes,
      caps: params.caps,
      onEvent: params.onEvent,
      signal: params.connectSignal,
    });

    return {
      port,
      client,
      server: {
        startupSettled: startedServer.startupSettled,
        close: async (...args: Parameters<typeof startedServer.close>) => {
          // Failed shutdown retains selectors needed by the still-owned server.
          await startedServer.close(...args);
          await listener?.closeUnadopted();
          await params.portClaim?.release();
          gatewayStartupEnv.restore();
        },
      },
    };
  } catch (error) {
    await runQaGatewayFixture(
      async () => {
        throw error;
      },
      async () => {
        if (
          !server &&
          collectNestedErrorCandidates(error).some(
            (candidate) => candidate instanceof GatewayStartupCleanupError,
          )
        ) {
          await listener?.closeUnadopted();
          // Failed kernel cleanup retains selectors, but cannot own an unadopted listener.
          return;
        }
        await server?.close({ reason: "gateway E2E client setup failed" });
        await listener?.closeUnadopted();
        await params.portClaim?.release();
        gatewayStartupEnv.restore();
      },
    );
    throw error;
  }
}
