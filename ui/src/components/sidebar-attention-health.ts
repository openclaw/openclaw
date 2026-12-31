import type { UnknownCommands } from "../../../src/shared/openclaw-id-reset.ts";
import type { GatewayBrowserClient } from "../api/gateway.ts";
import type { ModelAuthStatusResult } from "../api/types.ts";
import { t } from "../i18n/index.ts";
import { registerOpenClawIdEnglish } from "../i18n/locales/en-openclaw-id.ts";
import { formatDurationHuman } from "../lib/format-duration.ts";
import { formatDateTimeMs } from "../lib/format.ts";
import {
  joinRequestSearch,
  readMembership,
  usesMembership,
} from "../lib/openclaw-id/membership.ts";
import type {
  OpenClawIdPeopleLink,
  OpenClawIdPublication,
  OpenClawIdStatusResult,
} from "../lib/openclaw-id/types.ts";
import {
  UNKNOWN_COMMANDS_GUIDE,
  unknownCommandsText,
} from "../lib/openclaw-id/unknown-commands.ts";
import { planDeadlineItems, nextChangeAt } from "./sidebar-attention-auth-deadline.ts";
import type { SidebarAttentionItem } from "./sidebar-attention-entries.ts";

registerOpenClawIdEnglish();

function buildOpenClawIdKeyAttention(
  status: OpenClawIdStatusResult,
  publication?: OpenClawIdPublication | null,
): SidebarAttentionItem | null {
  if (status.channel !== "local_operator" || !status.link.linked || status.status.state === "off") {
    return null;
  }
  const refused = status.status.state === "keys_refused";
  if (!refused && !(publication?.state === "failed" && publication.code === "binding_superseded")) {
    return null;
  }
  return {
    type: "attention",
    category: "system",
    kind: "openClawIdKeys",
    severity: "error",
    icon: "key",
    requiresAction: true,
    dismissal: null,
    signature: JSON.stringify([
      status.link.clawId,
      refused ? status.status.reason : "binding_superseded",
    ]),
    label: t(
      refused
        ? status.status.reason === "key_mismatch"
          ? "openclawId.keysMismatch"
          : "openclawId.keysMissing"
        : "openclawId.bindingSuperseded",
    ),
    detail: t(refused ? "openclawId.keysRefusedDetail" : "openclawId.bindingSupersededDetail"),
    action: { kind: "openClawIdRecovery", label: t("openclawId.moveToNewKeys") },
  };
}

function buildOpenClawIdStandbyAttention(
  status: OpenClawIdStatusResult,
): SidebarAttentionItem | null {
  const reason = status.status.reason;
  if (
    status.channel !== "local_operator" ||
    status.status.state !== "standby" ||
    (reason !== "held_elsewhere" && reason !== "stale" && reason !== "unreachable")
  ) {
    return null;
  }
  const label =
    reason === "stale"
      ? "standbyStale"
      : reason === "unreachable"
        ? "standbyUnreachable"
        : "standbyHeldElsewhere";
  return {
    type: "attention",
    category: "system",
    kind: "openClawIdStandby",
    severity: reason === "unreachable" ? "warning" : "error",
    icon: "alertTriangle",
    requiresAction: true,
    dismissal: null,
    signature: JSON.stringify([status.link.clawId, reason]),
    label: t(`openclawId.${label}`),
    detail: t(`openclawId.${label}Detail`, {
      hostname: status.status.hostname ?? status.link.hostname ?? t("openclawId.thisClaw"),
    }),
    action: { kind: "openClawIdStandby" },
  };
}

function unknownCommandsAttention(unknown: UnknownCommands): SidebarAttentionItem {
  const text = unknownCommandsText(unknown.count);
  const signature = unknown.endedAccess;
  return {
    type: "attention",
    category: "system",
    kind: "openClawIdUnknownCommands",
    severity: "warning",
    icon: "alertTriangle",
    requiresAction: true,
    dismissal: {
      kind: "openClawIdUnknownCommands",
      signature: `${unknown.endedAccess}\n${unknown.count}`,
      coveredBy: (dismissed) => {
        const [access, count] = dismissed.split("\n");
        return (
          access === unknown.endedAccess && unknown.count !== null && unknown.count <= Number(count)
        );
      },
    },
    signature,
    label: text.label,
    detail: text.detail,
    action: { kind: "guide", label: text.guide, href: UNKNOWN_COMMANDS_GUIDE },
  };
}

function listJoinRequests(link: OpenClawIdPeopleLink) {
  return [
    ...(link.invites ?? []).map((invite) => ({
      kind: "member" as const,
      invite,
      name: invite.pending?.reported.displayName || invite.pending?.reported.email || invite.label,
    })),
    ...(link.nodeInvites ?? []).map((invite) => ({
      kind: "node" as const,
      invite,
      name: invite.label,
    })),
  ].flatMap(({ kind, invite, name }) => {
    const pending = invite.status === "pending" ? invite.pending : undefined;
    return pending
      ? [
          {
            kind,
            inviteId: invite.inviteId,
            name,
            requestedAt: pending.requestedAt,
            decideByMs: pending.decideBy * 1000,
            v2: false,
          },
        ]
      : [];
  });
}

function joinRequestAttention(
  request: ReturnType<typeof listJoinRequests>[number],
  nowMs: number,
): SidebarAttentionItem {
  return {
    type: "attention",
    category: "system",
    kind: "openClawIdRequest",
    severity: "warning",
    icon: "users",
    requiresAction: true,
    dismissal: null,
    signature: JSON.stringify([request.kind, request.inviteId, request.requestedAt]),
    label: t(
      request.kind === "node" ? "openclawId.nodeAskedToJoin" : "openclawId.memberAskedToJoin",
      { name: request.name },
    ),
    detail: t("openclawId.joinRequestDetail"),
    meta: {
      status: t("openclawId.joinRequestTimeLeft", {
        time: formatDurationHuman(request.decideByMs - nowMs),
      }),
    },
    arrivedAtMs: request.requestedAt ? request.requestedAt * 1000 : undefined,
    v2: request.v2,
    action: {
      kind: "navigate",
      routeId: "access",
      search: joinRequestSearch(request),
    },
  };
}

function recoveryUseAttention(
  clawId: string | undefined,
  use: NonNullable<OpenClawIdPeopleLink["recoveryUses"]>[number],
): SidebarAttentionItem {
  const signature = JSON.stringify([clawId, use.seq]);
  return {
    type: "attention",
    category: "system",
    kind: "openClawIdRecoveryUse",
    severity: "warning",
    icon: "key",
    requiresAction: true,
    dismissal: { kind: "openClawIdRecoveryUse", signature },
    signature,
    label: t("openclawId.memberUsedRecoveryKit", { name: use.memberName }),
    detail: t("openclawId.memberRecoveryUseDetail", { browser: use.deviceLabel }),
    meta: {
      context: use.deviceLabel,
      status: formatDateTimeMs(use.usedAt * 1000, {
        year: "numeric",
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
        second: "2-digit",
        timeZoneName: "short",
      }),
    },
    arrivedAtMs: use.usedAt * 1000,
    action: {
      kind: "navigate",
      routeId: "access",
      search: `?${new URLSearchParams({ member: use.accountId, device: use.peerKey })}`,
    },
  };
}

function timeLeftRefreshMs(remainingMs: number): number {
  return remainingMs > 86_400_000 ? 3_600_000 : remainingMs > 3_600_000 ? 60_000 : 5_000;
}

type OpenClawIdAttention = {
  items(nowMs: number): SidebarAttentionItem[];
  nextChangeAt(nowMs: number): number | undefined;
};

async function readOpenClawIdAttention(
  client: GatewayBrowserClient,
  current: () => boolean,
): Promise<OpenClawIdAttention | null> {
  const status = await client.request<OpenClawIdStatusResult>("openclawId.status", {});
  if (!current()) {
    return null;
  }
  const v2 = usesMembership(status.link) && status.status.state === "on";
  const manage =
    status.owner || status.connection?.kind === "owner" || status.channel === "local_operator";
  const [inventory, enrollment] = v2
    ? await Promise.all([
        manage ? readMembership(client.request.bind(client), status.link).catch(() => null) : null,
        manage || status.connection?.kind === "member"
          ? client
              .request<{
                pending: {
                  role: "member" | "owner";
                  accountId?: string;
                  expiresAtMs: number;
                } | null;
              }>("openclawId.enrollment.pending", {})
              .then(
                ({ pending }) => pending,
                () => null,
              )
          : null,
      ])
    : [null, null];
  const link =
    !usesMembership(status.link) &&
    status.status.state !== "keys_refused" &&
    status.status.state !== "off" &&
    status.owner &&
    status.link.linked
      ? (await client.request<{ link: OpenClawIdPeopleLink }>("openclawId.people", {})).link
      : null;
  const key =
    buildOpenClawIdStandbyAttention(status) ??
    buildOpenClawIdKeyAttention(status, link?.publication);
  const requests =
    inventory?.role === "owner"
      ? inventory.invites.flatMap((invite) =>
          invite.pending
            ? [
                {
                  kind: invite.kind,
                  inviteId: invite.inviteId,
                  name: invite.label,
                  requestedAt: (invite.pending.requestedAtMs ?? 0) / 1000,
                  decideByMs: invite.expiresAtMs,
                  v2: true,
                },
              ]
            : [],
        )
      : link
        ? listJoinRequests(link)
        : [];
  const member = status.connection?.kind === "member" ? status.connection : undefined;
  const pendingEnrollment = (nowMs: number) =>
    enrollment &&
    enrollment.expiresAtMs > nowMs &&
    (member ? enrollment.role === "member" && enrollment.accountId === member.accountId : manage)
      ? enrollment
      : null;
  const browsers = link?.browserRequests ?? [];
  const pendingBrowsers = (nowMs: number) =>
    browsers.filter((request) => request.expiresAt * 1000 > nowMs);
  const pendingAt = (nowMs: number) => requests.filter((request) => request.decideByMs > nowMs);
  return {
    items: (nowMs) => [
      ...(key ? [key] : []),
      ...(status.unknownCommands ? [unknownCommandsAttention(status.unknownCommands)] : []),
      ...pendingAt(nowMs).map((request) => joinRequestAttention(request, nowMs)),
      ...(pendingEnrollment(nowMs) && enrollment
        ? [
            {
              type: "attention",
              category: "system",
              kind: "openClawIdBrowserRequest",
              severity: "warning",
              icon: "monitor",
              requiresAction: true,
              dismissal: null,
              signature: JSON.stringify([
                "enrollment",
                status.link.clawId,
                enrollment.role,
                enrollment.expiresAtMs,
              ]),
              label: t("openclawId.approveAnotherDevice"),
              detail: t("openclawId.joinRequestTimeLeft", {
                time: formatDurationHuman(enrollment.expiresAtMs - nowMs),
              }),
              action: {
                kind: "openClawIdBrowserApproval",
                remote: status.channel === "tunnel",
                enrollment: true,
                label: t("openclawId.approveNewDevice"),
              },
            } satisfies SidebarAttentionItem,
          ]
        : []),
      ...pendingBrowsers(nowMs).map((request): SidebarAttentionItem => ({
        type: "attention",
        category: "system",
        kind: "openClawIdBrowserRequest",
        severity: "warning",
        icon: "monitor",
        requiresAction: true,
        dismissal: null,
        signature: JSON.stringify(["member-browser", request.requestId, request.requestedAt]),
        label: t("openclawId.browserRequestClaim", {
          name: request.displayName || request.email || t("openclawId.browserRequestMember"),
        }),
        detail: [
          t("openclawId.browserRequestContext", {
            browser: request.label,
            time: formatDurationHuman(request.expiresAt * 1000 - nowMs),
          }),
          request.email && request.email !== request.displayName ? request.email : null,
          request.location
            ? t("openclawId.browserRequestLocation", { location: request.location })
            : null,
        ]
          .filter(Boolean)
          .join("\n"),
        meta: {
          status: t("openclawId.browserRequestUnverified"),
          context: t("openclawId.browserRequestContext", {
            browser: request.label,
            time: formatDurationHuman(request.expiresAt * 1000 - nowMs),
          }),
        },
        arrivedAtMs: request.requestedAt * 1000,
        action: {
          kind: "openClawIdBrowserApproval",
          remote: status.channel === "tunnel",
          label: t("openclawId.approveNewDevice"),
        },
      })),
      ...(inventory?.role === "owner"
        ? (inventory.recoveryUses ?? [])
        : (link?.recoveryUses ?? [])
      ).map((use) => recoveryUseAttention(status.link.clawId, use)),
    ],
    nextChangeAt: (nowMs) => {
      const pending = [
        ...pendingAt(nowMs),
        ...(pendingEnrollment(nowMs) && enrollment ? [{ decideByMs: enrollment.expiresAtMs }] : []),
        ...pendingBrowsers(nowMs).map((request) => ({ decideByMs: request.expiresAt * 1000 })),
      ];
      return pending.length
        ? Math.min(
            ...pending.map((request) =>
              Math.min(request.decideByMs, nowMs + timeLeftRefreshMs(request.decideByMs - nowMs)),
            ),
          )
        : undefined;
    },
  };
}

export type SidebarHealthAttention = OpenClawIdAttention & {
  openClawId: OpenClawIdAttention | null;
};

export function readSidebarHealthAttention(
  client: GatewayBrowserClient,
  current: () => boolean,
  enabled: boolean,
  status: () => ModelAuthStatusResult | null,
  agentId: () => string | null,
  previous: SidebarHealthAttention | null,
  publish: (attention: SidebarHealthAttention) => void,
): void {
  if (!current()) {
    return;
  }
  const attention: SidebarHealthAttention = {
    openClawId: enabled ? (previous?.openClawId ?? null) : null,
    items: (now) => [
      ...(attention.openClawId?.items(now) ?? []),
      ...planDeadlineItems(status(), agentId(), now),
    ],
    nextChangeAt: (now) =>
      Math.min(attention.openClawId?.nextChangeAt(now) ?? Infinity, nextChangeAt(status(), now)),
  };
  publish(attention);
  if (enabled) {
    void readOpenClawIdAttention(client, current)
      .then((openClawId) => {
        if (openClawId && current()) {
          attention.openClawId = openClawId;
          publish(attention);
        }
      })
      .catch(() => {});
  }
}
