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
import type { CronDeliveryChannelRead } from "../delivery-target-validation.js";
import type { resolveCronListSnapshotRows } from "../list-snapshot-revision.js";
import type { PluginCommandScheduleHost } from "../plugin-command-schedule.types.js";
import { toPublicCronJob } from "../public-job.js";
import type { ScheduledOccurrence } from "../scheduled-occurrence.js";
import type { CronScheduledToolPolicy } from "../scheduled-tool-policy.js";
import type { CronJobScratchState } from "../scratch-contract.js";
import { cronStoreKey } from "../store/key.js";
import { resolveCronStoreKeyAsync, resolveDefaultCronStorePath } from "../store/paths.js";
import type { CronCreatorChannelCheck } from "../tools-allow.js";
import type { QuarantinedCronConfigJob } from "../types-shared.js";
import type {
  CronDeliveryTraceMessageTarget,
  CronWebhookDeliveryOutcome,
  CronTriggerEvaluationResult,
  CronAgentExecutionPhaseUpdate,
  CronAgentExecutionStarted,
  CronFailureNotificationDelivery,
  CronFailureNotificationDetail,
  CronEvent,
  CronJob,
  CronNextCheckProposal,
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
  CronSessionNotice,
  FailureAlertTargetMatches,
  ResolvedFailureAlert,
} from "./notification-intents.js";

export type { CronAddOptions } from "./job-options.types.js";

type CronEventContext = {
  runNotStarted?: boolean;
  jobDeleted?: true;
  onRenewalNoticeMissed?: () => Promise<void>;
  admissionDeferredReason?: "busy" | "active-hours";
  quietTrigger?: boolean;
  failureNotificationDetail?: CronFailureNotificationDetail;
  completionNotification?: {
    hasFinalOutput?: boolean;
    finalMessageToolSentTo?: readonly CronDeliveryTraceMessageTarget[];
    finalDeliveredRoutes?: readonly CronDeliveryTraceMessageTarget[];
  };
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

export type DeferredCronNotifications = CronNotificationIntent[];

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

export type DeferredNoticePickup =
  | number
  | {
      toMs: number;
      edit?: { previousJob: CronStoredJob; nowMs: number };
      hookTo: number | undefined;
    };

export type CronServiceDeps = {
  env?: NodeJS.ProcessEnv;
  nowMs?: () => number;
  scheduler: GatewayScheduler;
  log: Logger;
  storePath: string;
  cronEnabled: boolean;
  cronConfig?: CronConfig;
  hostExecutionDisabled?: boolean;
  resolveUserTimezone?: () => string | undefined;
  isExecutionIdle?: (
    job: CronJob,
    ownSessionKey?: string,
    ownReplyOperation?: ReplyOperationObservation,
  ) => boolean;
  resolvePluginCommandScheduleHosts?: () => PluginCommandScheduleHost[];
  listConfiguredChannels?: () => readonly string[] | Promise<readonly string[]>;
  resolveReportDestination?: (
    job: CronStoredJob,
    plan: import("../delivery-target-validation.js").CronReportSnapshotPlan,
  ) => Promise<import("../delivery-target-validation.js").CronReportDestination | null>;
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
  defaultAgentId?: string;
  resolveDefaultAgentId?: () => string | undefined;
  resolveSessionStoreAgentIds?: () => string[] | Promise<string[]>;
  isAgentAvailable?: CronAgentAvailability;
  resolveSessionStorePath?: (agentId?: string) => string;
  sessionStorePath?: string;
  missedJobStaggerMs?: number;
  maxMissedJobsPerRestart?: number;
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
  resolveOriginDeliveryContext?: (params: {
    sessionKey?: string;
    agentId?: string;
  }) => DeliveryContext | undefined | Promise<DeliveryContext | undefined>;
  resumeOpenClawIdSuspension?: () => Promise<void>;
  retiringOpenClawIdLineage?: () =>
    | import("./openclaw-id-impact.js").OpenClawIdScheduleLineage
    | undefined;
  runSchedulerOwned?: <T>(run: () => Promise<T>) => Promise<T>;
  enqueueSessionEvent?: (
    text: string,
    opts?: CronSessionNotice & {
      agentId?: string;
      sessionKey?: string;
      contextKey?: string;
      deliver?: false;
      requireExactSessionKey?: true;
      deliveryContext?: DeliveryContext;
      expectedTarget?: SessionEventTarget;
      createIfMissing?: true;
      assertAcceptanceCurrent?: () => void;
      jobId?: string;
      replyExpectation?: "allow-silence";
    },
  ) => void | Promise<{ ok: true } | { ok: false; error: string; deliveryUnknown?: true }>;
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
  restoreDeferredSessionEvents?: (
    job: CronStoredJob,
    onOverflow?: () => void,
    resolvePickup?: (notBeforeRunAtMs: number, noticeId: string) => number | undefined,
  ) => Promise<(() => Promise<void>) | undefined>;
  deferredNoticeWarning?: (
    previous: CronStoredJob,
    job: CronStoredJob,
  ) => Promise<string | undefined>;
  releaseDeferredSessionEvents?: () => Promise<void>;
  rescheduleDeferredSessionEvents?: (
    jobId: string,
    from: number | ReadonlySet<string> | undefined,
    to: DeferredNoticePickup,
    overflowForJobCreatedAtMs?: number,
  ) => Promise<void>;
  planDeferredSessionEventEdit?: (
    job: CronStoredJob,
  ) => Promise<{ overflow: ReadonlySet<string>; discardOnEdit: string[] }>;
  discardDeferredSessionEvents?: (jobId: string, scope?: "live") => Promise<void>;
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
    onSessionAbort?: (reason: Error) => void;
    onExecutionStarted?: (info?: CronAgentExecutionStarted) => void;
    onExecutionPhase?: (info: CronAgentExecutionPhaseUpdate) => void;
    onPotentialSideEffects?: () => void;
    onLaneWait?: (info?: { waiting?: boolean }) => void;
    providerRunSlot?: import("./timer-execution-timeout.js").CronProviderRunSlot;
    executionIdentity?: CronExecutionIdentityAdmission;
  }) => Promise<
    CronRunOutcome &
      CronRunTelemetry &
      CronRunDeliveryResult & {
        outputText?: string;
        nextCheck?: CronNextCheckProposal;
      }
  >;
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
    onPotentialSideEffects?: () => void;
    onLaneWait?: (info?: { waiting?: boolean }) => void;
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
    displayOnly?: true;
    beforeOwnerPost?: () => Promise<boolean>;
    routing: CronNotificationRouting;
    payload: ReplyPayload;
    runAtMs?: number;
    channel: CronMessageChannel;
    target?: ResolvedFailureAlert["target"];
    listedOwnerOnly?: ResolvedFailureAlert["listedOwnerOnly"];
    directPolicy?: ResolvedFailureAlert["directPolicy"];
    to?: string;
    mode?: "announce" | "webhook";
    accountId?: string;
    threadId?: string | number;
    inheritSessionThread?: false;
    onDeliverySettled: (outcome: CronFailureNotificationDelivery) => Promise<void>;
  }) => Promise<void>;
  failureRepairTimeoutMs?: number;
  runCronFailureRepair?: (request: CronFailureRepairRequest) => Promise<void>;
  onEvent?: (evt: CronEvent, context?: CronEventContext) => void;
  stopSuspendedWatcher?: (job: CronStoredJob) => Promise<void>;
  onDefinitionChange?: (previous: CronJob | undefined, next: CronJob | undefined) => void;
  onProvisionedJobsReloaded?: () => Promise<void>;
};

export type CronFailureRepairRequest = {
  jobId: string;
  repairId: string;
  onAccepted?: () => void;
  onOwnerTold?: () => void;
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

export type CronJobPolicyContext = {
  deps: Pick<CronServiceDepsInternal, "cronConfig" | "nowMs" | "log" | "defaultAgentId"> &
    Partial<Pick<CronServiceDepsInternal, "resolveDefaultAgentId" | "resolveUserTimezone">>;
  preparedFailureAlert?: { jobId: string; value: ResolvedFailureAlert | null };
  failureAlertTargetMatches?: FailureAlertTargetMatches;
};

export type CronServiceState = {
  readAvailableMemoryBytes?: () => number | undefined;
  deps: CronServiceDepsInternal;
  store: CronStoreFile | null;
  jobConfigRevisions: ReadonlyMap<string, CronJobConfigRevisionResult>;
  listSnapshotRows?: ReturnType<typeof resolveCronListSnapshotRows>;
  readSnapshot?: {
    storeRevision: number;
    source: CronJob[] | undefined;
    rows?: CronServiceState["listSnapshotRows"];
    status: CronStatusSummary;
    channelChecks: ReadonlyMap<string, CronCreatorChannelCheck>;
    lists: {
      filteredJobs: CronJob[];
      channelChecks: ReadonlyMap<string, CronCreatorChannelCheck>;
      sortBy: CronJobsSortBy;
      sortDir: CronSortDir;
      jobs: CronJob[];
      snapshotRevision: string;
    }[];
    searchText: WeakMap<CronJob, string>;
  };
  durableNextRunAtMsByJobId: Map<string, number | undefined>;
  schedulerScope: GatewaySchedulerScope;
  schedulerDrain: Promise<void>;
  stopped: boolean;
  handedOver?: boolean;
  lifecycleGeneration: number;
  schedulingPaused: boolean;
  schedulerStarted: boolean;
  liveSinceMs: number | undefined;
  activeManualRunJobIds: Set<string>;
  queuedManualRuns: Map<string, Promise<unknown>>;
  manualSetupTimeoutNotified: boolean;
  op: Promise<unknown>;
  warnedDisabled: boolean;
  warnedInvalidPersistedJobKeys: Set<string>;
  pendingQuarantineConfigJobs: QuarantinedCronConfigJob[];
  lastQuarantineFailureWarnKey: string | null;
  storeLoadedAtMs: number | null;
};

export const CRON_HOST_EXECUTION_DISABLED_MESSAGE =
  "Automation jobs that execute on the Gateway host are disabled by OPENCLAW_DISABLE_CRON_HOST_EXECUTION; contact the Gateway deployment administrator to enable them.";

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

export async function discardCommittedJobNotices(
  state: CronServiceState,
  jobId: string,
  scope?: "live",
) {
  try {
    await state.deps.discardDeferredSessionEvents?.(jobId, scope);
  } catch (error) {
    state.deps.log.warn(
      { jobId, error: String(error) },
      "cron: saved deferred notices were not removed",
    );
  }
}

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
  } catch {}
}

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
  let inventoryChanged = false;
  const previousById = new Map(previousJobs.map((job) => [job.id, job]));
  const publish = (previous: CronJob | undefined, next: CronJob | undefined) => {
    try {
      state.deps.onDefinitionChange?.(previous, next);
    } catch {}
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
        inventoryChanged ||=
          previous.state.retiredAtMs !== next.state.retiredAtMs ||
          previous.state.oneShotEnded !== next.state.oneShotEnded ||
          Boolean(previous.state.lastRunStatus && !next.state.lastRunStatus) ||
          previous.pendingOwnerProfileId !== next.pendingOwnerProfileId ||
          previous.state.review?.reviewedAtMs !== next.state.review?.reviewedAtMs ||
          Boolean(previous.state.review?.offer) !== Boolean(next.state.review?.offer);
        continue;
      }
    }
    publish(previous, next);
  }
  for (const previous of previousById.values()) {
    publish(previous, undefined);
  }
  if (inventoryChanged) {
    publish(undefined, undefined);
  }
}

export type CronRunMode = "due" | "force" | "if-enabled";

export function isImmediateCronRunMode(mode: CronRunMode | undefined): boolean {
  return mode === "force" || mode === "if-enabled";
}

export type CronWakeMode = "now" | "next-heartbeat";

export type CronStatusSummary = {
  enabled: boolean;
  triggersEnabled: boolean;
  /** @deprecated Alias for `sqlitePath`. */
  storePath: string;
  storage: "sqlite";
  sqlitePath: string;
  jobs: number;
  nextWakeAtMs: number | null;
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
export type CronUpdateResult = CronJob & { warning?: string };

export type CronListResult = CronJob[];
export type CronAddInput = CronJobCreate;
export type CronUpdateInput = CronJobPatch;
export type CronUpdateOptions = Pick<
  CronAddOptions,
  | "saver"
  | "sourceConversation"
  | "toolsAllowProvenance"
  | "toolsAllowExecTarget"
  | "commitGuard"
  | "captureRuntimeAuthority"
  | "inferenceBinding"
  | "execPolicy"
  | "streamExecApproval"
  | "streamSandbox"
  | "sessionEntryCurrent"
> & {
  expectedOfferedOwner?: string;
  reauthorizeOpenClawId?: true;
  editorProfileId?: string;
  adoptPersonalOwner?: CronStoredJob["owner"];
  watchedCommandExited?: true;
  retireTemporary?: true;
  bindSourceConversation?: NonNullable<CronStoredJob["sourceConversation"]>;
  scheduledToolPolicy?: CronScheduledToolPolicy | null;
};

export type CronCommitGuardOptions = {
  commitGuard?: () => void;
};
export type CronRemoveOptions = CronCommitGuardOptions & {
  systemOwned?: boolean;
  expectedConfigRevision?: string;
};
export type CronPreparedDelivery = {
  failureDeliveryIntent?: string;
  lastChannel?: string;
  failureDestination?: NonNullable<CronStoredJob["delivery"]>["failureDestination"];
};

export type CronDeliveryReader = (
  onChannelResolved?: (read: CronDeliveryChannelRead) => void,
) => Promise<string | undefined | CronPreparedDelivery>;

export type CronUpdatePrecondition = (
  job: CronJob,
  nowMs: number,
) => void | Promise<void> | { readDelivery: CronDeliveryReader };
