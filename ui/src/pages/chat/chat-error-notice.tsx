import type { JSX } from "@solidjs/web";
import { createMemo, Show } from "solid-js";
import { ErrorDetails } from "../../components/config-error.tsx";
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
  const displayError = createMemo(() =>
    props.detail === undefined
      ? (props.displayError ?? formatWebUiIconErrorText(props.error))
      : formatUiErrorDetails(props.detail),
  );
  const toast = createMemo(() => {
    const summary = props.detail === undefined ? displayError() : props.error;
    const message = props.summary ?? (summary.trim().split(/\r?\n/u)[0]?.trim() || props.error);
    return { message, severity: "error" as const };
  });
  const detail = createMemo(() => {
    const diagnostic = displayError().trim();
    return diagnostic && diagnostic !== toast().message.trim()
      ? (props.detail ?? displayError())
      : undefined;
  });
  const details = (
    <ErrorDetails
      error={detail()}
      action={
        <CopyButton
          text={formatUiErrorDetails(props.detail ?? props.error)}
          idleLabel={t("chat.copyError")}
          bare
          iconFeedback
        />
      }
      label={t("chat.errorDetails")}
    />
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
      bodyContent={detail() !== undefined && details}
    />
  );
}
