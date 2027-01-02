import { performance } from "node:perf_hooks";
import { isDeepStrictEqual } from "node:util";
import { isMainThread, threadId } from "node:worker_threads";
import { sha256StableValue } from "@openclaw/normalization-core/node-crypto";
import { normalizeLowercaseStringOrEmpty } from "@openclaw/normalization-core/string-coerce";
import { getDatabaseEngineInput } from "../../infra/database-engine/context.js";
import { isPostgresWriterOperation } from "../../infra/database-engine/writer-operation.js";
import { foldSearchCase } from "../../shared/search-case.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { tryResolveCronJobEffectiveAgentId } from "../agent-id.js";
import { resolveCronJobConfigRevision } from "../config-revision.js";
import {
  resolveCronListSnapshotRevision,
  resolveCronListSnapshotRows,
} from "../list-snapshot-revision.js";
import { readCronScratchSnapshotByKey } from "../scratch-read.js";
import { writeCronJobScratchByKey } from "../scratch-store.js";
import { getCronJobsStoreRevision, noteCronJobsStoreCommit } from "../store.js";
import { CronJobsStoreChangedError } from "../store/save-error.js";
import { type CronCreatorChannelCheck, resolveCronCreatorReauthorization } from "../tools-allow.js";
import type { CronJob } from "../types.js";
import {
  findJobOrThrow,
  isJobEnabled,
  nextWakeAtMs,
  resolveJobLastRunStatus,
} from "./jobs-scheduling.js";
import { sortCronJobs } from "./list-page-sort.js";
import type { CronListPageOptions, CronListPageResult } from "./list-page-types.js";
import { locked } from "./locked.js";
import { normalizeOptionalAgentId } from "./normalize.js";
import { ensureLoadedForRead, resolveCurrentDefaultAgentId } from "./ops-shared.js";
import { prepareCronServiceStore, type CronServiceState } from "./state.js";
import {
  captureCronJobMutationSource,
  confirmCronCreatorChannels,
  ensureLoaded,
  prepareCronInventory,
} from "./store.js";

type InventorySnapshot = NonNullable<CronServiceState["readSnapshot"]>;

async function inventoryState(state: CronServiceState) {
  if (!getDatabaseEngineInput("state")?.reader || isPostgresWriterOperation()) {
    await ensureLoadedForRead(state);
    return state;
  }
  const { loadCronJobsStoreWithConfigJobsReadOnlyByKey } = await import("../store/read-only.js");
  const inspection = await loadCronJobsStoreWithConfigJobsReadOnlyByKey(state.deps.storeKey);
  const view: CronServiceState = {
    ...state,
    warnedInvalidPersistedJobKeys: new Set(state.warnedInvalidPersistedJobKeys),
    store: null,
    readSnapshot: undefined,
    listSnapshotRows: undefined,
  };
  const { jobs, durableNextRunAtMsByJobId } = prepareCronInventory(view, inspection);
  view.store = { version: 1, jobs };
  view.durableNextRunAtMsByJobId = durableNextRunAtMsByJobId;
  return view;
}

async function readSnapshot(owner: CronServiceState): Promise<InventorySnapshot> {
  const state = await inventoryState(owner);
  const storeRevision = getCronJobsStoreRevision(state.deps.storeKey);
  const source = state.store?.jobs;
  const cached = state.schedulerStarted ? state.readSnapshot : undefined;
  if (cached?.storeRevision === storeRevision && cached.source === source) {
    return cached;
  }
  const sqlitePath = resolveOpenClawStateSqlitePath();
  const storedJobs = state.store?.jobs ?? [];
  const channelChecks = new Map<string, CronCreatorChannelCheck>();
  let reauthorizationRequired = 0;
  for (const job of storedJobs) {
    const required = resolveCronCreatorReauthorization(job);
    if (required) {
      reauthorizationRequired++;
      if (typeof required === "object") {
        channelChecks.set(job.id, required);
      }
    }
  }
  return (state.readSnapshot = {
    channelChecks,
    storeRevision,
    source,
    lists: [],
    searchText: new WeakMap<CronJob, string>(),
    status: Object.freeze({
      enabled: state.deps.cronEnabled,
      triggersEnabled: state.deps.cronConfig?.triggers?.enabled !== false,
      storePath: sqlitePath,
      storage: "sqlite" as const,
      sqlitePath,
      jobs: storedJobs.length,
      reauthorizationRequired,
      nextWakeAtMs: state.deps.cronEnabled ? (nextWakeAtMs(state) ?? null) : null,
    }),
  });
}

async function readInventory<T extends Pick<InventorySnapshot, "channelChecks">>(
  state: CronServiceState,
  select: () => Promise<{ read: InventorySnapshot; view: T }>,
) {
  const capture = async () => {
    const { read, view } = await select();
    const source = view.channelChecks.size ? captureCronJobMutationSource(state) : undefined;
    return { read, view, source };
  };
  let snapshot = await locked(state, capture);
  for (let attempt = 0; ; attempt++) {
    const { read, view, source } = snapshot;
    if (!source) {
      return { view, confirmed: undefined };
    }
    // Run finalization needs the same queue. Let it commit during session I/O,
    // then reuse the answer only if the current jobs ask the same questions.
    const confirmed = await confirmCronCreatorChannels(state, view.channelChecks, source);
    const current = await locked(state, async () => {
      source.assertCurrent();
      if (
        read.source === state.store?.jobs &&
        read.storeRevision === getCronJobsStoreRevision(source.storeKey)
      ) {
        return snapshot;
      }
      const fresh = await capture();
      source.assertCurrent();
      return fresh;
    });
    if (current === snapshot || isDeepStrictEqual(view.channelChecks, current.view.channelChecks)) {
      return { view: current.view, confirmed };
    }
    if (current.source && attempt > 0) {
      throw new Error("Automation conversations changed during lookup. Refresh the list.");
    }
    snapshot = current;
  }
}

export async function status(state: CronServiceState) {
  const { view, confirmed } = await readInventory(state, async () => {
    const read = await readSnapshot(state);
    return { read, view: read };
  });
  return confirmed?.size
    ? Object.freeze({
        ...view.status,
        reauthorizationRequired: view.status.reauthorizationRequired - confirmed.size,
      })
    : view.status;
}

export async function list(state: CronServiceState, opts?: { includeDisabled?: boolean }) {
  return await locked(state, async () => {
    const inventory = await inventoryState(state);
    const includeDisabled = opts?.includeDisabled === true;
    const jobs = (inventory.store?.jobs ?? []).filter((j) => includeDisabled || isJobEnabled(j));
    return sortCronJobs(jobs, "nextRunAtMs", "asc");
  });
}

export async function readJob(state: CronServiceState, id: string) {
  return await locked(state, async () => {
    const inventory = await inventoryState(state);
    return inventory.store?.jobs.find((job) => job.id === id);
  });
}

export async function readScratch(
  state: CronServiceState,
  id: string,
  options?: { assertCurrent?: () => void; signal?: AbortSignal },
) {
  const preparation = prepareCronServiceStore(state);
  if (preparation) {
    await preparation;
  }
  const source = captureCronJobMutationSource(state);
  const callerCurrent = options?.assertCurrent;
  const signal = options?.signal;
  const assertCurrent = () => {
    source.assertCurrent();
    signal?.throwIfAborted();
    callerCurrent?.();
    source.assertCurrent();
  };
  return await locked(state, async () => {
    assertCurrent();
    await ensureLoaded(state);
    assertCurrent();
    const job = findJobOrThrow(state, id);
    const revision = resolveCronJobConfigRevision(job);
    const snapshot = await readCronScratchSnapshotByKey(
      state.deps.storeKey,
      { kind: "job", jobId: id, createdAtMsFallback: job.createdAtMs },
      {},
      { context: source.context, assertCurrent, signal },
    );
    assertCurrent();
    if (!snapshot || snapshot.configRevision !== revision) {
      noteCronJobsStoreCommit(source.storeKey);
      throw new CronJobsStoreChangedError(source.storeKey);
    }
    return snapshot.state;
  });
}

export async function writeScratch(
  state: CronServiceState,
  id: string,
  params: {
    content: string | null;
    expectedRevision?: number;
    sourceSha256?: string;
    commitGuard?: () => void;
  },
) {
  const preparation = prepareCronServiceStore(state);
  if (preparation) {
    await preparation;
  }
  const source = captureCronJobMutationSource(state);
  return await locked(state, async () => {
    source.assertCurrent();
    await ensureLoaded(state);
    source.assertCurrent();
    const job = findJobOrThrow(state, id);
    const expectedRevision = resolveCronJobConfigRevision(job);
    return await writeCronJobScratchByKey(
      {
        storeKey: state.deps.storeKey,
        jobId: id,
        content: params.content,
        expectedRevision: params.expectedRevision,
        sourceSha256: params.sourceSha256,
        nowMs: state.deps.nowMs(),
      },
      {
        context: source.context,
        createdAtMsFallback: job.createdAtMs,
        assertCurrent() {
          source.assertCurrent();
          params.commitGuard?.();
          source.assertCurrent();
        },
        expectedConfigRevision: expectedRevision,
      },
    ).catch((error: unknown) => {
      if (error instanceof Error && error.name === "CronJobsStoreChangedError") {
        noteCronJobsStoreCommit(source.storeKey);
        throw new CronJobsStoreChangedError(source.storeKey);
      }
      throw error;
    });
  });
}

const SLOW_LIST_PAGE_MS = 1_000;
const MAX_LIST_SNAPSHOTS = 4;

export async function listPage(
  state: CronServiceState,
  opts?: CronListPageOptions,
  matchesJob?: (job: CronJob) => boolean,
) {
  const startedAt = performance.now();
  let enteredAt: number | undefined;
  let finishedAt: number | undefined;
  let sourceCount: number | undefined;
  let result: CronListPageResult | undefined;
  try {
    const { view, confirmed } = await readInventory(state, async () => {
      enteredAt ??= performance.now();
      try {
        const read = await readSnapshot(state);
        const query = foldSearchCase(normalizeLowercaseStringOrEmpty(opts?.query)).normalize("NFC");
        const enabledFilter = opts?.enabled ?? (opts?.includeDisabled ? "all" : "enabled");
        const scheduleKindFilter = opts?.scheduleKind ?? "all";
        const lastRunStatusFilter = opts?.lastRunStatus ?? "all";
        const triggerFilter = opts?.trigger ?? "all";
        const sortBy = opts?.sortBy ?? "nextRunAtMs";
        const sortDir = opts?.sortDir ?? "asc";
        const requestedAgentId = normalizeOptionalAgentId(opts?.agentId);
        const source = read.source ?? [];
        sourceCount = source.length;
        const defaultAgentId = requestedAgentId ? resolveCurrentDefaultAgentId(state) : undefined;
        const filtered = source.filter((job) => {
          if (enabledFilter === "enabled" && !isJobEnabled(job)) {
            return false;
          }
          if (enabledFilter === "disabled" && isJobEnabled(job)) {
            return false;
          }
          if (
            requestedAgentId &&
            tryResolveCronJobEffectiveAgentId(job, defaultAgentId) !== requestedAgentId
          ) {
            return false;
          }
          if (scheduleKindFilter !== "all" && job.schedule.kind !== scheduleKindFilter) {
            return false;
          }
          if (
            lastRunStatusFilter !== "all" &&
            (resolveJobLastRunStatus(job) ?? "unknown") !== lastRunStatusFilter
          ) {
            return false;
          }
          if (triggerFilter === "conditional" && !job.trigger) {
            return false;
          }
          if (triggerFilter === "unconditional" && job.trigger) {
            return false;
          }
          if (query) {
            let haystack = read.searchText.get(job);
            if (haystack === undefined) {
              const text = normalizeLowercaseStringOrEmpty(
                [
                  job.id,
                  job.name,
                  job.description ?? "",
                  job.agentId ?? "",
                  ...(job.displayName ? [job.displayName] : []),
                ].join(" "),
              );
              haystack = foldSearchCase(text).normalize("NFC");
              read.searchText.set(job, haystack);
            }
            if (!haystack.includes(query)) {
              return false;
            }
          }
          return !matchesJob || matchesJob(job);
        });
        let snapshot = read.lists.find(
          (candidate) =>
            candidate.sortBy === sortBy &&
            candidate.sortDir === sortDir &&
            candidate.filteredJobs.length === filtered.length &&
            candidate.filteredJobs.every((job, index) => job === filtered[index]),
        );
        if (!snapshot) {
          const readJobs = resolveCronListSnapshotRows(
            source,
            read === state.readSnapshot ? state.listSnapshotRows : read.rows,
            read.rows !== undefined,
          );
          read.rows = readJobs;
          if (read === state.readSnapshot) {
            state.listSnapshotRows = readJobs;
          }
          const jobs = sortCronJobs(
            filtered.map((job) => readJobs.get(job.id)!.job),
            sortBy,
            sortDir,
          );
          const channelChecks = new Map<string, CronCreatorChannelCheck>();
          if (read.channelChecks.size) {
            for (const job of jobs) {
              const check = read.channelChecks.get(job.id);
              if (check) {
                channelChecks.set(job.id, check);
              }
            }
          }
          snapshot = {
            channelChecks,
            filteredJobs: filtered,
            sortBy,
            sortDir,
            jobs,
            snapshotRevision: resolveCronListSnapshotRevision(jobs, readJobs),
          };
          if (jobs.length > 0 || read.lists.length === 0) {
            read.lists.push(snapshot);
            if (read.lists.length > MAX_LIST_SNAPSHOTS) {
              read.lists.shift();
            }
          }
        }
        return { read, view: snapshot };
      } finally {
        finishedAt ??= performance.now();
      }
    });
    // Session changes don't advance the cron revision. Bind all visible
    // pages to the same channel decisions, including off-page rows.
    const { jobs: sortedJobs, channelChecks } = view;
    const snapshotRevision = confirmed?.size
      ? sha256StableValue([
          view.snapshotRevision,
          ...Array.from(channelChecks.keys()).filter((id) => confirmed.has(id)),
        ]).digest
      : view.snapshotRevision;
    const total = sortedJobs.length;
    const offset = Math.max(0, Math.min(total, Math.floor(opts?.offset ?? 0)));
    const defaultLimit = total === 0 ? 50 : total;
    const limit = Math.max(1, Math.min(200, Math.floor(opts?.limit ?? defaultLimit)));
    const jobs = sortedJobs.slice(offset, offset + limit);
    const nextOffset = offset + jobs.length;
    return (result = {
      jobs,
      ...(matchesJob ? { selectedJobIds: new Set(sortedJobs.map((job) => job.id)) } : {}),
      ...(confirmed?.size
        ? {
            confirmedChannels: new Map(
              jobs.flatMap(({ id }) => {
                const check = confirmed.get(id);
                return check ? [[id, check] as const] : [];
              }),
            ),
          }
        : {}),
      snapshotRevision,
      total,
      offset,
      limit,
      hasMore: nextOffset < total,
      nextOffset: nextOffset < total ? nextOffset : null,
    } satisfies CronListPageResult);
  } finally {
    const completedAt = performance.now();
    const elapsedMs = completedAt - startedAt;
    if (elapsedMs >= SLOW_LIST_PAGE_MS) {
      try {
        state.deps.log.warn(
          {
            operation: "cron.listPage",
            pid: process.pid,
            threadId,
            isMainThread,
            elapsedMs: Math.round(elapsedMs),
            waitToCallbackMs:
              enteredAt === undefined ? undefined : Math.round(enteredAt - startedAt),
            callbackMs:
              enteredAt === undefined || finishedAt === undefined
                ? undefined
                : Math.round(finishedAt - enteredAt),
            completionDelayMs:
              finishedAt === undefined ? undefined : Math.round(completedAt - finishedAt),
            sourceCount,
            matchedCount: result?.total,
            returnedCount: result?.jobs.length,
            outcome: result ? "ok" : "error",
            thresholdMs: SLOW_LIST_PAGE_MS,
          },
          "cron: slow list page",
        );
      } catch {}
    }
  }
}
