import type { JSX } from "@solidjs/web";
import { createMemo, Show } from "solid-js";
import { formatWebUiIconErrorText } from "../../components/error-presentation.ts";
import { CopyButton } from "../../components/solid/copy-button.tsx";
import { formatUiErrorDetails } from "../../lib/format-error.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { ToastNotice } from "../../lib/toast-notice.tsx";

export function ChatErrorNotice(props: {
  class?: string;
  error: string;
  detail?: unknown;
  action?: JSX.Element;
  displayError?: string;
  summary?: string;
  onDismiss?: () => void;
}) {
  const displayError = () =>
    props.detail === undefined
      ? (props.displayError ?? formatWebUiIconErrorText(props.error))
      : formatUiErrorDetails(props.detail);
  const toast = createMemo(
    () => {
      const summary = props.detail === undefined ? displayError() : props.error;
      const message = props.summary ?? (summary.trim().split(/\r?\n/u)[0]?.trim() || props.error);
      const diagnostic = displayError().trim();
      return {
        message,
        detail:
          diagnostic && diagnostic !== message.trim()
            ? (props.detail ?? displayError())
            : undefined,
        severity: "error" as const,
      };
    },
    {
      equals: (previous, next) =>
        previous.message === next.message && previous.detail === next.detail,
    },
  );
  const actions = (
    <Show when={props.action}>
      {(action) => <div class="stack chat-error__actions">{action()}</div>}
    </Show>
  );
  return (
    <ToastNotice
      class={props.class ? `chat-error ${props.class}` : "chat-error"}
      toast={toast()}
      action={actions}
      onDismiss={props.onDismiss}
      dismissLabel={t("chat.actions.dismissError")}
      detailAction={
        <CopyButton
          text={formatUiErrorDetails(props.detail ?? props.error)}
          idleLabel={t("chat.copyError")}
          bare
          iconFeedback
        />
      }
      detailLabel={t("chat.errorDetails")}
    />
  );
}
