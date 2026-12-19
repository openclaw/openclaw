import path from "node:path";
import { resolveSessionAgentId } from "../../../../src/agents/agent-scope.js";
import { parseUsageCountedSessionIdFromFileName } from "../../../../src/config/sessions/artifacts.js";
import { canonicalizeMainSessionAlias } from "../../../../src/config/sessions/main-session.js";
import { listSessionEntriesReadOnly } from "../../../../src/config/sessions/session-accessor.sqlite-entry-list.read.js";
import { readSelectedSessionEntriesInDatabase } from "../../../../src/config/sessions/session-accessor.sqlite-entry-selected.read.js";
import { resolveSqliteScope } from "../../../../src/config/sessions/session-accessor.sqlite-read-scope.js";
import { toDatabaseOptions } from "../../../../src/config/sessions/session-accessor.sqlite-scope-helpers.js";
import { readTranscriptStatsBatchReadOnlySync } from "../../../../src/config/sessions/session-accessor.sqlite-transcript-stats-read.js";
import type { CanonicalSessionReaderContinuation } from "../../../../src/config/sessions/session-canonical-key.js";
import {
  listSessionTranscriptArchivesReadOnly,
  listSessionTranscriptInstances,
} from "../../../../src/config/sessions/session-history-read.js";
import type { SessionEntry } from "../../../../src/config/sessions/types.js";
import { withOpenClawAgentDatabaseReadOnly } from "../../../../src/state/openclaw-agent-db-readonly.js";
import {
  classifySessionEntry,
  collectCronGeneratedSessionKeys,
  readParentSessionKeys,
} from "./session-transcript-corpus-policy.js";
import type {
  SessionTranscriptCorpusEntry,
  SessionTranscriptCorpusOptions,
  SessionTranscriptCorpusScope,
  SessionTranscriptCorpusArtifact,
} from "./session-transcript-corpus.types.js";

function sqliteContentRevision(params: {
  agentId: string;
  env: NodeJS.ProcessEnv;
  sessionId: string;
  sessionKey?: string;
  storePath: string;
}): string | undefined {
  try {
    const stats = readTranscriptStatsBatchReadOnlySync([params])[0];
    if (!stats) {
      return undefined;
    }
    return [
      "sqlite",
      stats.maxSeq,
      stats.sizeBytes,
      stats.eventCount,
      stats.lastMutationAtMs ?? "",
      stats.lastObservedMutationAtMs ?? "",
    ].join(":");
  } catch {
    return undefined;
  }
}

type SessionEntrySummary = {
  sessionKey: string;
  entry: SessionEntry;
};

function toArtifactCorpusEntry(
  agentId: string,
  artifactPath: string,
  sessionId: string,
  primaryEntry?: SessionTranscriptCorpusEntry,
  contentRevision?: string,
): SessionTranscriptCorpusEntry {
  return {
    agentId,
    artifactKind: "archive-artifact",
    sessionFile: artifactPath,
    sessionId,
    ...(contentRevision ? { contentRevision } : {}),
    ...(primaryEntry?.generatedByDreamingNarrative ? { generatedByDreamingNarrative: true } : {}),
    ...(primaryEntry?.generatedByCronRun ? { generatedByCronRun: true } : {}),
    sessionKind: primaryEntry?.sessionKind ?? "unknown",
  };
}

function projectSessionTranscriptCorpusEntries(
  scope: SessionTranscriptCorpusScope,
  options: SessionTranscriptCorpusOptions,
  artifacts: readonly SessionTranscriptCorpusArtifact[],
  archivedIdentitiesByName: ReadonlyMap<
    string,
    ReturnType<typeof listSessionTranscriptArchivesReadOnly>[number]
  >,
  sessionEntries: readonly SessionEntrySummary[],
  lineageEntries: readonly SessionEntrySummary[],
  databasePath = scope.storePath,
  continuation?: CanonicalSessionReaderContinuation,
): SessionTranscriptCorpusEntry[] {
  const { cfg, env, normalizedAgentId, storePath, isSharedFixedStore } = scope;
  const includeContentRevision = options.includeContentRevision !== false;
  const activeEntriesBySessionId = new Map<string, SessionTranscriptCorpusEntry>();
  const entryOwnersBySessionId = new Map<string, string>();
  const instanceScope = {
    agentId: normalizedAgentId,
    env,
    hydrateSkillPromptRefs: false,
    includeParticipants: false,
    projection: "list",
    readConsistency: "latest",
    storePath: databasePath,
  } satisfies Parameters<typeof listSessionTranscriptInstances>[0];
  const retainedInstances = options.includeRetainedSqlite
    ? listSessionTranscriptInstances(instanceScope, {}, continuation)
    : [];
  const retainedInstanceIds = new Set(retainedInstances.map((instance) => instance.sessionId));
  const activeSessionIdsToRead = [
    ...new Set(
      sessionEntries.flatMap(({ entry }) => {
        const sessionId = entry.sessionId?.trim();
        return sessionId && !retainedInstanceIds.has(sessionId) ? [sessionId] : [];
      }),
    ),
  ];
  const ownershipInstances = [
    ...retainedInstances,
    ...(activeSessionIdsToRead.length > 0
      ? listSessionTranscriptInstances(
          instanceScope,
          { includeAllWindows: true, sessionIds: activeSessionIdsToRead },
          continuation,
        )
      : []),
  ];
  const pluginOwnersBySessionId = new Map<string, string>();
  for (const instance of ownershipInstances) {
    if (instance.provenanceKnown && instance.entry.pluginOwnerId) {
      pluginOwnersBySessionId.set(instance.sessionId, instance.entry.pluginOwnerId);
    }
  }
  const cronGeneratedSessionKeys = collectCronGeneratedSessionKeys([
    ...retainedInstances.map(({ entry, sessionKey }) => ({ entry, sessionKey })),
    ...lineageEntries,
  ]);
  const toSqliteEntry = (
    agentId: string,
    sessionId: string,
    sessionKey: string,
    entry: SessionEntry,
    artifactKind: "active-session" | "retained-session",
    updatedAtMs?: number,
  ): SessionTranscriptCorpusEntry => {
    const classification = classifySessionEntry(sessionKey, entry, cronGeneratedSessionKeys);
    const transcriptKey = artifactKind === "active-session" ? sessionKey.trim() : sessionKey;
    const pluginOwnerId = pluginOwnersBySessionId.get(sessionId);
    const contentRevision =
      includeContentRevision && !options.target?.artifactPath
        ? sqliteContentRevision({
            agentId,
            env,
            sessionId,
            ...(transcriptKey ? { sessionKey: transcriptKey } : {}),
            storePath: databasePath,
          })
        : undefined;
    return {
      agentId,
      artifactKind,
      sessionFile: transcriptKey,
      sessionId,
      ...(contentRevision ? { contentRevision } : {}),
      transcriptSource: "sqlite",
      storePath,
      ...(updatedAtMs !== undefined ? { updatedAtMs } : {}),
      ...(transcriptKey ? { sessionKey: transcriptKey } : {}),
      ...(pluginOwnerId ? { pluginOwnerId } : {}),
      ...(classification.generatedByDreamingNarrative
        ? { generatedByDreamingNarrative: true }
        : {}),
      ...(classification.generatedByCronRun ? { generatedByCronRun: true } : {}),
      sessionKind: classification.sessionKind,
    };
  };
  const resolveSessionOwnership = (key: string) => {
    const sessionKey = isSharedFixedStore
      ? key
      : canonicalizeMainSessionAlias({
          cfg,
          agentId: normalizedAgentId,
          sessionKey: key,
        });
    const ownerAgentId = resolveSessionAgentId({
      config: cfg,
      sessionKey,
      ...(isSharedFixedStore ? {} : { fallbackAgentId: normalizedAgentId }),
    });
    return { sessionKey, ownerAgentId };
  };
  for (const summary of sessionEntries) {
    const { ownerAgentId } = resolveSessionOwnership(summary.sessionKey);
    const sessionId = summary.entry.sessionId?.trim();
    if (!sessionId) {
      continue;
    }
    entryOwnersBySessionId.set(sessionId, ownerAgentId);
    if (
      ownerAgentId !== normalizedAgentId ||
      (options.target && sessionId !== options.target.sessionId)
    ) {
      continue;
    }
    const entry = toSqliteEntry(
      ownerAgentId,
      sessionId,
      summary.sessionKey,
      summary.entry,
      "active-session",
      Number.isFinite(summary.entry.updatedAt) ? summary.entry.updatedAt : undefined,
    );
    activeEntriesBySessionId.set(sessionId, entry);
  }
  const includeUnownedArtifacts = !isSharedFixedStore;
  const corpusEntries = options.target?.artifactPath ? [] : [...activeEntriesBySessionId.values()];
  if (options.includeRetainedSqlite) {
    for (const instance of retainedInstances) {
      if (
        activeEntriesBySessionId.has(instance.sessionId) ||
        (options.target &&
          (options.target.artifactPath || instance.sessionId !== options.target.sessionId))
      ) {
        continue;
      }
      const { sessionKey, ownerAgentId } = resolveSessionOwnership(instance.sessionKey);
      if (
        ownerAgentId !== normalizedAgentId ||
        !instance.provenanceKnown ||
        instance.acpOwned ||
        instance.entry.pluginOwnerId ||
        instance.entry.hookExternalContentSource
      ) {
        continue;
      }
      corpusEntries.push(
        toSqliteEntry(
          ownerAgentId,
          instance.sessionId,
          sessionKey,
          instance.entry,
          "retained-session",
          instance.updatedAtMs,
        ),
      );
    }
  }
  for (const { path: artifactPath, contentRevision } of artifacts) {
    const artifactName = path.basename(artifactPath);
    const archivedIdentity = archivedIdentitiesByName.get(artifactName);
    const primarySessionId =
      archivedIdentity?.sessionId ?? parseUsageCountedSessionIdFromFileName(artifactName);
    if (!primarySessionId) {
      continue;
    }
    const primaryEntry = activeEntriesBySessionId.get(primarySessionId);
    const primaryOwner = entryOwnersBySessionId.get(primarySessionId);
    if (primaryOwner && primaryOwner !== normalizedAgentId) {
      continue;
    }
    if (!primaryOwner && !archivedIdentity && !includeUnownedArtifacts) {
      continue;
    }
    corpusEntries.push({
      ...toArtifactCorpusEntry(
        normalizedAgentId,
        artifactPath,
        primarySessionId,
        primaryEntry,
        contentRevision,
      ),
      ...(archivedIdentity?.sessionKey ? { sessionKey: archivedIdentity.sessionKey } : {}),
      ...(archivedIdentity ? { storePath } : {}),
    });
  }
  return corpusEntries;
}

function readCorpusSessionEntries(
  scope: SessionTranscriptCorpusScope,
  options: SessionTranscriptCorpusOptions,
  continuation?: CanonicalSessionReaderContinuation,
): { entries: SessionEntrySummary[]; lineage: SessionEntrySummary[] } {
  const input = {
    agentId: scope.normalizedAgentId,
    clone: false,
    env: scope.env,
    hydrateSkillPromptRefs: false,
    projection: "list",
    storePath: scope.storePath,
  } as const;
  const target = options.target;
  if (!target || options.includeRetainedSqlite) {
    const entries = listSessionEntriesReadOnly(input, { continuation });
    return { entries, lineage: entries };
  }
  const result = withOpenClawAgentDatabaseReadOnly(
    (database) => {
      const entries = readSelectedSessionEntriesInDatabase(database, [], {
        continuation,
        transcriptSessionIds: [target.sessionId],
      });
      const lineage = [...entries];
      const visited = new Set(entries.map(({ sessionKey }) => sessionKey));
      let parents = entries.flatMap(({ entry }) => readParentSessionKeys(entry));
      while (parents.length) {
        const keys = [...new Set(parents)].filter((key) => !visited.has(key));
        if (!keys.length) {
          break;
        }
        keys.forEach((key) => visited.add(key));
        const ancestors = readSelectedSessionEntriesInDatabase(database, keys, { continuation });
        lineage.push(...ancestors);
        parents = ancestors.flatMap(({ entry }) => readParentSessionKeys(entry));
      }
      return { entries, lineage };
    },
    toDatabaseOptions(resolveSqliteScope({ ...input, sessionKey: "" })),
  );
  return result.found ? result.value : { entries: [], lineage: [] };
}

export function readSessionTranscriptCorpusInventory(
  scope: SessionTranscriptCorpusScope,
  options: SessionTranscriptCorpusOptions,
  artifacts: readonly SessionTranscriptCorpusArtifact[],
  databasePath: string,
  continuation?: CanonicalSessionReaderContinuation,
): SessionTranscriptCorpusEntry[] {
  const selectedArtifacts = options.target
    ? artifacts.filter((artifact) => artifact.path === options.target?.artifactPath)
    : artifacts;
  const archivedIdentitiesByName = new Map(
    listSessionTranscriptArchivesReadOnly({
      agentId: scope.normalizedAgentId,
      env: scope.env,
      archiveNames: selectedArtifacts.map((artifact) => path.basename(artifact.path)),
      storePath: databasePath,
    }).map((archive) => [archive.archiveName, archive]),
  );
  const artifactName = options.target?.artifactPath && path.basename(options.target.artifactPath);
  const targetSessionId = artifactName
    ? (archivedIdentitiesByName.get(artifactName)?.sessionId ??
      parseUsageCountedSessionIdFromFileName(artifactName))
    : options.target?.sessionId;
  const selectedOptions =
    targetSessionId && options.target
      ? { ...options, target: { ...options.target, sessionId: targetSessionId } }
      : options;
  const { entries, lineage } = readCorpusSessionEntries(
    { ...scope, storePath: databasePath },
    selectedOptions,
    continuation,
  );
  return projectSessionTranscriptCorpusEntries(
    scope,
    selectedOptions,
    selectedArtifacts,
    archivedIdentitiesByName,
    entries,
    lineage,
    databasePath,
    continuation,
  );
}
