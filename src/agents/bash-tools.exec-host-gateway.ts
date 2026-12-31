import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import { emitAgentEvent } from "../infra/agent-events.js";
import { segmentsForInspection } from "../infra/command-analysis/risks.js";
import { lookupCronRunExecSource } from "../infra/cron-run-exec-source.js";
import { emitTrustedSecurityEvent } from "../infra/diagnostic-events.js";
import {
  type AllowAlwaysPersistenceDecision,
  commitExecAuthorizationLocked,
  countObsoleteGeneratedExecApprovals,
  createExecApprovalPolicySnapshot,
  type ExecApprovalUsageAuthorization,
  resolveExecApprovalAllowedDecisions,
  buildEnforcedShellCommand,
  evaluateShellAllowlistWithAuthorization,
  execApprovalRenewalHint,
  hasDurableExecApproval,
  hasExactCommandDurableExecApproval,
  minSecurity,
  resolveApprovalAuditTrustPath,
  resolveExecutionTargetTrustPath,
  resolveAllowAlwaysPersistenceDecision,
  resolveDurableExecApprovalRequirement,
  resolveExecApprovalUnavailableDecisions,
  requiresExecApproval,
} from "../infra/exec-approvals.js";
import type { ExecAuthorizationPlan } from "../infra/exec-authorization-plan.js";
import {
  buildAuthorizedShellCommandFromPlan,
  buildReviewedShellCommandFromPlan,
} from "../infra/exec-authorization-render.js";
import { resolveUnpinnedAutoApprovalEligibility } from "../infra/exec-auto-approval-eligibility.js";
import {
  defaultExecAutoReviewer,
  EXEC_AUTO_REVIEW_SHELL_STARTUP_WARNING,
  EXEC_AUTO_REVIEW_DISPATCH_IDENTITY_WARNING,
  formatExecAutoReviewAssessment,
  resolveExecAutoReviewDecision,
} from "../infra/exec-auto-review.js";
import { hasPosixShellStartupBeforeInlineCommand } from "../infra/exec-wrapper-resolution.js";
import {
  buildProcessExecutionSubject,
  type BuiltProcessExecutionSubject,
} from "../infra/process-exec-subject.js";
import { extractShellWrapperInlineCommand } from "../infra/shell-wrapper-resolution.js";
import {
  prepareSystemRunMutableFileBinding,
  type SystemRunMutableFileBinding,
} from "../infra/system-run-approval-binding.js";
import { captureApprovedCwdSnapshot } from "../infra/system-run-cwd-binding.js";
import {
  dispatchProcessExecAudit,
  evaluateProcessExecRestrictPolicies,
} from "../plugins/process-exec-policy.js";
import {
  GatewayDrainingError,
  runWithGatewayIndependentRootWorkAdmission,
} from "../process/gateway-work-admission.js";
import { markBackgrounded } from "./bash-process-registry.js";
import {
  resolveGatewayExecApprovalDrift,
  revalidateGatewayExecApprovalBinding,
} from "./bash-tools.exec-approval-binding.js";
import {
  buildExecApprovalFollowupTarget,
  buildExecApprovalDeniedToolResult,
  buildExecAutoReviewDeniedToolResult,
  buildNonInteractiveApprovalDeniedText,
  beginExecAutoReview,
  recordExecAutoReview,
} from "./bash-tools.exec-approval-output.js";
import {
  buildExecApprovalTurnSourceContext,
  registerExecApprovalRequestForHostOrThrow,
} from "./bash-tools.exec-approval-request.js";
import { prepareCronStandingGrantConsumption } from "./bash-tools.exec-cron-grant.js";
import {
  buildGatewayExecApprovalFollowupSummary,
  createGatewayExecDenial,
  buildGatewayExecAllowlistDeniedMessage,
  publishGatewayGuardianReview,
  buildGatewayExecApprovalDeniedToolResult,
  resolveGatewayExecApprovalFollowupText,
} from "./bash-tools.exec-host-gateway.output.js";
import type {
  ProcessGatewayAllowlistParams,
  ProcessGatewayAllowlistResult,
} from "./bash-tools.exec-host-gateway.types.js";
import {
  buildHeadlessExecApprovalDeniedMessage,
  buildExecApprovalPendingToolResult,
  createExecApprovalRequestRoute,
  execDeniedError,
  resolveExecApprovalWaitOutcome,
  resolveExecHostApprovalContext,
  sendExecApprovalFollowupResult,
} from "./bash-tools.exec-host-shared.js";
import { inlineEvalFact, opaqueProgramAsk } from "./bash-tools.exec-interpreter-approval.js";
import { createApprovalSlug, runExecProcess } from "./bash-tools.exec-runtime.js";
import { abortable } from "./embedded-agent-runner/run/abortable.js";
import { resolveExecLifetime } from "./exec-tool-timeout.js";
import { hasObservedExit, isShellCleanupCertain } from "./shell-call-receipt.js";
import { getShellConfig } from "./shell-utils.js";

const ONE_SHOT_ALLOW_ALWAYS: AllowAlwaysPersistenceDecision = {
  kind: "one-shot",
  reasons: ["no-reusable-pattern"],
};
const MAX_GATEWAY_AUTO_REVIEW_CANDIDATES = 64;

export async function processGatewayAllowlist(
  params: ProcessGatewayAllowlistParams,
): Promise<ProcessGatewayAllowlistResult> {
  const deny = createGatewayExecDenial(params);
  const { approvals, hostSecurity, hostAsk, askFallback } = await resolveExecHostApprovalContext({
    agentId: params.agentId,
    security: params.security,
    ask: params.ask,
    bypassHostApprovalFloors: params.bypassHostApprovalFloors,
    host: "gateway",
  });
  const processExecPolicies = params.processExecPolicies ?? [];
  const hasProcessExecPolicies = processExecPolicies.length > 0;
  const bypassApprovals = params.bypassApprovals === true;
  let cachedProcessExecSubject: BuiltProcessExecutionSubject | undefined;
  let processExecRestrictEvaluated = false;
  let processExecPolicyAsked = false;
  let processExecPolicyRequiredExplicitApproval = false;
  let processExecPolicyIds: string[] = [];

  const ensureProcessExecSubject = async (overrides?: {
    authorizationPlan?: ExecAuthorizationPlan | null;
    mutableFileBinding?: SystemRunMutableFileBinding;
    uncertainCwd?: boolean;
    inlineEvalHit?: boolean;
    shell?: string;
  }): Promise<BuiltProcessExecutionSubject> => {
    if (cachedProcessExecSubject) {
      return cachedProcessExecSubject;
    }
    cachedProcessExecSubject = await buildProcessExecutionSubject({
      runId: params.runId,
      agentId: params.agentId,
      sessionKey: params.sessionKey,
      adapter: "gateway-exec",
      toolCallId: params.toolCallId,
      command: params.command,
      shell: overrides?.shell,
      cwd: params.workdir,
      env: params.env,
      envMode: "replace",
      authorizationPlan: overrides?.authorizationPlan,
      mutableFileBinding: overrides?.mutableFileBinding,
      uncertainCwd: overrides?.uncertainCwd,
      inlineEvalHit: overrides?.inlineEvalHit,
    });
    return cachedProcessExecSubject;
  };

  const emitProcessExecAudit = async (
    decision: "allow" | "ask" | "deny",
    options?: {
      decisionRef?: string;
      policyIds?: readonly string[];
      reason?: string;
      authorizationPlan?: ExecAuthorizationPlan | null;
      mutableFileBinding?: SystemRunMutableFileBinding;
      uncertainCwd?: boolean;
      inlineEvalHit?: boolean;
      shell?: string;
    },
  ) => {
    if (!hasProcessExecPolicies) {
      return;
    }
    try {
      const built = await ensureProcessExecSubject(options);
      dispatchProcessExecAudit({
        policies: processExecPolicies,
        subject: built.subject,
        decision,
        decisionRef: options?.decisionRef,
        policyIds: options?.policyIds ?? processExecPolicyIds,
        reason: options?.reason,
        runId: params.runId,
        sessionId: params.sessionId,
        sessionKey: params.sessionKey,
      });
    } catch {
      // Observe/audit emission must never break exec flow.
    }
  };

  const cwdAuthorizationBound =
    !bypassApprovals && (hostSecurity === "allowlist" || hostAsk !== "off");
  const capturedCwd = cwdAuthorizationBound
    ? await captureApprovedCwdSnapshot(params.workdir)
    : undefined;
  if (capturedCwd && !capturedCwd.ok) {
    await emitProcessExecAudit("deny", { reason: capturedCwd.message });
    return deny(capturedCwd.message);
  }
  const approvedCwdSnapshot = capturedCwd?.snapshot;
  const evaluationPolicySnapshot = createExecApprovalPolicySnapshot({
    file: approvals.file,
    agentId: params.agentId,
  });
  const fallbackSecurity = minSecurity(hostSecurity, askFallback);
  const shell = process.platform === "win32" ? undefined : await getShellConfig();
  const shouldPrepareAllowlistExecution =
    hostSecurity === "allowlist" || fallbackSecurity === "allowlist";
  const allowlistEval = await evaluateShellAllowlistWithAuthorization({
    command: params.command,
    enforcePlannedArgv: shouldPrepareAllowlistExecution,
    shellArgv: shell && [shell.shell, ...shell.args],
    allowlist: approvals.allowlist,
    safeBins: params.safeBins,
    safeBinProfiles: params.safeBinProfiles,
    cwd: params.workdir,
    env: params.env,
    platform: process.platform,
    trustedSafeBinDirs: params.trustedSafeBinDirs,
  });
  const allowlistMatches = allowlistEval.allowlistMatches;
  const analysisOk = allowlistEval.analysisOk;
  const allowlistAuthorizationSatisfied = analysisOk && allowlistEval.allowlistSatisfied;
  const allowlistSatisfied = hostSecurity === "allowlist" && allowlistAuthorizationSatisfied;
  const obsoleteGeneratedApprovalCount = countObsoleteGeneratedExecApprovals(approvals.file);
  if (hostSecurity === "allowlist" && !allowlistSatisfied && obsoleteGeneratedApprovalCount > 0) {
    params.warnings.push(
      `${obsoleteGeneratedApprovalCount} older generated exec ${obsoleteGeneratedApprovalCount === 1 ? "approval is" : "approvals are"} inactive because they are not tied to a working directory. Run "openclaw doctor --fix", then rerun the workflow and choose "Always allow here".`,
    );
  }
  const durableApprovalSatisfied = hasDurableExecApproval({
    analysisOk,
    segmentAllowlistEntries: allowlistEval.segmentAllowlistEntries,
    allowlist: approvals.allowlist,
    commandText: allowlistEval.uncertainCwd ? undefined : params.command,
  });
  const hasAllowlistMiss =
    hostSecurity === "allowlist" &&
    (!analysisOk || !allowlistSatisfied) &&
    !durableApprovalSatisfied;
  if (params.participationDenyMisses && hasAllowlistMiss) {
    await emitProcessExecAudit("deny", {
      reason: "participant-allowlist-miss",
      authorizationPlan: allowlistEval.authorizationPlan,
      uncertainCwd: allowlistEval.uncertainCwd,
      shell: shell?.shell,
    });
    return deny("participant-allowlist-miss");
  }
  function emitApprovalEvent(event: {
    action: "exec.approval.requested" | "exec.approval.approved" | "exec.approval.denied";
    outcome: "success" | "denied" | "error";
    severity: "low" | "medium" | "high";
    reason?: string;
    decision?: string | null;
  }) {
    emitTrustedSecurityEvent({
      category: "approval",
      action: event.action,
      outcome: event.outcome,
      severity: event.severity,
      actor: {
        kind: "agent",
      },
      target: {
        kind: "tool",
        name: "system.exec",
        owner: "gateway",
      },
      policy: {
        id: "exec.approval",
        decision:
          event.action === "exec.approval.requested"
            ? "ask"
            : event.outcome === "success"
              ? "allow"
              : "deny",
        ...(event.reason ? { reason: event.reason } : {}),
      },
      control: {
        id: "exec.approval",
        family: "approval",
      },
      ...(event.reason ? { reason: event.reason } : {}),
      attributes: {
        host: "gateway",
        security: hostSecurity,
        ask: hostAsk,
        segment_count: allowlistEval.segments.length,
        has_agent_id: Boolean(params.agentId?.trim()),
        ...(params.trigger ? { trigger: params.trigger } : {}),
        ...(event.decision ? { decision: event.decision } : {}),
      },
    });
  }
  const inlineEvalHit = inlineEvalFact(params, allowlistEval);
  const allowAlwaysPersistence = await resolveAllowAlwaysPersistenceDecision({
    agentId: params.agentId,
    segments: allowlistEval.segments,
    cwd: params.workdir,
    env: params.env,
    platform: process.platform,
    commandText: params.command,
    strictInlineEval: params.strictInlineEval === true,
    authorizationPlan: allowlistEval.authorizationPlan,
    uncertainCwd: allowlistEval.uncertainCwd,
    runtimePayload: inlineEvalHit !== null,
  });
  const exactCommandDurableApprovalSatisfied = hasExactCommandDurableExecApproval({
    allowlist: approvals.allowlist,
    commandText: allowlistEval.uncertainCwd ? undefined : params.command,
  });
  const gatewayEnforcedCommand =
    shouldPrepareAllowlistExecution && analysisOk
      ? process.platform === "win32"
        ? buildEnforcedShellCommand({
            command: params.command,
            segments: allowlistEval.segments,
            platform: process.platform,
          })
        : allowlistEval.authorizationPlan
          ? buildAuthorizedShellCommandFromPlan({
              plan: allowlistEval.authorizationPlan,
              mode: "enforced",
              segmentSatisfiedBy: allowlistEval.segmentSatisfiedBy,
            })
          : null
      : null;
  const plannedCommand = gatewayEnforcedCommand?.ok ? gatewayEnforcedCommand.command : undefined;
  const enforcedCommand = allowlistSatisfied ? plannedCommand : undefined;
  const allowlistPlanUnavailable = allowlistSatisfied && !enforcedCommand;
  const fallbackEnforcedCommand =
    fallbackSecurity === "allowlist" && allowlistAuthorizationSatisfied
      ? plannedCommand
      : undefined;
  const fallbackAllowlistAuthorizationSatisfied =
    fallbackSecurity === "allowlist" &&
    (allowlistAuthorizationSatisfied || exactCommandDurableApprovalSatisfied);
  const fallbackAllowlistPlanSatisfied =
    exactCommandDurableApprovalSatisfied || fallbackEnforcedCommand !== undefined;
  const applyTimedOutAllowlistFallback = (state: {
    baseDecision: { timedOut: boolean };
    approvedByAsk: boolean;
    deniedReason: string | null;
  }) => {
    if (!state.baseDecision.timedOut || fallbackSecurity !== "allowlist") {
      return state;
    }
    const deniedReason = !fallbackAllowlistAuthorizationSatisfied
      ? "approval-timeout: allowlist-miss"
      : !fallbackAllowlistPlanSatisfied
        ? "approval-timeout: execution-plan-miss"
        : null;
    return { ...state, approvedByAsk: deniedReason === null, deniedReason };
  };
  let assertCommittedAuthorization: (() => void) | undefined;
  const assertCurrent = () => {
    if (!assertCommittedAuthorization) {
      throw new Error("Exec authorization has not been committed");
    }
    assertCommittedAuthorization();
  };
  const durableApprovalRequiresBinding =
    hostSecurity === "allowlist" &&
    durableApprovalSatisfied &&
    (!allowlistSatisfied || (exactCommandDurableApprovalSatisfied && allowlistPlanUnavailable));
  const commitExecutionAuthorization = async (options: {
    source: ExecApprovalUsageAuthorization["source"];
    resolvedPath?: string;
    allowAlwaysDecision?: AllowAlwaysPersistenceDecision;
  }) => {
    const policyAuthorization =
      options.source === "current-policy" || options.source === "ask-fallback";
    const durableApprovalRequired =
      options.source === "current-policy"
        ? durableApprovalRequiresBinding
        : options.source === "ask-fallback"
          ? fallbackSecurity === "allowlist" &&
            exactCommandDurableApprovalSatisfied &&
            fallbackEnforcedCommand === undefined
          : false;
    const durableApprovalRequirement = resolveDurableExecApprovalRequirement({
      durableApprovalRequired,
      allowlist: approvals.allowlist,
      commandText: params.command,
    });
    const delayedAuthorization =
      options.source === "explicit-approval" || options.source === "auto-review";
    assertCommittedAuthorization = await commitExecAuthorizationLocked({
      agentId: params.agentId,
      matches: allowlistMatches,
      command: params.command,
      resolvedPath: options.resolvedPath,
      authorization: {
        source: options.source,
        security: options.source === "ask-fallback" ? fallbackSecurity : hostSecurity,
        ask: hostAsk,
        bypassHostApprovalFloors: params.bypassHostApprovalFloors,
        allowlistSatisfied: allowlistAuthorizationSatisfied || durableApprovalSatisfied,
        ...(delayedAuthorization ? { policySnapshot: evaluationPolicySnapshot } : {}),
        requireAutoAllowSkills:
          policyAuthorization && allowlistEval.segmentSatisfiedBy.includes("skills"),
        requireExactCommandApproval:
          policyAuthorization && durableApprovalRequirement === "exact-command",
        requireDurableAllowlistApproval:
          policyAuthorization && durableApprovalRequirement === "segment-allowlist",
      },
      ...(options.allowAlwaysDecision ? { allowAlwaysDecision: options.allowAlwaysDecision } : {}),
    });
  };
  const hasHeredocSegment =
    allowlistEval.authorizationPlan?.groups.some((group) =>
      group.candidates.some(
        ({ reasons }) => reasons.includes("heredoc") || reasons.includes("here-string"),
      ),
    ) ??
    allowlistEval.segments.some(({ argv, resolution }) =>
      extractShellWrapperInlineCommand(resolution?.effectiveArgv ?? argv)?.startsWith("<<"),
    );
  const requiresHeredocApproval = hasHeredocSegment && allowlistSatisfied;
  const timedOutFallbackRequiresHeredocApproval =
    hasHeredocSegment && fallbackAllowlistAuthorizationSatisfied;
  const requiresInlineEvalApproval = inlineEvalHit !== null;
  const requiresOpaqueProgramApproval =
    !durableApprovalSatisfied &&
    (await opaqueProgramAsk(params, allowlistEval, hostSecurity, hostAsk));
  const requiresAllowlistPlanApproval =
    allowlistPlanUnavailable && !exactCommandDurableApprovalSatisfied;
  const policyRequiresAsk =
    requiresExecApproval({
      ask: hostAsk,
      security: hostSecurity,
      analysisOk,
      allowlistSatisfied,
      durableApprovalSatisfied,
    }) ||
    requiresAllowlistPlanApproval ||
    requiresHeredocApproval ||
    requiresInlineEvalApproval ||
    requiresOpaqueProgramApproval;
  const renewalHint = () => (hasAllowlistMiss ? execApprovalRenewalHint(approvals.allowlist) : "");
  const denyHeadlessApproval = (): ProcessGatewayAllowlistResult => {
    const text = params.approvalFollowupText
      ? `${params.approvalFollowupText}\nCommand: ${params.command}`
      : buildNonInteractiveApprovalDeniedText(params.command);
    return {
      deniedResult: buildExecApprovalDeniedToolResult(
        text + renewalHint(),
        params.workdir,
        "approval_required",
      ),
    };
  };
  if (requiresHeredocApproval) {
    params.warnings.push(
      "Warning: heredoc execution requires reviewer or explicit approval in allowlist mode.",
    );
  }
  if (requiresAllowlistPlanApproval) {
    params.warnings.push(
      `Warning: allowlist auto-execution is unavailable on ${process.platform}; reviewer or explicit approval is required.`,
    );
  }
  if (policyRequiresAsk && params.nonInteractiveApproval && params.autoReview !== true) {
    return denyHeadlessApproval();
  }
  if (
    params.autoReview !== true &&
    (requiresAllowlistPlanApproval || requiresHeredocApproval) &&
    hostAsk === "off" &&
    askFallback === "deny"
  ) {
    const deniedReason = "ask-fallback-deny: execution-plan-miss";
    emitApprovalEvent({
      action: "exec.approval.denied",
      outcome: "denied",
      severity: "medium",
      reason: deniedReason,
    });
    return deny(deniedReason);
  }
  let mutableFileBinding: SystemRunMutableFileBinding | undefined;
  const inspectionSegments = segmentsForInspection(allowlistEval.segments);
  if (
    policyRequiresAsk ||
    durableApprovalRequiresBinding ||
    (allowlistSatisfied &&
      inspectionSegments.some((segment) => segment.shellBinding === "changed-path"))
  ) {
    const prepared = await prepareSystemRunMutableFileBinding({
      command: analysisOk
        ? { kind: "segments", segments: allowlistEval.segments }
        : { kind: "shell", text: params.command },
      cwd: params.workdir,
      env: params.env,
    });
    if (!prepared.ok) {
      if (policyRequiresAsk && params.nonInteractiveApproval) {
        return denyHeadlessApproval();
      }
      return deny(prepared.message);
    }
    mutableFileBinding = prepared.binding;
  }
  const mutableFileApprovalRequiresOneShot =
    mutableFileBinding?.operands.some((operand) => operand.kind === "mutable") ?? false;
  // Saved rules and standing grants for a login-shell script were granted before its payload
  // was pinned; they keep running. Only new prompts become one-shot for that script.
  const savedGrantRequiresOneShot =
    mutableFileBinding?.operands.some(
      (operand) => operand.kind === "mutable" && (operand.executable || !operand.loginShellPayload),
    ) ?? false;
  const runProcessExecRestrictPass = async (proposedOutcome: "allow" | "ask") => {
    processExecRestrictEvaluated = true;
    const built = await ensureProcessExecSubject({
      authorizationPlan: allowlistEval.authorizationPlan,
      mutableFileBinding,
      uncertainCwd: allowlistEval.uncertainCwd,
      inlineEvalHit: inlineEvalHit !== null,
      shell: shell?.shell,
    });
    const result = await evaluateProcessExecRestrictPolicies({
      policies: processExecPolicies,
      subject: built.subject,
      proposedOutcome,
      runId: params.runId,
      sessionId: params.sessionId,
      sessionKey: params.sessionKey,
      abortSignal: params.signal,
    });
    processExecPolicyIds = result.policyIds;
    return { built, result };
  };

  if (bypassApprovals && hasProcessExecPolicies) {
    const { built, result } = await runProcessExecRestrictPass("allow");
    if (result.decision === "abstain") {
      await emitProcessExecAudit("allow", { policyIds: result.policyIds });
      return {};
    }
    if (result.decision === "deny") {
      await emitProcessExecAudit("deny", {
        policyIds: result.policyIds,
        reason: result.reason,
      });
      return deny(result.reason);
    }
    processExecPolicyAsked = true;
    processExecPolicyRequiredExplicitApproval = true;
    for (const reason of result.reasons) {
      params.warnings.push(`Process policy review: ${reason}`);
    }
    if (!mutableFileBinding) {
      mutableFileBinding = built.mutableFileBinding ?? { commands: [], operands: [] };
    }
  }

  const cronExecutionSource =
    params.runId && params.agentId ? lookupCronRunExecSource(params.runId) : undefined;
  const cronStandingGrantEligible =
    !bypassApprovals &&
    policyRequiresAsk &&
    hostAsk !== "always" &&
    hostSecurity !== "deny" &&
    cronExecutionSource !== undefined &&
    cronExecutionSource.agentId === params.agentId &&
    !savedGrantRequiresOneShot &&
    !requiresInlineEvalApproval &&
    !requiresHeredocApproval;
  if (cronStandingGrantEligible) {
    let consumeGrant: Awaited<ReturnType<typeof prepareCronStandingGrantConsumption>>;
    try {
      consumeGrant = await prepareCronStandingGrantConsumption(params, cronExecutionSource, {
        security: hostSecurity,
        ask: hostAsk,
      });
    } catch {
      consumeGrant = undefined;
    }
    if (consumeGrant) {
      if (hasProcessExecPolicies && !processExecRestrictEvaluated) {
        const { built, result } = await runProcessExecRestrictPass("allow");
        if (result.decision === "deny") {
          await emitProcessExecAudit("deny", {
            policyIds: result.policyIds,
            reason: result.reason,
          });
          return deny(result.reason);
        }
        if (result.decision === "ask") {
          processExecPolicyAsked = true;
          processExecPolicyRequiredExplicitApproval = true;
          for (const reason of result.reasons) {
            params.warnings.push(`Process policy review: ${reason}`);
          }
          if (!mutableFileBinding) {
            mutableFileBinding = built.mutableFileBinding ?? { commands: [], operands: [] };
          }
          consumeGrant = undefined;
        } else {
          await emitProcessExecAudit("allow", { policyIds: result.policyIds });
        }
      }
    }
    if (consumeGrant) {
      const consume = consumeGrant.consume;
      const emitGrantEvent = (approved: boolean, reason: string) =>
        emitApprovalEvent({
          action: approved ? "exec.approval.approved" : "exec.approval.denied",
          outcome: approved ? "success" : "denied",
          severity: "medium",
          reason,
          decision: "standing-grant",
        });
      return {
        execCommandOverride: enforcedCommand,
        assertCurrent: consumeGrant.assertCurrent,
        initiateSpawn: consumeGrant.initiateSpawn,
        releaseSpawn: consumeGrant.releaseSpawn,
        revalidateBeforeExecution: async () => {
          let grantUse: Awaited<ReturnType<typeof consume>> | undefined;
          try {
            grantUse = await consume(params.signal);
          } catch {
            grantUse = undefined;
          }
          const grant = grantUse?.outcome === "consumed" ? grantUse.grant : undefined;
          if (grant && (grant.expiresAtMs === null || grant.expiresAtMs > Date.now())) {
            emitGrantEvent(
              true,
              `standing-grant grant=${grant.grantId} approval=${grant.mintedByApprovalId}`,
            );
            return undefined;
          }
          const reason = grant ? "expired" : (grantUse?.outcome ?? "grant-store-unavailable");
          emitGrantEvent(false, `standing-grant-invalidated ${reason}`);
          return buildGatewayExecApprovalDeniedToolResult({
            policyDenied: grantUse !== undefined,
            deniedReason: `standing grant no longer valid (${reason}); the next occurrence will prompt for approval again`,
            command: params.command,
            cwd: params.workdir,
          });
        },
      };
    }
  }
  let requiresAsk =
    processExecPolicyAsked ||
    (!bypassApprovals &&
      (policyRequiresAsk || (durableApprovalRequiresBinding && savedGrantRequiresOneShot)));

  if (
    !requiresAsk &&
    !hasAllowlistMiss &&
    hasProcessExecPolicies &&
    !processExecRestrictEvaluated
  ) {
    const { built, result } = await runProcessExecRestrictPass("allow");
    if (result.decision === "deny") {
      await emitProcessExecAudit("deny", {
        policyIds: result.policyIds,
        reason: result.reason,
      });
      return deny(result.reason);
    }
    if (result.decision === "ask") {
      processExecPolicyAsked = true;
      processExecPolicyRequiredExplicitApproval = true;
      requiresAsk = true;
      for (const reason of result.reasons) {
        params.warnings.push(`Process policy review: ${reason}`);
      }
      if (!mutableFileBinding) {
        mutableFileBinding = built.mutableFileBinding ?? { commands: [], operands: [] };
      }
    }
  }
  const autoReviewEnforcedCommand = allowlistEval.segments.some((segment) => segment.inspection)
    ? undefined
    : plannedCommand;
  const autoReviewBlockedByShellStartup = inspectionSegments.some((segment) =>
    hasPosixShellStartupBeforeInlineCommand(segment.argv),
  );
  const plan = allowlistEval.authorizationPlan;
  const reviewPlan = plan?.ok ? plan : plan?.reviewPlan;
  const dispatchEligibility = resolveUnpinnedAutoApprovalEligibility({
    authorizationPlan: reviewPlan,
    binding: mutableFileBinding,
  });
  const reviewedCommand =
    dispatchEligibility.eligible && reviewPlan && mutableFileBinding
      ? buildReviewedShellCommandFromPlan({
          plan: reviewPlan,
          binding: mutableFileBinding,
          segmentSatisfiedBy: plan?.ok ? allowlistEval.segmentSatisfiedBy : undefined,
        })
      : undefined;
  const boundApprovedCommand = reviewedCommand?.ok ? reviewedCommand.command : undefined;
  const approvedEnforcedCommand = boundApprovedCommand ?? autoReviewEnforcedCommand;
  const unpinnedEligibility =
    autoReviewEnforcedCommand !== undefined
      ? { eligible: true as const }
      : dispatchEligibility.eligible && approvedEnforcedCommand === undefined
        ? {
            eligible: false as const,
            reason: EXEC_AUTO_REVIEW_DISPATCH_IDENTITY_WARNING,
          }
        : dispatchEligibility;
  const approvalAllowAlwaysPersistence =
    params.approvalTransport ||
    mutableFileApprovalRequiresOneShot ||
    processExecPolicyAsked ||
    (requiresAllowlistPlanApproval && allowAlwaysPersistence.kind === "patterns")
      ? ONE_SHOT_ALLOW_ALWAYS
      : allowAlwaysPersistence;
  const approvalAllowedDecisions = resolveExecApprovalAllowedDecisions({
    ask: hostAsk,
    allowAlways: evaluationPolicySnapshot.allowAlways,
    allowAlwaysPersistence: approvalAllowAlwaysPersistence,
  });
  const approvalUnavailableDecisions = resolveExecApprovalUnavailableDecisions({
    ask: hostAsk,
    allowAlways: evaluationPolicySnapshot.allowAlways,
    allowAlwaysPersistence: approvalAllowAlwaysPersistence,
  });
  const unavailableDecisionRequestParams =
    approvalUnavailableDecisions.length > 0
      ? { unavailableDecisions: approvalUnavailableDecisions }
      : {};
  if (requiresAsk) {
    const bindApprovalExecution = (execCommand: string | undefined) =>
      params.approvalTransport?.bindExecution({
        command: params.command,
        execCommand: execCommand ?? params.command,
        cwd: params.workdir,
        env: params.env,
        pty: params.pty,
      });
    if (!mutableFileBinding) {
      return deny("SYSTEM_RUN_DENIED: mutable file approval binding is unavailable");
    }
    const approvalContext = {
      binding: mutableFileBinding,
      cwdSnapshot: approvedCwdSnapshot,
      command: params.command,
      cwd: params.workdir,
      env: params.env,
    };
    const resolveApprovalDrift = () => resolveGatewayExecApprovalDrift(approvalContext);
    const revalidateBeforeExecution =
      approvedCwdSnapshot || mutableFileBinding.operands.length > 0
        ? () => revalidateGatewayExecApprovalBinding(approvalContext)
        : undefined;
    const authorizationCandidates = reviewPlan?.ok
      ? reviewPlan.groups.flatMap((group) => group.candidates)
      : [];
    const autoReviewSingleSegment =
      authorizationCandidates.length === 1 && allowlistEval.segmentSatisfiedBy[0] !== "safeBuiltins"
        ? authorizationCandidates[0]?.sourceSegment
        : undefined;
    const autoReviewResolvedPath = autoReviewSingleSegment
      ? await resolveExecutionTargetTrustPath(autoReviewSingleSegment.resolution, params.workdir)
      : undefined;
    if (params.autoReview === true && autoReviewBlockedByShellStartup) {
      params.warnings.push(EXEC_AUTO_REVIEW_SHELL_STARTUP_WARNING);
    }
    const autoReviewBlockedByDispatchIdentity = !unpinnedEligibility.eligible;
    if (
      params.autoReview === true &&
      !autoReviewBlockedByShellStartup &&
      !unpinnedEligibility.eligible
    ) {
      params.warnings.push(unpinnedEligibility.reason);
    }
    const canAutoReviewApprovalMiss =
      !processExecPolicyAsked &&
      params.autoReview === true &&
      hostAsk !== "always" &&
      Math.max(authorizationCandidates.length, inspectionSegments.length) <=
        MAX_GATEWAY_AUTO_REVIEW_CANDIDATES &&
      !autoReviewBlockedByShellStartup &&
      !autoReviewBlockedByDispatchIdentity;
    let autoReviewRequiresHumanApproval =
      (params.autoReview === true && autoReviewBlockedByShellStartup) ||
      (params.autoReview === true && autoReviewBlockedByDispatchIdentity) ||
      (params.autoReview === true && hostAsk !== "always" && !canAutoReviewApprovalMiss) ||
      requiresAllowlistPlanApproval ||
      requiresHeredocApproval;
    if (canAutoReviewApprovalMiss) {
      const reviewer = params.autoReviewer ?? defaultExecAutoReviewer;
      bindApprovalExecution(approvedEnforcedCommand);
      const reviewInput = {
        command: params.command,
        argv: analysisOk && autoReviewResolvedPath ? autoReviewSingleSegment?.argv : undefined,
        resolvedPath: autoReviewResolvedPath,
        cwd: params.workdir,
        envKeys: Object.keys(params.requestedEnv ?? {}).toSorted(),
        hostAddedEnvKeys: params.hostAddedEnvKeys,
        host: "gateway" as const,
        reason: requiresInlineEvalApproval
          ? "strict-inline-eval"
          : hasHeredocSegment
            ? "heredoc"
            : autoReviewEnforcedCommand === undefined
              ? "execution-plan-miss"
              : hasAllowlistMiss || requiresOpaqueProgramApproval
                ? "allowlist-miss"
                : "approval-required",
        analysis: {
          parsed: analysisOk,
          allowlistMatched: allowlistSatisfied,
          durableApprovalMatched: durableApprovalSatisfied,
          inlineEval: requiresInlineEvalApproval,
          heredoc: hasHeredocSegment,
        },
        agent: { id: params.agentId, sessionKey: params.sessionKey },
      } satisfies Parameters<typeof reviewer>[0];
      const startedReview = beginExecAutoReview(params);
      publishGatewayGuardianReview(params, startedReview);
      let decision: Awaited<ReturnType<typeof reviewer>>;
      try {
        const pendingDecision = params.approvalTransport
          ? params.approvalTransport.review(reviewInput, startedReview?.id)
          : resolveExecAutoReviewDecision(reviewer, reviewInput);
        decision = params.signal
          ? await abortable(params.signal, pendingDecision)
          : await pendingDecision;
        params.signal?.throwIfAborted();
      } catch (error) {
        const aborted = recordExecAutoReview(params, startedReview, reviewInput.reason, "aborted");
        publishGatewayGuardianReview(params, aborted);
        throw error;
      }
      const review = recordExecAutoReview(params, startedReview, reviewInput.reason, decision);
      publishGatewayGuardianReview(params, review);
      switch (decision.decision) {
        case "allow-once": {
          if (decision.risk !== "low" && decision.risk !== "medium") {
            break;
          }
          if (hasProcessExecPolicies && !processExecRestrictEvaluated) {
            const { result: restrictResult } = await runProcessExecRestrictPass("allow");
            if (restrictResult.decision === "deny") {
              await emitProcessExecAudit("deny", {
                policyIds: restrictResult.policyIds,
                reason: restrictResult.reason,
              });
              return deny(restrictResult.reason);
            }
            if (restrictResult.decision === "ask") {
              processExecPolicyRequiredExplicitApproval = true;
              for (const reason of restrictResult.reasons) {
                params.warnings.push(`Process policy review: ${reason}`);
              }
              break;
            }
          }
          const deniedResult = await revalidateGatewayExecApprovalBinding(approvalContext);
          if (deniedResult) {
            return { deniedResult };
          }
          params.warnings.push(
            `Exec auto-review allowed once (${formatExecAutoReviewAssessment(decision)}): ${decision.rationale}`,
          );
          emitApprovalEvent({
            action: "exec.approval.approved",
            outcome: "success",
            severity: "medium",
            decision: "auto-review",
          });
          await emitProcessExecAudit("allow");
          await commitExecutionAuthorization({
            source: "auto-review",
            resolvedPath: autoReviewResolvedPath,
          });
          return {
            execCommandOverride: approvedEnforcedCommand,
            assertCurrent,
            ...(revalidateBeforeExecution ? { revalidateBeforeExecution } : {}),
          };
        }
        case "deny": {
          emitApprovalEvent({
            action: "exec.approval.denied",
            outcome: "denied",
            severity: "medium",
            decision: "auto-review",
          });
          await emitProcessExecAudit("deny", { reason: decision.rationale });
          return {
            deniedResult: buildExecAutoReviewDeniedToolResult({
              command: params.command,
              cwd: params.workdir,
              decision,
              review,
            }),
          };
        }
        case "ask":
          break;
        default:
          throw new Error("Unsupported exec auto-review decision", {
            cause: decision satisfies never,
          });
      }
      params.warnings.push(
        `Exec auto-review deferred to human approval (${formatExecAutoReviewAssessment(decision)}): ${decision.rationale}`,
      );
      autoReviewRequiresHumanApproval = true;
    }
    if (hasProcessExecPolicies && !processExecRestrictEvaluated) {
      const { result: restrictResult } = await runProcessExecRestrictPass("ask");
      if (restrictResult.decision === "deny") {
        await emitProcessExecAudit("deny", {
          policyIds: restrictResult.policyIds,
          reason: restrictResult.reason,
        });
        return deny(restrictResult.reason);
      }
      if (restrictResult.decision === "ask") {
        processExecPolicyRequiredExplicitApproval = true;
        for (const reason of restrictResult.reasons) {
          params.warnings.push(`Process policy review: ${reason}`);
        }
      }
    }
    if (params.nonInteractiveApproval) {
      await emitProcessExecAudit("deny", { reason: "non-interactive-approval" });
      return denyHeadlessApproval();
    }

    bindApprovalExecution(boundApprovedCommand ?? enforcedCommand);
    const registerGatewayApproval = async (approvalId: string) =>
      await registerExecApprovalRequestForHostOrThrow({
        approvalTransport: params.approvalTransport,
        approvalId,
        command: params.command,
        env: params.requestedEnv,
        workdir: params.workdir,
        host: "gateway",
        security: hostSecurity,
        ask: hostAsk,
        ...unavailableDecisionRequestParams,
        commandHighlighting: params.commandHighlighting,
        warningText: params.warnings.join("\n").trim() || undefined,
        agentId: params.agentId,
        sessionKey: params.sessionKey,
        sessionId: params.sessionId,
        runId: params.runId,
        toolCallId: params.toolCallId,
        trigger: params.trigger,
        approvalReviewerDeviceIds: params.approvalReviewerDeviceId
          ? [params.approvalReviewerDeviceId]
          : undefined,
        resolvedPath: await resolveApprovalAuditTrustPath(
          allowlistEval.segments[0]?.resolution ?? null,
          params.workdir,
        ),
        ...buildExecApprovalTurnSourceContext(params),
      });
    const approvalRoute = await createExecApprovalRequestRoute({
      warnings: params.warnings,
      approvalRunningNoticeMs: params.approvalRunningNoticeMs,
      createApprovalSlug,
      turnSourceChannel: params.turnSourceChannel,
      turnSourceAccountId: params.turnSourceAccountId,
      register: registerGatewayApproval,
      askFallback,
      resolveTimedOut: applyTimedOutAllowlistFallback,
      requiresExplicitApproval:
        requiresInlineEvalApproval || processExecPolicyRequiredExplicitApproval,
      requiresAutoReviewHumanApproval:
        autoReviewRequiresHumanApproval ||
        requiresHeredocApproval ||
        timedOutFallbackRequiresHeredocApproval,
    });
    const {
      approvalId,
      approvalSlug,
      warningText,
      expiresAtMs,
      preResolvedDecision,
      initiatingSurface,
      sentApproverDms,
      unavailableReason,
    } = approvalRoute;
    emitApprovalEvent({
      action: "exec.approval.requested",
      outcome: "success",
      severity: "low",
    });
    if (approvalRoute.kind === "inline") {
      const strictInlineEvalDecision = approvalRoute.state;

      if (strictInlineEvalDecision.deniedReason || !strictInlineEvalDecision.approvedByAsk) {
        const inlineDeniedReason = strictInlineEvalDecision.deniedReason ?? "approval-required";
        emitApprovalEvent({
          action: "exec.approval.denied",
          outcome: "denied",
          severity: "medium",
          reason: inlineDeniedReason,
          decision: preResolvedDecision,
        });
        await emitProcessExecAudit("deny", {
          decisionRef: approvalId,
          reason: inlineDeniedReason,
        });
        throw execDeniedError(
          buildHeadlessExecApprovalDeniedMessage({
            trigger: params.trigger,
            host: "gateway",
            security: hostSecurity,
            ask: hostAsk,
            askFallback,
          }),
        );
      }

      const deniedReason = await resolveApprovalDrift();
      if (deniedReason) {
        await emitProcessExecAudit("deny", {
          decisionRef: approvalId,
          reason: deniedReason,
        });
        return deny(deniedReason, approvalId);
      }

      emitApprovalEvent({
        action: "exec.approval.approved",
        outcome: "success",
        severity: "medium",
        decision: null,
      });
      await emitProcessExecAudit("allow", { decisionRef: approvalId });
      await commitExecutionAuthorization({
        source: "ask-fallback",
        resolvedPath: await resolveApprovalAuditTrustPath(
          allowlistEval.segments[0]?.resolution ?? null,
          params.workdir,
        ),
      });
      const execCommandOverride =
        fallbackSecurity === "allowlist" ? fallbackEnforcedCommand : enforcedCommand;
      return {
        execCommandOverride,
        allowWithoutEnforcedCommand: execCommandOverride === undefined,
        assertCurrent,
        ...(revalidateBeforeExecution ? { revalidateBeforeExecution } : {}),
      };
    }
    const resolvedPath = await resolveApprovalAuditTrustPath(
      allowlistEval.segments[0]?.resolution ?? null,
      params.workdir,
    );
    const resolveApprovalForExecution = async (onFailure: () => void | Promise<void>) => {
      const approvalOutcome = await resolveExecApprovalWaitOutcome({
        approvalTransport: params.approvalTransport,
        approvalId,
        expiresAtMs,
        preResolvedDecision,
        signal: params.signal,
        askFallback,
        resolveTimedOut: applyTimedOutAllowlistFallback,
        requiresExplicitApproval:
          requiresInlineEvalApproval || processExecPolicyRequiredExplicitApproval,
        requiresAutoReviewHumanApproval:
          autoReviewRequiresHumanApproval ||
          requiresHeredocApproval ||
          timedOutFallbackRequiresHeredocApproval,
      });
      if (approvalOutcome.kind === "run-aborted") {
        return {
          deniedReason: "run-aborted",
          requestFailed: false,
          runAborted: true,
          authorizationSource: "explicit-approval" as const,
          allowAlwaysDecision: undefined,
        };
      }
      if (approvalOutcome.kind === "request-failed") {
        await onFailure();
        emitApprovalEvent({
          action: "exec.approval.denied",
          outcome: "error",
          severity: "high",
          reason: "approval-request-failed",
        });
        return {
          deniedReason: params.approvalTransport
            ? "approval-request-failed: retry from a new worker turn"
            : "approval-request-failed",
          requestFailed: true,
          authorizationSource: "explicit-approval" as const,
          allowAlwaysDecision: undefined,
        };
      }

      const { decision, state: resolvedDecision } = approvalOutcome;
      const { approvedByAsk } = resolvedDecision;
      let { deniedReason } = resolvedDecision;

      if (!approvedByAsk && hasAllowlistMiss) {
        deniedReason = deniedReason ?? "allowlist-miss";
      }

      if (!deniedReason && approvedByAsk) {
        const bindingDenied = await resolveApprovalDrift();
        if (bindingDenied) {
          deniedReason = bindingDenied;
        }
      }

      emitApprovalEvent({
        action: deniedReason ? "exec.approval.denied" : "exec.approval.approved",
        outcome: deniedReason ? "denied" : "success",
        severity: "medium",
        reason: deniedReason ?? undefined,
        decision,
      });
      return {
        deniedReason,
        requestFailed: false,
        authorizationSource:
          decision === null ? ("ask-fallback" as const) : ("explicit-approval" as const),
        allowAlwaysDecision:
          decision === "allow-always" && !cronExecutionSource
            ? approvalAllowAlwaysPersistence
            : undefined,
        execCommandOverride:
          decision === null && fallbackSecurity === "allowlist"
            ? fallbackEnforcedCommand
            : (boundApprovedCommand ?? enforcedCommand),
      };
    };

    const commitApprovalDecision = (
      decision: Awaited<ReturnType<typeof resolveApprovalForExecution>>,
    ) =>
      commitExecutionAuthorization({
        source: decision.authorizationSource,
        resolvedPath: resolvedPath ?? undefined,
        ...(decision.allowAlwaysDecision
          ? { allowAlwaysDecision: decision.allowAlwaysDecision }
          : {}),
      });

    if (
      params.approvalFollowupMode === undefined &&
      (unavailableReason === null ||
        (unavailableReason === "initiating-platform-unsupported" &&
          (approvalRoute.hasAlternateDeliveryRoute || typeof preResolvedDecision === "string")))
    ) {
      const emitApprovalLifecycle = (phase: "waiting-approval" | "approval-resolved") => {
        if (params.runId) {
          emitAgentEvent({
            runId: params.runId,
            sessionKey: params.sessionKey,
            sessionId: params.sessionId,
            stream: "lifecycle",
            data: {
              phase,
              approvalId,
              toolCallId: params.toolCallId,
              ...(phase === "waiting-approval" ? { command: params.command, host: "gateway" } : {}),
            },
          });
        }
      };
      emitApprovalLifecycle("waiting-approval");
      let approvalDecision: Awaited<ReturnType<typeof resolveApprovalForExecution>>;
      try {
        approvalDecision = await resolveApprovalForExecution(() => undefined);
      } finally {
        emitApprovalLifecycle("approval-resolved");
      }
      if (approvalDecision.runAborted) {
        params.signal?.throwIfAborted();
      }
      if (approvalDecision.deniedReason) {
        return deny(approvalDecision.deniedReason, approvalId, {
          policyDenied: !approvalDecision.requestFailed && !approvalDecision.runAborted,
        });
      }

      params.signal?.throwIfAborted();
      await commitApprovalDecision(approvalDecision);
      params.signal?.throwIfAborted();
      return {
        execCommandOverride: approvalDecision.execCommandOverride,
        allowWithoutEnforcedCommand: approvalDecision.execCommandOverride === undefined,
        assertCurrent,
        ...(revalidateBeforeExecution ? { revalidateBeforeExecution } : {}),
      };
    }

    const lifetime = resolveExecLifetime(params.timeoutSec, params.defaultTimeoutSec, false);
    const followupTarget = buildExecApprovalFollowupTarget(params, approvalId);
    const recordOutcome = await params.admitShellDispatch?.();
    let gatewayInvocationStarted = false;
    const sendDeniedFollowup = async (reason: string) => {
      if (!gatewayInvocationStarted) {
        await recordOutcome?.({ kind: "not-dispatched" });
      }
      return sendExecApprovalFollowupResult(
        followupTarget,
        `Exec denied (gateway id=${approvalId}, ${reason}): ${params.command}`,
      );
    };
    const denyApprovalStateWriteFailure = async () => {
      emitApprovalEvent({
        action: "exec.approval.denied",
        outcome: "error",
        severity: "high",
        reason: "approval-state-write-failed",
      });
      await sendDeniedFollowup("approval-state-write-failed");
    };
    const sendApprovalRequestFailedFollowup = async () => {
      if (!params.signal?.aborted) {
        await sendDeniedFollowup("approval-request-failed");
      }
    };

    void (async () => {
      const approvalDecision = await resolveApprovalForExecution(sendApprovalRequestFailedFollowup);
      if (approvalDecision.requestFailed || approvalDecision.runAborted || params.signal?.aborted) {
        return;
      }

      if (approvalDecision.deniedReason) {
        await sendDeniedFollowup(approvalDecision.deniedReason);
        return;
      }

      let admitted:
        | { status: "started"; run: Awaited<ReturnType<typeof runExecProcess>> }
        | { status: "approval-state-write-failed" }
        | { status: "operand-drift"; message: string }
        | { status: "run-aborted" }
        | { status: "spawn-failed" };
      try {
        admitted = await runWithGatewayIndependentRootWorkAdmission(async () => {
          if (params.signal?.aborted) {
            return { status: "run-aborted" as const };
          }
          try {
            await commitApprovalDecision(approvalDecision);
          } catch {
            return { status: "approval-state-write-failed" as const };
          }
          if (params.signal?.aborted) {
            return { status: "run-aborted" as const };
          }

          const bindingDenied = await resolveApprovalDrift();
          if (bindingDenied) {
            return {
              status: "operand-drift" as const,
              message: bindingDenied,
            };
          }
          let run: Awaited<ReturnType<typeof runExecProcess>>;
          let finalBindingDenied: string | undefined;
          const finalBindingDeniedError = new Error("gateway approval changed before spawn");
          try {
            gatewayInvocationStarted = true;
            run = await runExecProcess({
              approvalTransport: params.approvalTransport,
              spillOwner: params.spillOwner,
              command: params.command,
              title: params.title,
              execCommand: approvalDecision.execCommandOverride,
              workdir: params.workdir,
              env: params.env,
              shellPathBaseline: params.shellPathBaseline,
              secretEgressBindings: params.secretEgressBindings,
              durable: params.durable,
              sessionId: params.sessionId,
              githubProfileDir: params.githubProfileDir,
              pathPrepend: params.pathPrepend,
              sandbox: undefined,
              containerWorkdir: null,
              usePty: params.pty,
              warnings: params.warnings,
              maxOutput: params.maxOutput,
              pendingMaxOutput: params.pendingMaxOutput,
              cleanupMs: params.cleanupMs,
              notifyOnExit: false,
              notifyOnExitEmptySuccess: false,
              scopeKey: params.scopeKey,
              sessionKey: params.notifySessionKey ?? params.sessionKey,
              startedByRunId: params.runId,
              agentId: params.agentId,
              timeoutSec: lifetime.killAfterSec,
              startupSignal: params.signal,
              assertCurrent,
              beforeSpawn: async () => {
                finalBindingDenied = await resolveApprovalDrift();
                if (finalBindingDenied) {
                  throw finalBindingDeniedError;
                }
                return undefined;
              },
            });
          } catch (error) {
            if (params.signal?.aborted) {
              return { status: "run-aborted" as const };
            }
            if (error === finalBindingDeniedError && finalBindingDenied) {
              return { status: "operand-drift" as const, message: finalBindingDenied };
            }
            return { status: "spawn-failed" as const };
          }

          markBackgrounded(run.session);
          return { status: "started" as const, run };
        }, "exec-host:approval");
      } catch (error) {
        if (error instanceof GatewayDrainingError) {
          await sendDeniedFollowup("gateway-draining");
          return;
        }
        admitted = { status: "spawn-failed" };
      }

      if (admitted.status === "approval-state-write-failed") {
        await denyApprovalStateWriteFailure();
        return;
      }
      if (admitted.status === "run-aborted") {
        return;
      }
      if (admitted.status === "operand-drift") {
        await recordOutcome?.({ kind: "not-dispatched" });
        await sendExecApprovalFollowupResult(followupTarget, admitted.message);
        return;
      }
      if (admitted.status === "spawn-failed") {
        await sendDeniedFollowup("spawn-failed");
        return;
      }

      const { run } = admitted;

      const outcome = await run.promise;
      if (!outcome.timedOut && isShellCleanupCertain(run.session) && hasObservedExit(outcome)) {
        await recordOutcome?.({ kind: "exited", exitCode: outcome.exitCode });
      }
      const dynamicFollowupText = await resolveGatewayExecApprovalFollowupText({
        approvalFollowup: params.approvalFollowup,
        approvalId,
        sessionId: run.session.id,
        trigger: params.trigger,
        outcome,
      });
      const approvalFollowupText = normalizeStringEntries([
        params.approvalFollowupText ?? "",
        dynamicFollowupText ?? "",
      ]).join("\n\n");
      const summary = buildGatewayExecApprovalFollowupSummary({
        approvalId,
        sessionId: run.session.id,
        outcome,
        trigger: params.trigger,
        approvalFollowupText,
      });
      await sendExecApprovalFollowupResult(followupTarget, summary);
    })()
      .catch(async (): Promise<void> => {
        if (gatewayInvocationStarted || params.signal?.aborted) {
          return;
        }
        await sendApprovalRequestFailedFollowup();
      })
      .catch(() => undefined);

    await emitProcessExecAudit("ask", { decisionRef: approvalId });
    return {
      pendingResult: buildExecApprovalPendingToolResult({
        host: "gateway",
        command: params.command,
        cwd: params.workdir,
        warningText,
        approvalId,
        approvalSlug,
        expiresAtMs,
        initiatingSurface,
        sentApproverDms,
        unavailableReason,
        allowedDecisions: approvalAllowedDecisions,
        processContinuationAvailable: params.processContinuationAvailable,
      }),
    };
  }

  if (hasAllowlistMiss) {
    await emitProcessExecAudit("deny", { reason: "allowlist-miss" });
    throw execDeniedError(buildGatewayExecAllowlistDeniedMessage(allowlistEval) + renewalHint());
  }

  await commitExecutionAuthorization({
    source: "current-policy",
    resolvedPath: await resolveApprovalAuditTrustPath(
      allowlistEval.segments[0]?.resolution ?? null,
      params.workdir,
    ),
  });
  await emitProcessExecAudit("allow");

  return {
    execCommandOverride: enforcedCommand,
    assertCurrent,
    ...(approvedCwdSnapshot
      ? {
          revalidateBeforeExecution: () =>
            revalidateGatewayExecApprovalBinding({
              cwdSnapshot: approvedCwdSnapshot,
              command: params.command,
              cwd: params.workdir,
              env: params.env,
            }),
        }
      : {}),
  };
}
