import type { Element } from "solid-js";
import { Icon } from "../../../components/solid/icon.tsx";
import { registerChatMessageMetadataEnglish } from "../../../i18n/locales/en-chat-message-metadata.ts";
import { useOptionalApplication } from "../../../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { persistedMessageEntryId } from "../chat-thread-item-identity.ts";
import type { visibleMessageContext } from "./chat-message-context.ts";

registerEnglishCatalog(registerChatMessageMetadataEnglish);

export type ContextSnapshot = NonNullable<ReturnType<typeof visibleMessageContext>>["snapshot"];

export function ContextDisclosure(props: {
  message: unknown;
  sessionKey?: string;
  agentId?: string;
  snapshot: ContextSnapshot;
  children: Element;
}) {
  const app = useOptionalApplication();
  function openReference(event: MouseEvent & { currentTarget: HTMLElement }) {
    if (persistedMessageEntryId(props.message)) {
      app?.plugins.openPanelReference?.(event, props.snapshot, props.sessionKey, props.agentId);
    }
  }
  return (
    <details class="chat-context-attachment">
      <summary class="chat-context-attachment__summary" onClick={openReference}>
        <span aria-hidden="true">
          <Icon name="layers" />
        </span>
        {props.snapshot.title || t("chat.messages.attachedContext.label")}
        <span class="chat-context-attachment__chevron" aria-hidden="true">
          <Icon name="chevronRight" />
        </span>
      </summary>
      {props.children}
    </details>
  );
}
