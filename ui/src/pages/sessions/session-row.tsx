import { normalizeOptionalString } from "@openclaw/normalization-core/string-coerce";
import { createMemo, For, Show } from "solid-js";
import type { AgentIdentityResult, GatewaySessionRow } from "../../api/types.ts";
import { Checkbox } from "../../components/solid/checkbox.tsx";
import { IconButton } from "../../components/solid/icon-button.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import { AgentIdentityAvatar } from "../../components/solid/identity-avatar.tsx";
import { SessionOwnerChip } from "../../components/solid/session-owner-chip.tsx";
import { normalizeAgentLabel, resolveAgentTextAvatar } from "../../lib/agents/display.ts";
import { resolveAgentAvatarUrl } from "../../lib/avatar.ts";
import { formatDurationCompact } from "../../lib/format-duration.ts";
import { formatRelativeTimestamp } from "../../lib/format.ts";
import { handleContextMenuEvent } from "../../lib/keyboard-shortcuts.ts";
import { handleNavigationClick } from "../../lib/navigation-click.ts";
import { t } from "../../lib/reactive/i18n.ts";
import {
  formatSessionChannelLabel,
  resolveChannelSessionInfo,
  resolveSessionDisplayKind,
  resolveSessionDisplayName,
  resolveSessionTitleText,
  resolveSessionWorkContext,
  shortenOpaqueIdRuns,
} from "../../lib/session-display.ts";
import { isSessionRunStateActive } from "../../lib/session-run-state.ts";
import { SESSION_DRAG_MIME } from "../../lib/sessions/drag.ts";
import {
  resolveSessionPreferredFace,
  sessionNavigationTarget,
} from "../../lib/sessions/route-navigation.ts";
import { parseAgentSessionKey } from "../../lib/sessions/session-key.ts";
import { SubagentAvatarBadge } from "../chat/components/chat-subagent-badge.tsx";
import { categoryDropHandlers } from "./sessions-filters.tsx";
import type { SessionsProps } from "./view-types.ts";

export function getAgentIdentity(
  agentIdentityById: Record<string, AgentIdentityResult>,
  agentId: string,
): AgentIdentityResult | null {
  return Object.hasOwn(agentIdentityById, agentId) ? (agentIdentityById[agentId] ?? null) : null;
}

type SessionFact = { key: string; text: string; icon?: "gitBranch" | "server"; mono?: boolean };

/** Line 2 holds only facts the row has: group, checkout, remote host and origin. */
function sessionFacts(row: GatewaySessionRow): SessionFact[] {
  const facts: SessionFact[] = [];
  const group = normalizeOptionalString(row.category);
  if (group) {
    facts.push({ key: "group", text: group });
  }
  const work = resolveSessionWorkContext(row);
  const branch = work?.kind === "project" ? work.branch : undefined;
  if (branch) {
    facts.push({ key: "branch", text: branch, icon: "gitBranch", mono: true });
  }
  const node = normalizeOptionalString(row.execNode);
  if (node) {
    // execNode is often a raw node id; shorten it like the sidebar does.
    facts.push({ key: "host", text: shortenOpaqueIdRuns(node), icon: "server", mono: true });
  }
  if (row.createdVia === "cron" || resolveSessionDisplayKind(row) === "cron") {
    facts.push({ key: "origin", text: t("sessionsView.viaAutomation") });
  } else {
    const channel = resolveChannelSessionInfo(row.key, row.channel).channel;
    if (channel) {
      facts.push({
        key: "origin",
        text: t("sessionsView.viaChannel", { channel: formatSessionChannelLabel(channel) }),
      });
    }
  }
  return facts;
}

/** The plain title; origin decoration such as "Automation:" moves to the facts line. */
function sessionTitle(row: GatewaySessionRow): string {
  return resolveSessionTitleText(row.key, row) ?? resolveSessionDisplayName(row.key, row);
}

function rowAgentId(row: GatewaySessionRow, fallback: string): string {
  return parseAgentSessionKey(row.key)?.agentId ?? row.agentId ?? fallback;
}

function SessionAgentAvatar(props: {
  agentId: string;
  agents: SessionsProps["agents"];
  agentIdentityById: SessionsProps["agentIdentityById"];
}) {
  const agent = createMemo(() => {
    const id = props.agentId;
    const row = props.agents.find((entry) => entry.id === id) ?? { id };
    const identity = getAgentIdentity(props.agentIdentityById, id);
    return {
      id,
      name: normalizeAgentLabel(row, identity),
      avatar: resolveAgentAvatarUrl(row, identity),
      textAvatar: resolveAgentTextAvatar(row, identity),
    };
  });
  return <AgentIdentityAvatar agent={agent()} class="session-row__agent" />;
}

/** One fixed slot: running, failed, unread, else how long ago. */
function SessionStateSlot(props: { row: GatewaySessionRow; idle: string }) {
  const state = createMemo(() => {
    const row = props.row;
    if (row.status === "queued" || isSessionRunStateActive(row)) {
      return "running" as const;
    }
    if (row.status === "failed" || row.status === "timeout") {
      return "failed" as const;
    }
    return row.unread === true ? ("unread" as const) : ("idle" as const);
  });
  return (
    <span class="session-row__state">
      <Show when={state() === "running"}>
        <span
          class="session-row__spinner"
          role="img"
          aria-label={t("sessionsView.statusRunning")}
        />
      </Show>
      <Show when={state() === "failed"}>
        <span class="session-row__error" role="img" aria-label={t("sessionsView.statusFailed")}>
          <Icon name="circleAlert" />
        </span>
      </Show>
      <Show when={state() === "unread"}>
        <span class="session-row__unread" role="img" aria-label={t("sessionsView.unread")} />
      </Show>
      <Show when={state() === "idle"}>
        <span class="session-row__time">{props.idle}</span>
      </Show>
    </span>
  );
}

function useSessionLink(props: SessionsProps, row: () => GatewaySessionRow) {
  const canLink = createMemo(() => row().kind !== "global");
  const href = createMemo(() =>
    canLink()
      ? sessionNavigationTarget({
          face: resolveSessionPreferredFace(row()),
          sessionKey: row().key,
          fallbackAgentId: props.agentId,
          basePath: props.basePath,
          row: row(),
          mainKey: props.mainKey,
        }).href
      : undefined,
  );
  return { canLink, href };
}

export type SessionRowProps = SessionsProps & {
  row: GatewaySessionRow;
  subagents: readonly GatewaySessionRow[];
  selecting: boolean;
  joinsPrevious?: boolean;
  joinsNext?: boolean;
  subagentsOpen: boolean;
  onToggleSubagents: (key: string) => void;
};

export function SessionRow(props: SessionRowProps) {
  let menuTrigger: HTMLButtonElement | null = null;
  const row = createMemo(() => props.row);
  const title = createMemo(() => sessionTitle(row()));
  const facts = createMemo(() => sessionFacts(row()));
  const agentId = createMemo(() => rowAgentId(row(), props.agentId));
  // The creator rides on the agent's avatar; agent-started sessions need no second face.
  const creator = createMemo(() => {
    const actor = row().createdActor ?? row().owner?.actor;
    return actor?.type === "human" ? actor : null;
  });
  const factsId = createMemo(() => "session-facts-" + encodeURIComponent(row().key));
  const selected = createMemo(() => props.selectedKeys.has(row().key));
  const menuOpen = createMemo(() => props.sessionMenu?.key === row().key);
  const link = useSessionLink(props, row);
  const categoryMode = () => props.groupBy === "category" && !props.selecting;
  const drop = createMemo(() =>
    categoryDropHandlers(props, normalizeOptionalString(row().category) ?? null),
  );
  const subagentCount = () => props.subagents.length;
  const openMenu = (event: MouseEvent | KeyboardEvent) =>
    handleContextMenuEvent(
      event,
      event instanceof KeyboardEvent ? menuTrigger : null,
      (trigger, x, y) => props.onOpenSessionMenu(row(), { x, y }, trigger),
    );
  return (
    <div
      class={[
        "session-row-item",
        {
          "session-row-item--with-subagents": subagentCount() > 0,
          "session-row-item--subagents-open": props.subagentsOpen && subagentCount() > 0,
        },
      ]}
      role="listitem"
    >
      <div
        class={[
          "session-row",
          {
            "session-row--selecting": props.selecting,
            "session-row--selected": props.selecting && selected(),
            "session-row--join-top": props.selecting && selected() && props.joinsPrevious,
            "session-row--join-bottom": props.selecting && selected() && props.joinsNext,
            "session-row--menu-open": menuOpen(),
            "session-row--archived": props.statusFilter === "all" && row().archived === true,
            "session-row--unread": row().unread === true,
          },
        ]}
        data-session-key={row().key}
        draggable={categoryMode() ? "true" : undefined}
        aria-description={categoryMode() ? t("sessionsView.dragSessionHint") : undefined}
        onDragStart={(event: DragEvent) => {
          if (!categoryMode()) {
            return;
          }
          event.dataTransfer?.setData(SESSION_DRAG_MIME, row().key);
          if (event.dataTransfer) {
            event.dataTransfer.effectAllowed = "move";
          }
        }}
        onDragOver={(event: DragEvent) => drop().dragover?.(event)}
        onDragLeave={(event: DragEvent) => drop().dragleave?.(event)}
        onDrop={(event: DragEvent) => drop().drop?.(event)}
        onContextMenu={(event: MouseEvent) => {
          if (!props.selecting) {
            openMenu(event);
          }
        }}
      >
        <span
          class={[
            "session-row__lead",
            { "session-row__lead--creator": !props.selecting && creator() !== null },
          ]}
        >
          <Show
            when={props.selecting}
            fallback={
              <>
                <SessionAgentAvatar
                  agentId={agentId()}
                  agents={props.agents}
                  agentIdentityById={props.agentIdentityById}
                />
                <Show when={creator()}>
                  {(actor) => (
                    <span class="session-row__creator">
                      <SessionOwnerChip owner={actor()} attribution="created" />
                    </span>
                  )}
                </Show>
              </>
            }
          >
            <Checkbox
              checked={selected()}
              onChange={() => props.onToggleSelect(row().key)}
              aria-label={t("sessionsView.selectSession") + ": " + title()}
            />
          </Show>
        </span>
        <a
          class="session-row__main"
          href={props.selecting ? undefined : link.href()}
          role={props.selecting || !link.canLink() ? "button" : undefined}
          tabindex={props.selecting || !link.canLink() ? 0 : undefined}
          aria-pressed={props.selecting ? (selected() ? "true" : "false") : undefined}
          aria-label={title()}
          aria-describedby={facts().length > 0 ? factsId() : undefined}
          onClick={(event: MouseEvent) => {
            if (props.selecting) {
              event.preventDefault();
              props.onToggleSelect(row().key);
              return;
            }
            if (link.canLink()) {
              handleNavigationClick(event, () => props.onNavigateToChat(row().key));
            }
          }}
          onKeyDown={(event: KeyboardEvent) => {
            if (props.selecting && (event.key === " " || event.key === "Enter")) {
              event.preventDefault();
              props.onToggleSelect(row().key);
              return;
            }
            if (!props.selecting) {
              openMenu(event);
            }
          }}
        >
          <span class="session-row__title" title={title()}>
            {title()}
          </span>
          <Show when={facts().length > 0}>
            <span class="session-row__facts" id={factsId()}>
              <For each={facts()} keyed={(fact) => fact.key}>
                {(fact) => (
                  <span class={["session-row__fact", { "session-row__fact--mono": fact().mono }]}>
                    <Show when={fact().icon}>{(icon) => <Icon name={icon()} />}</Show>
                    {fact().text}
                  </span>
                )}
              </For>
            </span>
          </Show>
        </a>
        <span class="session-row__end">
          <SessionStateSlot
            row={row()}
            idle={
              row().updatedAt ? formatRelativeTimestamp(row().updatedAt, { suffix: false }) : ""
            }
          />
          <Show when={!props.selecting}>
            <span class="session-row__actions">
              <Show when={row().archived !== true && row().kind !== "global"}>
                <IconButton
                  size={28}
                  glyph="row"
                  class="session-row__archive"
                  icon="archive"
                  label={t("sessionsView.archive") + ": " + title()}
                  tooltip={t("sessionsView.archive")}
                  disabled={Boolean(props.archiveDisabledReason)}
                  onClick={() => void props.onArchive(row())}
                />
              </Show>
              <IconButton
                ref={(element: HTMLButtonElement) => (menuTrigger = element)}
                size={28}
                glyph="row"
                class="session-row-menu-trigger"
                icon="moreHorizontal"
                label={t("chat.sidebar.openSessionMenu") + ": " + title()}
                tooltip={t("chat.sidebar.openSessionMenu")}
                aria-haspopup="menu"
                aria-expanded={menuOpen() ? "true" : "false"}
                onClick={(event) => {
                  const trigger = event.currentTarget;
                  const rect = trigger.getBoundingClientRect();
                  props.onOpenSessionMenu(row(), { x: rect.right, y: rect.bottom + 4 }, trigger);
                }}
              />
            </span>
          </Show>
        </span>
      </div>
      <Show when={subagentCount() > 0}>
        <button
          type="button"
          class="session-subagents-toggle"
          aria-expanded={props.subagentsOpen ? "true" : "false"}
          disabled={props.selecting}
          onClick={() => props.onToggleSubagents(row().key)}
        >
          {subagentCount() === 1
            ? t("sessionsView.subagentCountOne")
            : t("sessionsView.subagentCountOther", { count: String(subagentCount()) })}
          <Icon name={props.subagentsOpen ? "chevronDown" : "chevronRight"} />
        </button>
        <Show when={props.subagentsOpen && !props.selecting}>
          <div class="session-subagents" role="list">
            <For each={props.subagents} keyed={(child) => child.key}>
              {(child) => <SubagentRow {...props} row={child()} />}
            </For>
          </div>
        </Show>
      </Show>
    </div>
  );
}

function SubagentRow(props: SessionsProps & { row: GatewaySessionRow }) {
  const row = createMemo(() => props.row);
  const title = createMemo(() => sessionTitle(row()));
  const model = createMemo(
    () => normalizeOptionalString(row().modelDisplayName) ?? normalizeOptionalString(row().model),
  );
  const link = useSessionLink(props, row);
  // A finished child reports how long it ran; without a sample, when it last moved.
  const duration = () => {
    const runtimeMs = row().runtimeMs;
    if (typeof runtimeMs === "number" && Number.isFinite(runtimeMs) && runtimeMs >= 0) {
      return formatDurationCompact(runtimeMs) ?? "";
    }
    return row().updatedAt ? formatRelativeTimestamp(row().updatedAt, { suffix: false }) : "";
  };
  return (
    <div class="session-subagent" role="listitem" data-session-key={row().key}>
      <span class="session-row__lead">
        {/* The platform's subagent mark, as in the chat subagent panel. */}
        <SubagentAvatarBadge sessionKey={row().key} />
      </span>
      <a
        class="session-row__main"
        href={link.href()}
        aria-label={title()}
        onClick={(event: MouseEvent) =>
          handleNavigationClick(event, () => props.onNavigateToChat(row().key))
        }
      >
        <span class="session-row__title" title={title()}>
          {title()}
        </span>
        <Show when={model()}>
          <span class="session-row__facts">
            <span class="session-row__fact">{model()}</span>
          </span>
        </Show>
      </a>
      <span class="session-row__end">
        <SessionStateSlot row={row()} idle={duration()} />
      </span>
    </div>
  );
}
