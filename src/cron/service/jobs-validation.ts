import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
/** Validation helpers for cron schedules, targets, payloads, and delivery. */
import { Value } from "typebox/value";
import { CyberAccessProgramSchema } from "../../../packages/gateway-protocol/src/schema/sessions-row.js";
import { parseCodeModeScriptSyntax } from "../../agents/code-mode-script-syntax.js";
import { resolveCronTriggerMinIntervalMs } from "../../config/cron-limits.js";
import type { CronConfig } from "../../config/types.cron.js";
import { compileSafeRegexDetailed } from "../../security/safe-regex.js";
import { normalizeMessageChannel } from "../../utils/message-channel-core.js";
import { assertCronActiveHours } from "../active-hours.js";
import {
  type CronDeliveryDefaultsScope,
  cronDeliveryUsesDefaultDestination,
  resolveCronDefaultDeliveryDestination,
  resolveCronDeliveryMode,
} from "../delivery-defaults.js";
import { parseCronPacingBounds } from "../pacing.js";
import { parseAbsoluteTimeMs } from "../parse.js";
import { isValidCronAuthFailurePause } from "../persisted-shape.js";
import { findCronScriptDefect } from "../script-lint.js";
import { assertSafeCronSessionTargetId } from "../session-target.js";
import { isCronEventSchedule } from "../source-schedule.js";
import { assertCanonicalCronDeliveryMode } from "../store/delivery-codec.js";
import { CronStreamPolicyDeniedError } from "../stream-exec-authority.js";
import type { CronJob, CronJobPatch } from "../types.js";
import { normalizeHttpWebhookUrl } from "../webhook-url.js";
import { computeJobNextRunAtMs } from "./jobs-scheduling.js";
import type { CronServiceState } from "./state.js";

export function assertExecutionPolicy(
  job: Pick<
    CronJob,
    "activeHours" | "authFailurePause" | "idleOnly" | "delivery" | "cyberAccessProgram" | "payload"
  >,
) {
  if (!isValidCronAuthFailurePause(job.authFailurePause)) {
    throw new TypeError(
      "authFailurePause must be false or an object with an optional positive integer after",
    );
  }
  if (job.cyberAccessProgram !== undefined) {
    if (!Value.Check(CyberAccessProgramSchema, job.cyberAccessProgram)) {
      throw new Error("cron cyberAccessProgram must be standard, daybreak_blue, or daybreak_red");
    }
    if (job.payload.kind !== "agentTurn") {
      throw new Error("cron cyberAccessProgram requires an agentTurn payload");
    }
  }
  if (job.activeHours !== undefined) {
    assertCronActiveHours(job.activeHours);
  }
  if (job.idleOnly !== undefined && typeof job.idleOnly !== "boolean") {
    throw new Error("cron idleOnly must be a boolean");
  }
  const delivery = job.delivery;
  if (delivery?.target !== undefined && delivery.target !== "owner") {
    throw new Error('cron delivery.target must be "owner"');
  }
  if (
    delivery?.directPolicy !== undefined &&
    delivery.directPolicy !== "allow" &&
    delivery.directPolicy !== "block"
  ) {
    throw new Error('cron delivery.directPolicy must be "allow" or "block"');
  }
  if (
    delivery?.target === "owner" &&
    (delivery.to !== undefined || delivery.threadId !== undefined)
  ) {
    throw new Error(
      "cron owner delivery cannot specify a recipient or thread; the owner DM is resolved at execution time",
    );
  }
  if (
    delivery?.mode === "webhook" &&
    (delivery.target !== undefined || delivery.directPolicy !== undefined)
  ) {
    throw new Error("cron webhook delivery cannot specify target or directPolicy");
  }
}

export async function resolveConfiguredChannelsForValidation(
  state: CronServiceState,
): Promise<readonly string[] | undefined> {
  try {
    return await state.deps.listConfiguredChannels?.();
  } catch {
    // Channel discovery is advisory at mutation time. Runtime delivery remains
    // authoritative, so discovery failures must not create false rejections.
    state.deps.log.debug({}, "cron: configured channel validation skipped");
    return undefined;
  }
}

function assertCronScriptSyntax(
  script: string,
  subject: "script payload" | "trigger script",
  // Authored scripts also refuse defects that fail every run; declarations keep their old check.
  lint?: { toolsAllow?: readonly string[] },
) {
  if (!script.trim()) {
    throw new Error(`cron ${subject} must not be empty`);
  }
  const parsed = parseCodeModeScriptSyntax(script);
  if (!parsed.ok) {
    throw new Error(
      `cron ${subject} has a syntax error: ${parsed.message} (line ${parsed.line}, column ${parsed.column})`,
    );
  }
  const defect =
    lint &&
    findCronScriptDefect(parsed.program, {
      trigger: subject === "trigger script",
      toolsAllow: lint.toolsAllow,
    });
  if (defect) {
    throw new Error(`cron ${subject} would fail on every run: it ${defect}`);
  }
}

/** Validates that session target and payload kind form a supported cron job shape. */
export function assertSupportedJobSpec(
  job: Pick<CronJob, "sessionTarget"> & { payload: Pick<CronJob["payload"], "kind"> },
) {
  if (typeof job.sessionTarget !== "string") {
    throw new Error(
      'cron job is missing sessionTarget; expected "main", "isolated", "current", or "session:<id>"',
    );
  }
  const isConversationTarget =
    job.sessionTarget === "current" || job.sessionTarget.startsWith("session:");
  if (job.sessionTarget.startsWith("session:")) {
    assertSafeCronSessionTargetId(job.sessionTarget.slice(8));
  }
  if (
    job.sessionTarget === "main" &&
    job.payload.kind !== "systemEvent" &&
    job.payload.kind !== "agentTurn" &&
    job.payload.kind !== "script"
  ) {
    throw new Error(
      'cron sessionTarget "main" requires payload.kind="systemEvent", "agentTurn", or "script"',
    );
  }
  if (
    job.payload.kind === "script" &&
    job.sessionTarget !== "main" &&
    job.sessionTarget !== "isolated"
  ) {
    throw new Error(
      `cron sessionTarget "${job.sessionTarget}" cannot run script payloads: scripts run headless and support only "main" or "isolated"; to run a turn in an existing conversation use payload {kind:"agentTurn",message} with sessionTarget "session:<key>"`,
    );
  }
  if (isConversationTarget && job.payload.kind !== "agentTurn" && job.payload.kind !== "command") {
    throw new Error(
      `cron sessionTarget "${job.sessionTarget}" cannot run ${job.payload.kind}: systemEvent only runs in the main session; for sessionTarget "${job.sessionTarget}" use payload {kind:"agentTurn",message}`,
    );
  }
  if (
    job.sessionTarget === "isolated" &&
    job.payload.kind !== "agentTurn" &&
    job.payload.kind !== "command" &&
    job.payload.kind !== "script"
  ) {
    throw new Error(
      'cron sessionTarget "isolated" requires payload.kind="agentTurn", "command", or "script"',
    );
  }
}

export function assertScriptPayloadSupport(
  job: Pick<CronJob, "payload" | "trigger">,
  opts?: {
    cronConfig?: CronConfig;
    requireEnabled?: boolean;
    validateSyntax?: boolean;
    lint?: boolean;
  },
) {
  if (job.payload.kind !== "script") {
    return;
  }
  if (opts?.validateSyntax !== false) {
    assertCronScriptSyntax(
      job.payload.script,
      "script payload",
      opts?.lint ? { toolsAllow: job.payload.toolsAllow } : undefined,
    );
  } else if (!job.payload.script.trim()) {
    throw new Error("cron script payload must not be empty");
  }
  if (job.trigger) {
    // Both script kinds expose trigger.state, so composing them would give one
    // persisted state slot two owners and make the next trigger run ambiguous.
    throw new Error("cron script payloads cannot be combined with a condition trigger");
  }
  if (opts?.requireEnabled && opts.cronConfig?.triggers?.enabled === false) {
    throw new Error(
      "cron script payloads are disabled because the operator set cron.triggers.enabled: false; remove it or set it to true to allow unattended scripts",
    );
  }
}

export function assertTriggerSupport(
  job: Pick<CronJob, "schedule" | "trigger" | "payload">,
  opts?: { cronConfig?: CronConfig; validateAuthoredTrigger?: boolean; lint?: boolean },
) {
  if (!job.trigger) {
    return;
  }
  if (opts?.validateAuthoredTrigger && opts.cronConfig?.triggers?.enabled === false) {
    throw new Error(
      "cron triggers are disabled because the operator set cron.triggers.enabled: false; remove it or set it to true",
    );
  }
  if (
    job.schedule.kind !== "every" &&
    job.schedule.kind !== "cron" &&
    job.schedule.kind !== "stream"
  ) {
    throw new Error(
      `cron triggers require an every, cron, or stream schedule; schedule.kind="${job.schedule.kind}" cannot include trigger. Remove trigger for a one-time reminder, or use a recurring every/cron schedule. No changes were saved. Retry with corrected arguments; do not report success unless the retry succeeds. If you cannot retry, tell the user the reminder was not saved.`,
    );
  }
  const minIntervalMs = resolveCronTriggerMinIntervalMs();
  if (job.schedule.kind === "every" && job.schedule.everyMs < minIntervalMs) {
    throw new Error(`cron trigger every interval must be at least ${minIntervalMs}ms`);
  }
  if (opts?.validateAuthoredTrigger) {
    assertCronScriptSyntax(
      job.trigger.script,
      "trigger script",
      opts.lint
        ? { toolsAllow: "toolsAllow" in job.payload ? job.payload.toolsAllow : undefined }
        : undefined,
    );
  }
}

export function assertPacingSupport(job: Pick<CronJob, "schedule" | "pacing">) {
  if (job.pacing === undefined) {
    return;
  }
  parseCronPacingBounds(job.pacing);
  if (job.schedule.kind !== "every" && job.schedule.kind !== "cron") {
    throw new Error("cron pacing requires an every or cron schedule");
  }
}

export function assertExternalSourceScheduleSupport(
  job: Pick<CronJob, "schedule" | "payload">,
  opts?: { cronConfig?: CronConfig; requireEnabled?: boolean },
) {
  if (job.schedule.kind !== "stream" && job.schedule.kind !== "event") {
    return;
  }
  if (opts?.requireEnabled && opts.cronConfig?.triggers?.enabled === false) {
    const message = `cron ${job.schedule.kind} schedules are disabled because the operator set cron.triggers.enabled: false; remove it or set it to true`;
    throw job.schedule.kind === "stream"
      ? new CronStreamPolicyDeniedError(message)
      : new Error(message);
  }
  if (job.schedule.kind === "event") {
    if (!isCronEventSchedule(job.schedule) || job.payload.kind !== "agentTurn") {
      throw new Error(
        "event schedules require a plugin source, options object, and agentTurn payload",
      );
    }
    return;
  }
  const { command, mode = "line", match } = job.schedule;
  if (
    !Array.isArray(command) ||
    command.length === 0 ||
    command.some((entry) => typeof entry !== "string" || entry.length === 0)
  ) {
    throw new Error("cron stream schedule requires a non-empty command argv array");
  }
  if (mode !== "line" && mode !== "match") {
    throw new Error('cron stream mode must be "line" or "match"');
  }
  if (mode === "match") {
    if (typeof match !== "string" || !match) {
      throw new Error('cron stream match is required when mode="match"');
    }
    const compiled = compileSafeRegexDetailed(match);
    if (!compiled.regex) {
      throw new Error(`cron stream match is not a safe regular expression (${compiled.reason})`);
    }
  } else if (match !== undefined) {
    throw new Error('cron stream match requires mode="match"');
  }
  if (job.payload.kind === "command") {
    throw new Error("cron stream schedules cannot use command payloads");
  }
}

export function assertTimeScheduleSatisfiable(job: CronJob, nowMs: number) {
  if (job.schedule.kind === "at") {
    if (parseAbsoluteTimeMs(job.schedule.at) === null) {
      throw new Error("cron at schedule must contain a Date-valid absolute timestamp");
    }
    return;
  }
  if (job.schedule.kind !== "cron" && job.schedule.kind !== "every") {
    return;
  }
  if (computeJobNextRunAtMs({ ...job, enabled: true }, nowMs) !== undefined) {
    return;
  }
  if (job.schedule.kind === "every") {
    throw new Error("cron every schedule has no upcoming run time and would never fire");
  }
  throw new Error(
    `cron expression "${job.schedule.expr}" has no upcoming run time and would never fire`,
  );
}

export function assertDeliverySupport(
  job: Pick<CronJob, "sessionTarget" | "payload" | "delivery">,
) {
  assertCanonicalCronDeliveryMode(job.delivery);
  if (!job.delivery) {
    return;
  }
  // No primary delivery and no completion webhook -- nothing to validate.
  if (job.delivery.mode === "none" && !job.delivery.completionDestination) {
    return;
  }
  // Webhook delivery is allowed for any session target
  if (job.delivery.mode === "webhook") {
    const target = normalizeHttpWebhookUrl(job.delivery.to);
    if (!target) {
      throw new Error("cron webhook delivery requires delivery.to to be a valid http(s) URL");
    }
    job.delivery.to = target;
  }
  if (job.delivery.completionDestination?.mode === "webhook") {
    if (job.delivery.mode !== "announce") {
      throw new Error(
        'cron completion destination webhook is only supported with delivery.mode="announce"',
      );
    }
    const target = normalizeHttpWebhookUrl(job.delivery.completionDestination.to);
    if (!target) {
      throw new Error(
        "cron completion destination webhook requires delivery.completionDestination.to to be a valid http(s) URL",
      );
    }
    job.delivery.completionDestination.to = target;
  }
  if (job.delivery.mode === "none") {
    return;
  }
  if (job.delivery.mode === "webhook") {
    // Webhook delivery is standalone and does not need an isolated chat target.
    return;
  }
  const isIsolatedLike =
    job.sessionTarget === "isolated" ||
    job.sessionTarget === "current" ||
    job.sessionTarget.startsWith("session:");
  if (!isIsolatedLike && job.payload.kind !== "agentTurn") {
    throw new Error('cron channel delivery config is only supported for sessionTarget="isolated"');
  }
}

// Provider-prefix recognition is plugin-backed and may not be loaded at this
// seam. A prefixed target can still select its channel at runtime, so accept.
function routeMaySelectChannel(channel: string | undefined, to: string | undefined): boolean {
  const normalized = normalizeMessageChannel(channel);
  return (
    (normalized !== undefined && normalized !== "last") || /^[a-z][a-z0-9_-]*:/i.test(to ?? "")
  );
}

export function assertAnnounceDeliveryChannelSupport(
  job: CronJob,
  configuredChannels?: readonly string[],
  patch?: CronJobPatch,
  defaults?: CronDeliveryDefaultsScope,
) {
  if (patch && !cronPatchTouchesDeliveryResolution(patch)) {
    return;
  }
  const mode = resolveCronDeliveryMode(job);
  const channel = normalizeMessageChannel(job.delivery?.channel);
  const to = normalizeOptionalString(job.delivery?.to);
  const channels = [...new Set(configuredChannels ?? [])].toSorted();
  const targetMaySelectChannel = routeMaySelectChannel(undefined, to);
  if (
    job.sessionTarget !== "isolated" ||
    job.sessionKey?.trim() ||
    mode !== "announce" ||
    (channel !== undefined && channel !== "last") ||
    targetMaySelectChannel ||
    job.delivery?.bestEffort === true ||
    job.delivery?.target === "owner" ||
    channels.length < 2
  ) {
    return;
  }
  // A configured default destination (creator, agent, or Gateway) replaces this
  // job's route at run time. Demanding --channel here would make callers name a
  // route, which opts the job out of that default.
  const fallback = cronDeliveryUsesDefaultDestination(job, mode)
    ? resolveCronDefaultDeliveryDestination(defaults)
    : undefined;
  if (fallback && routeMaySelectChannel(fallback.channel, normalizeOptionalString(fallback.to))) {
    return;
  }
  throw new Error(
    `cron announce delivery requires an explicit channel when multiple channels are configured (${channels.join(", ")}): set --channel <id> or use --best-effort-deliver`,
  );
}

export function cronPatchTouchesDeliveryResolution(patch: CronJobPatch): boolean {
  // Legacy ambiguous jobs must remain disableable and renameable. Only fields
  // that can change the delivery identity opt a patch back into validation.
  return (
    patch.delivery !== undefined ||
    patch.sessionTarget !== undefined ||
    "agentId" in patch ||
    "sessionKey" in patch
  );
}

export function assertFailureDestinationSupport(
  job: Pick<CronJob, "sessionTarget" | "payload" | "delivery">,
) {
  const failureDestination = job.delivery?.failureDestination;
  if (
    !failureDestination ||
    (failureDestination.channel === undefined &&
      failureDestination.to === undefined &&
      failureDestination.accountId === undefined &&
      failureDestination.mode === undefined)
  ) {
    return;
  }
  if (
    job.sessionTarget === "main" &&
    job.payload.kind !== "agentTurn" &&
    job.delivery?.mode !== "webhook"
  ) {
    throw new Error(
      'cron delivery.failureDestination is only supported for sessionTarget="isolated" unless delivery.mode="webhook"',
    );
  }
  if (failureDestination.mode === "webhook") {
    const target = normalizeHttpWebhookUrl(failureDestination.to);
    if (!target) {
      throw new Error(
        "cron failure destination webhook requires delivery.failureDestination.to to be a valid http(s) URL",
      );
    }
    failureDestination.to = target;
  }
}
