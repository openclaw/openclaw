import { Show, createSignal } from "solid-js";
import { registerChatComposerEnglish } from "../../../i18n/locales/en-chat-composer.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import type { CompactionStatus } from "../tool-stream-contract.ts";

registerEnglishCatalog(registerChatComposerEnglish);

export type ContextCompactProps = {
  onCompact?: () => void | Promise<unknown>;
  compactionStatus?: CompactionStatus | null;
  runActive?: boolean;
  connected: boolean;
  busy?: boolean;
  warning?: boolean;
};

export function ContextCompactButton(props: ContextCompactProps) {
  const [requesting, setRequesting] = createSignal(false);
  const compacting = () =>
    requesting() ||
    props.compactionStatus?.phase === "active" ||
    props.compactionStatus?.phase === "retrying";
  const disabled = () => !props.connected || props.busy || props.runActive || compacting();
  const compact = async () => {
    if (disabled()) {
      return;
    }
    setRequesting(true);
    try {
      await props.onCompact?.();
    } finally {
      setRequesting(false);
    }
  };
  return (
    <Show when={props.onCompact}>
      <button
        type="button"
        class={["chat-context__compact", { "chat-context__compact--high": props.warning }]}
        disabled={disabled()}
        aria-busy={compacting() ? "true" : undefined}
        title={t(
          props.runActive && !compacting()
            ? "chat.composer.contextUsage.compactAfterRun"
            : "chat.composer.contextUsage.compactDescription",
        )}
        onClick={() => void compact()}
      >
        <Show when={compacting()}>
          <span class="btn__spinner" aria-hidden="true" />
        </Show>
        {t(
          compacting()
            ? "chat.composer.contextUsage.compacting"
            : "chat.composer.contextUsage.compact",
        )}
      </button>
    </Show>
  );
}
