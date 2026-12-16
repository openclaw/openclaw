import { Show } from "solid-js";
import { AgentRowChip } from "../../components/agent-row-chip.tsx";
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
import { formatSubagentModel, type SubagentFacts } from "./subagent-facts.ts";

registerEnglishCatalog(registerChatSessionEnglish);

function PaneSubagentFacts(props: { facts: SubagentFacts }) {
  const fact = (label: string, value: string | undefined) =>
    t("chat.subagentsPanel.fact", { label, value: value ?? t("chat.subagentsPanel.unknown") });
  const modelFact = () => fact(t("sessionsView.model"), formatSubagentModel(props.facts));
  const thinkingFact = () => fact(t("sessionsView.thinking"), props.facts.thinking);
  return (
    <div
      class="chat-subagents__facts chat-subagent-detail__facts"
      role="group"
      aria-label={t("chat.subagentsPanel.facts")}
    >
      {props.facts.agentId ? (
        <span class="chip chat-subagents__fact">
          <AgentRowChip agentId={props.facts.agentId} />
        </span>
      ) : (
        <span class="chip chat-subagents__fact chat-subagents__fact--unknown">
          {fact(t("chat.subagentsPanel.agent"), undefined)}
        </span>
      )}
      <span
        class={["chip chat-subagents__fact", !props.facts.model && "chat-subagents__fact--unknown"]}
        data-fact="model"
        title={modelFact()}
      >
        {formatSubagentModel(props.facts) ?? modelFact()}
      </span>
      <span
        class={[
          "chip chat-subagents__fact",
          !props.facts.thinking && "chat-subagents__fact--unknown",
        ]}
        data-fact="thinking"
        title={thinkingFact()}
      >
        {thinkingFact()}
      </span>
      {props.facts.badge && (
        <span class="chip chat-subagents__fact" data-fact={props.facts.badge.kind}>
          {t(props.facts.badge.labelKey)}
        </span>
      )}
    </div>
  );
}

export function SubagentReaderHeader(props: {
  sessionKey: string;
  title: string;
  onBack: () => void;
  stop: (Parameters<typeof PaneSubagentStop>[0] & { target: string }) | undefined;
  details: ChatDetailsViewProps | undefined;
  /** Run facts (agent, model, thinking) shown under the detail header. */
  facts?: SubagentFacts;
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
              <Show when={props.facts}>{(facts) => <PaneSubagentFacts facts={facts()} />}</Show>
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
                <Show when={props.facts}>{(facts) => <PaneSubagentFacts facts={facts()} />}</Show>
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
        facts={<Show when={props.facts}>{(facts) => <PaneSubagentFacts facts={facts()} />}</Show>}
        actions={
          <Show when={props.details !== undefined}>
            <ChatDetails {...props.details!} />
          </Show>
        }
      />
    </Show>
  );
}
