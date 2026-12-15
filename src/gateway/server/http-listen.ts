import type { Server as HttpServer } from "node:http";
import { GatewayLockError } from "../../infra/gateway-lock.js";
import { sleep } from "../../utils.js";

const EADDRINUSE_MAX_RETRIES = 20;
const EADDRINUSE_RETRY_INTERVAL_MS = 500;

async function closeServerQuietly(httpServer: HttpServer): Promise<void> {
  await new Promise<void>((resolve) => {
    try {
      httpServer.close(() => resolve());
    } catch {
      resolve();
    }
  });
}

const LAUNCHER_REPLY_TIMEOUT_MS = 5_000;

function launcherListenerKey(bindHost: string, port: number): string | undefined {
  // Only a launcher that holds listeners sets this; ephemeral ports cannot be matched again.
  return process.env.OPENCLAW_LAUNCHER_LISTENERS === "1" && process.send && port > 0
    ? `${bindHost}:${port}`
    : undefined;
}

/** Listens on the socket the release launcher kept open for this address, if it has one. */
async function adoptLauncherListener(
  server: HttpServer,
  bindHost: string,
  port: number,
): Promise<boolean> {
  const key = launcherListenerKey(bindHost, port);
  if (!key) {
    return false;
  }
  const handle = await new Promise<unknown>((resolve) => {
    const done = (value: unknown) => {
      clearTimeout(timer);
      process.off("message", onMessage);
      resolve(value);
    };
    const onMessage = (message: unknown, value: unknown) => {
      const reply = message as { type?: unknown; key?: unknown; held?: unknown } | null;
      if (reply?.type === "openclaw.listener" && reply.key === key) {
        done(reply.held ? value : undefined);
      }
    };
    const timer = setTimeout(() => done(undefined), LAUNCHER_REPLY_TIMEOUT_MS);
    process.on("message", onMessage);
    process.send?.({ type: "openclaw.listener.take", key });
  });
  if (!handle) {
    return false;
  }
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(handle, () => {
      server.off("error", reject);
      resolve();
    });
  });
  heldServers.add(server);
  return true;
}

const heldServers = new Set<HttpServer>();
const closing = new WeakMap<HttpServer, Promise<void>>();

/** Closes a listener once; later callers wait for the same close and its open connections. */
export function closeHttpServerOnce(server: HttpServer): Promise<void> {
  let promise = closing.get(server);
  if (!promise) {
    promise = new Promise<void>((resolve, reject) => {
      server.close((err) => (err ? reject(err) : resolve()));
    });
    void promise.catch(() => undefined);
    closing.set(server, promise);
  }
  return promise;
}

/**
 * Stops accepting on listeners the release launcher also holds, so that connections arriving
 * during shutdown queue for the next Gateway instead of being answered with 503.
 */
export function stopAcceptingOnHeldListeners(): void {
  for (const server of heldServers) {
    server.closeIdleConnections?.();
    void closeHttpServerOnce(server);
  }
  heldServers.clear();
}

function holdListenerInLauncher(server: HttpServer, bindHost: string, port: number): void {
  const key = launcherListenerKey(bindHost, port);
  // Node exposes the raw socket only here. Sending it (not the server) keeps the launcher
  // from accepting connections itself.
  // oxlint-disable-next-line no-underscore-dangle -- Node has no public accessor for the handle.
  const handle = (server as unknown as { _handle?: unknown })._handle;
  if (!key || !handle) {
    return;
  }
  try {
    process.send?.({ type: "openclaw.listener.hold", key }, handle as never, { keepOpen: true });
    heldServers.add(server);
  } catch {
    // A runtime that cannot send this handle keeps the usual restart behaviour.
  }
}

export async function listenGatewayHttpServer(params: {
  httpServer: HttpServer;
  bindHost: string;
  port: number;
  retryEaddrinuse?: boolean;
  serviceName?: string;
  endpointScheme?: "http" | "https" | "ws" | "wss";
}) {
  const {
    httpServer,
    bindHost,
    port,
    retryEaddrinuse = true,
    serviceName = "gateway",
    endpointScheme = "ws",
  } = params;
  if (await adoptLauncherListener(httpServer, bindHost, port)) {
    return;
  }
  const maxRetries = retryEaddrinuse ? EADDRINUSE_MAX_RETRIES : 0;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      await new Promise<void>((resolve, reject) => {
        const onError = (err: NodeJS.ErrnoException) => {
          httpServer.off("listening", onListening);
          reject(err);
        };
        const onListening = () => {
          httpServer.off("error", onError);
          resolve();
        };
        httpServer.once("error", onError);
        httpServer.once("listening", onListening);
        try {
          httpServer.listen(port, bindHost);
        } catch (error) {
          httpServer.off("error", onError);
          httpServer.off("listening", onListening);
          throw error;
        }
      });
      holdListenerInLauncher(httpServer, bindHost, port);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === "EADDRINUSE" && attempt < maxRetries) {
        await closeServerQuietly(httpServer);
        await sleep(EADDRINUSE_RETRY_INTERVAL_MS);
        continue;
      }
      if (code === "EADDRINUSE") {
        throw new GatewayLockError(
          `another ${serviceName} instance is already listening on ${endpointScheme}://${bindHost}:${port}`,
          err,
        );
      }
      throw new GatewayLockError(
        `failed to bind ${serviceName} socket on ${endpointScheme}://${bindHost}:${port}: ${String(err)}`,
        err,
      );
    }
  }
}
