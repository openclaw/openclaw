import crypto from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { isRuntimeToolAllowed } from "../../agents/tool-policy-match.js";
import type { SessionCreatedActor } from "../../config/sessions/session-entry-provenance.js";
import type { CronConfig } from "../../config/types.cron.js";
import { readOperatorRefusalCause } from "../../gateway/operator-refusal.js";
import { normalizeOptionalAccountId } from "../../routing/account-id.js";
import { resolveCronDeliveryDefaultsScope, resolveCronDeliveryMode } from "../delivery-defaults.js";
import { resolveScheduledPrincipal } from "../execution-context.js";
import { clearCronOwnerAccountPins } from "../human-owner.js";
import { clearNoticeRefusal } from "../notice-refusal.js";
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
import { mergeCronDelivery, mergeCronFailureAlert } from "./delivery-merge.js";
import { resolveInitialCronDelivery } from "./initial-delivery.js";
import { normalizeDeclarativeLabel, replaysFailureDelivery } from "./jobs-declarative.js";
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
import { type CronUpdateOptions, describeCronHostExecutionRestriction } from "./state.js";

type DeliveryValidationOptions = { configuredChannels?: readonly string[] };

function resetJobFailureState(job: CronStoredJob): void {
  delete job.state.autoDisabled;
  const { consecutiveErrors, lastError } = job.state;
  const sourceWaits =
    (job.schedule.kind === "stream" || job.schedule.kind === "on-exit") &&
    Boolean(consecutiveErrors && readOperatorRefusalCause(lastError));
  if (!sourceWaits) {
    job.state.consecutiveErrors = 0;
  }
  job.state.scheduleErrorCount = 0;
  if (job.schedule.kind === "stream") {
    job.state.streamRestartExhausted = undefined;
    job.state.streamConsecutiveFailures = 0;
    job.state.streamError = undefined;
  }
}

function enablingResetsFailureState(job: CronStoredJob, wasEnabled = job.enabled): boolean {
  return (
    !wasEnabled || Boolean(job.state.autoDisabled) || job.state.streamRestartExhausted === true
  );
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
    const staggerMs =
      context.kind !== "create" &&
      context.previous.kind === "cron" &&
      context.previous.expr === schedule.expr
        ? context.previous.staggerMs
        : resolveDefaultCronStaggerMs(schedule.expr);
    if (staggerMs !== undefined) {
      return { ...schedule, staggerMs };
    }
    const { staggerMs: _staggerMs, ...withoutStagger } = schedule;
    return withoutStagger;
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
      lint:
        context.kind !== "declarative" &&
        (triggerTouched ||
          (context.kind === "patch" && context.patch.payload?.toolsAllow !== undefined)),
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

function assertLifetime(lifetime: CronJobCreate["lifetime"], deleteAfterRun: boolean | undefined) {
  if (lifetime === undefined) {
    return;
  }
  if (lifetime !== "temporary" && lifetime !== "lasting") {
    throw new TypeError("Choose temporary or lasting for the automation lifetime.");
  }
  if (deleteAfterRun === true) {
    throw new TypeError(
      "Remove deleteAfterRun: true when setting a lifetime. Explicit lifetimes keep completed jobs recoverable.",
    );
  }
}

function applyLifetime(
  job: CronStoredJob,
  input: Pick<CronJobPatch, "lifetime" | "deleteAfterRun" | "enabled">,
  nowMs: number | undefined,
) {
  assertLifetime(input.lifetime ?? job.lifetime, input.deleteAfterRun);
  if (input.enabled === true) {
    delete job.state?.retiredAtMs;
  } else if (
    job.state?.retiredAtMs !== undefined &&
    job.lifetime === "lasting" &&
    input.lifetime === "temporary"
  ) {
    job.state.retiredAtMs = nowMs ?? Date.now();
  }
  if (input.lifetime !== undefined) {
    job.lifetime = input.lifetime;
    if (job.deleteAfterRun) {
      job.deleteAfterRun = false;
    }
  }
}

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
  assertLifetime(input.lifetime, input.deleteAfterRun);
  const deleteAfterRun =
    input.deleteAfterRun ?? (schedule.kind === "at" ? input.lifetime === undefined : undefined);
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
  delete initialState.scheduleActivatedAtMs;
  delete initialState.retiredAtMs;
  delete initialState.oneShotEnded;
  delete initialState.unreadNoticeThroughMs;
  delete initialState.exposedNoticeThroughMs;
  delete initialState.runningScheduleChangeId;
  clearNoticeRefusal(initialState);
  delete initialState.autoDisabled;
  delete initialState.admissionDeferred;
  delete initialState.lastMeaningfulResult;
  delete initialState.review;
  delete initialState.sourceIdentity;
  delete initialState.streamSourceIdentity;
  assertCronJobStateTimestamps(initialState);
  const job: CronStoredJob = {
    id,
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
    ...(input.lifetime ? { lifetime: input.lifetime } : {}),
    deleteAfterRun,
    createdAtMs: opts?.createdAtMs ?? now,
    updatedAtMs: now,
    schedule,
    ...(input.messageEditTargets !== undefined
      ? { messageEditTargets: structuredClone(input.messageEditTargets) }
      : {}),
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
  applyDefaultCronToolsAllow(job);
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

function isOneShotSchedule(kind: CronSchedule["kind"]) {
  return kind === "at" || kind === "on-exit";
}

type JobPatchOptions = DeliveryValidationOptions & {
  defaultAgentId?: string;
  scheduleValidationNowMs?: number;
  cronConfig?: CronConfig;
  scheduledToolPolicy?: CronScheduledToolPolicy | null;
  toolsAllowProvenance?: CronToolsAllowProvenance;
  toolsAllowExecTarget?: CronToolsAllowExecTarget;
};

export function prepareCronUpdateDraft(
  draft: CronStoredJob,
  patch: CronJobPatch,
  opts: JobPatchOptions & Pick<CronUpdateOptions, "adoptPersonalOwner" | "sourceConversation">,
) {
  const previousOwnerProfileId = draft.ownerProfileId;
  if (opts.adoptPersonalOwner) {
    draft.owner = opts.adoptPersonalOwner;
  }
  applyJobPatch(draft, patch, opts);
  if (opts.sourceConversation) {
    draft.sourceConversation = opts.sourceConversation;
  }
  if (draft.ownerProfileId !== previousOwnerProfileId) {
    clearCronOwnerAccountPins(draft);
  }
}

export function applyJobPatch(job: CronStoredJob, patch: CronJobPatch, opts?: JobPatchOptions) {
  if (patch.messageEditTargets !== undefined) {
    if (patch.messageEditTargets === null) {
      delete job.messageEditTargets;
    } else {
      job.messageEditTargets = structuredClone(patch.messageEditTargets);
    }
  }
  const wasEnabled = job.enabled;
  applyLifetime(job, patch, opts?.scheduleValidationNowMs);
  if (!hasCanonicalCronDeliveryMode(job.delivery)) {
    assertCanonicalCronDeliveryMode(patch.delivery ?? job.delivery);
  }
  const keepEventDelivery =
    job.sessionTarget === "main" &&
    job.payload.kind === "systemEvent" &&
    job.delivery?.mode === "none" &&
    !job.streamSandbox &&
    !patch.delivery &&
    Object.entries(patch).every(
      ([key, value]) =>
        key === "displayName" ||
        key === "description" ||
        key === "ownerProfileId" ||
        key === "enabled" ||
        isDeepStrictEqual(value, Reflect.get(job, key)),
    );
  const previouslyUsedToolRuntime = cronJobUsesToolRuntime(job);
  const explicitlyClearsToolsAllow = patch.payload?.toolsAllow === null;
  const previousScheduleKind = job.schedule.kind;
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
  const wasOneShot = isOneShotSchedule(previousScheduleKind);
  if (typeof patch.deleteAfterRun === "boolean") {
    job.deleteAfterRun = patch.deleteAfterRun;
  } else if (patch.schedule?.kind === "at" && !wasOneShot) {
    job.deleteAfterRun = job.lifetime === undefined;
  } else if (wasOneShot && patch.schedule && !isOneShotSchedule(patch.schedule.kind)) {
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
    if (job.payload.kind === "script") {
      job.payload = normalizeCronScriptPayload(job.payload);
    }
  }
  if (cronJobUsesToolRuntime(job) && (!previouslyUsedToolRuntime || explicitlyClearsToolsAllow)) {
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
    if (!keepEventDelivery) {
      const failureDestination = job.delivery?.failureDestination;
      job.delivery = failureDestination ? { mode: "none", failureDestination } : undefined;
    }
  }
  if (patch.state) {
    const statePatch = { ...patch.state } as Partial<CronJobState>;
    delete statePatch.scheduleActivatedAtMs;
    delete statePatch.retiredAtMs;
    delete statePatch.oneShotEnded;
    delete statePatch.unreadNoticeThroughMs;
    delete statePatch.exposedNoticeThroughMs;
    delete statePatch.runningScheduleChangeId;
    clearNoticeRefusal(statePatch);
    delete statePatch.autoDisabled;
    delete statePatch.admissionDeferred;
    delete statePatch.lastMeaningfulResult;
    delete statePatch.review;
    delete statePatch.sourceIdentity;
    delete statePatch.streamSourceIdentity;
    assertCronJobStateTimestamps(statePatch);
    if (Object.hasOwn(statePatch, "nextRunAtMs")) {
      statePatch.forcePreservedNextRunAtMs = statePatch.nextRunAtMs;
    }
    job.state = { ...job.state, ...statePatch };
  }
  if (patch.enabled === true && enablingResetsFailureState(job, wasEnabled)) {
    resetJobFailureState(job);
  }
  if ("agentId" in patch) {
    job.agentId = normalizeOptionalAgentId(patch.agentId);
  }
  if ("sessionKey" in patch) {
    job.sessionKey = normalizeOptionalString(patch.sessionKey);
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

export function acceptsCronScriptPayload(
  job: CronStoredJob,
  script: string,
  opts: { cronConfig?: CronConfig; defaultAgentId?: string; hostExecutionDisabled?: boolean },
): boolean {
  const principal = resolveScheduledPrincipal(job, { trigger: "cron", agentId: job.agentId ?? "" });
  if (
    "error" in principal ||
    principal.kind === "parent" ||
    !isRuntimeToolAllowed("exec", job.payload.toolsAllow)
  ) {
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
  if (input.messageEditTargets !== undefined) {
    job.messageEditTargets = structuredClone(input.messageEditTargets);
  } else {
    delete job.messageEditTargets;
  }
  applyLifetime(
    job,
    {
      lifetime: input.lifetime,
      deleteAfterRun: input.deleteAfterRun,
      enabled: opts.enabledExplicit && input.enabled,
    },
    opts.nowMs,
  );
  const explicitlyDeclaresToolsAllow = input.payload.toolsAllow !== undefined;
  const previousToolsAllow = job.payload.toolsAllow;
  const previousToolsAllowIsDefault = job.payload.toolsAllowIsDefault;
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
      job.payload.toolsAllow = [...previousToolsAllow];
      if (previousToolsAllowIsDefault === true) {
        job.payload.toolsAllowIsDefault = true;
      }
    } else if (!previouslyUsedToolRuntime) {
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
  const replay = replaysFailureDelivery(job, delivery);
  if (!replay) {
    delete job.failureDeliveryIntent;
    if (delivery) {
      job.delivery = structuredClone(delivery);
    } else {
      delete job.delivery;
    }
  }
  const reenable = opts.enabledExplicit && input.enabled && enablingResetsFailureState(job);
  if (opts.enabledExplicit) {
    if (reenable) {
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
  return {
    reenabled: reenable,
    replayedFailureChannel: replay ? job.delivery?.failureDestination?.channel : undefined,
  };
}
