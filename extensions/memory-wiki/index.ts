import fs from "node:fs/promises";
import path from "node:path";
import { formatErrorMessage } from "openclaw/plugin-sdk/error-runtime";
import { definePluginEntry, type OpenClawConfig } from "./api.js";
import {
  activateMemoryWikiCompiledCacheOwner,
  configureMemoryWikiCompiledCacheStore,
  createMemoryWikiCompiledCacheStore,
  deactivateMemoryWikiCompiledCacheOwnersExcept,
  resolveMemoryWikiCompiledCacheOwnerId,
} from "./src/compiled-cache.js";
import { memoryWikiConfigSchema } from "./src/config-schema.js";
import {
  resolveMemoryWikiAgentConfig,
  resolveMemoryWikiConfig,
  resolveMemoryWikiConfiguredAgentIds,
  type MemoryWikiConfigResolver,
  type ResolvedMemoryWikiConfig,
} from "./src/config.js";
import { createWikiCorpusSupplement } from "./src/corpus-supplement.js";
import { registerMemoryWikiGatewayMethods } from "./src/gateway.js";
import {
  configureMemoryWikiImportRunStateStore,
  createMemoryWikiImportRunStateStore,
} from "./src/import-runs-state.js";
import {
  ensureMemoryWikiVaultGeneration,
  loadMemoryWikiValidatedVaultIdentity,
} from "./src/log.js";
import {
  createWikiPromptSectionBuilder,
  createWikiPromptSectionPreparer,
} from "./src/prompt-section.js";
import { closeMemoryWikiQueryReader } from "./src/query-reader.js";
import {
  configureMemoryWikiSourceSyncStateStore,
  createMemoryWikiSourceSyncStateStore,
} from "./src/source-sync-state.js";
import {
  refreshMemoryWikiImportedSources,
  waitForMemoryWikiImportedSourceSyncs,
} from "./src/source-sync.js";
import { createWikiIngestTool } from "./src/tool-ingest.js";
import {
  createWikiApplyTool,
  createWikiGetTool,
  createWikiLintTool,
  createWikiSearchTool,
  createWikiStatusTool,
} from "./src/tool.js";

async function loadConfiguredVaultIdentity(vaultRoot: string): Promise<{
  vaultGeneration: string;
  compiledCachePublicationId: string | null;
} | null> {
  const identity = await loadMemoryWikiValidatedVaultIdentity(vaultRoot);
  if (identity.vaultGeneration) {
    return {
      vaultGeneration: identity.vaultGeneration,
      compiledCachePublicationId: identity.compiledCachePublicationId,
    };
  }
  try {
    const stat = await fs.stat(path.join(vaultRoot, ".openclaw-wiki", "log.jsonl"));
    if (!stat.isFile()) {
      return null;
    }
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return null;
    }
    throw error;
  }
  // Cache data is rebuildable, but an initialized pre-generation vault still
  // needs a stable owner identity before an external compiler can publish it.
  return {
    vaultGeneration: await ensureMemoryWikiVaultGeneration(vaultRoot),
    compiledCachePublicationId: null,
  };
}

export default definePluginEntry({
  id: "memory-wiki",
  name: "Memory Wiki",
  description: "Persistent wiki compiler and Obsidian-friendly knowledge vault for OpenClaw.",
  configSchema: memoryWikiConfigSchema,
  register(api) {
    const config = resolveMemoryWikiConfig(api.pluginConfig);
    const getAppConfig = () => api.runtime.config.current() as OpenClawConfig;
    const resolveConfig: MemoryWikiConfigResolver = (agentId, appConfig = getAppConfig()) =>
      resolveMemoryWikiAgentConfig({ config, appConfig, agentId });
    const resolveToolContext = (agentId?: string) => {
      const appConfig = getAppConfig();
      if (
        config.vault.scope === "agent" &&
        !agentId &&
        resolveMemoryWikiConfiguredAgentIds(appConfig).length > 1
      ) {
        // Context-free tool discovery cannot safely choose one agent's vault.
        return null;
      }
      return {
        appConfig,
        config: resolveConfig(agentId, appConfig),
        ...(sourceSyncAbortController ? { signal: sourceSyncAbortController.signal } : {}),
      };
    };
    configureMemoryWikiSourceSyncStateStore(
      createMemoryWikiSourceSyncStateStore(api.runtime.state.openKeyedStore),
    );
    configureMemoryWikiImportRunStateStore(
      createMemoryWikiImportRunStateStore(api.runtime.state.openKeyedStore),
    );
    const compiledCacheStore = createMemoryWikiCompiledCacheStore(api.runtime.state.openBlobStore, {
      onReadError(error) {
        api.logger.warn(`memory-wiki: compiled cache unavailable: ${String(error)}`);
      },
    });
    configureMemoryWikiCompiledCacheStore(compiledCacheStore);
    let sourceSyncAbortController: AbortController | undefined;
    const refreshSources = (activeConfig: ResolvedMemoryWikiConfig, appConfig?: OpenClawConfig) => {
      const signal = sourceSyncAbortController?.signal;
      if (!signal) {
        return;
      }
      refreshMemoryWikiImportedSources({ config: activeConfig, appConfig, signal }, (error) => {
        api.logger.warn(`memory-wiki: background source sync failed: ${formatErrorMessage(error)}`);
      });
    };
    api.registerService({
      id: "memory-wiki-compiled-cache-owner-cleanup",
      async start() {
        sourceSyncAbortController?.abort();
        const abortController = new AbortController();
        sourceSyncAbortController = abortController;
        try {
          const appConfig = getAppConfig();
          const activeConfigs =
            config.vault.scope === "global"
              ? [resolveConfig(undefined, appConfig)]
              : resolveMemoryWikiConfiguredAgentIds(appConfig).map((agentId) =>
                  resolveConfig(agentId, appConfig),
                );
          // Clear every previously trusted owner before fallible vault reads. A failed
          // lifecycle refresh must leave prompt preparation closed, not stale-but-active.
          deactivateMemoryWikiCompiledCacheOwnersExcept(new Set());
          const preparedOwners: Array<{
            config: ReturnType<MemoryWikiConfigResolver>;
            identity: {
              vaultGeneration: string;
              compiledCachePublicationId: string | null;
            };
          }> = [];
          for (const activeConfig of activeConfigs) {
            const identity = await loadConfiguredVaultIdentity(activeConfig.vault.path);
            if (identity) {
              preparedOwners.push({ config: activeConfig, identity });
            }
          }
          const activeOwnerIds = new Set<string>();
          for (const { config: activeConfig, identity } of preparedOwners) {
            activateMemoryWikiCompiledCacheOwner(
              activeConfig,
              identity.vaultGeneration,
              identity.compiledCachePublicationId,
            );
            activeOwnerIds.add(resolveMemoryWikiCompiledCacheOwnerId(activeConfig));
          }
          deactivateMemoryWikiCompiledCacheOwnersExcept(activeOwnerIds);
          await compiledCacheStore.deleteOwnersExcept(activeOwnerIds);
        } catch (error) {
          abortController.abort();
          if (sourceSyncAbortController === abortController) {
            sourceSyncAbortController = undefined;
          }
          deactivateMemoryWikiCompiledCacheOwnersExcept(new Set());
          throw error;
        }
      },
      async stop() {
        sourceSyncAbortController?.abort();
        sourceSyncAbortController = undefined;
        deactivateMemoryWikiCompiledCacheOwnersExcept(new Set());
        await waitForMemoryWikiImportedSourceSyncs();
        deactivateMemoryWikiCompiledCacheOwnersExcept(new Set());
        await closeMemoryWikiQueryReader();
      },
    });

    api.registerMemoryPromptSupplement(createWikiPromptSectionBuilder());
    api.registerMemoryPromptPreparation(createWikiPromptSectionPreparer({ config, resolveConfig }));
    api.registerMemoryCorpusSupplement(createWikiCorpusSupplement({ resolveConfig, getAppConfig }));
    registerMemoryWikiGatewayMethods({
      api,
      getAppConfig,
      resolveConfig,
      resolveSourceSyncSignal: () => sourceSyncAbortController?.signal,
      refreshSources,
    });
    api.registerTool(
      {
        contextVersion: 2,
        create(ctx) {
          if (!ctx.agentId || config.vault.scope !== "agent") {
            return null;
          }
          const resolved = resolveToolContext(ctx.agentId);
          return resolved ? createWikiIngestTool(resolved.config, ctx, resolved.signal) : null;
        },
      },
      { name: "wiki_ingest", optional: true },
    );
    for (const [name, createTool] of [
      ["wiki_status", createWikiStatusTool],
      ["wiki_lint", createWikiLintTool],
      ["wiki_apply", createWikiApplyTool],
      ["wiki_search", createWikiSearchTool],
      ["wiki_get", createWikiGetTool],
    ] as const) {
      api.registerTool(
        {
          contextVersion: 2,
          create: (ctx) => {
            const resolved = resolveToolContext(ctx.agentId);
            if (!resolved) {
              return null;
            }
            return createTool(resolved.config, resolved.appConfig, {
              ...(resolved.signal
                ? { refreshSources: () => refreshSources(resolved.config, resolved.appConfig) }
                : {}),
              agentId: resolved.config.agentId ?? ctx.agentId,
              agentSessionKey: ctx.sessionKey,
              sandboxed: ctx.sandboxed,
              conversationRecall: ctx.conversationRecall,
              memoryContext: {
                authority: ctx.sessionKey
                  ? {
                      kind: "session",
                      conversationRecall: ctx.conversationRecall,
                      sessionKey: ctx.sessionKey,
                      sessionId: ctx.sessionId,
                      sandboxed: ctx.sandboxed === true,
                      audience: ctx.memoryAudience,
                    }
                  : { kind: "host", operation: "memory-wiki.tool" },
                assertCurrent() {
                  ctx.assertInvocationCurrent();
                  ctx.assertMemoryAudienceCurrent?.();
                },
                ...(resolved.signal ? { signal: resolved.signal } : {}),
              },
              ...(resolved.signal ? { signal: resolved.signal } : {}),
            });
          },
        },
        { name },
      );
    }
    api.registerCli(
      async ({ program }) => {
        const { registerWikiCli } = await import("./src/cli.js");
        registerWikiCli(program, { config, resolveConfig, getAppConfig });
      },
      {
        descriptors: [
          {
            name: "wiki",
            description: "Inspect and initialize the memory wiki vault",
            hasSubcommands: true,
          },
        ],
      },
    );
  },
});
