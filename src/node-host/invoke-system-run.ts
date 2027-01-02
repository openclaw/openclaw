import crypto from "node:crypto";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  normalizeLowercaseStringOrEmpty,
  normalizeOptionalString,
  readNonBlankString,
} from "@openclaw/normalization-core/string-coerce";
import { sliceUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { NodePermissionDetails } from "../../packages/gateway-protocol/src/node-permissions.js";
import { validateSystemRunExecutionContext } from "../../packages/gateway-protocol/src/system-run-execution-context.js";
import type { OpenClawConfig } from "../config/types.openclaw.js";
import { describeInterpreterInlineEval } from "../infra/command-analysis/inline-eval.js";
import {
  detectInlineEvalInSegments,
  segmentsForInspection,
} from "../infra/command-analysis/risks.js";
import { createDedupeCache } from "../infra/dedupe.js";
import {
  buildAllowlistEntryMatchKey,
  findExactCommandDurableExecApproval,
} from "../infra/exec-approvals-allow-always.js";
import { assertCurrentUsageAuthorization } from "../infra/exec-approvals-authorization.kernel.js";
import {
  analyzeArgvCommand,
  commitExecAuthorizationLocked,
  createExecApprovalPolicySnapshot,
  execApprovalRenewalHint,
  hasDurableExecApproval,
  isExecApprovalPolicySnapshotCurrent,
  matchAllowlist,
  readExecApprovalsSnapshotAsync,
  maxAsk,
  minSecurity,
  resolveApprovalAuditTrustPath,
  resolveAllowAlwaysPersistenceDecision,
  resolveExecApprovalsLocked,
  type ExecApprovalUsageAuthorization,
  type AllowAlwaysPattern,
  type SystemRunApprovalPlan,
} from "../infra/exec-approvals.js";
import { planExecAuthorization } from "../infra/exec-authorization-plan.js";
import { resolveUnpinnedAutoApprovalEligibility } from "../infra/exec-auto-approval-eligibility.js";
import {
  EXEC_AUTO_REVIEW_DENIAL_GUIDANCE,
  EXEC_AUTO_REVIEW_SHELL_STARTUP_WARNING,
  formatExecAutoReviewAssessment,
  resolveExecAutoReviewDecision,
} from "../infra/exec-auto-review.js";
import {
  requestExecHostViaSocket,
  readExecHostApprovalFormats,
  type ExecHostDeadline,
  type ExecHostRequest,
  type ExecHostRunResult,
} from "../infra/exec-host.js";
import { resolveExecSafeBinRuntimePolicy } from "../infra/exec-safe-bin-runtime-policy.js";
import {
  hasPosixShellStartupBeforeInlineCommand,
  isBlockedShellWrapperCommand,
  isShellWrapperInvocation,
  resolveShellWrapperTransportArgv,
} from "../infra/exec-wrapper-resolution.js";
import {
  inspectHostExecEnvOverrides,
  sanitizeHostExecEnv,
  sanitizeSystemRunEnvOverrides,
  withHostExecInheritedEnvOmitted,
} from "../infra/host-env-security.js";
import { buildExecRoutingEnv, SUBAGENT_EXEC_ENV_VAR } from "../infra/openclaw-exec-env.js";
import { resolvePowerShellFileOperand } from "../infra/shell-inline-command.js";
import { extractShellWrapperInlineCommand } from "../infra/shell-wrapper-resolution.js";
import {
  APPROVAL_SCRIPT_OPERAND_DRIFT_DENIED_MESSAGE,
  prepareSystemRunExecutableIdentityBinding,
  prepareSystemRunMutableFileBinding,
  type SystemRunMutableFileBinding,
} from "../infra/system-run-approval-binding.js";
import { macCompanionProbeFailure } from "../infra/system-run-approval-context.js";
import { normalizeSystemRunApprovalPlan } from "../infra/system-run-approval-plan.js";
import { formatExecCommand, resolveSystemRunCommandRequest } from "../infra/system-run-command.js";
import {
  APPROVAL_CWD_DRIFT_DENIED_MESSAGE,
  captureApprovedCwdSnapshot,
} from "../infra/system-run-cwd-binding.js";
import { logWarn } from "../logger.js";
import {
  evaluateSystemRunPolicy,
  resolveExecApprovalDecision,
  resolveNodeExecConfigPolicy,
} from "./exec-policy.js";
import { carriesLoginPath, type runCommand } from "./invoke-run-command.js";
import {
  applyOutputTruncation,
  evaluateSystemRunAllowlist,
  resolvePlannedAllowlistArgv,
  resolvePosixShellPayload,
  resolveSystemRunExecArgv,
  resolveWindowsLiteralSegment,
} from "./invoke-system-run-allowlist.js";
import {
  normalizeDeniedReason,
  sendSystemRunDenied,
  type SystemRunDeniedReason,
  type SystemRunInvokeResult,
} from "./invoke-system-run-denied.js";
import {
  buildEnvOverrideRejectionMessage,
  getEnvAssignmentError,
  hardenApprovedExecutionPaths,
  type SystemRunReceiver,
  matchSystemRunLaunchers,
  resolveSystemRunFiles,
  reviewedFileRequirement,
  shellIdentitySegments,
  revalidateApprovedExecutionPaths,
} from "./invoke-system-run-plan.js";
import type { ExecEventPayload, RunResult, SystemRunParams } from "./invoke-types.js";
import type { SkillBinsProvider } from "./runtime-skill-bins.js";

const OUTPUT_EVENT_TAIL = 20_000;

type SystemRunExecutionContext = SystemRunParsePhase["execution"];

type SystemRunParsePhase = NonNullable<Awaited<ReturnType<typeof parseSystemRunPhase>>>;
type SystemRunPolicyPhase = NonNullable<Awaited<ReturnType<typeof evaluateSystemRunPolicyPhase>>>;

const safeBinTrustedDirWarningCache = createDedupeCache({
  ttlMs: 0,
  maxSize: 4096,
});
const APPROVAL_SCRIPT_OPERAND_BINDING_DENIED_MESSAGE =
  "SYSTEM_RUN_DENIED: approval missing script operand binding";
const APPROVAL_CHANGED_DENIED_MESSAGE = "SYSTEM_RUN_DENIED: exec approval changed before execution";
const APPROVAL_STATE_WRITE_FAILED_MESSAGE =
  "SYSTEM_RUN_DENIED: approval state could not be persisted";

function warnWritableTrustedDirOnce(message: string): void {
  if (safeBinTrustedDirWarningCache.check(message)) {
    return;
  }
  logWarn(message);
}

export async function resolveEffectiveSystemRunExecPolicy(params: {
  cfg: OpenClawConfig;
  agentId: string | undefined;
  requireSocket: boolean;
}) {
  const modePolicy = resolveNodeExecConfigPolicy(params);
  const { agentExec, globalExec } = modePolicy;
  const approvals = await resolveExecApprovalsLocked(params.agentId, {
    security: modePolicy.security,
    ask: modePolicy.ask,
    requireSocket: params.requireSocket,
  });
  return {
    agentExec,
    globalExec,
    approvals,
    security: minSecurity(modePolicy.security, approvals.agent.security),
    ask: maxAsk(modePolicy.ask, approvals.agent.ask),
    autoReview: modePolicy.autoReview,
  };
}

type HandleSystemRunInvokeOptions = {
  params: SystemRunParams;
  skillBins: SkillBinsProvider;
  deadline?: ExecHostDeadline;
  signal?: AbortSignal;
  runCommand: typeof runCommand;
  sendNodeEvent?: (event: string, payload: ExecEventPayload) => Promise<void>;
  sendInvokeResult: (result: SystemRunInvokeResult) => Promise<void>;
  preferMacAppExecHost: boolean;
};

async function sendSystemRunCompleted(
  opts: Pick<HandleSystemRunInvokeOptions, "sendNodeEvent" | "sendInvokeResult">,
  execution: SystemRunExecutionContext,
  result: ExecHostRunResult | RunResult,
  payloadJSON: string,
) {
  if (opts.sendNodeEvent) {
    const combined = [result.stdout, result.stderr, result.error].filter(Boolean).join("\n");
    const trimmed = combined.trim();
    await opts.sendNodeEvent("exec.finished", {
      sessionKey: execution.sessionKey,
      runId: execution.runId,
      host: "node",
      command: execution.commandText,
      exitCode: result.exitCode ?? undefined,
      timedOut: result.timedOut,
      success: result.success,
      output: !trimmed
        ? combined
        : trimmed.length <= OUTPUT_EVENT_TAIL
          ? trimmed
          : `... (truncated) ${sliceUtf16Safe(trimmed, trimmed.length - OUTPUT_EVENT_TAIL)}`,
      suppressNotifyOnExit: execution.suppressNotifyOnExit,
    });
  }
  await opts.sendInvokeResult({
    ok: true,
    payloadJSON,
  });
}

function argvArraysMatch(left: readonly string[] | undefined, right: readonly string[]): boolean {
  return (
    left !== undefined &&
    left.length === right.length &&
    left.every((entry, index) => entry === right[index])
  );
}

async function parseSystemRunPhase(opts: HandleSystemRunInvokeOptions) {
  const invalid = async (message: string) => {
    await opts.sendInvokeResult({ ok: false, error: { code: "INVALID_REQUEST", message } });
    return null;
  };
  const command = resolveSystemRunCommandRequest({
    command: opts.params.command,
    rawCommand: opts.params.rawCommand,
  });
  if (!command.ok) {
    return invalid(command.message);
  }
  if (command.argv.length === 0) {
    return invalid("command required");
  }

  const shellWrapperInvocation = isShellWrapperInvocation(command.argv);
  const commandText = command.commandText;
  const plan = opts.params.systemRunPlan;
  const restrictedPlan = isRecord(plan) && "allowlist" in plan;
  const approvalPlan =
    plan === undefined
      ? null
      : normalizeSystemRunApprovalPlan(restrictedPlan ? plan.allowlist : plan);
  if (plan !== undefined && (!approvalPlan || (restrictedPlan && Object.keys(plan).length !== 1))) {
    return invalid("systemRunPlan invalid");
  }
  const agentId = normalizeOptionalString(opts.params.agentId);
  const requestedSessionKey = normalizeOptionalString(opts.params.sessionKey);
  const sessionKey = requestedSessionKey ?? "node";
  const runId = normalizeOptionalString(opts.params.runId) ?? crypto.randomUUID();
  const suppressNotifyOnExit = opts.params.suppressNotifyOnExit === true;
  const restrictedFallback = opts.params.approvalSource === "ask-fallback-allowlist";
  const approvalSource = restrictedFallback ? "ask-fallback" : opts.params.approvalSource;
  if (
    approvalSource != null &&
    approvalSource !== "ask-fallback" &&
    approvalSource !== "auto-review"
  ) {
    return invalid("approvalSource invalid");
  }
  const approvalDecision = resolveExecApprovalDecision(opts.params.approvalDecision);
  const approved = opts.params.approved === true;
  if (
    approvalSource != null &&
    (opts.params.approved !== undefined || opts.params.approvalDecision !== undefined)
  ) {
    return invalid("approvalSource cannot be combined with explicit approval");
  }
  const explicitApproval = approved || approvalDecision !== null;
  if (restrictedPlan && (explicitApproval || approvalSource != null)) {
    return invalid("allowlist plan cannot be combined with approval");
  }
  const forwardedDelayedApproval = approvalSource === "auto-review" || explicitApproval;
  const requiresExplicitCwd = approvalSource != null || explicitApproval;
  const cwd =
    readNonBlankString(opts.params.cwd) ??
    (approvalPlan?.cwd && !requiresExplicitCwd ? process.cwd() : undefined);
  if (
    approvalPlan &&
    (!argvArraysMatch(approvalPlan.argv, command.argv) || approvalPlan.cwd !== (cwd ?? null))
  ) {
    return invalid("command and cwd must match systemRunPlan");
  }
  if (requiresExplicitCwd) {
    const planMatchesRequest =
      approvalPlan !== null &&
      approvalPlan.cwd !== null &&
      approvalPlan.commandText === commandText &&
      normalizeOptionalString(approvalPlan.agentId) === agentId &&
      normalizeOptionalString(approvalPlan.sessionKey) === requestedSessionKey;
    if (!planMatchesRequest) {
      return invalid(
        approvalSource != null
          ? "approvalSource requires matching systemRunPlan"
          : "explicit approval requires matching systemRunPlan",
      );
    }
  }
  const delayedApprovalPolicySnapshot = forwardedDelayedApproval
    ? (approvalPlan?.policySnapshot ?? null)
    : null;
  if (forwardedDelayedApproval && !delayedApprovalPolicySnapshot) {
    return invalid("delayed approval requires a prepared policy snapshot");
  }
  const assignmentError = getEnvAssignmentError(command.argv);
  if (assignmentError) {
    return invalid(assignmentError);
  }
  const envOverrideDiagnostics = inspectHostExecEnvOverrides({
    overrides: opts.params.env ?? undefined,
    blockPathOverrides: true,
  });
  if (
    envOverrideDiagnostics.rejectedOverrideBlockedKeys.length > 0 ||
    envOverrideDiagnostics.rejectedOverrideInvalidKeys.length > 0
  ) {
    return invalid(buildEnvOverrideRejectionMessage(envOverrideDiagnostics));
  }
  const envOverrides = sanitizeSystemRunEnvOverrides({
    overrides: opts.params.env ?? undefined,
    shellWrapper: shellWrapperInvocation,
  });
  if (
    opts.params.executionContext !== undefined &&
    (opts.preferMacAppExecHost || !validateSystemRunExecutionContext(opts.params.executionContext))
  ) {
    return invalid("executionContext invalid or unsupported");
  }
  const env = withHostExecInheritedEnvOmitted(
    opts.params.executionContext ? ["OPENCLAW_CHANNEL_CONTEXT", SUBAGENT_EXEC_ENV_VAR] : [],
    () =>
      sanitizeHostExecEnv({
        overrides: envOverrides,
        blockPathOverrides: true,
      }),
  );
  const validatedApprovalSource: ExecHostRequest["approvalSource"] = approvalSource ?? undefined;
  const execution = { sessionKey, runId, commandText, suppressNotifyOnExit };
  return {
    argv: command.argv,
    shellPayload: command.shellPayload,
    shellWrapperInvocation,
    commandText,
    approvalPlan,
    agentId,
    sessionKey,
    runId,
    execution,
    deny: (
      message: string,
      reason?: SystemRunDeniedReason,
      permissionDetails?: NodePermissionDetails,
    ): Promise<null> => sendSystemRunDenied(opts, execution, message, reason, permissionDetails),
    approvalDecision,
    approvalSource: validatedApprovalSource,
    requireNodeAllowlist:
      restrictedFallback ||
      restrictedPlan ||
      opts.params.requireNodeAllowlist === true ||
      (isRecord(plan) && plan.requireNodeAllowlist === true),
    delayedApprovalPolicySnapshot,
    envOverrides,
    env: { ...env, ...buildExecRoutingEnv(opts.params.executionContext) },
    cwd,
    timeoutMs: opts.params.timeoutMs ?? undefined,
    needsScreenRecording: opts.params.needsScreenRecording === true,
    approved,
  };
}

type NodeExecPolicy = Awaited<ReturnType<typeof resolveEffectiveSystemRunExecPolicy>>;
type NodeCommand = Pick<SystemRunParsePhase, "argv" | "cwd" | "env" | "shellPayload">;

async function evaluateNodeCommand(
  parsed: NodeCommand,
  { approvals, agentExec, globalExec }: NodeExecPolicy,
  skillBins: SkillBinsProvider,
  security: NodeExecPolicy["security"],
  delegated: boolean,
) {
  const autoAllowSkills = approvals.agent.autoAllowSkills;
  const { safeBins, safeBinProfiles, trustedSafeBinDirs } = await resolveExecSafeBinRuntimePolicy({
    global: globalExec,
    local: agentExec,
    onWarning: warnWritableTrustedDirOnce,
  });
  const bins = autoAllowSkills ? await skillBins.current() : [];
  const evaluation = await evaluateSystemRunAllowlist({
    shellCommand: parsed.shellPayload,
    argv: parsed.argv,
    approvals,
    security,
    delegated,
    safeBins,
    safeBinProfiles,
    trustedSafeBinDirs,
    cwd: parsed.cwd,
    env: parsed.env,
    skillBins: bins,
    autoAllowSkills,
  });
  const exactCommand =
    security === "allowlist" && parsed.shellPayload && !evaluation.uncertainCwd
      ? findExactCommandDurableExecApproval({
          commandText: formatExecCommand(parsed.argv),
          allowlist: approvals.allowlist,
          commandMarkerOnly: true,
        })
      : undefined;
  return { ...evaluation, exactCommand };
}

function inspectInlineEval({
  authorizationPlan: plan,
  segments,
}: Awaited<ReturnType<typeof evaluateNodeCommand>>) {
  return plan && !plan.ok && plan.inspection === "incomplete"
    ? "a shell command that could not be fully inspected"
    : detectInlineEvalInSegments(segments);
}

async function evaluateSystemRunPolicyPhase(
  opts: HandleSystemRunInvokeOptions,
  parsed: SystemRunParsePhase,
) {
  const cfg = (await import("../config/config.js")).getRuntimeConfig();
  const effectivePolicy = await resolveEffectiveSystemRunExecPolicy({
    cfg,
    agentId: parsed.agentId,
    requireSocket: opts.preferMacAppExecHost,
  });
  const { agentExec, globalExec, approvals } = effectivePolicy;
  const currentPolicySnapshot = createExecApprovalPolicySnapshot({
    file: approvals.file,
    agentId: parsed.agentId,
  });
  if (
    parsed.delayedApprovalPolicySnapshot &&
    !isExecApprovalPolicySnapshotCurrent(
      parsed.delayedApprovalPolicySnapshot,
      currentPolicySnapshot,
    )
  ) {
    return parsed.deny("SYSTEM_RUN_DENIED: exec approval policy changed; request approval again");
  }
  const evaluationPolicySnapshot = parsed.delayedApprovalPolicySnapshot ?? currentPolicySnapshot;
  const { requireNodeAllowlist } = parsed;
  const baseSecurity = requireNodeAllowlist
    ? minSecurity(effectivePolicy.security, "allowlist")
    : effectivePolicy.security;
  const fallbackRequest = parsed.approvalSource === "ask-fallback";
  const security = fallbackRequest
    ? minSecurity(baseSecurity, approvals.agent.askFallback)
    : baseSecurity;
  const ask = fallbackRequest ? "off" : effectivePolicy.ask;
  const allowlistEvaluation = await evaluateNodeCommand(
    parsed,
    effectivePolicy,
    opts.skillBins,
    security,
    opts.preferMacAppExecHost,
  );
  const {
    allowlistMatches,
    allowlistAuthorizationSatisfied,
    segments,
    segmentAllowlistEntries,
    segmentSatisfiedBy,
  } = allowlistEvaluation;
  let { analysisOk, allowlistSatisfied } = allowlistEvaluation;
  const strictInlineEval =
    agentExec?.strictInlineEval === true || cfg.tools?.exec?.strictInlineEval === true;
  const inspectionSegments = segmentsForInspection(segments);
  const inlineEvalHit = strictInlineEval ? inspectInlineEval(allowlistEvaluation) : null;
  const isWindows = process.platform === "win32";
  const cmdDetectionArgv = resolveShellWrapperTransportArgv(parsed.argv) ?? parsed.argv;
  const cmdBase = normalizeLowercaseStringOrEmpty(
    path.win32.basename(cmdDetectionArgv[0]?.trim() ?? ""),
  );
  const cmdInvocation = cmdBase === "cmd.exe" || cmdBase === "cmd";
  const matchingCommand =
    allowlistEvaluation.exactCommand ??
    findExactCommandDurableExecApproval({
      allowlist: approvals.allowlist,
      commandText: allowlistEvaluation.uncertainCwd ? undefined : parsed.commandText,
    });
  const durableApprovalSatisfied =
    Boolean(matchingCommand) || hasDurableExecApproval({ analysisOk, segmentAllowlistEntries });
  const inlineEvalExecutableTrusted =
    inlineEvalHit !== null &&
    segmentAllowlistEntries.some((entry) => entry?.source === "allow-always");
  const forwardedAutoReview = parsed.approvalSource === "auto-review";
  let approvalDecision = forwardedAutoReview ? "allow-once" : parsed.approvalDecision;
  let approvalGrantSource: "explicit-approval" | "auto-review" | null = forwardedAutoReview
    ? "auto-review"
    : parsed.approved || approvalDecision !== null
      ? "explicit-approval"
      : null;
  const evaluatePolicy = (approved: boolean) =>
    evaluateSystemRunPolicy({
      security,
      ask,
      analysisOk,
      allowlistSatisfied,
      durableApprovalSatisfied: durableApprovalSatisfied || inlineEvalExecutableTrusted,
      approvalDecision,
      approved,
      isWindows,
      cmdInvocation,
      shellWrapperInvocation: parsed.shellPayload !== null,
    });
  let policy = evaluatePolicy(parsed.approved);
  let autoReviewDeferredMessage: string | undefined;
  analysisOk = policy.analysisOk;
  allowlistSatisfied = policy.allowlistSatisfied;
  const strictInlineEvalRequiresApproval =
    inlineEvalHit !== null &&
    !policy.approvedByAsk &&
    (policy.allowed ? true : policy.eventReason !== "security=deny");
  if (strictInlineEvalRequiresApproval) {
    return parsed.deny(
      `SYSTEM_RUN_DENIED: approval required (` +
        `${typeof inlineEvalHit === "string" ? inlineEvalHit : describeInterpreterInlineEval(inlineEvalHit)} requires explicit approval in strictInlineEval mode)`,
    );
  }

  let executableBinding: SystemRunMutableFileBinding | undefined;
  if (
    security !== "deny" &&
    (policy.approvedByAsk ||
      fallbackRequest ||
      security === "allowlist" ||
      effectivePolicy.autoReview)
  ) {
    const directFile =
      security === "allowlist" &&
      !parsed.approvalPlan &&
      parsed.shellPayload === null &&
      resolvePowerShellFileOperand(segments[0]?.resolution?.effectiveArgv ?? parsed.argv);
    const prepared = directFile
      ? await prepareSystemRunMutableFileBinding({
          command: { kind: "segments", segments, shellCommand: false },
          cwd: parsed.cwd,
          env: parsed.env,
        })
      : await prepareSystemRunExecutableIdentityBinding({
          reviewedNodePlan: policy.approvedByAsk ? parsed.approvalPlan : undefined,
          segments:
            policy.approvedByAsk && parsed.shellPayload
              ? shellIdentitySegments(inspectionSegments, parsed.argv)
              : inspectionSegments,
          cwd: parsed.cwd,
          env: parsed.env,
          shellCommand: parsed.shellPayload !== null,
        });
    if (!prepared.ok) {
      return parsed.deny(prepared.message);
    }
    executableBinding = prepared.binding;
  }

  if (!policy.allowed) {
    const autoReviewBlockedByShellStartup = inspectionSegments.some((segment) =>
      hasPosixShellStartupBeforeInlineCommand(segment.argv),
    );
    const autoReviewEligibility = resolveUnpinnedAutoApprovalEligibility({
      authorizationPlan: await planExecAuthorization({
        analysis: await analyzeArgvCommand({ argv: parsed.argv, cwd: parsed.cwd, env: parsed.env }),
        command: parsed.commandText,
        cwd: parsed.cwd,
        env: parsed.env,
      }),
      binding: executableBinding,
    });
    if (effectivePolicy.autoReview && ask !== "always") {
      if (autoReviewBlockedByShellStartup) {
        autoReviewDeferredMessage = `${policy.errorMessage} (${EXEC_AUTO_REVIEW_SHELL_STARTUP_WARNING})`;
      } else if (!autoReviewEligibility.eligible) {
        autoReviewDeferredMessage = `${policy.errorMessage} (${autoReviewEligibility.reason})`;
      }
    }
    const [autoReviewSegment] = segments;
    const directAutoReviewArgvMatchesRequest =
      parsed.shellPayload !== null || argvArraysMatch(autoReviewSegment?.argv, parsed.argv);
    const autoReviewArgv =
      segments.length === 1 &&
      autoReviewSegment !== undefined &&
      autoReviewSegment.resolution?.policyBlocked !== true &&
      !isBlockedShellWrapperCommand(autoReviewSegment.argv) &&
      directAutoReviewArgvMatchesRequest &&
      (parsed.shellPayload === null ||
        (autoReviewSegment.raw !== undefined &&
          autoReviewSegment.raw.trim() === parsed.shellPayload.trim()))
        ? autoReviewSegment.argv
        : undefined;
    const canAutoReviewApprovalMiss =
      !fallbackRequest &&
      !requireNodeAllowlist &&
      effectivePolicy.autoReview &&
      ask !== "always" &&
      analysisOk &&
      autoReviewArgv !== undefined &&
      parsed.approvalPlan !== null &&
      inlineEvalHit === null &&
      !autoReviewBlockedByShellStartup &&
      autoReviewEligibility.eligible &&
      policy.eventReason !== "security=deny";
    if (canAutoReviewApprovalMiss) {
      const reviewer = (
        await import("../agents/exec-auto-reviewer.js")
      ).createModelExecAutoReviewer({
        cfg,
        agentId: parsed.agentId,
        reviewer: agentExec?.reviewer ?? globalExec?.reviewer,
      });
      const decision = await resolveExecAutoReviewDecision(reviewer, {
        command: parsed.commandText,
        argv: autoReviewArgv,
        cwd: parsed.cwd,
        envKeys: Object.keys(parsed.envOverrides ?? {}).toSorted(),
        host: "node",
        reason: policy.eventReason === "allowlist-miss" ? "allowlist-miss" : "approval-required",
        analysis: {
          parsed: analysisOk,
          allowlistMatched: allowlistSatisfied,
          durableApprovalMatched: durableApprovalSatisfied,
          inlineEval: false,
          shellWrapper: parsed.shellWrapperInvocation,
        },
        agent: {
          id: parsed.agentId,
          sessionKey: parsed.sessionKey,
        },
      });
      switch (decision.decision) {
        case "deny":
          return parsed.deny(
            `SYSTEM_RUN_DENIED: auto-review denied (${formatExecAutoReviewAssessment(decision)}): ${decision.rationale}\n${EXEC_AUTO_REVIEW_DENIAL_GUIDANCE}`,
            "auto-review-denied",
          );
        case "ask":
          break;
        case "allow-once": {
          if (decision.risk !== "low" && decision.risk !== "medium") {
            break;
          }
          approvalDecision = "allow-once";
          approvalGrantSource = "auto-review";
          policy = evaluatePolicy(true);
          break;
        }
        default:
          throw new Error("Unsupported exec auto-review decision", {
            cause: decision satisfies never,
          });
      }
      if (!policy.allowed) {
        autoReviewDeferredMessage = `${policy.errorMessage} (exec auto-review deferred to human approval: ${decision.rationale})`;
      }
    }
  }

  if (!policy.allowed) {
    let message = autoReviewDeferredMessage ?? policy.errorMessage;
    if (security === "allowlist" && !allowlistSatisfied && !durableApprovalSatisfied) {
      message += allowlistEvaluation.powerShellRenewal
        ? '\nA saved PowerShell -File rule may omit arguments. Check the job definition. Do not test by dropping arguments. Review the exact command on the same node with the same agent and working directory. Choose "Always allow here" when offered to restore unattended runs.'
        : execApprovalRenewalHint(approvals.allowlist);
    }
    if (
      policy.eventReason === "allowlist-miss" &&
      segments.some((segment) => segment.resolution?.shellLaunch?.loginTransport)
    ) {
      return parsed.deny(
        `${message}. Login startup can change directories. Verify absolute paths for the launcher and script or run directly with an explicit working directory.`,
        policy.eventReason,
      );
    }
    return parsed.deny(message, policy.eventReason);
  }

  if (policy.shellWrapperBlocked && !policy.approvedByAsk && !durableApprovalSatisfied) {
    return parsed.deny("SYSTEM_RUN_DENIED: approval required");
  }
  const exactCommand = policy.approvedByAsk ? undefined : allowlistEvaluation.exactCommand;
  const durableApprovalRequired =
    security === "allowlist" &&
    durableApprovalSatisfied &&
    !policy.approvedByAsk &&
    (!policy.analysisOk ||
      !policy.allowlistSatisfied ||
      Boolean(exactCommand && segmentSatisfiedBy.some((basis) => basis !== "safeBuiltins")));

  const approvalContextBound = policy.approvedByAsk || fallbackRequest;
  const hardenedPaths = await hardenApprovedExecutionPaths({
    approvedByAsk: approvalContextBound,
    argv: parsed.argv,
    shellCommand: parsed.shellPayload,
    cwd: parsed.cwd,
  });
  if (!hardenedPaths.ok) {
    return parsed.deny(hardenedPaths.message);
  }
  if (exactCommand && !argvArraysMatch(hardenedPaths.argv, parsed.argv)) {
    return parsed.deny("SYSTEM_RUN_DENIED: execution plan mismatch", "execution-plan-miss");
  }
  let executionCwd = hardenedPaths.cwd;
  let approvedCwdSnapshot = approvalContextBound ? hardenedPaths.approvedCwdSnapshot : undefined;
  if (
    !approvedCwdSnapshot &&
    (security === "allowlist" || parsed.approvalPlan?.mutableFileOperand)
  ) {
    const capturedCwd = await captureApprovedCwdSnapshot(executionCwd ?? process.cwd());
    if (!capturedCwd.ok) {
      return parsed.deny(capturedCwd.message);
    }
    executionCwd = capturedCwd.snapshot.cwd;
    approvedCwdSnapshot = capturedCwd.snapshot;
  }
  if ((approvalContextBound || security === "allowlist") && !approvedCwdSnapshot) {
    return parsed.deny(APPROVAL_CWD_DRIFT_DENIED_MESSAGE);
  }

  const plannedAllowlistArgv = await resolvePlannedAllowlistArgv({
    security,
    delegated: opts.preferMacAppExecHost,
    shellCommand: parsed.shellPayload,
    policy,
    segments,
    segmentSatisfiedBy,
  });
  if (plannedAllowlistArgv === null) {
    return parsed.deny("SYSTEM_RUN_DENIED: execution plan mismatch", "execution-plan-miss");
  }
  return {
    ...parsed,
    cwd: executionCwd,
    approvalDecision,
    argv: hardenedPaths.argv,
    approvals,
    evaluationPolicySnapshot,
    security,
    ask,
    policy,
    approvalGrantSource,
    durableApprovalSatisfied,
    requiredCommand: durableApprovalRequired ? matchingCommand : undefined,
    requireDurableAllowlistApproval: durableApprovalRequired && !matchingCommand,
    exactCommand,
    strictInlineEval,
    inlineEvalHit,
    allowlistMatches,
    allowlistAuthorizationSatisfied,
    segmentAllowlistEntries: exactCommand ? [] : segmentAllowlistEntries,
    unscopedChildren: allowlistEvaluation.unscopedChildren,
    segments,
    segmentSatisfiedBy,
    authorizationPlan: allowlistEvaluation.authorizationPlan,
    uncertainCwd: allowlistEvaluation.uncertainCwd,
    cwdBoundSegments:
      policy.approvedByAsk || exactCommand ? undefined : allowlistEvaluation.cwdBoundSegments,
    boundScriptSegments:
      policy.approvedByAsk || exactCommand ? undefined : allowlistEvaluation.boundScriptSegments,
    delegated:
      opts.preferMacAppExecHost &&
      (security === "allowlist" ||
        policy.approvedByAsk ||
        Boolean(parsed.approvalPlan?.mutableFileOperand)),
    plannedAllowlistArgv: plannedAllowlistArgv ?? undefined,
    isWindows,
    approvedCwdSnapshot,
    executableBinding,
  };
}

async function revalidateSystemRunApprovedPathBindings(
  phase: SystemRunPolicyPhase,
  previous?: SystemRunApprovalPlan["mutableFileOperand"],
) {
  const failure = await revalidateApprovedExecutionPaths({
    cwd: phase.cwd,
    approvedCwdSnapshot: phase.approvedCwdSnapshot,
    executableBinding: phase.executableBinding,
  });
  if (failure) {
    logWarn(`security: system.run approval ${failure.kind} drift blocked (runId=${phase.runId})`);
    return phase.deny(failure.message);
  }
  const expected = phase.approvalPlan?.mutableFileOperand ?? previous;
  const bindOperand =
    phase.approvalPlan !== null &&
    (Boolean(expected) ||
      phase.policy.approvedByAsk ||
      phase.approvalSource !== undefined ||
      phase.security === "allowlist");
  if (!bindOperand && phase.security !== "allowlist" && !phase.policy.approvedByAsk) {
    return {
      ok: true as const,
      snapshot: null,
      reviewedExecutables: undefined,
      reviewedScript: undefined,
      reviewedDirectory: false,
      receivers: undefined,
      windowsExecutable: undefined,
      boundArgv: undefined,
      originalLookup: undefined,
      guardStartup: false,
      guardLogin: false,
      unguardedLogin: false,
      delegatedBuiltin: false,
    };
  }
  const files = await resolveSystemRunFiles({
    delegated: phase.delegated,
    exactCommand: phase.exactCommand,
    argv: phase.argv,
    cwd: phase.cwd,
    shellCommand: phase.shellPayload,
    env: phase.env,
    bindOperand,
    literalWindowsDispatch: Boolean(
      resolveWindowsLiteralSegment({
        ...phase,
        shellCommand: phase.shellPayload,
      }),
    ),
    plannedAllowlistArgv: phase.plannedAllowlistArgv,
    bindLaunchDirectory: bindOperand && Boolean(expected || phase.cwdBoundSegments?.size),
    approvedCwdSnapshot: phase.approvedCwdSnapshot,
    reviewed: phase.policy.approvedByAsk,
    segmentAllowlistEntries: phase.segmentAllowlistEntries,
    cwdBoundSegments: phase.cwdBoundSegments,
    boundScriptSegments: phase.boundScriptSegments,
    authorizationPlan: phase.authorizationPlan,
  });
  if (!files.ok) {
    return phase.deny(files.message);
  }
  if (
    (bindOperand || previous !== undefined) &&
    (expected?.argvIndex !== files.snapshot?.argvIndex ||
      expected?.path !== files.snapshot?.path ||
      expected?.sha256 !== files.snapshot?.sha256)
  ) {
    if (files.shellBound) {
      return phase.deny(
        "SYSTEM_RUN_DENIED: the shell, working directory or script operand changed before execution or the plan lacks its identity. Prepare the command again with the intended absolute executable path and working directory.",
      );
    }
    return phase.deny(
      expected
        ? APPROVAL_SCRIPT_OPERAND_DRIFT_DENIED_MESSAGE
        : APPROVAL_SCRIPT_OPERAND_BINDING_DENIED_MESSAGE,
    );
  }
  return files;
}

type PreparedLaunchers = {
  receivers?: readonly SystemRunReceiver[];
  boundArgv?: string[];
  guardStartup?: boolean;
  guardLogin?: boolean;
};

async function resolveLauncherAccess(
  command: NodeCommand &
    Pick<
      SystemRunPolicyPhase,
      | "cwdBoundSegments"
      | "boundScriptSegments"
      | "segmentAllowlistEntries"
      | "unscopedChildren"
      | "exactCommand"
    >,
  prepared: PreparedLaunchers,
  execArgv: string[],
  allowlist: NodeExecPolicy["approvals"]["allowlist"],
  delegated: boolean,
  reviewed = false,
) {
  const inspect = (argv: string[]) =>
    argvArraysMatch(argv, command.argv)
      ? { ok: true as const, ...prepared }
      : resolveSystemRunFiles({
          argv,
          shellCommand: command.shellPayload && extractShellWrapperInlineCommand(argv),
          cwdBoundSegments: command.cwdBoundSegments,
          exactCommand: command.exactCommand,
          boundScriptSegments: command.boundScriptSegments,
          segmentAllowlistEntries: command.segmentAllowlistEntries,
          cwd: command.cwd,
          env: command.env,
          bindOperand: false,
          reviewed,
          delegated,
        });
  const rendered = await inspect(execArgv);
  if (!rendered.ok) {
    return rendered;
  }
  const argv = rendered.boundArgv ?? execArgv;
  if (command.exactCommand && !argvArraysMatch(argv, command.argv)) {
    return { ok: false as const, message: "SYSTEM_RUN_DENIED: execution plan mismatch" };
  }
  const files = argvArraysMatch(argv, execArgv) ? rendered : await inspect(argv);
  if (!files.ok) {
    return files;
  }
  return {
    ok: true as const,
    argv,
    guardStartup: files.guardStartup || prepared.guardStartup,
    guardLogin: files.guardLogin || prepared.guardLogin,
    launcher:
      command.exactCommand && files.receivers?.length
        ? {
            matches: [command.exactCommand],
            satisfied: true,
            guardStartup: false,
            patterns: [],
            reusable: false,
            canSaveChildren: false,
          }
        : files.receivers?.length && command.shellPayload
          ? matchSystemRunLaunchers(
              files.receivers,
              allowlist,
              command.unscopedChildren,
              command.cwd,
            )
          : undefined,
  };
}

export function mergeLauncherPatterns(
  patterns: readonly AllowAlwaysPattern[],
  receivers: readonly AllowAlwaysPattern[] = [],
) {
  return Array.from(
    new Map(
      [...patterns, ...receivers].map((entry) => [buildAllowlistEntryMatchKey(entry), entry]),
    ).values(),
  );
}

export async function prepareSystemRunAccess(
  command: NodeCommand,
  files: PreparedLaunchers & { delegatedBuiltin?: boolean },
  policy: NodeExecPolicy,
  skillBins: SkillBinsProvider,
  delegated: boolean,
  inspectInline: boolean,
) {
  const needsLauncher = !files.delegatedBuiltin && files.receivers?.length && command.shellPayload;
  const launcher = files.delegatedBuiltin ? null : undefined;
  if (!needsLauncher && !inspectInline) {
    return { launcher, inlineEvalHit: null };
  }
  const evaluation = await evaluateNodeCommand(
    command,
    policy,
    skillBins,
    policy.security,
    delegated,
  );
  const inlineEvalHit = inspectInline ? inspectInlineEval(evaluation) : null;
  if (!needsLauncher) {
    return { launcher, inlineEvalHit };
  }
  const execArgv = await resolveSystemRunExecArgv({
    ...evaluation,
    argv: command.argv,
    plannedAllowlistArgv: undefined,
    security: policy.security,
    isWindows: process.platform === "win32",
    retainWindowsShell: process.platform === "win32" && Boolean(files.receivers?.length),
    policy: { ...evaluation, approvedByAsk: false },
    shellCommand: command.shellPayload,
    authorizationPlan: evaluation.authorizationPlan,
  });
  const access =
    execArgv &&
    (await resolveLauncherAccess(
      {
        ...command,
        exactCommand: evaluation.exactCommand,
        cwdBoundSegments: evaluation.exactCommand ? undefined : evaluation.cwdBoundSegments,
        boundScriptSegments: evaluation.exactCommand ? undefined : evaluation.boundScriptSegments,
        segmentAllowlistEntries: evaluation.exactCommand ? [] : evaluation.segmentAllowlistEntries,
        unscopedChildren: evaluation.unscopedChildren,
      },
      files,
      execArgv,
      policy.approvals.allowlist,
      delegated,
    ));
  return { launcher: access?.ok ? access.launcher : null, inlineEvalHit };
}

async function executeSystemRunPhase(
  opts: HandleSystemRunInvokeOptions,
  phase: SystemRunPolicyPhase,
): Promise<void> {
  const files = await revalidateSystemRunApprovedPathBindings(phase);
  if (!files) {
    return;
  }
  const planned = await resolveSystemRunExecArgv({
    ...phase,
    retainWindowsShell: phase.isWindows && Boolean(files.receivers?.length),
    shellCommand: phase.shellPayload,
  });
  if (!planned) {
    await phase.deny("SYSTEM_RUN_DENIED: execution plan mismatch", "execution-plan-miss");
    return;
  }
  const access = await resolveLauncherAccess(
    phase,
    files,
    planned,
    phase.approvals.allowlist,
    phase.delegated,
    phase.policy.approvedByAsk,
  );
  if (!access.ok) {
    await phase.deny(access.message, "execution-plan-miss");
    return;
  }
  const { argv: execArgv, launcher } = access;
  const requiresLocalAllowlist =
    phase.approvalGrantSource === "auto-review" ||
    (phase.security === "allowlist" && !phase.policy.approvedByAsk);
  if (
    files.delegatedBuiltin &&
    (requiresLocalAllowlist || phase.approvalDecision === "allow-always")
  ) {
    await phase.deny(
      "SYSTEM_RUN_DENIED: the companion cannot reuse an external permission for a shell builtin. Review the command once or specify the absolute executable path.",
      "allowlist-miss",
    );
    return;
  }
  if (phase.approvalDecision === "allow-always" && launcher && !launcher.canSaveChildren) {
    await phase.deny(
      "SYSTEM_RUN_DENIED: the launcher cannot keep a saved child command in the approved directory. Use Allow once, run directly or use a compatible wrapper.",
      "approval-required",
    );
    return;
  }
  if (requiresLocalAllowlist && launcher && !launcher.satisfied) {
    await phase.deny(
      "SYSTEM_RUN_DENIED: allowlist miss for the shell invocation. Use the approved shell name and arguments or review the command once.",
      "allowlist-miss",
    );
    return;
  }
  const selectedExact = phase.requiredCommand ?? (launcher ? phase.exactCommand : undefined);
  const receiverMatches = selectedExact
    ? [selectedExact]
    : requiresLocalAllowlist
      ? (launcher?.matches ?? [])
      : [];
  const matches = selectedExact ? receiverMatches : [...phase.allowlistMatches, ...receiverMatches];
  const receiverKeys = receiverMatches.map(buildAllowlistEntryMatchKey);
  const childKeys = phase.requireDurableAllowlistApproval
    ? new Set(phase.allowlistMatches.map(buildAllowlistEntryMatchKey))
    : undefined;

  const requireLoginCwd = access.guardLogin;
  const canGuardLogin = !opts.preferMacAppExecHost && carriesLoginPath(execArgv, phase.env);
  if (requireLoginCwd && (!phase.cwd || !canGuardLogin)) {
    await phase.deny(
      "SYSTEM_RUN_DENIED: login can change the approved directory. Run directly in the approved directory.",
      "allowlist-miss",
    );
    return;
  }
  const authorization: ExecApprovalUsageAuthorization = {
    source: phase.approvalSource ?? phase.approvalGrantSource ?? "current-policy",
    security: phase.security,
    ask: phase.ask,
    allowlistSatisfied: phase.allowlistAuthorizationSatisfied || phase.durableApprovalSatisfied,
    ...(phase.approvalGrantSource ? { policySnapshot: phase.evaluationPolicySnapshot } : {}),
    requireAutoAllowSkills: !selectedExact && phase.segmentSatisfiedBy.includes("skills"),
    requireExactCommandApproval: Boolean(selectedExact),
    ...(requiresLocalAllowlist &&
    !selectedExact &&
    phase.cwdBoundSegments?.get(0) === "saved-invocation"
      ? { requireSavedNodeInvocation: true }
      : {}),
    ...(requiresLocalAllowlist
      ? {
          nodeReceiverKeys: childKeys
            ? receiverKeys.filter((key) => !childKeys.has(key))
            : receiverKeys,
        }
      : {}),
    requireDurableAllowlistApproval: phase.requireDurableAllowlistApproval,
  };

  if (opts.preferMacAppExecHost) {
    const macApprovalSource =
      phase.approvalSource ??
      (phase.approvalGrantSource === "auto-review" ? "auto-review" : undefined);
    const macApprovalDecision = macApprovalSource
      ? null
      : phase.approvalGrantSource === "explicit-approval" && phase.approvalDecision === null
        ? "allow-once"
        : phase.approvalDecision;
    const dispatch = phase.plannedAllowlistArgv && phase.segments[0]?.resolution?.dispatch;
    const requestedExecutables: Record<number, string> = {};
    dispatch?.[0]?.argv.forEach((arg, index) => {
      if (arg !== execArgv[index]) {
        requestedExecutables[index] = arg;
      }
    });
    const hasRequestedExecutables = Object.keys(requestedExecutables).length > 0;
    const lookup =
      !hasRequestedExecutables &&
      files.boundArgv &&
      argvArraysMatch(execArgv, files.boundArgv) &&
      requiresLocalAllowlist &&
      !macApprovalDecision &&
      macApprovalSource !== "auto-review"
        ? files.originalLookup
        : undefined;
    const formats =
      lookup || phase.requireNodeAllowlist || macApprovalDecision === "allow-always"
        ? await readExecHostApprovalFormats(
            phase.approvals,
            opts.signal,
            opts.deadline,
            opts.params,
          )
        : undefined;
    const probeFailure = macCompanionProbeFailure(formats);
    const probeError = probeFailure ? `SYSTEM_RUN_DENIED: ${probeFailure.hint}` : undefined;
    if (phase.requireNodeAllowlist && !formats?.callerAllowlist) {
      await phase.deny(
        probeError ??
          "SYSTEM_RUN_DENIED: could not verify caller allowlist support. Update the macOS companion app and prepare the command again.",
        "approval-required",
      );
      return;
    }
    if (
      lookup?.resolvedPath &&
      !formats?.lookupName &&
      !matchAllowlist(
        phase.approvals.allowlist,
        { ...lookup, rawExecutable: lookup.resolvedPath },
        [lookup.resolvedPath, ...lookup.argv.slice(1)],
        process.platform,
        phase.cwd,
      )
    ) {
      await phase.deny(
        probeError ??
          "SYSTEM_RUN_DENIED: could not verify the saved command name against the selected executable. Update the macOS companion app and prepare the command again.",
        "approval-required",
      );
      return;
    }
    if (macApprovalDecision === "allow-always" && !formats?.cwdArgvV2) {
      await phase.deny(
        probeError ??
          "SYSTEM_RUN_DENIED: could not verify permanent approval support. Update the macOS companion app or retry with Allow once.",
        "approval-required",
      );
      return;
    }
    let current;
    try {
      current = await readExecApprovalsSnapshotAsync(undefined, { current: true });
    } catch {
      await phase.deny(
        "Exec policy unavailable: could not read exec approvals. Retry when the approval store is available.",
        "approval-read-failed",
      );
      return;
    }
    try {
      assertCurrentUsageAuthorization({
        file: current.file,
        agentId: phase.agentId,
        command: phase.commandText,
        matchKeys: new Set(matches.map(buildAllowlistEntryMatchKey)),
        authorization,
      });
    } catch {
      await phase.deny(`${APPROVAL_CHANGED_DENIED_MESSAGE}. Review the command again.`);
      return;
    }
    const confirmed = await revalidateSystemRunApprovedPathBindings(phase, files.snapshot);
    if (!confirmed || opts.signal?.aborted) {
      return;
    }
    let reviewedFiles: ExecHostRequest["reviewedFiles"];
    if (reviewedFileRequirement(files)) {
      const stat = phase.approvedCwdSnapshot?.stat;
      if (!stat) {
        await phase.deny(APPROVAL_CWD_DRIFT_DENIED_MESSAGE);
        return;
      }
      reviewedFiles = {
        executables: files.reviewedExecutables ?? [],
        device: String(stat.dev),
        inode: String(stat.ino),
      };
      if (files.reviewedScript) {
        const script = files.reviewedScript;
        const argvIndex = script.argvIndex - (phase.argv.length - execArgv.length);
        if (argvIndex <= 0 || execArgv[argvIndex] !== phase.argv[script.argvIndex]) {
          await phase.deny(APPROVAL_SCRIPT_OPERAND_BINDING_DENIED_MESSAGE);
          return;
        }
        reviewedFiles.script = { ...script, argvIndex };
      }
    }
    const execRequest: ExecHostRequest = {
      command: execArgv,
      ...(phase.requireNodeAllowlist ? { requireNodeAllowlist: true } : {}),
      ...(reviewedFiles ? { reviewedFiles } : {}),
      ...(hasRequestedExecutables
        ? { requestedExecutables }
        : {
            rawCommand:
              execArgv === phase.argv ? phase.commandText || null : formatExecCommand(execArgv),
          }),
      ...(lookup && formats?.lookupName ? { lookupName: lookup.rawExecutable } : {}),
      cwd: phase.cwd ?? null,
      env: phase.envOverrides ?? null,
      timeoutMs: phase.timeoutMs ?? null,
      needsScreenRecording: phase.needsScreenRecording,
      agentId: phase.agentId ?? null,
      sessionKey: phase.sessionKey ?? null,
      approvalDecision: macApprovalDecision,
      approvalSource: macApprovalSource,
      ...(authorization.policySnapshot ? { policySnapshot: authorization.policySnapshot } : {}),
    };
    const response = await requestExecHostViaSocket({
      socketPath: phase.approvals.socketPath,
      token: phase.approvals.token,
      request: execRequest,
      signal: opts.signal,
    });
    if (opts.signal?.aborted) {
      return;
    }
    if (!response) {
      await phase.deny(
        "COMPANION_APP_UNAVAILABLE: macOS app exec host unreachable. " +
          "On the Mac, start OpenClaw with the node's profile using openclaw-mac --profile <name> status --json.",
        "companion-unavailable",
      );
      return;
    }
    if (!response.ok) {
      const wrapperMiss =
        response.error.code === "UNAVAILABLE" &&
        response.error.reason === "allowlist-miss" &&
        dispatch?.some((selected) =>
          phase.allowlistMatches.some((rule) => rule.resolvedPath === selected.resolvedRealPath),
        );
      await phase.deny(
        wrapperMiss
          ? `${response.error.message}. If you upgraded the node first, update the macOS companion app and verify the wrapper’s effect before resuming unattended runs.`
          : response.error.message,
        normalizeDeniedReason(response.error.reason),
        response.error.code === "PERMISSION_MISSING" ? response.error.details : undefined,
      );
      return;
    }
    const result: ExecHostRunResult = response.payload;
    await sendSystemRunCompleted(opts, phase.execution, result, JSON.stringify(result));
    return;
  }

  if (phase.needsScreenRecording) {
    await phase.deny("PERMISSION_MISSING: screenRecording", "permission:screenRecording", {
      capabilities: ["screenRecording"],
      state: "not-determined",
    });
    return;
  }

  if (
    phase.policy.approvalDecision === "allow-always" &&
    phase.evaluationPolicySnapshot.allowAlways === false
  ) {
    await phase.deny(
      "SYSTEM_RUN_DENIED: allow-always is disabled by host policy",
      "approval-required",
    );
    return;
  }

  let allowAlwaysDecision =
    phase.policy.approvalDecision === "allow-always"
      ? await resolveAllowAlwaysPersistenceDecision({
          directNodeAllowlist: phase.shellPayload ? undefined : phase.approvals.allowlist,
          segments: phase.segments,
          transportArgv: phase.argv,
          uncertainCwd: phase.uncertainCwd,
          cwd: phase.cwd,
          env: phase.env,
          platform: process.platform,
          commandText: phase.commandText,
          strictInlineEval: phase.strictInlineEval,
          authorizationPlan: phase.authorizationPlan,
          runtimePayload: phase.inlineEvalHit !== null,
        })
      : undefined;
  if (allowAlwaysDecision && launcher) {
    allowAlwaysDecision =
      launcher.reusable && allowAlwaysDecision.kind === "patterns"
        ? {
            ...allowAlwaysDecision,
            patterns: mergeLauncherPatterns(allowAlwaysDecision.patterns, launcher.patterns),
          }
        : { kind: "one-shot", reasons: ["no-reusable-pattern"] };
  }
  if (files.unguardedLogin && allowAlwaysDecision) {
    allowAlwaysDecision = { kind: "one-shot", reasons: ["no-reusable-pattern"] };
  }
  const guardSavedCwd = canGuardLogin && allowAlwaysDecision?.kind === "patterns";
  let guardCwd: ReturnType<typeof resolvePosixShellPayload> = null;
  if (
    access.guardStartup ||
    (requiresLocalAllowlist && launcher?.guardStartup) ||
    requireLoginCwd ||
    guardSavedCwd
  ) {
    const payload = resolvePosixShellPayload(execArgv);
    if (!payload || !phase.cwd || execArgv[payload.index]?.trim() !== payload.command) {
      await phase.deny("SYSTEM_RUN_DENIED: execution plan mismatch", "execution-plan-miss");
      return;
    }
    guardCwd = payload;
  }
  let assertCommittedAuthorization: () => void;
  try {
    assertCommittedAuthorization = await commitExecAuthorizationLocked({
      agentId: phase.agentId,
      matches,
      command: phase.commandText,
      resolvedPath: await resolveApprovalAuditTrustPath(
        phase.segments[0]?.resolution ?? null,
        phase.cwd,
      ),
      authorization,
      ...(allowAlwaysDecision ? { allowAlwaysDecision } : {}),
    });
  } catch {
    logWarn(`security: system.run approval state write failed (runId=${phase.runId})`);
    await phase.deny(APPROVAL_STATE_WRITE_FAILED_MESSAGE, "approval-state-write-failed");
    return;
  }

  if (!(await revalidateSystemRunApprovedPathBindings(phase, files.snapshot))) {
    return;
  }

  if (opts.signal?.aborted) {
    return;
  }
  let authorizationDenied = false;
  const assertCurrent = () => {
    try {
      assertCommittedAuthorization();
    } catch (error) {
      authorizationDenied = true;
      throw error;
    }
  };
  let result: RunResult;
  const binding =
    files.windowsExecutable && argvArraysMatch(execArgv, phase.argv)
      ? { windowsExecutable: files.windowsExecutable }
      : guardCwd;
  try {
    assertCurrent();
    result = await opts.runCommand(
      execArgv,
      phase.cwd,
      phase.env,
      phase.timeoutMs,
      opts.signal,
      assertCurrent,
      opts.params.pty === true,
      ...(binding ? [binding] : []),
    );
    if (authorizationDenied) {
      throw new Error(APPROVAL_CHANGED_DENIED_MESSAGE);
    }
  } catch (error) {
    if (!authorizationDenied) {
      throw error;
    }
    await phase.deny(APPROVAL_CHANGED_DENIED_MESSAGE);
    return;
  }
  if (opts.signal?.aborted) {
    return;
  }
  applyOutputTruncation(result);
  await sendSystemRunCompleted(
    opts,
    phase.execution,
    result,
    JSON.stringify({
      ...(result.pty ? { pty: true } : {}),
      exitCode: result.exitCode,
      timedOut: result.timedOut,
      success: result.success,
      stdout: result.stdout,
      stderr: result.stderr,
      error: result.error ?? null,
    }),
  );
}

export async function handleSystemRunInvoke(opts: HandleSystemRunInvokeOptions): Promise<void> {
  if (opts.signal?.aborted) {
    return;
  }
  const parsed = await parseSystemRunPhase(opts);
  if (!parsed || opts.signal?.aborted) {
    return;
  }
  const policyPhase = await evaluateSystemRunPolicyPhase(opts, parsed);
  if (!policyPhase || opts.signal?.aborted) {
    return;
  }
  await executeSystemRunPhase(opts, policyPhase);
}
