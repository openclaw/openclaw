import type { JSX } from "@solidjs/web";
import { Icon } from "../../../components/solid/icon.tsx";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import { registerChatMessageMetadataEnglish } from "../../../i18n/locales/en-chat-message-metadata.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import type { RealtimeTalkConversationEntry } from "../talk/conversation-state.ts";

registerEnglishCatalog(registerChatMessageMetadataEnglish);
registerEnglishCatalog(registerChatComposerEnglish);

export function ChatSpokenResponseLabel() {
  return (
    <div class="chat-spoken-response__label">
      <Icon name="audioLines" />
      {t("chat.messages.spokenResponse")}
    </div>
  );
}

export function ChatSpokenResponse(props: { children: JSX.Element }) {
  return (
    <div class="chat-spoken-response">
      <ChatSpokenResponseLabel />
      {props.children}
    </div>
  );
}

export function Caption(props: { entry: RealtimeTalkConversationEntry }) {
  return (
    <span class="agent-chat__voice-turn-text">
      {props.entry.text.trim()}
      {props.entry.isStreaming ? (
        <span
          class="agent-chat__voice-turn-stream"
          aria-label={t("chat.composer.stillListening")}
        />
      ) : undefined}
    </span>
  );
}
