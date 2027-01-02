import { isDeepStrictEqual } from "node:util";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { isSessionRowAssistantMessage } from "../../gateway/session-row-transcript-preview.js";
import type { EngineConnection } from "../../infra/sql-connection.js";
import {
  createSqliteCommitReceipt,
  hasSqliteCommitReceiptCoverage,
  type SqliteCommittedFact,
} from "../../infra/sqlite-commit-receipt.js";
import {
  hasSqlitePostCommitScope,
  stageSqliteTransactionState,
} from "../../infra/sqlite-post-commit.js";
import {
  sessionChanges,
  sessionRowChangeSource,
  sessionChangeScopeAffectsStoredRows,
  type SessionRowChange,
} from "../../sessions/session-row-changes.js";
import { advanceSessionTranscriptUpdateVersion } from "../../sessions/transcript-events.js";
import { isSessionTranscriptTerminalModel } from "../../sessions/transcript-terminal-model.js";
import { resolveGlobalSingleton } from "../../shared/global-singleton.js";
import { findOpenClawAgentDatabaseIdentity } from "../../state/openclaw-agent-db-identity.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db.js";
import {
  readPreparedSessionEntryPublicationSource,
  preparedSharingChanges,
} from "./session-accessor.sqlite-entry-cache-publication-state.js";
import {
  prepareSessionActorTranscriptAuthority,
  readSessionActorTransactionState,
} from "./session-actor-transaction.js";
import type {
  SessionTranscriptAuthority,
  SessionTranscriptAuthorityReceipt,
} from "./session-transcript-authority.types.js";
import type { TranscriptEntryAnchor } from "./transcript-entry-anchor.js";

const staged = resolveGlobalSingleton(
  Symbol.for("openclaw.transcriptAuthorityStaged"),
  () => new WeakMap<EngineConnection, Map<string, SessionTranscriptAuthorityReceipt>>(),
);
const prepared = resolveGlobalSingleton(
  Symbol.for("openclaw.transcriptAuthorityChanges"),
  () =>
    new WeakMap<
      object,
      { fact: SqliteCommittedFact<SessionTranscriptAuthority>; publication: { final: boolean } }
    >(),
);

export function readPreparedSessionTranscriptChange(change: SessionRowChange) {
  return prepared.get(sessionRowChangeSource(change))?.fact;
}

export function preservesTranscriptSearchRows(
  value: SessionTranscriptAuthority | undefined,
  previousGeneration?: SessionTranscriptAuthority["generation"],
): boolean {
  return (
    value?.forwardSearchAppend === true &&
    value.projectionReady === true &&
    value.needsRebuild === 0 &&
    value.generation !== null &&
    value.rawSeq !== null &&
    value.indexedSeq === value.rawSeq &&
    !value.destructiveRewrite &&
    !value.unchangedPrefix &&
    (previousGeneration === undefined || previousGeneration === value.generation)
  );
}

export function readCommittedTranscriptRewrite(change: SessionRowChange) {
  const committed = readFinalTranscriptAuthority(change);
  if (!committed?.unchangedPrefix || !committed.generation) {
    return undefined;
  }
  const { identity } = readPreparedSessionEntryPublicationSource(change);
  if (!identity) {
    return undefined;
  }
  const { sessionId, generation, unchangedPrefix, rawSeq } = committed;
  return { sessionId, generation, unchangedPrefix, rawSeq, identity };
}

export function readCommittedTranscriptPrefix(
  change: SessionRowChange,
  source: Pick<TranscriptEntryAnchor, "sessionId" | "generation" | "rawSeq">,
  databaseIdentity: SessionTranscriptAuthorityReceipt["source"]["identity"],
): { generation: string; rawSeq: number | null } | undefined {
  const committed = readCommittedTranscriptRewrite(change);
  if (
    committed &&
    committed.identity === databaseIdentity &&
    committed.sessionId === source.sessionId &&
    committed.unchangedPrefix.previousGeneration === source.generation &&
    committed.unchangedPrefix.firstChangedSeq > source.rawSeq
  ) {
    return { generation: committed.generation, rawSeq: committed.rawSeq };
  }
  return undefined;
}

export function retainCompletedTurnTranscriptAnchor(
  source: TranscriptEntryAnchor,
  databaseIdentity: SessionTranscriptAuthorityReceipt["source"]["identity"],
) {
  let through = source;
  const release = sessionChanges.subscribeFacts((change) => {
    if (!("sessionKey" in change) || change.sessionKey !== source.sessionKey) {
      return;
    }
    const prefix = readCommittedTranscriptPrefix(change, through, databaseIdentity);
    if (prefix) {
      through = { ...source, generation: prefix.generation };
    }
  });
  return {
    get through() {
      return through;
    },
    release,
  };
}

function readFinalTranscriptAuthority(change: SessionRowChange) {
  const entry = prepared.get(sessionRowChangeSource(change));
  return !change.factsInvalidated && entry?.publication.final && entry.fact.kind === "postimage"
    ? entry.fact.value
    : undefined;
}

export function readFinalSessionTranscriptProjection(change: SessionRowChange) {
  const committed = readFinalTranscriptAuthority(change);
  return committed?.projectionReady ? committed : undefined;
}

function receiptChanges(
  receipt: SessionTranscriptAuthorityReceipt,
  agentId: string | undefined,
  storePath: string,
  publication = { final: true },
): SessionRowChange[] {
  return [...receipt.facts].map(([sessionKey, fact]) => {
    const change = sessionChanges.markFactsOnly(
      {
        agentId,
        storePath,
        sessionKey,
        scope: "transcript" as const,
        facts: { kind: "unchanged" as const },
      },
      fact.kind === "unchanged" ? undefined : advanceSessionTranscriptUpdateVersion,
    );
    prepared.set(change, { fact, publication });
    preparedSharingChanges.changes.set(change, {
      kind: "source",
      databaseIdentity: receipt.source.identity,
      canonicalPath: receipt.source.canonicalPath,
    });
    return change;
  });
}

function publishTranscriptFact(
  database: Pick<OpenClawAgentDatabase, "db" | "path"> & { agentId?: string },
  sessionKey: string,
  fact: SqliteCommittedFact<SessionTranscriptAuthority>,
): void {
  if (database.db.isTransaction && !hasSqlitePostCommitScope(database.db)) {
    return;
  }
  const source = findOpenClawAgentDatabaseIdentity(database);
  if (!source) {
    return;
  }
  const receipt = createSqliteCommitReceipt({
    source,
    domain: "session-transcript-context",
    keys: [sessionKey],
    readFact: () => fact,
  });
  const records = staged.get(database.db) ?? new Map<string, SessionTranscriptAuthorityReceipt>();
  const previous = records.get(sessionKey);
  if (fact.kind === "unchanged" && previous) {
    return;
  }
  const remove = () => {
    if (records.get(sessionKey) === receipt) {
      records.delete(sessionKey);
    }
    if (records.size === 0) {
      staged.delete(database.db);
    }
  };
  const publication = { final: false };
  const stagedPublication = stageSqliteTransactionState(database.db, {
    stage() {
      staged.set(database.db, records);
      records.set(sessionKey, receipt);
    },
    commit() {
      publication.final = records.get(sessionKey) === receipt;
      remove();
    },
    rollback() {
      if (previous) {
        records.set(sessionKey, previous);
      } else {
        remove();
      }
    },
  });
  publication.final = !stagedPublication;
  sessionChanges.emitBatch(
    receiptChanges(receipt, database.agentId, database.path, publication),
    database.db,
  );
}

export function publishSessionTranscriptAuthority(
  database: OpenClawAgentDatabase,
  context: SessionTranscriptAuthority,
): void {
  const previous = staged.get(database.db)?.get(context.sessionKey)?.facts.get(context.sessionKey);
  let preparedContext = context;
  if (context.lastAssistantMessage === "unchanged") {
    if (previous?.kind === "postimage" && previous.value.sessionId === context.sessionId) {
      preparedContext = {
        ...context,
        lastAssistantMessage:
          previous.value.lastAssistantMessage === undefined
            ? "unknown"
            : previous.value.lastAssistantMessage,
      };
    }
  }
  const postimage = prepareSessionActorTranscriptAuthority(database, preparedContext);
  const keepForward =
    !previous ||
    previous.kind === "unchanged" ||
    (previous.kind === "postimage" &&
      previous.value.sessionId === postimage.sessionId &&
      preservesTranscriptSearchRows(previous.value, postimage.generation));
  publishTranscriptFact(database, context.sessionKey, {
    kind: "postimage",
    value: Object.freeze(
      postimage.forwardSearchAppend && !keepForward
        ? { ...postimage, forwardSearchAppend: undefined }
        : postimage,
    ),
  });
}

export function publishIndeterminateTranscriptAppend(
  database: OpenClawAgentDatabase,
  sessionKey: string,
): void {
  publishTranscriptFact(database, sessionKey, { kind: "unknown" });
}

export function publishForwardTranscriptAppendFromActor(
  database: OpenClawAgentDatabase,
  actor: NonNullable<ReturnType<typeof readSessionActorTransactionState>>,
  sessionId: string,
  sessionKey: string,
): void {
  const projection = actor.transcript.projection;
  if (
    projection?.needsRebuild ||
    projection?.hasUnclassifiedEvents ||
    projection?.indexedSeq !== actor.hot.transcript.version.rawSeq
  ) {
    publishTranscriptFact(database, sessionKey, { kind: "unknown" });
    return;
  }
  publishSessionTranscriptAuthority(database, {
    ...actor.hot.transcript.version,
    sessionId,
    sessionKey,
    leafEventId: projection.leafEventId ?? null,
    indexedSeq: projection.indexedSeq,
    activeMessageCount: projection.activeMessageCount ?? null,
    needsRebuild: 0,
    projectionReady: true,
    forwardSearchAppend: true,
  });
}

export function publishUnchangedSessionTranscriptAuthority(
  database: Pick<OpenClawAgentDatabase, "db" | "path"> & { agentId?: string },
  sessionKey: string,
): void {
  publishTranscriptFact(database, sessionKey, { kind: "unchanged" });
}

export function readStagedSessionTranscriptAuthority(database: { db: EngineConnection }) {
  const records = staged.get(database.db);
  const transferable = [...(records?.values() ?? [])].filter(
    (receipt) => typeof receipt.source.identity === "string",
  );
  return transferable.length ? transferable : undefined;
}

export function readStagedSessionTranscriptUpdatedAt(
  database: { db: EngineConnection },
  sessionId: string,
): number | undefined {
  let updatedAt: number | undefined;
  for (const receipt of readStagedSessionTranscriptAuthority(database) ?? []) {
    for (const fact of receipt.facts.values()) {
      if (
        fact.kind === "postimage" &&
        fact.value.sessionId === sessionId &&
        fact.value.updatedAt !== null
      ) {
        updatedAt = Math.max(updatedAt ?? 0, fact.value.updatedAt);
      }
    }
  }
  return updatedAt;
}

export function parseSessionTranscriptAuthorityReceipts(
  value: unknown,
): readonly SessionTranscriptAuthorityReceipt[] | undefined {
  return Array.isArray(value) && value.every(isTranscriptReceipt) ? value : undefined;
}

export function publishUnchangedSessionTranscriptReceipts(
  receipts: readonly SessionTranscriptAuthorityReceipt[] | undefined,
): void {
  if (!receipts) {
    return;
  }
  if (
    !parseSessionTranscriptAuthorityReceipts(receipts) ||
    receipts.some((receipt) =>
      [...receipt.facts.values()].some((fact) => fact.kind !== "unchanged"),
    )
  ) {
    throw new Error("Transcript materialization changed its content authority receipt");
  }
  publishCommittedSessionTranscriptReceipts(receipts);
}

export function publishCommittedSessionTranscriptReceipts(
  receipts: readonly SessionTranscriptAuthorityReceipt[] | undefined,
): void {
  sessionChanges.emitBatch(
    (receipts ?? []).flatMap((receipt) =>
      receiptChanges(receipt, undefined, receipt.source.canonicalPath ?? receipt.source.filename),
    ),
  );
}

function isTranscriptReceipt(value: unknown): value is SessionTranscriptAuthorityReceipt {
  if (!isRecord(value) || !isRecord(value.source) || !(value.facts instanceof Map)) {
    return false;
  }
  const keys = [...value.facts.keys()];
  if (
    !keys.every((key) => typeof key === "string") ||
    typeof value.source.identity !== "string" ||
    typeof value.source.incarnation !== "string"
  ) {
    return false;
  }
  if (
    !hasSqliteCommitReceiptCoverage(value, {
      source: { identity: value.source.identity, incarnation: value.source.incarnation },
      domain: "session-transcript-context",
      keys,
    })
  ) {
    return false;
  }
  const nullableNumber = (number: unknown) =>
    number === null || (typeof number === "number" && Number.isSafeInteger(number));
  for (const [key, fact] of value.facts) {
    if (!isRecord(fact)) {
      return false;
    }
    if (fact.kind !== "postimage") {
      continue;
    }
    const row = fact.value;
    if (
      !isRecord(row) ||
      row.sessionKey !== key ||
      typeof row.sessionId !== "string" ||
      (row.generation !== null && typeof row.generation !== "string") ||
      (row.unchangedPrefix !== undefined &&
        (!isRecord(row.unchangedPrefix) ||
          typeof row.unchangedPrefix.previousGeneration !== "string" ||
          !Number.isSafeInteger(row.unchangedPrefix.firstChangedSeq))) ||
      (row.leafEventId !== null && typeof row.leafEventId !== "string") ||
      ![row.rawSeq, row.updatedAt, row.indexedSeq, row.activeMessageCount].every(nullableNumber) ||
      (row.needsRebuild !== null && row.needsRebuild !== 0 && row.needsRebuild !== 1) ||
      (row.projectionReady !== undefined && row.projectionReady !== true) ||
      (row.forwardSearchAppend !== undefined && row.forwardSearchAppend !== true) ||
      (row.destructiveRewrite !== undefined && row.destructiveRewrite !== true) ||
      (row.hasMessages !== undefined && typeof row.hasMessages !== "boolean") ||
      (row.lastMessagePreview !== undefined &&
        row.lastMessagePreview !== null &&
        typeof row.lastMessagePreview !== "string") ||
      (row.lastAssistantMessage !== undefined &&
        row.lastAssistantMessage !== null &&
        row.lastAssistantMessage !== "unknown" &&
        row.lastAssistantMessage !== "unchanged" &&
        !isSessionRowAssistantMessage(row.lastAssistantMessage)) ||
      (row.terminalModel !== undefined &&
        row.terminalModel !== null &&
        !isSessionTranscriptTerminalModel(row.terminalModel))
    ) {
      return false;
    }
  }
  return true;
}

export function retainSessionTranscriptWorkerPublication(params: {
  agentId: string;
  storePath: string;
  databaseIdentity: string;
}) {
  let receipts: readonly SessionTranscriptAuthorityReceipt[] = [];
  const superseded = new Set<string>();
  let stop: (() => void) | undefined;
  return {
    begin(value: readonly SessionTranscriptAuthorityReceipt[] | undefined) {
      if (value && (!Array.isArray(value) || !value.every(isTranscriptReceipt))) {
        throw new Error("Transcript worker omitted its authority postimage");
      }
      receipts = value ?? [];
      superseded.clear();
      stop?.();
      stop = receipts.length
        ? sessionChanges.subscribeFacts((change) => {
            if (!sessionChangeScopeAffectsStoredRows(change)) {
              return;
            }
            const source = readPreparedSessionEntryPublicationSource(change);
            if (source.identity !== undefined && source.identity !== params.databaseIdentity) {
              return;
            }
            if (source.identity === undefined) {
              const scope = "all" in change ? change.scope : change;
              if (
                typeof scope === "object" &&
                ((scope.storePath && scope.storePath !== params.storePath) ||
                  (scope.agentId && scope.agentId !== params.agentId))
              ) {
                return;
              }
            }
            const transcript = readPreparedSessionTranscriptChange(change);
            if (!change.factsInvalidated && transcript?.kind === "unchanged") {
              return;
            }
            if (
              !transcript &&
              "sessionKey" in change &&
              change.facts?.kind !== "removed" &&
              !(
                (change.facts?.kind === "entry" || change.facts?.kind === "replacement") &&
                change.facts.lifecycleChanged
              ) &&
              !change.factsInvalidated
            ) {
              return;
            }
            for (const receipt of receipts) {
              for (const key of receipt.facts.keys()) {
                if ("all" in change || change.sessionKey === key) {
                  superseded.add(key);
                }
              }
            }
          })
        : undefined;
    },
    settle(
      committed: boolean,
      outcomeUnknown: boolean,
      confirmation: unknown = receipts,
    ): SessionRowChange[] {
      const unknown = outcomeUnknown || (committed && !isDeepStrictEqual(receipts, confirmation));
      stop?.();
      stop = undefined;
      const changes: SessionRowChange[] = [];
      for (const receipt of receipts) {
        const valid = receipt.source.identity === params.databaseIdentity;
        for (const [key, fact] of receipt.facts) {
          if (superseded.has(key)) {
            continue;
          }
          const installed =
            committed && !unknown && valid
              ? fact
              : unknown || !valid
                ? { kind: "unknown" as const }
                : undefined;
          if (installed) {
            changes.push(
              ...receiptChanges(
                { ...receipt, facts: new Map([[key, installed]]) },
                params.agentId,
                params.storePath,
              ),
            );
          }
        }
      }
      receipts = [];
      return changes;
    },
  };
}
