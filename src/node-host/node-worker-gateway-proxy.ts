import { randomUUID } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import https from "node:https";
import type { Socket } from "node:net";
import path from "node:path";
import { DEFAULT_PREAUTH_HANDSHAKE_TIMEOUT_MS } from "../../packages/gateway-client/src/timeouts.js";
import { WebSocket, WebSocketServer } from "../../packages/gateway-client/src/websocket.js";
import { WORKER_PROTOCOL_MAX_INFERENCE_PAYLOAD_BYTES } from "../../packages/gateway-protocol/src/schema/worker-inference.js";
import { hasProxyEnvConfigured } from "../infra/net/proxy-env.js";
import { getActiveManagedProxyLoopbackMode } from "../infra/net/proxy/active-proxy-state.js";
import { registerManagedProxyGatewayLoopbackBypass } from "../infra/net/proxy/proxy-lifecycle.js";
import { resolvePreferredOpenClawTmpDir } from "../infra/tmp-openclaw-dir.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { getOrCreatePromise } from "../shared/lazy-promise.js";
import { rejectWebSocketUpgrade } from "../shared/websocket-upgrade-reject.js";
import {
  resolveWorkerConnectionTarget,
  type WorkerConnectionEndpoint,
} from "../worker/worker-connection-endpoint.js";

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

async function listen(
  endpoint: Extract<WorkerConnectionEndpoint, { kind: "websocket" }>,
  env: NodeJS.ProcessEnv,
) {
  const { url, options } = resolveWorkerConnectionTarget(endpoint, env);
  const wire = {
    autoPong: false,
    perMessageDeflate: false,
    maxPayload: WORKER_PROTOCOL_MAX_INFERENCE_PAYLOAD_BYTES,
  };
  const wss = new WebSocketServer({ noServer: true, clientTracking: false, ...wire });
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
      ...wire,
      agent: url.startsWith("wss:") ? https.globalAgent : http.globalAgent,
      signal: AbortSignal.timeout(DEFAULT_PREAUTH_HANDSHAKE_TIMEOUT_MS),
    };
    const remote = new WebSocket(url, request);
    const cancel = () => remote.terminate();
    const failed = () => rejectWebSocketUpgrade(socket, { status: 502 });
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
    socketPath,
    async close() {
      for (const peer of peers) {
        peer.destroy();
      }
      await server[Symbol.asyncDispose]();
    },
  };
}

export class NodeWorkerGatewayProxy {
  private readonly routes = new Map<string, ReturnType<typeof listen>>();
  constructor(private readonly env: NodeJS.ProcessEnv) {}

  async route(endpoint: WorkerConnectionEndpoint): Promise<WorkerConnectionEndpoint> {
    if (
      endpoint.kind !== "websocket" ||
      (!getActiveManagedProxyLoopbackMode() && !hasProxyEnvConfigured(this.env))
    ) {
      return endpoint;
    }
    registerManagedProxyGatewayLoopbackBypass(endpoint.url);
    const { socketPath } = await getOrCreatePromise(
      this.routes,
      JSON.stringify(endpoint),
      () => listen(endpoint, this.env),
      { cacheRejections: false },
    );
    // Released workers accept this two-field endpoint and request / on the private socket.
    return { kind: "unix", socketPath };
  }

  async close() {
    await Promise.all([...this.routes.values()].map(async (route) => (await route).close()));
    this.routes.clear();
  }
}
