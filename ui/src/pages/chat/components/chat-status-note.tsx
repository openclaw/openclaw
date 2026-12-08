import type { AgentActivityItem } from "../../../../../packages/gateway-protocol/src/schema/logs-chat.js";
import { Icon } from "../../../components/solid/icon.tsx";
import { t } from "../../../lib/reactive/i18n.ts";

/** A run status change, such as fast mode turning off, shown as a muted line instead of a tool row. */
export function ChatStatusNote(props: { item: AgentActivityItem }) {
  const label = () =>
    props.item.itemId === "fast-mode-auto:off"
      ? t("chat.toolCards.statusNote.fastModeOff")
      : props.item.itemId === "fast-mode-auto:on"
        ? t("chat.toolCards.statusNote.fastModeOn")
        : props.item.title;
  return (
    <div class="chat-tool-msg-summary chat-tool-row chat-status-note" role="status">
      <span class="chat-tool-msg-summary__icon">
        <Icon name="zap" />
      </span>
      <span class="chat-tool-row__title">{label()}</span>
    </div>
  );
}
