import type { AdmittedRunContext } from "../../agents/admitted-run-context.js";
import type { ExecutionIdentityAdmissionFacts } from "../../audit/execution-identity-admission.js";
import type { ReplyPayload } from "../../auto-reply/reply-payload.js";
import type { SessionEventTarget } from "../../auto-reply/reply/session-event-contract.js";
import type { CronConfig } from "../../config/types.cron.js";
import type { GatewayScheduler, GatewaySchedulerScope } from "../../infra/gateway-scheduler.js";
import { LEGACY_IMPLICIT_AGENT_ID } from "../../routing/session-key.js";
import type { ReplyOperationObservation } from "../../sessions/reply-operation-state.js";
import {
  captureOpenClawStateReadContext,
  captureOpenClawStateWorkerContext,
} from "../../state/openclaw-state-worker-context.js";
import { runOpenClawStateWorkerOperation } from "../../state/openclaw-state-worker-store.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import type { CronAgentAvailability } from "../agent-availability.js";
import type { CronJobConfigRevisionResult } from "../config-revision.js";
import type { CronCompletionDeliveryFence } from "../delivery-attempt-fence.js";
import type { resolveCronListSnapshotRows } from "../list-snapshot-revision.js";
import type { PluginCommandScheduleHost } from "../plugin-command-schedule.types.js";
import { toPublicCronJob } from "../public-job.js";
import type { ScheduledOccurrence } from "../scheduled-occurrence.js";
import type { CronScheduledToolPolicy } from "../scheduled-tool-policy.js";
import type { CronJobScratchState } from "../scratch-contract.js";
import { cronStoreKey } from "../store/key.js";
import { resolveCronStoreKeyAsync, resolveDefaultCronStorePath } from "../store/paths.js";
import type { QuarantinedCronConfigJob } from "../types-shared.js";
import type {
  CronWebhookDeliveryOutcome,
  CronTriggerEvaluationResult,
  CronAgentExecutionPhaseUpdate,
  CronAgentExecutionStarted,
  CronFailureNotificationDelivery,
  CronFailureNotificationDetail,
  CronEvent,
  CronJob,
  CronNextCheckProposal,
  CronScriptEvidence,
  CronJobCreate,
  CronJobPatch,
  CronRunDeliveryResult,
  CronMessageChannel,
  CronRunOutcome,
  CronJobExecutionResult,
  CronRunTelemetry,
  CronStoredJob,
  CronStoreFile,
} from "../types.js";
import type { CronAddOptions } from "./job-options.types.js";
import type { CronJobsSortBy, CronSortDir } from "./list-page-types.js";
import type {
  CronNotificationIntent,
  CronNotificationJob,
  CronNotificationRouting,
  ResolvedFailureAlert,
} from "./notification-intents.js";

export type { CronAddOptions } from "./job-options.types.js";

/** Transient internal context delivered beside, but never projected into, a CronEvent. */
type CronEventContext = {
  runNotStarted?: boolean;
  /** Expected scheduling deferral (outside active hours, or idle-only while busy). */
  admissionDeferredReason?: "busy" | "active-hours";
  quietTrigger?: boolean;
  failureNotificationDetail?: CronFailureNotificationDetail;
};

export function cronFailureNotificationEventContext(
  failureNotificationDetail?: CronFailureNotificationDetail,
): CronEventContext | undefined {
  return failureNotificationDetail ? { failureNotificationDetail } : undefined;
}

export type Logger = {
  debug: (obj: unknown, msg?: string) => void;
  info: (obj: unknown, msg?: string) => void;
  warn: (obj: unknown, msg?: string) => void;
  error: (obj: unknown, msg?: string) => void;
};

type CronSystemEventEnqueueResult =
  | boolean
  | void
  | {
      accepted?: boolean;
      remove?: () => boolean | void;
      adopted?: Promise<boolean>;
    };

/** Notifications queued by cron mutations until their state is durable. */
export type DeferredCronNotifications = CronNotificationIntent[];

/** One captured notice selection and scratch read retained through its scheduled turn. */
export type CronSessionRunPreparation = {
  agentId: string;
  sessionKey: string;
  notices: Awaited<
    ReturnType<typeof import("../../infra/system-events.js").prepareAutomationSystemEvents>
  >;
  scratch?: CronJobScratchState;
};

export type CronIdleAdmissionWait = (
  ownSessionKey?: string,
  signal?: AbortSignal,
  ownReplyOperation?: ReplyOperationObservation,
) => Promise<void>;
export type CronIdleAdmissionSource = { signal: AbortSignal; assertCurrent: () => void };

export type CronServiceDeps = {
  /** Shares the Gateway's state-directory selection across admission checks. */
  env?: NodeJS.ProcessEnv;
  nowMs?: () => number;
  scheduler: GatewayScheduler;
  log: Logger;
  storePath: string;
  cronEnabled: boolean;
  /** CronConfig for session retention settings. */
  cronConfig?: CronConfig;
  /** Disallow automation jobs that run commands or scripts on the host. */
  hostExecutionDisabled?: boolean;
  resolveUserTimezone?: () => string | undefined;
  /** Resident admission facts; normal reply admission owns recovery barriers. */
  isExecutionIdle?: (
    job: CronJob,
    ownSessionKey?: string,
    ownReplyOperation?: ReplyOperationObservation,
  ) => boolean;
  /**
   * Loaded plugin instances that can serve requester-command schedules. The claim re-arms a
   * restartable schedule from an earlier Gateway process onto a matching one; without it, such
   * schedules retire at their next occurrence.
   */
  resolvePluginCommandScheduleHosts?: () => PluginCommandScheduleHost[];
  /** List enabled, configured channel ids without exposing channel machinery to cron core. */
  listConfiguredChannels?: () => readonly string[] | Promise<readonly string[]>;
  /**
   * Admits one occurrence before any trigger or payload work. When unset (local
   * harnesses), every run's context is a `fail` result.
   */
  admitScheduledOccurrence?: (params: { job: CronStoredJob }) => Promise<ScheduledOccurrence>;
  evaluateCronTrigger?: (params: {
    occurrence: ScheduledOccurrence;
    deliveryAttemptFence: CronCompletionDeliveryFence | null;
    job: CronStoredJob;
    script: string;
    state: unknown;
    streamBatch?: string;
    abortSignal?: AbortSignal;
    executionIdentity?: CronExecutionIdentityAdmission;
  }) => Promise<CronTriggerEvaluationResult>;
  /** Default agent id for jobs without an agent id. */
  defaultAgentId?: string;
  /** Resolve the current default when runtime config can change after startup. */
  resolveDefaultAgentId?: () => string | undefined;
  /** Resolve configured or persisted owners whose session stores need periodic cleanup. */
  resolveSessionStoreAgentIds?: () => string[] | Promise<string[]>;
  /** Revalidate resident policy using the worker's deletion facts. */
  isAgentAvailable?: CronAgentAvailability;
  resolveSessionStorePath?: (agentId?: string) => string;
  /** Path to the session store (sessions.json) for reaper use. */
  sessionStorePath?: string;
  /**
   * Delay in ms between missed job executions on startup.
   * Prevents overwhelming the gateway when many jobs are overdue.
   */
  missedJobStaggerMs?: number;
  /**
   * Maximum number of missed jobs to run immediately on startup.
   * Additional missed jobs will be rescheduled to fire gradually.
   */
  maxMissedJobsPerRestart?: number;
  /**
   * Delay before replaying missed agent-turn jobs found during gateway startup.
   * Keeps model/tool bootstrap work out of the channel connect window.
   */
  startupDeferredMissedAgentJobDelayMs?: number;
  enqueueSystemEvent: (
    text: string,
    opts?: {
      agentId?: string;
      sessionKey?: string;
      contextKey?: string;
      deliveryContext?: DeliveryContext;
    },
  ) => CronSystemEventEnqueueResult;
  /**
   * Resolve the channel-correct origin delivery context for a session key (the
   * value the channel's send expects, e.g. Telegram message_thread_id), sourced
   * from the session store entry the wake targets. Used to carry the bound
   * thread/topic onto manual wake system events. Optional: when unset, wakes
   * route as before. Returning `undefined` is also a no-op (default routing).
   */
  resolveOriginDeliveryContext?: (params: {
    sessionKey?: string;
    agentId?: string;
  }) => DeliveryContext | undefined | Promise<DeliveryContext | undefined>;
  /** Binds the Gateway for complete scheduled operations, including admission and settlement. */
  runSchedulerOwned?: <T>(run: () => Promise<T>) => Promise<T>;
  /** Producer events enter ordinary session admission even when scheduling is disabled. */
  enqueueSessionEvent?: (
    text: string,
    opts?: {
      agentId?: string;
      sessionKey?: string;
      contextKey?: string;
      deliver?: false;
      /** Keep the private notice at its recorded address and refuse a repair turn at a rebound address. */
      requireExactSessionKey?: true;
      deliveryContext?: DeliveryContext;
      expectedTarget?: SessionEventTarget;
      createIfMissing?: true;
      assertAcceptanceCurrent?: () => void;
      /** The job a notice is about; its turn acts for that job's requester. */
      jobId?: string;
    },
  ) => void | Promise<{ ok: true } | { ok: false; error: string }>;
  /** Post a script's passive notification without making it another requester's model input. */
  postScriptNotice?: (
    text: string,
    target: SessionEventTarget,
    assertCurrent: () => void,
  ) => Promise<void>;
  deferSessionEvent?: (
    text: string,
    job: CronJob,
    expectedTarget: SessionEventTarget | undefined,
    assertCurrent: () => void,
    notBeforeRunAtMs: number,
    coalescing?: {
      revision: string;
      assertCurrent: () => void;
      onOutcome: (outcome: "queued" | "coalesced") => void;
    },
    createIfMissing?: true,
  ) => void | Promise<void>;
  /**
   * Requeues this job's saved notices that are due, retaining their records until a run starts
   * with them. Settlement waits for cleanup without changing the started run's outcome.
   */
  restoreDeferredSessionEvents?: (job: CronStoredJob) => Promise<(() => Promise<void>) | undefined>;
  /** Release same-process requester holds after the scheduler stops. Saved notices remain. */
  releaseDeferredSessionEvents?: () => Promise<void>;
  rescheduleDeferredSessionEvents?: (jobId: string, fromMs: number, toMs: number) => Promise<void>;
  discardDeferredSessionEvents?: (jobId: string) => Promise<void>;
  captureSessionEventTarget?: (job: CronJob) => Promise<SessionEventTarget | undefined>;
  resolveSessionEventTarget?: (opts?: { agentId?: string; sessionKey?: string }) => {
    agentId?: string;
    sessionKey?: string;
  };
  runIsolatedAgentJob: (params: {
    manualRun?: boolean;
    occurrence: ScheduledOccurrence;
    waitForIdle?: CronIdleAdmissionWait;
    deliveryAttemptFence: CronCompletionDeliveryFence | null;
    job: CronJob;
    admissionSource?: AdmittedRunContext["admissionSource"];
    message: string;
    abortSignal?: AbortSignal;
    onExecutionStarted?: (info?: CronAgentExecutionStarted) => void;
    onExecutionPhase?: (info: CronAgentExecutionPhaseUpdate) => void;
    onLaneWait?: import("../isolated-agent/run.types.js").CronLaneWaitCallback;
    providerRunSlot?: import("./timer-execution-timeout.js").CronProviderRunSlot;
    executionIdentity?: CronExecutionIdentityAdmission;
  }) => Promise<
    CronRunOutcome &
      CronRunTelemetry &
      CronRunDeliveryResult & {
        /** Last non-empty agent text output (not truncated). */
        outputText?: string;
        nextCheck?: CronNextCheckProposal;
        scriptEvidence?: CronScriptEvidence;
      }
  >;
  /** Shared-conversation work settles through the session controller's ordinary turn owner. */
  runSessionEvent?: (params: {
    onReplyCommitted?: (result: CronJobExecutionResult) => void;
    occurrence: ScheduledOccurrence;
    waitForIdle?: CronIdleAdmissionWait;
    sessionPreparation?: CronSessionRunPreparation;
    deliveryContext?: DeliveryContext;
    admissionSource: NonNullable<AdmittedRunContext["admissionSource"]>;
    deliveryAttemptFence: CronCompletionDeliveryFence | null;
    onExecutionStarted?: (info?: CronAgentExecutionStarted) => void;
    onExecutionPhase?: (info: CronAgentExecutionPhaseUpdate) => void;
    onLaneWait?: import("../isolated-agent/run.types.js").CronLaneWaitCallback;
    providerRunSlot?: import("./timer-execution-timeout.js").CronProviderRunSlot;
    executionIdentity?: CronExecutionIdentityAdmission;
    job: CronStoredJob;
    text: string;
    abortSignal?: AbortSignal;
    prepare?: () => Promise<void>;
    assertCurrent: () => void;
  }) => Promise<
    CronRunOutcome &
      CronRunTelemetry &
      CronRunDeliveryResult & { nextCheck?: CronNextCheckProposal }
  >;
  runCommandJob?: (params: {
    /** Consumed by the occurrence; command runs are not agent runs and mint no context. */
    occurrence: ScheduledOccurrence;
    deliveryAttemptFence: CronCompletionDeliveryFence | null;
    job: CronStoredJob;
    abortSignal?: AbortSignal;
  }) => Promise<CronRunOutcome & CronRunDeliveryResult>;
  runScriptJob?: (params: {
    occurrence: ScheduledOccurrence;
    deliveryAttemptFence: CronCompletionDeliveryFence | null;
    job: CronStoredJob;
    streamBatch?: string;
    abortSignal?: AbortSignal;
    executionIdentity?: CronExecutionIdentityAdmission;
  }) => Promise<
    CronRunOutcome &
      CronRunDeliveryResult & {
        notify?: string;
        wake?: "now" | "next-heartbeat";
        stateChanged?: boolean;
        state?: unknown;
        nextCheck?: CronNextCheckProposal;
      }
  >;
  /** Deliver a primary cron webhook before the run outcome is finalized. */
  sendCronWebhook?: (params: {
    job: CronJob;
    event: CronEvent;
    abortSignal: AbortSignal;
    onDeliveryState: (outcome: CronWebhookDeliveryOutcome) => void;
    assertCurrent?: () => void;
  }) => Promise<CronWebhookDeliveryOutcome>;
  cleanupTimedOutAgentRun?: (params: {
    job: CronJob;
    timeoutMs: number;
    execution?: CronAgentExecutionStarted;
  }) => Promise<void>;
  onIsolatedAgentSetupTimeout?: (params: {
    job: CronJob;
    error: string;
    timeoutMs: number;
  }) => void | Promise<void>;
  sendCronFailureAlert?: (params: {
    job: CronNotificationJob;
    routing: CronNotificationRouting;
    payload: ReplyPayload;
    runAtMs?: number;
    channel: CronMessageChannel;
    target?: ResolvedFailureAlert["target"];
    directPolicy?: ResolvedFailureAlert["directPolicy"];
    to?: string;
    mode?: "announce" | "webhook";
    accountId?: string;
    threadId?: string | number;
    inheritSessionThread?: false;
    /** Persists the transport-owned terminal fact before Gateway work admission releases. */
    onDeliverySettled: (outcome: CronFailureNotificationDelivery) => Promise<void>;
  }) => Promise<void>;
  /** Uses the same resolved timeout as the owner-conversation agent turn. */
  failureRepairTimeoutMs?: number;
  /**
   * Runs one ordinary turn in the conversation that owns a failing job, resolving
   * only after settlement; its authored reply goes to the conversation's own route.
   */
  runCronFailureRepair?: (request: CronFailureRepairRequest) => Promise<void>;
  onEvent?: (evt: CronEvent, context?: CronEventContext) => void;
  onDefinitionChange?: (previous: CronJob | undefined, next: CronJob | undefined) => void;
  onProvisionedJobsReloaded?: () => Promise<void>;
};

/** The scheduler's repair request for one failure incident of an owned job. */
export type CronFailureRepairRequest = {
  jobId: string;
  repairId: string;
  timeoutMs: number;
  agentId?: string;
  sessionKey: string;
  message: string;
};

export type CronExecutionIdentityAdmission = {
  ingress: ExecutionIdentityAdmissionFacts["ingress"];
  invoker?: ExecutionIdentityAdmissionFacts["invoker"];
  onPostAdmission?: (context: AdmittedRunContext) => void | Promise<void>;
};

type CronServiceDepsInternal = Omit<CronServiceDeps, "env" | "nowMs"> & {
  storeKey: string;
  env: NodeJS.ProcessEnv;
  nowMs: () => number;
};

/** Dependencies consumed by job policy before its mutation is committed. */
export type CronJobPolicyContext = {
  deps: Pick<CronServiceDepsInternal, "cronConfig" | "nowMs" | "log" | "defaultAgentId"> &
    Partial<Pick<CronServiceDepsInternal, "resolveDefaultAgentId" | "resolveUserTimezone">>;
  /** Resolved by the host for this exact job while its recovery transaction holds the row. */
  preparedFailureAlert?: { jobId: string; value: ResolvedFailureAlert | null };
};

export type CronServiceState = {
  readAvailableMemoryBytes?: () => number | undefined;
  deps: CronServiceDepsInternal;
  store: CronStoreFile | null;
  /** Revisions of the last published definitions, replaced with each committed snapshot. */
  jobConfigRevisions: ReadonlyMap<string, CronJobConfigRevisionResult>;
  /** Detached rows and their content digests survive unchanged store publications. */
  listSnapshotRows?: ReturnType<typeof resolveCronListSnapshotRows>;
  /** Worker publications replace the source rows or advance the store revision. */
  readSnapshot?: {
    storeRevision: number;
    source: CronJob[] | undefined;
    rows?: CronServiceState["listSnapshotRows"];
    status: CronStatusSummary;
    lists: {
      filteredJobs: CronJob[];
      sortBy: CronJobsSortBy;
      sortDir: CronSortDir;
      /** Frozen rows captured with this exact list revision. */
      jobs: CronJob[];
      snapshotRevision: string;
    }[];
    searchText: WeakMap<CronJob, string>;
  };
  /** Last known durable wake for each persisted job. Map presence distinguishes
   * a durably unscheduled job from one that is not part of durable topology. */
  durableNextRunAtMsByJobId: Map<string, number | undefined>;
  schedulerScope: GatewaySchedulerScope;
  /** Retains stopped generations while an immediate restart admits new work. */
  schedulerDrain: Promise<void>;
  stopped: boolean;
  /** A reload's replacement owns scheduling; runs already executing here still publish results. */
  handedOver?: boolean;
  /** Rotates synchronously on stop so an immediate restart cannot revive old work. */
  lifecycleGeneration: number;
  schedulingPaused: boolean;
  schedulerStarted: boolean;
  /**
   * Creation time of this cron service until its first stop; earlier missed slots are
   * downtime catch-up. Cleared on stop so an in-process restart keeps startup deferral.
   */
  liveSinceMs: number | undefined;
  activeManualRunJobIds: Set<string>;
  /** Accepted manual runs until their terminal history row is written, keyed by runId. */
  queuedManualRuns: Map<string, Promise<unknown>>;
  manualRunDeliveryWaits: Map<
    string,
    import("../../shared/deferred.js").Deferred<
      import("../../infra/outbound/source-delivery-plan.types.js").SourceDeliveryTarget
    >
  >;
  manualSetupTimeoutNotified: boolean;
  /** Serializes mutating service operations so store writes and timers stay ordered. */
  op: Promise<unknown>;
  warnedDisabled: boolean;
  /**
   * Persisted job rows with non-canonical storage shape are skipped in memory
   * until the runtime can quarantine and sanitize the active store.
   */
  warnedInvalidPersistedJobKeys: Set<string>;
  pendingQuarantineConfigJobs: QuarantinedCronConfigJob[];
  lastQuarantineFailureWarnKey: string | null;
  storeLoadedAtMs: number | null;
};

export const CRON_HOST_EXECUTION_DISABLED_MESSAGE =
  "Automation jobs that execute on the Gateway host are disabled by OPENCLAW_DISABLE_CRON_HOST_EXECUTION; contact the Gateway deployment administrator to enable them.";

/** Triggers and process-backed schedules can start host work independently of the job payload. */
export function describeCronHostExecutionRestriction(
  job: CronStoredJob,
  hostExecutionDisabled: boolean | undefined,
): string | undefined {
  if (
    hostExecutionDisabled &&
    (job.payload.kind === "command" ||
      job.payload.kind === "script" ||
      job.schedule.kind === "on-exit" ||
      (job.schedule.kind === "stream" && !job.streamSandbox) ||
      job.trigger)
  ) {
    return CRON_HOST_EXECUTION_DISABLED_MESSAGE;
  }
  return undefined;
}

export function assertCronHostExecutionAllowed(state: CronServiceState, job: CronStoredJob): void {
  const reason = describeCronHostExecutionRestriction(job, state.deps.hostExecutionDisabled);
  if (reason) {
    throw new TypeError(reason);
  }
}

export function createCronServiceState(deps: CronServiceDeps): CronServiceState {
  // The public CronService constructor shipped before roster-aware callers.
  // Preserve its implicit owner unless a static or dynamic configured default exists.
  const defaultAgentId =
    deps.defaultAgentId ?? (deps.resolveDefaultAgentId ? undefined : LEGACY_IMPLICIT_AGENT_ID);
  const nowMs = deps.nowMs ?? (() => deps.scheduler.now());
  return {
    deps: {
      ...deps,
      env: deps.env ?? process.env,
      storeKey: cronStoreKey(deps.storePath),
      defaultAgentId,
      nowMs,
    },
    store: null,
    jobConfigRevisions: new Map(),
    durableNextRunAtMsByJobId: new Map<string, number | undefined>(),
    schedulerScope: deps.scheduler.scope(),
    schedulerDrain: Promise.resolve(),
    stopped: false,
    lifecycleGeneration: 0,
    schedulingPaused: false,
    schedulerStarted: false,
    liveSinceMs: nowMs(),
    activeManualRunJobIds: new Set<string>(),
    queuedManualRuns: new Map<string, Promise<unknown>>(),
    manualRunDeliveryWaits: new Map(),
    manualSetupTimeoutNotified: false,
    op: Promise.resolve(),
    warnedDisabled: false,
    warnedInvalidPersistedJobKeys: new Set<string>(),
    pendingQuarantineConfigJobs: [],
    lastQuarantineFailureWarnKey: null,
    storeLoadedAtMs: null,
  };
}

const preparedStoreSelections = new WeakMap<
  CronServiceState,
  {
    admission: ReturnType<typeof captureOpenClawStateWorkerContext>["admission"];
    promise: Promise<void>;
    ready: boolean;
  }
>();

/** Resolve once per admission; warm callers enter their operation queue without yielding. */
export function prepareCronServiceStore(state: CronServiceState): Promise<void> | undefined {
  const { admission } = captureOpenClawStateReadContext();
  const previous = preparedStoreSelections.get(state);
  if (previous?.admission === admission) {
    return previous.ready ? undefined : previous.promise;
  }
  const context = captureOpenClawStateWorkerContext();
  if (previous) {
    state.store = null;
    state.jobConfigRevisions = new Map();
    state.readSnapshot = undefined;
    state.listSnapshotRows = undefined;
  }
  const promise = (async () => {
    const env = state.deps.env;
    if (cronStoreKey(state.deps.storePath) === resolveDefaultCronStorePath(env)) {
      await runOpenClawStateWorkerOperation(context, async () => {});
    }
    state.deps.storeKey = await resolveCronStoreKeyAsync(state.deps.storePath, env, context);
  })();
  const selection = { admission: context.admission, promise, ready: false };
  preparedStoreSelections.set(state, selection);
  void promise.then(
    () => {
      selection.ready = true;
    },
    () => {
      if (preparedStoreSelections.get(state)?.promise === promise) {
        preparedStoreSelections.delete(state);
      }
    },
  );
  return promise;
}

/** Cleanup cannot undo a committed disable or removal. */
export async function discardCommittedJobNotices(state: CronServiceState, jobId: string) {
  try {
    await state.deps.discardDeferredSessionEvents?.(jobId);
  } catch (error) {
    state.deps.log.warn(
      { jobId, error: String(error) },
      "cron: saved deferred notices were not removed",
    );
  }
}

/** Dispatches a cron event without letting subscriber errors escape scheduler work. */
export function emit(state: CronServiceState, evt: CronEvent, context?: CronEventContext) {
  if (evt.action === "removed") {
    void discardCommittedJobNotices(state, evt.jobId);
  }
  try {
    const publicEvent = evt.job ? { ...evt, job: toPublicCronJob(evt.job) } : evt;
    if (context) {
      state.deps.onEvent?.(publicEvent, context);
    } else {
      state.deps.onEvent?.(publicEvent);
    }
  } catch {
    /* ignore */
  }
}

/** Publish committed membership/configuration changes independently of runtime events. */
export function emitCronDefinitionChanges(
  state: CronServiceState,
  previousJobs: readonly CronJob[] | undefined,
  nextJobs: readonly CronJob[],
  configRevisions: ReadonlyMap<string, CronJobConfigRevisionResult>,
) {
  const previousRevisions = state.jobConfigRevisions;
  state.jobConfigRevisions = configRevisions;
  if (!previousJobs || !state.deps.onDefinitionChange) {
    return;
  }
  let historyChanged = false;
  const previousById = new Map(previousJobs.map((job) => [job.id, job]));
  const publish = (previous: CronJob | undefined, next: CronJob | undefined) => {
    try {
      state.deps.onDefinitionChange?.(previous, next);
    } catch {
      /* Observers cannot undo committed jobs. */
    }
  };
  for (const next of nextJobs) {
    const previous = previousById.get(next.id);
    previousById.delete(next.id);
    if (previous === next) {
      continue;
    }
    if (previous) {
      const previousRevision = previousRevisions.get(next.id);
      const nextRevision = configRevisions.get(next.id);
      if (previousRevision instanceof Error) {
        throw previousRevision;
      }
      if (nextRevision instanceof Error) {
        throw nextRevision;
      }
      if (previousRevision === nextRevision) {
        historyChanged ||= previous.state.oneShotEnded !== next.state.oneShotEnded;
        continue;
      }
    }
    publish(previous, next);
  }
  for (const previous of previousById.values()) {
    publish(previous, undefined);
  }
  // Recovery changes list membership without changing any definition. Refresh the inventory once.
  if (historyChanged) {
    publish(undefined, undefined);
  }
}

/** Direct-run mode: respect due time, force execution, or run immediately while enabled. */
export type CronRunMode = "due" | "force" | "if-enabled";

export function isImmediateCronRunMode(mode: CronRunMode | undefined): boolean {
  return mode === "force" || mode === "if-enabled";
}

/** Main-session wake strategy used after enqueuing cron text. */
export type CronWakeMode = "now" | "next-heartbeat";

export type CronStatusSummary = {
  enabled: boolean;
  triggersEnabled: boolean;
  /** @deprecated Alias for `sqlitePath`. */
  storePath: string;
  storage: "sqlite";
  /** Resolved path to the shared state SQLite database. */
  sqlitePath: string;
  jobs: number;
  nextWakeAtMs: number | null;
  /** Account-scoped jobs that cannot resolve a creator channel and fail closed until reauthorized. */
  reauthorizationRequired: number;
};

export type CronRunResult =
  | { ok: true; ran: true }
  | { ok: true; enqueued: true; runId: string }
  | { ok: true; ran: false; reason: "disabled" }
  | { ok: true; ran: false; reason: "not-due" }
  | { ok: true; ran: false; reason: "already-running" }
  | { ok: true; ran: false; reason: "invalid-spec" }
  | { ok: true; ran: false; reason: "stopped" }
  | { ok: true; ran: false; reason: "ownerless" }
  | { ok: false };

/** Remove result, including deferred base-session cleanup after durable deletion. */
export type CronRemoveResult =
  | {
      ok: true;
      removed: boolean;
      activeRunCancellationRequested?: true;
      sessionCleanup?: "pending";
    }
  | { ok: false; removed: false };

type CronDeclarativeAddResult = CronStoredJob & {
  created: boolean;
  updated?: boolean;
  job: CronStoredJob;
};
export type CronAddResult = CronStoredJob | CronDeclarativeAddResult;
export type CronUpdateResult = CronJob;

export type CronListResult = CronJob[];
export type CronAddInput = CronJobCreate;
export type CronUpdateInput = CronJobPatch;
/** Authenticated caller provenance used only when a tool policy is explicitly adopted. */
export type CronUpdateOptions = Pick<
  CronAddOptions,
  | "operatorSource"
  | "operatorSourceExecutionRevision"
  | "sourceConversation"
  | "toolsAllowProvenance"
  | "toolsAllowExecTarget"
  | "commitGuard"
  | "captureRuntimeAuthority"
  | "inferenceBinding"
  | "execPolicy"
  | "streamExecApproval"
  | "streamSandbox"
  | "streamOperatorSource"
  | "sessionEntryCurrent"
> & {
  /** Offer a handoff without changing the job executing on its current owner’s account. */
  offerOwnerProfileId?: string | null;
  expectedOfferedOwner?: string;
  /** A creator edited work now owned by another human; do not execute it on their behalf. */
  requireOwnerReauthorization?: true;
  /** The operator source was captured by this request, not kept or retained from the job. */
  operatorSourceCaptured?: true;
  /** Narrow a personally managed operator or unbound job to the editing conversation’s cap. */
  adoptPersonalOwner?: CronStoredJob["owner"];
  /** The watcher observed its command exit while the Gateway was draining. */
  watchedCommandExited?: true;
  /** Parent incarnation recorded by `automations bind`; only fills an absent link. */
  bindSourceConversation?: NonNullable<CronStoredJob["sourceConversation"]>;
  /** Null forbids policy adoption; undefined retains in-process operator defaults. */
  scheduledToolPolicy?: CronScheduledToolPolicy | null;
};

export type CronCommitGuardOptions = {
  /** Synchronous Gateway-owned liveness check repeated at mutation admission and commit. */
  commitGuard?: () => void;
};
export type CronRemoveOptions = CronCommitGuardOptions & {
  systemOwned?: boolean;
  /** The reviewed definition must still match at the store lock and durable commit. */
  expectedConfigRevision?: string;
};
/** Cron-store-locked guard evaluated against the current job before an update applies. */
export type CronUpdatePrecondition = (job: CronJob, nowMs: number) => void | Promise<void>;
