import crypto from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { isRuntimeToolAllowed } from "../../agents/tool-policy-match.js";
import type { SessionCreatedActor } from "../../config/sessions/session-entry-provenance.js";
import type { CronConfig } from "../../config/types.cron.js";
import { normalizeOptionalAccountId } from "../../routing/account-id.js";
import { resolveCronDeliveryDefaultsScope, resolveCronDeliveryMode } from "../delivery-defaults.js";
import { resolveScheduledPrincipal } from "../execution-context.js";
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
import { isDetachedCronSessionTarget } from "../session-target.js";
import { stampSkillReferenceSemantics } from "../skill-reference-semantics.js";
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
function reconcileSkillReferenceSemantics(
  job: CronStoredJob,
  previousMessage: string | undefined,
): void {
  if (job.payload.kind !== "agentTurn") {
    delete job.skillReferenceSemantics;
    return;
  }
  if (job.payload.message === previousMessage) {
    return;
  }
  if (isDetachedCronSessionTarget(job.sessionTarget)) {
    job.skillReferenceSemantics = stampSkillReferenceSemantics(job.payload.message);
  } else {
    delete job.skillReferenceSemantics;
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
  delete initialState.scheduleActivatedAtMs;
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
    ...(input.payload.kind === "agentTurn" && isDetachedCronSessionTarget(input.sessionTarget)
      ? { skillReferenceSemantics: stampSkillReferenceSemantics(input.payload.message) }
      : {}),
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

function isOneShotSchedule(kind: CronSchedule["kind"]) {
  return kind === "at" || kind === "on-exit";
}

export function applyJobPatch(
  job: CronStoredJob,
  patch: CronJobPatch,
  opts?: {
    defaultAgentId?: string;
    scheduleValidationNowMs?: number;
    cronConfig?: CronConfig;
    scheduledToolPolicy?: CronScheduledToolPolicy | null;
    toolsAllowProvenance?: CronToolsAllowProvenance;
    toolsAllowExecTarget?: CronToolsAllowExecTarget;
  } & DeliveryValidationOptions,
) {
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
    job.deleteAfterRun = true;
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
    const previousMessage =
      job.payload.kind === "agentTurn" ? job.payload.message : undefined;
    job.payload = mergeCronPayload(job.payload, patch.payload);
    reconcileSkillReferenceSemantics(job, previousMessage);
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
    if (job.requiresOperatorSource && Object.hasOwn(patch.state, "triggerState")) {
      throw new TypeError(
        "This script manages its own state; an automation update cannot replace it.",
      );
    }
    const statePatch = { ...patch.state } as Partial<CronJobState>;
    delete statePatch.scheduleActivatedAtMs;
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
  if (patch.enabled === true) {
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
  const previousDeclarativeMessage =
    job.payload.kind === "agentTurn" ? job.payload.message : undefined;
  job.payload =
    input.payload.kind === "script"
      ? normalizeCronScriptPayload(structuredClone(input.payload))
      : structuredClone(input.payload);
  reconcileSkillReferenceSemantics(job, previousDeclarativeMessage);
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
  if (delivery) {
    job.delivery = structuredClone(delivery);
  } else {
    delete job.delivery;
  }
  if (opts.enabledExplicit) {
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
