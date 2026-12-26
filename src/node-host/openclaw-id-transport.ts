import { once } from "node:events";
import fs from "node:fs/promises";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import type { Connection } from "../../crates/openclaw-iroh-node/index.js";
import {
  formatUnixGatewayUrl,
  isValidUnixGatewaySocketPath,
} from "../../packages/gateway-client/src/unix-target.js";
import { WebSocket, WebSocketServer } from "../../packages/gateway-client/src/websocket.js";
import {
  CLIENT_KEEP_ALIVE_MS,
  decodeWsMessage,
  encodeHead,
  encodeWsMessage,
  HTTP_STREAM_IDLE_TIMEOUT_MS,
  MAX_FRAME_BYTES,
  MAX_HEAD_FRAME_BYTES,
  MAX_HTTP_DATA_FRAME_BYTES,
  parseResponseHead,
  STREAM_RESET,
  ed25519SignerFromSeed,
  type HeaderPair,
  type TunnelRequestHead,
} from "../../packages/openclaw-id-protocol/src/index.js";
import { resolveStateDir } from "../config/paths.js";
import { loadIrohBinding } from "../gateway/openclaw-id/tunnel-child/addon.js";
import {
  FrameReader,
  writeDataFrames,
  writeFrame,
} from "../gateway/openclaw-id/tunnel-child/frames.js";
import { loadOrCreateEndpointKey } from "../gateway/openclaw-id/tunnel-child/keyfile.js";
import { registerSecretValueForRedaction } from "../logging/secret-redaction-registry.js";
import { NodeTunnelConnection } from "./openclaw-id-connection.js";
import {
  assessNodeDescriptor,
  nodeDiscoveryCall,
  NodeDiscoveryError,
  OpenClawIdNodeRemovedError,
} from "./openclaw-id-discovery.js";
import {
  sameNodeHostOpenClawIdScope,
  type NodeHostOpenClawIdTarget,
} from "./openclaw-id-target.js";
import { admitNodeV2 } from "./openclaw-id-v2-channel.js";
import { refreshNodeV2Route } from "./openclaw-id-v2-enrollment.js";
import { loadNodeV2Identity } from "./openclaw-id-v2-identity.js";

export async function loadNodeTunnelKey(stateDir = resolveStateDir()): Promise<Buffer> {
  return (await loadOrCreateEndpointKey(path.join(stateDir, "node-openclaw-id", "endpoint.key")))
    .key;
}

function requestHeaders(raw: string[]): HeaderPair[] {
  const pairs: HeaderPair[] = [];
  for (let i = 0; i < raw.length; i += 2) {
    pairs.push([raw[i]!, raw[i + 1]!]);
  }
  return pairs;
}

export async function startNodeTunnelTransport(options: {
  target: NodeHostOpenClawIdTarget;
  readTarget: () => Promise<NodeHostOpenClawIdTarget>;
  persistTarget: (
    next: NodeHostOpenClawIdTarget,
    expected: NodeHostOpenClawIdTarget,
  ) => Promise<unknown>;
  stateDir?: string;
  directAddrs?: string[];
  onTerminal: (error: Error) => void;
  onRefusal: (error: Error) => void;
}) {
  if (process.platform === "win32") {
    throw new Error("Labs OpenClaw ID node transport currently requires Unix sockets");
  }
  const binding = loadIrohBinding();
  const identity =
    options.target.v === 2 ? await loadNodeV2Identity(options.target, options.stateDir) : undefined;
  const key = identity ? await identity.endpointKey() : await loadNodeTunnelKey(options.stateDir);
  const signer = identity
    ? undefined
    : await ed25519SignerFromSeed(key).catch((error: unknown) => {
        key.fill(0);
        throw error;
      });
  const endpoint = await binding
    .bind({
      secretKey: key,
      relayUrl: options.target.relayUrl,
      ipTransports: true,
      keepAliveMs: CLIENT_KEEP_ALIVE_MS,
    })
    .finally(() => key.fill(0));
  if (identity && identity.peerKey !== `iroh:${endpoint.id()}`) {
    await endpoint.close();
    throw new Error("Unexpected OpenClaw ID node endpoint; re-join this node");
  }
  let refresh = Promise.resolve();
  let persistenceFailure: Error | undefined;
  let lastRefusal: string | undefined;
  const session = new NodeTunnelConnection({
    endpoint,
    resolveTarget: (signal) => {
      const result = refresh.then(async () => {
        signal.throwIfAborted();
        if (persistenceFailure) {
          throw persistenceFailure;
        }
        const target = await options.readTarget();
        if (!sameNodeHostOpenClawIdScope(options.target, target)) {
          throw new Error("OpenClaw ID node target changed; restart the node host");
        }
        const persist = async (next: NodeHostOpenClawIdTarget) => {
          try {
            await options.persistTarget(next, target);
          } catch (error) {
            persistenceFailure = new Error(
              "Cannot save OpenClaw ID authority; repair node state and restart before reconnecting",
              { cause: error },
            );
            options.onTerminal(persistenceFailure);
            throw persistenceFailure;
          }
        };
        if (target.v === 2 && identity) {
          const verified = await refreshNodeV2Route(target, signal);
          signal.throwIfAborted();
          const next = { ...target, route: verified.route.checkpoint };
          await persist(next);
          signal.throwIfAborted();
          return {
            serverKey: verified.route.serverKey,
            relayUrl: target.relayUrl,
            admit: (conn: Connection, channelSignal: AbortSignal) =>
              admitNodeV2(conn, channelSignal, identity, next, verified),
          };
        }
        if (target.v === 2 || !signer) {
          throw new Error("OpenClaw ID node target version changed");
        }
        const raw = await nodeDiscoveryCall({
          origin: target.discoveryUrl,
          signer,
          clawId: target.pin.claw_id,
          endpoint: "getNodeDescriptor",
          signal,
        });
        const assessed = await assessNodeDescriptor(raw, {
          hostname: target.hostname,
          pin: target.pin,
          discoveryUrl: target.discoveryUrl,
          relayUrl: target.relayUrl,
          stored: target.freshness,
          peerKey: `iroh:${endpoint.id()}`,
        });
        signal.throwIfAborted();
        await persist(assessed.target);
        if (assessed.error) {
          throw assessed.error;
        }
        signal.throwIfAborted();
        return {
          serverKey: assessed.target.evidence.binding.body.k_srv,
          relayUrl: assessed.target.relayUrl,
        };
      });
      refresh = result.then(
        () => {
          lastRefusal = undefined;
        },
        (error: unknown) => {
          if (
            !signal.aborted &&
            !persistenceFailure &&
            error instanceof Error &&
            !(error instanceof OpenClawIdNodeRemovedError) &&
            error.message !== lastRefusal
          ) {
            lastRefusal = error.message;
            options.onRefusal(
              error instanceof NodeDiscoveryError && error.code === "forbidden"
                ? new Error(
                    "Discovery does not list this node for the claw; retrying. If the owner removed this node, re-join it with a new link.",
                  )
                : error,
            );
          }
        },
      );
      return result;
    },
    directAddrs: options.directAddrs,
    onTerminal: options.onTerminal,
  });
  const socketName = "gateway.sock";
  let dir = await fs.mkdtemp(path.join(os.tmpdir(), "oc-node-"));
  const maxSocketBytes = process.platform === "linux" ? 108 : 103;
  let socketPath = path.join(dir, socketName);
  if (Buffer.byteLength(socketPath) > maxSocketBytes || !isValidUnixGatewaySocketPath(socketPath)) {
    await fs.rmdir(dir);
    dir = await fs.mkdtemp("/tmp/oc-node-");
    socketPath = path.join(dir, socketName);
  }
  await fs.chmod(dir, 0o700);
  registerSecretValueForRedaction(socketPath);
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_FRAME_BYTES,
    perMessageDeflate: false,
  });
  const open = async (head: TunnelRequestHead) => {
    const conn = await session.connection();
    const stream = await conn.openBi();
    const reader = new FrameReader(stream.recv);
    await writeFrame(stream.send, encodeHead(head));
    const next = async (limit?: number) => {
      const frame = await reader.next(limit);
      return frame;
    };
    return { ...stream, next };
  };
  const server = http.createServer((req, res) => {
    res.setTimeout(HTTP_STREAM_IDLE_TIMEOUT_MS, () => res.destroy());
    void (async () => {
      const stream = await open({
        kind: "http",
        method: req.method ?? "GET",
        path: req.url ?? "/",
        headers: requestHeaders(req.rawHeaders),
      });
      const abort = new AbortController();
      const cancel = () => {
        abort.abort();
        void stream.recv.stop(STREAM_RESET.bad_request).catch(() => {});
        void stream.send.reset(STREAM_RESET.bad_request).catch(() => {});
      };
      res.once("close", cancel);
      if (res.destroyed) {
        cancel();
        return;
      }
      let completed = false;
      const sent = (async () => {
        for await (const chunk of req) {
          await writeDataFrames(stream.send, Buffer.from(chunk));
        }
        await stream.send.finish();
      })();
      void sent.catch(() => {
        if (!completed) {
          res.destroy();
        }
      });
      try {
        const frame = await stream.next(MAX_HEAD_FRAME_BYTES);
        if (!frame) {
          throw new Error("missing tunnel response HEAD");
        }
        const head = parseResponseHead(frame);
        if (!("headers" in head)) {
          throw new Error("unexpected WebSocket response");
        }
        res.writeHead(head.status, head.headers.flat());
        for (
          let data = await stream.next(MAX_HTTP_DATA_FRAME_BYTES);
          data !== null;
          data = await stream.next(MAX_HTTP_DATA_FRAME_BYTES)
        ) {
          if (!res.write(data)) {
            await once(res, "drain", { signal: abort.signal });
          }
        }
        completed = true;
        res.end();
      } finally {
        cancel();
        if (!req.complete) {
          res.once("finish", () => req.destroy());
        }
      }
    })().catch(() => {
      if (!res.headersSent) {
        res.writeHead(502);
        res.end("OpenClaw ID tunnel unavailable");
      } else {
        res.destroy();
      }
    });
  });
  server.on("upgrade", (req, socket, upgradeHead) => {
    socket.on("error", () => {});
    void (async () => {
      const stream = await open({
        kind: "ws",
        path: req.url ?? "/",
        headers: requestHeaders(req.rawHeaders),
        protocols: [],
      });
      const cancel = () => {
        void stream.recv.stop(STREAM_RESET.bad_request).catch(() => {});
        void stream.send.reset(STREAM_RESET.bad_request).catch(() => {});
      };
      socket.once("close", cancel);
      if (socket.destroyed) {
        cancel();
        return;
      }
      const frame = await stream.next(MAX_HEAD_FRAME_BYTES);
      if (!frame) {
        throw new Error("missing tunnel response HEAD");
      }
      const head = parseResponseHead(frame);
      if (socket.destroyed) {
        cancel();
        return;
      }
      if (head.status !== 101) {
        socket.end(
          `HTTP/1.1 ${head.status} Tunnel refused\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`,
        );
        cancel();
        return;
      }
      wss.handleUpgrade(req, socket, upgradeHead, (ws) => {
        socket.off("close", cancel);
        let tail = Promise.resolve();
        let queued = 0;
        ws.on("error", cancel);
        ws.on("message", (data, binary) => {
          if (++queued >= 16) {
            ws.pause();
          }
          const bytes = Array.isArray(data)
            ? Buffer.concat(data)
            : data instanceof ArrayBuffer
              ? Buffer.from(data)
              : data;
          tail = tail
            .then(() =>
              writeFrame(
                stream.send,
                encodeWsMessage({ op: binary ? "binary" : "text", data: bytes }),
              ),
            )
            .catch(() => ws.terminate())
            .finally(() => {
              if (--queued < 4) {
                ws.resume();
              }
            });
        });
        ws.on("close", (code, reason) => {
          if (code === 1006) {
            cancel();
            return;
          }
          tail = tail
            .then(async () => {
              await writeFrame(
                stream.send,
                encodeWsMessage({ op: "close", code, reason: reason.toString() }),
              );
              await stream.send.finish();
            })
            .catch(cancel);
        });
        void (async () => {
          for (let data = await stream.next(); data !== null; data = await stream.next()) {
            const message = decodeWsMessage(data);
            if (message.op === "close") {
              const code = message.code;
              if (
                code !== null &&
                ((code >= 1000 && code <= 1003) ||
                  (code >= 1007 && code <= 1014) ||
                  (code >= 3000 && code <= 4999))
              ) {
                ws.close(code, message.reason);
              } else {
                ws.close();
              }
              return;
            }
            if (ws.readyState !== WebSocket.OPEN) {
              continue;
            }
            await new Promise<void>((resolve, reject) => {
              ws.send(message.data, { binary: message.op === "binary" }, (error) =>
                error ? reject(error) : resolve(),
              );
            });
          }
          ws.terminate();
        })().catch(() => ws.terminate());
      });
    })().catch(() => socket.destroy());
  });
  try {
    server.listen(socketPath);
    await once(server, "listening");
    await fs.chmod(socketPath, 0o600);
  } catch (error) {
    await session.close();
    server.close();
    await fs.rm(dir, { recursive: true, force: true });
    throw error;
  }
  const url = formatUnixGatewayUrl(socketPath);
  return {
    url,
    formatDiagnostic(message: string): string {
      const kind = session.pathKind();
      const route = kind === "direct" ? "direct" : kind === "relay" ? "relayed" : "not connected";
      const target = `${options.target.hostname} via OpenClaw ID (${route})`;
      return message.replaceAll(url, target).replaceAll(socketPath, target);
    },
    peerKey: `iroh:${endpoint.id()}`,
    async close() {
      for (const ws of wss.clients) {
        ws.terminate();
      }
      server.closeAllConnections();
      await session.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
      wss.close();
      await fs.rm(dir, { recursive: true, force: true });
    },
  };
}
