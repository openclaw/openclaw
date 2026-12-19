import { For, Show, createMemo, createSignal } from "solid-js";
import { Icon } from "../../../components/solid/icon.tsx";
import { registerChatToolLabelsEnglish } from "../../../i18n/locales/en-chat-tool-labels.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import type { ChatProps } from "../chat-view-frame.ts";
import { createBackgroundProcessRows } from "./chat-processes-presentation.ts";
import "../../../styles/carapace-control-ui.css";

registerEnglishCatalog(registerChatToolLabelsEnglish);

const taskStatus = {
  running: "chat.toolCards.taskRunning",
  queued: "chat.toolCards.taskQueued",
  approval: "chat.toolCards.taskApproval",
  killed: "chat.toolCards.taskStopped",
  interrupted: "chat.toolCards.taskInterrupted",
  done: "chat.toolCards.taskDone",
  failed: "chat.toolCards.taskFailed",
  timeout: "chat.toolCards.taskTimedOut",
  unknown: "chat.toolCards.taskUnknown",
} as const;

export function ChatBackgroundTasks(input: { props: ChatProps; presented: boolean }) {
  const processes = createBackgroundProcessRows(
    () => input.props,
    () => input.presented,
  );
  const [expandedFor, setExpandedFor] = createSignal<string>();
  const tasks = createMemo(() => {
    const requests = input.props.backgroundWorkflows ?? [];
    const rows = requests.flatMap((task, index) =>
      task.runId
        ? [
            {
              key: task.sessionId,
              request:
                task.request || t("chat.toolCards.backgroundTask", { number: String(index + 1) }),
              command: false,
              status: task.status,
              open: () =>
                input.props.onOpenSessionLink?.({
                  sessionKey: task.sessionKey,
                  agentId: task.agentId,
                }),
              stop: task.stop,
            },
          ]
        : [],
    );
    for (const command of processes()) {
      rows.push({
        key: command.instanceId,
        request: command.request,
        command: true,
        status: command.status,
        open: command.open,
        stop: command.stop,
      });
    }
    return rows.toSorted(
      (a, b) => Number(b.status === "approval") - Number(a.status === "approval"),
    );
  });
  const expanded = () => expandedFor() === input.props.sessionKey;
  return (
    <Show when={tasks().length}>
      <section class="chat-background-tasks" aria-label={t("chat.toolCards.backgroundTasks")}>
        <For each={expanded() ? tasks() : tasks().slice(0, 2)} keyed={(item) => item.key}>
          {(task) => {
            const name = () => task().request;
            const action = () =>
              t(
                task().status === "approval"
                  ? "chat.toolCards.taskReview"
                  : task().command
                    ? "chat.toolCards.taskOutput"
                    : "chat.toolCards.taskProgress",
              );
            return (
              <div class="chat-background-task" data-status={task().status}>
                <span
                  class={[
                    "oc-status",
                    {
                      "oc-status-info": task().status === "running" || task().status === "queued",
                      "oc-status-success": task().status === "done",
                      "oc-status-warning": task().status === "approval",
                      "oc-status-error": task().status === "failed" || task().status === "timeout",
                    },
                  ]}
                  role="status"
                >
                  <span class="oc-status-indicator" aria-hidden="true" />
                  <span class="oc-status-label">{t(taskStatus[task().status ?? "unknown"])}</span>
                </span>
                <button
                  type="button"
                  class="btn btn--ghost chat-background-task__open"
                  aria-label={`${action()} · ${name()}`}
                  title={name()}
                  onClick={() => task().open()}
                >
                  <span class="chat-background-task__request">{name()}</span>
                  <span class="chat-background-task__action">{action()}</span>
                  <Icon name="chevronRight" />
                </button>
                <Show when={task().stop}>
                  {(stop) => (
                    <button
                      type="button"
                      class="btn btn--xs btn--ghost"
                      aria-label={t("chat.toolCards.stopTask", { task: name() })}
                      onClick={() => void stop()()}
                    >
                      <Icon name="stop" />
                      {t("chat.runControls.stop")}
                    </button>
                  )}
                </Show>
              </div>
            );
          }}
        </For>
        <Show when={tasks().length > 2}>
          <button
            class="btn btn--ghost btn--sm"
            type="button"
            aria-expanded={expanded() ? "true" : "false"}
            onClick={() => setExpandedFor(expanded() ? undefined : input.props.sessionKey)}
          >
            {expanded()
              ? t("chat.toolCards.taskLess")
              : t("chat.toolCards.taskMore", { count: String(tasks().length - 2) })}
          </button>
        </Show>
      </section>
    </Show>
  );
}
