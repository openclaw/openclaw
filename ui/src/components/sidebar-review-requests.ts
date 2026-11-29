import type { DevicePairingList } from "../../../src/gateway/device-pairing-list.types.ts";
import type {
  ChannelsPairingListResult,
  GatewaySessionRow,
  SessionsListResult,
} from "../api/types.ts";
import { gatewayPresentationScope } from "../app/gateway-presentation-scope.ts";
import type { ApplicationGateway } from "../app/gateway.ts";
import { t } from "../i18n/index.ts";
import { canCallGatewayMethod } from "../lib/gateway-methods.ts";
import { resolveSessionDisplayName } from "../lib/session-display.ts";
import { parseAgentSessionKey } from "../lib/sessions/session-key.ts";
import { workspaceResultConflictFromPlacement } from "../pages/chat/workspace-conflict.ts";
import type { SidebarAttentionDismissal } from "./sidebar-attention-dismissals.ts";

export type InboxReview = {
  id: string;
  title: string;
  detail: string;
  createdAt?: number;
  expiresAt?: number;
  dismissal: SidebarAttentionDismissal | null;
  target: { route: "devices" | "channels" } | { route: "chat"; key: string; agentId: string };
};
function sessionReviews(row: GatewaySessionRow, profileId: string): InboxReview[] {
  const owner = row.owner;
  if (
    row.archived ||
    row.incognito ||
    owner?.actor.type !== "human" ||
    owner.actor.id !== profileId
  ) {
    return [];
  }
  const agentId = row.agentId ?? parseAgentSessionKey(row.key)?.agentId;
  if (!agentId) {
    return [];
  }
  const target = { route: "chat" as const, key: row.key, agentId };
  const title = resolveSessionDisplayName(row.key, row);
  const reviews: InboxReview[] = [];
  // Spawn inheritance is not a teammate handing off work. Only explicitly attributed human assignments count.
  if (
    owner.assignedBy?.type === "human" &&
    owner.assignedBy.id &&
    owner.assignedBy.id !== profileId &&
    owner.assignedAt !== undefined
  ) {
    const id = JSON.stringify(["assignment", row.sessionId ?? row.key, owner.assignedAt]);
    reviews.push({
      id,
      title,
      detail: owner.assignedBy.label
        ? t("attention.assignedBy", { name: owner.assignedBy.label })
        : t("attention.assignedToYou"),
      createdAt: owner.assignedAt,
      target,
      dismissal: { kind: "assignment", signature: id },
    });
  }
  if (workspaceResultConflictFromPlacement(row.placement)) {
    reviews.push({
      id: JSON.stringify(["conflict", row.key]),
      title,
      detail: t("attention.reviewWorkspace"),
      target,
      dismissal: null,
    });
  }
  return reviews;
}

// Lists restore current facts silently. Only a live owner change or device request can interrupt.
export class SidebarReviewRequests {
  private rows: Record<"sessions" | "devices" | "channels", InboxReview[]> = {
    sessions: [],
    devices: [],
    channels: [],
  };
  private seq = { sessions: 0, devices: 0, channels: 0 };
  constructor(
    private readonly gateway: ApplicationGateway,
    private readonly changed: () => void,
    private readonly arrival: (review: InboxReview) => void,
  ) {}
  get entries() {
    const now = Date.now(),
      snapshot = this.gateway.snapshot;
    return Object.values(this.rows)
      .flat()
      .filter(
        (row) =>
          (row.expiresAt === undefined || row.expiresAt > now) &&
          (row.target.route === "chat"
            ? canCallGatewayMethod(snapshot, "sessions.list", "operator.read")
            : canCallGatewayMethod(
                snapshot,
                row.target.route === "devices" ? "device.pair.list" : "channels.pairing.list",
                "operator.pairing",
              )),
      );
  }
  private sessionReads = new Map<string, object>();
  // A newer single-session receipt wins over an in-flight multi-page inventory.
  private changesDuringList?: Map<string, InboxReview[]>;
  async sessionChanged(key: string, agentId: string | undefined, reason: string) {
    const gateway = this.gateway,
      snapshot = gateway.snapshot,
      client = snapshot.client;
    const profile =
      snapshot.selfUser?.identity?.type === "profile" ? snapshot.selfUser.id : undefined;
    if (
      !client ||
      !profile ||
      !canCallGatewayMethod(snapshot, "sessions.describe", "operator.read")
    ) {
      return;
    }
    const previous = this.rows.sessions.filter(
      (r) => r.target.route === "chat" && r.target.key === key,
    );
    const token = {};
    this.sessionReads.set(key, token);
    const scope = gatewayPresentationScope(gateway);
    const current = () =>
      this.sessionReads.get(key) === token &&
      gateway.snapshot.client === client &&
      gatewayPresentationScope(gateway) === scope &&
      gateway.snapshot.phase === "connected";
    try {
      // Never scan every owned session for another person's live handoff or placement change.
      const described =
        reason === "delete"
          ? null
          : await client.request<{ session?: GatewaySessionRow | null }>("sessions.describe", {
              key,
              agentId,
            });
      if (!current()) {
        return;
      }
      const next = described?.session ? sessionReviews(described.session, profile) : [];
      this.changesDuringList?.set(key, next);
      this.rows.sessions = [
        ...this.rows.sessions.filter((r) => r.target.route !== "chat" || r.target.key !== key),
        ...next,
      ];
      this.changed();
      if (reason === "owner") {
        for (const row of next) {
          if (row.dismissal && !previous.some((p) => p.id === row.id)) {
            this.arrival(row);
          }
        }
      }
    } catch {
      if (current()) {
        this.rows.sessions = this.rows.sessions.filter(
          (r) => r.target.route !== "chat" || r.target.key !== key,
        );
        this.changed();
      }
    } finally {
      if (this.sessionReads.get(key) === token) {
        this.sessionReads.delete(key);
      }
    }
  }
  reset() {
    this.changesDuringList = undefined;
    this.sessionReads.clear();
    for (const source of ["sessions", "devices", "channels"] as const) {
      this.seq[source]++;
      this.rows[source] = [];
    }
  }
  async refresh(source: keyof typeof this.rows, liveId?: string) {
    const gateway = this.gateway,
      snapshot = gateway.snapshot,
      client = snapshot.client,
      scope = gatewayPresentationScope(gateway);
    const profile =
      snapshot.selfUser?.identity?.type === "profile" ? snapshot.selfUser.id : undefined;
    const method =
      source === "sessions"
        ? "sessions.list"
        : source === "devices"
          ? "device.pair.list"
          : "channels.pairing.list";
    const seq = ++this.seq[source];
    const current = () =>
      seq === this.seq[source] &&
      client === gateway.snapshot.client &&
      scope === gatewayPresentationScope(gateway) &&
      gateway.snapshot.phase === "connected";
    if (
      !client ||
      !canCallGatewayMethod(
        snapshot,
        method,
        source === "sessions" ? "operator.read" : "operator.pairing",
      ) ||
      (source === "sessions" && !profile)
    ) {
      this.rows[source] = [];
      return;
    }
    let rows: InboxReview[] = [];
    try {
      if (source === "sessions" && profile) {
        const changes = (this.changesDuringList = new Map<string, InboxReview[]>());
        let offset = 0;
        for (;;) {
          const page = await client.request<SessionsListResult>("sessions.list", {
            profileRelation: { profileId: profile, relationship: "owned" },
            rowMode: "compact",
            limit: 100,
            offset,
          });
          if (!current()) {
            return;
          }
          rows.push(...page.sessions.flatMap((row) => sessionReviews(row, profile)));
          if (!page.hasMore || page.nextOffset == null || page.nextOffset <= offset) {
            break;
          }
          offset = page.nextOffset;
        }
        rows = rows
          .filter((row) => row.target.route !== "chat" || !changes.has(row.target.key))
          .concat(...changes.values());
        this.changesDuringList = undefined;
      } else if (source === "devices") {
        const page = await client.request<DevicePairingList>("device.pair.list", {});
        rows = page.pending
          .filter((row) => !row.silent)
          .map((row) => ({
            id: row.requestId,
            title: row.displayName || t("attention.deviceRequest"),
            detail: t("attention.deviceRequest"),
            createdAt: row.ts,
            target: { route: "devices" },
            dismissal: null,
          }));
      } else {
        const page = await client.request<ChannelsPairingListResult>("channels.pairing.list", {});
        rows = page.requests.map((row) => ({
          id: row.requestId,
          title: row.senderLabel,
          detail: t("attention.channelRequest", {
            channel: row.channelLabel,
            account: row.accountLabel || row.accountId,
          }),
          createdAt: Date.parse(row.createdAt),
          expiresAt: Date.parse(row.expiresAt),
          target: { route: "channels" },
          dismissal: null,
        }));
      }
    } catch {
      if (current()) {
        if (source === "sessions") {
          this.changesDuringList = undefined;
        }
        this.rows[source] = [];
        this.changed();
      }
      return;
    }
    if (!current()) {
      return;
    }
    const previous = this.rows[source];
    this.rows[source] = rows;
    this.changed();
    if (liveId) {
      for (const row of rows) {
        const match = row.target.route === "devices" && row.id === liveId;
        if (match && !previous.some((old) => old.id === row.id)) {
          this.arrival(row);
        }
      }
    }
  }
}
