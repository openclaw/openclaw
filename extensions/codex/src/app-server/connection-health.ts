import { selectCurrentPluginConfig } from "openclaw/plugin-sdk/config-contracts";
import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import type {
  OpenClawPluginServiceContextV2,
  OpenClawPluginServiceV2,
} from "openclaw/plugin-sdk/plugin-entry";
import type { CodexAppServerClient } from "./client.js";
import type { CodexAppServerRuntimeOptions, CodexPluginConfig } from "./config-contracts.js";

const loadConfigRuntime = createLazyRuntimeModule(() => import("./config-runtime.js"));
const loadConfigParsing = createLazyRuntimeModule(() => import("./config-parsing.js"));
const loadSharedClient = createLazyRuntimeModule(() => import("./shared-client.js"));
const loadClient = createLazyRuntimeModule(() => import("./client.js"));

const INITIAL_RECONNECT_DELAY_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 30_000;

type CodexAppServerConnectionHealthServiceOptions = {
  getRuntimeConfig: () => OpenClawPluginServiceContextV2["config"];
};

export function createCodexAppServerConnectionHealthService(
  options: CodexAppServerConnectionHealthServiceOptions,
): OpenClawPluginServiceV2 {
  const start = (ctx: OpenClawPluginServiceContextV2) => {
    const { scheduler } = ctx;
    const { signal } = scheduler;
    let consecutiveFailures = 0;
    const schedule = (delayMs: number) =>
      scheduler.schedule({ id: "connect", delayMs, run: connect });
    const connect = async () => {
      const { resolveCodexAppServerRuntimeOptions } = await loadConfigRuntime();
      const { readCodexPluginConfig } = await loadConfigParsing();
      if (signal.aborted) {
        return;
      }
      let config: OpenClawPluginServiceContextV2["config"];
      let pluginConfig: CodexPluginConfig;
      let runtime: CodexAppServerRuntimeOptions;
      try {
        config = options.getRuntimeConfig();
        pluginConfig = readCodexPluginConfig(selectCurrentPluginConfig(config));
        runtime = resolveCodexAppServerRuntimeOptions({ pluginConfig });
      } catch (error) {
        if (!signal.aborted) {
          const message = error instanceof Error ? error.message : String(error);
          ctx.logger.error(
            `codex app-server remote WebSocket configuration is invalid; update the configuration before reconnecting: ${message}`,
          );
        }
        return;
      }
      if (runtime.start.transport !== "websocket") {
        return;
      }

      const { getLeasedSharedCodexAppServerClient, releaseLeasedSharedCodexAppServerClient } =
        await loadSharedClient();
      const { isUnsupportedCodexAppServerVersionError } = await loadClient();
      if (signal.aborted) {
        return;
      }
      let leasedClient: CodexAppServerClient | undefined;
      try {
        leasedClient = await getLeasedSharedCodexAppServerClient({
          pluginConfig,
          config,
          timeoutMs: runtime.requestTimeoutMs,
          abandonSignal: signal,
        });
        if (signal.aborted) {
          return;
        }

        consecutiveFailures = 0;
        ctx.logger.info("codex app-server remote WebSocket connection is healthy");
        await waitForCodexAppServerClose(leasedClient, signal);
        if (!signal.aborted) {
          ctx.logger.warn("codex app-server remote WebSocket disconnected; reconnecting");
        }
      } catch (error) {
        if (!signal.aborted) {
          const message = error instanceof Error ? error.message : String(error);
          if (
            isPermanentCodexAppServerConnectionFailure(
              error,
              isUnsupportedCodexAppServerVersionError,
            )
          ) {
            ctx.logger.error(
              `codex app-server remote WebSocket requires an authentication or version update; not retrying: ${message}`,
            );
            return;
          }
          consecutiveFailures += 1;
          ctx.logger.warn(`codex app-server remote WebSocket connection failed: ${message}`);
        }
      } finally {
        if (leasedClient) {
          releaseLeasedSharedCodexAppServerClient(leasedClient);
        }
      }

      if (!signal.aborted) {
        const exponentialDelayMs = Math.min(
          INITIAL_RECONNECT_DELAY_MS * 2 ** Math.max(0, consecutiveFailures - 1),
          MAX_RECONNECT_DELAY_MS,
        );
        const reconnectDelayMs = Math.min(
          Math.round(exponentialDelayMs * (0.75 + Math.random() * 0.5)),
          MAX_RECONNECT_DELAY_MS,
        );
        schedule(reconnectDelayMs);
      }
    };
    schedule(0);
  };

  return {
    apiVersion: 2,
    id: "codex-app-server-connection-health",
    start,
    stop: (ctx) => ctx.scheduler.stop(),
  };
}

function isPermanentCodexAppServerConnectionFailure(
  error: unknown,
  isUnsupportedCodexAppServerVersionError: typeof import("./client.js").isUnsupportedCodexAppServerVersionError,
): boolean {
  const seen = new Set<Error>();
  let current = error;

  while (current instanceof Error && !seen.has(current)) {
    seen.add(current);
    if (isUnsupportedCodexAppServerVersionError(current)) {
      return true;
    }

    const status =
      "statusCode" in current
        ? current.statusCode
        : "status" in current
          ? current.status
          : undefined;
    if (
      status === 401 ||
      status === 403 ||
      /^Unexpected server response: (?:401|403)\b/u.test(current.message)
    ) {
      return true;
    }

    const data = "data" in current ? current.data : undefined;
    if (data && typeof data === "object" && "statusCode" in data) {
      if (data.statusCode === 401 || data.statusCode === 403) {
        return true;
      }
    }
    current = current.cause;
  }

  return false;
}

function waitForCodexAppServerClose(
  client: CodexAppServerClient,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted || client.getCloseError()) {
      resolve();
      return;
    }

    const finish = () => {
      removeCloseHandler();
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const removeCloseHandler = client.addCloseHandler(finish);
    signal.addEventListener("abort", finish, { once: true });
  });
}
