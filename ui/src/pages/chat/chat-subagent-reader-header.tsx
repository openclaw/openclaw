import { Show } from "solid-js";
import { Icon } from "../../components/solid/icon.tsx";
import { registerChatSessionEnglish } from "../../i18n/locales/en-chat-session.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { PaneSubagentStop } from "./chat-pane-header-view.tsx";
import { ChatDetails, type ChatDetailsViewProps } from "./components/chat-details.tsx";
import { SubagentDesktopAvatar } from "./components/chat-subagent-avatar.tsx";
import {
  ChatSubagentMobileHeader,
  SubagentReaderTitle,
  type ChatSubagentMobileStop,
} from "./components/chat-subagent-mobile-header.tsx";

registerEnglishCatalog(registerChatSessionEnglish);

export function SubagentReaderHeader(props: {
  sessionKey: string;
  title: string;
  onBack: () => void;
  stop: (Parameters<typeof PaneSubagentStop>[0] & { target: string }) | undefined;
  details: ChatDetailsViewProps | undefined;
  /** Supplied by the chrome owner for desktop, including embedded child panes. */
  desktop?: { sessionKey: string };
  /** Explicit native presentation, including child panes without a mobile host. */
  mobile?: boolean;
}) {
  const mobileStop = (): ChatSubagentMobileStop | undefined => {
    const stop = props.stop;
    return stop
      ? {
          target: stop.target,
          label: t("chat.runControls.stop"),
          accessibleLabel: t("chat.subagentsPanel.stop", { name: props.title }),
          disabled: false,
          pending: false,
          confirmation: {
            title: t("chat.subagentsPanel.stopConfirmTitle"),
            message: t("chat.subagentsPanel.stopConfirmMessage"),
            confirmLabel: t("chat.subagentsPanel.stopConfirmAction"),
            cancelLabel: t("common.cancel"),
          },
          // The native callback captures and revalidates its session/run and access.
          onConfirm: stop.onAbort,
        }
      : undefined;
  };
  return (
    <Show
      when={props.mobile === true}
      fallback={
        <Show
          when={props.desktop}
          fallback={
            <header class="chat-subagent-detail__header">
              <button
                class="chat-subagent-detail__back"
                type="button"
                onClick={() => props.onBack()}
              >
                <Icon name="arrowLeft" />
                {t("chat.subagentsPanel.back")}
              </button>
              <div class="chat-subagent-detail__heading">
                <strong class="chat-subagent-detail__title">{props.title}</strong>
                <Show when={props.stop}>{(stop) => <PaneSubagentStop {...stop()} />}</Show>
                <Show when={props.details !== undefined}>
                  <ChatDetails {...props.details!} />
                </Show>
              </div>
            </header>
          }
        >
          {(desktop) => {
            return (
              <header
                class="subagents-desktop__child-rail session-panel-rail"
                data-presentation="desktop"
              >
                <span class="session-panel-rail__group">
                  <button
                    class="subagents-desktop__back session-panel-rail__button"
                    type="button"
                    aria-label={t("chat.subagentsPanel.back")}
                    onClick={() => props.onBack()}
                  >
                    <Icon name="chevronLeft" />
                  </button>
                </span>
                <SubagentDesktopAvatar sessionKey={desktop().sessionKey} />
                <SubagentReaderTitle title={props.title} />
                <Show when={props.stop}>
                  {(stop) => (
                    <span class="session-panel-rail__group">
                      <button
                        class="subagents-desktop__stop session-panel-rail__button session-panel-rail__button--labelled"
                        type="button"
                        aria-label={t("chat.runControls.stopGenerating")}
                        onClick={() => stop().onAbort()}
                      >
                        <Icon name="stop" />
                        <span>{t("chat.runControls.stop")}</span>
                      </button>
                    </span>
                  )}
                </Show>
                <Show when={props.details !== undefined}>
                  <ChatDetails {...props.details!} />
                </Show>
              </header>
            );
          }}
        </Show>
      }
    >
      <ChatSubagentMobileHeader
        sessionKey={props.sessionKey}
        title={props.title}
        backLabel={t("chat.subagentsPanel.back")}
        onBack={() => props.onBack()}
        stop={mobileStop()}
        actions={
          <Show when={props.details !== undefined}>
            <ChatDetails {...props.details!} />
          </Show>
        }
      />
    </Show>
  );
}
