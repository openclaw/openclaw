import type { JSX } from "@solidjs/web";
import { Match, Show, Switch, createMemo, lazy, Loading } from "solid-js";
import type {
  SessionParticipant,
  SessionParticipantIdentity,
} from "../../../../packages/gateway-protocol/src/schema/session-participant.js";
import {
  SESSION_ICON_GLYPH_IDS,
  SESSION_ICON_SVG_DATA_URL_PREFIX,
} from "../../../../packages/gateway-protocol/src/session-agent-status.js";
import { resolveToolDisplayIcon } from "../../lib/chat/tool-display-icon.ts";
import { t } from "../../lib/reactive/i18n.ts";
import type { SessionCreatedActor, SessionOwnerOption } from "../../lib/session-owner.ts";
import type { CatalogBackingSessionDisplay } from "../app-sidebar-session-catalogs.ts";
import {
  childShowsParentWorking,
  summarizeSidebarSessionAttention,
  type SidebarRecentSession,
  type SidebarSessionAttention,
} from "../app-sidebar-session-types.ts";
import {
  sessionAttentionTooltipParts,
  sessionAttentionIconName,
} from "../session-attention-presentation.ts";
import { resolveSessionYieldWaitLabel } from "../session-leading-indicator.ts";
import {
  resolveSessionRowBadges,
  type SessionRowBadgesParams,
} from "../session-row-badge-presentation.ts";
import type { resolveSidebarSessionSubtitle } from "../session-row-subtitle.ts";
import { ChannelAvatar } from "./channel-avatar.tsx";
import "../tooltip.ts";
import { Icon, sessionIcon, sessionIconMask } from "./icon.tsx";
import { SessionOwnerAvatar, SessionOwnerChip } from "./session-owner-chip.tsx";

function SessionAttentionIcon(props: { attention: SidebarSessionAttention; size: number }) {
  const parts = createMemo(() => sessionAttentionTooltipParts(props.attention, t));
  const label = () =>
    [parts().status, parts().preview, parts().more].filter(Boolean).join("\n") || undefined;
  const icon = () => sessionAttentionIconName(props.attention);
  return (
    <Show when={props.attention.kind !== "none"}>
      {}
      <openclaw-tooltip
        prop:content={parts().preview ? "" : parts().status}
        prop:placement="right"
        open-on-click
      >
        <span
          class={[
            "sidebar-session-attention__icon",
            `sidebar-session-attention__icon--${props.attention.kind}`,
          ]}
          data-session-attention={props.attention.kind}
          role={label() ? "img" : undefined}
          aria-label={label()}
          aria-hidden={label() ? undefined : "true"}
          tabindex={label() ? 0 : undefined}
          onFocusIn={(event) => {
            if (label()) {
              event.stopPropagation();
            }
          }}
          onClick={(event) => {
            if (label()) {
              event.preventDefault();
              event.stopPropagation();
            }
          }}
        >
          {sessionIcon(icon(), props.size, 1.75)}
        </span>
        <Show when={parts().preview}>
          <span slot="content" class="sidebar-session-attention-tooltip">
            <strong>{parts().status}</strong>
            <span class="sidebar-session-attention-tooltip__preview">{parts().preview}</span>
            <Show when={parts().more}>
              <span>{parts().more}</span>
            </Show>
          </span>
        </Show>
      </openclaw-tooltip>
    </Show>
  );
}

const channelArtwork = import.meta.glob<string>(
  "./{clickclack,discord,feishu,googlechat,imessage,irc,line,matrix,mattermost,msteams,nextcloud-talk,nostr,signal,slack,sms,synology-chat,tlon,twitch,whatsapp,zalo,zalouser}/assets/activity.svg",
  { base: "../../../../extensions", eager: true, import: "default", query: "?url&no-inline" },
);

const PAIR_TRACE_PATH = "M0 -9.165A10 10 0 1 1 0 9.165A10 10 0 1 1 0 -9.165Z";
const SessionSourceArtwork = lazy(() => import("./session-source-icon.tsx"));

export function hasSessionSourceIcon(
  catalog: CatalogBackingSessionDisplay["catalog"] | undefined,
  channel: SidebarRecentSession["channelPresentation"],
  openClaw: boolean | undefined,
) {
  return Boolean(catalog?.artwork ? catalog.label : channel || (openClaw && !catalog));
}

export function SessionSourceIcon(props: {
  enabled: boolean;
  catalog?: CatalogBackingSessionDisplay["catalog"];
  channel?: SidebarRecentSession["channelPresentation"];
  openClaw?: boolean;
}) {
  const content = () => {
    const { channel, catalog } = props;
    const linked =
      channel && t("sessionHovercard.linkedChannel", { channel: channel.channelLabel });
    if (!props.enabled) {
      return linked && <span class="sr-only">{linked}</span>;
    }
    if (!hasSessionSourceIcon(catalog, channel, props.openClaw)) {
      return null;
    }
    const label = catalog?.artwork
      ? linked
        ? `${catalog.label} · ${linked}`
        : catalog.label
      : linked;
    const id = channel?.channel;
    const mark = id === "telegram" ? id : channelArtwork[`./${id}/assets/activity.svg`];
    return (
      <span
        class="session-source-icon"
        title={label ?? t("connection.workspace.header")}
        role={label ? "img" : undefined}
        aria-label={label}
        aria-hidden={label ? undefined : "true"}
      >
        {channel && !catalog?.artwork && !mark ? (
          channel.channelLabel
        ) : (
          <Loading fallback={<span />}>
            <SessionSourceArtwork artwork={catalog?.artwork} channelMark={mark} />
          </Loading>
        )}
      </span>
    );
  };
  return <>{content()}</>;
}

export function SessionGlyph(props: {
  content: JSX.Element;
  running: boolean;
  queued?: boolean;
  runningLabel?: string;
  circular?: boolean;
  badge?: JSX.Element;
  ring?: "circle" | "pair";
}) {
  const label = () =>
    props.runningLabel ?? t(props.queued ? "sessionsView.statusQueued" : "sessionsView.activeRun");
  const glyph = () => (
    <span
      class={[
        "session-glyph",
        {
          "session-glyph--circular": props.circular,
          "session-glyph--running": props.running,
          "session-glyph--bare": props.content == null || props.content === false,
        },
      ]}
    >
      <span class="session-glyph__content">{props.content}</span>
      <Show when={props.running}>
        <Show
          when={props.ring === "pair"}
          fallback={
            <span
              class={[
                "spinner-art",
                "session-glyph__ring",
                { "session-glyph__ring--queued": props.queued },
              ]}
              role="img"
              aria-label={label()}
            />
          }
        >
          <span
            class={["session-glyph__trace", { "session-glyph__trace--queued": props.queued }]}
            role="img"
            aria-label={label()}
          >
            <svg viewBox="-16 -11 32 22" aria-hidden="true">
              <path class="session-glyph__trace-track" d={PAIR_TRACE_PATH} />
              <Show when={props.queued}>
                <path
                  class="session-glyph__trace-run"
                  d={PAIR_TRACE_PATH}
                  pathLength="100"
                  stroke-dasharray="42 58"
                  stroke-linecap="round"
                />
              </Show>
            </svg>
            <Show when={!props.queued}>
              <span class="session-glyph__trace-run" style="left:16px;top:0">
                <svg
                  viewBox="-11 -11 22 22"
                  style="margin:0 0 0 -7px;rotate:-113.578deg;animation-delay:-0.8647s"
                >
                  <circle
                    r="10"
                    pathLength="360"
                    stroke-dasharray="190.8 169.2"
                    stroke-linecap="round"
                  />
                </svg>
              </span>
              <span class="session-glyph__trace-run" style="left:16px;top:11px">
                <svg viewBox="-11 -11 22 22" style="margin:-11px 0 0 -7px;animation-delay:-0.3647s">
                  <circle
                    r="10"
                    pathLength="360"
                    stroke-dasharray="190.8 169.2"
                    stroke-linecap="round"
                  />
                </svg>
              </span>
              <span class="session-glyph__trace-run" style="left:0;top:11px">
                <svg
                  viewBox="-11 -11 22 22"
                  style="margin:-11px 0 0 1px;rotate:66.422deg;animation-delay:-1.8647s"
                >
                  <circle
                    r="10"
                    pathLength="360"
                    stroke-dasharray="190.8 169.2"
                    stroke-linecap="round"
                  />
                </svg>
              </span>
              <span class="session-glyph__trace-run" style="left:0;top:0">
                <svg
                  viewBox="-11 -11 22 22"
                  style="margin:0 0 0 1px;rotate:180deg;animation-delay:-1.3647s"
                >
                  <circle
                    r="10"
                    pathLength="360"
                    stroke-dasharray="190.8 169.2"
                    stroke-linecap="round"
                  />
                </svg>
              </span>
            </Show>
          </span>
        </Show>
      </Show>
      {props.badge}
    </span>
  );
  return (
    <Show when={props.running && props.runningLabel} fallback={glyph()}>
      <openclaw-tooltip prop:content={props.runningLabel} prop:describe={false}>
        {glyph()}
      </openclaw-tooltip>
    </Show>
  );
}

export function SessionMessageWaitIcon() {
  return (
    <span role="img" aria-label={t("chat.waitingForMessage")}>
      {sessionIcon("pause", 15, 1.75)}
    </span>
  );
}

export function renderSessionUnreadBadge(): JSX.Element {
  return (
    <span
      class="session-glyph__badge session-glyph__badge--unread"
      role="img"
      aria-label={t("sessionsView.unread")}
    />
  );
}

export function SessionRowBadges(props: SessionRowBadgesParams) {
  const rendered = createMemo<{ facts: string; node?: HTMLElement }>((previous) => {
    const badges = resolveSessionRowBadges(props, t);
    const facts = JSON.stringify(badges);
    if (previous?.facts === facts) {
      return previous;
    }
    if (!badges.length) {
      return { facts };
    }
    const group = document.createElement("span");
    group.className = "session-row-badges";
    for (const badge of badges) {
      const element = document.createElement("span");
      element.classList.add("session-row-badge", `session-row-badge--${badge.modifier}`);
      element.title = badge.label;
      element.setAttribute("role", "img");
      element.setAttribute("aria-label", badge.label);
      for (const [key, value] of Object.entries({
        "pull-request-state": badge.pullRequestState,
        "placement-state": badge.placementState,
        "disk-space-status": badge.diskSpaceStatus,
        "workspace-conflicts": badge.workspaceConflictCount || undefined,
      })) {
        if (value !== undefined) {
          element.setAttribute(`data-${key}`, String(value));
        }
      }
      element.append(sessionIcon(badge.icon, 14, 1.6));
      const countText = badge.countLabel ?? (badge.count ? String(badge.count) : undefined);
      if (countText) {
        const count = document.createElement("span");
        count.setAttribute("aria-hidden", "true");
        count.textContent = countText;
        element.append(count);
      }
      group.append(element);
    }
    return { facts, node: group };
  });
  return <>{rendered().node}</>;
}

export function SidebarSessionSubtitle(props: ReturnType<typeof resolveSidebarSessionSubtitle>) {
  const label = () =>
    props.toolName ? `${t("chat.toolCards.tool")}: ${props.toolName}` : undefined;
  return (
    <Show when={props.subtitle}>
      <Show when={props.toolName}>
        <openclaw-tooltip prop:content={label()} prop:describe={false}>
          <span class="sidebar-session-tool" role="img" aria-label={label()}>
            <Icon name={resolveToolDisplayIcon(props.toolName ?? "")} />
          </span>
        </openclaw-tooltip>
      </Show>
      <span
        class={[
          "sidebar-recent-session__subtitle",
          { "sidebar-recent-session__subtitle--narration": Boolean(props.narration) },
        ]}
      >
        {props.subtitle}
      </span>
    </Show>
  );
}

export function renderSessionOwnerChip(
  owner: SessionCreatedActor | null | undefined,
  size: "row" | "header",
  attribution: "created" | "owned" | "archived" = "created",
  viewingNow?: boolean,
  participants?: readonly SessionParticipant[],
  participantCount?: number,
): JSX.Element {
  return owner?.id ? (
    <SessionOwnerChip
      owner={owner}
      size={size}
      attribution={attribution}
      viewingNow={viewingNow}
      participants={participants ?? []}
      participantCount={participantCount ?? participants?.length ?? 0}
    />
  ) : undefined;
}
export function renderSessionOwnerAvatar(
  owner: Pick<SessionOwnerOption, "id" | "label" | "avatarUrl" | "identity">,
): JSX.Element {
  return <SessionOwnerAvatar owner={owner} />;
}

export function summarizeTeamSessionSlots(
  rows: readonly SidebarRecentSession[],
  includeChildren: boolean,
) {
  const attention = summarizeSidebarSessionAttention(
    rows.flatMap((row) =>
      includeChildren
        ? [row.attention]
        : [
            row.ownAttention ?? row.attention,
            ...(row.subagentSummary ? [row.subagentSummary.attention] : []),
          ],
    ),
  );
  let active = 0;
  let queued = 0;
  let unread = 0;
  let failed = false;
  for (const row of rows) {
    const children = includeChildren ? row : row.subagentSummary;
    const visuallyActive = row.isRunVisuallyActive ?? row.hasActiveRun;
    active += Number(childShowsParentWorking(row)) + (children?.runningChildCount ?? 0);
    queued += Number(visuallyActive && row.status === "queued") + (children?.queuedChildCount ?? 0);
    unread += Number(row.unread) + (children?.unreadChildCount ?? 0);
    failed ||= row.status === "failed" || row.status === "timeout";
  }
  return { attention, active, queued, unread, failed };
}

export type TeamSessionSlotsProps = {
  rows: readonly SidebarRecentSession[];
  includeChildren: boolean;
  childCount: number;
  groupConflicts?: number;
  statusOnly?: boolean;
};

export function TeamSessionSlots(props: TeamSessionSlotsProps) {
  const summary = createMemo(() => summarizeTeamSessionSlots(props.rows, props.includeChildren));
  const hasState = createMemo(
    () =>
      summary().attention.kind !== "none" ||
      summary().failed ||
      Boolean(props.groupConflicts) ||
      (!props.statusOnly && summary().active > 0),
  );
  return (
    <Show
      when={(!props.statusOnly && (props.childCount > 0 || summary().unread > 0)) || hasState()}
    >
      <span class="sidebar-session-team-state">
        <Show when={!props.statusOnly && (props.childCount > 0 || summary().unread > 0)}>
          <span class="sidebar-session-team-state__counts">
            <Show when={props.childCount > 0}>
              <span
                class="sidebar-child-session-toggle__count"
                role="img"
                aria-label={t("sessionsView.childSessions") + ": " + props.childCount}
              >
                {sessionIcon("gitFork")}
                {props.childCount}
              </span>
            </Show>
            <Show when={summary().unread > 0}>
              <span
                class={
                  summary().unread === 1 ? "session-unread-dot" : "sidebar-agent-roster__unread"
                }
                role="img"
                aria-label={t("sessionsView.unread")}
                title={t("sessionsView.unread")}
              >
                {summary().unread > 1 ? summary().unread : undefined}
              </span>
            </Show>
          </span>
        </Show>
        <Show when={hasState()}>
          <span class="sidebar-session-team-state__status">
            <Switch>
              <Match when={summary().attention.kind !== "none"}>
                <SessionAttentionIcon attention={summary().attention} size={12} />
              </Match>
              <Match when={summary().failed}>
                <span
                  class="sidebar-session-team-state__failure"
                  role="img"
                  aria-label={t("sessionsView.statusFailed")}
                >
                  {sessionIcon("alertTriangle")}
                </span>
              </Match>
              <Match when={props.groupConflicts}>
                <span
                  role="img"
                  aria-label={t("sessionsView.cloudWorkerDescendantConflicts", {
                    count: String(props.groupConflicts),
                  })}
                >
                  {sessionIcon("globe")}
                </span>
              </Match>
              <Match when={!props.statusOnly && summary().active > 0}>
                <SessionGlyph
                  content={undefined}
                  running={true}
                  queued={summary().active === summary().queued}
                />
              </Match>
            </Switch>
          </span>
        </Show>
      </span>
    </Show>
  );
}

export function SessionIcon(props: { icon: string; inlineGlyph?: boolean }) {
  const glyph = createMemo(() => SESSION_ICON_GLYPH_IDS.find((id) => id === props.icon));
  const image = createMemo(() => props.icon.startsWith(SESSION_ICON_SVG_DATA_URL_PREFIX));
  return (
    <span
      class={image() || glyph() ? "session-glyph__icon" : "session-glyph__emoji"}
      aria-hidden="true"
    >
      <Switch fallback={props.icon}>
        <Match when={image()}>
          <img src={props.icon} alt="" aria-hidden="true" />
        </Match>
        <Match when={glyph()}>
          {(name) =>
            props.inlineGlyph ? (
              <Icon name={name()} />
            ) : (
              <i
                class="session-css-icon"
                aria-hidden="true"
                style={{ "mask-image": sessionIconMask(name(), 1.75) }}
              />
            )
          }
        </Match>
      </Switch>
    </span>
  );
}

export function renderSessionLeadingState(props: {
  session: SidebarRecentSession;
  ownerActor?: SessionCreatedActor | null;
  attribution: "created" | "owned" | "archived";
  ownerViewing?: boolean;
  avatarAuth?: { authTokens: readonly string[]; authReady: boolean };
  trailingState?: boolean;
  icon?: JSX.Element;
}) {
  const session = () => props.session;
  const subagentsWorking = createMemo(
    () =>
      !props.trailingState &&
      (session().subagentSummary?.runningChildCount ?? session().runningChildCount) > 0,
  );
  const ownRunActive = () => session().isRunVisuallyActive ?? session().hasActiveRun;
  const waitLabel = createMemo(() => resolveSessionYieldWaitLabel(session().yieldWaitReasons));
  const pausedForMessage = () =>
    !ownRunActive() &&
    !props.trailingState &&
    session().attention.kind === "none" &&
    session().yieldWaitReasons?.includes("message");
  const running = createMemo(
    () => ownRunActive() || (!pausedForMessage() && (Boolean(waitLabel()) || subagentsWorking())),
  );
  const ownRunQueued = createMemo(() => ownRunActive() && session().status === "queued");
  const showRun = createMemo(
    () => running() && !props.trailingState && session().attention.kind !== "question",
  );
  const runningLabel = createMemo(() => {
    const label = waitLabel();
    return !ownRunActive() && label
      ? t(label)
      : subagentsWorking() && (!ownRunActive() || ownRunQueued())
        ? t("sessionsView.subagentsWorking")
        : undefined;
  });
  const icon = createMemo(() => session().icon);
  const attentionIcon = createMemo(
    () => session().attention.kind !== "none" && !props.trailingState,
  );
  const hasIcon = createMemo(
    () => attentionIcon() || pausedForMessage() || props.icon != null || Boolean(icon()),
  );
  const hasOwner = createMemo(() => Boolean(props.ownerActor?.id?.trim()));
  const OwnerChip = () => (
    <Show when={hasOwner()}>
      <SessionOwnerChip
        owner={props.ownerActor}
        size="row"
        attribution={props.attribution}
        viewingNow={props.ownerViewing}
        participants={session().participants ?? []}
        participantCount={session().participantCount ?? session().participants?.length ?? 0}
      />
    </Show>
  );
  const channelAvatarUrl = createMemo(() => session().channelAvatarUrl);
  const stackedParticipants = createMemo(
    () => session().participantCount ?? session().participants?.length ?? 0,
  );
  const renderedIdentities = createMemo(() => {
    if (hasIcon() || channelAvatarUrl() || !hasOwner()) {
      return undefined;
    }
    return [
      props.ownerActor?.identity,
      stackedParticipants() === 1 ? session().participants?.[0]?.identity : undefined,
    ].filter((identity): identity is SessionParticipantIdentity => identity !== undefined);
  });
  const hasContent = createMemo(
    () =>
      (attentionIcon() || props.icon !== false) &&
      (hasIcon() || Boolean(channelAvatarUrl()) || hasOwner()),
  );
  const showGlyph = createMemo(
    () => hasIcon() || Boolean(channelAvatarUrl()) || hasOwner() || showRun(),
  );
  const content = (
    <Switch fallback={<OwnerChip />}>
      <Match when={attentionIcon()}>
        <SessionAttentionIcon attention={session().attention} size={15} />
      </Match>
      <Match when={pausedForMessage()}>
        <SessionMessageWaitIcon />
      </Match>
      <Match when={props.icon != null}>{props.icon}</Match>
      <Match when={Boolean(icon())}>
        <SessionIcon icon={icon()!} />
      </Match>
      <Match when={Boolean(channelAvatarUrl())}>
        <ChannelAvatar
          routeUrl={channelAvatarUrl()!}
          authTokens={props.avatarAuth?.authTokens ?? []}
          authReady={props.avatarAuth?.authReady ?? false}
        >
          <OwnerChip />
        </ChannelAvatar>
      </Match>
    </Switch>
  );
  const unreadBadge = createMemo(() => session().unread && !running() && !props.trailingState);
  const leadingIndicator = (
    <Show
      when={showGlyph()}
      fallback={
        <Show when={unreadBadge()}>
          <span class="session-unread-dot" role="img" aria-label={t("sessionsView.unread")} />
        </Show>
      }
    >
      <SessionGlyph
        content={hasContent() ? content : undefined}
        running={showRun()}
        queued={ownRunQueued() && !subagentsWorking()}
        runningLabel={runningLabel()}
        circular={!hasIcon() && Boolean(channelAvatarUrl() || hasOwner())}
        ring={
          !hasIcon() && !channelAvatarUrl() && hasOwner() && stackedParticipants() > 0
            ? "pair"
            : "circle"
        }
        badge={<Show when={unreadBadge()}>{renderSessionUnreadBadge()}</Show>}
      />
    </Show>
  );
  return {
    running,
    leadingIndicator,
    renderedIdentities,
  };
}
