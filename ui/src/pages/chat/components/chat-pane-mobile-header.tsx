import { Show, type Element } from "solid-js";
import { Icon } from "../../../components/solid/icon.tsx";
import {
  MobileHeaderNotice,
  type MobileHeaderNoticeContent,
} from "../../../components/solid/mobile-header-notice.tsx";
import { MobileNavToggle } from "../../../components/solid/mobile-nav-toggle.tsx";
import { useScrollState } from "../../../components/solid/scroll-state.ts";
import { SessionTitlePlaceholder } from "../../../components/solid/session-title-placeholder.tsx";
import "../../../components/tooltip.ts";
import { registerChatSessionEnglish } from "../../../i18n/locales/en-chat-session.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import "./chat-pane-mobile-header.css";

registerEnglishCatalog(registerChatSessionEnglish);

export function ChatPaneMobileHeader(props: {
  title: string;
  titlePending: boolean;
  incognito: boolean;
  navDrawerOpen: boolean;
  compactActions?: boolean;
  /** Native menu trigger; the owner omits it while disconnected/reconnecting. */
  actions?: Element;
  /** A draft has no session controls; its own take their place in the capsule. */
  draftControls?: Element;
  /** One owner-selected notice: Gateway status takes priority over device offline. */
  notice?: MobileHeaderNoticeContent;
}) {
  const titleOverflow = useScrollState(true, false);
  return (
    <div
      class={["agent-chat__header--mobile", { "mobile-header--incognito": props.incognito }]}
      role="group"
      aria-label={props.title}
      tabindex={-1}
    >
      <MobileNavToggle class="mobile-header__navigation" open={props.navDrawerOpen} />
      <Show when={props.incognito}>
        <openclaw-tooltip
          prop:content={t("sessionsView.incognitoDescriptionTooltip")}
          placement="bottom"
          prop:openOnClick={true}
        >
          <button
            type="button"
            class="mobile-header__control mobile-header__incognito"
            aria-label={t("sessionsView.incognitoLabel")}
          >
            <Icon name="incognito" />
          </button>
        </openclaw-tooltip>
      </Show>
      <div class="mobile-header__identity mobile-header__identity--title-only">
        <div class="mobile-header__title-row">
          <button
            type="button"
            class="mobile-header__title"
            aria-label={`${props.title} — ${t("chat.details")}`}
            disabled
          >
            <span class="mobile-header__title-text" ref={titleOverflow}>
              <Show when={!props.titlePending} fallback={<SessionTitlePlaceholder />}>
                {props.title}
              </Show>
            </span>
          </button>
        </div>
      </div>
      <div class="mobile-header__capsule">
        <Show when={props.draftControls}>{(controls) => controls()}</Show>
        <MobileHeaderPanelControls compactActions={props.compactActions} panelsOpen={false} />
        <Show when={props.actions}>
          {(actions) => <div class="mobile-header__actions">{actions()}</div>}
        </Show>
      </div>
      <Show when={props.notice}>{(notice) => <MobileHeaderNotice notice={notice()} />}</Show>
    </div>
  );
}

export function MobileHeaderPanelControls(props: {
  compactActions?: boolean;
  onOpenDashboard?: (source: HTMLElement) => void;
  onOpenPanels?: (source: HTMLElement) => void;
  panelsOpen: boolean;
}) {
  return (
    <>
      <Show when={props.onOpenDashboard}>
        <button
          type="button"
          class="mobile-header__control mobile-header__dashboard"
          hidden={props.compactActions}
          style={{ display: props.compactActions ? "none" : undefined }}
          aria-label={t("pluginUi.dashboardTitle")}
          onClick={(event) => props.onOpenDashboard?.(event.currentTarget)}
        >
          <Icon name="layoutDashboard" />
        </button>
      </Show>
      <button
        type="button"
        class="mobile-header__control"
        hidden={props.compactActions}
        style={{ display: props.compactActions ? "none" : undefined }}
        aria-label={t("chat.sessionHeader.panels")}
        aria-expanded={props.panelsOpen ? "true" : "false"}
        disabled={!props.onOpenPanels}
        onClick={(event) => props.onOpenPanels?.(event.currentTarget)}
      >
        <span class="mobile-header__glyph" aria-hidden="true">
          <Icon name="sessionPanels" />
        </span>
      </button>
    </>
  );
}
