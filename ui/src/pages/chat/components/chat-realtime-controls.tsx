import { For, Show } from "solid-js";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import { registerChatSessionEnglish } from "../../../i18n/locales/en-chat-session.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { createLayoutMeasurement } from "../../../lib/reactive/layout-measurement.ts";
import { createParkedProjection } from "../../../lib/reactive/parked-projection.ts";
import { participantPalette } from "../../../lib/reactive/participant-palette.ts";
import { createDocumentVisibility } from "../../../lib/reactive/platform.ts";
import { ChatAvatar, type ChatAvatarProps } from "../chat-avatar-view.tsx";
import type { RealtimeTalkConversationEntry } from "../talk/conversation-state.ts";
import { ChatSpokenResponse, Caption } from "./chat-spoken-response.tsx";

registerEnglishCatalog(registerChatSessionEnglish);

registerEnglishCatalog(registerChatComposerEnglish);

export function RealtimeTalkConversation(props: {
  assistantName: string;
  userName?: string | null;
  avatar?: { assistant: ChatAvatarProps["assistant"]; mediaReadAllowed?: boolean; show: boolean };
  entries: readonly RealtimeTalkConversationEntry[];
  onTurnChange?: () => void;
}) {
  const documentVisible = createDocumentVisibility();
  const entries = createParkedProjection(() => props.entries, documentVisible);
  // Measure speaker changes once, without forcing layout for every token.
  createLayoutMeasurement(
    () => entries().length,
    () => props.onTurnChange?.(),
    { targets: () => [], measureWithoutTarget: true, changeTiming: "sync" },
  );
  return (
    <Show when={entries().length}>
      <div
        class="agent-chat__voice-turns"
        role="log"
        aria-label={t("chat.composer.voiceTranscript")}
      >
        <For each={entries()} keyed={(entry) => entry.id}>
          {(entry) => (
            // Shares the saved message's group and bubble classes so the caption
            // looks the same as the message that replaces it.
            <div
              class={[
                "chat-group",
                entry().role,
                "chat-group--with-footer",
                "agent-chat__voice-turn",
                `agent-chat__voice-turn--${entry().role}`,
              ]}
              style={entry().role === "user" ? (participantPalette.read()?.style(null) ?? "") : ""}
              data-role={entry().role}
            >
              <Show
                when={entry().role === "assistant" && props.avatar?.show}
                fallback={<span class="agent-chat__voice-turn-avatar" aria-hidden="true" />}
              >
                <ChatAvatar
                  elementRef={(element) => element.setAttribute("aria-hidden", "true")}
                  role="assistant"
                  mediaReadAllowed={props.avatar?.mediaReadAllowed}
                  assistant={props.avatar?.assistant}
                />
              </Show>
              <div class="chat-group-messages">
                <span class="sr-only agent-chat__voice-turn-speaker">
                  {entry().role === "user"
                    ? props.userName?.trim() || t("chat.reactions.you")
                    : props.assistantName}
                </span>{" "}
                <Show
                  when={entry().findConsultReply !== undefined}
                  fallback={
                    <div class="chat-bubble chat-bubble--first">
                      <Caption entry={entry()} />
                    </div>
                  }
                >
                  <ChatSpokenResponse>
                    <Caption entry={entry()} />
                  </ChatSpokenResponse>
                </Show>
              </div>
              <div class="chat-group-footer" aria-hidden="true" />
            </div>
          )}
        </For>
      </div>
    </Show>
  );
}
