import { createLazyRuntimeModule } from "openclaw/plugin-sdk/lazy-runtime";
import type {
  OpenClawPluginService,
  OpenClawPluginServiceContext,
} from "openclaw/plugin-sdk/plugin-entry";
import type { CodexAppServerClient } from "./client.js";
import type { CodexAppServerRuntimeOptions, CodexPluginConfig } from "./config-contracts.js";

const loadConfigRuntime = createLazyRuntimeModule(() => import("./config-runtime.js"));
const loadConfigParsing = createLazyRuntimeModule(() => import("./config-parsing.js"));
const loadSharedClient = createLazyRuntimeModule(() => import("./shared-client.js"));
const loadRuntimeEnv = createLazyRuntimeModule(() => import("openclaw/plugin-sdk/runtime-env"));
const loadClient = createLazyRuntimeModule(() => import("./client.js"));

const INITIAL_RECONNECT_DELAY_MS = 1_000;
const MAX_RECONNECT_DELAY_MS = 30_000;

type CodexAppServerConnectionHealthServiceOptions = {
  getPluginConfig: () => unknown;
  getRuntimeConfig: () => OpenClawPluginServiceContext["config"] | undefined;
};

export function createCodexAppServerConnectionHealthService(
  options: CodexAppServerConnectionHealthServiceOptions,
): OpenClawPluginService {
  let abortController: AbortController | undefined;
  let monitor: Promise<void> | undefined;
  const run = async (ctx: OpenClawPluginServiceContext, signal: AbortSignal) => {
    const { resolveCodexAppServerRuntimeOptions } = await loadConfigRuntime();
    const { readCodexPluginConfig } = await loadConfigParsing();
    let consecutiveFailures = 0;

    while (!signal.aborted) {
      let pluginConfig: CodexPluginConfig;
      let runtime: CodexAppServerRuntimeOptions;
      let config: OpenClawPluginServiceContext["config"];
      try {
        pluginConfig = readCodexPluginConfig(options.getPluginConfig());
        config = options.getRuntimeConfig() ?? ctx.config;
        runtime = resolveCodexAppServerRuntimeOptions({ pluginConfig, config });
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
      const { sleepWithAbort } = await loadRuntimeEnv();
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
        await sleepWithAbort(reconnectDelayMs, signal, { ref: false }).catch(() => undefined);
      }
    }
  };

  return {
    id: "codex-app-server-connection-health",
    start(ctx) {
      if (abortController) {
        return;
      }
      abortController = new AbortController();
      monitor = run(ctx, abortController.signal);
    },
    async stop() {
      abortController?.abort();
      await monitor;
      monitor = undefined;
      abortController = undefined;
    },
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
