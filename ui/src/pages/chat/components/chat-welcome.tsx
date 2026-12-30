import type { JSX } from "@solidjs/web";
import { For, Show } from "solid-js";
import type { AgentsListResult } from "../../../api/types.ts";
import { createBackgroundLayoutRef } from "../../../components/session-background-layout-context.tsx";
import { AgentIdentityAvatar } from "../../../components/solid/identity-avatar.tsx";
import { registerChatWelcomeEnglish } from "../../../i18n/locales/en-chat-welcome.ts";
import { formatRelativeTimestamp } from "../../../lib/format.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import type { UiSessionDefaultsHost } from "../../../lib/sessions/session-key.ts";
import {
  resolveAssistantDisplayAvatar,
  resolveWelcomeSuggestionKeys,
  type WelcomeRecentSession,
  type WelcomeSuggestionAuth,
} from "./chat-welcome.ts";
import "../../../components/openclaw-mascot.css";

registerChatWelcomeEnglish();

export type ChatWelcomeIdentityProps = {
  currentAgentId?: string;
  agents?: AgentsListResult["agents"];
  assistantName: string;
  assistantAvatar: string | null;
  assistantAvatarUrl?: string | null;
  assistantAvatarSource?: string | null;
  sessionHost?: UiSessionDefaultsHost | null;
  operatorAuth?: WelcomeSuggestionAuth;
  modelSetupRequired?: boolean;
  onModelSetup?: () => void;
  onDraftChange: (next: string) => void;
  onSend: () => void;
  onOpenSession?: (sessionKey: string) => void;
};

export type ChatWelcomeProps = {
  assistantNameControl?: JSX.Element;
  assistantNameRef?: (name: HTMLDivElement) => void;
  assistantAvatarControl?: JSX.Element;
  hint?: JSX.Element;
  composer?: JSX.Element;
  hideSecondaryContent?: boolean;
  fadeSecondaryContent?: boolean;
} & ChatWelcomeIdentityProps &
  Pick<AgentsListResult["agents"][number], "description" | "recommendedPrompts">;

export function ChatWelcome(
  props: ChatWelcomeProps & {
    preparedRecents?: readonly WelcomeRecentSession[];
    recentsPending?: boolean;
  },
) {
  const welcomeRef = createBackgroundLayoutRef("welcome");
  return (
    <Show
      when={!props.modelSetupRequired}
      fallback={
        <div ref={welcomeRef} class="agent-chat__welcome agent-chat__welcome--setup" role="alert">
          <div class="agent-chat__welcome-clawd" aria-hidden="true">
            <openclaw-mascot
              ref={() => void import("../../../components/openclaw-mascot.tsx")}
              mood="idle"
              prop:size={112}
            />
          </div>
          <h2>{t("modelSetup.required.title")}</h2>
          <p class="agent-chat__hint">{t("modelSetup.required.body")}</p>
          <Show when={props.onModelSetup}>
            <button class="btn primary" type="button" onClick={() => props.onModelSetup?.()}>
              {t("modelSetup.required.action")}
            </button>
          </Show>
        </div>
      }
    >
      <div ref={welcomeRef} class="agent-chat__welcome" style="--agent-color: var(--accent)">
        <div class="agent-chat__welcome-identity">
          <Show
            when={props.assistantAvatarControl}
            fallback={
              <span
                class="agent-chat__welcome-avatar"
                role="img"
                aria-label={props.assistantName || t("chat.messages.agentName")}
              >
                <AgentIdentityAvatar agent={resolveAssistantDisplayAvatar(props)} />
              </span>
            }
          >
            {props.assistantAvatarControl}
          </Show>
          <div class="agent-chat__welcome-identity-copy">
            <h2 class={props.assistantNameControl ? "sr-only" : undefined}>
              {props.assistantName || t("chat.messages.agentName")}
            </h2>
            <Show when={props.assistantNameControl}>
              <div
                ref={(element) => props.assistantNameRef?.(element)}
                class="agent-chat__welcome-name"
              >
                {props.assistantNameControl}
              </div>
            </Show>
            <Show when={props.description}>
              {(description) => <p class="agent-chat__description muted">{description()}</p>}
            </Show>
            <Show when={props.hint}>
              <p class="agent-chat__hint">{props.hint}</p>
            </Show>
          </div>
        </div>
        {props.composer}
        <Show when={!props.hideSecondaryContent}>
          <div
            class={[
              "agent-chat__welcome-secondary",
              {
                "agent-chat__welcome-secondary--hidden": props.fadeSecondaryContent,
              },
            ]}
            aria-hidden={props.fadeSecondaryContent ? "true" : "false"}
            inert={props.fadeSecondaryContent}
          >
            <div class="agent-chat__welcome-secondary-inner">
              <Show
                when={props.preparedRecents?.length}
                fallback={
                  <Show when={!props.recentsPending}>
                    <div class="agent-chat__suggestions">
                      <For
                        each={
                          props.recommendedPrompts?.length
                            ? props.recommendedPrompts
                            : resolveWelcomeSuggestionKeys(props.operatorAuth).map((key) => t(key))
                        }
                      >
                        {(prompt) => (
                          <button
                            type="button"
                            class="agent-chat__suggestion"
                            onClick={() => {
                              props.onDraftChange(prompt);
                              props.onSend();
                            }}
                          >
                            {prompt}
                          </button>
                        )}
                      </For>
                    </div>
                  </Show>
                }
              >
                <div class="agent-chat__recents">
                  <div class="agent-chat__recents-title">{t("chat.welcome.recentSessions")}</div>
                  <For
                    each={props.preparedRecents}
                    keyed={(row) => JSON.stringify([row.key, row.sessionId])}
                  >
                    {(row) => (
                      <button
                        type="button"
                        class={["agent-chat__recent", { "is-unread": row().unread }]}
                        onClick={() => props.onOpenSession?.(row().key)}
                      >
                        <Show when={row().unread}>
                          <span
                            class="agent-chat__recent-unread"
                            role="img"
                            aria-label={t("sessionsView.unread")}
                          />
                        </Show>
                        <span class="agent-chat__recent-copy">
                          <span class="agent-chat__recent-name">{row().name}</span>
                          <Show when={row().subtitle}>
                            {(subtitle) => <span class="agent-chat__recent-sub">{subtitle()}</span>}
                          </Show>
                        </span>
                        <span class="agent-chat__recent-time">
                          {formatRelativeTimestamp(row().updatedAt, { fallback: "" })}
                        </span>
                      </button>
                    )}
                  </For>
                </div>
              </Show>
            </div>
          </div>
        </Show>
      </div>
    </Show>
  );
}
