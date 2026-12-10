import { randomUUID } from "node:crypto";
import { once } from "node:events";
import http from "node:http";
import https from "node:https";
import type { Socket } from "node:net";
import path from "node:path";
import type { CloudflareAccessCredentials } from "../../packages/gateway-client/src/cloudflare-access.js";
import { DEFAULT_PREAUTH_HANDSHAKE_TIMEOUT_MS } from "../../packages/gateway-client/src/timeouts.js";
import { parseUnixGatewayUrl } from "../../packages/gateway-client/src/unix-target.js";
import { GatewayWebSocketTlsPinError } from "../../packages/gateway-client/src/websocket-transport.js";
import { WebSocket, WebSocketServer } from "../../packages/gateway-client/src/websocket.js";
import { WORKER_PUBLIC_INGRESS_PATH } from "../../packages/gateway-protocol/src/schema/worker-admission.js";
import { WORKER_PROTOCOL_MAX_INFERENCE_PAYLOAD_BYTES } from "../../packages/gateway-protocol/src/schema/worker-inference.js";
import { registerManagedProxyGatewayLoopbackBypass } from "../infra/net/proxy/proxy-lifecycle.js";
import { resolvePreferredOpenClawTmpDir } from "../infra/tmp-openclaw-dir.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { createSubsystemLogger } from "../logging/subsystem.js";
import { rejectWebSocketUpgrade } from "../shared/websocket-upgrade-reject.js";
import {
  parseWorkerConnectionEndpoint,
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

export function resolveWorkerConnectionEndpoint(params: {
  gatewayUrl?: string;
  gatewayTlsFingerprint?: string;
  gatewayCloudflareAccess?: CloudflareAccessCredentials;
}): WorkerConnectionEndpoint {
  if (!params.gatewayUrl) {
    throw new Error("node worker gateway connection unavailable");
  }
  const unix = parseUnixGatewayUrl(params.gatewayUrl);
  if (unix) {
    return { kind: "unix", socketPath: unix.socketPath, path: WORKER_PUBLIC_INGRESS_PATH };
  }
  const endpointUrl = new URL(params.gatewayUrl);
  if (endpointUrl.protocol !== "ws:" && endpointUrl.protocol !== "wss:") {
    throw new Error("node worker gateway connection must use WebSocket transport");
  }
  const basePath = endpointUrl.pathname.replace(/\/$/u, "");
  endpointUrl.pathname = `${basePath}${WORKER_PUBLIC_INGRESS_PATH}`;
  endpointUrl.search = "";
  endpointUrl.hash = "";
  const endpoint = parseWorkerConnectionEndpoint({
    kind: "websocket",
    url: endpointUrl.toString(),
    ...(endpointUrl.protocol === "wss:" && params.gatewayTlsFingerprint
      ? { tlsFingerprint: params.gatewayTlsFingerprint }
      : {}),
    ...(params.gatewayCloudflareAccess ? { cloudflareAccess: params.gatewayCloudflareAccess } : {}),
  });
  if (!endpoint) {
    throw new Error("node worker gateway connection could not form a worker endpoint");
  }
  return endpoint;
}

function connectNodeWorkerGatewayUpstream(
  endpoint: Extract<WorkerConnectionEndpoint, { kind: "websocket" }>,
  env: NodeJS.ProcessEnv,
) {
  registerManagedProxyGatewayLoopbackBypass(endpoint.url);
  const { url, options } = resolveWorkerConnectionTarget(endpoint, env);
  const proxyId = randomUUID();
  const started = performance.now();
  let previous = started;
  const recordPhase = (phase: string) => {
    const now = performance.now();
    log.debug("Worker Gateway proxy phase", {
      proxyId,
      phase,
      atMs: Date.now(),
      elapsedMs: now - started,
      durationMs: now - previous,
    });
    previous = now;
  };
  // ws supplies a direct dialer by default. Select the host agent, not a worker-side proxy policy.
  const request = {
    ...options,
    autoPong: false,
    maxPayload: WORKER_PROTOCOL_MAX_INFERENCE_PAYLOAD_BYTES,
    agent: url.startsWith("wss:") ? https.globalAgent : http.globalAgent,
    signal: AbortSignal.timeout(DEFAULT_PREAUTH_HANDSHAKE_TIMEOUT_MS),
    // Node omits the peer certificate on resumed TLS sessions; pins need the certificate.
    ...(endpoint.tlsFingerprint ? { session: Buffer.alloc(0) } : {}),
    finishRequest: (req: http.ClientRequest, websocket: WebSocket) => {
      req.once("socket", (socket) => {
        socket.once("lookup", () => recordPhase("upstream-dns"));
        socket.once("connect", () => recordPhase("upstream-tcp"));
        socket.once("secureConnect", () => recordPhase("upstream-tls"));
      });
      if (options.finishRequest) {
        options.finishRequest(req, websocket);
      } else {
        req.end();
      }
    },
  };
  const remote = new WebSocket(url, request);
  remote.once("upgrade", () => recordPhase("upstream-upgrade"));
  const ready = new Promise<void>((resolve, reject) => {
    remote.once("error", (error) => {
      reject(error);
    });
    remote.once("close", () => {
      reject(new Error("worker upstream closed before adoption"));
    });
    remote.once("open", () => {
      recordPhase("upstream-open");
      // Preserve any first frame until the worker's local handshake has an owner.
      remote.pause();
      resolve();
    });
  });
  void ready.catch(() => undefined);
  return { remote, ready, proxyId };
}

type NodeWorkerGatewayUpstream = ReturnType<typeof connectNodeWorkerGatewayUpstream>;

/** Owns unauthenticated dials until a launch takes them or workspace retention releases them. */
export class NodeWorkerGatewayUpstreams {
  private readonly pending = new Map<
    string,
    { endpoint: string; upstream: NodeWorkerGatewayUpstream; timer: NodeJS.Timeout }
  >();
  private closed = false;

  constructor(private readonly env?: NodeJS.ProcessEnv) {}

  prepare(generation: string, endpoint: WorkerConnectionEndpoint) {
    if (!this.env || this.closed || endpoint.kind !== "websocket" || this.pending.has(generation)) {
      return;
    }
    try {
      const upstream = connectNodeWorkerGatewayUpstream(endpoint, this.env);
      const timer = setTimeout(() => this.release(generation), 5_000);
      timer.unref();
      this.pending.set(generation, { endpoint: JSON.stringify(endpoint), upstream, timer });
    } catch {
      log.debug("Worker upstream preparation unavailable; launch will dial its Gateway");
    }
  }

  take(generation: string, endpoint: WorkerConnectionEndpoint) {
    const entry = this.pending.get(generation);
    if (!entry) {
      return undefined;
    }
    clearTimeout(entry.timer);
    this.pending.delete(generation);
    if (
      entry.endpoint === JSON.stringify(endpoint) &&
      entry.upstream.remote.readyState <= WebSocket.OPEN
    ) {
      return entry.upstream;
    }
    entry.upstream.remote.terminate();
    return undefined;
  }

  retain(namespace: string, generations: ReadonlySet<string>) {
    for (const generation of this.pending.keys()) {
      if (generation.startsWith(namespace + "/") && !generations.has(generation)) {
        this.release(generation);
      }
    }
  }

  close() {
    this.closed = true;
    for (const generation of this.pending.keys()) {
      this.release(generation);
    }
  }

  private release(generation: string) {
    const entry = this.pending.get(generation);
    if (!entry) {
      return;
    }
    clearTimeout(entry.timer);
    this.pending.delete(generation);
    entry.upstream.remote.terminate();
  }
}

export async function openNodeWorkerGatewayProxy(
  endpoint: WorkerConnectionEndpoint,
  env: NodeJS.ProcessEnv,
  preparedUpstream?: NodeWorkerGatewayUpstream,
) {
  if (endpoint.kind !== "websocket") {
    return undefined;
  }
  let upstream = preparedUpstream;
  let proxyId = upstream?.proxyId;
  let pinError: GatewayWebSocketTlsPinError | undefined;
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
    const next = upstream ?? connectNodeWorkerGatewayUpstream(endpoint, env);
    upstream = undefined;
    proxyId = next.proxyId;
    remotes.add(next.remote);
    next.remote.once("close", () => remotes.delete(next.remote));
    void next.ready.catch((error: unknown) => {
      if (error instanceof GatewayWebSocketTlsPinError) {
        pinError = error;
      }
    });
    return next;
  };
  // The upgrade carries no worker identity. Authentication stays in the worker's hello frame.
  let prepared: NodeWorkerGatewayUpstream | undefined;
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
  try {
    await once(server.listen(socketPath), "listening");
    prepared = connect();
  } catch (error) {
    upstream?.remote.terminate();
    server.close();
    throw error;
  }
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
