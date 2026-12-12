// Owns delegated system-agent authorization and exact-proposal completion.
import { randomUUID } from "node:crypto";
import { getGatewayToolCallerIdentity } from "../../agents/tools/gateway-caller-context.js";
import { selectLiveRuntimeConfig } from "../../config/runtime-snapshot.js";
import {
  getActiveAgentRunDelegatedAuthority,
  validateAgentRunDelegatedAuthority,
} from "../../infra/agent-run-registry.js";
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
      // Retire the exact local owner before closing its record; storage failure cannot retain it.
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
  // A new run cannot inherit even a still-live run's proposal. Retire it before input.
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
        // Entry, registration, and apply failures all retire this exact proposal.
        // Otherwise a later run can inherit it without the failed run's authority.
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
      assertApprovalCurrent(callerIdentity?.approvalSignals?.some((signal) => signal.aborted));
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
      const applyDecision = async (
        decision: ExecApprovalDecision | null,
        terminalStatus?: "expired" | "cancelled",
      ) => {
        return await withSystemAgentTemplateGateway(templateGateway, () =>
          params.session.engine.resolveOperatorApproval(
            decision,
            proposal.hash,
            // A reload or worker removal after approval applies to the next request; this approved apply finishes.
            // Current change policy is asserted where automatic application is decided, before this call.
            () =>
              assertApprovalCurrent(
                callerIdentity?.approvalSignals?.some((signal) => signal.aborted),
              ),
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
            pluginCapabilityContinuation && callerIdentity?.sessionFullAccessConsent
              ? result.text
              : `${reply.text}\n\n${result.text}`,
        });
        return resolution.kind === "completed"
          ? { kind: "completed", reply: retainWriteReport(resolution.reply) }
          : { ...resolution, completion: resolution.completion.then(retainWriteReport) };
      };
      // Only a fresh proposal belongs to this input. An existing operator request
      // stays bound to its original decision, even if this caller has Full Access.
      // An in-process caller identity is admitted by this gateway, so it keeps the
      // existing "restricted only when explicitly denied" posture. A wire identity is
      // not admitted here: it must carry the signed Full Access grant explicitly.
      const signedFullPermission =
        callerIdentity !== undefined
          ? callerIdentity.fullPermission !== false
          : trustedAgentRuntime?.fullPermission === true;
      let automatic = false;
      let approvalReason = describeDelegatedChangePolicyApproval(
        proposal.operation,
        selectLiveRuntimeConfig(),
      );
      if (!approvalReason && signedFullPermission && assertAutomaticChangePolicyCurrent) {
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
          // A retired automatic grant may still request an exact human decision.
        }
      }
      const policyReason = describeDelegatedChangePolicyApproval(
        proposal.operation,
        selectLiveRuntimeConfig(),
        automatic && callerIdentity?.sessionFullAccessConsent === true,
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
            source: callerIdentity?.sessionFullAccessConsent ? "session-full" : "delegation",
            proposalHash: proposal.hash,
            agentId: params.delegation.agentId,
            sessionKey: params.delegation.sessionKey,
          },
        }).catch((error: unknown) => {
          params.context.logGateway?.warn?.(
            `Automatic OpenClaw approval audit failed: ${String(error)}`,
          );
        });
        const reply = await applyDecision("allow-once");
        if (!reply) {
          throw new Error("OpenClaw change is no longer pending. Retry the request.");
        }
        return (await resolveCorrection(reply)) ?? { kind: "completed", reply };
      }
      if (!manager) {
        throw new Error("OpenClaw approval registry unavailable");
      }
      const operationDescription =
        proposal.description ?? describeSystemAgentPersistentOperation(proposal.operation);
      const description = approvalReason
        ? `${operationDescription}\n\n${approvalReason}`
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
        runId:
          callerIdentity?.operationalRunInstance?.runId ??
          trustedAgentRuntime?.operationalRunInstance.runId ??
          null,
      };
      const record = manager.create(
        request,
        SYSTEM_AGENT_APPROVAL_TIMEOUT_MS,
        `system-agent:${randomUUID()}`,
      );
      bindApprovalRequesterMetadata({ record, caller: callerIdentity });
      const completion =
        createDeferredCore<NonNullable<Awaited<ReturnType<typeof applyDecision>>>>();
      const pendingApproval = {
        id: record.id,
        proposalHash: proposal.hash,
        completion: completion.promise,
      };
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
        // Native cards own their channels; the forwarder answers every other
        // requesting chat with a `/approve` fallback, so the user can decide in chat.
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
                    // Retire failures before releasing this task; a later run may propose the same hash.
                    const appliedReply =
                      (await withProposalFailureCleanup(() =>
                        applyDecision(terminalStatus ? null : decision, terminalStatus),
                      )) ?? cancelledReply;
                    return {
                      reply: appliedReply,
                      correction: await resolveCorrection(appliedReply),
                    };
                  } catch {
                    // Inference loss clears engine history; persist the failure from its new cursor.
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
              // A capability review continues this same installation. Settle the
              // source card with its final result, not a false interim failure.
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
        // Gateway closure retires observation; a genuine decision still owns completion.
        if (!(error instanceof ApprovalObserverClosedError)) {
          completion.resolve(failedReply);
        }
      });
      return { kind: "approval", ...pendingApproval };
    });
  };
}
