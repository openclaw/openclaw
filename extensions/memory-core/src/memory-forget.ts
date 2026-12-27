import path from "node:path";
import {
  resolveAgentWorkspaceDir,
  type OpenClawConfig,
} from "openclaw/plugin-sdk/memory-core-host-engine-foundation";
import {
  listSessionTranscriptCorpusEntriesForAgent,
  resolveMemorySessionTargetsAsync,
  sessionPathForFile,
  streamSessionEntry,
} from "openclaw/plugin-sdk/memory-core-host-engine-sessions";
import {
  isFileMissingError,
  type MemoryEntryOrigin,
} from "openclaw/plugin-sdk/memory-core-host-engine-storage";
import { listHistoricalMemoryArtifactWrites } from "openclaw/plugin-sdk/memory-core-host-runtime-core";
import { resolveStorePath } from "openclaw/plugin-sdk/session-store-paths";
import {
  captureOpenClawAgentDatabaseExecution,
  type OpenClawAgentDatabaseExecution,
} from "openclaw/plugin-sdk/sqlite-runtime";
import type { ShortTermRecallEntry } from "./legacy-memory-types.js";
import { captureMemoryAgentDatabaseOptions } from "./memory-agent-database.js";
import {
  DREAMING_MEMORY_BACKUP_NAMESPACE,
  deleteMemoryCoreWorkspaceEntry,
  SHORT_TERM_RECALL_NAMESPACE,
  SHORT_TERM_PHASE_SIGNAL_NAMESPACE,
  readMemoryCoreWorkspaceEntries,
  writeMemoryCoreWorkspaceEntries,
} from "./memory-core-state.js";
import {
  selectedMemoryLineageIdentity,
  type MemoryForgetLineageResult,
} from "./memory-entry-origins-task.js";
import { listMemoryEntryOrigins } from "./memory-entry-origins.js";
import { commitMemoryContent, hashMemoryContent } from "./memory-file-write.js";
import {
  citesUnselectedSession,
  PROMOTION_MARKER,
  referencesSession,
  scrubMemoryContent,
} from "./memory-forget-content.js";
import { collectTranscriptWrites } from "./memory-forget-curated-writes.js";
import { planMemoryIndex } from "./memory-forget-index-sources.js";
import { summarizeParticipantMatches, type MemoryForgetReport } from "./memory-forget-report.js";
import { withMemoryForgetWorker } from "./memory-forget-worker.js";
import {
  inspectWorkspaceFile,
  listWorkspaceDirectory,
  listWorkspaceMemoryFiles,
  readWorkspaceText,
} from "./memory-workspace-files.js";
import { withMemoryWorkspaceLock } from "./memory-workspace-lock.js";
import {
  isMemorySessionDerived,
  isMemorySessionIndexable,
} from "./memory/manager-session-sync-state.js";
import { readSessionImportReceipts } from "./session-backfill-lifecycle.js";
import { readSessionIngestionState, writeSessionIngestionState } from "./session-backfill-state.js";
import {
  indexSessionQuotations,
  readSessionEvidence,
  updateSessionEvidence,
} from "./session-corpus-evidence.js";
import { SESSION_CORPUS_RELATIVE_DIR, sessionIngestionScopes } from "./session-ingestion.js";

type MemoryForgetParams = {
  cfg: OpenClawConfig;
  agentId: string;
  sessionIds?: string[];
  hookSources?: string[];
  participants?: string[];
  since?: string;
  dryRun?: boolean;
};

type MemoryForgetContext = {
  targets: Awaited<ReturnType<typeof resolveMemorySessionTargetsAsync>>;
  databaseOptions: ReturnType<typeof captureMemoryAgentDatabaseOptions>;
  database?: OpenClawAgentDatabaseExecution;
  origins?: MemoryEntryOrigin[];
  selectedEntryKeys: Set<string>;
  tombstoned: boolean;
};

type MemoryForgetAttempt = { kind: "complete"; report: MemoryForgetReport } | { kind: "reprepare" };

export async function forgetMemoryEntries(params: MemoryForgetParams): Promise<MemoryForgetReport> {
  if (!params.sessionIds?.length && !params.hookSources?.length && !params.participants?.length) {
    throw new Error("memory forget requires a session, hook source, or participant selector");
  }
  const workspaceDir = resolveAgentWorkspaceDir(params.cfg, params.agentId);
  const run = async (): Promise<MemoryForgetReport> => {
    const databaseOptions = captureMemoryAgentDatabaseOptions(params.agentId);
    const context: MemoryForgetContext = {
      targets: await resolveMemorySessionTargetsAsync({
        agentId: params.agentId,
        storePath: resolveStorePath(params.cfg.session?.store, { agentId: params.agentId }),
        sessionIds: params.sessionIds,
        hookSources: params.hookSources,
        participants: params.participants,
        since: params.since,
      }),
      databaseOptions,
      selectedEntryKeys: new Set(),
      tombstoned: false,
    };
    try {
      for (;;) {
        const result = await forgetWorkspaceMemory(params, workspaceDir, context);
        if (result.kind === "complete") {
          return result.report;
        }
      }
    } finally {
      await context.database?.release();
    }
  };
  return params.dryRun ? run() : withMemoryWorkspaceLock(workspaceDir, run);
}

async function forgetWorkspaceMemory(
  params: MemoryForgetParams,
  workspaceDir: string,
  context: MemoryForgetContext,
): Promise<MemoryForgetAttempt> {
  const targets = context.targets;
  const sessionIds = new Set<string>(targets.map((target) => target.sessionId));
  const allOrigins =
    context.origins ??
    (await listMemoryEntryOrigins({ agentId: params.agentId }, context.databaseOptions));
  for (const origin of allOrigins) {
    if (sessionIds.has(origin.sessionId)) {
      context.selectedEntryKeys.add(origin.entryKey);
    }
  }
  const entryKeys = new Set(context.selectedEntryKeys);
  const lineageIdentity = selectedMemoryLineageIdentity(allOrigins, sessionIds, entryKeys);
  const allOriginKeys = new Set([...entryKeys, ...allOrigins.map((origin) => origin.entryKey)]);
  const mixedLineageEntryKeys = new Set<string>(
    allOrigins
      .filter((origin) => entryKeys.has(origin.entryKey) && !sessionIds.has(origin.sessionId))
      .map((origin) => origin.entryKey),
  );
  const untargetableEntryKeys = new Set<string>();
  const refusals: string[] = [];
  const corpusDir = path.join(workspaceDir, SESSION_CORPUS_RELATIVE_DIR);
  const corpusFiles = await listWorkspaceDirectory(workspaceDir, corpusDir).catch(
    (error: unknown) => {
      if (isFileMissingError(error)) {
        return [];
      }
      throw error;
    },
  );
  const prepareRewrite = (
    absolutePath: string,
    expectedContent: string,
    content: string | null,
  ) => ({
    absolutePath,
    relativePath: path.relative(workspaceDir, absolutePath).replaceAll("\\", "/"),
    content,
    expectedContent,
  });
  type MemoryRewrite = ReturnType<typeof prepareRewrite>;
  const corpusRewrites: MemoryRewrite[] = [];
  const corpusSnippets = new Set<string>();
  let removedCorpusLines = 0;
  for (const file of corpusFiles) {
    if (!file.isFile() || !/\.(?:txt|md)$/iu.test(file.name)) {
      continue;
    }
    const absolutePath = path.join(corpusDir, file.name);
    const content = await readWorkspaceText(workspaceDir, absolutePath);
    const lines = content.split("\n");
    const retained = lines.filter((line) => {
      if (
        !referencesSession(line, params.agentId, sessionIds) ||
        citesUnselectedSession(line, params.agentId, sessionIds)
      ) {
        return true;
      }
      const snippet = /^\[[^\]]+#L\d+\]\s*(.+)$/u.exec(line.trimEnd())?.[1]?.trim();
      if (snippet && snippet.length >= 12) {
        corpusSnippets.add(snippet);
      }
      return false;
    });
    if (retained.length !== lines.length) {
      removedCorpusLines += lines.length - retained.length;
      const rewritten = retained.join("\n");
      corpusRewrites.push(
        prepareRewrite(absolutePath, content, rewritten.trim().length === 0 ? null : rewritten),
      );
    }
  }

  const linked = (await readSessionEvidence(workspaceDir)).filter(
    ({ value: { origin } }) =>
      origin?.agentId === params.agentId && sessionIds.has(origin.sessionId),
  );
  const quotations = indexSessionQuotations(linked);
  const { sources: importSources } = await readSessionImportReceipts(workspaceDir, params.agentId);
  const memoryRewrites: MemoryRewrite[] = [];
  const curatedWrites = new Map<string, { relativePath: string; observedAt: number }>();
  const scrub = (content: string, source: string) =>
    scrubMemoryContent({
      content,
      source,
      entryKeys,
      sessionIds,
      corpusSnippets,
      quotations,
      importSources,
      agentId: params.agentId,
    });
  let removedMemoryEntries = 0;
  let removedMemoryLines = 0;
  const memoryFiles = await listWorkspaceMemoryFiles(
    workspaceDir,
    [path.join(workspaceDir, "DREAMS.md"), path.join(workspaceDir, "dreams.md")],
    undefined,
    undefined,
    false,
  );
  for (const absolutePath of memoryFiles) {
    if (path.dirname(absolutePath) === corpusDir) {
      continue;
    }
    const content = await readWorkspaceText(workspaceDir, absolutePath);
    const capturedSessionId =
      /^# Session: [^\r\n]+\r?\n\r?\n- \*\*Session Key\*\*: [^\r\n]+\r?\n- \*\*Session ID\*\*: ([^\s]+)\r?\n- \*\*(?:Reason|Source)\*\*:/u.exec(
        content,
      )?.[1];
    if (capturedSessionId && sessionIds.has(capturedSessionId)) {
      const relativePath = path.relative(workspaceDir, absolutePath).replaceAll("\\", "/");
      const { mtimeMs: observedAt } = await inspectWorkspaceFile(workspaceDir, absolutePath);
      curatedWrites.set(relativePath, { relativePath, observedAt });
    }
    for (const line of content.split(/\r?\n/u)) {
      const key = PROMOTION_MARKER.exec(line)?.[1]?.trim();
      if (key && !allOriginKeys.has(key)) {
        untargetableEntryKeys.add(key);
      }
    }
    const scrubbed = scrub(content, path.relative(workspaceDir, absolutePath));
    if (/^## Memory Consolidation History\r?$[\s\S]*^ {2}- `[+-] /mu.test(scrubbed.content)) {
      refusals.push(
        `Cannot trace historical consolidation highlights in ${path.relative(workspaceDir, absolutePath)}; review them manually.`,
      );
    }
    if (scrubbed.content !== content) {
      memoryRewrites.push(prepareRewrite(absolutePath, content, scrubbed.content));
      removedMemoryEntries += scrubbed.removedEntries;
      removedMemoryLines += scrubbed.removedLines;
    }
  }

  const [
    shortTermEntries,
    phaseSignals,
    ingestionState,
    backups,
    artifactProvenance,
    sessionCorpusEntries,
  ] = await Promise.all([
    readMemoryCoreWorkspaceEntries<ShortTermRecallEntry>({
      namespace: SHORT_TERM_RECALL_NAMESPACE,
      workspaceDir,
    }),
    readMemoryCoreWorkspaceEntries({ workspaceDir, namespace: SHORT_TERM_PHASE_SIGNAL_NAMESPACE }),
    readSessionIngestionState(workspaceDir),
    readMemoryCoreWorkspaceEntries<{ createdAt: string; content: string; contentHash: string }>({
      workspaceDir,
      namespace: DREAMING_MEMORY_BACKUP_NAMESPACE,
    }),
    listHistoricalMemoryArtifactWrites({ workspaceDir }),
    listSessionTranscriptCorpusEntriesForAgent(params.agentId, {
      config: params.cfg,
      readOnly: true,
      includeContentRevision: false,
    }),
  ]);
  const sessionKeys = new Set(targets.map((target) => target.sessionKey));
  for (const { relativePath, provenance } of artifactProvenance) {
    if (
      provenance.sessionId
        ? sessionIds.has(provenance.sessionId)
        : Boolean(provenance.sessionKey && sessionKeys.has(provenance.sessionKey))
    ) {
      curatedWrites.set(relativePath, { relativePath, observedAt: provenance.observedAt });
    }
  }
  const retainedShortTerm = shortTermEntries.filter(
    ({ key, value }) =>
      !entryKeys.has(key) &&
      !entryKeys.has(value.key) &&
      !referencesSession(`${value.path}\n${value.snippet}`, params.agentId, sessionIds),
  );
  const retainedShortTermSet = new Set(retainedShortTerm);
  const removedShortTerm = shortTermEntries.filter((entry) => !retainedShortTermSet.has(entry));
  const removedShortTermKeys = new Set(
    removedShortTerm.flatMap(({ key, value }) => [key, value.key]),
  );
  const removedPhaseSignalKeys = phaseSignals
    .map(({ key }) => key)
    .filter((key) => entryKeys.has(key) || removedShortTermKeys.has(key));
  const removedScopes = new Set<string>();
  const removedFileKeys = new Set<string>();
  for (const sessionId of sessionIds) {
    const { scope, legacyScope } = sessionIngestionScopes(params.agentId, sessionId);
    removedScopes.add(scope);
    removedScopes.add(legacyScope);
    removedFileKeys.add(legacyScope);
  }
  // SQLite cursors contain literal IDs. Only corpus archives use transcript filenames.
  for (const entry of sessionCorpusEntries) {
    if (entry.artifactKind === "archive-artifact" && sessionIds.has(entry.sessionId)) {
      removedFileKeys.add(`${entry.agentId}:${sessionPathForFile(entry.sessionFile)}`);
    }
  }
  const retainedSeenMessages = Object.entries(ingestionState.seenMessages).filter(
    ([scope]) => !removedScopes.has(scope),
  );
  const removedSeenScopes =
    Object.keys(ingestionState.seenMessages).length - retainedSeenMessages.length;
  const retainedFileStates = Object.fromEntries(
    Object.entries(ingestionState.files).filter(([key]) => !removedFileKeys.has(key)),
  );
  let rewrittenBackups = 0;
  const nextBackups = backups.map(({ key, value }) => {
    const scrubbed = scrub(value.content, `memory backup ${key}`);
    if (scrubbed.content === value.content) {
      return { key, value };
    }
    rewrittenBackups += 1;
    return {
      key,
      value: {
        ...value,
        content: scrubbed.content,
        contentHash: hashMemoryContent(scrubbed.content),
      },
    };
  });

  // Generated sessions may quote the selected ones. Rows of other unindexable sessions
  // (cron, heartbeat, system-only) are the indexer's to drop, not this purge's.
  const excludedSessionIds = new Set<string>();
  for (const entry of sessionCorpusEntries) {
    const selectedSession = sessionIds.has(entry.sessionId);
    if (!selectedSession && isMemorySessionDerived(entry)) {
      excludedSessionIds.add(entry.sessionId);
      continue;
    }
    if (!selectedSession && !isMemorySessionIndexable(entry)) {
      continue;
    }
    if (
      selectedSession ||
      (entry.artifactKind === "archive-artifact" &&
        (!entry.sessionKind || entry.sessionKind === "unknown"))
    ) {
      const parsed = await streamSessionEntry(entry.sessionFile, {
        generatedByDreamingNarrative: entry.generatedByDreamingNarrative === true,
        generatedByCronRun: entry.generatedByCronRun === true,
        ...(entry.transcriptSource === "sqlite"
          ? { agentId: entry.agentId, sessionId: entry.sessionId, storePath: entry.storePath }
          : {}),
        ...(entry.sessionKey ? { sessionKey: entry.sessionKey } : {}),
        ...(entry.sessionKind ? { sessionKind: entry.sessionKind } : {}),
        ...(selectedSession
          ? {
              onTranscriptMessage: (message: unknown, observedAt: number) =>
                collectTranscriptWrites({
                  message,
                  observedAt,
                  workspaceDir,
                  writes: curatedWrites,
                }),
            }
          : {}),
      });
      if (!selectedSession && parsed && isMemorySessionDerived(parsed)) {
        excludedSessionIds.add(entry.sessionId);
      }
    }
  }

  const changedPaths = new Set(
    [...memoryRewrites, ...corpusRewrites].map((rewrite) => rewrite.relativePath),
  );
  const indexPlan = await planMemoryIndex(
    {
      changedPaths,
      removedPaths: new Set(
        corpusRewrites
          .filter((rewrite) => rewrite.content === null)
          .map((rewrite) => rewrite.relativePath),
      ),
      sessionIds,
      excludedSessionIds,
      entryKeys,
      corpusSnippets,
      quotations,
    },
    context.databaseOptions,
  );
  const report: MemoryForgetReport = {
    agentId: params.agentId,
    dryRun: params.dryRun === true,
    sessionIds: [...sessionIds].toSorted(),
    participantMatches: summarizeParticipantMatches(targets, params.participants),
    sessionResolutions: targets
      .map(({ sessionId, sessionKey, resolution }) =>
        sessionKey
          ? { sessionId, sessionKey, source: resolution }
          : { sessionId, source: resolution },
      )
      .toSorted((left, right) => left.sessionId.localeCompare(right.sessionId)),
    entryKeys: [...entryKeys].toSorted(),
    mixedLineageEntryKeys: [...mixedLineageEntryKeys].toSorted(),
    untargetableEntryKeys: [...untargetableEntryKeys].toSorted(),
    curatedWrites: [...curatedWrites.values()].toSorted((left, right) =>
      left.relativePath.localeCompare(right.relativePath),
    ),
    artifacts: {
      memoryFiles: memoryRewrites.length,
      memoryEntries: removedMemoryEntries,
      memoryLines: removedMemoryLines,
      sessionCorpusFiles: corpusRewrites.length,
      sessionCorpusLines: removedCorpusLines,
      indexChunks: indexPlan.chunks.length,
      indexSources: indexPlan.sources.length,
      ftsRows: indexPlan.ftsRows,
      vectorRows: indexPlan.vectorRows,
      embeddingCacheRows: indexPlan.embeddingCacheRows,
      shortTermEntries: shortTermEntries.length - retainedShortTerm.length,
      seenHashScopes: removedSeenScopes,
      backups: rewrittenBackups,
      originRows: allOrigins.filter((origin) => entryKeys.has(origin.entryKey)).length,
    },
    refusals,
  };
  if (params.dryRun || sessionIds.size === 0) {
    return { kind: "complete", report };
  }

  context.database ??= captureOpenClawAgentDatabaseExecution(context.databaseOptions);
  const execution = context.database;
  const acceptLineage = (lineage: MemoryForgetLineageResult): boolean => {
    if (lineage.current) {
      return true;
    }
    context.origins = lineage.origins;
    return false;
  };
  const chunkIds = indexPlan.chunks.map((chunk) => chunk.id);
  const lineage = {
    agentId: params.agentId,
    sessionIds: [...sessionIds],
    entryKeys: [...entryKeys],
    identity: lineageIdentity,
  };
  const purged = await withMemoryForgetWorker(
    context.databaseOptions,
    execution,
    {
      kind: "forget",
      prepareTombstones: !context.tombstoned,
      extensionPath: indexPlan.extensionPath,
    },
    async (scope) => {
      if (!context.tombstoned) {
        const marked = await scope.execute({ type: "forget.mark", input: lineage });
        if (!acceptLineage(marked)) {
          return false;
        }
        context.tombstoned = true;
      }
      return acceptLineage(
        await scope.execute({
          type: "forget.purge",
          input: {
            ...lineage,
            chunkIds,
            sources: indexPlan.sources,
            hasVectorTable: indexPlan.hasVectorTable,
          },
        }),
      );
    },
  );
  if (!purged) {
    return { kind: "reprepare" };
  }
  for (const key of removedPhaseSignalKeys) {
    await deleteMemoryCoreWorkspaceEntry({
      workspaceDir,
      namespace: SHORT_TERM_PHASE_SIGNAL_NAMESPACE,
      key,
    });
  }
  for (const { key } of removedShortTerm) {
    await deleteMemoryCoreWorkspaceEntry({
      workspaceDir,
      namespace: SHORT_TERM_RECALL_NAMESPACE,
      key,
    });
  }
  if (
    removedSeenScopes > 0 ||
    Object.keys(retainedFileStates).length !== Object.keys(ingestionState.files).length
  ) {
    await writeSessionIngestionState(workspaceDir, {
      ...ingestionState,
      files: retainedFileStates,
      seenMessages: Object.fromEntries(retainedSeenMessages),
    });
  }
  if (rewrittenBackups > 0) {
    await writeMemoryCoreWorkspaceEntries({
      namespace: DREAMING_MEMORY_BACKUP_NAMESPACE,
      workspaceDir,
      entries: nextBackups,
    });
  }
  for (const rewrite of [...memoryRewrites, ...corpusRewrites]) {
    await commitMemoryContent({
      workspaceDir,
      filePath: rewrite.absolutePath,
      tempPrefix: `${path.basename(rewrite.absolutePath)}.forget`,
      expectedHash: hashMemoryContent(rewrite.expectedContent),
      expectedContent: rewrite.expectedContent,
      allowInPlaceFallback: true,
      conflictMessage: `${path.basename(rewrite.absolutePath)} changed before the memory forget rewrite could commit`,
      content: rewrite.content,
    });
  }
  await withMemoryForgetWorker(
    context.databaseOptions,
    execution,
    { kind: "forget", prepareTombstones: false },
    (scope) =>
      scope.execute({
        type: "delete",
        input: { agentId: params.agentId, entryKeys: [...entryKeys] },
      }),
  );
  await updateSessionEvidence(workspaceDir, new Map(linked.map(({ key }) => [key, null])));
  return { kind: "complete", report };
}
