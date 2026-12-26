import {
  AgentHarnessPreflightError,
  type EmbeddedRunAttemptParams,
} from "openclaw/plugin-sdk/agent-harness-runtime";
import {
  defaultCodexAppInventoryCache,
  resolveCodexPluginThreadAppCacheKey,
  CodexAppInventoryCache,
} from "./app-inventory-cache.js";
import type { CodexAppServerClient } from "./client.js";
import {
  resolveCodexPluginsPolicy,
  type CodexPluginConfig,
  type ResolvedCodexPluginsPolicy,
} from "./config.js";
import { disableCodexPluginThreadConfig } from "./dynamic-tool-build.js";
import {
  createCodexAppInventoryRequest,
  resolveRecoverableCodexPluginConfigKeys,
  type CodexPluginRuntimeRequest,
} from "./plugin-inventory.js";
import {
  defaultCodexPluginMetadataCache,
  type CodexPluginMetadataCache,
} from "./plugin-metadata-cache.js";
import {
  buildCodexPluginThreadConfig,
  buildCodexPluginThreadConfigTimeoutFallback,
  buildCodexPluginThreadConfigInputFingerprint,
  type CodexPluginThreadConfig,
} from "./plugin-thread-config.js";
import {
  buildScheduledCodexAppAuthorityInputFingerprint,
  intersectCodexPluginThreadConfigWithScheduledAuthority,
  readCurrentCodexScheduledAppPolicy,
} from "./scheduled-app-authority.js";
import type { CodexPluginThreadConfigProvider } from "./thread-lifecycle-types.js";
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
  "request" | "policy"
> & {
  policy: ResolvedCodexPluginsPolicy;
  requestTimeoutMs: number;
  startupDeadlineMs?: number;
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

export function resolveCodexPluginThreadConfigStartupPolicy(params: {
  pluginConfig: CodexPluginConfig;
  nativeToolSurfaceEnabled: boolean;
  hostedAppsSupported?: boolean;
  scheduledRuntimeAuthority?: EmbeddedRunAttemptParams["scheduledRuntimeAuthority"];
}) {
  const pluginThreadConfigPluginConfig =
    params.hostedAppsSupported !== false &&
    (params.nativeToolSurfaceEnabled || params.scheduledRuntimeAuthority)
      ? params.pluginConfig
      : disableCodexPluginThreadConfig(params.pluginConfig);
  const policy = resolveCodexPluginsPolicy(pluginThreadConfigPluginConfig);
  const pluginThreadConfigRequired =
    params.hostedAppsSupported === false ||
    Boolean(params.scheduledRuntimeAuthority) ||
    !params.nativeToolSurfaceEnabled ||
    policy.configured;
  const resolvedPluginPolicy = pluginThreadConfigRequired ? policy : undefined;
  return {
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

async function buildCodexPluginThreadConfigWithinDeadline(
  params: BuildCodexPluginThreadConfigWithinDeadlineParams,
): Promise<CodexPluginThreadConfig> {
  const {
    requestTimeoutMs,
    startupDeadlineMs,
    signal,
    request,
    failClosedOnTimeout,
    transform,
    ...buildParams
  } = params;
  signal.throwIfAborted();
  const startedAt = performance.now();
  const budgetMs = resolveCodexPluginThreadConfigTimeoutMs(requestTimeoutMs);
  const timeoutMs =
    buildParams.freshInventory && startupDeadlineMs !== undefined
      ? Math.min(
          budgetMs,
          Math.max(
            0,
            Math.floor(
              (startupDeadlineMs - startedAt) / CODEX_PLUGIN_THREAD_CONFIG_TIMEOUT_DIVISOR,
            ),
          ),
        )
      : budgetMs;
  const deadlineMs = startedAt + timeoutMs;
  const searchDeadlineMs = deadlineMs - timeoutMs / 2;
  let requestTimedOut = false;
  const boundedRequest: CodexPluginRuntimeRequest = async (method, requestParams) => {
    const search = method === "plugin/search";
    const remainingTimeoutMs = (search ? searchDeadlineMs : deadlineMs) - performance.now();
    if (requestTimedOut || remainingTimeoutMs <= 0) {
      throw new CodexPluginThreadConfigDeadlineError();
    }
    try {
      return await request(method, requestParams, { timeoutMs: remainingTimeoutMs, signal });
    } catch (error) {
      requestTimedOut ||= !search && isCodexPluginThreadConfigTimeoutError(error);
      throw error;
    }
  };
  try {
    if (timeoutMs === 0) {
      throw new CodexPluginThreadConfigDeadlineError();
    }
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
      policy: buildParams.policy,
      appCacheKey: buildParams.appCacheKey,
      message: `Codex plugin discovery exceeded its ${timeoutMs} ms startup budget; plugin apps were disabled for this turn.`,
    });
  }
}

export function prepareCodexPluginThreadConfigStartupProvider(prepared: {
  startupPolicy: ReturnType<typeof resolveCodexPluginThreadConfigStartupPolicy>;
  appCacheKey: string;
  scheduledRuntimeAuthority?: EmbeddedRunAttemptParams["scheduledRuntimeAuthority"];
}) {
  const { startupPolicy, appCacheKey } = prepared;
  const policy = startupPolicy.resolvedPluginPolicy;
  if (!policy) {
    return undefined;
  }
  const { pluginThreadConfigPluginConfig: pluginConfig, enabledPluginConfigKeys } = startupPolicy;
  const inputFingerprint = buildScheduledCodexAppAuthorityInputFingerprint(
    buildCodexPluginThreadConfigInputFingerprint({ policy, appCacheKey }),
    prepared.scheduledRuntimeAuthority,
  );
  return (params: {
    requestTimeoutMs: number;
    startupDeadlineMs?: number;
    signal: AbortSignal;
    client: Pick<CodexAppServerClient, "request">;
    configCwd?: string;
    appCache?: CodexAppInventoryCache;
    metadataCache?: CodexPluginMetadataCache;
    scheduledRuntimeAuthority?: EmbeddedRunAttemptParams["scheduledRuntimeAuthority"];
  }) => {
    const { client, appCache, metadataCache: configuredMetadataCache, ...buildParams } = params;
    const metadataCache = configuredMetadataCache ?? defaultCodexPluginMetadataCache;
    return {
      enabled: true,
      requiresCurrentPolicyCheck: Boolean(policy.enabled || params.scheduledRuntimeAuthority),
      inputFingerprint,
      enabledPluginConfigKeys,
      accountAppRecoveryEnabled: policy.allowAllPlugins,
      recoverablePluginConfigKeys: resolveRecoverableCodexPluginConfigKeys({
        policy,
        metadataCache,
        appCacheKey,
        configCwd: params.configCwd,
      }),
      build: async (buildOptions) => {
        const inventory = buildOptions?.freshInventory
          ? new CodexAppInventoryCache()
          : (appCache ?? defaultCodexAppInventoryCache);
        const config = await buildCodexPluginThreadConfigWithinDeadline({
          ...buildParams,
          pluginConfig,
          policy,
          appCacheKey,
          threadId: buildOptions?.threadId,
          freshInventory: buildOptions?.freshInventory,
          appCache: inventory,
          metadataCache,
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
                    appInventory: inventory.read({
                      key: resolveCodexPluginThreadAppCacheKey({
                        appCacheKey,
                        threadId: buildOptions?.threadId,
                      }),
                      request: createCodexAppInventoryRequest({
                        request,
                        threadId: buildOptions?.threadId,
                      }),
                      suppressRefresh: true,
                    }).snapshot?.apps,
                  }),
                )
            : undefined,
          request: (method, requestParams, options) =>
            client.request(method, requestParams, options),
        });
        return params.scheduledRuntimeAuthority && inputFingerprint
          ? { ...config, inputFingerprint }
          : config;
      },
    } satisfies CodexPluginThreadConfigProvider;
  };
}

function resolveCodexPluginThreadConfigTimeoutMs(requestTimeoutMs: number): number {
  return Math.min(
    CODEX_PLUGIN_THREAD_CONFIG_MAX_TIMEOUT_MS,
    Math.max(
      CODEX_PLUGIN_THREAD_CONFIG_MIN_TIMEOUT_MS,
      Math.floor(requestTimeoutMs / CODEX_PLUGIN_THREAD_CONFIG_TIMEOUT_DIVISOR),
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
