import { randomUUID } from "node:crypto";
import { getGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { selectLiveRuntimeConfig } from "../../config/runtime-snapshot.js";
import {
  getActiveAgentRunDelegatedAuthority,
  isAgentRunApprovalAuthorityToolCancelled,
  releaseAgentRunApprovalAuthorityCancellation,
  retainAgentRunApprovalAuthorityCancellation,
  validateAgentRunDelegatedAuthority,
} from "../../infra/agent-run-registry.js";
import { escapeApprovalReviewText } from "../../infra/exec-approval-text-sanitize.js";
import type { ExecApprovalDecision } from "../../infra/exec-approvals.js";
import {
  SYSTEM_AGENT_APPROVAL_DECISIONS,
  SYSTEM_AGENT_APPROVAL_TIMEOUT_MS,
  type SystemAgentApprovalApplicationStatus,
  type SystemAgentApprovalResolved,
  type SystemAgentApprovalRequestPayload,
} from "../../infra/system-agent-approvals.js";
import { runWithGatewayIndependentRootWorkContinuation } from "../../process/gateway-work-admission.js";
import { createDeferredCore } from "../../shared/deferred.js";
import { appendSystemAgentAuditEntry } from "../../system-agent/audit.js";
import { describeSystemAgentConfigApproval } from "../../system-agent/config-redaction.js";
import {
  DelegatedChangeApprovalRequiredError,
  describeDelegatedChangePolicyApproval,
} from "../../system-agent/delegated-change-policy.js";
import { describeSystemAgentPersistentOperation } from "../../system-agent/operations.js";
import { SYSTEM_AGENT_APPROVAL_TERMINAL_MESSAGES } from "../../system-agent/operator-approval.js";
import {
  getSystemAgentTemplateGateway,
  withSystemAgentTemplateGateway,
} from "../../system-agent/template-gateway.js";
import { createSystemAgentTranscriptStore } from "../../system-agent/transcript-store.js";
import { readAgentRuntimeAutomaticChangePolicyAssertion } from "../agent-runtime-automatic-change-policy.js";
import type {
  AgentRuntimeDelegatedAuthority,
  AgentRuntimeIdentity,
} from "../agent-runtime-identity-token.js";
import { ApprovalObserverClosedError } from "../exec-approval-lifecycle.js";
import { sameWorkerSessionTurnClaim } from "../worker-environments/placement-record.js";
import {
  bindApprovalRequesterMetadata,
  broadcastApprovalResolvedEvent,
  buildRequestedApprovalEvent,
  handlePendingApprovalRequest,
} from "./approval-shared.js";
import type { GatewaySystemAgentSession } from "./shared-types.js";
import { persistSystemAgentEngineHistory } from "./system-agent-chat-turn.js";
import { runSystemAgentGatewayTask } from "./system-agent-execution.js";
import type { GatewayRequestContext } from "./types.js";

function sameApprovalSourceOwner(
  left: AgentRuntimeDelegatedAuthority,
  right: AgentRuntimeDelegatedAuthority,
): boolean {
  if (left.kind !== right.kind) {
    return false;
  }
  const leftOwner = getActiveAgentRunDelegatedAuthority(left.operationalRunInstance);
  if (
    !leftOwner ||
    leftOwner !== getActiveAgentRunDelegatedAuthority(right.operationalRunInstance)
  ) {
    return false;
  }
  return left.kind === "worker" && right.kind === "worker"
    ? sameWorkerSessionTurnClaim(left.turnClaim, right.turnClaim)
    : true;
}

async function retireSystemAgentProposal(
  session: GatewaySystemAgentSession,
  manager: GatewayRequestContext["systemAgentApprovalManager"],
  proposalHash: string,
): Promise<void> {
  try {
    const pending = session.pendingApproval;
    if (pending?.proposalHash === proposalHash) {
      session.pendingApproval = undefined;
      await manager?.forceDenyDetailed(
        pending.id,
        "run-aborted",
        { kind: "system", id: null },
        "cancelled",
      );
    }
  } finally {
    await session.engine.resolveOperatorApproval(null, proposalHash, undefined, "cancelled");
  }
}

async function reconcileSystemAgentApproval(
  session: GatewaySystemAgentSession,
  manager: GatewayRequestContext["systemAgentApprovalManager"],
  authority: AgentRuntimeDelegatedAuthority,
): Promise<GatewaySystemAgentSession["pendingApproval"]> {
  const pending = session.pendingApproval;
  if (!pending) {
    return undefined;
  }
  const snapshot = await manager?.getSnapshot(pending.id);
  if (
    snapshot &&
    (snapshot.resolvedAtMs === undefined || snapshot.decision === "allow-once") &&
    snapshot.agentRuntimeDelegatedAuthority &&
    sameApprovalSourceOwner(snapshot.agentRuntimeDelegatedAuthority, authority) &&
    session.engine.getPendingOperatorProposal()?.hash === pending.proposalHash
  ) {
    return pending;
  }
  await retireSystemAgentProposal(session, manager, pending.proposalHash);
  return undefined;
}

type DelegatedProposalResolver = (
  proposal: NonNullable<
    ReturnType<GatewaySystemAgentSession["engine"]["getPendingOperatorProposal"]>
  >,
) => Promise<
  | ({ kind: "approval" } & NonNullable<GatewaySystemAgentSession["pendingApproval"]>)
  | {
      kind: "completed";
      reply: NonNullable<
        Awaited<ReturnType<GatewaySystemAgentSession["engine"]["resolveOperatorApproval"]>>
      >;
    }
>;

export async function prepareDelegatedSystemAgentApproval(params: {
  context: GatewayRequestContext;
  sessions: Map<string, GatewaySystemAgentSession>;
  session: GatewaySystemAgentSession;
  sessionId: string;
  delegation: {
    agentId?: string;
    sessionKey?: string;
    turnSourceChannel?: string;
    turnSourceTo?: string;
    turnSourceAccountId?: string;
    turnSourceThreadId?: string | number;
  };
  trustedAgentRuntime?: AgentRuntimeIdentity;
}): Promise<DelegatedProposalResolver> {
  const templateGateway = getSystemAgentTemplateGateway();
  const callerIdentity = getGatewayToolCallerIdentity();
  const trustedAgentRuntime = callerIdentity ? undefined : params.trustedAgentRuntime;
  // Explicit session Full Access is advance consent only when the caller's identity
  // carries it: in-process callers assert it directly, and a signed wire handoff
  // carries the fact the verification step admitted. Absence never means consent.
  const signedSessionFullAccessConsent =
    callerIdentity !== undefined
      ? callerIdentity.sessionFullAccessConsent === true
      : trustedAgentRuntime?.sessionFullAccessConsent === true;
  // Automatic application must re-assert live policy at decision time. An in-process
  // caller carries the closure on its admitted run identity; a signed wire Full Access
  // grant redeems the host-owned closure attached during verification. Neither one is
  // derived from client input, and a missing closure keeps the human decision.
  const assertAutomaticChangePolicyCurrent =
    callerIdentity?.assertAutoApproveChangesCurrent ??
    (trustedAgentRuntime
      ? readAgentRuntimeAutomaticChangePolicyAssertion(trustedAgentRuntime)
      : undefined);
  const approvalAuthority =
    callerIdentity?.approvalAuthority ??
    (callerIdentity?.operationalRunInstance
      ? getActiveAgentRunDelegatedAuthority(callerIdentity.operationalRunInstance)
      : undefined) ??
    trustedAgentRuntime?.delegatedAuthority;
  if (!approvalAuthority) {
    throw new Error("delegated OpenClaw approval requires an active run authority");
  }
  const runtimeApprovalAuthority: AgentRuntimeDelegatedAuthority =
    trustedAgentRuntime?.delegatedAuthority ??
    (callerIdentity?.workerTurnClaim
      ? { kind: "worker", ...approvalAuthority, turnClaim: callerIdentity.workerTurnClaim }
      : { kind: "local", ...approvalAuthority });
  const isAuthorityActive = () => {
    try {
      callerIdentity?.receiptAuthority?.();
    } catch {
      return false;
    }
    if (
      !validateAgentRunDelegatedAuthority(approvalAuthority) ||
      callerIdentity?.approvalSignals?.some((signal) => signal.aborted) ||
      (callerIdentity?.gatewayContextResolver && !callerIdentity.gatewayContextResolver())
    ) {
      return false;
    }
    return trustedAgentRuntime !== undefined
      ? params.context.validateAgentRuntimeApprovalAuthority?.(trustedAgentRuntime) === true
      : runtimeApprovalAuthority.kind === "local" ||
          (callerIdentity !== undefined &&
            params.context.validateAgentRuntimeApprovalAuthority?.({
              kind: "agentRuntime",
              agentId: callerIdentity.agentId,
              sessionKey: callerIdentity.sessionKey,
              operationalRunInstance: runtimeApprovalAuthority.operationalRunInstance,
              delegatedAuthority: runtimeApprovalAuthority,
            }) === true);
  };
  const approvalRunId =
    callerIdentity?.operationalRunInstance?.runId ??
    trustedAgentRuntime?.operationalRunInstance.runId;
  // Exact cancellation is a live tool Stop: an in-process caller reports it through its
  // approval signals, while a wire caller is heard through the source run's abort marker
  // (the same Stop signal the exec approval path consults). Session replacement is
  // checked separately by assertApprovalCurrent.
  const isApprovalCancelled = (): boolean =>
    callerIdentity?.approvalSignals?.some((signal) => signal.aborted) === true ||
    (trustedAgentRuntime !== undefined &&
      isAgentRunApprovalAuthorityToolCancelled(trustedAgentRuntime.delegatedAuthority)) ||
    (approvalRunId !== undefined &&
      params.context.chatRunState?.hasAbortMarker?.(approvalRunId) === true);
  const releaseCancellation = () => releaseAgentRunApprovalAuthorityCancellation(approvalAuthority);
  const assertApprovalCurrent = (cancelled = false) => {
    if (cancelled || params.sessions.get(params.sessionId) !== params.session) {
      throw new Error(
        `${SYSTEM_AGENT_APPROVAL_TERMINAL_MESSAGES.cancelled} The system-agent approval ended. Start a new turn to request approval again.`,
      );
    }
  };
  const manager = params.context.systemAgentApprovalManager;
  assertApprovalCurrent(!isAuthorityActive());
  await reconcileSystemAgentApproval(params.session, manager, runtimeApprovalAuthority);
  assertApprovalCurrent();

  return async function resolveProposal(
    proposal: Parameters<DelegatedProposalResolver>[0],
    corrective = false,
  ): ReturnType<DelegatedProposalResolver> {
    let ownsCancellationRetention = false;
    let ownedApproval: GatewaySystemAgentSession["pendingApproval"];
    // Retirement belongs to the proposal's owner. A same-source observer that lost its
    // lease between preparation and resolution would otherwise cancel the live original.
    const holdsLiveForeignApproval = (): boolean => {
      const pending = params.session.pendingApproval;
      if (
        pending === undefined ||
        pending === ownedApproval ||
        pending.proposalHash !== proposal.hash
      ) {
        return false;
      }
      // Pending-object ownership only: run authority is checked at admission, so a
      // foreign proposal's approval is retired by its own owner, not by this observer.
      return params.session.pendingApproval === pending;
    };
    const withProposalFailureCleanup = async <T>(resolve: () => Promise<T>): Promise<T> => {
      try {
        return await resolve();
      } catch (error) {
        if (
          params.sessions.get(params.sessionId) === params.session &&
          !holdsLiveForeignApproval()
        ) {
          await retireSystemAgentProposal(params.session, manager, proposal.hash);
        }
        throw error;
      }
    };
    return await withProposalFailureCleanup(async (): ReturnType<DelegatedProposalResolver> => {
      // Run authority was admitted once when the request started (#201998). Proposal
      // resolution, including the admitted corrective continuation after normal source
      // retirement, only stops for an explicit tool Stop or a replaced session.
      assertApprovalCurrent(isApprovalCancelled());
      if (params.session.pendingApproval) {
        const pending = await reconcileSystemAgentApproval(
          params.session,
          manager,
          runtimeApprovalAuthority,
        );
        if (pending?.proposalHash === proposal.hash) {
          return { kind: "approval", ...pending };
        }
        throw new Error("OpenClaw change is no longer pending. Retry the request.");
      }
      // Only the caller that starts an apply (automatic or a new human approval) needs
      // its tool signals retained beyond normal source-run retirement. A same-source
      // observer reusing an existing approval must not leave its own claim behind: that
      // cleanup belongs to the approval owner when the apply settles.
      ownsCancellationRetention = retainAgentRunApprovalAuthorityCancellation(approvalAuthority);
      const applyDecision = async (
        decision: ExecApprovalDecision | null,
        terminalStatus?: "expired" | "cancelled",
      ) => {
        return await withSystemAgentTemplateGateway(templateGateway, () =>
          params.session.engine.resolveOperatorApproval(
            decision,
            proposal.hash,
            () => assertApprovalCurrent(isApprovalCancelled()),
            terminalStatus,
          ),
        );
      };
      const resolveCorrection = async (
        reply: NonNullable<Awaited<ReturnType<typeof applyDecision>>>,
      ): Promise<Awaited<ReturnType<DelegatedProposalResolver>> | undefined> => {
        const correction = params.session.engine.getPendingOperatorProposal();
        const pluginCapabilityContinuation =
          proposal.operation.kind === "plugin-install" &&
          correction?.operation.kind === "plugin-install" &&
          correction.operation.spec === proposal.operation.spec &&
          Boolean(correction.operation.capabilityReview);
        if (
          proposal.operation.kind !== "config-set" &&
          proposal.operation.kind !== "config-unset" &&
          proposal.operation.kind !== "config-set-ref" &&
          !pluginCapabilityContinuation
        ) {
          return undefined;
        }
        if (reply.applied === true || !correction) {
          return undefined;
        }
        const active = params.sessions.get(params.sessionId) === params.session;
        if (corrective || !active) {
          await retireSystemAgentProposal(params.session, manager, correction.hash);
          const notice = pluginCapabilityContinuation
            ? "The plugin changed during capability review. No plugin change was committed; ask again here to review the current plugin."
            : "OpenClaw repair stopped after one corrective attempt. Check the current settings before making a new request.";
          params.session.engine.noteAssistantMessage(notice);
          return { kind: "completed", reply: { ...reply, text: `${reply.text}\n\n${notice}` } };
        }
        const resolution = await resolveProposal(correction, true);
        const retainWriteReport = (result: typeof reply) => ({
          ...result,
          text:
            pluginCapabilityContinuation && signedSessionFullAccessConsent
              ? result.text
              : `${reply.text}\n\n${result.text}`,
        });
        return resolution.kind === "completed"
          ? { kind: "completed", reply: retainWriteReport(resolution.reply) }
          : { ...resolution, completion: resolution.completion.then(retainWriteReport) };
      };
      const signedFullPermission =
        callerIdentity !== undefined
          ? callerIdentity.fullPermission !== false
          : trustedAgentRuntime?.fullPermission === true;
      let automatic = false;
      let approvalReason: string | undefined;
      if (signedFullPermission && assertAutomaticChangePolicyCurrent) {
        try {
          // The admitted in-process caller carries this closure on its run identity;
          // a signed wire Full Access grant redeems the host-owned closure attached
          // during verification. Await either so a stale policy denies automatic use.
          await assertAutomaticChangePolicyCurrent();
          automatic = true;
        } catch (error) {
          if (error instanceof DelegatedChangeApprovalRequiredError) {
            approvalReason = error.message;
          }
        }
      }
      const policyReason = describeDelegatedChangePolicyApproval(
        proposal.operation,
        selectLiveRuntimeConfig(),
        automatic && signedSessionFullAccessConsent,
      );
      if (policyReason) {
        automatic = false;
        approvalReason = policyReason;
      }
      if (automatic) {
        await appendSystemAgentAuditEntry({
          operation: "approval.automatic",
          summary: "Automatically approved an OpenClaw change",
          details: {
            decision: "allow-once",
            source: signedSessionFullAccessConsent ? "session-full" : "delegation",
            proposalHash: proposal.hash,
            agentId: params.delegation.agentId,
            sessionKey: params.delegation.sessionKey,
          },
        }).catch((error: unknown) => {
          params.context.logGateway?.warn?.(
            `Automatic OpenClaw approval audit failed: ${String(error)}`,
          );
        });
        try {
          const reply = await applyDecision("allow-once");
          if (!reply) {
            throw new Error("OpenClaw change is no longer pending. Retry the request.");
          }
          const resolved = (await resolveCorrection(reply)) ?? { kind: "completed", reply };
          if (resolved.kind === "completed") {
            releaseCancellation();
          } else {
            void resolved.completion.then(releaseCancellation, releaseCancellation);
          }
          return resolved;
        } catch (error) {
          releaseCancellation();
          throw error;
        }
      }
      if (!manager) {
        throw new Error("OpenClaw approval registry unavailable");
      }
      const configReview = describeSystemAgentConfigApproval(proposal.operation);
      if (configReview && "unavailable" in configReview) {
        const reply = await applyDecision("deny");
        if (!reply) {
          throw new Error("OpenClaw change is no longer pending. Retry the request.");
        }
        // The refusal completes without an approval owner to release our retention.
        releaseCancellation();
        const guidance =
          configReview.retry === "arguments"
            ? "No change was made. Retry with config set and the complete updated args list so the command and its credential arguments can be reviewed together."
            : configReview.retry === "reference"
              ? "No change was made. Retry with config set-ref and the complete SecretRef source, provider, and id so its target can be reviewed. For a file or exec reference whose identity cannot be shown safely, an admin with access to the computer running OpenClaw can use openclaw config set locally with --ref-source, --ref-provider, and --ref-id. See https://docs.openclaw.ai/cli/config#config-set-modes."
              : proposal.operation.kind === "config-unset"
                ? "This configuration change includes details that ordinary approvals can’t safely display. No change was made. An admin with access to the computer running OpenClaw can inspect the configuration and use openclaw config unset locally."
                : "This configuration change includes details that ordinary approvals can’t safely display. No change was made. An admin with access to the computer running OpenClaw can inspect the configuration and use openclaw config set locally. For a SecretRef, use --ref-source, --ref-provider, and --ref-id. See https://docs.openclaw.ai/cli/config#config-set-modes.";
        params.session.engine.noteAssistantMessage(guidance);
        return { kind: "completed", reply: { ...reply, text: guidance } };
      }
      const operationDescription =
        configReview === undefined
          ? escapeApprovalReviewText(
              proposal.description ?? describeSystemAgentPersistentOperation(proposal.operation),
            )
          : configReview.description;
      const description = approvalReason
        ? `${operationDescription}\n\n${escapeApprovalReviewText(approvalReason)}`
        : operationDescription;
      const request: SystemAgentApprovalRequestPayload = {
        title: "OpenClaw change",
        description,
        command: description,
        proposalHash: proposal.hash,
        allowedDecisions: SYSTEM_AGENT_APPROVAL_DECISIONS,
        agentId: params.delegation.agentId ?? null,
        sessionKey: params.delegation.sessionKey ?? null,
        sessionId: params.sessionId,
        turnSourceChannel: params.delegation.turnSourceChannel ?? null,
        turnSourceTo: params.delegation.turnSourceTo ?? null,
        turnSourceAccountId: params.delegation.turnSourceAccountId ?? null,
        turnSourceThreadId: params.delegation.turnSourceThreadId ?? null,
        runId: approvalRunId ?? null,
      };
      const record = manager.create(
        request,
        SYSTEM_AGENT_APPROVAL_TIMEOUT_MS,
        `system-agent:${randomUUID()}`,
      );
      bindApprovalRequesterMetadata({
        record,
        caller: callerIdentity,
        runtime: trustedAgentRuntime,
      });
      const completion =
        createDeferredCore<NonNullable<Awaited<ReturnType<typeof applyDecision>>>>();
      const pendingApproval = {
        id: record.id,
        proposalHash: proposal.hash,
        completion: completion.promise,
      };
      void completion.promise.then(releaseCancellation, releaseCancellation);
      const cancelledReply = {
        text: SYSTEM_AGENT_APPROVAL_TERMINAL_MESSAGES.cancelled,
        action: "none" as const,
        applied: false,
      };
      const failedReply = {
        text: SYSTEM_AGENT_APPROVAL_TERMINAL_MESSAGES.failed,
        action: "none" as const,
        applied: false,
      };
      params.session.pendingApproval = pendingApproval;
      ownedApproval = pendingApproval;
      record.agentRuntimeDelegatedAuthority = runtimeApprovalAuthority;
      if (callerIdentity?.approvalSignals?.length) {
        record.approvalSignals = callerIdentity.approvalSignals;
      }
      await manager.register(record, SYSTEM_AGENT_APPROVAL_TIMEOUT_MS);
      const requestEvent = buildRequestedApprovalEvent(record, "system-agent");
      const publishApplicationResult = (
        decision: ExecApprovalDecision,
        applicationStatus: SystemAgentApprovalApplicationStatus,
      ) => {
        const resolvedEvent = {
          id: record.id,
          decision,
          resolvedBy: record.resolvedBy ?? null,
          ts: Date.now(),
          request,
          applicationStatus,
        } satisfies SystemAgentApprovalResolved;
        broadcastApprovalResolvedEvent({
          approvalKind: "system-agent",
          context: params.context,
          record,
          event: resolvedEvent,
        });
        params.context.approvalEvents?.publishResolved("system-agent", resolvedEvent);
        void params.context
          .forwardSystemAgentApprovalResolved?.(resolvedEvent)
          .catch((error: unknown) => {
            params.context.logGateway?.error?.(
              `OpenClaw approval chat resolution failed: ${String(error)}`,
            );
          });
      };
      void handlePendingApprovalRequest({
        manager,
        record,
        respond: () => undefined,
        context: params.context,
        requestEventName: "openclaw.approval.requested",
        requestEvent,
        twoPhase: true,
        approvalKind: "system-agent",
        deliverRequest: async () => {
          try {
            return (
              (await params.context.forwardSystemAgentApprovalRequest?.(requestEvent)) ?? false
            );
          } catch (error) {
            params.context.logGateway?.error?.(
              `OpenClaw approval chat delivery failed: ${String(error)}`,
            );
            return false;
          }
        },
        keepPendingWithoutRoute: true,
        requireDeliveryRoute: false,
        afterDecision: async (decision) => {
          try {
            const { reply, correction } = await runWithGatewayIndependentRootWorkContinuation(
              () =>
                runSystemAgentGatewayTask(async () => {
                  if (
                    params.sessions.get(params.sessionId) !== params.session ||
                    params.session.pendingApproval !== pendingApproval
                  ) {
                    return { reply: cancelledReply, correction: undefined };
                  }
                  const transcript = createSystemAgentTranscriptStore({
                    assertCurrent: () => {
                      if (params.sessions.get(params.sessionId) !== params.session) {
                        throw new Error(
                          "OpenClaw approval session changed during audit persistence",
                        );
                      }
                    },
                  });
                  let historyStart = params.session.engine.historyLength();
                  const terminalStatus =
                    record.status === "expired"
                      ? "expired"
                      : record.status === "cancelled"
                        ? "cancelled"
                        : undefined;
                  params.session.pendingApproval = undefined;
                  try {
                    const appliedReply =
                      (await withProposalFailureCleanup(() =>
                        applyDecision(terminalStatus ? null : decision, terminalStatus),
                      )) ?? cancelledReply;
                    return {
                      reply: appliedReply,
                      correction: await resolveCorrection(appliedReply),
                    };
                  } catch {
                    historyStart = params.session.engine.historyLength();
                    params.session.engine.noteAssistantMessage(failedReply.text);
                    return { reply: failedReply, correction: undefined };
                  } finally {
                    await persistSystemAgentEngineHistory(
                      params.session.engine,
                      historyStart,
                      transcript,
                    );
                  }
                }),
              "system-agent:task",
            );
            completion.resolve(
              correction?.kind === "approval"
                ? correction.completion
                : (correction?.reply ?? reply),
            );
            if (decision) {
              const finalReply =
                proposal.operation.kind === "plugin-install" && correction?.kind === "approval"
                  ? await correction.completion
                  : correction?.kind === "completed"
                    ? correction.reply
                    : reply;
              const applicationStatus = finalReply?.applied === true ? "applied" : "not-applied";
              publishApplicationResult(decision, applicationStatus);
            }
          } catch (error) {
            completion.resolve(failedReply);
            if (decision) {
              publishApplicationResult(decision, "not-applied");
            }
            throw error;
          }
        },
        afterDecisionErrorLabel: "OpenClaw approval apply failed",
      }).catch((error: unknown) => {
        if (!(error instanceof ApprovalObserverClosedError)) {
          completion.resolve(failedReply);
        }
      });
      return { kind: "approval", ...pendingApproval };
    }).catch((error: unknown) => {
      if (ownsCancellationRetention) {
        releaseCancellation();
      }
      throw error;
    });
  };
}
