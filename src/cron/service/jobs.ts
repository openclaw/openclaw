/** Cron job scheduling, validation, creation, and patch helpers. */
import crypto from "node:crypto";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import type { SessionCreatedActor } from "../../config/sessions/session-entry-provenance.js";
import type { CronConfig } from "../../config/types.cron.js";
import { normalizeOptionalAccountId } from "../../routing/account-id.js";
import type { DeliveryContext } from "../../utils/delivery-context.types.js";
import { resolveCronDeliveryDefaultsScope, resolveCronDeliveryMode } from "../delivery-defaults.js";
import { resolveScheduledPrincipal } from "../execution-context.js";
import { assertCronJobStateTimestamps } from "../persisted-shape.js";
import type { CronScheduledToolPolicy } from "../scheduled-tool-policy.js";
import { buildCronScriptSwitchPayload, normalizeCronScriptPayload } from "../script-payload.js";
import { createCronSourceIdentity } from "../source-schedule.js";
import { normalizeCronStaggerMs, resolveDefaultCronStaggerMs } from "../stagger.js";
import {
  assertCanonicalCronDeliveryMode,
  hasCanonicalCronDeliveryMode,
} from "../store/delivery-codec.js";
import { applyDefaultCronToolsAllow, cronJobUsesToolRuntime } from "../tools-allow.js";
import type {
  CronJobCreate,
  CronJobPatch,
  CronJobState,
  CronSchedule,
  CronStoredJob,
  CronToolsAllowExecTarget,
  CronToolsAllowProvenance,
} from "../types.js";
import {
  canKeepRecipientThread,
  mergeCronDelivery,
  mergeCronFailureAlert,
} from "./delivery-merge.js";
import { resolveFailureAlert } from "./failure-alerts.js";
import { resolveInitialCronDelivery } from "./initial-delivery.js";
import { normalizeDeclarativeLabel } from "./jobs-declarative.js";
import { cloneCronJobForMutation } from "./jobs-mutation.js";
import {
  computeJobNextRunAtMs,
  normalizeStreamScheduleBounds,
  resolveFirstTriggerCheckAtMs,
  resolveEveryAnchorMs,
} from "./jobs-scheduling.js";
import { reconcileToolsAllowAuthority } from "./jobs-tool-policy.js";
import {
  assertAnnounceDeliveryChannelSupport,
  assertTimeScheduleSatisfiable,
  assertDeliverySupport,
  assertExecutionPolicy,
  assertFailureDestinationSupport,
  assertPacingSupport,
  assertScriptPayloadSupport,
  assertExternalSourceScheduleSupport,
  assertSupportedJobSpec,
  assertTriggerSupport,
} from "./jobs-validation.js";
import { normalizeOptionalAgentId, normalizeRequiredName } from "./normalize.js";
import { mergeCronPayload } from "./payload-merge.js";
import { describeCronHostExecutionRestriction } from "./state.js";

type DeliveryValidationOptions = { configuredChannels?: readonly string[] };

function resetJobFailureState(job: CronStoredJob): void {
  delete job.state.autoDisabled;
  job.state.consecutiveErrors = 0;
  job.state.scheduleErrorCount = 0;
  if (job.schedule.kind === "stream") {
    job.state.streamRestartExhausted = undefined;
    job.state.streamConsecutiveFailures = 0;
    job.state.streamError = undefined;
  }
}

type ScheduleNormalizationContext =
  | { kind: "create"; nowMs: number }
  | { kind: "patch"; previous: CronSchedule }
  | { kind: "declarative"; previous: CronSchedule; nowMs: number; fallbackAnchorMs: number };

function normalizeJobSchedule(
  schedule: CronSchedule,
  context: ScheduleNormalizationContext,
): CronSchedule {
  if (schedule.kind === "every") {
    if (context.kind === "patch") {
      return schedule;
    }
    if (context.kind === "create") {
      return {
        ...schedule,
        anchorMs: resolveEveryAnchorMs({ schedule, fallbackAnchorMs: context.nowMs }),
      };
    }
    if (schedule.anchorMs !== undefined) {
      return schedule;
    }
    const anchorMs =
      context.previous.kind === "every" && context.previous.everyMs === schedule.everyMs
        ? resolveEveryAnchorMs({
            schedule: context.previous,
            fallbackAnchorMs: context.fallbackAnchorMs,
          })
        : context.nowMs;
    return {
      ...schedule,
      anchorMs,
    };
  }
  if (schedule.kind === "cron") {
    const explicitStaggerMs = normalizeCronStaggerMs(schedule.staggerMs);
    if (explicitStaggerMs !== undefined) {
      return { ...schedule, staggerMs: explicitStaggerMs };
    }
    if (
      context.kind !== "create" &&
      context.previous.kind === "cron" &&
      context.previous.expr === schedule.expr
    ) {
      return { ...schedule, staggerMs: context.previous.staggerMs };
    }
    const defaultStaggerMs = resolveDefaultCronStaggerMs(schedule.expr);
    if (defaultStaggerMs !== undefined) {
      return { ...schedule, staggerMs: defaultStaggerMs };
    }
    return context.kind === "declarative" ? { ...schedule } : schedule;
  }
  const input = context.kind === "declarative" ? structuredClone(schedule) : schedule;
  return normalizeStreamScheduleBounds(input);
}

type JobValidationContext = {
  cronConfig?: CronConfig;
  defaultAgentId?: string;
} & (
  | { kind: "create"; nowMs: number; createdActor?: SessionCreatedActor }
  | { kind: "patch"; patch: CronJobPatch; nowMs?: number }
  | { kind: "declarative"; input: CronJobCreate; nowMs: number }
);

function validateFullJob(
  job: CronStoredJob,
  context: JobValidationContext,
  configuredChannels?: readonly string[],
) {
  const cronConfig = context.cronConfig;
  const triggerTouched =
    context.kind === "create"
      ? job.trigger !== undefined
      : context.kind === "patch"
        ? context.patch.trigger != null
        : context.input.trigger !== undefined;
  const scriptTouched =
    context.kind === "create"
      ? job.payload.kind === "script"
      : context.kind === "patch"
        ? context.patch.payload?.kind === "script"
        : context.input.payload.kind === "script";
  const sourceTouched =
    context.kind !== "patch" ||
    context.patch.enabled === true ||
    context.patch.schedule?.kind === "stream" ||
    context.patch.schedule?.kind === "event";
  const validateCapabilities = () => {
    assertTriggerSupport(job, {
      cronConfig,
      validateAuthoredTrigger: triggerTouched,
      lint: context.kind !== "declarative",
    });
    assertScriptPayloadSupport(job, {
      cronConfig,
      requireEnabled: scriptTouched,
      lint: context.kind !== "declarative",
      ...(context.kind === "patch" ? { validateSyntax: context.patch.payload !== undefined } : {}),
    });
    assertExternalSourceScheduleSupport(job, { cronConfig, requireEnabled: sourceTouched });
  };
  if (context.kind === "declarative") {
    validateCapabilities();
  }
  assertSupportedJobSpec(job);
  assertPacingSupport(job);
  assertExecutionPolicy(job);
  if (context.kind !== "declarative") {
    validateCapabilities();
  }
  assertDeliverySupport(job);
  assertAnnounceDeliveryChannelSupport(
    job,
    configuredChannels,
    context.kind === "patch" ? context.patch : undefined,
    resolveCronDeliveryDefaultsScope(
      cronConfig,
      context.kind === "create" && context.createdActor && !job.createdActor
        ? { ...job, createdActor: context.createdActor }
        : job,
      context.defaultAgentId,
    ),
  );
  assertFailureDestinationSupport(job);
  const scheduleTouched =
    context.kind !== "patch" ||
    context.patch.schedule !== undefined ||
    context.patch.enabled === true;
  if (context.nowMs !== undefined && scheduleTouched) {
    assertTimeScheduleSatisfiable(job, context.nowMs);
  }
}
/** Creates a normalized cron job row from public add input and computes its initial schedule. */
export function createJob(
  state: { deps: { nowMs: () => number; cronConfig?: CronConfig; defaultAgentId?: string } },
  input: CronJobCreate,
  opts?: DeliveryValidationOptions & {
    createdAtMs?: number;
    userTimezone?: string;
    createdActor?: SessionCreatedActor;
    scheduledToolPolicy?: CronScheduledToolPolicy;
    toolsAllowProvenance?: CronToolsAllowProvenance;
    toolsAllowExecTarget?: CronToolsAllowExecTarget;
  },
): CronStoredJob {
  const now = state.deps.nowMs();
  const id = normalizeOptionalString(input.id) ?? crypto.randomUUID();
  const schedule = normalizeJobSchedule(input.schedule, { kind: "create", nowMs: now });
  const deleteAfterRun =
    typeof input.deleteAfterRun === "boolean"
      ? input.deleteAfterRun
      : schedule.kind === "at"
        ? true
        : undefined;
  const enabled = typeof input.enabled === "boolean" ? input.enabled : true;
  if (input.activationPending && (input.payload.kind !== "script" || enabled || input.owner)) {
    throw new TypeError(
      "Save a script copy as a new, disabled automation without an owner account.",
    );
  }
  const declarationKey = normalizeDeclarativeLabel(input.declarationKey, "declarationKey");
  const displayName = normalizeDeclarativeLabel(input.displayName, "displayName");
  const ownerAgentId = normalizeOptionalAgentId(input.owner?.agentId);
  const ownerSessionKey = normalizeOptionalString(input.owner?.sessionKey);
  const ownerAccountId = normalizeOptionalAccountId(input.owner?.accountId);
  const initialState = { ...input.state } as Partial<CronJobState>;
  // Schedule activation is stamped only by committed scheduling mutations.
  // Accepting caller state here would let imports spoof restart catch-up ownership.
  delete initialState.scheduleActivatedAtMs;
  delete initialState.oneShotEnded;
  delete initialState.runningScheduleChangeId;
  delete initialState.autoDisabled;
  delete initialState.admissionDeferred;
  delete initialState.lastMeaningfulResult;
  delete initialState.scriptOffer;
  delete initialState.sourceIdentity;
  delete initialState.streamSourceIdentity;
  assertCronJobStateTimestamps(initialState);
  const job: CronStoredJob = {
    id,
    ...(input.activationPending ? { requiresOperatorSource: true } : {}),
    ...(declarationKey ? { declarationKey } : {}),
    ...(displayName ? { displayName } : {}),
    ...(ownerAgentId || ownerSessionKey || ownerAccountId
      ? {
          owner: {
            ...(ownerAgentId ? { agentId: ownerAgentId } : {}),
            ...(ownerSessionKey ? { sessionKey: ownerSessionKey } : {}),
            ...(ownerAccountId ? { accountId: ownerAccountId } : {}),
          },
        }
      : {}),
    agentId: normalizeOptionalAgentId(input.agentId),
    sessionKey: normalizeOptionalString((input as { sessionKey?: unknown }).sessionKey),
    name: normalizeRequiredName(input.name),
    description: normalizeOptionalString(input.description),
    enabled,
    deleteAfterRun,
    createdAtMs: opts?.createdAtMs ?? now,
    updatedAtMs: now,
    schedule,
    ...(input.pacing !== undefined ? { pacing: structuredClone(input.pacing) } : {}),
    ...(input.activeHours !== undefined ? { activeHours: structuredClone(input.activeHours) } : {}),
    ...(input.idleOnly !== undefined ? { idleOnly: input.idleOnly } : {}),
    ...(input.cyberAccessProgram !== undefined
      ? { cyberAccessProgram: input.cyberAccessProgram }
      : {}),
    sessionTarget: input.sessionTarget,
    ...(input.sessionTarget === "main" && input.payload.kind === "systemEvent"
      ? { systemEventAccount: "session" as const }
      : {}),
    wakeMode: input.wakeMode,
    payload:
      input.payload.kind === "script"
        ? normalizeCronScriptPayload(structuredClone(input.payload))
        : structuredClone(input.payload),
    delivery: resolveInitialCronDelivery(input),
    failureAlert: input.failureAlert,
    ...(input.trigger ? { trigger: structuredClone(input.trigger) } : {}),
    state: {
      ...initialState,
      ...(schedule.kind === "stream"
        ? { streamSourceIdentity: createCronSourceIdentity() }
        : schedule.kind === "event"
          ? { sourceIdentity: createCronSourceIdentity() }
          : {}),
    },
  };
  // New trusted jobs are explicit by construction. Agent-runtime callers are
  // required to arrive with a creator cap before the service can apply this default.
  if (!job.requiresOperatorSource) {
    applyDefaultCronToolsAllow(job);
  }
  reconcileToolsAllowAuthority({
    job,
    previouslyUsedToolRuntime: false,
    explicitlyMutatesToolsAllow: true,
    scheduledToolPolicy: opts?.scheduledToolPolicy,
    toolsAllowProvenance: opts?.toolsAllowProvenance,
    toolsAllowExecTarget: opts?.toolsAllowExecTarget,
  });
  validateFullJob(
    job,
    {
      kind: "create",
      cronConfig: state.deps.cronConfig,
      defaultAgentId: state.deps.defaultAgentId,
      nowMs: now,
      createdActor: opts?.createdActor,
    },
    opts?.configuredChannels,
  );
  job.state.nextRunAtMs =
    resolveFirstTriggerCheckAtMs(job, now, opts?.userTimezone) ?? computeJobNextRunAtMs(job, now);
  return job;
}

export function hasStoredFailureThread(job: CronStoredJob) {
  return (
    Boolean(job.failureAlert && job.failureAlert.threadId != null) ||
    job.delivery?.failureDestination?.threadId != null
  );
}

function retargetFailureThreads(
  previous: CronStoredJob,
  job: CronStoredJob,
  patch: CronJobPatch,
  deps: { cronConfig?: CronConfig; defaultAgentId?: string; rememberedDelivery?: DeliveryContext },
) {
  const route = (source: CronStoredJob, nested: boolean) =>
    resolveFailureAlert(
      { deps },
      {
        ...source,
        delivery:
          source.delivery?.mode === "none"
            ? { ...source.delivery, mode: "announce" }
            : source.delivery,
        failureAlert: nested ? {} : source.failureAlert,
      },
    );
  const moved = (nested: boolean) => {
    const before = route(previous, nested);
    const after = route(job, nested);
    if (before?.mode !== "announce" || after?.mode !== "announce" || !after.to) {
      return false;
    }
    const remembered = before.to ? undefined : deps.rememberedDelivery;
    const channel = before.channel === "last" ? (remembered?.channel ?? "last") : before.channel;
    const to = before.to ?? (channel === remembered?.channel ? remembered?.to : undefined);
    const nextChannel = after.channel === "last" ? (remembered?.channel ?? "last") : after.channel;
    return (
      channel !== nextChannel || !to || !canKeepRecipientThread(to, after.to, channel, "failure")
    );
  };
  const alert = job.failureAlert;
  const destination = job.delivery?.failureDestination;
  const moveDestination =
    destination &&
    !destination.to &&
    destination.threadId != null &&
    !(patch.delivery?.failureDestination && "threadId" in patch.delivery.failureDestination) &&
    moved(true);
  const moveAlert =
    alert &&
    !alert.to &&
    alert.threadId != null &&
    !(patch.failureAlert && "threadId" in patch.failureAlert) &&
    moved(false);
  if (!moveDestination && !moveAlert) {
    return;
  }
  if (moveDestination && job.delivery) {
    const { threadId: _threadId, ...rest } = destination;
    job.delivery.failureDestination = Object.keys(rest).length ? rest : undefined;
  }
  if (moveAlert) {
    job.failureAlert = mergeCronFailureAlert(alert, { threadId: null });
  }
  if (
    job.failureAlert !== false &&
    !job.failureAlert?.to &&
    job.failureAlert?.threadId == null &&
    !job.delivery?.failureDestination?.to &&
    job.delivery?.failureDestination?.threadId == null
  ) {
    job.directFailureAlert = true;
  }
}

/** Applies a public cron patch in-place, preserving omitted nested fields and validating the result. */
export function applyJobPatch(
  job: CronStoredJob,
  patch: CronJobPatch,
  opts?: {
    defaultAgentId?: string;
    scheduleValidationNowMs?: number;
    cronConfig?: CronConfig;
    rememberedDelivery?: DeliveryContext;
    scheduledToolPolicy?: CronScheduledToolPolicy | null;
    toolsAllowProvenance?: CronToolsAllowProvenance;
    toolsAllowExecTarget?: CronToolsAllowExecTarget;
  } & DeliveryValidationOptions,
) {
  if (!hasCanonicalCronDeliveryMode(job.delivery)) {
    assertCanonicalCronDeliveryMode(patch.delivery ?? job.delivery);
  }
  const previouslyUsedToolRuntime = cronJobUsesToolRuntime(job);
  const explicitlyClearsToolsAllow = patch.payload?.toolsAllow === null;
  const previousScheduleKind = job.schedule.kind;
  const previousRoute =
    hasStoredFailureThread(job) && (patch.delivery || "agentId" in patch || "sessionKey" in patch)
      ? { ...job }
      : undefined;
  if (patch.ownerProfileId !== undefined) {
    job.ownerProfileId = patch.ownerProfileId;
  }
  if ("name" in patch) {
    job.name = normalizeRequiredName(patch.name);
  }
  if ("description" in patch) {
    job.description = normalizeOptionalString(patch.description);
  }
  if ("displayName" in patch) {
    const displayName = normalizeDeclarativeLabel(patch.displayName, "displayName", true);
    if (displayName) {
      job.displayName = displayName;
    } else {
      delete job.displayName;
    }
  }
  if (typeof patch.enabled === "boolean") {
    job.enabled = patch.enabled;
  }
  const hasDeleteAfterRunPatch = typeof patch.deleteAfterRun === "boolean";
  if (hasDeleteAfterRunPatch) {
    job.deleteAfterRun = patch.deleteAfterRun;
  } else if (
    patch.schedule?.kind === "at" &&
    (previousScheduleKind === "every" || previousScheduleKind === "cron")
  ) {
    // A schedule-kind transition starts a new retention contract. Do not let a
    // recurring job's ignored/stale flag defeat the one-shot cleanup default.
    job.deleteAfterRun = true;
  } else if (
    (previousScheduleKind === "at" || previousScheduleKind === "on-exit") &&
    (patch.schedule?.kind === "every" || patch.schedule?.kind === "cron")
  ) {
    delete job.deleteAfterRun;
  }
  if (patch.schedule) {
    job.schedule = normalizeJobSchedule(patch.schedule, { kind: "patch", previous: job.schedule });
  }
  if ("trigger" in patch) {
    if (patch.trigger === null || patch.trigger === undefined) {
      delete job.trigger;
    } else {
      job.trigger = structuredClone(patch.trigger);
    }
  }
  if ("pacing" in patch) {
    if (patch.pacing === null || patch.pacing === undefined) {
      delete job.pacing;
    } else {
      job.pacing = structuredClone(patch.pacing);
    }
  }
  if (patch.sessionTarget) {
    job.sessionTarget = patch.sessionTarget;
  }
  if ("activeHours" in patch) {
    if (patch.activeHours == null) {
      delete job.activeHours;
    } else {
      job.activeHours = structuredClone(patch.activeHours);
    }
  }
  if ("cyberAccessProgram" in patch) {
    if (patch.cyberAccessProgram == null) {
      delete job.cyberAccessProgram;
    } else {
      job.cyberAccessProgram = patch.cyberAccessProgram;
    }
  }
  if ("idleOnly" in patch) {
    if (patch.idleOnly == null) {
      delete job.idleOnly;
    } else {
      job.idleOnly = patch.idleOnly;
    }
  }
  if (patch.wakeMode) {
    job.wakeMode = patch.wakeMode;
  }
  if (patch.payload) {
    job.payload = mergeCronPayload(job.payload, patch.payload);
    if (job.requiresOperatorSource && job.payload.kind !== "script") {
      throw new TypeError(
        "Create a new automation to change a script copy to another payload kind.",
      );
    }
    if (job.payload.kind === "script") {
      job.payload = normalizeCronScriptPayload(job.payload);
    }
  }
  if (cronJobUsesToolRuntime(job) && (!previouslyUsedToolRuntime || explicitlyClearsToolsAllow)) {
    // `null` means unrestricted, not a return to ambiguous legacy semantics.
    // Ordinary edits to an existing capless job intentionally remain legacy.
    applyDefaultCronToolsAllow(job);
  }
  reconcileToolsAllowAuthority({
    job,
    previouslyUsedToolRuntime,
    explicitlyMutatesToolsAllow:
      patch.payload !== undefined && Object.hasOwn(patch.payload, "toolsAllow"),
    scheduledToolPolicy: opts?.scheduledToolPolicy,
    toolsAllowProvenance: opts?.toolsAllowProvenance,
    toolsAllowExecTarget: opts?.toolsAllowExecTarget,
  });
  if (patch.delivery) {
    const implicitMode = patch.delivery.mode ?? resolveCronDeliveryMode(job);
    job.delivery = mergeCronDelivery(job.delivery, patch.delivery, implicitMode);
  }
  if ("failureAlert" in patch) {
    job.failureAlert = mergeCronFailureAlert(job.failureAlert, patch.failureAlert);
  }
  if (
    job.sessionTarget === "main" &&
    job.payload.kind !== "agentTurn" &&
    job.delivery?.mode !== "webhook"
  ) {
    assertFailureDestinationSupport(job);
    // Retargeting may discard inherited announce routes, but must not silently
    // accept a newly authored delivery request before cleanup.
    const authoredDelivery =
      patch.delivery && mergeCronDelivery(undefined, patch.delivery, "announce");
    if (
      authoredDelivery &&
      (patch.delivery?.mode !== undefined ||
        authoredDelivery.target !== undefined ||
        authoredDelivery.directPolicy !== undefined ||
        authoredDelivery.channel !== undefined ||
        authoredDelivery.to !== undefined ||
        authoredDelivery.threadId !== undefined ||
        authoredDelivery.accountId !== undefined ||
        authoredDelivery.completionDestination !== undefined)
    ) {
      assertDeliverySupport({
        sessionTarget: job.sessionTarget,
        payload: job.payload,
        delivery: authoredDelivery,
      });
    }
    // Clear-only failure destinations retain their global-default opt-outs.
    const failureDestination = job.delivery?.failureDestination;
    job.delivery = failureDestination ? { mode: "none", failureDestination } : undefined;
  }
  if (patch.state) {
    if (job.requiresOperatorSource && Object.hasOwn(patch.state, "triggerState")) {
      throw new TypeError(
        "This script manages its own state; an automation update cannot replace it.",
      );
    }
    const statePatch = { ...patch.state } as Partial<CronJobState>;
    // Runtime state patches may report execution progress, but the scheduler
    // alone owns the boundary that decides whether restart catch-up can run.
    delete statePatch.scheduleActivatedAtMs;
    delete statePatch.oneShotEnded;
    delete statePatch.runningScheduleChangeId;
    delete statePatch.autoDisabled;
    delete statePatch.admissionDeferred;
    delete statePatch.lastMeaningfulResult;
    delete statePatch.scriptOffer;
    delete statePatch.sourceIdentity;
    delete statePatch.streamSourceIdentity;
    assertCronJobStateTimestamps(statePatch);
    job.state = { ...job.state, ...statePatch };
  }
  if (patch.enabled === true) {
    resetJobFailureState(job);
  }
  if ("agentId" in patch) {
    job.agentId = normalizeOptionalAgentId(patch.agentId);
  }
  if ("sessionKey" in patch) {
    job.sessionKey = normalizeOptionalString(patch.sessionKey);
  }
  if (
    job.directFailureAlert &&
    [patch.failureAlert, patch.delivery?.failureDestination].some(
      (route) =>
        route === false ||
        route === null ||
        (route &&
          ("channel" in route ||
            "to" in route ||
            "threadId" in route ||
            "accountId" in route ||
            "mode" in route)),
    )
  ) {
    delete job.directFailureAlert;
  }
  if (previousRoute) {
    retargetFailureThreads(previousRoute, job, patch, opts ?? {});
  }
  if (previousScheduleKind === "stream" && job.schedule.kind !== "stream") {
    job.state.streamStatus = undefined;
    job.state.streamError = undefined;
    job.state.streamConsecutiveFailures = undefined;
    job.state.streamRestartExhausted = undefined;
    job.state.streamSourceIdentity = undefined;
    job.state.streamDroppedBatches = undefined;
    job.state.streamCoalescedBatches = undefined;
    job.state.streamLastStartedAtMs = undefined;
    job.state.streamLastExitAtMs = undefined;
  }
  validateFullJob(
    job,
    {
      kind: "patch",
      patch,
      defaultAgentId: opts?.defaultAgentId,
      nowMs: opts?.scheduleValidationNowMs,
      cronConfig: opts?.cronConfig,
    },
    opts?.configuredChannels,
  );
}

/** Whether an offered `script` would save and run as the job's payload: the patch and checks cron.update applies, on a copy. */
export function acceptsCronScriptPayload(
  job: CronStoredJob,
  script: string,
  opts: { cronConfig?: CronConfig; defaultAgentId?: string; hostExecutionDisabled?: boolean },
): boolean {
  // The headless script executor cannot inherit a child's workspace, sandbox or lifetime.
  // This limits equivalence offers, not scripts an operator explicitly authors.
  const principal = resolveScheduledPrincipal(job, { trigger: "cron", agentId: job.agentId ?? "" });
  if ("error" in principal || principal.kind === "parent") {
    return false;
  }
  const candidate = cloneCronJobForMutation(job);
  try {
    applyJobPatch(
      candidate,
      { payload: buildCronScriptSwitchPayload(job.payload, script) },
      { cronConfig: opts.cronConfig, defaultAgentId: opts.defaultAgentId },
    );
  } catch {
    return false;
  }
  return !describeCronHostExecutionRestriction(candidate, opts.hostExecutionDisabled);
}

/** Converges the declared schedule, payload, delivery, and display label only. */
export function applyDeclarativeJobSpec(
  job: CronStoredJob,
  input: CronJobCreate,
  opts: {
    defaultAgentId?: string;
    enabledExplicit: boolean;
    nowMs: number;
    cronConfig?: CronConfig;
    scheduledToolPolicy?: CronScheduledToolPolicy;
    toolsAllowProvenance?: CronToolsAllowProvenance;
    toolsAllowExecTarget?: CronToolsAllowExecTarget;
  } & DeliveryValidationOptions,
) {
  if (!hasCanonicalCronDeliveryMode(job.delivery)) {
    assertCanonicalCronDeliveryMode(input.delivery ?? job.delivery);
  }
  const previouslyUsedToolRuntime = cronJobUsesToolRuntime(job);
  const explicitlyDeclaresToolsAllow = input.payload.toolsAllow !== undefined;
  const previousToolsAllow = job.payload.toolsAllow;
  const previousToolsAllowIsDefault = job.payload.toolsAllowIsDefault;
  // Name, session routing, owner, and retention remain outside declaration
  // convergence; changing those uses cron.update and cannot retarget an identity.
  const displayName = normalizeDeclarativeLabel(input.displayName, "displayName");
  if (displayName) {
    job.displayName = displayName;
  } else {
    delete job.displayName;
  }

  job.schedule = normalizeJobSchedule(input.schedule, {
    kind: "declarative",
    previous: job.schedule,
    nowMs: opts.nowMs,
    fallbackAnchorMs: job.createdAtMs,
  });
  if (input.pacing !== undefined) {
    job.pacing = structuredClone(input.pacing);
  } else {
    delete job.pacing;
  }
  if (input.activeHours !== undefined) {
    job.activeHours = structuredClone(input.activeHours);
  } else {
    delete job.activeHours;
  }
  if (input.cyberAccessProgram !== undefined) {
    job.cyberAccessProgram = input.cyberAccessProgram;
  } else {
    delete job.cyberAccessProgram;
  }
  if (input.idleOnly !== undefined) {
    job.idleOnly = input.idleOnly;
  } else {
    delete job.idleOnly;
  }
  job.payload =
    input.payload.kind === "script"
      ? normalizeCronScriptPayload(structuredClone(input.payload))
      : structuredClone(input.payload);
  if (input.trigger) {
    job.trigger = structuredClone(input.trigger);
  } else {
    delete job.trigger;
  }
  if (cronJobUsesToolRuntime(job) && job.payload.toolsAllow === undefined) {
    if (previousToolsAllow !== undefined) {
      // Omitted declaration fields preserve explicit authority already stored
      // on the job, including the server-managed creator-default marker.
      job.payload.toolsAllow = [...previousToolsAllow];
      if (previousToolsAllowIsDefault === true) {
        job.payload.toolsAllowIsDefault = true;
      }
    } else if (!previouslyUsedToolRuntime) {
      // A declaration that newly becomes tool-bearing adopts current explicit semantics.
      applyDefaultCronToolsAllow(job);
    }
  }
  reconcileToolsAllowAuthority({
    job,
    previouslyUsedToolRuntime,
    explicitlyMutatesToolsAllow: explicitlyDeclaresToolsAllow,
    scheduledToolPolicy: opts.scheduledToolPolicy,
    toolsAllowProvenance: opts.toolsAllowProvenance,
    toolsAllowExecTarget: opts.toolsAllowExecTarget,
  });
  const delivery = resolveInitialCronDelivery(input);
  if (delivery) {
    job.delivery = structuredClone(delivery);
  } else {
    delete job.delivery;
  }
  if (opts.enabledExplicit) {
    // Reconciliation preserves an enabled job's failure streak; explicit recovery
    // of a stopped job uses the same reset as the enable command.
    if (
      input.enabled &&
      (!job.enabled || job.state.autoDisabled || job.state.streamRestartExhausted)
    ) {
      resetJobFailureState(job);
    }
    job.enabled = input.enabled;
  }
  assertCronJobStateTimestamps(input.state ?? {});
  validateFullJob(
    job,
    {
      kind: "declarative",
      input,
      defaultAgentId: opts.defaultAgentId,
      nowMs: opts.nowMs,
      cronConfig: opts.cronConfig,
    },
    opts.configuredChannels,
  );
}
