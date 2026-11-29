import type { MentionInboxItem } from "../../../packages/gateway-protocol/src/index.js";
import type { NavigationRouteId } from "../app-navigation.ts";
import type { ScopeUpgradeState } from "../app/device-scope-upgrade-availability.ts";
import type { ExecApprovalRequest } from "../app/exec-approval.ts";
import type { QuestionPrompt } from "../app/question-prompt.ts";
import type { CustodianAlert } from "./custodian-alert-contract.ts";
import type { IconName } from "./icon-data.ts";
import {
  resolveScopeUpgradeDismissal,
  type SidebarAttentionDismissal,
  type SidebarAttentionKind,
} from "./sidebar-attention-dismissals.ts";
import type { IssueTab } from "./sidebar-issues-tabs.ts";
import type { InboxReview } from "./sidebar-review-requests.ts";

type SidebarInboxEntryBase<
  Category extends Exclude<IssueTab, "all">,
  Severity extends "error" | "warning" | "neutral" = "error" | "warning",
> = {
  category: Category;
  dismissal: SidebarAttentionDismissal | null;
  requiresAction: boolean;
  severity: Severity;
};

export type SidebarAttentionItem = SidebarInboxEntryBase<"system" | "requests"> & {
  type: "attention";
  kind: Exclude<SidebarAttentionKind, "scopeUpgrade" | "outbox" | "assignment">;
  icon: IconName;
  label: string;
  detail: string;
  meta?: { context?: string; status: string };
  arrivedAtMs?: number;
  action:
    | { kind: "navigate"; routeId: NavigationRouteId; search?: string }
    | { kind: "askCustodian"; alert: CustodianAlert }
    | { kind: "openClawIdRecovery"; label: string }
    | { kind: "openClawIdBrowserApproval"; remote: boolean; label: string };
  inlineAction?: { label: string; routeId: NavigationRouteId };
  signature: string;
};

export type SidebarInboxEntry =
  | SidebarAttentionItem
  | (SidebarInboxEntryBase<"requests", "neutral"> & { type: "review"; review: InboxReview })
  | (SidebarInboxEntryBase<"requests"> & { type: "question"; question: QuestionPrompt })
  | (SidebarInboxEntryBase<"requests"> & {
      type: "approval";
      approval: ExecApprovalRequest;
    })
  | (SidebarInboxEntryBase<"system"> & {
      type: "scopeUpgrade";
      state: Exclude<ScopeUpgradeState, { phase: "hidden" }>;
    })
  | (SidebarInboxEntryBase<"mentions", "neutral"> & { type: "mention"; mention: MentionInboxItem })
  | (SidebarInboxEntryBase<"system"> & {
      type: "outbox";
      id: string;
      sessionKey: string;
      agentId?: string;
      held: boolean;
      command: boolean;
    })
  | (SidebarInboxEntryBase<"system"> & {
      type: "update";
      /** A stored dismissal kept while the row is shown without offering it. */
      retainedDismissal?: SidebarAttentionDismissal | null;
    });

export function buildScopeUpgradeInboxEntry(params: {
  scopes: readonly string[] | undefined;
  state: ScopeUpgradeState;
}): Extract<SidebarInboxEntry, { type: "scopeUpgrade" }> | null {
  if (params.state.phase === "hidden") {
    return null;
  }
  return {
    type: "scopeUpgrade",
    category: "system",
    dismissal: resolveScopeUpgradeDismissal(params),
    requiresAction: true,
    severity:
      params.state.phase === "error" || params.state.phase === "rejected" ? "error" : "warning",
    state: params.state,
  };
}

function inboxEntryArrivedAt(entry: SidebarInboxEntry): number | undefined {
  switch (entry.type) {
    case "approval":
      return entry.approval.createdAtMs;
    case "question":
      return entry.question.createdAtMs;
    case "review":
      return entry.review.createdAt;
    case "mention":
      return entry.mention.createdAt;
    case "attention":
      return entry.arrivedAtMs;
    default:
      return undefined;
  }
}

export function buildSidebarInboxEntries(params: {
  approvals: readonly ExecApprovalRequest[];
  questions?: readonly QuestionPrompt[];
  reviews?: readonly InboxReview[];
  attention: readonly SidebarAttentionItem[];
  outbox?: readonly Extract<SidebarInboxEntry, { type: "outbox" }>[];
  mentions: readonly MentionInboxItem[];
  scopeUpgrade: Extract<SidebarInboxEntry, { type: "scopeUpgrade" }> | null;
  update: Extract<SidebarInboxEntry, { type: "update" }> | null;
}): SidebarInboxEntry[] {
  const approvals: SidebarInboxEntry[] = params.approvals.map((approval) => ({
    type: "approval",
    approval,
    category: "requests",
    dismissal: null,
    requiresAction: true,
    severity: "warning",
  }));
  const errors = params.attention.filter((entry) => entry.severity === "error");
  const warnings = params.attention.filter((entry) => entry.severity === "warning");
  const mentions: SidebarInboxEntry[] = params.mentions
    .toSorted((left, right) => right.createdAt - left.createdAt || left.id.localeCompare(right.id))
    .map((mention) => ({
      type: "mention",
      mention,
      category: "mentions",
      dismissal: null,
      requiresAction: true,
      severity: "neutral",
    }));
  // Newest first. Live states have no arrival time, so they stay on top; ties keep action order.
  const entries: SidebarInboxEntry[] = [
    ...approvals,
    ...(params.reviews ?? []).map((review): SidebarInboxEntry => ({
      type: "review",
      review,
      category: "requests",
      requiresAction: true,
      severity: "neutral",
      dismissal: review.dismissal,
    })),
    ...(params.questions ?? []).map((question): SidebarInboxEntry => ({
      type: "question",
      category: "requests",
      question,
      dismissal: null,
      requiresAction: true,
      severity: "warning",
    })),
    ...(params.outbox ?? []),
    ...(params.update?.severity === "error" ? [params.update] : []),
    ...(params.scopeUpgrade ? [params.scopeUpgrade] : []),
    ...errors,
    ...(params.update?.severity === "warning" ? [params.update] : []),
    ...warnings,
    ...mentions,
  ];
  return entries.toSorted((left, right) => {
    const leftAt = inboxEntryArrivedAt(left) ?? Infinity;
    const rightAt = inboxEntryArrivedAt(right) ?? Infinity;
    return leftAt === rightAt ? 0 : rightAt - leftAt;
  });
}

export function sidebarInboxEntryMatchesTab(entry: SidebarInboxEntry, tab: IssueTab): boolean {
  return tab === "all" || entry.category === tab;
}

export function sidebarInboxTabCounts(
  entries: readonly SidebarInboxEntry[],
): Record<IssueTab, number> {
  const actionEntries = entries.filter((entry) => entry.requiresAction);
  return {
    all: actionEntries.length,
    requests: actionEntries.filter((entry) => entry.category === "requests").length,
    mentions: actionEntries.filter((entry) => entry.category === "mentions").length,
    system: actionEntries.filter((entry) => sidebarInboxEntryMatchesTab(entry, "system")).length,
  };
}
