import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import {
  ErrorCodes,
  errorShape,
  runWithLocalStateMutationOwner,
} from "openclaw/plugin-sdk/gateway-runtime";
import { resolveDefaultAgentId } from "openclaw/plugin-sdk/memory-host-core";
import type { MemoryCallerContext } from "openclaw/plugin-sdk/memory-host-search";
import { readPositiveIntegerParam } from "openclaw/plugin-sdk/param-readers";
import type { OpenClawConfig, OpenClawPluginApi } from "../api.js";
import { applyMemoryWikiMutation, normalizeMemoryWikiMutationInput } from "./apply.js";
import { compileMemoryWikiVault } from "./compile.js";
import {
  loadMemoryWikiCompiledDashboards,
  MemoryWikiDashboardUnavailableError,
} from "./compiled-cache.js";
import {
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
import { WIKI_SEARCH_MODES } from "./query-scoring.js";
import { getMemoryWikiPage, searchMemoryWiki } from "./query.js";
import { syncMemoryWikiImportedSources } from "./source-sync.js";
import { buildMemoryWikiDoctorReport, resolveMemoryWikiStatus } from "./status.js";
import { initializeMemoryWikiVault } from "./vault.js";

const READ_SCOPE = "operator.read" as const;
const WRITE_SCOPE = "operator.write" as const;
const ADMIN_SCOPE = "operator.admin" as const;
const LOCAL_FILE_INGEST_SCOPE = ADMIN_SCOPE;
const CLI_OWNER_METHODS = new Set([
  "wiki.status",
  "wiki.doctor",
  "wiki.init",
  "wiki.compile",
  "wiki.ingest",
  "wiki.lint",
  "wiki.bridge.import",
  "wiki.unsafeLocal.import",
  "wiki.search",
  "wiki.apply",
  "wiki.get",
]);
type GatewayMethodContext = Parameters<
  Parameters<OpenClawPluginApi["registerGatewayMethod"]>[1]
>[0];
type GatewayRespond = GatewayMethodContext["respond"];

function readStringParam(params: Record<string, unknown>, key: string): string | undefined;
function readStringParam(
  params: Record<string, unknown>,
  key: string,
  options: { required: true; preserveWhitespace?: boolean },
): string;
function readStringParam(
  params: Record<string, unknown>,
  key: string,
  options?: { required?: boolean; preserveWhitespace?: boolean },
): string | undefined {
  const value = params[key];
  if (typeof value === "string" && value.trim()) {
    return options?.preserveWhitespace ? value : value.trim();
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
  getAppConfig: () => OpenClawConfig | undefined;
  resolveConfig: (agentId?: string, appConfig?: OpenClawConfig) => ResolvedMemoryWikiConfig;
  resolveSourceSyncSignal?: () => AbortSignal | undefined;
  refreshSources: (config: ResolvedMemoryWikiConfig, appConfig?: OpenClawConfig) => void;
}) {
  const { api } = params;
  const registerResultMethod = (
    method: string,
    scope: typeof READ_SCOPE | typeof WRITE_SCOPE | typeof ADMIN_SCOPE,
    handler: (
      requestParams: GatewayMethodContext["params"],
      memoryContext: MemoryCallerContext,
      cli?: { signal?: AbortSignal },
    ) => Promise<unknown>,
  ) => {
    const handle = async (request: GatewayMethodContext, cliOwner: boolean) => {
      const { params: requestParams, respond, client, signal, hasCurrentClientAuthority } = request;
      let active = true;
      const memoryContext: MemoryCallerContext = {
        authority:
          client && hasCurrentClientAuthority
            ? { kind: "operator", scopes: client.connect.scopes ?? [], connId: client.connId }
            : { kind: "host", operation: method },
        signal,
        assertCurrent() {
          signal?.throwIfAborted();
          if (!active) {
            throw new Error("Memory Wiki request ended. Start a new request to retry.");
          }
        },
      };
      try {
        let result: unknown;
        if (cliOwner) {
          let started = false;
          try {
            if (!client?.internal?.isLocalClient) {
              throw new Error("Run this command on the Gateway host.");
            }
            const expectedOwnerId = readStringParam(requestParams, "expectedOwnerId", {
              required: true,
            });
            result = await runWithLocalStateMutationOwner(expectedOwnerId, request, () => {
              started = true;
              return handler(requestParams, memoryContext, { signal });
            });
          } catch (error) {
            if (started) {
              throw error;
            }
            respond(
              false,
              undefined,
              errorShape(ErrorCodes.UNAVAILABLE, formatErrorMessage(error), {
                details: { mutationAccepted: false },
              }),
            );
            return;
          }
        } else {
          result = await handler(requestParams, memoryContext);
        }
        respond(true, result);
      } catch (error) {
        respondError(respond, error);
      } finally {
        active = false;
      }
    };
    api.registerGatewayMethod(method, (request) => handle(request, false), { scope });
    if (CLI_OWNER_METHODS.has(method)) {
      api.registerGatewayMethod(`${method}.owner`, (request) => handle(request, true), { scope });
    }
  };

  const resolveSourceSyncSignal = () => {
    const signal = params.resolveSourceSyncSignal?.();
    if (params.resolveSourceSyncSignal && !signal) {
      throw new Error("Memory Wiki service is not active.");
    }
    return signal;
  };
  const resolveRequestContext = (
    requestParams: Record<string, unknown>,
    cli?: { signal?: AbortSignal },
  ) => {
    const serviceSignal = resolveSourceSyncSignal();
    const requestSignal = cli?.signal;
    const signal =
      serviceSignal && requestSignal
        ? AbortSignal.any([serviceSignal, requestSignal])
        : (serviceSignal ?? requestSignal);
    const appConfig = params.getAppConfig();
    const requestedAgentId = readStringParam(requestParams, "agentId");
    const config = params.resolveConfig(requestedAgentId, appConfig);
    const agentId =
      config.agentId ??
      requestedAgentId ??
      (appConfig ? resolveDefaultAgentId(appConfig) : undefined);
    const sourceSync = {
      config,
      appConfig,
      ...(signal ? { signal } : {}),
      ...(cli ? { validateSnapshot: true } : {}),
    };
    return { agentId, appConfig, config, signal, sourceSync };
  };

  registerResultMethod("wiki.status", READ_SCOPE, async (requestParams, _context, cli) => {
    const { appConfig, config, sourceSync } = resolveRequestContext(requestParams, cli);
    await syncMemoryWikiImportedSources(sourceSync);
    return await resolveMemoryWikiStatus(config, { appConfig });
  });

  registerResultMethod("wiki.importRuns", READ_SCOPE, async (requestParams) => {
    const { config } = resolveRequestContext(requestParams);
    const limit = readPositiveIntegerParam(requestParams, "limit");
    return await listMemoryWikiImportRuns(config, limit !== undefined ? { limit } : {});
  });

  registerResultMethod("wiki.importInsights", READ_SCOPE, async (requestParams) => {
    const { appConfig, config } = resolveRequestContext(requestParams);
    params.refreshSources(config, appConfig);
    return (await loadMemoryWikiCompiledDashboards(config)).importInsights;
  });

  registerResultMethod("wiki.overview", READ_SCOPE, async (requestParams) => {
    const { appConfig, config } = resolveRequestContext(requestParams);
    params.refreshSources(config, appConfig);
    return (await loadMemoryWikiCompiledDashboards(config)).overview;
  });

  registerResultMethod("wiki.init", WRITE_SCOPE, async (requestParams, _context, cli) => {
    const { config, signal } = resolveRequestContext(requestParams, cli);
    return await initializeMemoryWikiVault(config, signal ? { signal } : undefined);
  });

  registerResultMethod("wiki.doctor", READ_SCOPE, async (requestParams, _context, cli) => {
    const { appConfig, config, sourceSync } = resolveRequestContext(requestParams, cli);
    await syncMemoryWikiImportedSources(sourceSync);
    const status = await resolveMemoryWikiStatus(config, { appConfig });
    return buildMemoryWikiDoctorReport(status);
  });

  registerResultMethod("wiki.compile", WRITE_SCOPE, async (requestParams, _context, cli) => {
    const { config, signal, sourceSync } = resolveRequestContext(requestParams, cli);
    await syncMemoryWikiImportedSources({ ...sourceSync, deferIndexRefresh: true });
    return await compileMemoryWikiVault(config, signal ? { signal } : undefined);
  });

  registerResultMethod(
    "wiki.ingest",
    LOCAL_FILE_INGEST_SCOPE,
    async (requestParams, _context, cli) => {
      const { config, signal } = resolveRequestContext(requestParams, cli);
      const inputPath = readStringParam(requestParams, "inputPath", {
        required: true,
        preserveWhitespace: Boolean(cli),
      });
      const title = readStringParam(requestParams, "title");
      return await ingestMemoryWikiSource({
        config,
        inputPath,
        ...(title ? { title } : {}),
        ...(signal ? { signal } : {}),
      });
    },
  );

  registerResultMethod("wiki.lint", WRITE_SCOPE, async (requestParams, _context, cli) => {
    const { config, signal, sourceSync } = resolveRequestContext(requestParams, cli);
    await syncMemoryWikiImportedSources({ ...sourceSync, deferIndexRefresh: true });
    return await lintMemoryWikiVault(config, signal ? { signal } : undefined);
  });

  registerResultMethod("wiki.bridge.import", WRITE_SCOPE, async (requestParams, _context, cli) => {
    const { config, sourceSync } = resolveRequestContext(requestParams, cli);
    return await syncMemoryWikiImportedSources({
      ...sourceSync,
      config: cli ? config : { ...config, vaultMode: "bridge" },
    });
  });

  registerResultMethod(
    "wiki.unsafeLocal.import",
    WRITE_SCOPE,
    async (requestParams, _context, cli) => {
      const { config, sourceSync } = resolveRequestContext(requestParams, cli);
      if (config.vault.scope === "agent") {
        throw new Error("Unsafe-local import does not support memory-wiki vault.scope=agent.");
      }
      return await syncMemoryWikiImportedSources({
        ...sourceSync,
        config: cli ? config : { ...config, vaultMode: "unsafe-local" },
      });
    },
  );

  registerResultMethod("wiki.search", READ_SCOPE, async (requestParams, memoryContext, cli) => {
    const { agentId, appConfig, config, signal, sourceSync } = resolveRequestContext(
      requestParams,
      cli,
    );
    if (cli || !signal) {
      // One-shot hosts have no service to own background work.
      await syncMemoryWikiImportedSources(sourceSync);
    }
    const query = readStringParam(requestParams, "query", { required: true });
    const maxResults = readPositiveIntegerParam(requestParams, "maxResults");
    const searchBackend = readEnumParam(requestParams, "backend", WIKI_SEARCH_BACKENDS);
    const searchCorpus = readEnumParam(requestParams, "corpus", WIKI_SEARCH_CORPORA);
    const mode = readEnumParam(requestParams, "mode", WIKI_SEARCH_MODES);
    // Refresh after the search: a cold read owner activates through the vault queue.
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
      if (!cli) {
        params.refreshSources(config, appConfig);
      }
    });
  });

  registerResultMethod("wiki.apply", WRITE_SCOPE, async (requestParams, _context, cli) => {
    const { config, signal, sourceSync } = resolveRequestContext(requestParams, cli);
    // Source sync can write imported pages and indexes, so validate first.
    const mutation = normalizeMemoryWikiMutationInput(requestParams);
    await syncMemoryWikiImportedSources(sourceSync);
    return await applyMemoryWikiMutation({
      config,
      mutation,
      ...(signal ? { signal } : {}),
    });
  });

  registerResultMethod("wiki.get", READ_SCOPE, async (requestParams, memoryContext, cli) => {
    const { agentId, appConfig, config, sourceSync } = resolveRequestContext(requestParams, cli);
    await syncMemoryWikiImportedSources(sourceSync);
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
