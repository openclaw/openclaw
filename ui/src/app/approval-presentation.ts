import { truncateUtf16Safe } from "@openclaw/normalization-core/utf16-slice";
import type { PluginApprovalPresentationScope } from "../../../packages/gateway-protocol/src/schema/approvals.ts";
import { CONTROL_UI_DOCUMENT_ROUTE_PATHS, normalizeBasePath } from "../app-route-paths.ts";
import { sessionRefFromPath } from "../app-session-route-paths.ts";
import { t } from "../i18n/index.ts";
import {
  formatKeyboardShortcutParts,
  isApplePlatform,
  KEYBOARD_SHORTCUT_COMBOS,
} from "../lib/keyboard-shortcut-contract.ts";
import type { ExecApprovalDecision, ExecApprovalRequest } from "./exec-approval.ts";

const APPROVAL_RETURN_PARAM = "returnTo";

export function approvalReviewPath(
  approval: Pick<ExecApprovalRequest, "id" | "urlPath">,
  basePath = "",
  returnPath?: string,
): string {
  const path =
    approval.urlPath ??
    `${normalizeBasePath(basePath)}${CONTROL_UI_DOCUMENT_ROUTE_PATHS.approval}/${encodeURIComponent(approval.id)}`;
  return returnPath
    ? `${path}?${new URLSearchParams({ [APPROVAL_RETURN_PARAM]: returnPath }).toString()}`
    : path;
}

/** Accepts only a normalized chat path under this mount, so a link cannot leave the Control UI. */
export function approvalReturnPath(search: string, basePath: string): string | null {
  const path = new URLSearchParams(search).get(APPROVAL_RETURN_PARAM);
  if (!path?.startsWith("/") || sessionRefFromPath(path, basePath)?.namespace !== "chat") {
    return null;
  }
  const url = new URL(path, "http://openclaw.local");
  return url.origin === "http://openclaw.local" && url.pathname === path ? path : null;
}

export function grantsForSession(
  scope: PluginApprovalPresentationScope | null | undefined,
): boolean {
  return scope?.kind === "participant-session-grant";
}

export function summarizeApprovalScopeLabel(scope: PluginApprovalPresentationScope): string {
  switch (scope.kind) {
    case "standing-grant":
      return scope.expiresInDays !== undefined
        ? t("execApproval.scope.standingGrantDays", {
            automation: scope.automation,
            count: String(scope.expiresInDays),
          })
        : t("execApproval.scope.standingGrant", { automation: scope.automation });
    case "message-send":
      return t("execApproval.scope.messageSend", {
        count: String(scope.recipientCount),
        target: scope.target,
      });
    case "payment":
      return t("execApproval.scope.payment", {
        amount: scope.amount,
        currency: scope.currency,
        target: scope.target,
      });
    case "external-post":
      return t("execApproval.scope.externalPost", { target: scope.target });
    case "participant-session-grant":
      return t("execApproval.scope.participantSessionGrant", {
        participant: scope.participant,
        tool: scope.tool,
      });
  }
  return scope satisfies never;
}

export function approvalHostLabel(host: string | null | undefined): string | undefined {
  switch (host) {
    case "gateway":
      return t("execApproval.labels.thisComputer");
    case "node":
      return t("execApproval.labels.node");
    case "sandbox":
      return t("execApproval.labels.sandbox");
    default:
      return host ?? undefined;
  }
}

export function compactApprovalCommand(command: string): string {
  const singleLine = command.replace(/\s+/g, " ").trim();
  return singleLine.length > 64 ? `${truncateUtf16Safe(singleLine, 61)}…` : singleLine;
}

export function formatApprovalDecisionShortcut(decision: ExecApprovalDecision) {
  if (!isApplePlatform()) {
    const combo =
      decision === "allow-once"
        ? KEYBOARD_SHORTCUT_COMBOS.modifiedEnter
        : decision === "allow-always"
          ? KEYBOARD_SHORTCUT_COMBOS.approveAlways
          : KEYBOARD_SHORTCUT_COMBOS.denyApproval;
    return formatKeyboardShortcutParts(combo, false).join("");
  }
  return decision === "allow-once"
    ? "Ctrl/Cmd+Enter"
    : decision === "allow-always"
      ? "Ctrl/Cmd+Shift+Enter"
      : "Ctrl/Cmd+D";
}
