import { Portal, render } from "@solidjs/web";
import { For, Show, createSignal, onSettled } from "solid-js";
import type { CronAddResult } from "../../../../../packages/gateway-protocol/src/schema/cron.types.js";
import type { GatewayBrowserClient } from "../../../api/gateway.ts";
import "../../../components/modal-dialog.tsx";
import { t } from "../../../i18n/index.ts";
import {
  REMINDER_PRESETS,
  buildReminderJobSpec,
  reminderMessageSummary,
  resolveReminderDueAt,
  type ReminderPreset,
} from "../../../lib/chat/message-reminder.ts";
import { showToast } from "../../../lib/toast.ts";

export type MessageReminderDialogOptions = {
  client: GatewayBrowserClient;
  sessionKey: string;
  agentId?: string | null;
  messageText: string;
  onError?: (message: string) => void;
};

type DialogProps = MessageReminderDialogOptions & { onClose: () => void };

const PRESET_LABELS: Record<ReminderPreset, string> = {
  in10m: "chat.reminder.presetIn10Minutes",
  in1h: "chat.reminder.presetIn1Hour",
  tomorrow9: "chat.reminder.presetTomorrow",
};

function formatDue(dueAt: number): string {
  const due = new Date(dueAt);
  if (!Number.isFinite(due.getTime())) {
    return "";
  }
  return due.toLocaleString(undefined, {
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    month: "short",
    day: "numeric",
  });
}

function MessageReminderDialog(config: DialogProps) {
  const [preset, setPreset] = createSignal<ReminderPreset | "custom">("in10m");
  const [dateTimeLocal, setDateTimeLocal] = createSignal("");
  const [note, setNote] = createSignal("");
  const [busy, setBusy] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  let createButton!: HTMLButtonElement;

  const activePreset = (): ReminderPreset | undefined => {
    const value = preset();
    return value === "custom" ? undefined : value;
  };

  const preview = () => {
    const now = new Date();
    const dueAt = resolveReminderDueAt({
      preset: activePreset(),
      dateTimeLocal: preset() === "custom" ? dateTimeLocal() : undefined,
      now,
    });
    return dueAt === null ? "" : formatDue(dueAt);
  };

  const submit = async () => {
    if (busy()) {
      return;
    }
    const now = new Date();
    const dueAt = resolveReminderDueAt({
      preset: activePreset(),
      dateTimeLocal: preset() === "custom" ? dateTimeLocal() : undefined,
      now,
    });
    if (dueAt === null) {
      setError(t("chat.reminder.invalidTime"));
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const spec = buildReminderJobSpec({
        sessionKey: config.sessionKey,
        agentId: config.agentId,
        messageText: config.messageText,
        note: note(),
        dueAt,
      });
      const response = await config.client.request<CronAddResult>("cron.add", spec);
      const jobId = ("job" in response ? response.job : response).id;
      showToast({
        message: t("chat.reminder.created", { when: formatDue(dueAt) }),
        severity: "info",
        actionLabel: t("chat.reminder.openAutomation"),
        actionHref: `/automations?job=${encodeURIComponent(jobId)}`,
      });
      config.onClose();
    } catch {
      setError(t("chat.reminder.createFailed"));
      config.onError?.(t("chat.reminder.createFailed"));
    } finally {
      setBusy(false);
    }
  };

  onSettled(() => {
    createButton.focus();
  });

  return (
    <openclaw-modal-dialog
      prop:initialFocus={() => createButton}
      label={t("chat.reminder.title")}
      description={t("chat.reminder.description")}
      onModal-cancel={() => config.onClose()}
    >
      <div class="exec-approval-card">
        <div class="exec-approval-header">
          <div>
            <div class="exec-approval-title">{t("chat.reminder.title")}</div>
            <div class="exec-approval-sub">{reminderMessageSummary(config.messageText, 160)}</div>
          </div>
        </div>
        <div class="exec-approval-actions" role="group" aria-label={t("chat.reminder.whenLabel")}>
          <For each={REMINDER_PRESETS}>
            {(option) => (
              <button
                class={preset() === option ? "btn primary" : "btn"}
                type="button"
                aria-pressed={preset() === option ? "true" : "false"}
                onClick={() => {
                  setPreset(option);
                  setError(null);
                }}
              >
                {t(PRESET_LABELS[option])}
              </button>
            )}
          </For>
          <button
            class={preset() === "custom" ? "btn primary" : "btn"}
            type="button"
            aria-pressed={preset() === "custom" ? "true" : "false"}
            onClick={() => {
              setPreset("custom");
              setError(null);
            }}
          >
            {t("chat.reminder.presetCustom")}
          </button>
        </div>
        <Show when={preset() === "custom"}>
          <label class="field">
            <span>{t("chat.reminder.customTimeLabel")}</span>
            <input
              class="input"
              type="datetime-local"
              value={dateTimeLocal()}
              onInput={(event) => setDateTimeLocal(event.currentTarget.value)}
            />
          </label>
        </Show>
        <label class="field">
          <span>{t("chat.reminder.noteLabel")}</span>
          <input
            class="input"
            type="text"
            maxlength={200}
            placeholder={t("chat.reminder.notePlaceholder")}
            value={note()}
            onInput={(event) => setNote(event.currentTarget.value)}
          />
        </label>
        <Show when={preview()}>
          <div class="exec-approval-sub">{t("chat.reminder.willRemind", { when: preview() })}</div>
        </Show>
        <Show when={error()}>
          <div class="exec-approval-sub" role="alert">
            {error()}
          </div>
        </Show>
        <openclaw-modal-actions class="exec-approval-actions">
          <button class="btn" type="button" onClick={() => config.onClose()}>
            {t("common.cancel")}
          </button>
          <button
            ref={(element) => {
              createButton = element;
            }}
            class="btn primary"
            type="button"
            disabled={busy()}
            onClick={() => void submit()}
          >
            {busy() ? t("chat.reminder.creating") : t("chat.reminder.create")}
          </button>
        </openclaw-modal-actions>
      </div>
    </openclaw-modal-dialog>
  );
}

/** Imperative mount: the transcript menu opens this without page-level dialog state. */
export function openMessageReminderDialog(options: MessageReminderDialogOptions): () => void {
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
        <MessageReminderDialog {...options} onClose={close} />
      </Portal>
    ),
    host,
  );
  return close;
}
