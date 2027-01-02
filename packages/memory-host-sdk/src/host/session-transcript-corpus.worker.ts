import path from "node:path";
import { resolveSessionAgentId } from "../../../../src/agents/agent-scope.js";
import { parseUsageCountedSessionIdFromFileName } from "../../../../src/config/sessions/artifacts.js";
import { canonicalizeMainSessionAlias } from "../../../../src/config/sessions/main-session.js";
import type {
  SessionTranscriptInstance,
  SessionTranscriptStats,
} from "../../../../src/config/sessions/session-accessor.sqlite-contract.js";
import type { SessionEntry } from "../../../../src/config/sessions/types.js";
import {
  classifySessionEntry,
  collectCronGeneratedSessionKeys,
} from "./session-transcript-corpus-policy.js";
import type {
  SessionTranscriptCorpusEntry,
  SessionTranscriptCorpusOptions,
  SessionTranscriptCorpusScope,
  SessionTranscriptCorpusArtifact,
} from "./session-transcript-corpus.types.js";

function sqliteContentRevision(readStats: () => SessionTranscriptStats | null | undefined) {
  try {
    const stats = readStats();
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

export function projectSessionTranscriptCorpusEntries(
  scope: SessionTranscriptCorpusScope,
  options: SessionTranscriptCorpusOptions,
  artifacts: readonly SessionTranscriptCorpusArtifact[],
  sessionEntries: readonly SessionEntrySummary[],
  inventory: {
    retainedInstances: readonly SessionTranscriptInstance[];
    ownershipInstances: readonly SessionTranscriptInstance[];
    archives: readonly { archiveName: string; sessionId: string; sessionKey: string }[];
    readStats: (sessionId: string, sessionKey: string) => SessionTranscriptStats | null | undefined;
  },
): SessionTranscriptCorpusEntry[] {
  const { cfg, normalizedAgentId, storePath, isSharedFixedStore } = scope;
  const { retainedInstances, ownershipInstances, archives } = inventory;
  const includeContentRevision = options.includeContentRevision !== false;
  const activeEntriesBySessionId = new Map<string, SessionTranscriptCorpusEntry>();
  const entryOwnersBySessionId = new Map<string, string>();
  const pluginOwnersBySessionId = new Map<string, string>();
  for (const instance of ownershipInstances) {
    if (instance.provenanceKnown && instance.entry.pluginOwnerId) {
      pluginOwnersBySessionId.set(instance.sessionId, instance.entry.pluginOwnerId);
    }
  }
  const archivedIdentitiesByName = new Map(
    archives.map((archive) => [archive.archiveName, archive]),
  );
  const cronGeneratedSessionKeys = collectCronGeneratedSessionKeys([
    ...retainedInstances.map(({ entry, sessionKey }) => ({ entry, sessionKey })),
    ...sessionEntries,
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
    const contentRevision = includeContentRevision
      ? sqliteContentRevision(() => inventory.readStats(sessionId, transcriptKey))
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
    if (ownerAgentId !== normalizedAgentId) {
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
  const corpusEntries = [...activeEntriesBySessionId.values()];
  if (options.includeRetainedSqlite) {
    for (const instance of retainedInstances) {
      if (activeEntriesBySessionId.has(instance.sessionId)) {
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
