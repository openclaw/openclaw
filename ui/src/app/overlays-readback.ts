import { DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS } from "@openclaw/gateway-client/browser";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import { t } from "../i18n/index.ts";
import { clampText } from "../lib/format.ts";
import { showToast } from "../lib/toast.ts";
import { grantsForSession } from "./approval-presentation.ts";
import {
  APPROVAL_OUTCOME_LABELS,
  describeUnsavedDecision,
  readApprovalOutcome,
  resolveApprovalRequest,
  type ApprovalOutcome,
} from "./approval-records.ts";
import type { ExecApprovalPromptState, ExecApprovalRequest } from "./exec-approval.ts";

export const isDecisionUnknown = (error?: string | null) =>
  error === t("execApproval.decisionUnconfirmed") || error === t("execApproval.decisionChecking");

export function createOverlayReadback(host: {
  state: ExecApprovalPromptState;
  getClient: () => GatewayBrowserClient | null;
  getConnectedEpoch: () => number;
  isCurrentClient: (client: GatewayBrowserClient) => boolean;
  settle: (approvalId: string) => void;
  publish: () => void;
}) {
  type UnsettledApproval = { approval: ExecApprovalRequest; error?: unknown; reading?: boolean };
  const unsettledApprovals = new Map<string, UnsettledApproval>();

  const present = ({ approval, error }: UnsettledApproval, outcome: ApprovalOutcome | null) => {
    if (outcome?.status === "pending") {
      host.state.execApprovalErrors.set(approval.id, describeUnsavedDecision(error));
      return;
    }
    host.settle(approval.id);
    if (outcome) {
      const always = outcome.status === "allowed" && outcome.decision === "allow-always";
      const label = !always
        ? APPROVAL_OUTCOME_LABELS[outcome.status]
        : grantsForSession(approval.request.scope)
          ? "execApproval.allowedForSession"
          : approval.request.scope?.kind === "standing-grant"
            ? "execApproval.allowedForLaterRuns"
            : approval.kind === "exec"
              ? "execApproval.allowedAlways"
              : APPROVAL_OUTCOME_LABELS.allowed;
      showToast({
        severity: "info",
        message: t("execApproval.decisionRequest", {
          decision: t(label),
          command: clampText(approval.request.command, 80),
        }),
      });
    }
  };

  const readBack = async (unsettled: UnsettledApproval) => {
    const { approval } = unsettled;
    const client = host.getClient();
    const epoch = host.getConnectedEpoch();
    const deadline = Date.now() + DEFAULT_GATEWAY_REQUEST_TIMEOUT_MS;
    unsettled.reading = true;
    host.publish();
    if (!client) {
      return;
    }
    const isCurrent = () =>
      unsettledApprovals.get(approval.id) === unsettled &&
      epoch === host.getConnectedEpoch() &&
      host.isCurrentClient(client);
    for (const retryDelayMs of [1_000, 2_000, 0]) {
      if (!isCurrent()) {
        return;
      }
      const outcome = await readApprovalOutcome(client, approval.id, deadline - Date.now()).catch(
        () => null,
      );
      if (!isCurrent()) {
        return;
      }
      if (outcome) {
        unsettledApprovals.delete(approval.id);
        present(unsettled, outcome);
        host.publish();
        return;
      }
      if (!retryDelayMs || Date.now() + retryDelayMs >= deadline) {
        unsettled.reading = false;
        host.publish();
        return;
      }
      await new Promise((resolve) => {
        globalThis.setTimeout(resolve, retryDelayMs);
      });
    }
  };

  return {
    send: resolveApprovalRequest,
    present,
    track(approval: ExecApprovalRequest, error: unknown) {
      const unsettled = { approval, error };
      unsettledApprovals.set(approval.id, unsettled);
      return readBack(unsettled);
    },
    record(approvalId: string, outcome: ApprovalOutcome) {
      const unsettled = unsettledApprovals.get(approvalId);
      if (unsettled) {
        unsettledApprovals.delete(approvalId);
        present(unsettled, outcome);
        host.publish();
      }
    },
    async check(approvalId: string) {
      const unsettled = unsettledApprovals.get(approvalId);
      if (unsettled && !unsettled.reading) {
        await readBack(unsettled);
      }
    },
    resume: () => unsettledApprovals.forEach((unsettled) => void readBack(unsettled)),
    has: (approvalId: string) => unsettledApprovals.has(approvalId),
    clear: () => unsettledApprovals.clear(),
    project() {
      const queue = host.state.execApprovalQueue;
      const unlisted = [...unsettledApprovals.values()].filter(
        ({ approval }) => !queue.some(({ id }) => id === approval.id),
      );
      return {
        approvalQueue: unlisted.length
          ? [...queue, ...unlisted.map((item) => item.approval)]
          : queue,
        approvalErrors: new Map([
          ...host.state.execApprovalErrors,
          ...Array.from(unsettledApprovals, ([id, { reading }]): [string, string] => [
            id,
            t(reading ? "execApproval.decisionChecking" : "execApproval.decisionUnconfirmed"),
          ]),
        ]),
      };
    },
  };
}
