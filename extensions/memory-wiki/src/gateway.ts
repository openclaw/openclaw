import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { ErrorCodes, errorShape } from "openclaw/plugin-sdk/gateway-runtime";
import { resolveDefaultAgentId } from "openclaw/plugin-sdk/memory-host-core";
import type { MemoryCallerContext } from "openclaw/plugin-sdk/memory-host-search";
import { readPositiveIntegerParam } from "openclaw/plugin-sdk/param-readers";
import type { OpenClawConfig, OpenClawPluginApi } from "../api.js";
import { applyMemoryWikiMutation, normalizeMemoryWikiMutationInput } from "./apply.js";
import { compileMemoryWikiVault } from "./compile.js";
import {
  loadMemoryWikiCompiledDashboards,
  MemoryWikiDashboardUnavailableError,
  setMemoryWikiDashboardState,
} from "./compiled-cache.js";
import {
  resolveMemoryWikiAgentConfig,
  WIKI_SEARCH_BACKENDS,
  WIKI_SEARCH_CORPORA,
  type ResolvedMemoryWikiConfig,
} from "./config.js";
import { listMemoryWikiImportRuns } from "./import-runs.js";
import { ingestMemoryWikiSource } from "./ingest.js";
import { lintMemoryWikiVault } from "./lint.js";
import {
  probeObsidianCli,
  OBSIDIAN_ACTIONS,
  assertOfficialObsidianCliSupported,
  runObsidianAction,
} from "./obsidian.js";
import { getMemoryWikiPage, searchMemoryWiki, WIKI_SEARCH_MODES } from "./query.js";
import { syncMemoryWikiImportedSources } from "./source-sync.js";
import { buildMemoryWikiDoctorReport, resolveMemoryWikiStatus } from "./status.js";
import { initializeMemoryWikiVault } from "./vault.js";

const READ_SCOPE = "operator.read" as const;
const WRITE_SCOPE = "operator.write" as const;
const ADMIN_SCOPE = "operator.admin" as const;
const LOCAL_FILE_INGEST_SCOPE = ADMIN_SCOPE;
type GatewayMethodContext = Parameters<
  Parameters<OpenClawPluginApi["registerGatewayMethod"]>[1]
>[0];
type GatewayRespond = GatewayMethodContext["respond"];

function readStringParam(params: Record<string, unknown>, key: string): string | undefined;
function readStringParam(
  params: Record<string, unknown>,
  key: string,
  options: { required: true },
): string;
function readStringParam(
  params: Record<string, unknown>,
  key: string,
  options?: { required?: boolean },
): string | undefined {
  const value = params[key];
  if (typeof value === "string" && value.trim()) {
    return value.trim();
  }
  if (options?.required) {
    throw new Error(`${key} is required.`);
  }
  return undefined;
}

function readEnumParam<T extends string>(
  params: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
): T | undefined {
  const value = readStringParam(params, key);
  if (!value) {
    return undefined;
  }
  if ((allowed as readonly string[]).includes(value)) {
    return value as T;
  }
  throw new Error(`${key} must be one of: ${allowed.join(", ")}.`);
}

function respondError(respond: GatewayRespond, error: unknown) {
  if (error instanceof MemoryWikiDashboardUnavailableError) {
    const retryable = error.state === "rebuilding";
    respond(
      false,
      undefined,
      errorShape(
        error.state === "compile-required" ? ErrorCodes.INVALID_REQUEST : ErrorCodes.UNAVAILABLE,
        error.message,
        {
          details: { state: error.state },
          ...(retryable ? { retryable: true, retryAfterMs: 500 } : {}),
        },
      ),
    );
    return;
  }
  const message = formatErrorMessage(error);
  respond(false, undefined, { code: "internal_error", message });
}

export function registerMemoryWikiGatewayMethods(params: {
  api: OpenClawPluginApi;
  config: ResolvedMemoryWikiConfig;
  getAppConfig?: () => OpenClawConfig | undefined;
  resolveConfig?: (agentId?: string, appConfig?: OpenClawConfig) => ResolvedMemoryWikiConfig;
  resolveSourceSyncSignal?: () => AbortSignal | undefined;
  refreshSources?: (config: ResolvedMemoryWikiConfig, appConfig?: OpenClawConfig) => void;
}) {
  const { api, config: baseConfig } = params;
  const registerResultMethod = (
    method: string,
    scope: typeof READ_SCOPE | typeof WRITE_SCOPE | typeof ADMIN_SCOPE,
    handler: (
      requestParams: GatewayMethodContext["params"],
      memoryContext: MemoryCallerContext,
    ) => Promise<unknown>,
  ) => {
    api.registerGatewayMethod(
      method,
      async ({ params: requestParams, respond, client, signal, hasCurrentClientAuthority }) => {
        let active = true;
        const memoryContext: MemoryCallerContext = {
          authority:
            client && hasCurrentClientAuthority
              ? { kind: "operator", scopes: client.connect.scopes ?? [], connId: client.connId }
              : { kind: "host", operation: method },
          signal,
          assertCurrent() {
            signal?.throwIfAborted();
            if (!active || (hasCurrentClientAuthority && !hasCurrentClientAuthority())) {
              throw new Error("Memory Wiki request authority is no longer current.");
            }
          },
        };
        try {
          respond(true, await handler(requestParams, memoryContext));
        } catch (error) {
          respondError(respond, error);
        } finally {
          active = false;
        }
      },
      { scope },
    );
  };

  const syncImportedSourcesInBackground = (
    config: ResolvedMemoryWikiConfig,
    appConfig?: OpenClawConfig,
  ) => {
    if (params.refreshSources) {
      params.refreshSources(config, appConfig);
      return;
    }
    const signal = params.resolveSourceSyncSignal?.();
    if (params.resolveSourceSyncSignal && !signal) {
      return;
    }
    void syncMemoryWikiImportedSources({
      config,
      appConfig,
      ...(signal ? { signal } : {}),
    }).catch((error: unknown) => {
      if (signal?.aborted) {
        return;
      }
      setMemoryWikiDashboardState(config, { state: "failed" });
      api.logger.warn(`memory-wiki: background source sync failed: ${formatErrorMessage(error)}`);
    });
  };

  const getAppConfig = () => {
    if (params.getAppConfig) {
      return params.getAppConfig();
    }
    return api.runtime.config.current() as OpenClawConfig;
  };
  const resolveSourceSyncSignal = () => {
    const signal = params.resolveSourceSyncSignal?.();
    if (params.resolveSourceSyncSignal && !signal) {
      throw new Error("Memory Wiki service is not active.");
    }
    return signal;
  };
  const resolveRequestContext = (requestParams: Record<string, unknown>) => {
    const signal = resolveSourceSyncSignal();
    const appConfig = getAppConfig();
    const requestedAgentId = readStringParam(requestParams, "agentId");
    const config = params.resolveConfig
      ? params.resolveConfig(requestedAgentId, appConfig)
      : resolveMemoryWikiAgentConfig({
          config: baseConfig,
          appConfig,
          ...(requestedAgentId ? { agentId: requestedAgentId } : {}),
        });
    const agentId =
      config.agentId ??
      requestedAgentId ??
      (appConfig ? resolveDefaultAgentId(appConfig) : undefined);
    return { agentId, appConfig, config, signal };
  };

  registerResultMethod("wiki.status", READ_SCOPE, async (requestParams) => {
    const { appConfig, config, signal } = resolveRequestContext(requestParams);
    await syncMemoryWikiImportedSources({ config, appConfig, ...(signal ? { signal } : {}) });
    return await resolveMemoryWikiStatus(config, { appConfig });
  });

  registerResultMethod("wiki.importRuns", READ_SCOPE, async (requestParams) => {
    const { config } = resolveRequestContext(requestParams);
    const limit = readPositiveIntegerParam(requestParams, "limit");
    return await listMemoryWikiImportRuns(config, limit !== undefined ? { limit } : {});
  });

  registerResultMethod("wiki.importInsights", READ_SCOPE, async (requestParams) => {
    const { appConfig, config } = resolveRequestContext(requestParams);
    syncImportedSourcesInBackground(config, appConfig);
    return (await loadMemoryWikiCompiledDashboards(config)).importInsights;
  });

  registerResultMethod("wiki.overview", READ_SCOPE, async (requestParams) => {
    const { appConfig, config } = resolveRequestContext(requestParams);
    syncImportedSourcesInBackground(config, appConfig);
    return (await loadMemoryWikiCompiledDashboards(config)).overview;
  });

  registerResultMethod("wiki.init", WRITE_SCOPE, async (requestParams) => {
    const { config, signal } = resolveRequestContext(requestParams);
    return await initializeMemoryWikiVault(config, signal ? { signal } : undefined);
  });

  registerResultMethod("wiki.doctor", READ_SCOPE, async (requestParams) => {
    const { appConfig, config, signal } = resolveRequestContext(requestParams);
    await syncMemoryWikiImportedSources({ config, appConfig, ...(signal ? { signal } : {}) });
    const status = await resolveMemoryWikiStatus(config, { appConfig });
    return buildMemoryWikiDoctorReport(status);
  });

  registerResultMethod("wiki.compile", WRITE_SCOPE, async (requestParams) => {
    const { appConfig, config, signal } = resolveRequestContext(requestParams);
    await syncMemoryWikiImportedSources({
      config,
      appConfig,
      deferIndexRefresh: true,
      ...(signal ? { signal } : {}),
    });
    return await compileMemoryWikiVault(config, signal ? { signal } : undefined);
  });

  registerResultMethod("wiki.ingest", LOCAL_FILE_INGEST_SCOPE, async (requestParams) => {
    const { config, signal } = resolveRequestContext(requestParams);
    const inputPath = readStringParam(requestParams, "inputPath", { required: true });
    const title = readStringParam(requestParams, "title");
    return await ingestMemoryWikiSource({
      config,
      inputPath,
      ...(title ? { title } : {}),
      ...(signal ? { signal } : {}),
    });
  });

  registerResultMethod("wiki.lint", WRITE_SCOPE, async (requestParams) => {
    const { appConfig, config, signal } = resolveRequestContext(requestParams);
    await syncMemoryWikiImportedSources({
      config,
      appConfig,
      deferIndexRefresh: true,
      ...(signal ? { signal } : {}),
    });
    return await lintMemoryWikiVault(config, signal ? { signal } : undefined);
  });

  registerResultMethod("wiki.bridge.import", WRITE_SCOPE, async (requestParams) => {
    const { appConfig, config, signal } = resolveRequestContext(requestParams);
    return await syncMemoryWikiImportedSources({
      config: { ...config, vaultMode: "bridge" },
      appConfig,
      ...(signal ? { signal } : {}),
    });
  });

  registerResultMethod("wiki.unsafeLocal.import", WRITE_SCOPE, async (requestParams) => {
    const { appConfig, config, signal } = resolveRequestContext(requestParams);
    if (config.vault.scope === "agent") {
      throw new Error("Unsafe-local import does not support memory-wiki vault.scope=agent.");
    }
    return await syncMemoryWikiImportedSources({
      config: { ...config, vaultMode: "unsafe-local" },
      appConfig,
      ...(signal ? { signal } : {}),
    });
  });

  registerResultMethod("wiki.search", READ_SCOPE, async (requestParams, memoryContext) => {
    const { agentId, appConfig, config, signal } = resolveRequestContext(requestParams);
    if (!signal || !params.refreshSources) {
      await syncMemoryWikiImportedSources({ config, appConfig, ...(signal ? { signal } : {}) });
    }
    const query = readStringParam(requestParams, "query", { required: true });
    const maxResults = readPositiveIntegerParam(requestParams, "maxResults");
    const searchBackend = readEnumParam(requestParams, "backend", WIKI_SEARCH_BACKENDS);
    const searchCorpus = readEnumParam(requestParams, "corpus", WIKI_SEARCH_CORPORA);
    const mode = readEnumParam(requestParams, "mode", WIKI_SEARCH_MODES);
    return await searchMemoryWiki({
      memoryContext,
      config,
      appConfig,
      ...(agentId ? { agentId } : {}),
      query,
      maxResults,
      searchBackend,
      searchCorpus,
      mode,
    }).finally(() => {
      // A cold search activates the read owner before background source refresh.
      if (signal) {
        params.refreshSources?.(config, appConfig);
      }
    });
  });

  registerResultMethod("wiki.apply", WRITE_SCOPE, async (requestParams) => {
    const { appConfig, config, signal } = resolveRequestContext(requestParams);
    // Source sync can write imported pages and indexes, so validate first.
    const mutation = normalizeMemoryWikiMutationInput(requestParams);
    await syncMemoryWikiImportedSources({ config, appConfig, ...(signal ? { signal } : {}) });
    return await applyMemoryWikiMutation({
      config,
      mutation,
      ...(signal ? { signal } : {}),
    });
  });

  registerResultMethod("wiki.get", READ_SCOPE, async (requestParams, memoryContext) => {
    const { agentId, appConfig, config, signal } = resolveRequestContext(requestParams);
    await syncMemoryWikiImportedSources({ config, appConfig, ...(signal ? { signal } : {}) });
    const lookup = readStringParam(requestParams, "lookup", { required: true });
    const fromLine = readPositiveIntegerParam(requestParams, "fromLine");
    const lineCount = readPositiveIntegerParam(requestParams, "lineCount");
    const searchBackend = readEnumParam(requestParams, "backend", WIKI_SEARCH_BACKENDS);
    const searchCorpus = readEnumParam(requestParams, "corpus", WIKI_SEARCH_CORPORA);
    return await getMemoryWikiPage({
      memoryContext,
      config,
      appConfig,
      ...(agentId ? { agentId } : {}),
      lookup,
      fromLine,
      lineCount,
      searchBackend,
      searchCorpus,
    });
  });

  registerResultMethod("wiki.obsidian.status", READ_SCOPE, () => probeObsidianCli());

  for (const action of OBSIDIAN_ACTIONS) {
    registerResultMethod(`wiki.obsidian.${action.command}`, WRITE_SCOPE, async (requestParams) => {
      const { config } = resolveRequestContext(requestParams);
      assertOfficialObsidianCliSupported(config);
      const value = action.argument
        ? readStringParam(requestParams, action.argument.name, { required: true })
        : undefined;
      return await runObsidianAction({ config, action, value });
    });
  }
}
