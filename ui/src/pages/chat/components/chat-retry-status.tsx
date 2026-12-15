import { createMemo, useContext } from "solid-js";
import { t } from "../../../lib/reactive/i18n.ts";
import { readVisibleTime } from "../../../lib/reactive/visible-clock.ts";
import { ContentPresentation } from "../../../lib/solid/presentation.ts";

export function ChatRetryStatus(props: { retryAt: number | null }) {
  const presented = useContext(ContentPresentation);
  const remaining = createMemo(() => {
    const now = Date.now();
    const deadline = props.retryAt ?? 0;
    if (deadline > now && presented()) {
      readVisibleTime(1_000);
    }
    return Math.max(0, Math.ceil((deadline - now) / 1_000));
  });
  return (
    <openclaw-chat-retry-status style={{ display: "contents" }}>
      {remaining() > 0
        ? t("chat.recovery.retryingIn", { seconds: String(remaining()) })
        : t("chat.recovery.retrying")}
    </openclaw-chat-retry-status>
  );
}
