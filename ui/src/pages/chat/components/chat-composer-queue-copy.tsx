import { Icon } from "../../../components/solid/icon.tsx";
import { t } from "../../../lib/reactive/i18n.ts";

export function ChatQueueCopyAction(props: { onCopy: () => void }) {
  return (
    <button
      type="button"
      class="chat-queue__action"
      aria-label={t("common.copy")}
      onClick={() => props.onCopy()}
    >
      <Icon name="copy" />
    </button>
  );
}
