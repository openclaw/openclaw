import { canReviewOperatorApproval } from "../operator-approval-authorization.js";
import {
  approvalReaderSessionPolicy,
  listVisiblePendingApprovalRequests,
} from "./approval-record-lookup.js";
import type { GatewayRequestHandlers } from "./types.js";

export const systemAgentApprovalHandlers: GatewayRequestHandlers = {
  "openclaw.approval.list": async ({ respond, client, context }) => {
    const manager = context.systemAgentApprovalManager;
    const requests = manager
      ? await listVisiblePendingApprovalRequests({
          manager,
          client,
          ...approvalReaderSessionPolicy(client, context.getRuntimeConfig),
        })
      : [];
    if (
      canReviewOperatorApproval(client) &&
      requests.some((entry) => {
        const operation = context.systemAgentSessions
          .get(entry.request.sessionId)
          ?.engine.getPendingOperatorProposal()?.operation;
        return operation?.kind === "config-set" || operation?.kind === "config-set-ref";
      })
    ) {
      const { describeSystemAgentConfigApproval } =
        await import("../../system-agent/config-redaction.js");
      for (const entry of requests) {
        const session = context.systemAgentSessions.get(entry.request.sessionId);
        const pending = session?.pendingApproval;
        if (
          !session ||
          pending?.id !== entry.id ||
          pending.proposalHash !== entry.request.proposalHash
        ) {
          continue;
        }
        const proposal = session.engine.getPendingOperatorProposal();
        if (
          !proposal ||
          proposal.hash !== pending.proposalHash ||
          (proposal.operation.kind !== "config-set" && proposal.operation.kind !== "config-set-ref")
        ) {
          continue;
        }
        const review = describeSystemAgentConfigApproval(proposal.operation);
        if (review && "description" in review) {
          entry.request = {
            ...entry.request,
            description: `${review.description}\n\n${entry.request.description}`,
          };
        }
      }
    }
    respond(true, requests, undefined);
  },
};
