import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { getAgentRunApprovalSessionId } from "../../infra/agent-run-registry.js";
import {
  bindApprovalAuditSource,
  type ApprovalAuditMetadata,
} from "../../infra/approval-decision-events.js";
import { assertionSucceeds } from "../../shared/assertion.js";
import type { AgentRuntimeIdentity } from "../agent-runtime-identity-token.js";
import type { OperatorApprovalStoreGuard } from "../operator-approval-store.types.js";
import { readGatewayRequestMutationAuthority } from "./session-mutation-guards.js";
import type { GatewayClient, GatewayRequestHandlerOptions } from "./types.js";

/** Capture the admitted run's attribution before approval preparation can yield. */
export function captureApprovalAuditBinding(identity: AgentRuntimeIdentity | undefined) {
  if (!identity) {
    return undefined;
  }
  const { delegatedAuthority: authority, sessionKey } = identity;
  const { runId } = identity.operationalRunInstance;
  const sessionId =
    authority.kind === "worker"
      ? authority.turnClaim.sessionId
      : getAgentRunApprovalSessionId(authority, sessionKey);
  return (record: object, metadata: ApprovalAuditMetadata) =>
    bindApprovalAuditSource(record, { ...metadata, runId, sessionKey, sessionId });
}

/** Channel relays, synthetic clients, and shared credentials never identify a person. */
export function approvalReviewer(
  client: GatewayClient | null,
  throughChannel: boolean,
): { reviewerId?: string } {
  if (throughChannel || client?.internal?.syntheticClient || client?.internal?.approvalRuntime) {
    return {};
  }
  const authenticated = normalizeOptionalString(client?.authenticatedUserId);
  if (!authenticated) {
    return {};
  }
  return {
    reviewerId:
      normalizeOptionalString(client?.authenticatedUserProfile?.profileId) ?? authenticated,
  };
}

/** Retain the original invocation; copying options loses its request-owner binding. */
export function createApprovalRequestAuthority(options: GatewayRequestHandlerOptions) {
  const authority = readGatewayRequestMutationAuthority(options);
  let closed = false;
  const assertCurrent = () => {
    authority.assertCurrent();
    authority.expectedProfileBinding?.assertCurrent();
    if (closed) {
      throw new Error("The approval request ended. Start a new request to retry.");
    }
  };
  const guard: OperatorApprovalStoreGuard = {
    family: authority.family,
    assertCurrent:
      authority.family === "native-compatibility"
        ? assertCurrent
        : () => {
            authority.assertWorkerCurrent();
            authority.expectedProfileBinding?.assertCurrent();
            if (closed) {
              throw new Error("The approval request ended. Start a new request to retry.");
            }
          },
  };
  return {
    guard,
    assertCurrent,
    assertCommitCurrent: guard.assertCurrent,
    isCurrent: () => assertionSucceeds(assertCurrent),
    [Symbol.dispose]() {
      closed = true;
    },
  };
}

export type ApprovalRequestAuthority = ReturnType<typeof createApprovalRequestAuthority>;
