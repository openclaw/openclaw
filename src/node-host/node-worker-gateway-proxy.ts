import { randomUUID } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import https from "node:https";
import type { Socket } from "node:net";
import path from "node:path";
import { DEFAULT_PREAUTH_HANDSHAKE_TIMEOUT_MS } from "../../packages/gateway-client/src/timeouts.js";
import { GatewayWebSocketTlsPinError } from "../../packages/gateway-client/src/websocket-transport.js";
import { WebSocket, WebSocketServer } from "../../packages/gateway-client/src/websocket.js";
import { WORKER_PROTOCOL_MAX_INFERENCE_PAYLOAD_BYTES } from "../../packages/gateway-protocol/src/schema/worker-inference.js";
import { hasProxyEnvConfigured } from "../infra/net/proxy-env.js";
import { getActiveManagedProxyLoopbackMode } from "../infra/net/proxy/active-proxy-state.js";
import { registerManagedProxyGatewayLoopbackBypass } from "../infra/net/proxy/proxy-lifecycle.js";
import { resolvePreferredOpenClawTmpDir } from "../infra/tmp-openclaw-dir.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { rejectWebSocketUpgrade } from "../shared/websocket-upgrade-reject.js";
import type { WorkerLaunchDescriptor } from "../worker/launch-descriptor.js";
import {
  resolveWorkerConnectionTarget,
  type WorkerConnectionEndpoint,
} from "../worker/worker-connection-endpoint.js";
import { buildWorkerProcessTurn } from "../worker/worker-process-protocol.js";
import { nodeWorkerLaunchSecrets } from "./node-worker-child-secrets.js";
import type { NodeWorkerTerminalOutcome } from "./node-worker-launch-observation.js";
import { createNodeWorkerCredentialScrubber } from "./node-worker-output.js";
import type {
  NodeWorkerActiveTurn,
  NodeWorkerChildLifecycleOptions,
  NodeWorkerRunningChild,
} from "./node-worker-supervisor-ownership.js";

/** Forward messages without changing their opcode or reading ahead of a blocked peer. */
function forward(from: WebSocket, to: WebSocket) {
  let pending = 0;
  from.on("message", (data, binary) => {
    from.pause();
    pending++;
    to.send(data, { binary }, (error) => {
      if (error) {
        from.terminate();
      } else if (--pending === 0) {
        from.resume();
      }
    });
  });
  from.on("ping", (data) => to.ping(data));
  from.on("pong", (data) => to.pong(data));
  from.once("error", () => to.terminate());
  from.once("close", (code, reason) => {
    if (code === 1006) {
      to.terminate();
    } else {
      to.close(code === 1005 ? undefined : code, reason);
    }
  });
}

export async function openNodeWorkerGatewayProxy(
  endpoint: WorkerConnectionEndpoint,
  env: NodeJS.ProcessEnv,
) {
  if (
    endpoint.kind !== "websocket" ||
    (!getActiveManagedProxyLoopbackMode() && !hasProxyEnvConfigured(env))
  ) {
    return undefined;
  }
  registerManagedProxyGatewayLoopbackBypass(endpoint.url);
  let pinError: GatewayWebSocketTlsPinError | undefined;
  const { url, options } = resolveWorkerConnectionTarget(endpoint, env);
  const wss = new WebSocketServer({
    noServer: true,
    clientTracking: false,
    autoPong: false,
    perMessageDeflate: false,
    maxPayload: WORKER_PROTOCOL_MAX_INFERENCE_PAYLOAD_BYTES,
  });
  const server = http.createServer((_req, res) => res.writeHead(404).end());
  const peers = new Set<Socket>();
  server.on("connection", (socket) => {
    peers.add(socket);
    socket.once("close", () => peers.delete(socket));
  });
  server.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    if (req.url !== "/") {
      rejectWebSocketUpgrade(socket, { status: 404 });
      return;
    }
    // ws supplies a direct dialer by default. Select the host agent, not a worker-side proxy policy.
    const request = {
      ...options,
      autoPong: false,
      perMessageDeflate: false,
      maxPayload: WORKER_PROTOCOL_MAX_INFERENCE_PAYLOAD_BYTES,
      agent: url.startsWith("wss:") ? https.globalAgent : http.globalAgent,
      signal: AbortSignal.timeout(DEFAULT_PREAUTH_HANDSHAKE_TIMEOUT_MS),
    };
    const remote = new WebSocket(url, request);
    const cancel = () => remote.terminate();
    const failed = (error: Error) => {
      if (error instanceof GatewayWebSocketTlsPinError) {
        pinError = error;
        // Released workers recognize this as terminal. The node retains the certificate diagnosis.
        wss.handleUpgrade(req, socket, head, (local) => {
          local.on("error", () => local.terminate());
          local.close(1008, "invalid-handshake");
        });
      } else {
        rejectWebSocketUpgrade(socket, { status: 502 });
      }
    };
    socket.once("end", cancel);
    socket.once("close", cancel);
    remote.once("error", failed);
    remote.once("open", () => {
      wss.handleUpgrade(req, socket, head, (local) => {
        // ws now owns both handshakes, including the parser's buffered first frame.
        remote.off("error", failed);
        socket.off("end", cancel);
        socket.off("close", cancel);
        forward(local, remote);
        forward(remote, local);
      });
    });
  });
  const name = "wp-" + randomUUID();
  const socketPath =
    process.platform === "win32"
      ? "\\\\.\\pipe\\" + name
      : path.join(resolvePreferredOpenClawTmpDir(), name);
  registerSecretValueForRedaction(socketPath);
  await once(server.listen(socketPath), "listening");
  return {
    endpoint: { kind: "unix" as const, socketPath },
    get pinError() {
      return pinError;
    },
    close: () => {
      server.close();
      for (const peer of peers) {
        peer.destroy();
      }
    },
  };
}

export function createNodeWorkerTurnRouter(env: NodeJS.ProcessEnv | undefined) {
  return async (
    active: NodeWorkerRunningChild,
    turn: NodeWorkerActiveTurn,
    descriptor: WorkerLaunchDescriptor,
    secrets: string[],
  ): Promise<WorkerLaunchDescriptor> => {
    const proxy = env && (await openNodeWorkerGatewayProxy(descriptor.connectionEndpoint, env));
    if (!proxy) {
      return descriptor;
    }
    turn.gatewayProxy = proxy;
    void turn.done.then(proxy.close);
    Object.assign(
      active.scrubber,
      createNodeWorkerCredentialScrubber([...secrets, proxy.endpoint.socketPath]),
    );
    return { ...descriptor, connectionEndpoint: proxy.endpoint };
  };
}

export function buildRoutedNodeWorkerProcessTurn(
  descriptor: WorkerLaunchDescriptor,
  idleRetention: boolean,
  assertWorkspaceCurrent?: () => void,
) {
  return buildWorkerProcessTurn(descriptor, idleRetention, Boolean(assertWorkspaceCurrent), true);
}

export function withNodeWorkerGatewayPinError(
  active: NodeWorkerRunningChild,
  outcome: NodeWorkerTerminalOutcome,
): NodeWorkerTerminalOutcome {
  const pinError = active.turn?.gatewayProxy?.pinError;
  return pinError && outcome.state === "failed"
    ? { ...outcome, errorText: pinError.message }
    : outcome;
}

export function registerNodeWorkerTurnSecrets(
  descriptor: WorkerLaunchDescriptor,
  options: Pick<
    NodeWorkerChildLifecycleOptions,
    "nativeInferenceSnapshot" | "managedIdentityTransport"
  >,
): string[] {
  const secrets = nodeWorkerLaunchSecrets(
    descriptor,
    options.nativeInferenceSnapshot,
    options.managedIdentityTransport,
  );
  for (const secret of secrets) {
    registerSecretValueForRedaction(secret);
  }
  return secrets;
}
