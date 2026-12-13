import { getAsyncWorkSignal } from "openclaw/plugin-sdk/concurrency-runtime";
import {
  formatMemoryIndexRebuildGuidance,
  readMemorySearchManagerStatus,
  resolveMemoryIndexIdentityDiagnostic,
  type MemoryEmbeddingProbeResult,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import {
  defaultRuntime,
  formatCliJsonFailure,
  formatErrorMessage,
  setVerbose,
  shortenHomePath,
  theme,
  withProgress,
} from "openclaw/plugin-sdk/memory-core-host-runtime-cli";
import {
  resolveMemorySearchConfig,
  resolveMemorySearchIndexConfig,
  type OpenClawConfig,
} from "openclaw/plugin-sdk/memory-core-host-runtime-core";
import {
  resolveMemoryLightDreamingConfig,
  resolveMemoryRemDreamingConfig,
  resolveMemoryDeepDreamingConfig,
  resolveMemoryFtsState,
  resolveMemoryVectorState,
} from "openclaw/plugin-sdk/memory-core-host-status";
import { formatByteSize } from "openclaw/plugin-sdk/number-runtime";
import { captureRuntimeConfigAsyncReader } from "openclaw/plugin-sdk/runtime-config-snapshot";
import { asNullableRecord } from "openclaw/plugin-sdk/string-coerce-runtime";
import { terminalText } from "openclaw/plugin-sdk/terminal-safe-text";
import {
  readSelectedMemoryProviderStatus,
  resolveForeignMemorySlotOwner,
  type SelectedMemoryProviderStatus,
} from "./cli-memory-slot.js";
import {
  formatAuditCounts,
  formatExtraPaths,
  formatMemoryIndexOutcome,
  resolveMemoryAgentIds,
  resolveMemoryPluginConfig,
  scanMemoryManagerSources,
  syncMemoryWithProgress,
  withMemoryCommand,
  type MemoryManager,
  type MemorySourceScan,
} from "./cli-runtime-common.js";
import type { MemoryCommandOptions } from "./cli.types.js";
import {
  auditDreamingArtifacts,
  repairDreamingArtifacts,
  type DreamingArtifactsAuditSummary,
  type RepairDreamingArtifactsResult,
} from "./dreaming-repair.js";
import { formatRecallRepairDetails } from "./dreaming-shared.js";
import type { MemoryCoreRuntimeHost } from "./memory/runtime-host.js";
import {
  auditShortTermPromotionArtifacts,
  repairShortTermPromotionArtifacts,
  type RepairShortTermPromotionArtifactsResult,
  type ShortTermAuditSummary,
} from "./short-term-promotion.js";
const { accent, heading, info, muted, success, warn } = theme;
const formatMemoryByteSize = (value: number) =>
  formatByteSize(value, { style: "iec", maxUnit: "tera", separator: " ", fractionDigits: 1 });
type LlamaCppRuntimeStatus = {
  state?: string;
  backend?: string;
  buildInfo?: string;
  model?: { id?: string; path?: string };
  capabilities?: { vision?: boolean; draft?: boolean };
  endpoints?: Record<string, string>;
  loadError?: string;
};
function readLlamaCppRuntimeStatus(
  status: ReturnType<MemoryManager["status"]>,
): LlamaCppRuntimeStatus | null {
  const runtime = asNullableRecord(asNullableRecord(status.custom)?.llamaCppRuntime);
  return runtime?.engine === "llama.cpp" ? (runtime as LlamaCppRuntimeStatus) : null;
}
function formatMemoryIndexIdentityWarning(
  status: ReturnType<MemoryManager["status"]>,
  agentId: string,
): {
  reason: string;
  fix: string;
  paused: string;
} | null {
  const diagnostic = resolveMemoryIndexIdentityDiagnostic(status);
  if (!diagnostic) {
    return null;
  }
  return {
    reason: `${diagnostic.reason} (owner: ${diagnostic.owner}, code: ${diagnostic.code})`,
    fix: `Run: ${formatMemoryIndexRebuildGuidance(status, agentId)}`,
    paused: diagnostic.owner === "configuration" ? "paused until memory is rebuilt" : "paused",
  };
}
function formatDreamingSummary(cfg: OpenClawConfig): string {
  const pluginConfig = resolveMemoryPluginConfig(cfg);
  const light = resolveMemoryLightDreamingConfig({ pluginConfig, cfg });
  const deep = resolveMemoryDeepDreamingConfig({ pluginConfig, cfg });
  const rem = resolveMemoryRemDreamingConfig({ pluginConfig, cfg });
  const timezone = deep.timezone ?? light.timezone ?? rem.timezone;
  const formatCron = (cron: string) => terminalText`${cron}${timezone ? ` (${timezone})` : ""}`;
  const lightSummary = light.enabled
    ? `light=${formatCron(light.cron)} · limit=${light.limit} · lookbackDays=${light.lookbackDays}`
    : null;
  const remSummary = rem.enabled
    ? `rem=${formatCron(rem.cron)} · limit=${rem.limit} · lookbackDays=${rem.lookbackDays} · minPatternStrength=${rem.minPatternStrength}`
    : null;
  const hasLighterPhase = light.enabled || rem.enabled;
  const deepLabel = hasLighterPhase ? "deep=" : "";
  const deepDetails = `${formatCron(deep.cron)} · limit=${deep.limit} · minScore=${deep.minScore} · minRecallCount=${deep.minRecallCount} · minUniqueQueries=${deep.minUniqueQueries} · recencyHalfLifeDays=${deep.recencyHalfLifeDays} · maxAgeDays=${deep.maxAgeDays ?? "none"} · maxPromotedSnippetTokens=${deep.maxPromotedSnippetTokens}`;
  const deepSummary = deep.enabled ? `${deepLabel}${deepDetails}` : null;
  const phases = [lightSummary, remSummary, deepSummary].filter(Boolean);
  return phases.length > 0 ? phases.join(" · ") : "off";
}
function formatRepairSummary(repair: RepairShortTermPromotionArtifactsResult): string {
  const actions: string[] = [];
  if (repair.rewroteStore) {
    const details = formatRecallRepairDetails(repair);
    actions.push(`rewrote store${details ? ` (${details})` : ""}`);
  }
  if (repair.removedStaleLock) {
    actions.push("removed stale lock");
  }
  return actions.length > 0 ? actions.join(" · ") : "no changes";
}
function formatDreamingAuditSummary(audit: DreamingArtifactsAuditSummary): string {
  const bits = [
    audit.dreamsPath ? "diary present" : "diary absent",
    `${audit.sessionCorpusFileCount} corpus files`,
    audit.sessionIngestionExists ? "ingestion state present" : "ingestion state absent",
    audit.suspiciousSessionCorpusLineCount > 0
      ? `${audit.suspiciousSessionCorpusLineCount} suspicious lines`
      : null,
  ].filter(Boolean);
  return bits.join(" · ");
}
function formatDreamingRepairSummary(repair: RepairDreamingArtifactsResult): string {
  const actions: string[] = [];
  if (repair.archivedSessionCorpus) {
    actions.push("archived session corpus");
  }
  if (repair.archivedSessionIngestion) {
    actions.push("archived ingestion state");
  }
  if (repair.archivedDreamsDiary) {
    actions.push("archived diary");
  }
  if (repair.warnings.length > 0) {
    actions.push(`${repair.warnings.length} warning${repair.warnings.length === 1 ? "" : "s"}`);
  }
  return actions.length > 0 ? actions.join(" · ") : "no changes";
}
// Another plugin owns the memory slot: report that provider, never the sidecar's own index.
async function runSelectedMemoryProviderStatus(
  opts: MemoryCommandOptions,
  cfg: OpenClawConfig,
  owner: string,
) {
  if (opts.deep || opts.index || opts.fix) {
    const message = `memory status --deep, --index, and --fix inspect Memory Core's own index, but plugins.slots.memory selects "${owner}". Run "openclaw memory index" to maintain the Memory Core sidecar index.`;
    defaultRuntime.error(terminalText`${message}`);
    if (opts.json) {
      defaultRuntime.writeJson(formatCliJsonFailure(message));
    }
    process.exitCode = 1;
    return;
  }
  const results: SelectedMemoryProviderStatus[] = [];
  for (const agentId of resolveMemoryAgentIds(cfg, opts.agent)) {
    results.push(await readSelectedMemoryProviderStatus({ cfg, agentId, owner }));
  }
  if (opts.json) {
    defaultRuntime.writeJson(results);
    return;
  }
  const label = (text: string) => muted(`${text}:`);
  for (const { agentId, provider, health } of results) {
    const healthColor = health.status === "ready" ? success : warn;
    const lines = [
      `${heading("Memory")} ${muted(terminalText`(${agentId})`)}`,
      `${label("Provider")} ${info(terminalText`${provider}`)} ${muted("(selected memory slot)")}`,
      `${label("Health")} ${healthColor(terminalText`${health.status}`)}${health.message ? ` ${muted(terminalText`${health.message}`)}` : ""}`,
      `${label("Memory Core")} ${muted("consolidation sidecar only; its index is not this agent's memory")}`,
      `${label("Dreaming")} ${info(formatDreamingSummary(cfg))}`,
    ];
    defaultRuntime.log(lines.join("\n"));
    defaultRuntime.log("");
  }
}

export async function runMemoryStatus(
  opts: MemoryCommandOptions,
  hostOptions?: MemoryCoreRuntimeHost,
) {
  setVerbose(Boolean(opts.verbose));
  const runtimeConfig = await captureRuntimeConfigAsyncReader({ skipPluginValidation: true })();
  const slotOwner = resolveForeignMemorySlotOwner(runtimeConfig);
  if (slotOwner) {
    await runSelectedMemoryProviderStatus(opts, runtimeConfig, slotOwner);
    return;
  }
  const deep = Boolean(opts.deep || opts.index);
  const allResults: Array<{
    agentId: string;
    status: ReturnType<MemoryManager["status"]>;
    excludedConfiguredSources?: "sessions"[];
    skippedMultimodalModalities?: string[];
    embeddingProbe?: MemoryEmbeddingProbeResult;
    indexError?: string;
    scan?: MemorySourceScan;
    audit?: ShortTermAuditSummary;
    repair?: RepairShortTermPromotionArtifactsResult;
    dreamingAudit?: DreamingArtifactsAuditSummary;
    dreamingRepair?: RepairDreamingArtifactsResult;
  }> = [];
  const signal = getAsyncWorkSignal();
  const cfg = await withMemoryCommand({
    commandName: "memory status",
    options: opts,
    allAgents: true,
    purpose: opts.index || opts.fix ? "cli" : "status",
    inspectSources: true,
    ...hostOptions,
    run: async ({ manager, cfg: agentCfg, agentId }) => {
      let embeddingProbe: MemoryEmbeddingProbeResult | undefined;
      let indexError: string | undefined;
      const syncFn = manager.sync ? manager.sync.bind(manager) : undefined;
      if (deep) {
        const initialStatus = await readMemorySearchManagerStatus(manager);
        const hasVectorStoreProbe =
          initialStatus.backend === "builtin" &&
          typeof manager.probeVectorStoreAvailability === "function";
        await withProgress(
          { label: "Checking memory…", total: hasVectorStoreProbe ? 3 : 2 },
          async (progress) => {
            progress.setLabel(hasVectorStoreProbe ? "Checking vector store…" : "Checking vectors…");
            if (hasVectorStoreProbe) {
              await manager.probeVectorStoreAvailability?.();
            } else {
              await manager.probeVectorAvailability();
            }
            progress.tick();
            progress.setLabel("Checking embeddings…");
            embeddingProbe = await manager.probeEmbeddingAvailability();
            progress.tick();
            if (hasVectorStoreProbe) {
              progress.setLabel("Checking semantic vectors…");
              await manager.probeVectorAvailability();
              progress.tick();
            }
          },
        );
        if (opts.index && syncFn) {
          await syncMemoryWithProgress({
            sync: syncFn,
            options: opts,
            onError: (err) => {
              indexError = formatErrorMessage(err);
            },
          });
        } else if (opts.index && !syncFn) {
          defaultRuntime.log("Memory backend does not support manual reindex.");
        }
      }
      const status = await readMemorySearchManagerStatus(manager);
      if (opts.index && syncFn) {
        indexError ??= status.lastSyncError;
        if (indexError) {
          defaultRuntime.error(terminalText`Memory index failed: ${indexError}`);
          process.exitCode = 1;
        }
      }
      const scan = await scanMemoryManagerSources(status);
      const workspaceDir = status.workspaceDir;
      let audit: ShortTermAuditSummary | undefined;
      let repair: RepairShortTermPromotionArtifactsResult | undefined;
      let dreamingAudit: DreamingArtifactsAuditSummary | undefined;
      let dreamingRepair: RepairDreamingArtifactsResult | undefined;
      if (workspaceDir) {
        dreamingAudit = await auditDreamingArtifacts({ workspaceDir });
        if (opts.fix && dreamingAudit.issues.some((issue) => issue.fixable)) {
          dreamingRepair = await repairDreamingArtifacts({ workspaceDir });
          dreamingAudit = await auditDreamingArtifacts({ workspaceDir });
        }
        if (opts.fix) {
          repair = await repairShortTermPromotionArtifacts({ workspaceDir });
        }
        audit = await auditShortTermPromotionArtifacts({ workspaceDir });
      }
      allResults.push({
        agentId,
        status,
        ...(resolveMemorySearchIndexConfig(agentCfg, agentId)?.sessionSourceExcluded
          ? { excludedConfiguredSources: ["sessions"] }
          : {}),
        skippedMultimodalModalities: resolveMemorySearchConfig(agentCfg, agentId)?.multimodal
          .skippedModalities,
        embeddingProbe,
        indexError,
        scan,
        audit,
        repair,
        dreamingAudit,
        dreamingRepair,
      });
    },
  }).catch((error: unknown) => {
    if (!signal?.aborted) {
      throw error;
    }
  });
  // Ctrl+C owns the exit; an interrupted check prints no partial status.
  if (!cfg || signal?.aborted) {
    return;
  }
  if (opts.json) {
    defaultRuntime.writeJson(allResults);
    return;
  }
  const label = (text: string) => muted(`${text}:`);
  for (const result of allResults) {
    const {
      agentId,
      status,
      excludedConfiguredSources,
      skippedMultimodalModalities,
      embeddingProbe,
      indexError,
      scan,
      audit,
      repair,
      dreamingAudit,
      dreamingRepair,
    } = result;
    const filesIndexed = status.files ?? 0;
    const chunksIndexed = status.chunks ?? 0;
    const totalFiles = scan?.totalFiles ?? null;
    const indexedLabel =
      totalFiles === null
        ? `${filesIndexed}/? files · ${chunksIndexed} chunks`
        : `${filesIndexed}/${totalFiles} files · ${chunksIndexed} chunks`;
    if (opts.index) {
      const line = indexError
        ? `Memory index failed: ${indexError}`
        : formatMemoryIndexOutcome(status, scan, agentId);
      defaultRuntime.log(terminalText`${line}`);
    }
    const requestedProvider = status.requestedProvider ?? status.provider;
    const modelLabel = status.model ?? status.provider;
    const storePath = status.dbPath ? shortenHomePath(status.dbPath) : "<unknown>";
    const workspacePath = status.workspaceDir ? shortenHomePath(status.workspaceDir) : "<unknown>";
    const sourceList = status.sources?.length ? status.sources.join(", ") : null;
    const extraPaths = status.workspaceDir
      ? formatExtraPaths(status.workspaceDir, status.extraPaths ?? [])
      : [];
    const lines = [
      `${heading("Memory Search")} ${muted(terminalText`(${agentId})`)}`,
      `${label("Provider")} ${info(terminalText`${status.provider}`)} ${muted(terminalText`(requested: ${requestedProvider})`)}`,
      `${label("Model")} ${info(terminalText`${modelLabel}`)}`,
      sourceList ? `${label("Sources")} ${info(terminalText`${sourceList}`)}` : null,
      excludedConfiguredSources
        ? `${label("Excluded source")} ${warn("sessions requested but disabled; set memory.search.experimental.sessionMemory=true for this agent, or memory.search.rememberAcrossConversations=true for private cross-conversation recall")}`
        : null,
      extraPaths.length
        ? `${label("Extra paths")} ${info(terminalText`${extraPaths.join(", ")}`)}`
        : null,
      skippedMultimodalModalities?.length
        ? `${label("Skipped media")} ${warn(terminalText`${skippedMultimodalModalities.join(", ")} (not supported by the embedding model)`)}`
        : null,
      `${label("Indexed")} ${success(indexedLabel)}`,
      `${label("Dirty")} ${status.dirty ? warn("yes") : muted("no")}`,
      `${label("Store")} ${info(terminalText`${storePath}`)}`,
      `${label("Workspace")} ${info(terminalText`${workspacePath}`)}`,
      `${label("Dreaming")} ${info(formatDreamingSummary(cfg))}`,
    ].filter(Boolean) as string[];
    const addField = (name: string, value: string | undefined, color = info) => {
      if (value) {
        lines.push(`${label(name)} ${color(terminalText`${value}`)}`);
      }
    };
    const addPath = (name: string, value: string | undefined) =>
      addField(name, value ? shortenHomePath(value) : undefined);
    const addState = (name: string, state: string) =>
      addField(name, state, state === "ready" ? success : state === "unavailable" ? warn : muted);
    if (status.storage) {
      const storage = status.storage;
      lines.push(
        `${label("Agent database")} ${info(formatMemoryByteSize(storage.databaseBytes))} · WAL ${formatMemoryByteSize(storage.walBytes)} · reusable ${formatMemoryByteSize(storage.reusableBytes)}`,
      );
      lines.push(
        `${label("Stored embedding cache")} ${info(formatMemoryByteSize(storage.embeddingCacheBytes))} · ${storage.embeddingCacheEntries} entries`,
      );
      lines.push(
        muted(
          "Database includes sessions and other agent data. Reusable pages remain allocated until compaction.",
        ),
      );
    }
    if (embeddingProbe) {
      const state =
        embeddingProbe.ok && embeddingProbe.checked === false
          ? "skipped"
          : embeddingProbe.ok
            ? "ready"
            : "unavailable";
      addState(opts.index ? "Embeddings before indexing" : "Embeddings", state);
      addField("Embeddings error", embeddingProbe.error, warn);
    } else {
      const refusal = asNullableRecord(status.custom)?.embeddingRefusal;
      addField("Embeddings", typeof refusal === "string" ? refusal : undefined, warn);
    }
    const runtime = deep ? readLlamaCppRuntimeStatus(status) : null;
    if (runtime) {
      const backend = runtime.backend ?? "unknown";
      const build = runtime.buildInfo ? ` (${runtime.buildInfo})` : "";
      lines.push(
        `${label("llama.cpp server")} ${info(terminalText`${backend}`)}${muted(terminalText`${build}`)}`,
      );
      addField("Server model", runtime.model?.id);
      addPath("Model path", runtime.model?.path);
      if (runtime.capabilities) {
        const capabilities = [
          runtime.capabilities.vision ? "vision" : null,
          runtime.capabilities.draft ? "draft" : null,
        ].filter(Boolean);
        lines.push(
          `${label("Capabilities")} ${info(capabilities.length ? capabilities.join(", ") : "text only")}`,
        );
      }
      if (runtime.endpoints) {
        lines.push(
          `${label("Endpoints")} ${info(
            Object.entries(runtime.endpoints)
              .map(([name, state]) => terminalText`${name}=${state}`)
              .join(" "),
          )}`,
        );
      }
      addField("llama.cpp error", runtime.loadError, warn);
    }
    const identityWarning = formatMemoryIndexIdentityWarning(status, agentId);
    if (identityWarning) {
      lines.push(`${label("Index identity")} ${warn(terminalText`${identityWarning.reason}`)}`);
      lines.push(`${label("Vector search")} ${warn(terminalText`${identityWarning.paused}`)}`);
      lines.push(`${label("Fix")} ${muted(terminalText`${identityWarning.fix}`)}`);
    }
    if (status.sourceCounts?.length) {
      lines.push(label("By source"));
      for (const entry of status.sourceCounts) {
        const total = scan?.sources?.find(
          (scanEntry) => scanEntry.source === entry.source,
        )?.totalFiles;
        const counts =
          total === null
            ? `${entry.files}/? files · ${entry.chunks} chunks`
            : `${entry.files}/${total} files · ${entry.chunks} chunks`;
        const payload =
          entry.chunkBytes === undefined
            ? ""
            : ` · ${formatMemoryByteSize(entry.chunkBytes)} text + embeddings`;
        lines.push(
          `  ${accent(terminalText`${entry.source}`)} ${muted("·")} ${muted(counts + payload)}`,
        );
      }
    }
    if (status.fallback) {
      lines.push(`${label("Fallback")} ${warn(terminalText`${status.fallback.from}`)}`);
    }
    if (status.vector) {
      const vector = status.vector;
      const formatVectorState = (available: boolean | undefined) =>
        resolveMemoryVectorState({ enabled: vector.enabled, available }).state;
      if (status.backend === "builtin") {
        const storeState =
          status.vector.storeAvailable === undefined && status.vector.enabled
            ? status.vector.index?.state === "complete"
              ? "indexed (unprobed)"
              : status.vector.index?.state === "incomplete"
                ? "index incomplete (unprobed)"
                : status.vector.index?.state === "unverified"
                  ? "index unverified (unprobed)"
                  : formatVectorState(undefined)
            : formatVectorState(status.vector.storeAvailable);
        addState("Vector store", storeState);
        if (status.vector.semanticAvailable !== undefined) {
          addState("Semantic vectors", formatVectorState(status.vector.semanticAvailable));
        }
      } else {
        const vectorState = formatVectorState(
          status.vector.semanticAvailable ?? status.vector.available,
        );
        addState("Vector", vectorState);
      }
      addField("Vector dims", status.vector.dims ? String(status.vector.dims) : undefined);
      addPath("Vector path", status.vector.extensionPath);
      addField("Vector error", status.vector.loadError, warn);
    }
    if (status.fts) {
      addState("FTS", resolveMemoryFtsState(status.fts).state);
      addField("FTS error", status.fts.error, warn);
    }
    if (status.cache) {
      const cacheState = status.cache.enabled ? "enabled" : "disabled";
      const cacheColor = status.cache.enabled ? success : muted;
      const suffix =
        status.cache.enabled && typeof status.cache.entries === "number"
          ? ` (${status.cache.entries} entries)`
          : "";
      lines.push(`${label("Embedding cache")} ${cacheColor(cacheState)}${suffix}`);
      if (status.cache.enabled && typeof status.cache.maxEntries === "number") {
        lines.push(`${label("Cache cap")} ${info(String(status.cache.maxEntries))}`);
      }
    }
    if (status.batch) {
      const batchState = status.batch.enabled ? "enabled" : "disabled";
      const batchColor = status.batch.enabled ? success : warn;
      const batchSuffix = ` (failures ${status.batch.failures}/${status.batch.limit})`;
      lines.push(`${label("Batch")} ${batchColor(batchState)}${muted(batchSuffix)}`);
      addField("Batch error", status.batch.lastError, warn);
    }
    if (audit) {
      lines.push(`${label("Recall store")} ${info(formatAuditCounts(audit))}`);
      lines.push(
        `${label("Recall path")} ${info(terminalText`${shortenHomePath(audit.storePath)}`)}`,
      );
      addField("Recall updated", audit.updatedAt);
    }
    if (dreamingAudit) {
      lines.push(
        `${label("Dreaming artifacts")} ${info(formatDreamingAuditSummary(dreamingAudit))}`,
      );
      lines.push(
        `${label("Dream corpus")} ${info(terminalText`${shortenHomePath(dreamingAudit.sessionCorpusDir)}`)}`,
      );
      lines.push(
        `${label("Dream ingestion")} ${info(terminalText`${shortenHomePath(dreamingAudit.sessionIngestionPath)}`)}`,
      );
      addPath("Dream diary", dreamingAudit.dreamsPath);
    }
    if (repair) {
      lines.push(`${label("Repair")} ${info(formatRepairSummary(repair))}`);
    }
    if (dreamingRepair) {
      lines.push(`${label("Dream repair")} ${info(formatDreamingRepairSummary(dreamingRepair))}`);
      addPath("Dream archive", dreamingRepair.archiveDir);
    }
    if (status.fallback?.reason) {
      lines.push(muted(terminalText`${status.fallback.reason}`));
    }
    addField("Index error", indexError, warn);
    if (scan?.issues.length) {
      lines.push(label("Issues"));
      for (const issue of scan.issues) {
        lines.push(`  ${warn(terminalText`${issue}`)}`);
      }
    }
    let hasIssues = Boolean(scan?.issues.length);
    for (const report of [audit, dreamingAudit]) {
      if (!report?.issues.length) {
        continue;
      }
      if (!hasIssues) {
        lines.push(label("Issues"));
      }
      hasIssues = true;
      for (const issue of report.issues) {
        lines.push(
          `  ${issue.severity === "error" ? warn(terminalText`${issue.message}`) : muted(terminalText`${issue.message}`)}`,
        );
      }
      if (!opts.fix && report.issues.some((issue) => issue.fixable)) {
        lines.push(
          `  ${muted(terminalText`Fix: openclaw memory status --fix --agent ${agentId}`)}`,
        );
      }
    }
    defaultRuntime.log(lines.join("\n"));
    defaultRuntime.log("");
  }
}
