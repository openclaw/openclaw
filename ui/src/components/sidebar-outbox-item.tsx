import { createMemo, untrack } from "solid-js";
import type { ApplicationContext } from "../app/context.ts";
import { registerSidebarAttentionEnglish } from "../i18n/locales/en-sidebar-attention.ts";
import { normalizeAgentLabel } from "../lib/agents/display.ts";
import { clampText } from "../lib/format.ts";
import { handleNavigationClick } from "../lib/navigation-click.ts";
import { projectGateway } from "../lib/reactive/application.ts";
import { useApplication } from "../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../lib/reactive/i18n.ts";
import {
  sharedAgentsProjection,
  sharedSessionsRevision,
} from "../lib/reactive/shared-application-projections.ts";
import { findUiSessionRow, sessionNavigationTarget } from "../lib/sessions/route-navigation.ts";
import {
  sidebarInboxEntryDismissals,
  sidebarInboxEntryMembers,
  type SidebarInboxEntry,
} from "./sidebar-attention-entries.ts";
import { sidebarAttentionFocusRef } from "./sidebar-attention-focus.ts";
import "./tooltip.ts";
import "../styles/sidebar-outbox-item.css";
import { Icon } from "./solid/icon.tsx";

registerEnglishCatalog(registerSidebarAttentionEnglish);

export function renderSidebarOutboxItem(
  params: {
    entry: Extract<SidebarInboxEntry, { type: "outbox" }>;
    onNavigate: ApplicationContext["navigate"];
  },
  context: ApplicationContext = useApplication(),
) {
  const initialEntry = untrack(() => params.entry);
  const connectionRevision = context.gateway.connectionRevision;
  const recoveryScope = context.gateway.snapshot.client?.recoveryScope;
  const gateway = projectGateway(context.gateway);
  const agents = sharedAgentsProjection(context.agents);
  const sessions = sharedSessionsRevision(context.sessions);
  const view = createMemo(() => {
    gateway.revision();
    agents.revision();
    sessions.revision();
    const entry = params.entry;
    const row = findUiSessionRow(context, entry.sessionKey, entry.agentId);
    const title =
      row &&
      [row.label, row.displayName, row.derivedTitle]
        .map((name) => name?.trim())
        .find((name) => name && name !== row.key && name !== entry.sessionKey);
    const conversation = clampText(title ?? t("attention.outbox.conversation"), 100);
    const agent = context.agents.state.agentsList?.agents.find((item) => item.id === entry.agentId);
    const scope = agent
      ? `${clampText(normalizeAgentLabel(agent), 60)} · ${conversation}`
      : conversation;
    const count = entry.members?.length ?? 1;
    const label =
      count > 1
        ? t(
            entry.held
              ? "attention.outbox.heldGroup"
              : entry.command
                ? "attention.outbox.commandFailedGroup"
                : "attention.outbox.failedGroup",
            { count: String(count) },
          )
        : t(
            entry.held
              ? "attention.outbox.held"
              : entry.command
                ? "attention.outbox.commandFailed"
                : "attention.outbox.failed",
          );
    const target = sessionNavigationTarget({
      context,
      face: "chat",
      sessionKey: entry.sessionKey,
      agentId: entry.agentId,
      row: row ?? null,
      exactKey: true,
      focusComposer: true,
    });
    const offline = context.gateway.snapshot.phase !== "connected";
    const guidance = [
      t("attention.outbox.reviewHint"),
      ...(offline ? [t("attention.outbox.offlineHint")] : []),
    ].join(" ");
    return { label, scope, target, offline, guidance, entry };
  });
  return (
    <article
      class={[
        "sidebar-issues-panel__details",
        `sidebar-issues-panel__details--${params.entry.severity}`,
      ]}
      data-attention-kind="outbox"
      data-outbox-id={params.entry.id}
    >
      <div class="sidebar-issues-panel__summary sidebar-outbox-row">
        <span class="sidebar-issues-panel__icon" aria-hidden="true">
          <Icon name="alertTriangle" />
        </span>
        <div class="sidebar-issues-panel__content">
          <span class="sidebar-issues-panel__entity">{view().label}</span>
          <span class="sidebar-outbox-row__meta">
            <span class="sidebar-issues-panel__state" title={view().scope}>
              {view().scope}
            </span>
            {view().offline ? (
              <span class="sidebar-outbox-row__offline">
                <span aria-hidden="true">·</span> {t("attention.outbox.offline")}
              </span>
            ) : null}
          </span>
        </div>
        <openclaw-tooltip prop:content={view().guidance}>
          <a
            ref={sidebarAttentionFocusRef("row")}
            class="sidebar-issues-panel__action sidebar-outbox-row__review"
            href={view().target.href}
            aria-label={t("attention.outbox.review")}
            data-issue-row-focus
            onClick={(event) =>
              handleNavigationClick(event, () => {
                if (
                  context.gateway.connectionRevision !== connectionRevision ||
                  context.gateway.snapshot.client?.recoveryScope !== recoveryScope ||
                  !context.sidebarAttention.entries
                    .flatMap(sidebarInboxEntryMembers)
                    .some(
                      (current) =>
                        current.type === "outbox" &&
                        current.sessionKey === initialEntry.sessionKey &&
                        current.agentId === initialEntry.agentId &&
                        sidebarInboxEntryMembers(view().entry).some(
                          (member) => member.type === "outbox" && member.id === current.id,
                        ),
                    )
                ) {
                  return;
                }
                const intent = view();
                params.onNavigate("chat", intent.target.options);
                for (const dismissal of sidebarInboxEntryDismissals(intent.entry)) {
                  context.sidebarAttention.dismiss(dismissal);
                }
              })
            }
          >
            {t("attention.outbox.reviewShort")}
          </a>
        </openclaw-tooltip>
      </div>
    </article>
  );
}
