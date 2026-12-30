import { randomUUID } from "node:crypto";
import { normalizeProviderId } from "@openclaw/model-catalog-core/provider-id";
import { runSqliteReadSnapshotSync } from "../../infra/sqlite-transaction.js";
import { createSubsystemLogger } from "../../logging/subsystem.js";
import {
  assertModelSelectionUnlocked,
  MODEL_SELECTION_LOCKED_PARENT_FORK_MESSAGE,
} from "../../sessions/model-overrides.js";
import type { OpenClawAgentDatabase } from "../../state/openclaw-agent-db-contract.js";
import type { AgentWorkerOperationContext } from "../../state/openclaw-agent-operation-context.js";
import { forkCliHistoryBoundary } from "./cli-history-boundary.js";
import { forkCliSessionBindings, resolveCliTranscriptResumeStart } from "./cli-session-binding.js";
import type {
  ForkSessionEntryFromParentTargetResult,
  ForkSessionFromParentTranscriptResult,
  SessionParentForkDecision,
} from "./session-accessor.sqlite-contract.js";
import {
  normalizeLifecycleTarget,
  readSessionIdentitySnapshot,
  resolveLifecyclePrimaryEntry,
  writeSessionEntry,
} from "./session-accessor.sqlite-entry-store.js";
import {
  decideSqliteParentForkFromTail,
  needsParentForkIndex,
} from "./session-accessor.sqlite-parent-fork-tail.worker.js";
import {
  buildForkedChildTranscriptEvents,
  hasCommittedParentFork,
  estimateParentForkPromptTokens,
  planParentForkDecision,
  resolveParentForkLimitDecision,
  resolveParentForkSourceTranscript,
  type ParentForkSourceTranscript,
} from "./session-accessor.sqlite-parent-fork.js";
import {
  hydrateSqliteParentForkEvent,
  planSqliteParentForkSource,
  readSqliteParentForkContextSource,
} from "./session-accessor.sqlite-parent-plan.js";
import { loadTranscriptEventsFromDatabase } from "./session-accessor.sqlite-read.js";
import { prepareSessionEntryReplacementPublication } from "./session-accessor.sqlite-replacement-publication.js";
import {
  formatLegacySqliteSessionMarkerForScope,
  type ResolvedSqliteScope,
} from "./session-accessor.sqlite-scope.js";
import { readTranscriptEventAtSeqInTransaction } from "./session-accessor.sqlite-transcript-metadata-read.js";
import { ensureTranscriptSessionRoot } from "./session-accessor.sqlite-transcript-state.js";
import { appendTranscriptEventsInTransaction } from "./session-accessor.sqlite-transcript-store.js";
import { readSessionColdTranscript } from "./session-cold-storage-state.js";
import { isIndexedSessionEntry } from "./session-entry-codec.js";
import {
  buildSessionForkSource,
  preserveSqliteSameKeySessionRolloverLineage,
} from "./session-entry-lineage.js";
import { transferSessionEntryWorkerCandidate } from "./session-entry-patch.worker.js";
import { SESSION_RUN_USAGE_CLEAR_PATCH } from "./session-entry-projection.js";
import type {
  ParentForkCandidate,
  ParentForkCommit,
  ParentForkEntryParams,
  ParentForkEntryPreparation,
  ParentForkTailOptions,
  PreparedSharedFork,
  SharedParentForkRequest,
  SessionForkOperations,
} from "./session-parent-fork.types.js";
import {
  commitSharedSessionFork,
  decideSharedForkLimit,
  isSharedForkSourceCurrent,
  prepareSharedSessionFork,
} from "./session-shared-fork.js";
import { normalizeStoreSessionKey } from "./store-entry.js";
import { storesWholeTranscript } from "./transcript-v2-read.js";
import type { InternalSessionEntry, SessionEntry } from "./types.js";
import { mergeSessionEntry } from "./types.js";

export function prepareParentForkEntry(
  params: ParentForkEntryParams,
  { open }: Pick<AgentWorkerOperationContext, "open">,
): ParentForkEntryPreparation {
  const database = open();
  const parentTarget = normalizeLifecycleTarget(params.parentTarget);
  const sessionTarget = normalizeLifecycleTarget(params.sessionTarget);
  return runSqliteReadSnapshotSync(database.db, () => {
    return {
      parentEntry: resolveLifecyclePrimaryEntry(database, parentTarget)?.entry,
      base: resolveLifecyclePrimaryEntry(database, sessionTarget)?.entry ?? params.fallbackEntry,
    };
  });
}

function readThreadContextSource(
  database: OpenClawAgentDatabase,
  sessionId: string,
  forkFrom?: "last-completed",
  skipLabels?: boolean,
) {
  return readSqliteParentForkContextSource(
    database,
    { agentId: database.agentId, path: database.path, sessionId },
    { forkFrom, threadFork: true, skipLabels },
  );
}

function decideFromThreadContext(
  database: OpenClawAgentDatabase,
  parentEntry: SessionEntry,
  options: ParentForkTailOptions,
) {
  const source = readSessionColdTranscript(database.db, parentEntry.sessionId)
    ? null
    : readThreadContextSource(database, parentEntry.sessionId, options.forkFrom, true);
  return (
    source && planParentForkDecision(parentEntry, estimateParentForkPromptTokens(source), options)
  );
}

export function readParentForkSource(
  input: SessionForkOperations["session.parentFork.source"]["input"],
  { open }: Pick<AgentWorkerOperationContext, "open">,
) {
  const database = open();
  if (input.decideFor && input.contextOnly) {
    return { waitForIndex: needsParentForkIndex(database, input.decideFor, input) };
  }
  if (input.decideFor) {
    return (
      decideSqliteParentForkFromTail(database, input.decideFor, input) ??
      (input.fromContext ? decideFromThreadContext(database, input.decideFor, input) : null)
    );
  }
  return (
    (input.fromContext
      ? readThreadContextSource(database, input.sessionId, input.forkFrom)
      : null) ??
    resolveParentForkSourceTranscript(
      loadTranscriptEventsFromDatabase(database, input.sessionId),
      input.forkFrom,
    )
  );
}

export function readSharedParentFork(
  input: SharedParentForkRequest,
  { open }: Pick<AgentWorkerOperationContext, "open">,
) {
  const database = open();
  const { limit, ...request } = input;
  return runSqliteReadSnapshotSync(database.db, () => {
    const shared = prepareSharedSessionFork(database, request);
    const decision = shared && limit ? decideSharedForkLimit(database, request, limit) : undefined;
    if (decision) {
      return { decision };
    }
    return shared && limit
      ? { ...shared, sharedFork: { ...shared.sharedFork, limit: { maxTokens: limit.maxTokens } } }
      : shared;
  });
}

export function commitParentFork(input: ParentForkCommit, context: AgentWorkerOperationContext) {
  return context.writeTransaction(
    "session.parent-fork.commit",
    "Session parent fork",
    (database) => {
      const sessionKey =
        input.kind === "entry"
          ? normalizeLifecycleTarget(input.params.sessionTarget).canonicalKey
          : normalizeStoreSessionKey(input.params.sessionKey);
      const previous = readSessionIdentitySnapshot(database, [sessionKey]);
      const result = commitParentForkInTransaction(database, input, context.options);
      const candidate: ParentForkCandidate = {
        kind: "session-parent-fork",
        result,
        publication: prepareSessionEntryReplacementPublication(
          {
            previous,
            current: readSessionIdentitySnapshot(database, [sessionKey]),
            pendingArchiveRecovery: false,
            membershipInvalidatedKeys: result.status === "forked" ? [sessionKey] : [],
            maintenancePlans: [],
          },
          database,
        ),
      };
      return transferSessionEntryWorkerCandidate(database, context.admit, candidate);
    },
  );
}

function commitParentForkInTransaction(
  database: OpenClawAgentDatabase,
  input: ParentForkCommit,
  options: AgentWorkerOperationContext["options"],
): ParentForkCandidate["result"] {
  return input.kind === "entry"
    ? commitEntry(database, input, { options })
    : forkSqliteParentTranscriptInTransaction(
        database,
        {
          ...options,
          agentId: input.agentId,
          databaseAgentId: options.agentId,
          sessionKey: input.params.sessionKey,
        },
        {
          ...input.params,
          targetSessionKey: input.params.sessionKey,
          source: input.source,
          parentSessionFile: input.parentSessionFile,
          shared: input.shared,
        },
      );
}

function commitEntry(
  database: OpenClawAgentDatabase,
  input: Extract<ParentForkCommit, { kind: "entry" }>,
  context: Pick<AgentWorkerOperationContext, "options">,
): Extract<
  ParentForkCandidate["result"],
  { status: "forked" | "skipped" | "missing-entry" | "missing-parent" | "failed" }
> {
  const { params, patch } = input;
  const parentTarget = normalizeLifecycleTarget(params.parentTarget);
  const sessionTarget = normalizeLifecycleTarget(params.sessionTarget);
  const parentEntry = resolveLifecyclePrimaryEntry(database, parentTarget)?.entry;
  const base = resolveLifecyclePrimaryEntry(database, sessionTarget)?.entry ?? params.fallbackEntry;
  if (!parentEntry?.sessionId) {
    return { status: "missing-parent" };
  }
  if (!base) {
    return { status: "missing-entry" };
  }
  if (patch?.skipExisting && base.sessionId?.trim()) {
    const sessionEntry = patch.skipped
      ? writeSessionEntry(
          database,
          sessionTarget.canonicalKey,
          preserveSqliteSameKeySessionRolloverLineage({
            next: mergeSessionEntry(base, patch.skipped),
            previous: base,
            sessionKey: sessionTarget.canonicalKey,
          }),
          { previousEntry: base },
        )
      : base;
    return {
      status: "skipped",
      reason: "existing-entry",
      parentEntry,
      sessionEntry,
    };
  }
  const forkedPatch = patch?.forked;
  const providers = new Set(input.cliForkProviders?.map(normalizeProviderId));
  const committed = forkSessionEntryInTransaction(
    database,
    {
      ...context.options,
      agentId: input.agentId,
      databaseAgentId: context.options.agentId,
      sessionKey: sessionTarget.canonicalKey,
    },
    params,
    { parentEntry, base, shared: input.shared },
    forkCliSessionBindings(parentEntry, (provider) => providers.has(normalizeProviderId(provider))),
    forkedPatch,
    patch?.preserveVisibility,
  );
  if (!("skip" in committed)) {
    return committed.result;
  }
  return {
    status: "skipped",
    reason: "decision-skip",
    parentEntry,
    sessionEntry: base,
    decision: committed.skip.decision,
  };
}

function hasCliResumeCheckpoints(
  source: ParentForkSourceTranscript,
  bindings: SessionEntry["cliSessionBindings"],
): boolean {
  const entries = source.branchEntries.filter(isIndexedSessionEntry);
  return Object.values(bindings ?? {}).every(
    (binding) =>
      resolveCliTranscriptResumeStart({ entries, binding, windowStart: 0 }) !== undefined,
  );
}

function forkSessionEntryInTransaction(
  writeDatabase: OpenClawAgentDatabase,
  resolved: ResolvedSqliteScope,
  params: ParentForkEntryParams,
  prepared: { parentEntry: SessionEntry; base: SessionEntry; shared?: PreparedSharedFork },
  cliSessionBindings: SessionEntry["cliSessionBindings"],
  patch?: Partial<SessionEntry>,
  preserveVisibility?: boolean,
):
  | { result: ForkSessionEntryFromParentTargetResult }
  | {
      skip: {
        decision: Extract<SessionParentForkDecision, { status: "skip" }>;
        base: SessionEntry;
        parentEntry: SessionEntry;
      };
    } {
  const parentTarget = normalizeLifecycleTarget(params.parentTarget);
  const sessionTarget = normalizeLifecycleTarget(params.sessionTarget);
  const freshParent = prepared.parentEntry;
  const freshBase = prepared.base;
  assertModelSelectionUnlocked(freshParent, MODEL_SELECTION_LOCKED_PARENT_FORK_MESSAGE);
  const tailDecision = decideSqliteParentForkFromTail(writeDatabase, freshParent);
  if (tailDecision?.status === "skip") {
    return { skip: { decision: tailDecision, base: freshBase, parentEntry: freshParent } };
  }
  let omitted: { reason: string; bytes: number } | undefined;
  const planSource = () => {
    const context = params.contextOnly
      ? readSqliteParentForkContextSource(
          writeDatabase,
          {
            ...resolved,
            sessionId: freshParent.sessionId,
            sessionKey: parentTarget.canonicalKey,
          },
          { onOlderOmitted: (value) => void (omitted = value) },
        )
      : null;
    if (context && hasCliResumeCheckpoints(context, cliSessionBindings)) {
      return context;
    }
    omitted = undefined;
    return planSqliteParentForkSource(writeDatabase, freshParent.sessionId);
  };
  const source = tailDecision ? undefined : planSource();
  const decision =
    tailDecision ??
    planParentForkDecision(
      freshParent,
      estimateParentForkPromptTokens(source ?? null, (event) =>
        hydrateSqliteParentForkEvent(writeDatabase, freshParent.sessionId, event),
      ),
    );
  if (decision.status === "skip") {
    return { skip: { decision, base: freshBase, parentEntry: freshParent } };
  }
  const fork = forkSqliteParentTranscriptInTransaction(writeDatabase, resolved, {
    parentEntry: freshParent,
    parentSessionKey: parentTarget.canonicalKey,
    source,
    planSource,
    shared: prepared.shared,
    targetSessionKey: sessionTarget.canonicalKey,
  });
  if (fork.status !== "created") {
    return {
      result:
        fork.status === "missing-parent" ? { status: "missing-parent" } : { status: "failed" },
    };
  }
  if (omitted && storesWholeTranscript(writeDatabase.db, fork.transcript.sessionId)) {
    createSubsystemLogger("session-sqlite").warn("fork leaves out older plugin entries", omitted);
  }
  const forkIdentityPatch: Partial<InternalSessionEntry> = {
    ...patch,
    forkSource: buildSessionForkSource({
      sessionKey: parentTarget.canonicalKey,
      entry: freshParent,
    }),
    forkedFromParent: true,
    lifecycleRunId: undefined,
    lastRunId: undefined,
    sessionId: fork.transcript.sessionId,
    ...SESSION_RUN_USAGE_CLEAR_PATCH,
    totalTokens: undefined,
    totalTokensFresh: false,
    totalTokensVersion: undefined,
    cliSessionBindings,
    cliHistoryBoundary: forkCliHistoryBoundary(freshParent, fork.transcript.sessionId),
    cliSessionIds: undefined,
    claudeCliSessionId: undefined,
  };
  const next = writeSessionEntry(
    writeDatabase,
    sessionTarget.canonicalKey,
    mergeSessionEntry(freshBase, forkIdentityPatch),
    {
      previousEntry: freshBase,
      preserveVisibility,
    },
  );
  return {
    result: {
      status: "forked",
      decision,
      fork: fork.transcript,
      parentEntry: freshParent,
      sessionEntry: structuredClone(next),
    },
  };
}

function forkSqliteParentTranscriptInTransaction(
  database: OpenClawAgentDatabase,
  resolved: ResolvedSqliteScope,
  params: {
    contextOnly?: boolean;
    enforceTokenLimit?: boolean;
    maxTokens?: number;
    parentEntry: SessionEntry;
    parentSessionKey: string;
    forkFrom?: "last-completed";
    source?: ParentForkSourceTranscript | null;
    planSource?: () => ParentForkSourceTranscript | null;
    parentSessionFile?: string;
    shared?: PreparedSharedFork;
    targetSessionId?: string;
    targetSessionKey: string;
  },
): ForkSessionFromParentTranscriptResult {
  if (!params.parentEntry.sessionId) {
    return { status: "missing-parent" };
  }
  const sessionId = params.targetSessionId ?? params.shared?.targetSessionId ?? randomUUID();
  const targetScope = {
    ...resolved,
    sessionId,
    sessionKey: normalizeStoreSessionKey(params.targetSessionKey),
  };
  const parentSessionFile =
    params.parentSessionFile ??
    formatLegacySqliteSessionMarkerForScope({
      ...resolved,
      sessionId: params.parentEntry.sessionId,
      sessionKey: normalizeStoreSessionKey(params.parentSessionKey),
    });
  const transcript = { sessionFile: targetScope.sessionKey, sessionId };
  if (
    params.targetSessionId &&
    hasCommittedParentFork(readTranscriptEventAtSeqInTransaction(database, sessionId, 0)?.event, {
      id: sessionId,
      parentSession: parentSessionFile,
    })
  ) {
    ensureTranscriptSessionRoot(database, targetScope, Date.now());
    return { status: "created", transcript };
  }
  const request = {
    sessionKey: normalizeStoreSessionKey(params.parentSessionKey),
    sessionId: params.parentEntry.sessionId,
    parentSessionFile,
    targetSessionId: sessionId,
    forkFrom: params.forkFrom,
  };
  const shared =
    params.shared && !isSharedForkSourceCurrent(database, request.sessionId, params.shared)
      ? prepareSharedSessionFork(database, request)
      : params.shared;
  if (shared) {
    const decision = params.enforceTokenLimit
      ? decideSharedForkLimit(database, request, params)
      : undefined;
    if (decision) {
      return { status: "too-large", decision };
    }
    commitSharedSessionFork(database, targetScope, shared.events, shared.sharedFork);
    return { status: "created", transcript };
  }
  const planSource =
    params.planSource ??
    (() =>
      (params.contextOnly
        ? readThreadContextSource(database, params.parentEntry.sessionId, params.forkFrom)
        : null) ??
      planSqliteParentForkSource(database, params.parentEntry.sessionId, params.forkFrom));
  const source = params.source === undefined ? planSource() : params.source;
  if (!source) {
    return { status: "failed" };
  }
  const readEvent = (event: Parameters<typeof hydrateSqliteParentForkEvent>[2]) =>
    hydrateSqliteParentForkEvent(database, params.parentEntry.sessionId, event);
  const limitDecision = resolveParentForkLimitDecision(params, source, readEvent);
  if (limitDecision) {
    return { status: "too-large", decision: limitDecision };
  }
  appendTranscriptEventsInTransaction(
    database,
    targetScope,
    (function* () {
      for (const event of buildForkedChildTranscriptEvents({
        parentSessionFile,
        source,
        targetSessionId: sessionId,
      })) {
        yield readEvent(event);
      }
    })(),
  );
  return { status: "created", transcript };
}
