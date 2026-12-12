import { registerChatSessionEnglish } from "../../../i18n/locales/en-chat-session.ts";
// In-flow "earlier history" boundary rendered above the virtualized transcript.
import { elementRef } from "../../../lib/reactive/element-ref.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";

registerEnglishCatalog(registerChatSessionEnglish);

export type ChatHistoryBoundaryProps = {
  hasMore: boolean;
  loading: boolean;
  connected?: boolean;
  error?: string | null;
  onShowEarlier: () => void;
  onSearchEarlier?: () => Promise<boolean>;
};

// Keep the original scroll margin: a taller retiring header can require a
// negative scroll offset when a short final page arrives at the top edge.
export const CHAT_HISTORY_BOUNDARY_HEIGHT_PX = 44;

export function ChatHistoryBoundary(
  props: ChatHistoryBoundaryProps & { bindAction?: (button: HTMLButtonElement) => () => void },
) {
  const blocked = () => props.loading || props.connected === false;
  const label = () =>
    props.error && !blocked() ? t("chat.thread.retryEarlier") : t("chat.thread.showEarlier");
  return (
    <div
      class={[
        "chat-history-boundary",
        {
          "chat-history-boundary--loading": props.loading,
          "chat-history-boundary--error": Boolean(props.error) && !blocked(),
        },
      ]}
    >
      <span class="chat-history-boundary__line" aria-hidden="true" />
      <button
        class="chat-history-boundary__action"
        type="button"
        ref={[elementRef(props.bindAction)]}
        aria-disabled={blocked() ? "true" : undefined}
        aria-busy={props.loading ? "true" : "false"}
        aria-label={label()}
        onClick={() => {
          if (!blocked()) {
            props.onShowEarlier();
          }
        }}
      >
        <span role="status">{label()}</span>
        <span
          class="chat-history-boundary__status"
          role={props.error && !blocked() ? "alert" : undefined}
          title={props.error ?? undefined}
        >
          {props.error && !blocked()
            ? t("chat.thread.earlierUnavailable")
            : t("chat.thread.earlierHint")}
        </span>
      </button>
      <span
        class="chat-history-boundary__line chat-history-boundary__line--trailing"
        aria-hidden="true"
      />
    </div>
  );
}
