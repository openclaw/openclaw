import type {
  MentionInboxItem,
  PluginNotificationItem,
} from "../../../packages/gateway-protocol/src/index.js";
import { isIncognitoSessionKey } from "../../../src/shared/incognito-session-key.js";
import type { NavigationRouteId } from "../app-navigation.ts";
import type { ExecApprovalRequest } from "../app/exec-approval.ts";
import type { CustodianAlert } from "./custodian-alert-contract.ts";
import type { IconName } from "./icon-data.ts";
import type {
  SidebarAttentionDismissal,
  SidebarAttentionKind,
} from "./sidebar-attention-dismissals.ts";
import type { IssueTab } from "./sidebar-issues-tabs.ts";

type SidebarInboxEntryBase<
  Category extends Exclude<IssueTab, "all">,
  Severity extends "error" | "warning" | "neutral" = "error" | "warning",
> = {
  category: Category;
  dismissal: SidebarAttentionDismissal | null;
  requiresAction: boolean;
  severity: Severity;
  group?: { key: string; label?: (count: number) => string };
  members?: readonly SidebarInboxEntry[];
};

export type SidebarAttentionItem = SidebarInboxEntryBase<"system" | "approvals"> & {
  type: "attention";
  kind:
    | Exclude<SidebarAttentionKind, "outbox">
    | "reefFriend"
    | "reefReview"
    | "automationReset"
    | "nodeSecurity"
    | "pluginHealth"
    | "channelAuth"
    | "channelIngress"
    | "channelRecovery"
    | "configWatcher"
    | "gatewayOverload"
    | "stateDisk";
  icon: IconName;
  label: string;
  detail: string;
  meta?: { context?: string; status: string };
  arrivedAtMs?: number;
  v2?: boolean;
  action:
    | { kind: "navigate"; routeId: NavigationRouteId; search?: string; hash?: string }
    | { kind: "askCustodian"; alert: CustodianAlert }
    | { kind: "gatewayHealth"; facts: string[]; canOpenChat: boolean; repair?: boolean }
    | { kind: "openClawIdRecovery"; label: string }
    | { kind: "openClawIdStandby" }
    | { kind: "guide"; label: string; href: string }
    | {
        kind: "openClawIdBrowserApproval";
        remote: boolean;
        enrollment?: boolean;
        operationId?: string;
        label: string;
      };
  inlineAction?: { label: string; routeId: "model-providers"; agentId: string | null };
  signature: string;
};

export type SidebarInboxEntry =
  | SidebarAttentionItem
  | (SidebarInboxEntryBase<"approvals"> & {
      type: "approval";
      approval: ExecApprovalRequest;
    })
  | (SidebarInboxEntryBase<"mentions", "neutral"> & { type: "mention"; mention: MentionInboxItem })
  | (SidebarInboxEntryBase<"plugins", "neutral"> & {
      type: "plugin";
      notification: PluginNotificationItem;
    })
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
      retainedDismissal?: SidebarAttentionDismissal | null;
    });

export function isIncognitoInboxEntry(entry: SidebarInboxEntry): boolean {
  const keys =
    entry.type === "outbox"
      ? [entry.sessionKey]
      : entry.type === "approval"
        ? [entry.approval.request.sessionKey, entry.approval.sourceSessionKey]
        : entry.type === "mention"
          ? [entry.mention.sessionKey]
          : entry.type === "plugin" && entry.notification.sessionKey
            ? [entry.notification.sessionKey]
            : [];
  return keys.some((key) => isIncognitoSessionKey(key));
}

function inboxGroupKey(entry: SidebarInboxEntry): string | null {
  return entry.group
    ? JSON.stringify([entry.type, entry.type === "attention" ? entry.kind : null, entry.group.key])
    : null;
}

function inboxItemIdentity(
  entry: SidebarInboxEntry,
  connectionRevision: number,
  recoveryScope: string | undefined,
): string {
  switch (entry.type) {
    case "approval":
      return JSON.stringify([entry.type, entry.approval.id]);
    case "mention":
      return JSON.stringify([entry.type, entry.mention.id]);
    case "plugin":
      return JSON.stringify([entry.type, entry.notification.id]);
    case "attention":
      return JSON.stringify([entry.type, entry.kind, entry.signature]);
    case "outbox":
      return JSON.stringify([
        entry.type,
        entry.id,
        entry.sessionKey,
        entry.agentId,
        connectionRevision,
        recoveryScope,
      ]);
    case "update":
      return entry.type;
  }
  return entry satisfies never;
}

export function inboxEntryIdentity(
  entry: SidebarInboxEntry,
  connectionRevision: number,
  recoveryScope: string | undefined,
): string {
  const group = inboxGroupKey(entry);
  return group
    ? JSON.stringify([group, connectionRevision, recoveryScope])
    : inboxItemIdentity(entry, connectionRevision, recoveryScope);
}

export function sidebarInboxEntryMembers(entry: SidebarInboxEntry): readonly SidebarInboxEntry[] {
  return entry.members ?? [entry];
}

export function sidebarInboxEntryDismissals(entry: SidebarInboxEntry): SidebarAttentionDismissal[] {
  return sidebarInboxEntryMembers(entry).flatMap((member) =>
    member.dismissal ? [member.dismissal] : [],
  );
}

export function groupSidebarInboxEntries(
  entries: readonly SidebarInboxEntry[],
): SidebarInboxEntry[] {
  const groups = new Map<string, { head: SidebarInboxEntry; members: SidebarInboxEntry[] }>();
  const rows: Array<{ head: SidebarInboxEntry; members: SidebarInboxEntry[] }> = [];
  for (const entry of entries) {
    const key = inboxGroupKey(entry);
    const group = key ? groups.get(key) : undefined;
    if (group) {
      group.members.push(entry);
      continue;
    }
    const row = { head: entry, members: [entry] };
    rows.push(row);
    if (key) {
      groups.set(key, row);
    }
  }
  const grouped: SidebarInboxEntry[] = [];
  for (const { head, members } of rows) {
    const label = members.length > 1 ? head.group?.label?.(members.length) : undefined;
    grouped.push(
      members.length === 1
        ? head
        : head.type === "attention" && label
          ? { ...head, label, members }
          : { ...head, members },
    );
  }
  return grouped;
}

const SEEN_ATTENTION_KINDS: ReadonlySet<SidebarAttentionItem["kind"]> = new Set([
  "automationOffer",
  "modelAuthDeadline",
  "openClawIdBrowserRequest",
  "openClawIdRecoveryUse",
  "openClawIdRequest",
  "reefFriend",
  "reefReview",
]);

export function inboxSeenId(entry: SidebarInboxEntry): string | null {
  if (
    entry.type === "update" ||
    (entry.type === "attention" && !SEEN_ATTENTION_KINDS.has(entry.kind))
  ) {
    return null;
  }
  let hash = 0x811c9dc5;
  for (const char of inboxItemIdentity(entry, 0, undefined)) {
    hash ^= char.codePointAt(0)!;
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36);
}

export function isNewInboxEntry(entry: SidebarInboxEntry, seen: ReadonlySet<string>): boolean {
  return (
    entry.requiresAction &&
    sidebarInboxEntryMembers(entry).some((member) => {
      const id = inboxSeenId(member);
      return id === null || !seen.has(id);
    })
  );
}

export function newInboxCount(
  entries: readonly SidebarInboxEntry[],
  seen: ReadonlySet<string>,
): number {
  return entries.filter((entry) => isNewInboxEntry(entry, seen)).length;
}

function inboxEntryArrivedAt(entry: SidebarInboxEntry): number | undefined {
  switch (entry.type) {
    case "approval":
      return entry.approval.createdAtMs;
    case "mention":
      return entry.mention.createdAt;
    case "plugin":
      return entry.notification.alertedAt;
    case "attention":
      return entry.arrivedAtMs;
    default:
      return undefined;
  }
}

export function buildSidebarInboxEntries(params: {
  approvals: readonly ExecApprovalRequest[];
  attention: readonly SidebarAttentionItem[];
  outbox?: readonly Extract<SidebarInboxEntry, { type: "outbox" }>[];
  mentions: readonly MentionInboxItem[];
  plugins?: readonly PluginNotificationItem[];
  update: Extract<SidebarInboxEntry, { type: "update" }> | null;
}): SidebarInboxEntry[] {
  const approvals: SidebarInboxEntry[] = params.approvals.map((approval) => ({
    type: "approval",
    approval,
    category: "approvals",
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
  const plugins: SidebarInboxEntry[] = (params.plugins ?? []).map((notification) => ({
    type: "plugin",
    notification,
    category: "plugins",
    dismissal: null,
    requiresAction: notification.kind === "action",
    severity: "neutral",
  }));
  const entries: SidebarInboxEntry[] = [
    ...approvals,
    ...(params.outbox ?? []),
    ...(params.update?.severity === "error" ? [params.update] : []),
    ...errors,
    ...(params.update?.severity === "warning" ? [params.update] : []),
    ...warnings,
    ...mentions,
    ...plugins,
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
    approvals: actionEntries.filter((entry) => entry.category === "approvals").length,
    mentions: actionEntries.filter((entry) => entry.category === "mentions").length,
    plugins: actionEntries.filter((entry) => entry.category === "plugins").length,
    system: actionEntries.filter((entry) => sidebarInboxEntryMatchesTab(entry, "system")).length,
  };
}
