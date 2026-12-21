import crypto from "node:crypto";
import path from "node:path";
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
import { detectInlineEvalInSegments } from "../infra/command-analysis/risks.js";
import { createDedupeCache } from "../infra/dedupe.js";
import {
  analyzeArgvCommand,
  commitExecAuthorizationLocked,
  createExecApprovalPolicySnapshot,
  hasExactCommandDurableExecApproval,
  hasDurableExecApproval,
  isExecApprovalPolicySnapshotCurrent,
  maxAsk,
  minSecurity,
  resolveApprovalAuditTrustPath,
  resolveAllowAlwaysPersistenceDecision,
  resolveDurableExecApprovalRequirement,
  resolveExecApprovalsLocked,
  type ExecApprovalUsageAuthorization,
} from "../infra/exec-approvals.js";
import { planExecAuthorization } from "../infra/exec-authorization-plan.js";
import { resolveUnpinnedAutoApprovalEligibility } from "../infra/exec-auto-approval-eligibility.js";
import {
  EXEC_AUTO_REVIEW_DENIAL_GUIDANCE,
  EXEC_AUTO_REVIEW_SHELL_STARTUP_WARNING,
  formatExecAutoReviewAssessment,
  resolveExecAutoReviewDecision,
  type ExecAutoReviewBinding,
} from "../infra/exec-auto-review.js";
import {
  requestExecHostViaSocket,
  type ExecHostRequest,
  type ExecHostRunResult,
} from "../infra/exec-host.js";
import { resolveExecSafeBinRuntimePolicy } from "../infra/exec-safe-bin-runtime-policy.js";
import {
  extractEnvAssignmentKeysFromDispatchWrappers,
  extractShellWrapperInlineCommand,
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
import {
  prepareSystemRunExecutableIdentityBinding,
  resolveMutableFileOperandSnapshot,
  type SystemRunMutableFileBinding,
} from "../infra/system-run-approval-binding.js";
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
import type { runCommand } from "./invoke-run-command.js";
import {
  applyOutputTruncation,
  evaluateSystemRunAllowlist,
  resolvePlannedAllowlistArgv,
  resolveSystemRunExecArgv,
} from "./invoke-system-run-allowlist.js";
import {
  normalizeDeniedReason,
  sendSystemRunDenied,
  type SystemRunDeniedReason,
  type SystemRunInvokeResult,
} from "./invoke-system-run-denied.js";
import {
  buildEnvOverrideRejectionMessage,
  hardenApprovedExecutionPaths,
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
  const approvalPlan =
    opts.params.systemRunPlan === undefined
      ? null
      : normalizeSystemRunApprovalPlan(opts.params.systemRunPlan);
  if (opts.params.systemRunPlan !== undefined && !approvalPlan) {
    return invalid("systemRunPlan invalid");
  }
  const transportCommandText = approvalPlan?.transportCommandText;
  const command = resolveSystemRunCommandRequest({
    command: opts.params.command,
    rawCommand: transportCommandText ? null : opts.params.rawCommand,
  });
  if (!command.ok) {
    return invalid(command.message);
  }
  if (
    approvalPlan?.transportCommandText &&
    ![approvalPlan.transportCommandText, approvalPlan.commandText].includes(
      normalizeOptionalString(opts.params.rawCommand) ?? "",
    )
  ) {
    return invalid("INVALID_REQUEST: rawCommand does not match command");
  }
  if (command.argv.length === 0) {
    return invalid("command required");
  }
  if (approvalPlan?.transportCommandText) {
    const originalTransport = resolveSystemRunCommandRequest({
      command: command.argv,
      rawCommand: approvalPlan.transportCommandText,
    });
    const originalTransportPayload = originalTransport.ok ? originalTransport.shellPayload : null;
    const rewrittenPayload = extractShellWrapperInlineCommand(command.argv);
    if (
      !originalTransport.ok ||
      !originalTransportPayload ||
      approvalPlan.transportCommandText !== formatExecCommand(command.argv) ||
      ![
        formatExecCommand([...command.argv.slice(0, -1), approvalPlan.transportShellPayload ?? ""]),
        approvalPlan.transportShellPayload,
      ].includes(approvalPlan.commandText) ||
      (approvalPlan.commandPreview !== null &&
        approvalPlan.transportShellPayload !== approvalPlan.commandPreview)
    ) {
      return invalid("systemRunPlan transport does not match command");
    }
    const rewrittenTransport = resolveSystemRunCommandRequest({
      command: command.argv,
      rawCommand: rewrittenPayload,
    });
    if (!rewrittenTransport.ok || rewrittenTransport.shellPayload !== rewrittenPayload) {
      return invalid("systemRunPlan transport payload does not match command");
    }
  }

  const shellWrapperInvocation = isShellWrapperInvocation(command.argv);
  const commandText = command.commandText;
  const agentId = normalizeOptionalString(opts.params.agentId);
  const requestedSessionKey = normalizeOptionalString(opts.params.sessionKey);
  const sessionKey = requestedSessionKey ?? "node";
  const runId = normalizeOptionalString(opts.params.runId) ?? crypto.randomUUID();
  const cwd = readNonBlankString(opts.params.cwd);
  const suppressNotifyOnExit = opts.params.suppressNotifyOnExit === true;
  const approvalSource = opts.params.approvalSource;
  if (
    approvalSource != null &&
    approvalSource !== "ask-fallback" &&
    approvalSource !== "auto-review"
  ) {
    return invalid("approvalSource invalid");
  }
  const autoReviewBinding: ExecAutoReviewBinding | undefined =
    opts.params.autoReviewBinding === "relaxed"
      ? "relaxed"
      : opts.params.autoReviewBinding === "strict"
        ? "strict"
        : undefined;
  const approvalDecision = resolveExecApprovalDecision(opts.params.approvalDecision);
  const approved = opts.params.approved === true;
  if (
    approvalSource != null &&
    (opts.params.approved !== undefined || opts.params.approvalDecision !== undefined)
  ) {
    return invalid("approvalSource cannot be combined with explicit approval");
  }
  const explicitApproval = approved || approvalDecision !== null;
  const forwardedDelayedApproval = approvalSource === "auto-review" || explicitApproval;
  if (approvalSource != null || explicitApproval) {
    const planMatchesRequest =
      approvalPlan !== null &&
      argvArraysMatch(approvalPlan.argv, command.argv) &&
      (approvalPlan.commandText === commandText ||
        approvalPlan.transportCommandText === commandText ||
        (approvalPlan.transportCommandText !== undefined &&
          approvalPlan.commandText ===
            formatExecCommand([
              approvalPlan.argv[0] ?? "",
              approvalPlan.argv[1] ?? "",
              approvalPlan.transportShellPayload ?? "",
            ]))) &&
      approvalPlan.cwd === cwd &&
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
  const envAssignmentKeys = extractEnvAssignmentKeysFromDispatchWrappers(command.argv);
  const envAssignmentOverrides =
    envAssignmentKeys.length > 0
      ? Object.fromEntries(envAssignmentKeys.map((key) => [key, "1"]))
      : undefined;
  const envAssignmentDiagnostics = inspectHostExecEnvOverrides({
    overrides: envAssignmentOverrides,
    blockPathOverrides: true,
  });
  if (envAssignmentDiagnostics.rejectedOverrideBlockedKeys.length > 0) {
    return invalid(
      `SYSTEM_RUN_DENIED: command env assignment rejected (blocked env assignment keys: ${envAssignmentDiagnostics.rejectedOverrideBlockedKeys.join(", ")})`,
    );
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
    () => sanitizeHostExecEnv({ overrides: envOverrides, blockPathOverrides: true }),
  );
  const validatedApprovalSource: ExecHostRequest["approvalSource"] = approvalSource ?? undefined;
  const execution = { sessionKey, runId, commandText, suppressNotifyOnExit };
  return {
    argv: command.argv,
    shellPayload: approvalPlan?.transportShellPayload ?? command.shellPayload,
    shellWrapperInvocation,
    commandText: approvalPlan?.commandText ?? commandText,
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
    autoReviewBinding,
    delayedApprovalPolicySnapshot,
    envOverrides,
    env: { ...env, ...buildExecRoutingEnv(opts.params.executionContext) },
    cwd,
    timeoutMs: opts.params.timeoutMs ?? undefined,
    needsScreenRecording: opts.params.needsScreenRecording === true,
    approved,
  };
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
  const baseSecurity = effectivePolicy.security;
  const fallbackRequest = parsed.approvalSource === "ask-fallback";
  const security = fallbackRequest
    ? minSecurity(baseSecurity, approvals.agent.askFallback)
    : baseSecurity;
  const ask = fallbackRequest ? "off" : effectivePolicy.ask;
  const autoAllowSkills = approvals.agent.autoAllowSkills;
  const { safeBins, safeBinProfiles, trustedSafeBinDirs } = await resolveExecSafeBinRuntimePolicy({
    global: cfg.tools?.exec,
    local: agentExec,
    onWarning: warnWritableTrustedDirOnce,
  });
  const bins = autoAllowSkills ? await opts.skillBins.current() : [];
  const allowlistEvaluation = await evaluateSystemRunAllowlist({
    shellCommand: parsed.shellPayload,
    argv: parsed.argv,
    approvals,
    security,
    safeBins,
    safeBinProfiles,
    trustedSafeBinDirs,
    cwd: parsed.cwd,
    env: parsed.env,
    skillBins: bins,
    autoAllowSkills,
  });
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
  const inlineEvalHit = strictInlineEval ? detectInlineEvalInSegments(segments) : null;
  const isWindows = process.platform === "win32";
  const cmdDetectionArgv = resolveShellWrapperTransportArgv(parsed.argv) ?? parsed.argv;
  const cmdBase = normalizeLowercaseStringOrEmpty(
    path.win32.basename(cmdDetectionArgv[0]?.trim() ?? ""),
  );
  const cmdInvocation = cmdBase === "cmd.exe" || cmdBase === "cmd";
  const durableApprovalSatisfied =
    hasDurableExecApproval({
      analysisOk,
      segmentAllowlistEntries,
      allowlist: approvals.allowlist,
      commandText: allowlistEvaluation.uncertainCwd ? undefined : parsed.commandText,
    }) ||
    (!allowlistEvaluation.uncertainCwd &&
      hasExactCommandDurableExecApproval({
        allowlist: approvals.allowlist,
        commandText: parsed.approvalPlan?.transportCommandText,
      }));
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
        `${describeInterpreterInlineEval(inlineEvalHit)} requires explicit approval in strictInlineEval mode)`,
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
    const prepared = await prepareSystemRunExecutableIdentityBinding({
      segments,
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
    const autoReviewBlockedByShellStartup =
      parsed.autoReviewBinding !== "relaxed" &&
      segments.some((segment) => hasPosixShellStartupBeforeInlineCommand(segment.argv));
    const autoReviewEligibility = resolveUnpinnedAutoApprovalEligibility({
      authorizationPlan: await planExecAuthorization({
        analysis: await analyzeArgvCommand({ argv: parsed.argv, cwd: parsed.cwd, env: parsed.env }),
        command: parsed.commandText,
        cwd: parsed.cwd,
        env: parsed.env,
      }),
      binding: executableBinding,
      autoReviewBinding: parsed.autoReviewBinding,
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
    return parsed.deny(autoReviewDeferredMessage ?? policy.errorMessage, policy.eventReason);
  }

  if (policy.shellWrapperBlocked && !policy.approvedByAsk && !durableApprovalSatisfied) {
    return parsed.deny("SYSTEM_RUN_DENIED: approval required");
  }
  const durableApprovalRequired =
    security === "allowlist" &&
    durableApprovalSatisfied &&
    !policy.approvedByAsk &&
    (!policy.analysisOk || !policy.allowlistSatisfied);
  const durableApprovalRequirement = resolveDurableExecApprovalRequirement({
    durableApprovalRequired,
    allowlist: approvals.allowlist,
    commandText: parsed.commandText,
  });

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
  let executionCwd = hardenedPaths.cwd;
  let approvedCwdSnapshot = approvalContextBound ? hardenedPaths.approvedCwdSnapshot : undefined;
  if (security === "allowlist" && !approvedCwdSnapshot) {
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

  const plannedAllowlistArgv = resolvePlannedAllowlistArgv({
    security,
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
    durableApprovalRequirement,
    strictInlineEval,
    inlineEvalHit,
    allowlistMatches,
    allowlistAuthorizationSatisfied,
    segments,
    segmentSatisfiedBy,
    authorizationPlan: allowlistEvaluation.authorizationPlan,
    plannedAllowlistArgv: plannedAllowlistArgv ?? undefined,
    isWindows,
    approvedCwdSnapshot,
    executableBinding,
  };
}

async function revalidateSystemRunApprovedPathBindings(
  phase: SystemRunPolicyPhase,
): Promise<boolean> {
  const failure = await revalidateApprovedExecutionPaths({
    argv: phase.argv,
    cwd: phase.cwd,
    approvedCwdSnapshot: phase.approvedCwdSnapshot,
    executableBinding: (phase.approvalPlan?.executableBinding ?? phase.executableBinding) as
      | SystemRunMutableFileBinding
      | undefined,
    mutableFileOperand: phase.approvalPlan?.mutableFileOperand,
    autoReviewBinding: phase.autoReviewBinding,
  });
  if (!failure) {
    return true;
  }
  logWarn(`security: system.run approval ${failure.kind} drift blocked (runId=${phase.runId})`);
  await phase.deny(failure.message);
  return false;
}

async function executeSystemRunPhase(
  opts: HandleSystemRunInvokeOptions,
  phase: SystemRunPolicyPhase,
): Promise<void> {
  if (!(await revalidateSystemRunApprovedPathBindings(phase))) {
    return;
  }
  const hasDistinctScriptOperand = phase.approvalPlan?.executableBinding
    ? phase.approvalPlan.executableBinding.operands.some((operand) => !operand.executable) ||
      phase.approvalPlan.mutableFileOperand !== undefined
    : true;
  const expectedMutableFileOperand =
    phase.approvalPlan &&
    (phase.policy.approvedByAsk ||
      phase.approvalSource !== undefined ||
      phase.security === "allowlist") &&
    hasDistinctScriptOperand
      ? await resolveMutableFileOperandSnapshot({
          argv:
            phase.approvalPlan.transportShellPayload && phase.argv[0] === "/bin/sh"
              ? ["/bin/sh", phase.argv[1] ?? "-c", phase.approvalPlan.transportShellPayload]
              : phase.argv,
          cwd: phase.cwd,
          shellCommand: phase.shellPayload,
          autoReviewBinding: phase.autoReviewBinding,
        })
      : null;
  const planScriptBinding = phase.approvalPlan?.executableBinding?.operands.some(
    (operand) => !operand.executable,
  );
  if (
    expectedMutableFileOperand &&
    !expectedMutableFileOperand.ok &&
    !(
      planScriptBinding &&
      expectedMutableFileOperand.reason === "unsupported-command-shape" &&
      expectedMutableFileOperand.message ===
        "SYSTEM_RUN_DENIED: approval cannot safely bind this interpreter/runtime command"
    )
  ) {
    logWarn(`security: system.run approval script binding blocked (runId=${phase.runId})`);
    await phase.deny(expectedMutableFileOperand.message);
    return;
  }
  if (
    expectedMutableFileOperand?.ok &&
    expectedMutableFileOperand.snapshot &&
    !phase.approvalPlan?.mutableFileOperand &&
    !planScriptBinding
  ) {
    logWarn(`security: system.run approval script binding missing (runId=${phase.runId})`);
    await phase.deny(APPROVAL_SCRIPT_OPERAND_BINDING_DENIED_MESSAGE);
    return;
  }
  const execArgv = await resolveSystemRunExecArgv({
    plannedAllowlistArgv: phase.plannedAllowlistArgv,
    argv: phase.argv,
    security: phase.security,
    isWindows: phase.isWindows,
    policy: phase.policy,
    shellCommand: phase.shellPayload,
    segments: phase.segments,
    segmentSatisfiedBy: phase.segmentSatisfiedBy,
    authorizationPlan: phase.authorizationPlan,
  });
  if (!execArgv) {
    await phase.deny("SYSTEM_RUN_DENIED: execution plan mismatch", "execution-plan-miss");
    return;
  }

  if (opts.preferMacAppExecHost) {
    const macApprovalSource =
      phase.approvalSource ??
      (phase.approvalGrantSource === "auto-review" ? "auto-review" : undefined);
    const macApprovalDecision = macApprovalSource
      ? null
      : phase.approvalGrantSource === "explicit-approval" && phase.approvalDecision === null
        ? "allow-once"
        : phase.approvalDecision;
    const execRequest: ExecHostRequest = {
      command: execArgv,
      rawCommand: execArgv === phase.argv ? phase.commandText || null : formatExecCommand(execArgv),
      cwd: phase.cwd ?? null,
      env: phase.envOverrides ?? null,
      timeoutMs: phase.timeoutMs ?? null,
      needsScreenRecording: phase.needsScreenRecording,
      agentId: phase.agentId ?? null,
      sessionKey: phase.sessionKey ?? null,
      approvalDecision: macApprovalDecision,
      approvalSource: macApprovalSource,
      ...(phase.approvalGrantSource ? { policySnapshot: phase.evaluationPolicySnapshot } : {}),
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
      await phase.deny(
        response.error.message,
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

  const allowAlwaysDecision =
    phase.policy.approvalDecision === "allow-always"
      ? await resolveAllowAlwaysPersistenceDecision({
          segments: phase.segments,
          cwd: phase.cwd,
          env: phase.env,
          platform: process.platform,
          commandText: phase.commandText,
          strictInlineEval: phase.strictInlineEval,
          authorizationPlan: phase.authorizationPlan,
          runtimePayload: phase.inlineEvalHit !== null,
        })
      : undefined;
  const authorizationSource: ExecApprovalUsageAuthorization["source"] =
    phase.approvalSource === "ask-fallback"
      ? "ask-fallback"
      : phase.approvalSource === "auto-review"
        ? "auto-review"
        : (phase.approvalGrantSource ?? "current-policy");
  const delayedAuthorization =
    authorizationSource === "explicit-approval" || authorizationSource === "auto-review";
  const authorization: ExecApprovalUsageAuthorization = {
    source: authorizationSource,
    security: phase.security,
    ask: phase.ask,
    allowlistSatisfied: phase.allowlistAuthorizationSatisfied || phase.durableApprovalSatisfied,
    ...(delayedAuthorization ? { policySnapshot: phase.evaluationPolicySnapshot } : {}),
    requireAutoAllowSkills: phase.segmentSatisfiedBy.includes("skills"),
    requireExactCommandApproval: phase.durableApprovalRequirement === "exact-command",
    requireDurableAllowlistApproval: phase.durableApprovalRequirement === "segment-allowlist",
  };

  let assertCommittedAuthorization: () => void;
  try {
    assertCommittedAuthorization = await commitExecAuthorizationLocked({
      agentId: phase.agentId,
      matches: phase.allowlistMatches,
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

  if (!(await revalidateSystemRunApprovedPathBindings(phase))) {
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
    );
    if (authorizationDenied) {
      throw new Error("Exec approval changed before execution");
    }
  } catch (error) {
    if (!authorizationDenied) {
      throw error;
    }
    await phase.deny("SYSTEM_RUN_DENIED: exec approval changed before execution");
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
