import { normalizeStringEntries } from "@openclaw/normalization-core/string-normalization";
import { emitAgentEvent } from "../infra/agent-events.js";
import { segmentsForInspection } from "../infra/command-analysis/risks.js";
import { lookupCronRunExecSource } from "../infra/cron-run-exec-source.js";
import { emitTrustedSecurityEvent } from "../infra/diagnostic-events.js";
import { maskExecApprovalCommand } from "../infra/exec-approval-command-display.js";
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
import { extractShellWrapperInlineCommand } from "../infra/shell-wrapper-resolution.js";
import {
  formatShellApproval,
  matchShellReceiver,
  prepareShellReceiver,
  prepareSystemRunMutableFileBinding,
  SHELL_ALLOWLIST_MISS_GUIDANCE,
  type SystemRunMutableFileBinding,
} from "../infra/system-run-approval-binding.js";
import { captureApprovedCwdSnapshot } from "../infra/system-run-cwd-binding.js";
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
import { resolveHostShellPath, resolveHostShellCommand } from "./bash-tools.exec-host-spawn.js";
import { inlineEvalFact, opaqueProgramAsk } from "./bash-tools.exec-interpreter-approval.js";
import { ExecProcessPreflightError } from "./bash-tools.exec-launch.js";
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
  const cwdAuthorizationBound = hostSecurity === "allowlist" || hostAsk !== "off";
  const capturedCwd = cwdAuthorizationBound
    ? await captureApprovedCwdSnapshot(params.workdir)
    : undefined;
  if (capturedCwd && !capturedCwd.ok) {
    return deny(capturedCwd.message);
  }
  let approvedCwdSnapshot = capturedCwd?.snapshot;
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
  const inlineEvalHit = inlineEvalFact(params, allowlistEval);
  if (shell && inlineEvalHit && !approvedCwdSnapshot) {
    const captured = await captureApprovedCwdSnapshot(params.workdir);
    if (!captured.ok) {
      return deny(captured.message);
    }
    approvedCwdSnapshot = captured.snapshot;
  }
  const gatewayEnforcedCommand =
    shouldPrepareAllowlistExecution && allowlistEval.analysisOk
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
  const nativeCommand =
    hostSecurity === "allowlist" && allowlistEval.allowlistSatisfied
      ? (plannedCommand ?? params.command)
      : params.command;
  const hostPath = shell && approvedCwdSnapshot ? resolveHostShellPath(params) : undefined;
  const receiver =
    shell && hostPath
      ? await prepareShellReceiver({
          argv: resolveHostShellCommand(shell, nativeCommand, hostPath.pathPrepend).argv,
          cwd: params.workdir,
          env: shell.shell.includes("/") ? params.env : { ...params.env, PATH: hostPath.shellPath },
          allowlist: approvals.allowlist,
        })
      : undefined;
  if (receiver && !receiver.ok) {
    return deny(receiver.message);
  }
  const privateShell = receiver && !receiver.installed;
  const receiverAllowed = !privateShell || Boolean(receiver.receiverRuleKey);
  const approvalContext: Parameters<typeof revalidateGatewayExecApprovalBinding>[0] = {
    agentId: params.agentId,
    binding: receiver?.binding,
    cwdSnapshot: approvedCwdSnapshot,
    command: params.command,
    cwd: params.workdir,
    env: params.env,
  };
  const analysisOk = allowlistEval.analysisOk;
  const commandAllowlisted = analysisOk && allowlistEval.allowlistSatisfied;
  const allowlistAuthorizationSatisfied = receiverAllowed && commandAllowlisted;
  const allowlistSatisfied = hostSecurity === "allowlist" && allowlistAuthorizationSatisfied;
  const obsoleteGeneratedApprovalCount = countObsoleteGeneratedExecApprovals(approvals.file);
  if (hostSecurity === "allowlist" && !allowlistSatisfied && obsoleteGeneratedApprovalCount > 0) {
    params.warnings.push(
      `${obsoleteGeneratedApprovalCount} older generated exec ${obsoleteGeneratedApprovalCount === 1 ? "approval is" : "approvals are"} inactive because they are not tied to a working directory. Run "openclaw doctor --fix", then rerun the workflow and choose "Always allow here".`,
    );
  }
  const durableCommandAllowed = hasDurableExecApproval({
    analysisOk,
    segmentAllowlistEntries: allowlistEval.segmentAllowlistEntries,
    allowlist: approvals.allowlist,
    commandText: allowlistEval.uncertainCwd ? undefined : params.command,
  });
  const durableApprovalSatisfied = receiverAllowed && durableCommandAllowed;
  const commandAllowed = commandAllowlisted || durableCommandAllowed;
  const hasAllowlistMiss =
    hostSecurity === "allowlist" &&
    (!analysisOk || !allowlistSatisfied) &&
    !durableApprovalSatisfied;
  if (params.participationDenyMisses && hasAllowlistMiss) {
    return deny(commandAllowed ? "participant-shell-allowlist-miss" : "participant-allowlist-miss");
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
  const exactCommandDurableApprovalSatisfied =
    receiverAllowed &&
    hasExactCommandDurableExecApproval({
      allowlist: approvals.allowlist,
      commandText: allowlistEval.uncertainCwd ? undefined : params.command,
    });
  const enforcedCommand = allowlistSatisfied ? plannedCommand : undefined;
  const allowlistPlanUnavailable = allowlistSatisfied && !enforcedCommand;
  const fallbackEnforcedCommand =
    fallbackSecurity === "allowlist" && commandAllowlisted ? plannedCommand : undefined;
  const fallbackAllowlistAuthorizationSatisfied =
    fallbackSecurity === "allowlist" &&
    (commandAllowlisted || exactCommandDurableApprovalSatisfied);
  const fallbackAllowlistPlanSatisfied =
    exactCommandDurableApprovalSatisfied || fallbackEnforcedCommand !== undefined;
  const receiverRuleFor = (command: string) =>
    privateShell && shell && command !== nativeCommand
      ? (matchShellReceiver(
          approvals.allowlist,
          receiver.realPath,
          resolveHostShellCommand(shell, command, hostPath?.pathPrepend).argv,
          params.workdir,
        ) ?? undefined)
      : receiver?.receiverRuleKey;
  let assertCommittedAuthorization: (() => void) | undefined;
  const assertCurrent = () => {
    if (!assertCommittedAuthorization) {
      throw new Error("Exec authorization has not been committed");
    }
    assertCommittedAuthorization();
  };
  const revalidateShell = async (context = approvalContext) => {
    const denied = await revalidateGatewayExecApprovalBinding(context);
    if (!denied) {
      assertCurrent();
    }
    return denied;
  };
  const shellConfig =
    shell && receiver
      ? { ...shell, invocationPath: receiver.invocationPath, beforeSnapshot: revalidateShell }
      : undefined;
  const durableApprovalRequiresBinding =
    hostSecurity === "allowlist" &&
    durableApprovalSatisfied &&
    (!allowlistSatisfied || (exactCommandDurableApprovalSatisfied && allowlistPlanUnavailable));
  const commitExecutionAuthorization = async (options: {
    source: ExecApprovalUsageAuthorization["source"];
    receiverRuleKey?: string;
    resolvedPath?: string;
    allowAlwaysDecision?: AllowAlwaysPersistenceDecision;
  }) => {
    const fallback = options.source === "ask-fallback";
    const policyAuthorization = options.source === "current-policy" || fallback;
    const durableApprovalRequired =
      options.source === "current-policy"
        ? durableApprovalRequiresBinding
        : fallback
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
    const receiverRuleKey = options.receiverRuleKey;
    assertCommittedAuthorization = await commitExecAuthorizationLocked({
      agentId: params.agentId,
      matches: allowlistEval.allowlistMatches,
      command: params.command,
      resolvedPath: options.resolvedPath,
      authorization: {
        source: options.source,
        receiverRuleKey,
        security: fallback ? fallbackSecurity : hostSecurity,
        ask: hostAsk,
        bypassHostApprovalFloors: params.bypassHostApprovalFloors,
        allowlistSatisfied: fallback
          ? fallbackAllowlistAuthorizationSatisfied
          : allowlistAuthorizationSatisfied || durableApprovalSatisfied,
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
    approvalContext.receiverRuleKey = receiverRuleKey;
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
  const shellRuleMissing = hasAllowlistMiss && !receiverAllowed && hostAsk !== "always";
  const headlessGuidance = () => {
    if (!shellRuleMissing) {
      return undefined;
    }
    return commandAllowed
      ? SHELL_ALLOWLIST_MISS_GUIDANCE
      : `${buildGatewayExecAllowlistDeniedMessage(allowlistEval)}\n${SHELL_ALLOWLIST_MISS_GUIDANCE}`;
  };
  const renewalHint = () => (hasAllowlistMiss ? execApprovalRenewalHint(approvals.allowlist) : "");
  const denyHeadlessApproval = (): ProcessGatewayAllowlistResult => {
    const text = buildNonInteractiveApprovalDeniedText(
      params.command,
      headlessGuidance(),
      params.approvalFollowupText,
    );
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
  const cronExecutionSource =
    params.runId && params.agentId ? lookupCronRunExecSource(params.runId) : undefined;
  const cronStandingGrantEligible =
    policyRequiresAsk &&
    receiverAllowed &&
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
        receiverRuleKey: receiver?.receiverRuleKey,
        security: hostSecurity,
        ask: hostAsk,
      });
    } catch {
      consumeGrant = undefined;
    }
    if (consumeGrant) {
      const { consume, validateStartup } = consumeGrant;
      const emitGrantEvent = (approved: boolean, reason: string) =>
        emitApprovalEvent({
          action: approved ? "exec.approval.approved" : "exec.approval.denied",
          outcome: approved ? "success" : "denied",
          severity: "medium",
          reason,
          decision: "standing-grant",
        });
      const checkGrant = async (stage: "startup" | "command") => {
        const denied = await revalidateGatewayExecApprovalBinding(approvalContext);
        if (denied) {
          return denied;
        }
        let grantUse: Awaited<ReturnType<typeof consume>> | undefined;
        try {
          grantUse = await (stage === "startup" ? validateStartup : consume)(params.signal);
        } catch {
          grantUse = undefined;
        }
        const grant = grantUse?.outcome === "consumed" ? grantUse.grant : undefined;
        if (grant && (grant.expiresAtMs === null || grant.expiresAtMs > Date.now())) {
          if (stage === "command") {
            emitGrantEvent(
              true,
              `standing-grant grant=${grant.grantId} approval=${grant.mintedByApprovalId}`,
            );
          }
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
      };
      return {
        shellConfig: shellConfig && { ...shellConfig, beforeSnapshot: () => checkGrant("startup") },
        execCommandOverride: enforcedCommand,
        assertCurrent: consumeGrant.assertCurrent,
        initiateSpawn: consumeGrant.initiateSpawn,
        releaseSpawn: consumeGrant.releaseSpawn,
        revalidateBeforeExecution: () => checkGrant("command"),
      };
    }
  }
  const requiresAsk =
    policyRequiresAsk || (durableApprovalRequiresBinding && savedGrantRequiresOneShot);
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
    !receiverAllowed ||
    mutableFileApprovalRequiresOneShot ||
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
    if (receiver) {
      mutableFileBinding.operands.push(...receiver.binding.operands);
    }
    approvalContext.binding = mutableFileBinding;
    const resolveApprovalDrift = () => resolveGatewayExecApprovalDrift(approvalContext);
    const revalidateBeforeExecution =
      approvedCwdSnapshot || mutableFileBinding.operands.length > 0 ? revalidateShell : undefined;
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
    const autoReviewRuleKey = receiverRuleFor(approvedEnforcedCommand ?? params.command);
    const canAutoReviewApprovalMiss =
      params.autoReview === true &&
      (!privateShell || Boolean(autoReviewRuleKey)) &&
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
          await commitExecutionAuthorization({
            source: "auto-review",
            receiverRuleKey: autoReviewRuleKey,
            resolvedPath: autoReviewResolvedPath,
          });
          return {
            shellConfig,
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
    if (params.nonInteractiveApproval) {
      return denyHeadlessApproval();
    }

    const approvedCommand = boundApprovedCommand ?? enforcedCommand;
    const launch =
      privateShell && shellConfig
        ? resolveHostShellCommand(
            shellConfig,
            maskExecApprovalCommand(approvedCommand ?? params.command),
            hostPath?.pathPrepend,
          )
        : undefined;
    const shellPlan = launch
      ? {
          argv: launch.argv,
          commandText: launch.script,
          commandPreview: maskExecApprovalCommand(params.command),
          cwd: params.workdir,
          agentId: params.agentId ?? null,
          sessionKey: params.sessionKey ?? null,
        }
      : undefined;
    const shellDisplay =
      shellPlan && privateShell
        ? formatShellApproval(
            shellPlan.argv,
            receiver.realPath,
            shellPlan.cwd,
            shellPlan.commandText,
          )
        : undefined;
    const displayCommand = shellDisplay ?? params.command;
    const approvalWarnings =
      privateShell && approvedCommand === undefined
        ? [...params.warnings, "This command may use functions and paths from shell startup files."]
        : params.warnings;
    bindApprovalExecution(approvedCommand);
    const registerGatewayApproval = async (approvalId: string) =>
      await registerExecApprovalRequestForHostOrThrow({
        approvalTransport: params.approvalTransport,
        approvalId,
        command: params.command,
        commandArgv: shellPlan?.argv,
        systemRunPlan: shellPlan,
        env: params.requestedEnv,
        workdir: params.workdir,
        host: "gateway",
        security: hostSecurity,
        ask: hostAsk,
        ...unavailableDecisionRequestParams,
        commandHighlighting: params.commandHighlighting,
        warningText: [...approvalWarnings, shellDisplay].join("\n").trim() || undefined,
        agentId: params.agentId,
        sessionKey: params.sessionKey,
        sessionId: params.sessionId,
        runId: params.runId,
        toolCallId: params.toolCallId,
        trigger: params.trigger,
        approvalReviewerDeviceIds: params.approvalReviewerDeviceId
          ? [params.approvalReviewerDeviceId]
          : undefined,
        resolvedPath: privateShell
          ? receiver.realPath
          : await resolveApprovalAuditTrustPath(
              allowlistEval.segments[0]?.resolution ?? null,
              params.workdir,
            ),
        ...buildExecApprovalTurnSourceContext(params),
      });
    const timeoutPolicy = (fullCommand: string | undefined) => ({
      askFallback,
      requiresExplicitApproval: requiresInlineEvalApproval,
      requiresAutoReviewHumanApproval:
        autoReviewRequiresHumanApproval ||
        requiresHeredocApproval ||
        timedOutFallbackRequiresHeredocApproval,
      resolveTimedOut: (state: { approvedByAsk: boolean; deniedReason: string | null }) => {
        const execCommandOverride =
          fallbackSecurity === "allowlist" ? fallbackEnforcedCommand : fullCommand;
        const receiverRuleKey = receiverRuleFor(execCommandOverride ?? params.command);
        const context = { execCommandOverride, receiverRuleKey };
        if (privateShell && !receiverRuleKey) {
          return {
            approvedByAsk: false,
            deniedReason: "approval-timeout: allowlist-miss",
            context,
          };
        }
        if (fallbackSecurity !== "allowlist") {
          return { ...state, context };
        }
        const deniedReason = !fallbackAllowlistAuthorizationSatisfied
          ? "approval-timeout: allowlist-miss"
          : !fallbackAllowlistPlanSatisfied
            ? "approval-timeout: execution-plan-miss"
            : null;
        return { approvedByAsk: deniedReason === null, deniedReason, context };
      },
    });
    const approvalRoute = await createExecApprovalRequestRoute({
      warnings: approvalWarnings,
      approvalRunningNoticeMs: params.approvalRunningNoticeMs,
      createApprovalSlug,
      turnSourceChannel: params.turnSourceChannel,
      turnSourceAccountId: params.turnSourceAccountId,
      register: registerGatewayApproval,
      ...timeoutPolicy(enforcedCommand),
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
        throw execDeniedError(
          buildHeadlessExecApprovalDeniedMessage({
            allowlistMissHint: headlessGuidance(),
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
        return deny(deniedReason, approvalId);
      }

      emitApprovalEvent({
        action: "exec.approval.approved",
        outcome: "success",
        severity: "medium",
        decision: null,
      });
      await commitExecutionAuthorization({
        source: "ask-fallback",
        receiverRuleKey: strictInlineEvalDecision.timeoutContext?.receiverRuleKey,
        resolvedPath: await resolveApprovalAuditTrustPath(
          allowlistEval.segments[0]?.resolution ?? null,
          params.workdir,
        ),
      });
      const execCommandOverride = strictInlineEvalDecision.timeoutContext?.execCommandOverride;
      return {
        shellConfig,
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
        ...timeoutPolicy(approvedCommand),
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
        receiverRuleKey: resolvedDecision.timeoutContext?.receiverRuleKey,
        execCommandOverride:
          decision === null
            ? resolvedDecision.timeoutContext?.execCommandOverride
            : approvedCommand,
      };
    };

    const commitApprovalDecision = (
      decision: Awaited<ReturnType<typeof resolveApprovalForExecution>>,
    ) =>
      commitExecutionAuthorization({
        source: decision.authorizationSource,
        receiverRuleKey: decision.receiverRuleKey,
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
              ...(phase === "waiting-approval" ? { command: displayCommand, host: "gateway" } : {}),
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
        shellConfig,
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

          const deferredContext = {
            ...approvalContext,
            approvalId,
            command: maskExecApprovalCommand(params.command),
          };
          const beforeSpawn = () => revalidateShell(deferredContext);
          let run: Awaited<ReturnType<typeof runExecProcess>>;
          try {
            const denied = await beforeSpawn();
            if (denied) {
              throw new ExecProcessPreflightError(denied);
            }
            gatewayInvocationStarted = true;
            run = await runExecProcess({
              approvalTransport: params.approvalTransport,
              spillOwner: params.spillOwner,
              command: params.command,
              title: params.title,
              execCommand: approvalDecision.execCommandOverride,
              shellConfig: shellConfig && { ...shellConfig, beforeSnapshot: beforeSpawn },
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
              beforeSpawn,
            });
          } catch (error) {
            if (params.signal?.aborted) {
              return { status: "run-aborted" as const };
            }
            if (
              error instanceof ExecProcessPreflightError &&
              error.result.details.status === "failed"
            ) {
              return { status: "operand-drift" as const, message: error.result.details.aggregated };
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

    return {
      pendingResult: buildExecApprovalPendingToolResult({
        host: "gateway",
        command: displayCommand,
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
    if (commandAllowed && shellRuleMissing) {
      throw execDeniedError(
        `exec denied: allowlist miss for the configured shell. ${SHELL_ALLOWLIST_MISS_GUIDANCE}${renewalHint()}`,
      );
    }
    throw execDeniedError(buildGatewayExecAllowlistDeniedMessage(allowlistEval) + renewalHint());
  }

  await commitExecutionAuthorization({
    source: "current-policy",
    receiverRuleKey: receiver?.receiverRuleKey,
    resolvedPath: await resolveApprovalAuditTrustPath(
      allowlistEval.segments[0]?.resolution ?? null,
      params.workdir,
    ),
  });

  return {
    shellConfig,
    execCommandOverride: enforcedCommand,
    assertCurrent,
    ...(approvedCwdSnapshot ? { revalidateBeforeExecution: revalidateShell } : {}),
  };
}
