import { Show, createSignal } from "solid-js";
import { registerChatComposerContextEnglish } from "../../../i18n/locales/en-chat-composer-context.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import type { CompactionStatus } from "../tool-stream-contract.ts";

registerEnglishCatalog(registerChatComposerContextEnglish);

export type ContextCompactProps = {
  onCompact?: () => void | Promise<unknown>;
  compactionStatus?: CompactionStatus | null;
  runActive?: boolean;
  connected: boolean;
  busy?: boolean;
  warning?: boolean;
};

export function createContextCompactRequest(onCompact: () => ContextCompactProps["onCompact"]) {
  const [requesting, setRequesting] = createSignal(false);
  return {
    available: () => Boolean(onCompact()),
    requesting,
    async run() {
      setRequesting(true);
      try {
        await onCompact()?.();
      } finally {
        setRequesting(false);
      }
    },
  };
}

export function ContextCompactButton(
  props: Omit<ContextCompactProps, "onCompact"> & {
    request: ReturnType<typeof createContextCompactRequest>;
  },
) {
  const compacting = () =>
    props.request.requesting() ||
    props.compactionStatus?.phase === "active" ||
    props.compactionStatus?.phase === "retrying";
  const disabled = () => !props.connected || props.busy || props.runActive || compacting();
  return (
    <Show when={props.request.available()}>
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
        onClick={() => {
          if (!disabled()) {
            void props.request.run();
          }
        }}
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
