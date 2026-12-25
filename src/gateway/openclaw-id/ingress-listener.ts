import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs/promises";
import http, { type IncomingMessage, type Server as HttpServer } from "node:http";
import type { Duplex } from "node:stream";
import {
  INGRESS_HEADERS,
  isIrohEndpointKey,
  syntheticPeerAddress,
} from "../../../packages/openclaw-id-protocol/src/index.js";
import { markGatewayIngressTransport } from "../ingress-attribution.js";
import { isTunnelApiRequest } from "./tunnel-api.js";
import { TUNNEL_CHANNEL_ID_HEADER as channelHeader } from "./tunnel-ipc.js";
import type { OpenClawIdTunnelPrincipal } from "./tunnel-principal.js";

export type ResolveBrowserChannel = (
  id: number,
  peer: string,
) => OpenClawIdTunnelPrincipal | undefined;

export type OpenClawIdIngressListener = {
  socketPath: string;
  proxyToken: string;
  close(): Promise<void>;
};

type IngressLogger = { warn: (message: string) => void };

export type TunnelApiHandler = (
  req: IncomingMessage,
  res: http.ServerResponse,
  peerKey: string,
) => Promise<void>;

export async function startOpenClawIdIngressListener(params: {
  socketPath: string;
  gatewayServer: () => HttpServer | undefined;
  log: IngressLogger;
  handleApi?: TunnelApiHandler;
  channel?: ResolveBrowserChannel;
}): Promise<OpenClawIdIngressListener> {
  const proxyToken = randomBytes(32).toString("base64url");
  const expected = Buffer.from(proxyToken);

  const admit = async (req: IncomingMessage): Promise<string | undefined> => {
    const token = req.headers[INGRESS_HEADERS.proxyToken];
    const peerKey = req.headers[INGRESS_HEADERS.peerKey];
    if (
      typeof token !== "string" ||
      token.length !== expected.length ||
      !timingSafeEqual(Buffer.from(token), expected) ||
      !isIrohEndpointKey(peerKey)
    ) {
      params.log.warn("openclaw-id: refused an ingress request without a valid proxy token");
      return undefined;
    }
    const rawId = req.headers[channelHeader];
    const channel = params.channel;
    const id = Number(rawId);
    if (
      channel ? !Number.isSafeInteger(id) || id < 1 || String(id) !== rawId : rawId !== undefined
    ) {
      return undefined;
    }
    const principal = channel?.(id, peerKey);
    if (channel && principal?.peerKey !== peerKey) {
      return undefined;
    }
    const resolveChannel = channel
      ? () => (channel(id, peerKey) === principal ? principal : undefined)
      : undefined;
    const clientIp = await syntheticPeerAddress(peerKey);
    if (resolveChannel && !resolveChannel()) {
      return undefined;
    }
    stripContractHeaders(req);
    markGatewayIngressTransport(req, {
      kind: "openclaw-id-tunnel",
      peerKey,
      clientIp,
      ...(resolveChannel ? { resolveChannel } : {}),
    });
    return peerKey;
  };

  const server = http.createServer();
  server.on("request", (req, res) => {
    void admit(req).then((peerKey) => {
      const ok = peerKey !== undefined;
      if (ok && params.handleApi && isTunnelApiRequest(req)) {
        params.handleApi(req, res, peerKey).catch((error: unknown) => {
          params.log.warn(`openclaw-id: tunnel API request failed: ${String(error)}`);
          if (!res.headersSent) {
            res.writeHead(500, { connection: "close" });
          }
          res.end();
        });
        return;
      }
      const gateway = params.gatewayServer();
      if (!ok || !gateway) {
        res.writeHead(ok ? 503 : 403, { connection: "close" }).end();
        return;
      }
      gateway.emit("request", req, res);
    });
  });
  server.on("upgrade", (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.once("error", () => socket.destroy());
    void admit(req).then((peerKey) => {
      const ok = peerKey !== undefined;
      const gateway = params.gatewayServer();
      if (!ok || !gateway) {
        socket.end(
          `HTTP/1.1 ${ok ? "503 Service Unavailable" : "403 Forbidden"}\r\nConnection: close\r\n\r\n`,
        );
        return;
      }
      gateway.emit("upgrade", req, socket, head);
    });
  });
  await listenPrivateSocket(server, params.socketPath);
  return {
    socketPath: params.socketPath,
    proxyToken,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

function stripContractHeaders(req: IncomingMessage): void {
  const names = new Set<string>([
    INGRESS_HEADERS.proxyToken,
    INGRESS_HEADERS.peerKey,
    channelHeader,
  ]);
  const distinct = req.headersDistinct;
  for (const name of names) {
    delete req.headers[name];
    delete distinct[name];
  }
  const raw = req.rawHeaders;
  const kept: string[] = [];
  for (let i = 0; i + 1 < raw.length; i += 2) {
    if (!names.has(raw[i]!.toLowerCase())) {
      kept.push(raw[i]!, raw[i + 1]!);
    }
  }
  raw.splice(0, raw.length, ...kept);
}

async function listenPrivateSocket(server: HttpServer, socketPath: string): Promise<void> {
  if (process.platform !== "win32") {
    const dir = socketPath.slice(0, socketPath.lastIndexOf("/"));
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await fs.chmod(dir, 0o700);
    await fs.rm(socketPath, { force: true });
  }
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.off("error", reject);
      resolve();
    });
  });
  if (process.platform !== "win32") {
    await fs.chmod(socketPath, 0o600);
  }
}
