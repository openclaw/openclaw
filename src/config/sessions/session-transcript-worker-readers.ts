import { serialize } from "node:v8";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { err, ok, type Result } from "@openclaw/normalization-core/result";
import { DEFAULT_WORKER_PENDING_BYTES } from "@openclaw/worker-runtime";
import { estimateWorkerInputBytes } from "../../infra/worker-input-bytes.js";
import type { WorkerTaskResponse } from "../../infra/worker-task-pool.types.js";
import type { OpenClawConfig } from "../types.openclaw.js";
import type { CombinedSessionStoreTopologyRequest } from "./combined-store.types.js";
import type { SessionEntrySummary } from "./session-accessor.types.js";
import { observeSessionHistoryRead } from "./session-history-read-spans.js";
import { decodeSessionTranscriptWorkerReadError } from "./session-history-worker-errors.js";
import type { SessionStoreReadCandidate } from "./session-store-read-candidates.js";
import type {
  SessionStoreTargetPreparationRequest,
  SessionStoreTargetReadRequest,
  SessionStoreTargetReadResult,
} from "./session-store-target-inventory.js";
import type { SessionStoreTargetInventoryRequest } from "./session-store-target-routing.js";
import { getSessionTranscriptHydrationCaller } from "./session-transcript-hydration-caller.js";
import { createSessionTranscriptHydrationDecoder } from "./session-transcript-hydration-decoder.js";
import type { SessionTranscriptHydrationChunk } from "./session-transcript-hydration.types.js";
import { SESSION_SEARCH_COLD_FILTER_BATCH_SIZE } from "./session-transcript-search-policy.js";
import {
  MAX_SESSION_ROW_FACTS_KEYS,
  type SessionHistoryReadTiming,
  type SessionHistoryWorkerInput,
  type SessionHistoryWorkerDatabase,
  type SessionHistoryWorkerPreparedInput,
  type SessionHistoryWorkerRequestOptions,
  type SessionTranscriptWorkerValues,
} from "./session-transcript-worker.types.js";
import { captureSessionTranscriptStorageEnvironment } from "./transcript-target-binding.js";
import type { InternalSessionEntry } from "./types.js";

export type SessionHistoryWorkerRequestRunner = <
  Request extends SessionHistoryWorkerPreparedInput,
  TResult,
>(
  prepare: () => Request,
  inputBytes: number,
  receive: (value: SessionTranscriptWorkerValues[Request["kind"]]) => TResult,
  signal?: AbortSignal,
  onRequest?: (value: unknown, signal: AbortSignal) => void | Promise<WorkerTaskResponse>,
  options?: SessionHistoryWorkerRequestOptions,
) => Promise<TResult>;

type Readers = Omit<SessionHistoryWorkerDatabase, "assertCurrent">;
type ReaderContext = { runRequest: SessionHistoryWorkerRequestRunner };

function shareSummaryIdentityStrings(entry: InternalSessionEntry | undefined, key?: string) {
  if (!entry) {
    return entry;
  }
  const digest = entry.observerDigest;
  if (!digest) {
    return entry;
  }
  const sessionKey = key ?? digest.sessionKey;
  if (digest.sessionId === entry.sessionId) {
    digest.sessionId = entry.sessionId;
  }
  if (
    digest.lifecycleRevision !== undefined &&
    digest.lifecycleRevision === entry.lifecycleRevision
  ) {
    digest.lifecycleRevision = entry.lifecycleRevision;
  }
  if (sessionKey !== undefined && digest.sessionKey === sessionKey) {
    digest.sessionKey = sessionKey;
  }
  if (digest.runId !== undefined && digest.runId === entry.lastRunId) {
    digest.runId = entry.lastRunId;
  }
  return entry;
}

function shareSummaryRowStrings<T extends { entries: SessionEntrySummary[] }>(value: T): T {
  for (const { entry, sessionKey } of value.entries) {
    shareSummaryIdentityStrings(entry, sessionKey);
  }
  return value;
}

function isSessionStoreProjectionPage(value: unknown): value is SessionEntrySummary[] {
  return (
    Array.isArray(value) &&
    value.every(
      (row: unknown) =>
        isRecord(row) &&
        typeof row.sessionKey === "string" &&
        isRecord(row.entry) &&
        typeof row.entry.sessionId === "string" &&
        typeof row.entry.updatedAt === "number",
    )
  );
}

export function createSessionHistoryWorkerReaders(
  runRequest: SessionHistoryWorkerRequestRunner,
): Readers {
  return Object.assign({ runRequest }, readers);
}

function reader<Input extends object, Request extends SessionHistoryWorkerPreparedInput, T>(
  kind: Request["kind"],
  prepare: (input: Input) => Request,
  project: (value: SessionTranscriptWorkerValues[Request["kind"]]) => T,
): (input: Input, signal?: AbortSignal) => Promise<T> {
  return async function (this: ReaderContext, input, signal) {
    return this.runRequest<Request, T>(
      () => {
        const request = prepare(input);
        if ("scope" in request && request.scope.env) {
          return { ...request, scope: { ...request.scope, env: { ...request.scope.env } } };
        }
        return "env" in request && request.env ? { ...request, env: { ...request.env } } : request;
      },
      JSON.stringify(input).length * 2,
      project,
      signal,
      undefined,
      { diagnosticOperation: kind },
    );
  };
}

async function readPendingInput<
  Request extends Extract<
    SessionHistoryWorkerPreparedInput,
    { kind: "session-pending-input-history" | "session-pending-input-receipts" }
  >,
  T,
>(
  context: ReaderContext,
  request: Request,
  project: (value: SessionTranscriptWorkerValues[Request["kind"]]) => T,
): Promise<T> {
  const observation = observeSessionHistoryRead(
    request.kind === "session-pending-input-history" ? "pending-input" : "pending-input-receipts",
  );
  let timing: SessionHistoryReadTiming | undefined;
  let outcome: "ok" | "error" = "error";
  try {
    const result = await context.runRequest<Request, T>(
      () => ({
        ...request,
        env: { ...request.env },
        ...(observation && { timed: true as const, postgresTrace: observation.postgresTrace }),
      }),
      JSON.stringify(request).length * 2,
      project,
      undefined,
      undefined,
      {
        diagnosticOperation: request.kind,
        onReadTiming: (value) => {
          timing = value;
        },
      },
    );
    outcome = "ok";
    return result;
  } finally {
    observation?.finish(outcome, timing, true);
  }
}

const readers: Readers & ThisType<ReaderContext> = {
  discoverTranscriptFacts: reader(
    "transcript-facts-discover",
    (input) => ({ kind: "transcript-facts-discover", ...input }),
    (value) => value.result,
  ),
  probeTranscriptFacts: reader(
    "transcript-facts-probe",
    (input) => ({ kind: "transcript-facts-probe", ...input }),
    (value) => value.result,
  ),
  readAgentToolUsage: reader(
    "agent-tool-usage",
    (input) => ({ kind: "agent-tool-usage", ...input }),
    (value) => value.status,
  ),
  readAgentToolUsageImport: reader(
    "agent-tool-usage-import",
    (input) => ({ kind: "agent-tool-usage-import", ...input }),
    (value) => value.scan,
  ),
  readTrajectoryLogSource: reader(
    "trajectory-log-source",
    (input) => ({ kind: "trajectory-log-source", ...input }),
    (value) => value.source,
  ),
  readTrajectoryEvents: reader(
    "trajectory-events",
    (input) => ({ kind: "trajectory-events", ...input }),
    (value) => value.events,
  ),
  readCleanup: reader(
    "session-cleanup",
    (input) => ({ kind: "session-cleanup", ...input }),
    (value) => value,
  ),
  readRawDelta: reader(
    "transcript-raw-delta",
    (input) => ({ kind: "transcript-raw-delta", ...input }),
    (value) => value.result,
  ),
  readLatestAssistant: reader(
    "transcript-latest-assistant",
    (input) => ({ kind: "transcript-latest-assistant", ...input }),
    (value) => value.result,
  ),
  readVisibleDelta: reader(
    "transcript-visible-delta",
    (input) => ({ kind: "transcript-visible-delta", ...input }),
    (value) => value.result,
  ),
  readReplayGroups: reader(
    "transcript-replay-groups",
    (input) => ({ kind: "transcript-replay-groups", ...input }),
    (value) => value.result,
  ),
  readSessionMemoryCapture: reader(
    "session-memory-capture",
    (input) => ({ kind: "session-memory-capture", ...input }),
    (value) => value.result,
  ),
  readBoardSnapshot: reader(
    "board-snapshot",
    (input) => ({ kind: "board-snapshot", ...input }),
    (result) => result.value,
  ),
  readBoardWidgetDocument: reader(
    "board-widget-document",
    (input) => ({ kind: "board-widget-document", ...input }),
    (result) => result.value,
  ),
  readBranchSummaries: reader(
    "branch-summaries",
    (input) => ({ kind: "branch-summaries", ...input }),
    (value) => value.result,
  ),
  readMessagePresence: reader(
    "transcript-message-presence",
    (input) => ({ kind: "transcript-message-presence", ...input }),
    (value) => value.present,
  ),
  readAnchors: reader(
    "transcript-anchors",
    (input) => ({ kind: "transcript-anchors", ...input }),
    (value) => value.facts,
  ),
  readRuntimeTarget: reader(
    "session-runtime-target",
    (input) => ({ kind: "session-runtime-target", ...input }),
    (value) => value.target,
  ),
  readConversations: reader(
    "conversation-rows",
    (input) => ({ kind: "conversation-rows", ...input }),
    (value) => value.rows,
  ),
  readConversationBindings: reader(
    "conversation-bindings",
    (input) => ({ kind: "conversation-bindings", ...input }),
    (value) => value.snapshot,
  ),
  prewarm: reader(
    "prewarm",
    (input) => ({ kind: "prewarm", ...input }),
    () => undefined,
  ),
  readRetirement: reader(
    "session-retirement-read",
    (input) => ({ kind: "session-retirement-read", ...input }),
    (value) => value.result,
  ),
  readPendingArchives: reader(
    "session-pending-archives",
    (input) => ({ kind: "session-pending-archives", ...input }),
    (value) => value.pending,
  ),
  readLifecycleArtifactPlan: reader(
    "lifecycle-artifact-plan",
    (input) => ({ kind: "lifecycle-artifact-plan", ...input }),
    (value) => value,
  ),
  readTranscriptStatsBatch: reader(
    "transcript-stats-batch",
    (input) => ({ kind: "transcript-stats-batch", ...input }),
    (value) => value.stats,
  ),
  readTranscriptInstances: reader(
    "session-transcript-instances",
    (input) => ({
      kind: "session-transcript-instances",
      ...input,
      scope: {
        ...input.scope,
        env: captureSessionTranscriptStorageEnvironment(input.scope.env ?? process.env),
      },
    }),
    (value) => value.instances,
  ),
  readMemorySessionTargets: reader(
    "memory-session-targets",
    (input) => ({
      kind: "memory-session-targets",
      ...input,
      params: {
        ...input.params,
        env: captureSessionTranscriptStorageEnvironment(input.params.env),
      },
    }),
    (value) => value.targets,
  ),
  readArchiveInventory: reader(
    "session-archive-inventory",
    (input) => ({
      kind: "session-archive-inventory",
      ...input,
      env: captureSessionTranscriptStorageEnvironment(input.env ?? process.env),
    }),
    (value) => value.archives,
  ),
  readCorpusInventory: reader(
    "session-corpus-inventory",
    (input) => ({
      kind: "session-corpus-inventory",
      ...input,
      scope: { ...input.scope, env: captureSessionTranscriptStorageEnvironment(input.scope.env) },
    }),
    (value) => value.entries,
  ),
  readArchivePresence: reader(
    "session-archive-presence",
    (input) => ({ kind: "session-archive-presence", ...input }),
    (value) => value.registered,
  ),
  findTranscriptEvent: reader(
    "transcript-match",
    (request) => ({ kind: "transcript-match", request }),
    (value) => value.result,
  ),
  readHistoricalEvictionCandidates: reader(
    "historical-eviction-candidates",
    (input) => ({ kind: "historical-eviction-candidates", ...input }),
    (value) => {
      if (!("sessionIds" in value)) {
        throw new Error(
          "Session history worker returned archived instead of historical candidates",
        );
      }
      return value.sessionIds;
    },
  ),
  readArchivedEvictionCandidates: reader(
    "historical-eviction-candidates",
    (input) => ({ kind: "historical-eviction-candidates", ...input }),
    (value) => {
      if (!("batch" in value)) {
        throw new Error(
          "Session history worker returned historical instead of archived candidates",
        );
      }
      return value.batch;
    },
  ),
  readArchivePruning: reader(
    "session-archive-pruning",
    (input) => ({ kind: "session-archive-pruning", ...input }),
    (value) => value.result,
  ),
  readColdMetadata: reader(
    "cold-metadata",
    (input) => ({ kind: "cold-metadata", ...input }),
    (value) => value,
  ),
  readMaintenanceUsage: reader(
    "session-maintenance-usage",
    (input) => ({ kind: "session-maintenance-usage", ...input }),
    (value) => value,
  ),
  isColdStoreIdle: reader(
    "cold-store-idle",
    (input) => ({ kind: "cold-store-idle", ...input }),
    (value) => value.idle,
  ),
  readColdStorageInventory: reader(
    "cold-storage-inventory",
    (input) => ({ kind: "cold-storage-inventory", ...input }),
    (value) => value,
  ),
  searchTranscripts(params, readIndexStatus, filterCandidates, onDispatch) {
    return this.runRequest(
      () => {
        onDispatch?.();
        return { kind: "transcript-search", params };
      },
      JSON.stringify(params).length * 2,
      (value) => value.result,
      undefined,
      async (request, signal) => {
        if (
          filterCandidates &&
          Array.isArray(request) &&
          request.length <= SESSION_SEARCH_COLD_FILTER_BATCH_SIZE &&
          request.every((key): key is string => typeof key === "string")
        ) {
          return { input: await filterCandidates(request), timeoutMs: 60_000 };
        }
        if (request !== "transcript-index-status") {
          throw new Error("Unexpected transcript search status request");
        }
        return { input: await readIndexStatus(signal), timeoutMs: 60_000 };
      },
      { diagnosticOperation: "transcript-search" },
    );
  },
  readPreview: reader(
    "session-preview",
    (input) => ({ kind: "session-preview", ...input }),
    (value) => value.items,
  ),
  readTitleFields: reader(
    "session-title-fields",
    (input) => ({ kind: "session-title-fields", ...input }),
    (value) => value.fields,
  ),
  readSearchTitles: reader(
    "session-search-titles",
    (input) => ({ kind: "session-search-titles", ...input }),
    (value) => value.titles,
  ),
  readWatermark: reader(
    "transcript-watermark",
    (input) => ({ kind: "transcript-watermark", ...input }),
    (value) => value.watermark,
  ),
  readLatestReport: reader(
    "transcript-report",
    (input) => ({ kind: "transcript-report", ...input }),
    (value) => value.result,
  ),
  readStats: reader(
    "transcript-stats",
    (input) => ({ kind: "transcript-stats", ...input }),
    (value) => value.stats,
  ),
  readActivitySummarySource: reader(
    "session-activity-summary-source",
    (input) => ({ kind: "session-activity-summary-source", ...input }),
    (value) => value.source,
  ),
  async run(prepare, inputBytes, onReadTiming) {
    return this.runRequest(prepare, inputBytes, (value) => value, undefined, undefined, {
      diagnosticOperation: "history-page",
      onReadTiming,
    });
  },
  async readTranscript(input, signal, observeEventJson) {
    const caller = input.caller ?? getSessionTranscriptHydrationCaller();
    const request =
      observeEventJson && !input.includeEventJson ? { ...input, includeEventJson: true } : input;
    const streamSelection = input.limits && "compaction" in input.limits && input.limits.compaction;
    const decoder = createSessionTranscriptHydrationDecoder({
      includeEventJson: input.includeEventJson,
      selected: streamSelection,
      observeEventJson,
    });
    const receiveChunk = (raw: unknown) => {
      // SAFETY: The paired local hydration worker constructs this typed envelope.
      decoder.accept(raw as SessionTranscriptHydrationChunk);
    };
    return await this.runRequest(
      () => ({ kind: "transcript-hydration", ...request, caller }),
      JSON.stringify(request).length * 2,
      (value) => decoder.finish(value),
      signal,
      !input.limits || streamSelection ? receiveChunk : undefined,
      { diagnosticOperation: "transcript-hydration" },
    );
  },
  async readPreparedCompaction(input, signal, options) {
    return await this.runRequest(
      () => ({ kind: "compaction-preparation", ...input }),
      serialize(input).byteLength,
      (value) => value,
      signal,
      undefined,
      { ...options, diagnosticOperation: "compaction-preparation" },
    );
  },
  readMaintenance: reader(
    "transcript-maintenance",
    (input) => ({ kind: "transcript-maintenance", ...input }),
    (value) => value,
  ),
  readCurrentTurnEntry: reader(
    "current-turn-entry",
    (input) => ({ kind: "current-turn-entry", ...input }),
    (value) => value,
  ),
  readRecentActiveEvents: reader(
    "recent-active-events",
    (input) => ({ kind: "recent-active-events", ...input }),
    (value) => value.events,
  ),
  readLatestActiveMessage: reader(
    "latest-active-message",
    (input) => ({ kind: "latest-active-message", ...input }),
    (value) => value.message,
  ),
  readVoiceSessions: reader(
    "voice-sessions",
    (input) => ({ kind: "voice-sessions", ...input }),
    (value) => value,
  ),
  async readMembershipFacts(input, signal?: AbortSignal) {
    const captured = { ...input, env: { ...input.env } };
    let inputBytes = JSON.stringify(captured).length * 2;
    if (captured.seed && inputBytes > DEFAULT_WORKER_PENDING_BYTES) {
      delete captured.seed;
      inputBytes = JSON.stringify(captured).length * 2;
    }
    return this.runRequest(
      () => ({ kind: "session-membership-facts", ...captured }),
      inputBytes,
      (value) => value,
      signal,
      undefined,
      { diagnosticOperation: "session-membership-facts" },
    );
  },
  readMembers: reader(
    "session-members",
    (input) => ({ kind: "session-members", ...input }),
    (value) => value,
  ),
  readSuggestions: reader(
    "session-suggestions",
    (input) => ({ kind: "session-suggestions", ...input }),
    (value) => value.suggestions,
  ),
  readReactions: reader(
    "session-reactions",
    (input) => ({ kind: "session-reactions", ...input }),
    (value) => value.reactions,
  ),
  async readExactEntries({ pointRead, ...input }, signal) {
    const captured = { ...input, env: captureSessionTranscriptStorageEnvironment(input.env) };
    return this.runRequest(
      () => ({ kind: "session-exact-entries", ...captured }),
      JSON.stringify(captured).length * 2,
      shareSummaryRowStrings,
      signal,
      undefined,
      { pointRead, diagnosticOperation: "session-exact-entries" },
    );
  },
  async readRowFacts(input) {
    if (input.sessionKeys.length > MAX_SESSION_ROW_FACTS_KEYS) {
      throw new Error(`Session row facts support at most ${MAX_SESSION_ROW_FACTS_KEYS} keys`);
    }
    const captured = {
      env: captureSessionTranscriptStorageEnvironment(input.env),
      sessionKeys: [...input.sessionKeys],
      continuation: input.continuation ? { ...input.continuation } : undefined,
      ...(input.transcript ? { transcript: true as const } : {}),
    };
    return await this.runRequest(
      () => ({ kind: "session-row-facts", ...captured }),
      JSON.stringify(captured).length * 2,
      (value) => {
        for (const { entry, sessionKey } of value.rows) {
          shareSummaryIdentityStrings(entry, sessionKey);
        }
        return value;
      },
      undefined,
      undefined,
      { diagnosticOperation: "session-row-facts" },
    );
  },
  readProgressCard: reader(
    "session-progress-card",
    (input) => ({ kind: "session-progress-card", ...input }),
    (value) => value.card,
  ),
  readPendingInputHistory(input) {
    return readPendingInput(
      this,
      { ...input, kind: "session-pending-input-history" },
      (value) => value.snapshot,
    );
  },
  readPendingInputOrphans: reader(
    "session-pending-input-orphans",
    (input) => ({ kind: "session-pending-input-orphans", ...input }),
    (value) => value.targets,
  ),
  readPendingInputReceipts(input) {
    return readPendingInput(
      this,
      { ...input, kind: "session-pending-input-receipts" },
      (value) => value.receipts,
    );
  },
  readPendingInputSource: reader(
    "session-pending-input-source",
    (input) => ({ kind: "session-pending-input-source", ...input }),
    (value) => value.snapshot,
  ),
  readConversationDelivery: reader(
    "conversation-delivery",
    (input) => ({ kind: "conversation-delivery", ...input }),
    (value) => value.record,
  ),
  readEntryResult: reader(
    "session-entry-read",
    (input) => ({ kind: "session-entry-read", ...input }),
    (value) => ({
      ...(value.readError
        ? err(decodeSessionTranscriptWorkerReadError(value.readError))
        : ok(shareSummaryIdentityStrings(value.entry))),
      source: value.source,
      facts: value.facts && shareSummaryRowStrings(value.facts),
    }),
  ),
  readEntryCurrent: reader(
    "session-entry-current",
    (input) => ({ kind: "session-entry-current", ...input }),
    (value) => value.entry,
  ),
  async readEntryPage(scope, continuation, expectedIdentity, ifRevision, signal) {
    const captured = expectedIdentity && { ...expectedIdentity };
    return this.runRequest(
      () => ({
        kind: "session-entry-list",
        scope,
        continuation,
        expectedIdentity: captured,
        ifRevision,
      }),
      JSON.stringify({ scope, continuation, expectedIdentity: captured, ifRevision }).length * 2,
      shareSummaryRowStrings,
      signal,
      undefined,
      {
        diagnosticOperation: scope.restartRecovery ? "restart-recovery" : "session-entry-list",
      },
    );
  },
  async readStoreProjection(input, signal) {
    const captured = { ...input, env: { ...input.env } };
    const entries: SessionEntrySummary[] = [];
    return this.runRequest(
      () => ({ kind: "session-store-projection", ...captured }),
      JSON.stringify(captured).length * 2,
      (value) => shareSummaryRowStrings({ ...value, entries }),
      signal,
      (page) => {
        if (!isSessionStoreProjectionPage(page)) {
          throw new Error("Invalid session store projection page");
        }
        entries.push(...page);
      },
      { diagnosticOperation: "session-store-projection" },
    );
  },
  readStoreSummary: reader(
    "session-store-summary",
    (input) => ({ kind: "session-store-summary", ...input }),
    (value) => value.summary,
  ),
  readIdentityEvidence: reader(
    "session-identity-evidence",
    (input) => ({ kind: "session-identity-evidence", ...input }),
    (value) => value.evidence,
  ),
  readProjectionStatus: reader(
    "projection-status",
    (input) => ({ kind: "projection-status", ...input }),
    (value) => value,
  ),
  readEntryPresence: reader(
    "session-row-presence",
    (scope) => ({ kind: "session-row-presence", scope }),
    (value) => value,
  ),
};

function sessionDiscoveryConfig({ agents, acp, session }: OpenClawConfig) {
  return { agents, acp, session };
}

export function prepareSessionStoreTargetDiscovery(request: SessionStoreTargetPreparationRequest) {
  const prepared =
    "config" in request ? { ...request, config: sessionDiscoveryConfig(request.config) } : request;
  const inputBytes = estimateWorkerInputBytes(prepared);
  if ("observePaths" in prepared && prepared.observePaths.inventory) {
    const { inventory } = prepared.observePaths;
    return {
      request: {
        observePaths: {
          ...prepared.observePaths,
          inventory: {
            ...inventory,
            env: { OPENCLAW_STATE_DIR: inventory.env.OPENCLAW_STATE_DIR },
          },
        },
      },
      inputBytes,
    };
  }
  return { request: prepared, inputBytes };
}

export function createSessionStoreTargetReaders(
  capturedCandidates: SessionStoreReadCandidate[],
  runRead: <
    Input extends Extract<
      SessionHistoryWorkerInput,
      { kind: "session-store-target" | "session-target-inventory" | "combined-store-topology" }
    >,
  >(
    input: Input,
    inputBytes: number,
  ) => Promise<SessionTranscriptWorkerValues[Input["kind"]]>,
  settleCandidates: () => Promise<void>,
) {
  const readStoreTargetResult = async (
    request: Omit<SessionStoreTargetReadRequest, "candidates">,
  ): Promise<Result<SessionStoreTargetReadResult, unknown>> => {
    const preparedRequest = {
      ...request,
      env: captureSessionTranscriptStorageEnvironment(request.env),
      candidates: capturedCandidates,
    };
    const result = await runRead(
      { kind: "session-store-target", request: preparedRequest },
      estimateWorkerInputBytes(preparedRequest),
    );
    return "readError" in result
      ? err(decodeSessionTranscriptWorkerReadError(result.readError))
      : ok(result);
  };
  return {
    readCombinedTopology: async (
      request: Omit<CombinedSessionStoreTopologyRequest, "candidates">,
    ) => {
      const preparedRequest = {
        ...request,
        config: sessionDiscoveryConfig(request.config),
        options: {
          ...request.options,
          discovery: {
            ...request.options.discovery,
            env: captureSessionTranscriptStorageEnvironment(request.options.discovery.env),
          },
        },
        candidates: capturedCandidates,
      };
      return await runRead(
        { kind: "combined-store-topology", request: preparedRequest },
        estimateWorkerInputBytes(preparedRequest),
      );
    },
    readStoreTargetResult,
    readStoreTarget: async (request: Omit<SessionStoreTargetReadRequest, "candidates">) => {
      const read = await readStoreTargetResult(request);
      if (!read.ok) {
        throw read.error;
      }
      return read.value;
    },
    readTargetInventory: async (
      request: Omit<SessionStoreTargetInventoryRequest, "candidates">,
    ) => {
      const preparedRequest = {
        ...request,
        config: sessionDiscoveryConfig(request.config),
        env: captureSessionTranscriptStorageEnvironment(request.env),
        candidates: capturedCandidates,
      };
      const result = await runRead(
        { kind: "session-target-inventory", request: preparedRequest },
        estimateWorkerInputBytes(preparedRequest),
      );
      if (result.kind === "session-target-registry-required") {
        await settleCandidates();
      }
      return result;
    },
  };
}
