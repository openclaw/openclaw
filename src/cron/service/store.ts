import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { resolveSessionStorePathCore } from "../../config/sessions/paths.js";
import { withSessionEntriesFromStoresInWorker } from "../../config/sessions/session-entry-read-runtime.js";
import { formatErrorMessage } from "../../infra/errors.js";
import { createSqliteWorkerWriteAdmission } from "../../infra/sqlite-worker-store.js";
import { withPluginStatePublication } from "../../plugin-state/plugin-state-publication.js";
import { getPluginRegistryForContext } from "../../plugins/runtime/gateway-request-scope.js";
import { resolveAgentIdFromSessionKey } from "../../routing/session-key.js";
import { readSessionConversationScope } from "../../sessions/session-conversation-scope.js";
import { resolveOpenClawStateSqlitePath } from "../../state/openclaw-state-db.paths.js";
import { captureOpenClawStateWorkerContext } from "../../state/openclaw-state-worker-context.js";
import { deliveryContextFromSession } from "../../utils/delivery-context.read.js";
import { isInternalMessageChannel } from "../../utils/message-channel.js";
import { describeUnavailableCronAgent } from "../agent-availability.js";
import { tryResolveCronJobEffectiveAgentId } from "../agent-id.js";
import { captureCronMutationCommit } from "../mutation-completion.js";
import { normalizeCronJobInput } from "../normalize.js";
import { getInvalidPersistedCronJobReason } from "../persisted-shape.js";
import { isInvalidCronSessionTargetIdError } from "../session-target.js";
import {
  getCronJobsStoreRevision,
  noteCronJobsStoreCommit,
  loadCronJobsStoreWithConfigJobsByKey,
  saveCronJobsStoreWithRevisionByKey,
  type QuarantinedCronConfigJob,
} from "../store.js";
import {
  CRON_DELIVERY_REPAIR_REQUIRED_MESSAGE,
  hasCanonicalCronDeliveryMode,
} from "../store/delivery-codec.js";
import { cronCreatorChannelRequiredError, planCronJobMutation } from "../store/job-mutations.js";
import type {
  CronJobMutation,
  CronJobMutationPlan,
  CronJobMutationSnapshot,
} from "../store/job-mutations.types.js";
import { publishCronJobNames } from "../store/job-name.js";
import { CronRunReceiptRevisionError } from "../store/run-receipt-store.js";
import type { CronRuntimeMutationInputs } from "../store/runtime-worker.types.js";
import { CronJobsStoreChangedError } from "../store/save-error.js";
import { CronStreamExecApprovalRequiredError } from "../stream-exec-authority.js";
import type { CronCreatorChannelCheck } from "../tools-allow.js";
import type { CronAgentScope } from "../types-shared.js";
import type { CronStoredJob, CronJob, CronStoreFile } from "../types.js";
import {
  createCronStandingGrantAdmission,
  prepareCronStreamMutationAdmission,
} from "./config-mutation.js";
import { assertTimeScheduleSatisfiable } from "./jobs-validation.js";
import { dispatchCronNotification } from "./notification-dispatch.js";
import { wakeCronRunQueues } from "./run-queue-wake.js";
import { runCronRuntimeMutation } from "./runtime-mutation.js";
import { publishDurableNextRunChanges } from "./runtime-publication.js";
import {
  assertCronHostExecutionAllowed,
  describeCronHostExecutionRestriction,
  emitCronDefinitionChanges,
  type CronAddOptions,
  type CronServiceState,
  type DeferredCronNotifications,
} from "./state.js";

function warnJobLoadOnce(state: CronServiceState, job: CronStoredJob, warning: string | undefined) {
  const key = `host:${job.id}`;
  if (warning && !state.warnedInvalidPersistedJobKeys.has(key)) {
    state.warnedInvalidPersistedJobKeys.add(key);
    state.deps.log.warn({ jobId: job.id, name: job.name }, warning);
  }
}

const loadedCronStoreRevisions = new WeakMap<CronServiceState, { revision: number }>();

export function noteLoadedCronStoreCommit(state: CronServiceState, observedRevision: number): void {
  const storeKey = state.deps.storeKey;
  const current = getCronJobsStoreRevision(storeKey);
  const loaded = loadedCronStoreRevisions.get(state)?.revision;
  noteCronJobsStoreCommit(storeKey);
  if (loaded === observedRevision && current === observedRevision) {
    loadedCronStoreRevisions.set(state, { revision: getCronJobsStoreRevision(storeKey) });
  }
}

function warnInvalidPersistedCronJob(params: {
  state: CronServiceState;
  raw: Record<string, unknown>;
  index: number;
  reason: string;
}) {
  const jobId = typeof params.raw.id === "string" ? params.raw.id : undefined;
  const dedupeKey = jobId ?? `index:${params.index}`;
  if (params.state.warnedInvalidPersistedJobKeys.has(dedupeKey)) {
    return;
  }
  params.state.warnedInvalidPersistedJobKeys.add(dedupeKey);
  params.state.deps.log.warn(
    {
      storePath: params.state.deps.storePath,
      jobId,
      jobIndex: params.index,
      reason: params.reason,
    },
    "cron: quarantined invalid persisted job and skipped it from runtime",
  );
}

function isValidatedCronJob(
  value: Record<string, unknown>,
): value is CronJob & Record<string, unknown> {
  return getInvalidPersistedCronJobReason(value) === null;
}

export function hasCurrentCronStore(state: CronServiceState): boolean {
  return (
    loadedCronStoreRevisions.get(state)?.revision === getCronJobsStoreRevision(state.deps.storeKey)
  );
}

export async function ensureLoaded(
  state: CronServiceState,
  opts?: {
    forceReload?: boolean;
    deferQuarantinePersist?: boolean;
  },
) {
  if (state.store && !opts?.forceReload) {
    const loadedRevision = loadedCronStoreRevisions.get(state)?.revision;
    if (
      loadedRevision === undefined ||
      loadedRevision === getCronJobsStoreRevision(state.deps.storeKey)
    ) {
      return;
    }
  }
  const loadedRevision = getCronJobsStoreRevision(state.deps.storeKey);
  const loaded = await loadCronJobsStoreWithConfigJobsByKey(state.deps.storeKey, {
    includeConfigRevisions: Boolean(state.deps.onDefinitionChange),
  });
  const loadNowMs = state.deps.nowMs();
  const loadedJobs = (loaded.store.jobs ?? []).filter(isRecord);
  const jobs: CronJob[] = [];
  const durableNextRunAtMsByJobId = new Map<string, number | undefined>();
  const quarantinedConfigJobs: QuarantinedCronConfigJob[] = [...loaded.invalidConfigRows];
  for (const [index, raw] of loadedJobs.entries()) {
    if (!hasCanonicalCronDeliveryMode(raw.delivery)) {
      const warningKey = `delivery:${raw.id}`;
      if (!state.warnedInvalidPersistedJobKeys.has(warningKey)) {
        state.warnedInvalidPersistedJobKeys.add(warningKey);
        state.deps.log.warn(
          { jobId: raw.id },
          `cron: job execution withheld: ${CRON_DELIVERY_REPAIR_REQUIRED_MESSAGE}`,
        );
      }
    }
    const rawConfigJob = loaded.configJobs[index] ?? raw;
    const sourceIndex = loaded.configJobIndexes[index] ?? index;
    const runtimeEntry = loaded.configJobRuntimeEntries[index];
    const rawInvalidReason = getInvalidPersistedCronJobReason(raw);
    let normalized: Record<string, unknown> | null;
    try {
      normalized = normalizeCronJobInput(raw);
      if (normalized && raw.delivery !== undefined) {
        normalized.delivery = raw.delivery;
      }
    } catch (error) {
      if (!isInvalidCronSessionTargetIdError(error)) {
        throw error;
      }
      normalized = null;
      state.deps.log.warn(
        { storePath: state.deps.storePath, jobId: typeof raw.id === "string" ? raw.id : undefined },
        "cron: job has invalid persisted sessionTarget; run openclaw doctor --fix to repair",
      );
    }
    const hydratedRaw = normalized ?? raw;
    let invalidReason = rawInvalidReason ?? getInvalidPersistedCronJobReason(hydratedRaw);
    const hydratedSchedule = isRecord(hydratedRaw.schedule) ? hydratedRaw.schedule : {};
    const hydratedIsValid = !invalidReason && isValidatedCronJob(hydratedRaw);
    if (hydratedIsValid && hydratedRaw.enabled && hydratedSchedule.kind === "every") {
      try {
        assertTimeScheduleSatisfiable({ ...hydratedRaw, state: {} }, loadNowMs);
      } catch {
        invalidReason = "unsatisfiable-schedule";
      }
    }
    if (invalidReason) {
      const quarantineEntry: QuarantinedCronConfigJob = {
        sourceIndex,
        reason: invalidReason,
        job: rawConfigJob,
      };
      const runtimeState = runtimeEntry?.state ?? raw.state;
      if (runtimeState && typeof runtimeState === "object" && !Array.isArray(runtimeState)) {
        quarantineEntry.state = runtimeState as Record<string, unknown>;
      }
      const updatedAtMs = runtimeEntry?.updatedAtMs ?? raw.updatedAtMs;
      if (typeof updatedAtMs === "number" && Number.isFinite(updatedAtMs)) {
        quarantineEntry.updatedAtMs = updatedAtMs;
      }
      if (typeof runtimeEntry?.scheduleIdentity === "string") {
        quarantineEntry.scheduleIdentity = runtimeEntry.scheduleIdentity;
      }
      quarantinedConfigJobs.push(quarantineEntry);
      warnInvalidPersistedCronJob({ state, raw, index: sourceIndex, reason: invalidReason });
      continue;
    }
    if (!hydratedIsValid) {
      continue;
    }
    const hydrated = hydratedRaw;
    warnJobLoadOnce(
      state,
      hydrated,
      describeCronHostExecutionRestriction(hydrated, state.deps.hostExecutionDisabled),
    );
    jobs.push(hydrated);
    durableNextRunAtMsByJobId.set(hydrated.id, hydrated.state.nextRunAtMs);
  }
  const previousJobs = state.store?.jobs;
  state.store = {
    version: 1,
    jobs,
  };
  state.durableNextRunAtMsByJobId = durableNextRunAtMsByJobId;
  state.storeLoadedAtMs = loadNowMs;
  loadedCronStoreRevisions.set(state, {
    revision: loadedRevision,
  });
  emitCronDefinitionChanges(state, previousJobs, jobs, loaded.configRevisions);

  if (quarantinedConfigJobs.length > 0 && !opts?.deferQuarantinePersist) {
    quarantinedConfigJobs.sort((left, right) => left.sourceIndex - right.sourceIndex);
    state.pendingQuarantineConfigJobs = quarantinedConfigJobs;
    try {
      if (await persistQuarantinedJobs(state, state.store)) {
        state.deps.log.warn(
          {
            storePath: state.deps.storePath,
            quarantinedJobs: quarantinedConfigJobs.length,
          },
          "cron: sanitized active cron store after quarantining malformed persisted jobs",
        );
      }
    } catch (error) {
      state.deps.log.warn(
        {
          storePath: state.deps.storePath,
          error: error instanceof Error ? error.message : String(error),
        },
        "cron: failed to sanitize malformed persisted jobs after quarantine; continuing with quarantined in-memory view",
      );
    }
  }
}

export async function ensureLoadedForOperation(state: CronServiceState): Promise<void> {
  await ensureLoaded(state, {
    forceReload: !state.deps.cronEnabled,
    deferQuarantinePersist: !state.deps.cronEnabled,
  });
  if (!state.deps.cronEnabled) {
    state.pendingQuarantineConfigJobs = [];
    state.lastQuarantineFailureWarnKey = null;
  }
}

export function warnIfDisabled(state: CronServiceState, action: string) {
  if (state.deps.cronEnabled) {
    return;
  }
  if (state.warnedDisabled) {
    return;
  }
  state.warnedDisabled = true;
  state.deps.log.warn(
    { enabled: false, action, storePath: state.deps.storePath },
    "cron: scheduler disabled; jobs will not run automatically",
  );
}

async function persistQuarantinedJobs(
  state: CronServiceState,
  store: CronStoreFile,
): Promise<boolean> {
  const quarantine = { entries: state.pendingQuarantineConfigJobs, nowMs: state.deps.nowMs() };
  try {
    const committed = await saveCronJobsStoreWithRevisionByKey(state.deps.storeKey, store, {
      quarantine,
    });
    loadedCronStoreRevisions.set(state, committed);
  } catch (error) {
    if (error instanceof CronRunReceiptRevisionError) {
      throw error;
    }
    const errorMessage = error instanceof Error ? error.message : String(error);
    const warnKey = `${state.deps.storePath}\0${errorMessage}`;
    if (state.lastQuarantineFailureWarnKey !== warnKey) {
      state.lastQuarantineFailureWarnKey = warnKey;
      state.deps.log.warn(
        { storePath: state.deps.storePath, error: errorMessage },
        "cron: failed to quarantine malformed persisted jobs; skipping active store sanitization",
      );
    }
    return false;
  }
  state.pendingQuarantineConfigJobs = [];
  state.lastQuarantineFailureWarnKey = null;
  publishDurableNextRunChanges({
    state,
    storeJobs: store.jobs,
  });
  return true;
}

export async function runPostPersistCronNotifications(
  state: CronServiceState,
  notifications: DeferredCronNotifications | undefined,
) {
  for (const notification of notifications ?? []) {
    try {
      await dispatchCronNotification(state, notification);
    } catch (err) {
      state.deps.log.warn(
        { error: err instanceof Error ? err.message : String(err) },
        "cron: post-persist notification failed",
      );
    }
  }
}

export function captureCronServiceMutationSource(
  state: CronServiceState,
  context = captureOpenClawStateWorkerContext(),
) {
  const storeKey = state.deps.storeKey;
  const generation = state.lifecycleGeneration;
  const assertStorageCurrent = () => {
    context.admission.assertCurrent();
    if (
      state.deps.storeKey !== storeKey ||
      resolveOpenClawStateSqlitePath() !== context.admission.databasePath
    ) {
      throw new Error("Cron mutation source or service changed before commit");
    }
  };
  return {
    context,
    storeKey,
    assertStorageCurrent,
    assertCurrent() {
      assertStorageCurrent();
      if (state.lifecycleGeneration !== generation) {
        throw new Error("Cron mutation source or service changed before commit");
      }
    },
  };
}

export function captureCronJobMutationSource(state: CronServiceState) {
  const source = captureCronServiceMutationSource(state);
  const resolveDefaultAgentId = () =>
    state.deps.resolveDefaultAgentId
      ? state.deps.resolveDefaultAgentId()
      : state.deps.defaultAgentId;
  const defaultAgentId = resolveDefaultAgentId();
  const effectiveDefaultAgentId = defaultAgentId ?? state.deps.defaultAgentId;
  return {
    ...source,
    defaultAgentId: effectiveDefaultAgentId,
    assertCurrent() {
      source.assertCurrent();
      const currentDefaultAgentId = resolveDefaultAgentId();
      if (
        currentDefaultAgentId !== defaultAgentId ||
        (currentDefaultAgentId ?? state.deps.defaultAgentId) !== effectiveDefaultAgentId
      ) {
        throw new Error("Cron mutation source or service changed before commit");
      }
    },
  };
}

// Session facts can change without a cron edit. Read each candidate once per
// agent before the worker commits or the Gateway publishes a job view.
export async function confirmCronCreatorChannels(
  state: CronServiceState,
  candidates: ReadonlyMap<string, CronCreatorChannelCheck>,
  source = captureCronJobMutationSource(state),
) {
  const { env, resolveSessionStorePath, sessionStorePath, resolveSessionEventTarget } = state.deps;
  const availability = new Map<string, boolean>();
  const canReadAgent = (target: CronAgentScope) => {
    const agentId = tryResolveCronJobEffectiveAgentId(target, source.defaultAgentId);
    if (!agentId) {
      return false;
    }
    let available = availability.get(agentId);
    if (available === undefined) {
      available = state.deps.isAgentAvailable?.(agentId, { deletionBlocked: false }) !== false;
      availability.set(agentId, available);
    }
    return available;
  };
  type Facts = { room: boolean; channel: boolean };
  const grouped = new Map<string, Map<string, Facts>>();
  const select = (
    key: string,
    agentId = resolveAgentIdFromSessionKey(key, source.defaultAgentId),
  ) => {
    let entries = grouped.get(agentId);
    if (!entries) {
      entries = new Map();
      grouped.set(agentId, entries);
    }
    let facts = entries.get(key);
    if (!facts) {
      facts = { room: false, channel: false };
      entries.set(key, facts);
    }
    return facts;
  };
  const pending: { id: string; check: CronCreatorChannelCheck; script?: Facts; turn?: Facts }[] =
    [];
  for (const [id, check] of candidates) {
    if (
      (check.turnTarget && !canReadAgent(check.turnTarget)) ||
      (check.scriptOwnerKey && !canReadAgent({ sessionKey: check.scriptOwnerKey }))
    ) {
      continue;
    }
    const target =
      check.turnTarget &&
      (resolveSessionEventTarget ? resolveSessionEventTarget(check.turnTarget) : check.turnTarget);
    if (check.turnTarget && !target?.sessionKey) {
      continue;
    }
    pending.push({
      id,
      check,
      script: check.scriptOwnerKey ? select(check.scriptOwnerKey) : undefined,
      turn: target?.sessionKey ? select(target.sessionKey, target.agentId) : undefined,
    });
  }
  const requests = Array.from(grouped, ([agentId, entries]) => ({
    agentId,
    env,
    sessionKeys: [...entries.keys()],
    storePath:
      resolveSessionStorePath?.(agentId) ??
      sessionStorePath ??
      resolveSessionStorePathCore(undefined, { agentId, env }),
    projection: "full" as const,
    snapshotFields: [],
  }));
  return await withSessionEntriesFromStoresInWorker(
    requests,
    (reads) => {
      source.assertCurrent();
      for (const { result, database } of reads) {
        const entries = grouped.get(database.agentId);
        for (const { entry, sessionKey } of result.entries) {
          const facts = entries?.get(sessionKey);
          if (facts) {
            facts.room = Boolean(readSessionConversationScope(entry.forkSource?.conversationScope));
            const channel = deliveryContextFromSession(entry)?.channel;
            facts.channel = Boolean(channel && !isInternalMessageChannel(channel));
          }
        }
      }
      const confirmed = new Map<string, CronCreatorChannelCheck>();
      for (const { id, check, script, turn } of pending) {
        if ((!script || script.room) && (!turn || turn.channel)) {
          confirmed.set(id, check);
        }
      }
      return confirmed;
    },
    { ordered: true },
  );
}

export async function prepareCronJobMutation(
  state: CronServiceState,
  source: ReturnType<typeof captureCronJobMutationSource>,
  mutation: CronJobMutation,
  snapshot: CronJobMutationSnapshot,
  prepareDelivery?: Parameters<typeof planCronJobMutation>[3],
): Promise<CronJobMutationPlan> {
  await ensureLoaded(state, { deferQuarantinePersist: !state.deps.cronEnabled });
  source.assertCurrent();
  const channelChecks = new Map<string, CronCreatorChannelCheck>();
  const plan = planCronJobMutation(
    state.store!,
    mutation,
    {
      ...snapshot.scheduler?.config,
      nowMs: snapshot.nowMs,
      requireCreatorChannels: (id, check) => {
        channelChecks.set(id, check);
      },
    },
    prepareDelivery,
  );
  if (channelChecks.size) {
    // A bulk restore skips individual failures. The worker checks the reviewed
    // revision and the exact channel requirements of each job again.
    snapshot.confirmedChannels = await confirmCronCreatorChannels(state, channelChecks, source);
    if (mutation.kind !== "reauthorize-openclaw-id" && !snapshot.confirmedChannels.size) {
      throw cronCreatorChannelRequiredError();
    }
  }
  const schedule =
    mutation.kind === "add"
      ? mutation.input.schedule
      : mutation.kind === "update"
        ? mutation.patch.schedule
        : undefined;
  if (schedule?.kind === "event" && (plan.created || plan.updated)) {
    const registrations =
      getPluginRegistryForContext()?.services.filter(
        ({ pluginId }) => pluginId === schedule.source,
      ) ?? [];
    if (registrations.length === 0) {
      throw new TypeError(
        `Unknown cron event source "${schedule.source}". Enable its plugin or choose a source from the event catalog.`,
      );
    }
    for (const { service } of registrations) {
      if (typeof service.validateCronEventOptions !== "function") {
        continue;
      }
      try {
        service.validateCronEventOptions(schedule.options);
      } catch (error) {
        throw new TypeError(
          `Invalid options for cron event source "${schedule.source}". ${formatErrorMessage(error)}`,
          { cause: error },
        );
      }
    }
  }
  const disablesOnly =
    mutation.kind === "update" &&
    mutation.patch.enabled === false &&
    Object.keys(mutation.patch).length === 1;
  if (plan.job && !disablesOnly) {
    assertCronHostExecutionAllowed(state, plan.job);
  }
  return plan;
}

export async function persistCronJobMutation(params: {
  state: CronServiceState;
  source: ReturnType<typeof captureCronServiceMutationSource>;
  method: "cron.add" | "cron.update" | "cron.remove";
  streamAuthority?: Pick<
    CronAddOptions,
    "execPolicy" | "sessionEntryCurrent" | "streamExecApproval"
  >;
  assertCurrent?: () => void;
  agentId?: string;
  preconditionJob?: CronJob;
  expectedJob?: { id: string; configRevision: string };
  receiptMutation?: CronRuntimeMutationInputs["cron.mutateJobs"]["receiptMutation"];
  afterCommit?: () => void;
  afterPublish?: (reauthorization?: CronJobMutationPlan["reauthorization"]) => void;
  suppressScheduledJobId?: string;
  jobMutation: CronJobMutation;
  jobMutationSnapshot: CronJobMutationSnapshot;
}): Promise<void> {
  const { state, source } = params;
  const observedRevision = getCronJobsStoreRevision(source.storeKey);
  const markCommitted = captureCronMutationCommit(params.method);
  let published = false;
  let notifications: DeferredCronNotifications = [];
  const assertCurrent = () => {
    source.assertCurrent();
    params.assertCurrent?.();
    source.assertCurrent();
    if (
      params.agentId !== undefined &&
      state.deps.isAgentAvailable?.(params.agentId, { deletionBlocked: false }) === false
    ) {
      throw new Error(describeUnavailableCronAgent(params.agentId));
    }
  };
  const jobMutation = params.jobMutation;
  const touchesStream =
    jobMutation.kind === "add"
      ? jobMutation.input.schedule.kind === "stream"
      : jobMutation.kind === "update" &&
        (jobMutation.patch.schedule?.kind === "stream" ||
          state.store?.jobs.find((job) => job.id === jobMutation.id)?.schedule.kind === "stream");
  const streamAuthority = touchesStream
    ? (params.streamAuthority ?? {})
    : params.streamAuthority?.sessionEntryCurrent
      ? { sessionEntryCurrent: params.streamAuthority.sessionEntryCurrent }
      : undefined;
  const streamAdmission = streamAuthority
    ? prepareCronStreamMutationAdmission({
        context: source.context,
        authority: streamAuthority,
        assertCurrent,
      })
    : undefined;
  const baseAdmission =
    jobMutation.kind === "suspend-openclaw-id"
      ? createCronStandingGrantAdmission(source.context, assertCurrent)
      : jobMutation.kind === "reauthorize-openclaw-id"
        ? createSqliteWorkerWriteAdmission(assertCurrent, [source.context.admission.databasePath])
        : streamAdmission?.createAdmission;
  let settlement: "committed" | "not-committed" | "unknown" = "not-committed";
  try {
    await runCronRuntimeMutation({
      context: source.context,
      type: "cron.mutateJobs",
      createAdmission: params.receiptMutation?.deferredNotices
        ? withPluginStatePublication(
            baseAdmission ??
              createSqliteWorkerWriteAdmission(assertCurrent, [
                source.context.admission.databasePath,
              ]),
            source.context,
            undefined,
            undefined,
            params.receiptMutation.deferredNotices,
          )
        : baseAdmission,
      input: structuredClone({
        storeKey: source.storeKey,
        includeConfigRevisions: Boolean(state.deps.onDefinitionChange),
        agentId: params.agentId,
        preconditionJob: params.preconditionJob,
        expectedJob: params.expectedJob,
        receiptMutation: params.receiptMutation,
        ...(streamAuthority
          ? {
              streamSecurity: {
                method: params.method === "cron.add" ? "cron.add" : "cron.update",
                checkExecPolicy: streamAuthority.execPolicy?.kind === "needs-approvals",
                sessionEntryCurrentSource: streamAuthority.sessionEntryCurrent?.source,
                approval: streamAuthority.streamExecApproval
                  ? {
                      binding: streamAuthority.streamExecApproval.binding,
                      input: streamAuthority.streamExecApproval.consumption.input,
                    }
                  : undefined,
              },
            }
          : {}),
        jobMutation: params.jobMutation,
      }),
      assertCurrent,
      snapshot: params.jobMutationSnapshot,
      publish({
        store,
        configRevisions,
        names,
        changed,
        reauthorization,
        notifications: committedNotifications,
        logs,
      }) {
        published = true;
        notifications = committedNotifications;
        for (const entry of logs) {
          state.deps.log[entry.level](entry.fields, entry.message);
        }
        const unchanged = getCronJobsStoreRevision(source.storeKey) === observedRevision;
        if (changed) {
          markCommitted?.();
          noteCronJobsStoreCommit(source.storeKey);
          void state.op.then(() => {
            wakeCronRunQueues(state);
          });
        }
        if (unchanged) {
          publishCronJobNames(source.storeKey, source.context, names);
        }
        const previousJobs = state.store?.jobs ?? [];
        state.store = store;
        state.storeLoadedAtMs = state.deps.nowMs();
        loadedCronStoreRevisions.set(state, {
          revision: unchanged ? getCronJobsStoreRevision(source.storeKey) : -1,
        });
        try {
          params.afterCommit?.();
        } finally {
          try {
            emitCronDefinitionChanges(state, previousJobs, store.jobs, configRevisions);
            publishDurableNextRunChanges({
              state,
              storeJobs: store.jobs,
              suppressScheduledJobId: params.suppressScheduledJobId,
            });
          } finally {
            params.afterPublish?.(reauthorization);
          }
        }
      },
      onSettled(outcome) {
        settlement = outcome;
        if (!published && outcome === "unknown") {
          noteCronJobsStoreCommit(source.storeKey);
          loadedCronStoreRevisions.set(state, { revision: -1 });
        }
      },
      onRolledBackMutation() {
        loadedCronStoreRevisions.set(state, { revision: -1 });
        throw new CronJobsStoreChangedError(source.storeKey);
      },
    });
  } catch (error) {
    if (
      !published &&
      settlement === "not-committed" &&
      error instanceof CronStreamExecApprovalRequiredError
    ) {
      const mutation = streamAdmission?.mutation();
      if (mutation) {
        error.mutation = structuredClone(mutation);
      }
    }
    throw error;
  }
  await runPostPersistCronNotifications(state, notifications);
}
