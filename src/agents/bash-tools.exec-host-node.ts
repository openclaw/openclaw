import { randomUUID } from "node:crypto";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { APPROVALS_SCOPE, WRITE_SCOPE } from "../gateway/operator-scopes.js";
import {
  type ExecSecurity,
  maxAsk,
  minSecurity,
  requiresExecApproval,
  resolveExecApprovalAllowedDecisions,
  resolveExecApprovalUnavailableDecisions,
} from "../infra/exec-approvals.js";
import {
  defaultExecAutoReviewer,
  EXEC_AUTO_REVIEW_SHELL_STARTUP_WARNING,
  formatExecAutoReviewAssessment,
  resolveExecAutoReviewDecision,
} from "../infra/exec-auto-review.js";
import { rejectUnsafeExecControlShellCommand } from "../infra/exec-control-command-guard.js";
import { isWindowsNodePlatform } from "../infra/node-shell.js";
import {
  APPROVAL_EXECUTABLE_LOOKUP_DENIED_MESSAGE,
  LOGIN_APPROVAL_RECOVERY,
  LOGIN_APPROVAL_WARNING,
  LOGIN_DIRECTORY_WARNING,
} from "../infra/system-run-approval-binding.js";
import {
  buildExecApprovalFollowupTarget,
  buildExecApprovalDeniedToolResult,
  buildExecAutoReviewDeniedToolResult,
  buildNonInteractiveApprovalDeniedText,
  beginExecAutoReview,
  recordExecAutoReview,
  formatExecApprovalContinuationSourceOutput,
} from "./bash-tools.exec-approval-output.js";
import {
  buildExecApprovalTurnSourceContext,
  isExecApprovalRunAbortedError,
  registerExecApprovalRequestForHostOrThrow,
} from "./bash-tools.exec-approval-request.js";
import { reportExecFileReads } from "./bash-tools.exec-file-reads.js";
import {
  formatNodeInvokeFailureFollowup,
  invokeNodeSystemRun,
} from "./bash-tools.exec-host-node-failure.js";
import {
  analyzeNodeApprovalRequirement,
  buildNodeSystemRunInvoke,
  dispatchNodeSystemRun,
  prepareNodeSystemRun,
  resolveNodeExecutionTarget,
} from "./bash-tools.exec-host-node-phases.js";
import {
  assertCurrentNodeGatewayPolicyAllowsDispatch,
  type NodeGatewayDispatchAuthority,
  type NodeGatewayPolicyCheckpoint,
} from "./bash-tools.exec-host-node-policy.js";
import type { ExecuteNodeHostCommandParams } from "./bash-tools.exec-host-node.types.js";
import * as execHostShared from "./bash-tools.exec-host-shared.js";
import type { ExecToolDetails } from "./bash-tools.exec-result.types.js";
import { createApprovalSlug } from "./bash-tools.exec-runtime.js";
import { abortable } from "./embedded-agent-runner/run/abortable.js";
import { formatExecDeniedReasonMessage } from "./exec-approval-result.js";
import {
  EXEC_NODE_PATH_PREPEND_WARNING,
  withNodePathPrependWarning,
} from "./exec-node-path-prepend.js";
import type { AgentToolResult } from "./runtime/index.js";
import { hasObservedExit } from "./shell-call-receipt.js";
import { SshMachineCredentialError } from "./ssh-machine-credentials.js";
import { callGatewayTool } from "./tools/gateway.js";

const APPROVED_NODE_INVOKE_SCOPES = [WRITE_SCOPE, APPROVALS_SCOPE];

export async function executeNodeHostCommand(
  params: ExecuteNodeHostCommandParams,
): Promise<AgentToolResult<ExecToolDetails>> {
  const result = await reviewNodeHostCommand(params);
  if (!result) {
    throw new Error("exec internal error: node command was not dispatched");
  }
  return result;
}

/**
 * Reviews a placed session's command with the hosting device's host=node review
 * (allowlist resolved on the device, the same approval owner and decisions).
 * Resolves with null when the caller may run it in the placement sandbox now.
 */
export async function reviewPlacedNodeCommand(
  params: ExecuteNodeHostCommandParams & {
    placementDispatch: NonNullable<ExecuteNodeHostCommandParams["placementDispatch"]>;
  },
): Promise<AgentToolResult<ExecToolDetails> | null> {
  return await reviewNodeHostCommand(params);
}

async function reviewNodeHostCommand(
  params: ExecuteNodeHostCommandParams,
): Promise<AgentToolResult<ExecToolDetails> | null> {
  const placed = params.placementDispatch;
  const target = await resolveNodeExecutionTarget(params);
  params.signal?.throwIfAborted();
  await rejectUnsafeExecControlShellCommand(params.command, {
    platform: target.platform,
  });
  const { hostSecurity, hostAsk, askFallback } = params.bypassHostApprovalFloors
    ? { hostSecurity: params.security, hostAsk: params.ask, askFallback: "deny" as const }
    : await execHostShared.resolveExecHostApprovalContext({
        agentId: params.agentId,
        security: params.security,
        ask: params.ask,
        host: "node",
      });

  // A placed command runs in the placement sandbox, never through this node's
  // system.run, so the device returns its policy and an unbound plan. Review
  // below still applies the session's policy and the device's approvals.
  const prepared = await prepareNodeSystemRun({
    request: placed
      ? { ...params, security: "full", ask: "off" }
      : { ...params, security: hostSecurity, ask: hostAsk },
    target,
  });
  const approvalAnalysis = await analyzeNodeApprovalRequirement({
    request: params,
    target,
    prepared,
    hostSecurity,
    hostAsk,
  });
  params.signal?.throwIfAborted();
  const {
    login,
    analysisOk,
    allowlistSatisfied,
    remoteAllowlistSatisfied,
    durableApprovalSatisfied,
    nodeApprovalPolicyKnown,
    nodeSecurity,
    nodeAsk,
    inlineEvalHit,
    autoReviewBlockedByShellStartup,
    autoReviewEligibility,
    autoReviewArgv,
    allowAlwaysPersistence,
  } = approvalAnalysis;
  const reasons = allowAlwaysPersistence.kind === "one-shot" ? allowAlwaysPersistence.reasons : [];
  const upgradeHint = prepared.oneShotDirectory
    ? LOGIN_DIRECTORY_WARNING
    : approvalAnalysis.unverifiedLauncherParent
      ? "The node could not verify the launcher path. Update the node or explicitly select an independently authorized equivalent path without '..'."
      : reasons.includes("companion-upgrade-required")
        ? "Use Allow once for this run. Update the macOS companion app and node before saving a permanent approval, then review the command interactively."
        : reasons.includes("node-upgrade-required")
          ? "Update the node and Gateway before saving a permanent approval. Then review the command in an interactive session."
          : undefined;
  const renewalHint = upgradeHint
    ? `\n${upgradeHint}`
    : login
      ? `\n${LOGIN_APPROVAL_RECOVERY}`
      : (approvalAnalysis.renewalHint ?? "");
  const approvalDecisionAsk =
    nodeApprovalPolicyKnown && nodeAsk !== undefined ? maxAsk(hostAsk, nodeAsk) : "always";
  // A placed command never reaches node system.run, which is what records an
  // allow-always decision, so placed reviews offer one-time decisions only.
  const allowAlways = placed ? false : prepared.plan.policySnapshot?.allowAlways;
  const allowedDecisions = resolveExecApprovalAllowedDecisions({
    ask: approvalDecisionAsk,
    allowAlways,
    allowAlwaysPersistence,
  });
  const unavailableDecisions = resolveExecApprovalUnavailableDecisions({
    ask: approvalDecisionAsk,
    allowAlways,
    allowAlwaysPersistence,
  });
  const unavailableDecisionRequestParams =
    unavailableDecisions.length > 0 ? { unavailableDecisions } : {};
  const effectiveSecurity =
    nodeSecurity === undefined ? hostSecurity : minSecurity(hostSecurity, nodeSecurity);
  const effectiveAsk = nodeAsk === undefined ? hostAsk : maxAsk(hostAsk, nodeAsk);
  if (effectiveSecurity === "deny") {
    throw execHostShared.execDeniedError("exec denied: host=node security=deny");
  }
  const nodeAllowlistSatisfied = allowlistSatisfied || remoteAllowlistSatisfied;
  const requiresAsk =
    requiresExecApproval({
      ask: effectiveAsk,
      security: effectiveSecurity,
      analysisOk,
      allowlistSatisfied: nodeAllowlistSatisfied,
      durableApprovalSatisfied,
    }) || inlineEvalHit !== null;
  if (
    !requiresAsk &&
    effectiveSecurity === "allowlist" &&
    !(durableApprovalSatisfied || (analysisOk && nodeAllowlistSatisfied))
  ) {
    const launcher = approvalAnalysis.unverifiedLegacyLauncher;
    const recovery = launcher
      ? `. The node did not identify the launcher. Specify the installed path for ${launcher} or update the node. Keep all required launcher and command permissions.`
      : "";
    throw execHostShared.execDeniedError(
      `exec denied: host=node allowlist miss (ask=off)${recovery}${renewalHint}`,
    );
  }
  if (login && (requiresAsk || effectiveSecurity === "allowlist") && target.pty !== prepared.pty) {
    throw execHostShared.execDeniedError(
      "Update the node and reconnect before using a terminal for this login operation, or run without a terminal.",
    );
  }
  if (requiresAsk && login && !prepared.plan.loginOperation) {
    throw execHostShared.execDeniedError(
      "Update the node and reconnect before reviewing this login operation.",
    );
  }
  if (requiresAsk && approvalAnalysis.unboundExecutableLookup) {
    throw execHostShared.execDeniedError(
      "exec denied: " + APPROVAL_EXECUTABLE_LOOKUP_DENIED_MESSAGE,
    );
  }
  const denyNonInteractiveApproval = () =>
    buildExecApprovalDeniedToolResult(
      buildNonInteractiveApprovalDeniedText(params.command) + renewalHint,
      prepared.cwd,
      "approval_required",
    );
  if (requiresAsk && params.nonInteractiveApproval && params.autoReview !== true) {
    return denyNonInteractiveApproval();
  }
  const registerNodeApproval = async (
    approvalId: string,
    options: {
      requireDeliveryRoute?: boolean;
      suppressDelivery?: boolean;
      warningText?: string;
    } = {},
  ) =>
    await registerExecApprovalRequestForHostOrThrow({
      approvalId,
      systemRunPlan: prepared.plan,
      env: target.env,
      workdir: prepared.cwd,
      host: "node",
      nodeId: target.nodeId,
      warningText: target.machine ? `Run on SSH machine ${target.machine.name}` : upgradeHint,
      trigger: params.trigger,
      toolCallId: params.toolCallId,
      security: hostSecurity,
      ask: hostAsk,
      ...unavailableDecisionRequestParams,
      commandHighlighting: params.commandHighlighting,
      agentId: prepared.agentId,
      sessionKey: prepared.sessionKey,
      approvalReviewerDeviceIds: params.approvalReviewerDeviceId
        ? [params.approvalReviewerDeviceId]
        : undefined,
      ...options,
      ...buildExecApprovalTurnSourceContext(params),
    });

  const resolveCurrentTimeoutFallback = async (): Promise<{
    approvedByAsk: boolean;
    deniedReason: string | null;
    hostSecurity: ExecSecurity;
    hostAsk: typeof hostAsk;
    askFallback: ExecSecurity;
    requiresExplicitApproval: boolean;
  }> => {
    try {
      const current = await execHostShared.resolveExecHostApprovalContext({
        agentId: params.agentId,
        security: params.security,
        ask: params.ask,
        host: "node",
      });
      if (current.askFallback === "deny") {
        return {
          approvedByAsk: false,
          deniedReason: "approval-timeout",
          hostSecurity: current.hostSecurity,
          hostAsk: current.hostAsk,
          askFallback: current.askFallback,
          requiresExplicitApproval: false,
        };
      }
      const currentAnalysis = await analyzeNodeApprovalRequirement({
        request: { ...params, warnings: [] },
        target,
        prepared,
        hostSecurity: current.hostSecurity,
        hostAsk: current.hostAsk,
      });
      const authorizationSatisfied =
        current.askFallback === "full" ||
        currentAnalysis.durableApprovalSatisfied ||
        (currentAnalysis.analysisOk && currentAnalysis.allowlistSatisfied);
      return {
        approvedByAsk: authorizationSatisfied,
        deniedReason: authorizationSatisfied ? null : "approval-timeout: allowlist-miss",
        hostSecurity: current.hostSecurity,
        hostAsk: current.hostAsk,
        askFallback: current.askFallback,
        requiresExplicitApproval: currentAnalysis.inlineEvalHit !== null,
      };
    } catch {
      return {
        approvedByAsk: false,
        deniedReason: "approval-timeout: policy-unavailable",
        hostSecurity: "deny",
        hostAsk,
        askFallback: "deny",
        requiresExplicitApproval: false,
      };
    }
  };

  const requireLoginAllowlist = (
    authority: NodeGatewayDispatchAuthority,
    fallback?: NodeGatewayPolicyCheckpoint,
  ) =>
    login &&
    (authority === "ask-fallback"
      ? fallback?.askFallback === "allowlist"
      : authority === "current-policy" && effectiveSecurity === "allowlist");

  let inlineApprovedByAsk = false;
  let inlineApprovalDecision: "allow-once" | "allow-always" | null = null;
  let inlineApprovalSource: "ask-fallback" | undefined;
  let inlineApprovalId: string | undefined;
  let inlineDispatchAuthority: NodeGatewayDispatchAuthority = "current-policy";
  let inlineFallbackPolicy: NodeGatewayPolicyCheckpoint | undefined;
  if (requiresAsk) {
    if (params.autoReview === true && hostAsk !== "always" && autoReviewBlockedByShellStartup) {
      params.warnings.push(EXEC_AUTO_REVIEW_SHELL_STARTUP_WARNING);
    }
    if (
      params.autoReview === true &&
      hostAsk !== "always" &&
      !autoReviewBlockedByShellStartup &&
      !autoReviewEligibility.eligible
    ) {
      params.warnings.push(autoReviewEligibility.reason);
    }
    const autoReviewHasBoundCommand = analysisOk && autoReviewArgv !== undefined;
    const autoReviewBlockedByNodePolicy =
      params.autoReview === true &&
      hostAsk !== "always" &&
      (!nodeApprovalPolicyKnown ||
        nodeAsk === "always" ||
        (nodeSecurity !== undefined && minSecurity(hostSecurity, nodeSecurity) !== hostSecurity));
    let autoReviewRequiresHumanApproval =
      autoReviewBlockedByNodePolicy ||
      (params.autoReview === true && autoReviewBlockedByShellStartup) ||
      (params.autoReview === true && !autoReviewEligibility.eligible) ||
      (params.autoReview === true && hostAsk !== "always" && !autoReviewHasBoundCommand);
    if (
      params.autoReview === true &&
      hostAsk !== "always" &&
      autoReviewHasBoundCommand &&
      !autoReviewBlockedByNodePolicy &&
      !autoReviewBlockedByShellStartup &&
      autoReviewEligibility.eligible
    ) {
      const reviewer = params.autoReviewer ?? defaultExecAutoReviewer;
      const autoReviewReason =
        inlineEvalHit !== null
          ? "strict-inline-eval"
          : hostSecurity === "allowlist" &&
              (!analysisOk || !allowlistSatisfied) &&
              !durableApprovalSatisfied
            ? "allowlist-miss"
            : "approval-required";
      const startedReview = beginExecAutoReview(params);
      const pendingDecision = resolveExecAutoReviewDecision(reviewer, {
        command: prepared.rawCommand,
        argv: autoReviewArgv,
        cwd: prepared.cwd,
        envKeys: Object.keys(target.env ?? {}).toSorted(),
        host: "node",
        reason: autoReviewReason,
        analysis: {
          parsed: analysisOk,
          allowlistMatched: allowlistSatisfied,
          durableApprovalMatched: durableApprovalSatisfied,
          inlineEval: inlineEvalHit !== null,
        },
        agent: {
          id: prepared.agentId,
          sessionKey: prepared.sessionKey,
        },
      });
      const decision = params.signal
        ? await abortable(params.signal, pendingDecision)
        : await pendingDecision;
      params.signal?.throwIfAborted();
      const review = recordExecAutoReview(params, startedReview, autoReviewReason, decision);
      switch (decision.decision) {
        case "deny":
          return buildExecAutoReviewDeniedToolResult({
            command: prepared.rawCommand,
            cwd: prepared.cwd,
            decision,
            review,
          });
        case "ask":
          break;
        case "allow-once": {
          if (decision.risk !== "low" && decision.risk !== "medium") {
            break;
          }
          const approvalId = randomUUID();
          await registerNodeApproval(approvalId, {
            requireDeliveryRoute: false,
            suppressDelivery: true,
          });
          await callGatewayTool(
            "exec.approval.resolve",
            { timeoutMs: 15_000 },
            { id: approvalId, decision: "allow-once" },
            { scopes: [APPROVALS_SCOPE], requireAgentRuntimeIdentity: true },
          );
          inlineApprovedByAsk = true;
          inlineApprovalDecision = "allow-once";
          inlineApprovalId = approvalId;
          inlineDispatchAuthority = "auto-review";
          break;
        }
        default:
          throw new Error("Unsupported exec auto-review decision", {
            cause: decision satisfies never,
          });
      }
      if (!inlineApprovedByAsk) {
        autoReviewRequiresHumanApproval = true;
        params.warnings.push(
          `Exec auto-review deferred to human approval (${formatExecAutoReviewAssessment(decision)}): ${decision.rationale}`,
        );
      }
    }
    if (!inlineApprovedByAsk && params.nonInteractiveApproval) {
      return denyNonInteractiveApproval();
    }

    if (!inlineApprovedByAsk) {
      const approvalDecisionPolicy = {
        askFallback,
        resolveTimedOut: async () => {
          const fallback = await resolveCurrentTimeoutFallback();
          return {
            approvedByAsk: fallback.approvedByAsk,
            deniedReason: fallback.deniedReason,
            context: fallback,
          };
        },
        requiresExplicitApproval: (
          fallback: Awaited<ReturnType<typeof resolveCurrentTimeoutFallback>> | undefined,
        ) =>
          Boolean(target.machine) || (fallback?.requiresExplicitApproval ?? inlineEvalHit !== null),
        requiresAutoReviewHumanApproval: autoReviewRequiresHumanApproval,
      };
      const warnings = login
        ? [
            LOGIN_APPROVAL_WARNING,
            ...(prepared.pty
              ? [
                  "This command runs in a terminal. Startup files can detect it. The node closes input after launch.",
                ]
              : []),
            ...params.warnings,
            ...(upgradeHint ? [upgradeHint] : []),
          ]
        : params.warnings;
      const approvalRoute = await execHostShared.createExecApprovalRequestRoute({
        warnings,
        approvalRunningNoticeMs: params.approvalRunningNoticeMs,
        createApprovalSlug,
        turnSourceChannel: params.turnSourceChannel,
        turnSourceAccountId: params.turnSourceAccountId,
        register: login
          ? (id) => registerNodeApproval(id, { warningText: warnings.join("\n") })
          : registerNodeApproval,
        ...approvalDecisionPolicy,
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
      if (approvalRoute.kind === "inline") {
        const inlineDecision = approvalRoute.state;
        const currentFallback = inlineDecision.timeoutContext;
        if (inlineDecision.deniedReason || !inlineDecision.approvedByAsk) {
          throw execHostShared.execDeniedError(
            execHostShared.buildHeadlessExecApprovalDeniedMessage({
              trigger: params.trigger,
              host: "node",
              security: currentFallback?.hostSecurity ?? hostSecurity,
              ask: currentFallback?.hostAsk ?? hostAsk,
              askFallback: currentFallback?.askFallback ?? askFallback,
            }),
          );
        }
        inlineApprovedByAsk = inlineDecision.approvedByAsk;
        inlineApprovalSource = "ask-fallback";
        inlineDispatchAuthority = "ask-fallback";
        inlineFallbackPolicy = currentFallback;
        inlineApprovalDecision = null;
        inlineApprovalId = approvalId;
      } else if (unavailableReason === null && params.approvalFollowupMode === undefined) {
        const outcome = await execHostShared.resolveExecApprovalWaitOutcome({
          approvalId,
          expiresAtMs,
          preResolvedDecision,
          signal: params.signal,
          ...approvalDecisionPolicy,
        });
        params.signal?.throwIfAborted();
        if (outcome.kind !== "resolved") {
          throw new Error(
            `exec denied: ${outcome.kind}\n${formatExecDeniedReasonMessage(outcome.kind)}`,
          );
        }
        if (outcome.state.deniedReason || !outcome.state.approvedByAsk) {
          const reason = outcome.state.deniedReason ?? "approval-required";
          throw execHostShared.execDeniedError(
            `exec denied: ${reason}\n${formatExecDeniedReasonMessage(reason)}`,
            { timedOut: reason.startsWith("approval-timeout") },
          );
        }
        inlineApprovedByAsk = true;
        inlineApprovalId = approvalId;
        inlineApprovalDecision =
          outcome.decision === "allow-always" &&
          inlineEvalHit === null &&
          allowAlwaysPersistence.kind !== "one-shot"
            ? "allow-always"
            : outcome.decision === "allow-once" || outcome.decision === "allow-always"
              ? "allow-once"
              : null;
        inlineApprovalSource = outcome.decision === null ? "ask-fallback" : undefined;
        inlineDispatchAuthority = inlineApprovalSource ?? "human-approval";
        inlineFallbackPolicy = outcome.state.timeoutContext;
      } else {
        const followupTarget = buildExecApprovalFollowupTarget(params, approvalId);
        const warnNodePath = params.warnings.includes(EXEC_NODE_PATH_PREPEND_WARNING);
        const recordOutcome = await params.admitShellDispatch?.();
        let nodeInvocationStarted = false;
        const sendDeniedFollowup = async (reason: string) => {
          if (!nodeInvocationStarted) {
            await recordOutcome?.({ kind: "not-dispatched" });
          }
          return execHostShared.sendExecApprovalFollowupResult(
            followupTarget,
            `Exec denied (node=${target.nodeId} id=${approvalId}, ${reason}): ${params.command}`,
          );
        };
        const sendApprovalRequestFailedFollowup = async (): Promise<void> => {
          if (!params.signal?.aborted) {
            await sendDeniedFollowup("approval-request-failed");
          }
        };
        let nodeInvocationCompleted = false;

        void (async () => {
          const approvalOutcome = await execHostShared.resolveExecApprovalWaitOutcome({
            approvalId,
            expiresAtMs,
            preResolvedDecision,
            signal: params.signal,
            ...approvalDecisionPolicy,
          });
          if (approvalOutcome.kind !== "resolved") {
            if (approvalOutcome.kind === "request-failed") {
              await sendApprovalRequestFailedFollowup();
            }
            return;
          }

          const { decision, state: resolvedDecision } = approvalOutcome;
          const { approvedByAsk, deniedReason } = resolvedDecision;
          const currentFallback = resolvedDecision.timeoutContext;
          const approvalSource = decision === null ? "ask-fallback" : undefined;
          const approvalDecision: "allow-once" | "allow-always" | null = deniedReason
            ? null
            : currentFallback
              ? approvedByAsk
                ? "allow-once"
                : null
              : decision === "allow-once" || decision === "allow-always"
                ? decision
                : null;

          if (deniedReason) {
            await sendDeniedFollowup(deniedReason);
            return;
          }

          try {
            const authority = approvalSource ?? "human-approval";
            await assertCurrentNodeGatewayPolicyAllowsDispatch({
              machine: target.machine,
              request: params,
              authority,
              fallbackPolicy: currentFallback ?? undefined,
            });
            if (params.signal?.aborted) {
              return;
            }
            nodeInvocationStarted = true;
            const invocation = placed
              ? {
                  ok: true as const,
                  raw: { payload: await placed.deferred() },
                  ptyWarning: undefined,
                }
              : await invokeNodeSystemRun({
                  ...buildNodeSystemRunInvoke({
                    target,
                    prepared,
                    request: params,
                    requireLoginAllowlist: requireLoginAllowlist(
                      authority,
                      currentFallback ?? undefined,
                    ),
                    approved: approvalSource ? undefined : approvedByAsk,
                    approvalDecision: approvalSource
                      ? null
                      : approvalDecision === "allow-always" &&
                          (inlineEvalHit !== null || allowAlwaysPersistence.kind === "one-shot")
                        ? "allow-once"
                        : approvalDecision,
                    approvalSource,
                    runId: approvalId,
                    suppressNotifyOnExit: true,
                  }),
                  scopes: APPROVED_NODE_INVOKE_SCOPES,
                  signal: params.signal,
                });
            nodeInvocationCompleted = true;
            if (!invocation.ok) {
              if (invocation.failure.reason !== "outcome-unknown") {
                await recordOutcome?.({ kind: "not-dispatched" });
              }
              await execHostShared.sendExecApprovalFollowupResult(
                followupTarget,
                formatNodeInvokeFailureFollowup({
                  failure: invocation.failure,
                  nodeId: target.nodeId,
                  approvalId,
                  command: params.command,
                }),
              );
              return;
            }
            const raw = invocation.raw as { payload?: unknown };
            const payload =
              raw?.payload && typeof raw.payload === "object"
                ? (raw.payload as {
                    stdout?: string;
                    stderr?: string;
                    error?: string | null;
                    exitCode?: number | null;
                    timedOut?: boolean;
                    exitSignal?: string | number | null;
                    signal?: string | number | null;
                  })
                : {};
            if (!payload.timedOut && !payload.signal && hasObservedExit(payload)) {
              await recordOutcome?.({ kind: "exited", exitCode: payload.exitCode });
            }
            const output = formatExecApprovalContinuationSourceOutput([
              { label: "stdout", value: payload.stdout },
              { label: "stderr", value: payload.stderr },
              { label: "error", value: payload.error },
            ]);
            const exitLabel = payload.timedOut ? "timeout" : `code ${payload.exitCode ?? "?"}`;
            const summary = output
              ? `Exec finished (node=${target.nodeId} id=${approvalId}, ${exitLabel})\n${output}`
              : `Exec finished (node=${target.nodeId} id=${approvalId}, ${exitLabel})`;
            await execHostShared.sendExecApprovalFollowupResult(
              followupTarget,
              withNodePathPrependWarning(
                [summary, invocation.ptyWarning].filter(Boolean).join("\n\n"),
                warnNodePath,
              ),
            );
          } catch (error) {
            if (params.signal?.aborted || nodeInvocationCompleted) {
              return;
            }
            await sendDeniedFollowup(
              error instanceof SshMachineCredentialError
                ? error.message
                : isRecord(error) && typeof error.deniedReason === "string"
                  ? error.deniedReason
                  : "invoke-failed",
            );
          }
        })()
          .catch(async (error: unknown): Promise<void> => {
            if (
              nodeInvocationStarted ||
              params.signal?.aborted ||
              isExecApprovalRunAbortedError(error)
            ) {
              return;
            }
            await sendApprovalRequestFailedFollowup();
          })
          .catch(() => undefined);

        return execHostShared.buildExecApprovalPendingToolResult({
          host: "node",
          agentId: prepared.agentId,
          loginOperation: prepared.plan.loginOperation,
          command: login ? prepared.plan.commandText : params.command,
          nodeArgv: prepared.plan.argv,
          cwd: login ? prepared.cwd : params.workdir,
          warningText,
          approvalId,
          approvalSlug,
          expiresAtMs,
          initiatingSurface,
          sentApproverDms,
          unavailableReason,
          allowedDecisions,
          nodeId: target.nodeId,
          processContinuationAvailable: params.processContinuationAvailable,
        });
      }
    }
  }

  params.signal?.throwIfAborted();
  const invoke = placed
    ? undefined
    : buildNodeSystemRunInvoke({
        target,
        prepared,
        request: params,
        requireLoginAllowlist: requireLoginAllowlist(inlineDispatchAuthority, inlineFallbackPolicy),
        approved: inlineApprovalSource ? undefined : inlineApprovedByAsk,
        approvalDecision: inlineApprovalSource ? null : inlineApprovalDecision,
        approvalSource: inlineApprovalSource,
        runId: inlineApprovalId,
      });
  await assertCurrentNodeGatewayPolicyAllowsDispatch({
    machine: target.machine,
    request: params,
    authority: inlineDispatchAuthority,
    fallbackPolicy: inlineFallbackPolicy,
    currentPolicyAllows: (current) =>
      !requiresExecApproval({
        ask: current.hostAsk,
        security: current.hostSecurity,
        analysisOk,
        allowlistSatisfied,
        durableApprovalSatisfied,
      }) &&
      (current.hostSecurity !== "allowlist" ||
        durableApprovalSatisfied ||
        (analysisOk && allowlistSatisfied)) &&
      inlineEvalHit === null,
  });
  params.signal?.throwIfAborted();
  if (!invoke) {
    // Reviewed: the caller runs it in the placement sandbox.
    return null;
  }
  await params.admitShellDispatch?.();
  params.signal?.throwIfAborted();
  const result = await dispatchNodeSystemRun({
    request: params,
    target,
    ...invoke,
    ...((inlineApprovedByAsk || inlineApprovalSource) && inlineApprovalId
      ? { scopes: APPROVED_NODE_INVOKE_SCOPES }
      : {}),
  });
  await reportExecFileReads(
    params.command,
    result.details,
    params.workdir,
    isWindowsNodePlatform(target.platform) ? "cmd" : "posix",
  );
  return result;
}
