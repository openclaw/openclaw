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
import { registerManagedProxyGatewayLoopbackBypass } from "../infra/net/proxy/proxy-lifecycle.js";
import { resolvePreferredOpenClawTmpDir } from "../infra/tmp-openclaw-dir.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { rejectWebSocketUpgrade } from "../shared/websocket-upgrade-reject.js";
import {
  resolveWorkerConnectionTarget,
  type WorkerConnectionEndpoint,
} from "../worker/worker-connection-endpoint.js";

const log = createSubsystemLogger("node/worker");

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
  if (endpoint.kind !== "websocket") {
    return undefined;
  }
  registerManagedProxyGatewayLoopbackBypass(endpoint.url);
  const proxyId = randomUUID();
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
  const remotes = new Set<WebSocket>();
  const connect = () => {
    // ws supplies a direct dialer by default. Select the host agent, not a worker-side proxy policy.
    const request = {
      ...options,
      autoPong: false,
      maxPayload: WORKER_PROTOCOL_MAX_INFERENCE_PAYLOAD_BYTES,
      agent: url.startsWith("wss:") ? https.globalAgent : http.globalAgent,
      signal: AbortSignal.timeout(DEFAULT_PREAUTH_HANDSHAKE_TIMEOUT_MS),
    };
    const remote = new WebSocket(url, request);
    remotes.add(remote);
    const ready = new Promise<void>((resolve, reject) => {
      remote.once("error", (error) => {
        if (error instanceof GatewayWebSocketTlsPinError) {
          pinError = error;
        }
        reject(error);
      });
      remote.once("close", () => {
        remotes.delete(remote);
        reject(new Error("worker upstream closed before adoption"));
      });
      remote.once("open", () => {
        log.debug("Worker Gateway proxy phase", {
          proxyId,
          phase: "upstream-open",
          atMs: Date.now(),
        });
        // Preserve any first frame until the worker's local handshake has an owner.
        remote.pause();
        resolve();
      });
    });
    void ready.catch(() => undefined);
    return { remote, ready };
  };
  // The upgrade carries no worker identity. Authentication stays in the worker's hello frame.
  let prepared: ReturnType<typeof connect> | undefined;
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
    const { remote, ready } = prepared ?? connect();
    prepared = undefined;
    const cancel = () => remote.terminate();
    const failed = (error: Error) => {
      if (socket.destroyed) {
        return;
      }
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
    void ready.then(() => {
      if (socket.destroyed || remote.readyState !== WebSocket.OPEN) {
        remote.terminate();
        failed(new Error("worker upstream closed before adoption"));
        return;
      }
      wss.handleUpgrade(req, socket, head, (local) => {
        log.debug("Worker Gateway proxy phase", {
          proxyId,
          phase: "upstream-adopted",
          atMs: Date.now(),
        });
        // ws now owns both handshakes, including the parser's buffered first frame.
        socket.off("end", cancel);
        socket.off("close", cancel);
        forward(local, remote);
        forward(remote, local);
        remote.resume();
      });
    }, failed);
  });
  const name = "wp-" + randomUUID();
  const socketPath =
    process.platform === "win32"
      ? "\\\\.\\pipe\\" + name
      : path.join(resolvePreferredOpenClawTmpDir(), name);
  registerSecretValueForRedaction(socketPath);
  await once(server.listen(socketPath), "listening");
  prepared = connect();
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
      for (const remote of remotes) {
        remote.terminate();
      }
    },
  };
}
