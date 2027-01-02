import type { FailoverReason } from "../agents/failover/signal.js";
import { operatorRefusalGuidance, type OperatorRefusalCause } from "../gateway/operator-refusal.js";
import type {
  CronFailureNotificationDetail,
  CronJob,
  CronStoredJob,
  CronTriggerFailureCode,
} from "./types.js";

const GENERIC_FAILURE_DETAIL = "Check automation history for details.";
const CHECK_WHERE_RUN_STOPPED = "Check automation history to see where it stopped.";
const EXECUTION_DEADLINE_DETAIL = "The automation ran out of time.";

const CLASSIFIED_FAILURE_DETAIL: Record<
  FailoverReason,
  readonly [cause: string, ...guidance: string[]] | undefined
> = {
  auth: ["OpenClaw couldn’t sign in to the model provider."],
  auth_permanent: [
    "OpenClaw didn’t have the access this automation needed.",
    GENERIC_FAILURE_DETAIL,
  ],
  format: ["OpenClaw couldn’t get a usable reply.", GENERIC_FAILURE_DETAIL],
  rate_limit: ["A rate limit interrupted the model request."],
  overloaded: ["The model wasn’t available to finish this run.", CHECK_WHERE_RUN_STOPPED],
  billing: [
    "The model provider reported a billing problem.",
    "Ask the provider account owner to check billing.",
  ],
  server_error: ["A service error interrupted the automation.", CHECK_WHERE_RUN_STOPPED],
  route_unavailable: [
    "The configured connection couldn’t serve this model.",
    "Choose another model in Automations.",
  ],
  timeout: ["The run was interrupted before it finished."],
  tls_certificate: [
    "OpenClaw couldn’t verify the model provider’s security certificate.",
    GENERIC_FAILURE_DETAIL,
  ],
  context_overflow: [
    "The input was too large for the model.",
    "In Automations, choose a model that supports larger inputs.",
  ],
  model_not_found: [
    "OpenClaw couldn’t use this automation’s model.",
    "In Automations, check this automation’s model and choose an available one.",
  ],
  session_expired: [
    "OpenClaw couldn’t continue the session this automation uses.",
    GENERIC_FAILURE_DETAIL,
  ],
  empty_response: ["OpenClaw didn’t get a reply from this run.", GENERIC_FAILURE_DETAIL],
  no_error_details: ["The run failed without reporting a cause.", GENERIC_FAILURE_DETAIL],
  unclassified: undefined,
  unknown: undefined,
};

const CONVERSATION_MODEL_GUIDANCE: Partial<Record<FailoverReason, string>> = {
  route_unavailable: "In the conversation this automation uses, choose another model.",
  context_overflow:
    "In the conversation this automation uses, choose a model that supports larger inputs.",
  model_not_found: "In the conversation this automation uses, choose an available model.",
};

const AGENT_STALL_RECOVERY_GUIDANCE: Record<string, string[]> = {
  blocked_tool_call: [
    "The agent was blocked waiting on a tool call that made no progress.",
    "Review the tool's permissions and any blocked invocation, then rerun the automation.",
  ],
  stalled_agent_run: [
    "The agent run made no recoverable progress.",
    "Review the chat for this run for a loop or ambiguous instruction, then rerun with a narrower task if needed.",
  ],
  semantic_stall: [
    "The agent made no semantic progress before the stall deadline.",
    "Review the chat for this run and simplify the task, then rerun.",
  ],
  execution_deadline: [
    "The run exceeded its execution deadline.",
    "Raise the automation's execution timeout or simplify the task, then rerun.",
  ],
};

const AGENT_STALL_GENERIC_GUIDANCE = [
  "The agent run was stopped because its session became stuck.",
  "Check the automation history for details, then rerun if appropriate.",
];

const SCRIPT_FAILURE_COPY = {
  aborted: "was aborted",
  invalid_input: "received invalid input",
  runtime_unavailable: "runtime is unavailable",
  timeout: "timed out",
  output_limit_exceeded: "exceeded its output limit",
  snapshot_limit_exceeded: "exceeded its state limit",
  internal_error: "failed internally",
  tool_budget_exceeded: "exceeded its tool budget",
} satisfies Record<Exclude<CronTriggerFailureCode, "plugin_reload_failed">, string>;

export const ONE_TIME_RENEWAL_STEP =
  "After saving, enable this one-time automation again for one fresh attempt. To run it later, choose a future time before enabling it.";

export function cronFailureDetailLines(
  errorReason: FailoverReason | undefined,
  failureNotificationDetail?: CronFailureNotificationDetail,
  options: {
    latestRun?: boolean;
    modelTarget?: "automation" | "conversation";
    nextRunShown?: boolean;
    legacySetupTimeout?: boolean;
    endedOneTime?: boolean;
  } = {},
): readonly string[] {
  const schedulerDeadline = failureNotificationDetail?.kind === "scheduler-execution-deadline";
  if (
    errorReason === "timeout" &&
    failureNotificationDetail?.kind === "command-timeout" &&
    failureNotificationDetail.mode === "wall-clock"
  ) {
    return [EXECUTION_DEADLINE_DETAIL];
  }
  if (schedulerDeadline || errorReason) {
    const confirmedDeadline =
      schedulerDeadline ||
      (errorReason === "timeout" &&
        failureNotificationDetail?.kind === "agent-stall" &&
        failureNotificationDetail.classification === "execution_deadline");
    const detail = confirmedDeadline
      ? ([EXECUTION_DEADLINE_DETAIL, CHECK_WHERE_RUN_STOPPED] as const)
      : errorReason && CLASSIFIED_FAILURE_DETAIL[errorReason];
    if (!detail) {
      return [GENERIC_FAILURE_DETAIL];
    }
    const [cause, ...guidance] = detail;
    if (
      !confirmedDeadline &&
      ((errorReason === "rate_limit" && !options.nextRunShown) ||
        (errorReason === "timeout" && !options.legacySetupTimeout))
    ) {
      guidance.push(CHECK_WHERE_RUN_STOPPED);
    }
    // Only modern model causes participate in the streak qualifier. Keep the
    // older structured command, script and stall detail paths as written.
    const latestRun = options.latestRun && (confirmedDeadline || !failureNotificationDetail);
    const conversationGuidance =
      errorReason && !failureNotificationDetail && options.modelTarget === "conversation"
        ? CONVERSATION_MODEL_GUIDANCE[errorReason]
        : undefined;
    return [
      latestRun ? `Latest run: ${cause}` : cause,
      ...(conversationGuidance ? [conversationGuidance] : guidance),
    ];
  }
  if (!failureNotificationDetail) {
    return [GENERIC_FAILURE_DETAIL];
  }
  if (failureNotificationDetail.kind === "human-owner-unavailable") {
    return failureNotificationDetail.catalogUnavailable
      ? [
          "The Gateway could not check the automation's owner. Wait until the Gateway is ready and try again.",
        ]
      : ["Ask an administrator to review the owner on the Automations page."];
  }
  if (failureNotificationDetail.kind === "sender-not-owner") {
    return [
      "The person who set it up is no longer a Gateway owner.",
      `Add them back to commands.ownerAllowFrom. ${options.endedOneTime ? "Then use Run Now." : "It then runs again by itself."}`,
    ];
  }
  if (failureNotificationDetail.kind === "invalid-target") {
    return [
      "Cause: invalid automation target. Update agentId or sessionTarget before re-enabling.",
    ];
  }
  if (failureNotificationDetail.kind === "missing-creator-channel") {
    const lines = [
      "OpenClaw doesn't know which chat channel this automation belongs to.",
      "In the chat where you created it, ask the agent to save this automation's tools again.",
    ];
    if (options.endedOneTime) {
      lines.push(ONE_TIME_RENEWAL_STEP);
    }
    return lines;
  }
  if (failureNotificationDetail.kind === "command-exit") {
    return [`Cause: command exited with code ${failureNotificationDetail.exitCode}`];
  }
  if (failureNotificationDetail.kind === "command-timeout") {
    return [
      failureNotificationDetail.mode === "wall-clock"
        ? "Cause: command timed out"
        : "Cause: command stopped after producing no output",
    ];
  }
  if (failureNotificationDetail.kind === "token-budget") {
    return [
      `Cause: the run reached its token budget of ${failureNotificationDetail.tokenBudget.toLocaleString("en-US")} tokens.`,
      "To let it do more, raise the budget in this automation’s Advanced settings.",
    ];
  }
  if (failureNotificationDetail.kind === "agent-stall") {
    const { classification } = failureNotificationDetail;
    const guidance = AGENT_STALL_RECOVERY_GUIDANCE[classification] ?? AGENT_STALL_GENERIC_GUIDANCE;
    return [`Cause: ${classification}`, ...guidance];
  }
  const label =
    failureNotificationDetail.source === "payload" ? "automation script" : "trigger script";
  if (failureNotificationDetail.code === "plugin_reload_failed") {
    return [
      "Cause: tools could not be refreshed after a plugin reload.",
      `The ${label} did not run. Automatic setup recovery failed.`,
      "Check automation history and plugin status, then retry the automation.",
    ];
  }
  return [`Cause: ${label} ${SCRIPT_FAILURE_COPY[failureNotificationDetail.code]}`];
}

const OWNER_ACCESS_ENDED =
  "The owner no longer has access. Restore their access, or have an administrator take it over on the Automations page.";

const OWNER_REFUSAL_DETAIL: Partial<Record<OperatorRefusalCause, string>> = {
  "role-denies":
    "The owner's role no longer allows this automation. Ask a Gateway administrator to change the role or take it over on the Automations page.",
  "channel-access-ended":
    "The owner can no longer message this bot. Let them message it again, or have an administrator take it over or change its task on the Automations page.",
  "requester-access-ended": OWNER_ACCESS_ENDED,
  "sign-in-ended": OWNER_ACCESS_ENDED,
};

const ENDED_ACCESS_RECREATE =
  "The owner no longer has access. Restore their access, or create this automation again from your own chat.";

const RECREATE_REFUSAL_DETAIL: Partial<Record<OperatorRefusalCause, string>> = {
  "role-denies":
    "The owner's role no longer allows this automation. Ask a Gateway administrator to change the role, or create this automation again from your own chat.",
  "channel-access-ended":
    "The owner can no longer message this bot. Let them message it again, or create this automation again from your own chat.",
  "requester-access-ended": ENDED_ACCESS_RECREATE,
  "sign-in-ended": ENDED_ACCESS_RECREATE,
  "automation-owner-removed":
    "The automation's human owner no longer exists. Create this automation again from your own chat.",
  "automation-owner-unrecorded":
    "The automation's human owner is not recorded. Create this automation again from your own chat.",
};

export function cronRefusalDetail(
  cause: OperatorRefusalCause,
  job: CronJob & Partial<Pick<CronStoredJob, "runtimeAuthority" | "streamSandbox">>,
): string {
  const details =
    job.runtimeAuthority || job.streamSandbox || job.streamExecutionHost === "sandbox"
      ? RECREATE_REFUSAL_DETAIL
      : OWNER_REFUSAL_DETAIL;
  return details[cause] ?? operatorRefusalGuidance(cause);
}
