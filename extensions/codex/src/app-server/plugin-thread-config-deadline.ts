import {
  AgentHarnessPreflightError,
  embeddedAgentLog,
  type EmbeddedRunAttemptParams,
} from "openclaw/plugin-sdk/agent-harness-runtime";
/** Enforces one bounded startup budget across Codex plugin config discovery. */
import {
  defaultCodexAppInventoryCache,
  type CodexAppInventoryCache,
} from "./app-inventory-cache.js";
import type { CodexAppServerClient } from "./client.js";
import {
  resolveCodexPluginsPolicy,
  type CodexPluginConfig,
  type ResolvedCodexPluginsPolicy,
} from "./config.js";
import { disableCodexPluginThreadConfig } from "./dynamic-tool-build.js";
import {
  resolveRecoverableCodexPluginConfigKeys,
  type CodexPluginRuntimeRequest,
} from "./plugin-inventory.js";
import {
  defaultCodexPluginMetadataCache,
  type CodexPluginMetadataCache,
} from "./plugin-metadata-cache.js";
import {
  createCodexPluginThreadAppInventoryRequest,
  resolveCodexPluginThreadAppCacheKey,
} from "./plugin-thread-app-admission.js";
import {
  buildCodexPluginThreadConfig,
  buildCodexPluginThreadConfigTimeoutFallback,
  shouldBuildCodexPluginThreadConfig,
  type CodexPluginThreadConfig,
} from "./plugin-thread-config.js";
import {
  intersectCodexPluginThreadConfigWithScheduledAuthority,
  readCurrentCodexScheduledAppPolicy,
} from "./scheduled-app-authority.js";
import { withAbortableTimeout } from "./timeout.js";

const CODEX_PLUGIN_THREAD_CONFIG_MAX_TIMEOUT_MS = 60_000;
const CODEX_PLUGIN_THREAD_CONFIG_TIMEOUT_DIVISOR = 4;
const CODEX_PLUGIN_THREAD_CONFIG_MIN_TIMEOUT_MS = 100;

type CodexPluginThreadConfigDeadlineRequest = (
  method: string,
  params: unknown,
  options: { timeoutMs: number; signal: AbortSignal },
) => Promise<unknown>;

type BuildCodexPluginThreadConfigWithinDeadlineParams = Omit<
  Parameters<typeof buildCodexPluginThreadConfig>[0],
  "request"
> & {
  requestTimeoutMs: number;
  signal: AbortSignal;
  request: CodexPluginThreadConfigDeadlineRequest;
  failClosedOnTimeout?: boolean;
  transform?: (
    config: CodexPluginThreadConfig,
    request: CodexPluginRuntimeRequest,
  ) => Promise<CodexPluginThreadConfig>;
};

class CodexPluginThreadConfigDeadlineError extends Error {
  constructor() {
    super("Codex plugin thread config deadline elapsed");
    this.name = "CodexPluginThreadConfigDeadlineError";
  }
}

/** Resolves the plugin policy state reused throughout app-server startup. */
export function resolveCodexPluginThreadConfigStartupPolicy(params: {
  pluginConfig: CodexPluginConfig;
  nativeToolSurfaceEnabled: boolean;
  hostedAppsSupported?: boolean;
  scheduledRuntimeAuthority?: EmbeddedRunAttemptParams["scheduledRuntimeAuthority"];
}) {
  const pluginThreadConfigRequired =
    params.hostedAppsSupported === false ||
    Boolean(params.scheduledRuntimeAuthority) ||
    !params.nativeToolSurfaceEnabled ||
    shouldBuildCodexPluginThreadConfig(params.pluginConfig);
  // Restricted runs disable the native apps feature without inventory discovery.
  const pluginThreadConfigPluginConfig =
    params.hostedAppsSupported !== false &&
    (params.nativeToolSurfaceEnabled || params.scheduledRuntimeAuthority)
      ? params.pluginConfig
      : disableCodexPluginThreadConfig(params.pluginConfig);
  const resolvedPluginPolicy = pluginThreadConfigRequired
    ? resolveCodexPluginsPolicy(pluginThreadConfigPluginConfig)
    : undefined;
  return {
    pluginThreadConfigRequired,
    pluginThreadConfigPluginConfig,
    resolvedPluginPolicy,
    enabledPluginConfigKeys: resolvedPluginPolicy
      ? resolvedPluginPolicy.pluginPolicies
          .filter((plugin) => plugin.enabled)
          .map((plugin) => plugin.configKey)
          .toSorted()
      : undefined,
  };
}

/** Builds plugin config without allowing sequential RPC timeouts to consume the turn. */
async function buildCodexPluginThreadConfigWithinDeadline(
  params: BuildCodexPluginThreadConfigWithinDeadlineParams,
): Promise<CodexPluginThreadConfig> {
  const { requestTimeoutMs, signal, request, failClosedOnTimeout, transform, ...buildParams } =
    params;
  signal.throwIfAborted();
  const timeoutMs = resolveCodexPluginThreadConfigTimeoutMs(requestTimeoutMs);
  // One deadline owns the whole config build; every RPC gets only the remaining
  // budget so discovery cannot consume one full request timeout per call.
  // Use the monotonic clock so NTP adjustments or sleep resumes cannot stretch
  // or shrink the budget while request timers (also monotonic) are in flight.
  const deadlineMs = performance.now() + timeoutMs;
  const searchDeadlineMs = deadlineMs - timeoutMs / 2;
  let requestTimedOut = false;
  const boundedRequest: CodexPluginRuntimeRequest = async (method, requestParams) => {
    signal.throwIfAborted();
    const search = method === "plugin/search";
    const remainingTimeoutMs = (search ? searchDeadlineMs : deadlineMs) - performance.now();
    if (requestTimedOut || remainingTimeoutMs <= 0) {
      throw new CodexPluginThreadConfigDeadlineError();
    }
    try {
      return await request(method, requestParams, { timeoutMs: remainingTimeoutMs, signal });
    } catch (error) {
      // Inventory readers absorb failures. Preserve timeout evidence before they
      // turn it into missing apps, even if the monotonic clock trails the request timer.
      requestTimedOut ||= !search && isCodexPluginThreadConfigTimeoutError(error);
      throw error;
    }
  };
  try {
    return await withAbortableTimeout({
      signal,
      timeoutMs,
      promise: (async () => {
        const config = await buildCodexPluginThreadConfig({
          ...buildParams,
          searchDeadlineMs,
          request: boundedRequest,
        });
        const result = transform ? await transform(config, boundedRequest) : config;
        // Inventory readers can absorb an RPC timeout into an unavailable result.
        if (requestTimedOut || performance.now() >= deadlineMs) {
          throw new CodexPluginThreadConfigDeadlineError();
        }
        return result;
      })(),
      timeoutMessage: "Codex plugin thread config deadline elapsed",
      createTimeoutError: () => new CodexPluginThreadConfigDeadlineError(),
    });
  } catch (error) {
    if (
      signal.aborted ||
      (!requestTimedOut &&
        !isCodexPluginThreadConfigTimeoutError(error) &&
        performance.now() < deadlineMs)
    ) {
      throw error;
    }
    if (failClosedOnTimeout) {
      throw new AgentHarnessPreflightError(
        `Codex app policy verification exceeded its ${timeoutMs} ms startup budget. No app tools were executed. Retry after Codex app inventory is responsive.`,
      );
    }
    return buildCodexPluginThreadConfigTimeoutFallback({
      pluginConfig: buildParams.pluginConfig,
      appCacheKey: buildParams.appCacheKey,
      message: `Codex plugin discovery exceeded its ${timeoutMs} ms startup budget; plugin apps were disabled for this turn.`,
    });
  }
}

/** Creates the recovery metadata and bounded builder used by thread startup. */
export function createCodexPluginThreadConfigStartupProvider(params: {
  inputFingerprint: string | undefined;
  enabledPluginConfigKeys: string[] | undefined;
  policy: ResolvedCodexPluginsPolicy | undefined;
  requestTimeoutMs: number;
  signal: AbortSignal;
  pluginConfig?: unknown;
  client: Pick<CodexAppServerClient, "request">;
  configCwd?: string;
  appCache?: CodexAppInventoryCache;
  appCacheKey: string;
  metadataCache?: CodexPluginMetadataCache;
  scheduledRuntimeAuthority?: EmbeddedRunAttemptParams["scheduledRuntimeAuthority"];
  nativeToolSurfaceEnabled?: boolean;
  diagnosticContext?: Pick<EmbeddedRunAttemptParams, "runId" | "sessionId">;
}) {
  const {
    client,
    policy,
    inputFingerprint,
    enabledPluginConfigKeys,
    appCache,
    metadataCache: configuredMetadataCache,
    nativeToolSurfaceEnabled,
    diagnosticContext,
    ...buildParams
  } = params;
  const metadataCache = configuredMetadataCache ?? defaultCodexPluginMetadataCache;
  const pluginDetailCache = new Map<string, unknown>();
  return {
    enabled: true,
    // The bound context stores admitted apps only; native config owns excluded
    // app IDs and tool/link overrides that can change between turns.
    requiresCurrentPolicyCheck: Boolean(policy?.enabled || params.scheduledRuntimeAuthority),
    inputFingerprint,
    enabledPluginConfigKeys,
    accountAppRecoveryEnabled: policy?.allowAllPlugins,
    recoverablePluginConfigKeys: policy
      ? resolveRecoverableCodexPluginConfigKeys({
          policy,
          metadataCache,
          appCacheKey: params.appCacheKey,
          configCwd: params.configCwd,
        })
      : undefined,
    build: async (buildOptions?: { threadId?: string }) => {
      const config = await buildCodexPluginThreadConfigWithinDeadline({
        ...buildParams,
        threadId: buildOptions?.threadId,
        appCache: appCache ?? defaultCodexAppInventoryCache,
        metadataCache,
        pluginDetailCache,
        failClosedOnTimeout: Boolean(params.scheduledRuntimeAuthority),
        transform: params.scheduledRuntimeAuthority
          ? async (builtConfig, request) =>
              intersectCodexPluginThreadConfigWithScheduledAuthority(
                builtConfig,
                params.scheduledRuntimeAuthority,
                await readCurrentCodexScheduledAppPolicy({
                  request,
                  configCwd: params.configCwd,
                  threadId: buildOptions?.threadId,
                  appInventory: (appCache ?? defaultCodexAppInventoryCache).read({
                    key: resolveCodexPluginThreadAppCacheKey({
                      appCacheKey: params.appCacheKey,
                      threadId: buildOptions?.threadId,
                    }),
                    request: createCodexPluginThreadAppInventoryRequest({
                      appCacheKey: params.appCacheKey,
                      request,
                      threadId: buildOptions?.threadId,
                    }),
                    suppressRefresh: true,
                  }).snapshot?.apps,
                }),
                nativeToolSurfaceEnabled,
              )
          : undefined,
        request: (method, requestParams, options) => client.request(method, requestParams, options),
      });
      if (config.diagnostics.length > 0) {
        // Bindings retain admitted apps only. Record why discovery excluded apps,
        // without logging native error text that can contain account credentials.
        embeddedAgentLog.warn("codex plugin thread config degraded", {
          runId: diagnosticContext?.runId,
          sessionId: diagnosticContext?.sessionId,
          diagnostics: config.diagnostics.slice(0, 20).map((diagnostic) => ({
            code: diagnostic.code,
            plugin: "plugin" in diagnostic ? diagnostic.plugin?.configKey.slice(0, 100) : undefined,
          })),
          diagnosticCount: config.diagnostics.length,
          admittedAppCount: Object.keys(config.policyContext.apps).length,
        });
      }
      return params.scheduledRuntimeAuthority && params.inputFingerprint
        ? { ...config, inputFingerprint: params.inputFingerprint }
        : config;
    },
  };
}

function resolveCodexPluginThreadConfigTimeoutMs(requestTimeoutMs: number): number {
  const finiteRequestTimeoutMs =
    Number.isFinite(requestTimeoutMs) && requestTimeoutMs > 0
      ? requestTimeoutMs
      : CODEX_PLUGIN_THREAD_CONFIG_MAX_TIMEOUT_MS * CODEX_PLUGIN_THREAD_CONFIG_TIMEOUT_DIVISOR;
  return Math.min(
    CODEX_PLUGIN_THREAD_CONFIG_MAX_TIMEOUT_MS,
    Math.max(
      CODEX_PLUGIN_THREAD_CONFIG_MIN_TIMEOUT_MS,
      Math.floor(finiteRequestTimeoutMs / CODEX_PLUGIN_THREAD_CONFIG_TIMEOUT_DIVISOR),
    ),
  );
}

function isCodexPluginThreadConfigTimeoutError(error: unknown): boolean {
  return (
    error instanceof CodexPluginThreadConfigDeadlineError ||
    (error instanceof Error &&
      "code" in error &&
      error.code === "CODEX_APP_SERVER_LOCAL_REQUEST_CANCELLED" &&
      error.message.endsWith(" timed out"))
  );
}
