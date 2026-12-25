import { createMemo, createUniqueId, onSettled, Show } from "solid-js";
import {
  ProgressDetailsContent,
  ProgressDetailsRefresh,
  ProgressDetailsRefreshStatus,
  SessionProgressCard,
  type ProgressDetailsContentProps,
} from "../../../components/session-progress-card-solid.tsx";
import {
  progressCardPresentation,
  type SessionProgressCardRefreshAction,
} from "../../../components/session-progress-card.ts";
import { Icon } from "../../../components/solid/icon.tsx";
import { Menu, type MenuEntry, type MenuHandle } from "../../../components/solid/menu.tsx";
import { PanelEmptyState } from "../../../components/solid/panel-empty-state.tsx";
import { PanelLoadingSkeleton } from "../../../components/solid/panel-loading-skeleton.tsx";
import { SwitchIndicator } from "../../../components/solid/switch.tsx";
import { registerChatSessionEnglish } from "../../../i18n/locales/en-chat-session.ts";
import { projectGateway } from "../../../lib/reactive/application.ts";
import { useOptionalApplication } from "../../../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { projectProgressCardRuntime } from "../chat-progress-card-runtime.ts";
import { hasLoadedDetailsSubagents } from "../chat-spawned-subagent.ts";
import type { ChatDetailsSnapshot } from "../session-details-snapshot-schema.ts";
import type { ChatDetailsProps } from "./chat-details-types.ts";

registerEnglishCatalog(registerChatSessionEnglish);

type Props = {
  props?: ChatDetailsProps;
  presented: boolean;
  desktop?: boolean;
  menuRef?: (menu: MenuHandle) => void;
  onHideProgress?: () => void;
};

export function ChatDetailsProgress(props: Props) {
  let host!: HTMLElement;
  const application = useOptionalApplication();
  const gateway = application && projectGateway(application.gateway);
  const live = createMemo<ChatDetailsSnapshot["progress"]>(() => {
    const details = props.props;
    if (!details?.progressCard) {
      return undefined;
    }
    const { progressCard: card, selectedSession: session } = details;
    return {
      revision: card.revision,
      updatedAt: card.updatedAt,
      sessionStatus: session?.status,
      startedAt: session?.startedAt,
      endedAt: session?.endedAt,
      hasActiveRun: details.runActive,
      runtime: projectProgressCardRuntime(session, details, card.updatedAt, details.connected),
    };
  });
  const cached = () => {
    const remembered = props.props?.cachedDetails?.progress;
    return props.desktop &&
      remembered?.revision === props.props?.progressCard?.revision &&
      remembered?.updatedAt === props.props?.progressCard?.updatedAt
      ? remembered
      : undefined;
  };
  const liveReady = () =>
    props.props?.connected &&
    !props.props.progressCardInitialLoading &&
    (hasLoadedDetailsSubagents(props.props) || props.props.subagentSessionsUnavailable);
  const presentation = () => {
    const value = (!liveReady() && cached()) || live();
    const phase = gateway?.read()?.snapshot.phase;
    return value && (phase === "reconnecting" || phase === "offline")
      ? { ...value, runtime: { ...value.runtime, connected: false } }
      : value;
  };
  const receipt = createMemo(() => {
    const progress = props.desktop && liveReady() ? live() : undefined;
    const write = progress && props.props?.onDetailsSnapshot;
    return progress && write ? { write, progress } : undefined;
  });
  return (
    <openclaw-chat-details-progress ref={(element) => (host = element)}>
      <Show when={receipt()} keyed>
        {(value) => {
          onSettled(() => value.write({ progress: value.progress }));
          return null;
        }}
      </Show>
      <Show
        when={props.props?.progressCard}
        fallback={
          props.props?.progressCardInitialLoading && (
            <PanelLoadingSkeleton
              variant="document"
              label={t("sessionProgressCard.widgetLoading")}
              compact
            />
          )
        }
      >
        <SessionProgressCard
          card={props.props?.progressCard}
          placement="details"
          desktopDetails={props.desktop}
          onDismiss={props.props?.onDismissProgressCard}
          onClearSaved={
            props.props?.onClearSavedProgressCard &&
            ((card) => {
              const panel = host.closest<HTMLElement>(".chat-details");
              props.props?.onClearSavedProgressCard?.(card);
              queueMicrotask(() => {
                if (
                  document.activeElement === document.body ||
                  host.contains(document.activeElement)
                ) {
                  panel?.focus({ preventScroll: true });
                }
              });
            })
          }
          sessionStatus={presentation()?.sessionStatus}
          startedAt={presentation()?.startedAt}
          endedAt={presentation()?.endedAt}
          hasActiveRun={presentation()?.hasActiveRun}
          runtime={presentation()?.runtime}
          collapseComposerByDefault={props.props?.collapseTaskProgress}
          composerDisclosureContext={{
            presented: props.presented,
            gatewayScope: props.props?.gatewayScope,
            sessionIdentity: props.props?.progressCardIdentity,
            cardLifetime: props.props?.progressCardLifetime,
            manualOnly: true,
          }}
          refreshAction={props.props?.progressCardRefresh}
          reserveRefresh={props.desktop && props.props?.progressCardRefreshReserved}
          menuRef={props.menuRef}
          menuOptions={{
            class: "chat-details-progress__menu",
            disabled: !props.presented,
            items: [
              {
                id: "hide",
                label: t("chat.sessionDetails.hideProgress"),
                icon: props.desktop ? <Icon name="eyeOff" /> : undefined,
              },
              {
                id: "collapse",
                label: t("chat.sessionDetails.collapseDefault"),
                type: "checkbox",
                checked: props.props?.collapseTaskProgress === true,
                icon: props.desktop ? <Icon name="foldVertical" /> : undefined,
              },
              {
                id: "settings",
                label: t("chat.sessionDetails.settings"),
                icon: props.desktop ? <Icon name="settings" /> : undefined,
              },
            ],
            onSelect: (item) => {
              switch (item.id) {
                case "hide":
                  props.onHideProgress?.();
                  props.props?.onHideTaskProgress?.();
                  break;
                case "collapse":
                  props.props?.onCollapseTaskProgressChange?.(!props.props?.collapseTaskProgress);
                  break;
                case "settings":
                  props.props?.onOpenTaskProgressSettings?.();
                  break;
              }
            },
          }}
        />
      </Show>
    </openclaw-chat-details-progress>
  );
}

export type MobileTaskProgressProps = Omit<ProgressDetailsContentProps, "card"> & {
  card: ProgressDetailsContentProps["card"] | null | undefined;
  initialLoading: boolean;
  error?: "access-denied" | "unavailable";
  presented: boolean;
  refreshAction?: SessionProgressCardRefreshAction;
  showTaskProgress: boolean;
  onShowTaskProgressChange: (shown: boolean) => void;
  onClearSavedProgressCard?: (card: ProgressDetailsContentProps["card"]) => void;
};

export function MobileTaskProgressContent(props: MobileTaskProgressProps) {
  return (
    <div class="task-progress-details task-progress-details--mobile">
      <Show
        when={props.card}
        fallback={
          <Show
            when={props.initialLoading || props.error || props.card === undefined}
            fallback={
              <PanelEmptyState
                presentation="mobile"
                icon={<Icon name="listChecks" />}
                heading={t("sessionProgressCard.detailsEmptyTitle")}
                description={t("sessionProgressCard.detailsEmptyDescription")}
              />
            }
          >
            <Show
              when={props.error}
              fallback={
                <PanelLoadingSkeleton
                  variant="document"
                  label={t("sessionProgressCard.widgetLoading")}
                  compact
                />
              }
            >
              <div class="chat-details__muted" role="status">
                {t(
                  props.error === "access-denied"
                    ? "sessionProgressCard.widgetAccessDenied"
                    : "sessionProgressCard.widgetUnavailable",
                )}
              </div>
            </Show>
          </Show>
        }
      >
        {(card) => (
          <>
            <ProgressDetailsRefreshStatus
              card={card()}
              action={props.refreshAction}
              disabled={!props.presented}
            />
            <ProgressDetailsContent {...props} card={card()} />
          </>
        )}
      </Show>
    </div>
  );
}

export function MobileTaskProgressControls(props: MobileTaskProgressProps) {
  const id = createUniqueId();
  const view = createMemo(() =>
    props.card
      ? progressCardPresentation(
          props.card,
          props.sessionStatus,
          props.startedAt,
          props.endedAt,
          props.hasActiveRun ?? true,
          props.runtime,
        )
      : undefined,
  );
  const items = createMemo<MenuEntry[]>(() => [
    {
      id: "show-in-chat",
      label: t("sessionProgressCard.showInChat"),
      type: "checkbox",
      checked: props.showTaskProgress,
      render: (attributes) => (
        <button
          {...attributes}
          type="button"
          class="oc-menu-item oc-menu-item--switch task-progress-details__show-in-chat"
        >
          <span class="oc-menu-item__label">{t("sessionProgressCard.showInChat")}</span>
          <span class="task-progress-details__switch" inert>
            <SwitchIndicator checked={props.showTaskProgress} size="sm" />
          </span>
        </button>
      ),
    },
    ...(props.onClearSavedProgressCard && props.card
      ? [
          {
            kind: "group" as const,
            id: "clear-group",
            class: "task-progress-details__clear-group",
            items: [
              {
                id: "clear",
                label: t("sessionProgressCard.clearSaved"),
                variant: "danger" as const,
                icon: <Icon name="trash" />,
              },
            ],
          },
        ]
      : []),
  ]);
  return (
    <div class="task-progress-details__mobile-controls">
      <Show when={view()?.counts}>
        <output
          class="task-progress-details__position"
          aria-label={t("sessionProgressCard.stepCount", {
            current: String(view()?.currentPosition),
            total: String(view()?.counts?.total),
          })}
        >
          {view()?.currentPosition} / {view()?.counts?.total}
        </output>
      </Show>
      <div class="task-progress-details__mobile-actions">
        <Show when={props.card}>
          {(card) => (
            <ProgressDetailsRefresh
              hideTooltip
              card={card()}
              action={props.refreshAction}
              disabled={!props.presented}
            />
          )}
        </Show>
        <Menu
          id={id}
          lazy="while-open"
          label={t("chat.sessionDetails.progressOptions")}
          placement="top-end"
          trigger={<Icon name="moreHorizontal" />}
          triggerClass="task-progress-details__mobile-options"
          panelClass="task-progress-details__mobile-menu"
          disabled={!props.presented}
          open={props.presented ? undefined : false}
          items={items()}
          onSelect={(item) => {
            if (!props.presented) {
              return;
            }
            if (item.id === "show-in-chat") {
              props.onShowTaskProgressChange(!props.showTaskProgress);
            } else if (item.id === "clear" && props.card) {
              props.onClearSavedProgressCard?.(props.card);
            }
          }}
        />
      </div>
    </div>
  );
}
