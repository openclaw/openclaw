import { Portal, render } from "@solidjs/web";
import { For, Show, createMemo, createSignal, onSettled } from "solid-js";
import type { GatewayBrowserClient } from "../../../api/gateway.ts";
import type { SessionsListResult } from "../../../api/types.ts";
import "../../../components/modal-dialog.tsx";
import { t } from "../../../i18n/index.ts";
import {
  buildForwardedMessage,
  filterForwardCandidates,
  forwardCandidates,
  forwardableText,
  type ForwardCandidate,
} from "../../../lib/chat/message-forward.ts";
import { showToast } from "../../../lib/toast.ts";

export type MessageForwardDialogOptions = {
  client: GatewayBrowserClient;
  sessionKey: string;
  sessionLabel?: string | null;
  messageId?: string | null;
  messageText: string;
  sentAt: number;
  onError?: (message: string) => void;
};

type DialogProps = MessageForwardDialogOptions & { onClose: () => void };

const FORWARD_LIST_LIMIT = 50;

function MessageForwardDialog(config: DialogProps) {
  const [candidates, setCandidates] = createSignal<ForwardCandidate[]>([]);
  const [query, setQuery] = createSignal("");
  const [selected, setSelected] = createSignal<string | null>(null);
  const [note, setNote] = createSignal("");
  const [loading, setLoading] = createSignal(true);
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  let filterInput!: HTMLInputElement;

  const visible = createMemo(() => filterForwardCandidates(candidates(), query()));

  onSettled(() => {
    void config.client
      .request<SessionsListResult | undefined>("sessions.list", {
        limit: FORWARD_LIST_LIMIT,
        rowMode: "compact",
        excludeSubagents: true,
        excludeCron: true,
        source: "chat-pane",
      })
      .then((result) => {
        setCandidates(forwardCandidates(result?.sessions ?? [], config.sessionKey));
      })
      .catch(() => setError(t("chat.forward.loadFailed")))
      .finally(() => {
        setLoading(false);
        filterInput.focus();
      });
  });

  const submit = async () => {
    const target = selected();
    const text = forwardableText(config.messageText);
    if (busy()) {
      return;
    }
    if (!target) {
      setError(t("chat.forward.pickSession"));
      return;
    }
    if (!text) {
      setError(t("chat.forward.emptyMessage"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await config.client.request("sessions.send", {
        key: target,
        message: buildForwardedMessage({
          source: {
            sessionKey: config.sessionKey,
            sessionLabel: config.sessionLabel,
            messageId: config.messageId,
            messageText: text,
            sentAt: config.sentAt,
          },
          note: note(),
        }),
      });
      showToast({ message: t("chat.forward.sent"), severity: "info" });
      config.onClose();
    } catch {
      setError(t("chat.forward.sendFailed"));
      config.onError?.(t("chat.forward.sendFailed"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <openclaw-modal-dialog
      prop:initialFocus={() => filterInput}
      label={t("chat.forward.title")}
      description={t("chat.forward.description")}
      onModal-cancel={() => config.onClose()}
    >
      <div class="exec-approval-card">
        <div class="exec-approval-header">
          <div>
            <div class="exec-approval-title">{t("chat.forward.title")}</div>
            <div class="exec-approval-sub">{t("chat.forward.description")}</div>
          </div>
        </div>
        <label class="field">
          <span>{t("chat.forward.filterLabel")}</span>
          <input
            ref={(element) => {
              filterInput = element;
            }}
            class="input"
            type="search"
            placeholder={t("chat.forward.filterPlaceholder")}
            value={query()}
            onInput={(event) => setQuery(event.currentTarget.value)}
          />
        </label>
        <Show when={loading()}>
          <div class="exec-approval-sub">{t("common.loading")}</div>
        </Show>
        <Show when={!loading() && visible().length === 0}>
          <div class="exec-approval-sub">{t("chat.forward.noSessions")}</div>
        </Show>
        <Show when={visible().length > 0}>
          <div class="field" role="listbox" aria-label={t("chat.forward.filterLabel")}>
            <For each={visible()}>
              {(candidate) => (
                <button
                  class={selected() === candidate.key ? "btn primary" : "btn"}
                  type="button"
                  role="option"
                  aria-selected={selected() === candidate.key ? "true" : "false"}
                  onClick={() => {
                    setSelected(candidate.key);
                    setError(null);
                  }}
                >
                  {candidate.label}
                </button>
              )}
            </For>
          </div>
        </Show>
        <label class="field">
          <span>{t("chat.forward.noteLabel")}</span>
          <input
            class="input"
            type="text"
            maxlength={200}
            placeholder={t("chat.forward.notePlaceholder")}
            value={note()}
            onInput={(event) => setNote(event.currentTarget.value)}
          />
        </label>
        <Show when={error()}>
          <div class="exec-approval-sub" role="alert">
            {error()}
          </div>
        </Show>
        <openclaw-modal-actions class="exec-approval-actions">
          <button class="btn" type="button" onClick={() => config.onClose()}>
            {t("common.cancel")}
          </button>
          <button class="btn primary" type="button" disabled={busy()} onClick={() => void submit()}>
            {busy() ? t("chat.forward.sending") : t("chat.forward.send")}
          </button>
        </openclaw-modal-actions>
      </div>
    </openclaw-modal-dialog>
  );
}

/** Imperative mount, matching the message context menu that opens it. */
export function openMessageForwardDialog(options: MessageForwardDialogOptions): () => void {
  const host = document.createElement("div");
  document.body.appendChild(host);
  let dispose = () => {};
  const close = () => {
    dispose();
    host.remove();
  };
  dispose = render(
    () => (
      <Portal mount={host}>
        <MessageForwardDialog {...options} onClose={close} />
      </Portal>
    ),
    host,
  );
  return close;
}
