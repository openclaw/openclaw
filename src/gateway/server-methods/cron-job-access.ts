import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import {
  ErrorCodes,
  errorShape,
  GatewayErrorDetailCodes,
} from "../../../packages/gateway-protocol/src/index.js";
import {
  type CronCreatorChannelCheck,
  resolveCronCreatorReauthorization,
  cronJobUsesToolRuntime,
} from "../../cron/tools-allow.js";
import type { CronJob, CronJobPatch } from "../../cron/types.js";
import {
  createAgentDatabaseAdmissionErrorShape,
  readAgentDatabaseAdmissionRefusal,
} from "../../state/agent-database-admission.js";
import { operatorRefusalText } from "../operator-refusal.js";
import {
  cronJobMatchesCallerScope,
  cronPersonalJobMatches,
  cronPatchSessionRefsMatchCaller,
  cronTrustedJobOwnedByCaller,
  readCronCallerScope,
  type CronCallerScope,
} from "./cron-caller-scope.js";
import {
  captureHumanCronAccess,
  type HumanCronAccess,
  isHumanCronMutation,
} from "./cron-human-owner.js";
import { requiresExplicitAgentRuntimeToolsAllow } from "./cron-input-validation.js";
import { createCronSessionVisibility, cronJobIsVisible } from "./cron-visibility.js";
import type { GatewayRequestHandler, GatewayRequestHandlerOptions, RespondFn } from "./types.js";
import { defineValidatedGatewayHandler, type Validator } from "./validation.js";

type CronJobIdParams = { id?: string; jobId?: string };

function isLegacyCreatorPromptUpdate(job: CronJob, patch: CronJobPatch): boolean {
  return (
    job.scheduledToolPolicy === undefined &&
    job.payload.kind === "agentTurn" &&
    patch.payload !== undefined &&
    (patch.payload.kind === undefined || patch.payload.kind === "agentTurn") &&
    Object.keys(patch).every((key) => key === "payload") &&
    Object.keys(patch.payload).every((key) => key === "kind" || key === "message")
  );
}

export function resolveCronScopedToolEditRefusal(params: {
  job: CronJob;
  nextJob: CronJob;
  patch: CronJobPatch;
  callerScope: CronCallerScope | undefined;
}): string | undefined {
  const { job, nextJob, patch, callerScope } = params;
  if (!callerScope || callerScope.manageAll || !cronJobUsesToolRuntime(nextJob)) {
    return undefined;
  }
  const ownedByCaller =
    callerScope.sessionKey !== undefined &&
    job.owner?.sessionKey === callerScope.sessionKey &&
    job.owner?.accountId === callerScope.accountId;
  if (!ownedByCaller && !cronPersonalJobMatches(job, callerScope)) {
    return job.owner?.sessionKey
      ? "This automation belongs to another conversation or account, so this turn lacks " +
          "management rights to change its execution settings. Send a fresh message from an " +
          "authenticated owner or administrator turn, or edit it on the Automations page."
      : operatorRefusalText("automation-edit-chat-unrecorded", "change this automation");
  }
  return requiresExplicitAgentRuntimeToolsAllow({ job: nextJob, callerScope }) &&
    !isLegacyCreatorPromptUpdate(job, patch)
    ? "Include payload.toolsAllow listing the tools this automation needs (use [] for none)."
    : undefined;
}

const TRUSTED_LIFECYCLE_PATCH_KEYS: ReadonlySet<string> = new Set([
  "enabled",
  "schedule",
  "displayName",
  "description",
  "deleteAfterRun",
  "lifetime",
  "wakeMode",
  "pacing",
  "activeHours",
  "idleOnly",
]);

export function cronUpdateNarrowsTrustedJob(
  job: CronJob,
  patch: CronJobPatch,
  callerScope: CronCallerScope | undefined,
): boolean {
  return (
    job.scheduledToolPolicy?.mode === "trusted" &&
    callerScope !== undefined &&
    !callerScope.manageAll &&
    Object.keys(patch).some((key) => !TRUSTED_LIFECYCLE_PATCH_KEYS.has(key))
  );
}

export function assertTrustedJobNarrowingOwner(
  job: CronJob,
  callerScope: CronCallerScope | undefined,
): void {
  if (!callerScope || !cronTrustedJobOwnedByCaller(job, callerScope, { requireAccount: true })) {
    const reason = job.owner ? "its owner record has no account" : "it has no owner conversation";
    throw new TypeError(
      `This automation runs with operator access and ${reason}, so from ` +
        "here you can only pause, resume, reschedule or remove it. To change what it runs or its name, " +
        "where it reports or where failures alert, create a new automation here or use the Automations page.",
    );
  }
}

export function respondRefusedCronAgent(agentId: string | undefined, respond: RespondFn): boolean {
  const refusal = agentId ? readAgentDatabaseAdmissionRefusal(agentId) : undefined;
  if (!refusal) {
    return false;
  }
  respond(false, undefined, createAgentDatabaseAdmissionErrorShape(refusal));
  return true;
}

export function assertCronReadCurrent(
  options: Pick<GatewayRequestHandlerOptions, "signal" | "hasCurrentClientAuthority">,
) {
  options.signal?.throwIfAborted();
  if (options.hasCurrentClientAuthority?.() === false) {
    throw new Error("Cron history authority closed");
  }
}

export function resolveCronJobId(params: CronJobIdParams): string | undefined {
  return normalizeOptionalString(params.id ?? params.jobId);
}

export function respondInvalidCronParams(respond: RespondFn, method: string, reason: string): void {
  respond(
    false,
    undefined,
    errorShape(ErrorCodes.INVALID_REQUEST, `invalid ${method} params: ${reason}`),
  );
}

export function respondMissingCronJobId(respond: RespondFn, method: string): void {
  respondInvalidCronParams(respond, method, "missing id");
}

export function respondCronPatchOutsideCallerScope(
  patch: CronJobPatch,
  callerScope: CronCallerScope | undefined,
  respond: RespondFn,
): boolean {
  if (callerScope && !callerScope.manageAll && "agentId" in patch) {
    const refusal = operatorRefusalText("automation-agent-admin-only", "change this automation");
    respond(false, undefined, errorShape(ErrorCodes.INVALID_REQUEST, refusal));
    return true;
  }
  if (!cronPatchSessionRefsMatchCaller(patch, callerScope)) {
    respondInvalidCronParams(respond, "cron.update", "session target outside caller scope");
    return true;
  }
  return false;
}

export function respondCronJobNotFound(
  respond: RespondFn,
  jobId: string,
  options: { preserveCronGetWireMessage?: boolean } = {},
): void {
  const message = options.preserveCronGetWireMessage
    ? `cron job not found: ${jobId}. List automations and retry with a current job id.`
    : `Automation not found: ${jobId}. List automations and retry with a current job id.`;
  respond(
    false,
    undefined,
    errorShape(
      ErrorCodes.INVALID_REQUEST,
      `${message} For cross-session management, use a fresh authenticated configured channel owner or Control UI administrator turn or the Automations page.`,
      {
        details: { code: GatewayErrorDetailCodes.CRON_JOB_NOT_FOUND, jobId },
      },
    ),
  );
}

type ScopedCronMethod =
  | "cron.acknowledgeFailure"
  | "cron.get"
  | "cron.scratch.get"
  | "cron.scratch.set"
  | "cron.remove"
  | "cron.run";

export async function readCommittedCronCreatorChannels(
  context: GatewayRequestHandlerOptions["context"],
  job: CronJob,
) {
  const required = resolveCronCreatorReauthorization(job);
  if (typeof required === "boolean") {
    return undefined;
  }
  try {
    return await context.cron.readCreatorChannels(job.id, required);
  } catch (error) {
    // The definition is already committed. A failed presentation read must
    // not tell the caller to retry a successful add or edit.
    context.logGateway.warn("cron: cannot confirm creator channels after saving job", {
      jobId: job.id,
      error,
    });
    return undefined;
  }
}

export function scopedCronJobHandler<P extends CronJobIdParams>(
  method: ScopedCronMethod,
  validate: Validator<P>,
  run: (
    options: Omit<GatewayRequestHandlerOptions, "params"> & {
      params: P;
    },
    loaded: {
      human: HumanCronAccess;
      jobId: string;
      callerScope: CronCallerScope | undefined;
      job: CronJob;
      confirmedChannels?: CronCreatorChannelCheck;
    },
  ) => ReturnType<GatewayRequestHandler>,
  scope: {
    allowCurrentJob?: boolean;
    checkVisibility?: boolean;
    preserveCronGetWireMessage?: boolean;
  } = {},
): GatewayRequestHandler {
  return defineValidatedGatewayHandler(method, validate, async (options) => {
    const { params, respond, client, context } = options;
    const jobId = resolveCronJobId(params);
    if (!jobId) {
      respondMissingCronJobId(respond, method);
      return;
    }
    const readAccess = () => ({
      human: captureHumanCronAccess(client),
      callerScope: readCronCallerScope(client),
    });
    const admitted = isHumanCronMutation(method) ? readAccess() : undefined;
    const visibilityRead = createCronSessionVisibility(client, context);
    const loaded = await context.cron.readJob(jobId);
    const prepareVisibility = scope.checkVisibility && visibilityRead.resolve() !== undefined;
    if (prepareVisibility) {
      await visibilityRead.prepare();
    }
    if (scope.checkVisibility) {
      assertCronReadCurrent(options);
    }
    const accessible = (job: CronJob | undefined) => {
      const { human, callerScope } = admitted ?? readAccess();
      const visibility = scope.checkVisibility ? visibilityRead.resolve() : undefined;
      const personalRead = method === "cron.get" && job && cronPersonalJobMatches(job, callerScope);
      if (
        !job ||
        (admitted && !human.canManage(job)) ||
        (scope.checkVisibility &&
          !personalRead &&
          !(method === "cron.get" && human.transferRecipient(job)) &&
          !((method === "cron.get" || method === "cron.acknowledgeFailure") && human.owns(job)) &&
          !cronJobIsVisible(job, visibility, context.cron.getDefaultAgentId())) ||
        (!personalRead &&
          !cronJobMatchesCallerScope({
            job,
            callerScope,
            defaultAgentId: context.cron.getDefaultAgentId(),
            allowCurrentJob: scope.allowCurrentJob,
            allowPersonalRun: method === "cron.run",
          }))
      ) {
        return undefined;
      }
      return { human, jobId, callerScope, job };
    };
    let current = accessible(prepareVisibility ? context.cron.getJob(jobId) : loaded);
    let confirmedChannels: CronCreatorChannelCheck | undefined;
    if (current && method === "cron.get") {
      const required = resolveCronCreatorReauthorization(current.job);
      if (typeof required === "object") {
        // Limit session reads to visible jobs, then check access again before
        // showing the result. A changed requirement cannot reuse this read.
        confirmedChannels = await context.cron.readCreatorChannels(jobId, required);
        assertCronReadCurrent(options);
        current = accessible(context.cron.getJob(jobId));
      }
    }
    if (!current) {
      respondCronJobNotFound(respond, jobId, scope);
      return;
    }
    return await run(options, { ...current, confirmedChannels });
  });
}
