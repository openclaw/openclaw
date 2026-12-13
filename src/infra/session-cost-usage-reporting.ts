import fs from "node:fs/promises";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { resolveAgentDir } from "../agents/agent-scope-config.js";
import {
  isPrimarySessionTranscriptFileName,
  isSessionArchiveArtifactName,
  parseSessionArchiveTimestamp,
} from "../config/sessions/artifacts.js";
import {
  formatSqliteSessionFileMarker,
  parseSqliteSessionFileMarker,
} from "../config/sessions/legacy-sqlite-marker.js";
import {
  resolveSessionFilePathCore,
  resolveSessionTranscriptsDirForAgent,
} from "../config/sessions/paths.js";
import { withSessionActorStorage } from "../config/sessions/session-actor-storage-acquisition.js";
import { captureSessionActorStorageOwner } from "../config/sessions/session-actor-storage-binding.js";
import { withSessionEntryReadOnlyInWorker } from "../config/sessions/session-entry-read-runtime.js";
import { prepareSqliteTargetFromSessionStorePath } from "../config/sessions/session-sqlite-target.js";
import { resolveSessionTranscriptReadFence } from "../config/sessions/session-transcript-read-fence.js";
import { withSessionTranscriptReadSource } from "../config/sessions/session-transcript-read-source.js";
import { selectVisibleTranscriptEvents } from "../config/sessions/transcript-visible-events.js";
import type { SessionEntry } from "../config/sessions/types.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { parseAgentSessionKey } from "../routing/session-key.js";
import { getAsyncWorkSignal } from "../shared/async-work-scope.js";
import { resolveOpenClawAgentSqlitePath } from "../state/openclaw-agent-db.paths.js";
import { canAccess } from "./path-existence.js";
import {
  loadCapturedSessionCostSummariesFromCache,
  runUsageReportAfterRefresh,
} from "./session-cost-usage-cache-runtime.js";
import { collectCompactionChargeTimes, readEntryTime } from "./session-cost-usage-charge-time.js";
import {
  renderSessionLogPreview,
  usageTimestampMatcher,
  foldSessionUsageTimeSeries,
  type UsageTimeFilter,
} from "./session-cost-usage-details.js";
import { selectBilledTranscriptEvents } from "./session-cost-usage-inherited.js";
import {
  createUsageCostResolver,
  parseUsageCostTranscriptEntryAsync,
} from "./session-cost-usage-pricing-context.js";
import { computeUsageTokenTotals } from "./session-cost-usage-pricing.js";
import { prepareUsageCostWorker, runUsageCostWorker } from "./session-cost-usage-worker-runtime.js";
import type { UsageDetailOperation } from "./session-cost-usage-worker.types.js";
import type {
  DiscoveredSession,
  SessionCostSummary,
  SessionLogEntry,
  SessionUsageTimePoint,
  SessionUsageTimeSeries,
  UsageDailyBucket,
} from "./session-cost-usage.types.js";

type SessionUsageDiagnosticParams = {
  sessionId?: string;
  sessionFile?: string;
  config?: OpenClawConfig;
  agentId: string;
};

type MemoryUsageSource = NonNullable<ReturnType<typeof captureSessionActorStorageOwner>>;

async function withSessionUsageDiagnosticSource<
  Params extends SessionUsageDiagnosticParams,
  Result,
>(
  params: Params,
  read: (scoped: Params, sessionFile: string, memory?: MemoryUsageSource) => Promise<Result>,
): Promise<Result | null> {
  const source = await resolveUsageSessionSource(params);
  const marker = source && parseSqliteSessionFileMarker(source.sessionFile);
  if (!source || (!marker && !(await canAccess(source.sessionFile)))) {
    return null;
  }
  const signal = getAsyncWorkSignal();
  const memory =
    marker &&
    captureSessionActorStorageOwner(marker, {
      assertCurrent: () => signal?.throwIfAborted(),
      authorize() {},
    });
  const result = await read(params, source.sessionFile, memory || undefined);
  // Recheck the live caller at disclosure, after awaited pricing and transcript work.
  memory?.owner?.assertCurrent();
  memory?.authority.assertCurrent();
  return result;
}

export async function discoverAllSessions(params: {
  agentId: string;
  startMs?: number;
  endMs?: number;
}): Promise<DiscoveredSession[]> {
  const result = await runUsageCostWorker(prepareUsageCostWorker(params), {
    kind: "inventory",
    minMtimeMs: params.startMs,
  });
  if (result.kind !== "inventory") {
    throw new Error("Usage worker returned an invalid session inventory");
  }

  const discovered = new Map<string, DiscoveredSession>();

  for (const file of result.files) {
    // Do not exclude by endMs: a session can have activity in range even if it continued later.
    const { sourcePath: sessionFile, sessionId } = file;
    if (!sessionId) {
      continue;
    }
    const isPrimaryTranscript =
      file.kind === "sqlite" || isPrimarySessionTranscriptFileName(path.basename(sessionFile));

    const existing = discovered.get(sessionId);
    const existingIsPrimary = existing
      ? isPrimarySessionTranscriptFileName(path.basename(existing.sessionFile))
      : false;
    const shouldReplace =
      !existing ||
      (isPrimaryTranscript && !existingIsPrimary) ||
      (isPrimaryTranscript === existingIsPrimary && file.mtimeMs >= existing.mtime);

    if (shouldReplace) {
      discovered.set(sessionId, {
        sessionId,
        sessionFile,
        mtime: file.mtimeMs,
      });
    }
  }

  return Array.from(discovered.values()).toSorted((a, b) => b.mtime - a.mtime);
}

export async function loadSessionCostSummary(params: {
  sessionId?: string;
  sessionFile?: string;
  config?: OpenClawConfig;
  agentId: string;
  sessionTarget?: {
    agentId: string;
    sessionId: string;
    sessionKey: string;
    storePath: string;
  };
  startMs?: number;
  endMs?: number;
  includeUntimestamped?: boolean;
  dayBucket?: UsageDailyBucket;
}): Promise<SessionCostSummary | null> {
  const source = await resolveUsageSessionSource(params);
  if (!source) {
    return null;
  }
  const { sessionFile } = source;
  const prepared = prepareUsageCostWorker({ ...params, sessionFiles: [sessionFile] });
  const result = await runUsageReportAfterRefresh(prepared, params, () =>
    loadCapturedSessionCostSummariesFromCache(
      {
        ...params,
        sessions: [{ sessionId: params.sessionId, sessionFile }],
        requestRefresh: false,
        maxPublicationWaitMs: 0,
      },
      prepared,
    ),
  );
  return result.summaries[0] ?? null;
}

async function readUsageDetail(
  scoped: SessionUsageDiagnosticParams,
  operation: UsageDetailOperation,
) {
  const marker = parseSqliteSessionFileMarker(operation.sessionFile);
  if (!marker) {
    const prepared = prepareUsageCostWorker({
      ...scoped,
      storePath: resolveOpenClawAgentSqlitePath({ agentId: scoped.agentId }),
    });
    return runUsageCostWorker(prepared, operation);
  }
  return withSessionTranscriptReadSource(
    marker,
    async (source) => {
      if (!source.expectedIdentity) {
        return operation.kind === "logs"
          ? { kind: "logs" as const, logs: [] }
          : {
              kind: "timeseries" as const,
              timeseries: { sessionId: operation.sessionId, points: [] },
            };
      }
      const { agentId, storePath, env } = source.scope;
      const sessionFile = formatSqliteSessionFileMarker({ ...marker, agentId, storePath });
      const prepared = prepareUsageCostWorker({ ...scoped, agentId, storePath, env });
      const result = await runUsageCostWorker(prepared, {
        ...operation,
        sessionFile,
        expectedIdentity: source.expectedIdentity,
        admission: resolveSessionTranscriptReadFence(source.resolved),
      });
      source.assertCurrent();
      return result;
    },
    getAsyncWorkSignal(),
  );
}

export async function loadSessionUsageTimeSeries(
  params: SessionUsageDiagnosticParams & {
    maxPoints?: number;
    filter?: UsageTimeFilter;
  },
): Promise<SessionUsageTimeSeries | null> {
  return withSessionUsageDiagnosticSource(params, async (scoped, sessionFile, memory) => {
    if (scoped.maxPoints !== undefined && scoped.maxPoints !== null) {
      if (!Number.isFinite(scoped.maxPoints) || scoped.maxPoints <= 0) {
        return { sessionId: scoped.sessionId, points: [] };
      }
    }

    if (!memory) {
      const result = await readUsageDetail(scoped, {
        kind: "timeseries",
        sessionFile,
        sessionId: scoped.sessionId,
        maxPoints: scoped.maxPoints ?? 100,
        filter: scoped.filter,
      });
      if (result.kind !== "timeseries") {
        throw new Error("Usage worker returned an invalid time series");
      }
      return result.timeseries;
    }
    const matchesTimestamp = usageTimestampMatcher(scoped.filter);
    const agentDir = resolveAgentDir(scoped.config ?? {}, scoped.agentId);
    let pricing: ReturnType<typeof createUsageCostResolver> | undefined;
    const prepareCost = () =>
      (pricing ??= createUsageCostResolver({ config: scoped.config, agentDir }));
    const points: Array<Omit<SessionUsageTimePoint, "cumulativeTokens" | "cumulativeCost">> = [];
    const records = await readMemoryUsageEvents(sessionFile, memory);
    const charges = collectCompactionChargeTimes(records, readEntryTime);
    for (const record of selectBilledTranscriptEvents(records)) {
      const entry = await parseUsageCostTranscriptEntryAsync(record, prepareCost);
      const timestamp = charges.chargedAt(record) ?? entry?.timestamp?.getTime();
      if (entry?.usage && timestamp && matchesTimestamp(timestamp)) {
        points.push({
          timestamp,
          ...computeUsageTokenTotals(entry.usage),
          cost: entry.costTotal ?? 0,
        });
      }
    }
    points.sort((a, b) => a.timestamp - b.timestamp);
    return foldSessionUsageTimeSeries(
      scoped.sessionId,
      points,
      points.length,
      scoped.maxPoints ?? 100,
    );
  });
}

export async function loadSessionLogs(
  params: SessionUsageDiagnosticParams & { limit?: number },
): Promise<SessionLogEntry[] | null> {
  return withSessionUsageDiagnosticSource(params, async (scoped, sessionFile, memory) => {
    const logs: SessionLogEntry[] = [];
    if (scoped.limit !== undefined && scoped.limit !== null) {
      if (!Number.isInteger(scoped.limit) || scoped.limit <= 0) {
        return [];
      }
    }
    const limit = scoped.limit ?? 50;
    if (!memory) {
      const result = await readUsageDetail(scoped, {
        kind: "logs",
        sessionFile,
        sessionId: scoped.sessionId,
        limit,
      });
      if (result.kind !== "logs") {
        throw new Error("Usage worker returned invalid session logs");
      }
      return result.logs;
    }
    const retentionLimit = limit * 2;
    const agentDir = resolveAgentDir(scoped.config ?? {}, scoped.agentId);
    let pricing: ReturnType<typeof createUsageCostResolver> | undefined;
    const prepareCost = () =>
      (pricing ??= createUsageCostResolver({ config: scoped.config, agentDir }));

    for (const parsed of selectVisibleTranscriptEvents(
      await readMemoryUsageEvents(sessionFile, memory),
    )) {
      const preview = renderSessionLogPreview(parsed);
      if (!preview) {
        continue;
      }
      // Logs share pricing and timestamp interpretation with summaries and charts.
      // Recomputing here can turn unknown prices into zero or ignore tiered rates.
      const entry = await parseUsageCostTranscriptEntryAsync(parsed, prepareCost);
      const usage = preview.role === "assistant" ? entry?.usage : undefined;

      logs.push({
        timestamp: entry?.timestamp?.getTime() ?? 0,
        ...preview,
        tokens: usage ? computeUsageTokenTotals(usage).totalTokens : undefined,
        cost: usage ? entry?.costTotal : undefined,
      });
      // Timestamps can arrive out of order, so keep a bounded sorted window instead
      // of relying on transcript append order or retaining the whole file.
      if (logs.length > retentionLimit) {
        logs.sort((a, b) => a.timestamp - b.timestamp);
        logs.splice(0, logs.length - limit);
      }
    }

    logs.sort((a, b) => a.timestamp - b.timestamp);
    return logs.length > limit ? logs.slice(-limit) : logs;
  });
}

async function readMemoryUsageEvents(filePath: string, memory: MemoryUsageSource) {
  const marker = parseSqliteSessionFileMarker(filePath);
  if (!marker) {
    throw new Error("Session actor storage is unavailable");
  }
  const assertCurrent = () => memory.authority.assertCurrent();
  return (
    (await withSessionActorStorage(
      marker,
      { authority: memory.authority, lifetime: { assertCurrent, assertReadable: assertCurrent } },
      async (binding) => {
        const rows = await binding.actor.storage.read(
          {
            type: "session.usage.snapshot",
            input: { sessionIds: [marker.sessionId], includeEvents: true },
          },
          binding.authority,
        );
        return (rows[0]?.events ?? [])
          .map(({ eventJson }): unknown => JSON.parse(eventJson))
          .filter(isRecord);
      },
    )) ?? []
  );
}

export async function resolveUsageSessionSource(input: {
  sessionId?: string;
  sessionFile?: string;
  agentId: string;
  sessionTarget?: {
    agentId: string;
    sessionId: string;
    sessionKey: string;
    storePath: string;
  };
}): Promise<{ sessionFile: string; entry?: SessionEntry } | undefined> {
  const params = input;
  const signal = getAsyncWorkSignal();
  const assertCurrent = () => signal?.throwIfAborted();
  assertCurrent();
  const sessionId = normalizeOptionalString(params.sessionId);
  const target = params.sessionTarget;
  if (target) {
    const agentId = normalizeOptionalString(target.agentId);
    const targetSessionId = normalizeOptionalString(target.sessionId);
    const sessionKey = normalizeOptionalString(target.sessionKey);
    const storePath = normalizeOptionalString(target.storePath);
    if (!agentId || !targetSessionId || !sessionKey || !storePath) {
      return undefined;
    }
    const targetKeyAgentId = parseAgentSessionKey(sessionKey)?.agentId;
    if (
      (sessionId !== undefined && targetSessionId !== sessionId) ||
      agentId !== params.agentId ||
      (targetKeyAgentId && targetKeyAgentId !== agentId)
    ) {
      return undefined;
    }
    const authority = { assertCurrent, authorize() {} };
    const memory = captureSessionActorStorageOwner({ agentId, sessionKey, storePath }, authority);
    if (memory) {
      return withSessionActorStorage(
        { agentId, sessionKey, storePath },
        {
          authority: memory.authority,
          lifetime: { assertCurrent, assertReadable: assertCurrent },
        },
        async (binding) => {
          const entry = await binding.actor.storage.read(
            { type: "session.entry.read", input: {} },
            binding.authority,
          );
          if (entry && entry.sessionId !== targetSessionId) {
            return undefined;
          }
          return {
            entry,
            sessionFile: formatSqliteSessionFileMarker({
              agentId,
              sessionId: targetSessionId,
              storePath: binding.path,
            }),
          };
        },
      );
    }
    return withSessionEntryReadOnlyInWorker(
      { agentId, sessionKey, storePath, projection: "list" },
      assertCurrent,
      async (read, owner) => {
        if (!read.ok) {
          throw read.error;
        }
        // A retained transcript can outlive its metadata row, but never its successor.
        if (read.value && read.value.sessionId !== targetSessionId) {
          return undefined;
        }
        const physicalPath =
          owner.scope?.storePath ??
          (await prepareSqliteTargetFromSessionStorePath(storePath, { agentId }, signal)).path;
        owner.assertCurrent();
        return {
          entry: read.value,
          sessionFile: formatSqliteSessionFileMarker({
            agentId,
            sessionId: targetSessionId,
            storePath: physicalPath,
          }),
        };
      },
    );
  }
  const sqliteMarker = parseSqliteSessionFileMarker(params.sessionFile);
  if (sqliteMarker) {
    if (
      sqliteMarker.agentId !== params.agentId ||
      (sessionId && sqliteMarker.sessionId !== sessionId)
    ) {
      return undefined;
    }
    return { sessionFile: formatSqliteSessionFileMarker(sqliteMarker) };
  }

  const candidate =
    params.sessionFile ??
    (sessionId
      ? resolveSessionFilePathCore(sessionId, undefined, {
          agentId: params.agentId,
        })
      : undefined);

  if (candidate && (await canAccess(candidate))) {
    return { sessionFile: candidate };
  }
  if (!sessionId) {
    return candidate ? { sessionFile: candidate } : undefined;
  }

  try {
    const sessionsDir = candidate
      ? path.dirname(candidate)
      : resolveSessionTranscriptsDirForAgent(params.agentId);
    const baseFileName = `${sessionId}.jsonl`;
    const entries = (await fs.readdir(sessionsDir, { withFileTypes: true })).filter((entry) => {
      return (
        entry.isFile() &&
        (entry.name === baseFileName ||
          entry.name.startsWith(`${baseFileName}.reset.`) ||
          entry.name.startsWith(`${baseFileName}.deleted.`))
      );
    });

    const primary = entries.find((entry) => entry.name === baseFileName);
    if (primary) {
      return { sessionFile: path.join(sessionsDir, primary.name) };
    }

    const archiveTimestamp = (name: string) =>
      parseSessionArchiveTimestamp(name, "deleted") ??
      parseSessionArchiveTimestamp(name, "reset") ??
      0;
    const latestArchive = entries
      .filter((entry) => isSessionArchiveArtifactName(entry.name))
      .map((entry) => entry.name)
      .toSorted((a, b) => archiveTimestamp(b) - archiveTimestamp(a) || b.localeCompare(a))[0];

    const sessionFile = latestArchive ? path.join(sessionsDir, latestArchive) : candidate;
    return sessionFile ? { sessionFile } : undefined;
  } catch {
    return candidate ? { sessionFile: candidate } : undefined;
  }
}
