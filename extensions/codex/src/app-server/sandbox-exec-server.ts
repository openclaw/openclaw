import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import { isIP } from "node:net";
import { embeddedAgentLog } from "openclaw/plugin-sdk/agent-harness-runtime";
import type { PluginRuntime } from "openclaw/plugin-sdk/plugin-runtime";
import type { SandboxContext } from "openclaw/plugin-sdk/sandbox";
import { rejectWebSocketUpgrade } from "openclaw/plugin-sdk/websocket-runtime";
import type { RawData, WebSocket, WebSocketServer } from "ws";
import type { CodexAppServerClient } from "./client.js";
import type { CodexAppServerStartOptions } from "./config.js";
import { getCodexNativeProcessClient } from "./native-process-authority.js";
import type { CodexNativeProcessClient } from "./native-process-authority.js";
import {
  createCodexNodeExecServerDisconnectError,
  startCodexNodeExecServerRelay,
} from "./sandbox-exec-server-node-relay.js";
import { sandboxExecServerRegistry } from "./sandbox-exec-server-registry.js";
import { websocket } from "./sandbox-exec-server.websocket.js";
import { parseRequest } from "./sandbox-exec-server/json-rpc.js";
import type { SandboxChildOwner } from "./sandbox-exec-server/sandbox-child.js";
import { CodexSandboxExecSession } from "./sandbox-exec-server/session.js";
import type {
  CodexNodeExecServerLease,
  OpenClawExecServer,
  OpenClawLeasedExecServer,
  OpenClawNodeExecServer,
} from "./sandbox-exec-server/types.js";
import { codexWebSocketDataToBuffer } from "./websocket-data.js";

export type CodexSandboxExecEnvironment = {
  environmentId: string;
  cwd: string;
};

const CODEX_SANDBOX_EXEC_SERVER_MAX_INBOUND_MESSAGE_BYTES = 100 * 1024 * 1024;
const CODEX_NODE_EXEC_SERVER_MAX_MESSAGE_BYTES = 64 * 1024 * 1024;
const codexNodeExecServerLeases = new WeakMap<
  CodexSandboxExecEnvironment,
  CodexNodeExecServerLease
>();

export async function ensureCodexSandboxExecServerEnvironment(params: {
  client: CodexAppServerClient;
  sandbox: SandboxContext | null;
  runtime?: PluginRuntime;
  appServerStartOptions?: CodexAppServerStartOptions;
  timeoutMs?: number;
  signal?: AbortSignal;
  onExecutionDisconnect?: (error: Error) => void;
  requireProcessAuthority?: boolean;
}): Promise<CodexSandboxExecEnvironment | undefined> {
  if (!params.sandbox?.enabled) {
    return undefined;
  }
  const placementNodeId = readCodexPlacementNodeId(params.sandbox);
  if (!params.sandbox.backend && !placementNodeId) {
    return undefined;
  }
  if (placementNodeId && !params.runtime) {
    throw new Error("Codex node execution requires its active plugin runtime.");
  }
  if (!canExposeLocalExecServerToAppServer(params.appServerStartOptions)) {
    throw new Error(
      "OpenClaw Codex exec-server uses a local loopback URL and cannot be registered with a remote Codex app-server.",
    );
  }
  const { server: execServer, nodeLease } = await acquireOpenClawExecServer({
    ...params,
    sandbox: params.sandbox,
  });
  const processAuthority =
    params.requireProcessAuthority && !("node" in execServer)
      ? getCodexNativeProcessClient(params.client)
      : undefined;
  const processAuthorityPath = processAuthority
    ? `${execServer.authPath}${processAuthority.authPath}`
    : undefined;
  if (!("node" in execServer)) {
    let retained = execServer.clients.get(params.client);
    if (!retained) {
      retained = { unsubscribe: () => {} };
      execServer.clients.set(params.client, retained);
      const ownership = retained;
      const externalProcess =
        params.appServerStartOptions?.transport === "websocket" ||
        params.appServerStartOptions?.transport === "unix";
      ownership.unsubscribe = params.client.addTransportExitHandler(() => {
        ownership.unsubscribe();
        if (externalProcess) {
          return;
        }
        execServer.clients.delete(params.client);
        if (ownership.authorityPath) {
          execServer.processAuthorities?.delete(ownership.authorityPath);
        }
        void closeOpenClawExecServerIfUnused(execServer).catch((error: unknown) => {
          embeddedAgentLog.warn("codex sandbox exec-server client cleanup failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        });
      });
    }
    if (processAuthority && processAuthorityPath) {
      retained.authorityPath = processAuthorityPath;
      (execServer.processAuthorities ??= new Map()).set(processAuthorityPath, processAuthority);
    }
  }
  const environmentId = nodeLease
    ? `openclaw-node-${nodeLease.id}`
    : processAuthority
      ? `${execServer.environmentId}-${processAuthority.id}`
      : execServer.environmentId;
  try {
    const execServerUrl = nodeLease
      ? `${execServer.url}?lease=${nodeLease.id}`
      : processAuthorityPath
        ? new URL(processAuthorityPath, execServer.url).href
        : execServer.url;
    await params.client.request(
      "environment/add",
      {
        environmentId,
        execServerUrl,
      },
      { timeoutMs: params.timeoutMs, signal: params.signal },
    );
  } catch (error) {
    if (nodeLease && "node" in execServer) {
      closeCodexNodeExecServerLease(execServer, nodeLease);
    }
    await releaseOpenClawExecServer(execServer);
    throw error;
  }
  const environment = {
    environmentId,
    cwd: params.sandbox.containerWorkdir,
  };
  if (nodeLease) {
    codexNodeExecServerLeases.set(environment, nodeLease);
  }
  return environment;
}

export async function releaseCodexSandboxExecServerEnvironment(
  sandbox: SandboxContext | null | undefined,
  environment?: CodexSandboxExecEnvironment,
): Promise<void> {
  if (!sandbox?.enabled) {
    return;
  }
  const server = await sandboxExecServerRegistry.servers
    .get(readCodexPlacementNodeId(sandbox) ? sandbox.runtimeId : sandbox)
    ?.catch(() => undefined);
  if (server) {
    const nodeLease = environment && codexNodeExecServerLeases.get(environment);
    if (nodeLease && "node" in server) {
      codexNodeExecServerLeases.delete(environment);
      closeCodexNodeExecServerLease(server, nodeLease);
    }
    await releaseOpenClawExecServer(server);
  }
}

function canExposeLocalExecServerToAppServer(
  startOptions: CodexAppServerStartOptions | undefined,
): boolean {
  if (!startOptions || startOptions.transport !== "websocket") {
    return true;
  }
  if (typeof startOptions.url !== "string") {
    return false;
  }
  const host = URL.parse(startOptions.url)?.hostname.toLowerCase();
  if (!host) {
    return false;
  }
  const ipHost = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  return (
    host === "localhost" ||
    ipHost === "::1" ||
    (isIP(ipHost) === 4 && ipHost.split(".")[0] === "127")
  );
}

async function acquireOpenClawExecServer(params: {
  sandbox: SandboxContext;
  runtime?: PluginRuntime;
  signal?: AbortSignal;
  onExecutionDisconnect?: (error: Error) => void;
}): Promise<{ server: OpenClawLeasedExecServer; nodeLease?: CodexNodeExecServerLease }> {
  const { sandbox, runtime, signal, onExecutionDisconnect } = params;
  const key = readCodexPlacementNodeId(sandbox) ? sandbox.runtimeId : sandbox;
  while (true) {
    let promise = sandboxExecServerRegistry.servers.get(key);
    if (!promise) {
      const created = startOpenClawExecServer(sandbox);
      sandboxExecServerRegistry.servers.set(key, created);
      void created.catch(() => {
        if (sandboxExecServerRegistry.servers.get(key) === created) {
          sandboxExecServerRegistry.servers.delete(key);
        }
      });
      promise = created;
    }
    const server = await promise;
    if (!server.closed && sandboxExecServerRegistry.servers.get(key) === promise) {
      server.refCount += 1;
      if (!("node" in server)) {
        return { server };
      }
      if (!runtime || !signal) {
        await releaseOpenClawExecServer(server);
        throw new Error("Codex node execution requires an active runtime and attempt.");
      }
      try {
        const placementIdentity = readCodexPlacementWorkspaceIdentity(sandbox);
        const channel = await runtime.nodes.openDuplex({
          nodeId: server.node.id,
          command: "codex.exec-server.stdio.v1",
          params: { cwd: sandbox.containerWorkdir, ...placementIdentity },
          sessionKey: sandbox.sessionKey,
          timeoutMs: 0,
          maxMessageBytes: CODEX_NODE_EXEC_SERVER_MAX_MESSAGE_BYTES,
          maxOutstandingDeliveryBytes: CODEX_NODE_EXEC_SERVER_MAX_MESSAGE_BYTES + 2 * 1024 * 1024,
          signal,
        });
        if (
          signal.aborted ||
          server.closed ||
          sandboxExecServerRegistry.servers.get(key) !== promise
        ) {
          channel.close();
          throw new Error("Codex node execution retired before its channel was ready.");
        }
        const nodeLease = {
          id: randomUUID(),
          channel,
          claimed: false,
          closed: false,
          onDisconnected: onExecutionDisconnect,
        };
        server.node.leases.set(nodeLease.id, nodeLease);
        void channel.closed
          .then(
            () => handleClosedCodexNodeExecServerLease(server, nodeLease, { failed: false }),
            (error: unknown) =>
              handleClosedCodexNodeExecServerLease(server, nodeLease, { failed: true, error }),
          )
          .catch((error: unknown) => {
            embeddedAgentLog.warn("codex paired-device exec-server lease cleanup failed", {
              error: error instanceof Error ? error.message : String(error),
            });
          });
        return { server, nodeLease };
      } catch (error) {
        await releaseOpenClawExecServer(server);
        throw error;
      }
    }
  }
}

function startLocalListener() {
  const routes = new Map<string, WebSocketServer>();
  const listener = createServer((_request, response) => {
    response.writeHead(426).end("Upgrade Required");
  });
  listener.on("upgrade", (request, socket, head) => {
    const key = URL.parse(request.url ?? "", "ws://127.0.0.1")?.pathname.split("/", 2)[1];
    const server = key && routes.get(key);
    if (!server) {
      socket.once("error", () => socket.destroy());
      rejectWebSocketUpgrade(socket, { status: 401 });
      return;
    }
    server.handleUpgrade(request, socket, head, (client) => {
      server.emit("connection", client, request);
    });
  });
  listener.listen(0, "127.0.0.1");
  return { listener, routes, ready: once(listener, "listening") };
}

const localListeners = new Map<string, ReturnType<typeof startLocalListener>>();

async function listenForSandbox(runtimeId: string, authPath: string, server: WebSocketServer) {
  let shared = localListeners.get(runtimeId);
  if (!shared) {
    shared = startLocalListener();
    localListeners.set(runtimeId, shared);
  }
  const key = authPath.slice(1);
  shared.routes.set(key, server);
  server.once("close", () => {
    shared.routes.delete(key);
    if (!shared.routes.size) {
      localListeners.delete(runtimeId);
      shared.listener.close();
    }
  });
  try {
    await shared.ready;
  } catch (error) {
    server.close();
    throw error;
  }
  return shared.listener.address();
}

async function startOpenClawExecServer(sandbox: SandboxContext): Promise<OpenClawLeasedExecServer> {
  const backend = sandbox.backend;
  const fsBridge = sandbox.fsBridge;
  const placementNodeId = readCodexPlacementNodeId(sandbox);
  let connection:
    | { kind: "node"; id: string }
    | {
        kind: "sandbox";
        backend: NonNullable<SandboxContext["backend"]>;
        fsBridge: NonNullable<SandboxContext["fsBridge"]>;
      };
  if (placementNodeId) {
    connection = { kind: "node", id: placementNodeId };
  } else {
    if (!backend) {
      throw new Error("OpenClaw sandbox backend is unavailable.");
    }
    if (!fsBridge) {
      throw new Error("Sandbox filesystem bridge is unavailable.");
    }
    connection = { kind: "sandbox", backend, fsBridge };
  }
  const authPath = `/openclaw-${randomUUID()}`;
  const server = new websocket.WebSocketServer({
    ...(placementNodeId ? { host: "127.0.0.1", port: 0 } : { noServer: true }),
    maxPayload:
      connection.kind === "node"
        ? CODEX_NODE_EXEC_SERVER_MAX_MESSAGE_BYTES
        : CODEX_SANDBOX_EXEC_SERVER_MAX_INBOUND_MESSAGE_BYTES,
    verifyClient: ({ req }: { req: IncomingMessage }) => {
      const requestUrl = URL.parse(req.url ?? "", "ws://127.0.0.1");
      return Boolean(
        requestUrl &&
        isExecServerCapabilityPath(execServer, requestUrl.pathname) &&
        (!("node" in execServer) || readClaimableCodexNodeExecServerLease(execServer, requestUrl)),
      );
    },
  });
  if (placementNodeId) {
    await once(server, "listening");
  }
  const address = placementNodeId
    ? server.address()
    : await listenForSandbox(sandbox.runtimeId, authPath, server);
  if (!address || typeof address === "string") {
    throw new Error("OpenClaw Codex exec-server did not bind to a TCP port.");
  }
  const environmentId = `openclaw-sandbox-${randomUUID()}`;
  const url = `ws://127.0.0.1:${address.port}${authPath}`;
  const common = {
    authPath,
    closed: false,
    environmentId,
    refCount: 0,
    url,
    sandbox,
    server,
    children: new Set<SandboxChildOwner>(),
    cleanupTasks: new Set<Promise<void>>(),
  };
  const execServer: OpenClawLeasedExecServer =
    connection.kind === "node"
      ? { ...common, node: { id: connection.id, leases: new Map() } }
      : {
          ...common,
          clients: new Map(),
          backend: connection.backend,
          fsBridge: connection.fsBridge,
          networkIsolated:
            (connection.backend.id === "docker" || connection.backend.id === "podman") &&
            sandbox.docker.network.trim().toLowerCase() === "none",
        };
  const runInContext = AsyncLocalStorage.snapshot();
  server.on("connection", (socket, request) => {
    socket.on("error", (error) => {
      embeddedAgentLog.debug("codex sandbox exec-server websocket failed", { error });
    });
    const requestUrl = URL.parse(request.url ?? "", "ws://127.0.0.1");
    if (!requestUrl || !isExecServerCapabilityPath(execServer, requestUrl.pathname)) {
      socket.close(1008, "unauthorized");
      return;
    }
    if ("node" in execServer) {
      handleNodeConnection(execServer, socket, requestUrl);
      return;
    }
    runInContext(
      handleConnection,
      execServer,
      socket,
      execServer.processAuthorities?.get(requestUrl.pathname),
    );
  });
  embeddedAgentLog.info("codex sandbox exec-server started", {
    environmentId,
    runtimeId: sandbox.runtimeId,
    backendId: sandbox.backendId,
  });
  return execServer;
}

function isExecServerCapabilityPath(
  execServer: OpenClawLeasedExecServer,
  pathname: string,
): boolean {
  return (
    pathname === execServer.authPath ||
    (!("node" in execServer) && execServer.processAuthorities?.has(pathname) === true)
  );
}

async function releaseOpenClawExecServer(execServer: OpenClawLeasedExecServer): Promise<void> {
  if (execServer.closed) {
    return;
  }
  execServer.refCount = Math.max(0, execServer.refCount - 1);
  await closeOpenClawExecServerIfUnused(execServer);
}

async function closeOpenClawExecServerIfUnused(
  execServer: OpenClawLeasedExecServer,
): Promise<void> {
  if (execServer.refCount > 0 || (!("node" in execServer) && execServer.clients.size > 0)) {
    return;
  }
  const key = "node" in execServer ? execServer.sandbox.runtimeId : execServer.sandbox;
  const current = await sandboxExecServerRegistry.servers.get(key)?.catch(() => undefined);
  if (
    execServer.refCount > 0 ||
    execServer.closed ||
    (!("node" in execServer) && execServer.clients.size > 0)
  ) {
    return;
  }
  if (current === execServer) {
    sandboxExecServerRegistry.servers.delete(key);
  }
  await sandboxExecServerRegistry.close(execServer);
}

function readCodexPlacementNodeId(sandbox: SandboxContext): string | undefined {
  if (
    !("placementExecutionMode" in sandbox) ||
    sandbox.placementExecutionMode !== "remote-exec" ||
    !("placementNodeId" in sandbox) ||
    typeof sandbox.placementNodeId !== "string" ||
    !sandbox.placementNodeId
  ) {
    return undefined;
  }
  return sandbox.placementNodeId;
}

export function readCodexPlacementWorkspaceIdentity(sandbox: SandboxContext): {
  environmentId: string;
  sessionId: string;
  ownerEpoch: number;
  sessionKey: string;
} {
  if (
    !("placementEnvironmentId" in sandbox) ||
    !isWorkspaceIdentityString(sandbox.placementEnvironmentId) ||
    !("placementSessionId" in sandbox) ||
    !isWorkspaceIdentityString(sandbox.placementSessionId) ||
    !("placementOwnerEpoch" in sandbox) ||
    typeof sandbox.placementOwnerEpoch !== "number" ||
    !Number.isSafeInteger(sandbox.placementOwnerEpoch) ||
    sandbox.placementOwnerEpoch < 1 ||
    !sandbox.sessionKey ||
    sandbox.sessionKey.trim() !== sandbox.sessionKey
  ) {
    throw new Error("Codex node execution requires its exact placement workspace identity.");
  }
  return {
    environmentId: sandbox.placementEnvironmentId,
    sessionId: sandbox.placementSessionId,
    ownerEpoch: sandbox.placementOwnerEpoch,
    sessionKey: sandbox.sessionKey,
  };
}

function isWorkspaceIdentityString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value;
}

function readClaimableCodexNodeExecServerLease(
  execServer: OpenClawNodeExecServer,
  requestUrl: URL,
): CodexNodeExecServerLease | undefined {
  const leaseId = requestUrl.searchParams.get("lease");
  const lease = leaseId ? execServer.node.leases.get(leaseId) : undefined;
  return lease && !lease.claimed && !lease.closed ? lease : undefined;
}

function handleNodeConnection(
  execServer: OpenClawNodeExecServer,
  socket: WebSocket,
  requestUrl: URL,
): void {
  const lease = readClaimableCodexNodeExecServerLease(execServer, requestUrl);
  if (!lease) {
    socket.close(1008, "execution channel unavailable");
    return;
  }
  lease.claimed = true;
  trackExecServerCleanup(
    execServer,
    startCodexNodeExecServerRelay({ lease, socket }),
    "codex paired-device exec-server relay failed",
  );
}

function closeCodexNodeExecServerLease(
  execServer: OpenClawNodeExecServer,
  lease: CodexNodeExecServerLease,
): void {
  execServer.node.leases.delete(lease.id);
  if (!lease.closed) {
    lease.closed = true;
    lease.closeRelay?.();
    lease.channel.close();
  }
}

function handleClosedCodexNodeExecServerLease(
  execServer: OpenClawNodeExecServer,
  lease: CodexNodeExecServerLease,
  result: { failed: boolean; error?: unknown },
): void {
  if (lease.closed) {
    return;
  }
  if (lease.onChannelClosed) {
    lease.onChannelClosed(result);
    return;
  }
  try {
    lease.onDisconnected?.(
      createCodexNodeExecServerDisconnectError(
        result.failed ? "execution node failed" : "execution node disconnected",
        result.error,
      ),
    );
  } finally {
    closeCodexNodeExecServerLease(execServer, lease);
  }
}

function handleConnection(
  execServer: OpenClawExecServer,
  socket: WebSocket,
  processAuthority?: CodexNativeProcessClient,
): void {
  const session = new CodexSandboxExecSession(
    execServer,
    {
      isOpen: () => socket.readyState === socket.OPEN,
      send: (message) => socket.send(JSON.stringify(message)),
    },
    processAuthority,
  );
  socket.on(
    "message",
    AsyncLocalStorage.bind((data: RawData) => {
      void handleMessage(session, data).catch((error: unknown) => {
        embeddedAgentLog.warn("codex sandbox exec-server message failed", { error });
      });
    }),
  );
  socket.on(
    "close",
    AsyncLocalStorage.bind(() => {
      trackExecServerCleanup(
        execServer,
        session.close(),
        "codex sandbox exec-server socket cleanup failed",
      );
    }),
  );
}

function trackExecServerCleanup(
  execServer: OpenClawLeasedExecServer,
  cleanup: Promise<void>,
  failureMessage: string,
): void {
  execServer.cleanupTasks.add(cleanup);
  void cleanup.then(
    () => execServer.cleanupTasks.delete(cleanup),
    (error: unknown) => {
      execServer.cleanupTasks.delete(cleanup);
      embeddedAgentLog.warn(failureMessage, {
        error: error instanceof Error ? error.message : String(error),
      });
    },
  );
}

async function handleMessage(session: CodexSandboxExecSession, data: RawData): Promise<void> {
  await session.handleRequest(parseRequest(codexWebSocketDataToBuffer(data).toString("utf8")));
}
