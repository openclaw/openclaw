// Imperative Saved-messages reader: a body-mounted modal so the transcript can
// open it from the message menu without threading page-level dialog state.
import { Portal, render } from "@solidjs/web";
import { For, Show, createSignal, onSettled } from "solid-js";
import "../../../components/modal-dialog.tsx";
import type { SessionLinkTarget } from "../../../components/markdown-session-links.ts";
import { t } from "../../../i18n/index.ts";
import { parseAgentSessionKey } from "../../../lib/sessions/session-key.ts";
import {
  loadSavedMessages,
  removeSavedMessage,
  writeSavedMessages,
  type SavedMessage,
  type SavedMessagesClient,
} from "./chat-message-bookmarks.ts";

export type SavedMessagesDialogOptions = {
  client: SavedMessagesClient;
  /** Session the reader is in now; used for the "current session" hint only. */
  currentSessionKey?: string;
  onOpenSession?: (target: SessionLinkTarget) => void;
  onOpenMessage?: (entry: SavedMessage) => boolean;
  onError?: (message: string) => void;
};

function sessionLabel(sessionKey: string): string {
  const parsed = parseAgentSessionKey(sessionKey);
  return parsed ? `${parsed.agentId} / ${parsed.rest}` : sessionKey;
}

function savedAge(savedAt: number): string {
  const minutes = Math.max(0, Math.round((Date.now() - savedAt) / 60_000));
  if (minutes < 1) {
    return t("chat.savedMessages.justNow");
  }
  if (minutes < 60) {
    return t("chat.savedMessages.minutesAgo", { count: String(minutes) });
  }
  const hours = Math.round(minutes / 60);
  if (hours < 24) {
    return t("chat.savedMessages.hoursAgo", { count: String(hours) });
  }
  return t("chat.savedMessages.daysAgo", { count: String(Math.round(hours / 24)) });
}

function SavedMessagesDialog(config: SavedMessagesDialogOptions & { onClose: () => void }) {
  // Mount-time callbacks are plain values here; the modal never re-parents.
  const [list, setList] = createSignal<SavedMessage[]>([]);
  const [loading, setLoading] = createSignal(true);
  const [busy, setBusy] = createSignal(false);
  let closeButton!: HTMLButtonElement;

  onSettled(() => {
    void loadSavedMessages(config.client)
      .then(setList)
      .catch(() => config.onError?.(t("chat.savedMessages.loadFailed")))
      .finally(() => setLoading(false));
  });

  const open = (entry: SavedMessage) => {
    if (config.onOpenMessage?.(entry)) {
      config.onClose();
      return;
    }
    if (!config.onOpenSession) {
      config.onError?.(t("chat.savedMessages.openFailed"));
      return;
    }
    const parsed = parseAgentSessionKey(entry.sessionKey);
    config.onOpenSession(
      parsed
        ? { sessionKey: entry.sessionKey, agentId: parsed.agentId }
        : { sessionKey: entry.sessionKey, agentId: entry.sessionKey.split(":")[1] ?? "main" },
    );
    config.onClose();
  };

  const remove = async (entry: SavedMessage) => {
    if (busy()) {
      return;
    }
    setBusy(true);
    const next = removeSavedMessage(list(), entry.sessionKey, entry.messageId);
    try {
      const result = await writeSavedMessages(config.client, next);
      if (!result.saved) {
        config.onError?.(t("chat.savedMessages.removeFailed"));
        return;
      }
      setList(result.list);
    } catch {
      config.onError?.(t("chat.savedMessages.removeFailed"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <openclaw-modal-dialog
      prop:initialFocus={() => closeButton}
      label={t("chat.savedMessages.title")}
      description={t("chat.savedMessages.description")}
      onModal-cancel={() => config.onClose()}
    >
      <div class="exec-approval-card saved-messages-dialog">
        <div class="exec-approval-header">
          <div>
            <div class="exec-approval-title">{t("chat.savedMessages.title")}</div>
            <div class="exec-approval-sub">{t("chat.savedMessages.description")}</div>
          </div>
        </div>
        <Show when={!loading()} fallback={<p class="exec-approval-sub">{t("common.loading")}</p>}>
          <Show
            when={list().length > 0}
            fallback={<p class="exec-approval-sub">{t("chat.savedMessages.empty")}</p>}
          >
            <ul class="saved-messages-list">
              <For each={list()}>
                {(entry) => (
                  <li class="saved-messages-row">
                    <button
                      class="btn saved-messages-open"
                      type="button"
                      title={t("chat.savedMessages.jump")}
                      onClick={() => open(entry)}
                    >
                      <span class="saved-messages-snippet">
                        {entry.snippet || t("chat.savedMessages.noPreview")}
                      </span>
                      <span class="saved-messages-meta">
                        {sessionLabel(entry.sessionKey)} · {savedAge(entry.savedAt)}
                      </span>
                    </button>
                    <button
                      class="btn saved-messages-remove"
                      type="button"
                      disabled={busy()}
                      aria-label={t("chat.savedMessages.remove")}
                      title={t("chat.savedMessages.remove")}
                      onClick={() => void remove(entry)}
                    >
                      {t("chat.savedMessages.remove")}
                    </button>
                  </li>
                )}
              </For>
            </ul>
          </Show>
        </Show>
        <openclaw-modal-actions class="exec-approval-actions">
          <button
            ref={(element) => {
              closeButton = element;
            }}
            class="btn"
            type="button"
            autofocus
            onClick={() => config.onClose()}
          >
            {t("common.close")}
          </button>
        </openclaw-modal-actions>
      </div>
    </openclaw-modal-dialog>
  );
}

/**
 * Mounts the reader on body and returns its disposer. One reader at a time keeps
 * the modal stack and its focus trap predictable.
 */
export function openSavedMessagesDialog(options: SavedMessagesDialogOptions): () => void {
  const host = document.createElement("div");
  host.className = "saved-messages-host";
  document.body.appendChild(host);
  let dispose = () => {};
  const close = () => {
    dispose();
    host.remove();
  };
  dispose = render(
    () => (
      <Portal mount={host}>
        <SavedMessagesDialog {...options} onClose={close} />
      </Portal>
    ),
    host,
  );
  return close;
}
