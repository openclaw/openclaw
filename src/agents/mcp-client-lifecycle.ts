import {
  InsufficientScopeError,
  ProtocolError,
  SdkHttpError,
  UnauthorizedError,
  type Client,
  type Transport,
} from "@modelcontextprotocol/client";
import { racePromiseWithAbortSignal } from "../infra/abort-signal.js";
import { logWarn } from "../logger.js";
import { settlesWithin } from "../shared/settle-within.js";
import { isMcpRequestTimeoutError } from "./mcp-error.js";
import {
  McpSseSessionExpiredError,
  OpenClawSSEClientTransport,
  OpenClawStreamableHTTPClientTransport,
} from "./mcp-http-transport.js";
import { OpenClawStdioClientTransport } from "./mcp-stdio-transport.js";
import { recordAgentCleanupFailure } from "./run-cleanup-timeout.js";

type LifecycleSession = {
  client: Pick<Client, "close">;
  transport: Transport & { terminateSession?: () => Promise<void> };
  transportType: "stdio" | "sse" | "streamable-http";
  detachStderr?: () => void;
  onCleanupError?: (error: unknown) => void;
};

class McpClientConnectTimeoutError extends Error {}

export function isMcpConnectTimeout(error: unknown): boolean {
  return (
    error instanceof McpClientConnectTimeoutError ||
    (error instanceof Error && error.cause instanceof McpClientConnectTimeoutError)
  );
}

export function isMcpHttpSessionExpired(
  session: Pick<LifecycleSession, "transport" | "transportType">,
  error: unknown,
): boolean {
  if (session.transportType === "sse") {
    return (
      session.transport instanceof OpenClawSSEClientTransport &&
      error instanceof McpSseSessionExpiredError
    );
  }
  return (
    session.transportType === "streamable-http" &&
    session.transport instanceof OpenClawStreamableHTTPClientTransport &&
    session.transport.sessionId !== undefined &&
    error instanceof SdkHttpError &&
    (error.status === 404 ||
      (error.status === 400 &&
        /\b(?:invalid session|no valid session id provided|server not initialized)\b/i.test(
          String(error.data.text),
        )))
  );
}

export function shouldValidateMcpHttpSessionAfterError(
  session: Pick<LifecycleSession, "transport" | "transportType">,
  error: unknown,
): boolean {
  return (
    session.transportType === "streamable-http" &&
    session.transport instanceof OpenClawStreamableHTTPClientTransport &&
    session.transport.sessionId !== undefined &&
    !(error instanceof ProtocolError) &&
    !(error instanceof InsufficientScopeError) &&
    !(error instanceof UnauthorizedError) &&
    !isMcpRequestTimeoutError(error) &&
    !(error instanceof SdkHttpError && error.status < 500)
  );
}

export function isMcpHttpStatusError(error: unknown): boolean {
  return (
    error instanceof SdkHttpError ||
    error instanceof InsufficientScopeError ||
    error instanceof UnauthorizedError
  );
}

export function isMcpProtocolError(error: unknown): boolean {
  return error instanceof ProtocolError;
}

export async function connectMcpClient(params: {
  client: Pick<Client, "connect" | "close">;
  transport: Transport;
  timeoutMs: number;
  signal?: AbortSignal;
}): Promise<void> {
  const deadline = AbortSignal.timeout(params.timeoutMs);
  const signal = params.signal ? AbortSignal.any([params.signal, deadline]) : deadline;
  try {
    await racePromiseWithAbortSignal(
      (async () => {
        const { client } = params;
        const close = client.close;
        client.close = () => {
          const closing = close.call(client);
          void closing.catch(() => recordAgentCleanupFailure());
          return closing;
        };
        try {
          await client.connect(params.transport, {
            signal,
            timeout: params.timeoutMs,
            maxTotalTimeout: params.timeoutMs,
          });
        } finally {
          client.close = close;
        }
      })(),
      signal,
      () => (signal.reason instanceof Error ? signal.reason : new Error("MCP startup aborted")),
    );
  } catch (error) {
    if (deadline.aborted || isMcpRequestTimeoutError(error)) {
      await disposeMcpClient(
        {
          client: params.client,
          transport: params.transport,
          transportType:
            params.transport instanceof OpenClawStdioClientTransport
              ? "stdio"
              : params.transport instanceof OpenClawStreamableHTTPClientTransport
                ? "streamable-http"
                : "sse",
        },
        Math.min(params.timeoutMs, 1_000),
      );
      throw new McpClientConnectTimeoutError(
        `MCP server connection timed out after ${params.timeoutMs}ms`,
        { cause: error },
      );
    }
    throw error;
  }
}

export function getMcpStdioLaunchHint(
  transport: Transport,
  error: unknown,
  diagnostic: string,
): string | undefined {
  return transport instanceof OpenClawStdioClientTransport
    ? transport.launchFailureHint(error, diagnostic)
    : undefined;
}

export async function ensureMcpSessionConnected(
  session: {
    client: Pick<Client, "connect" | "close">;
    transport: Transport;
    serverName: string;
    retiring: boolean;
    connected: boolean;
    connectPromise?: Promise<void>;
  },
  connectionTimeoutMs: number,
): Promise<void> {
  if (session.retiring) {
    throw new Error(`bundle-mcp server "${session.serverName}" is retiring`);
  }
  if (session.connected) {
    return;
  }
  session.connectPromise ??= connectMcpClient({
    client: session.client,
    transport: session.transport,
    timeoutMs: connectionTimeoutMs,
  })
    .catch((error: unknown) => {
      if (error instanceof McpClientConnectTimeoutError) {
        throw new Error(
          `MCP server "${session.serverName}" timed out: did not complete initialize within ${connectionTimeoutMs / 1_000}s`,
          { cause: error },
        );
      }
      throw error;
    })
    .then(() => {
      session.connected = true;
    })
    .finally(() => {
      session.connectPromise = undefined;
    });
  await session.connectPromise;
}

export async function disposeMcpClient(
  session: LifecycleSession,
  timeoutMs = 5_000,
): Promise<"closed" | "uncertain"> {
  let failed = false;
  const markFailed = () => {
    failed = true;
    recordAgentCleanupFailure();
  };
  const ignoreCloseFailure = async (close: () => void | PromiseLike<unknown>) => {
    try {
      await close();
    } catch (error) {
      const firstFailure = !failed;
      markFailed();
      if (firstFailure) {
        try {
          session.onCleanupError?.(error);
        } catch {}
      }
    }
  };
  try {
    const remote = (async () => {
      if (session.transportType === "streamable-http") {
        try {
          const termination = session.transport.terminateSession?.();
          if (termination && !(await settlesWithin(termination, timeoutMs))) {
            logWarn(
              "bundle-mcp: remote session termination did not settle in time; continuing local cleanup",
            );
          }
        } catch {
          logWarn(
            "bundle-mcp: remote session termination was not confirmed; continuing local cleanup",
          );
        }
      }
    })();
    const graceful = (async () => {
      await ignoreCloseFailure(() => session.transport.close());
      await ignoreCloseFailure(() => session.client.close());
    })();
    const [closed] = await Promise.all([settlesWithin(graceful, timeoutMs), remote]);
    if (closed) {
      return failed ? "uncertain" : "closed";
    }
    const { transport } = session;
    const closeTransport =
      session.transportType === "stdio" && transport instanceof OpenClawStdioClientTransport
        ? () => transport.forceClose()
        : () => transport.close();
    const forced = await settlesWithin(
      Promise.all([
        graceful,
        ignoreCloseFailure(closeTransport),
        ignoreCloseFailure(() => session.client.close()),
      ]),
      timeoutMs,
    );
    if (!forced) {
      markFailed();
    }
    return failed ? "uncertain" : "closed";
  } finally {
    session.detachStderr?.();
  }
}
