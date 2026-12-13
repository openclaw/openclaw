import { For, Show } from "solid-js";
import type { ControlUiSurfaceProps } from "../../../../../src/plugin-sdk/control-ui.js";
import { Icon } from "../../../components/solid/icon.tsx";
import { registerChatSystemNoticeEnglish } from "../../../i18n/locales/en-chat-system-notice.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { readVisibleTime } from "../../../lib/reactive/visible-clock.ts";
import { PluginSurface } from "../../../plugins/control-ui-view.solid.tsx";
import { ChatRetryStatus } from "./chat-retry-status.tsx";

registerEnglishCatalog(registerChatSystemNoticeEnglish);

const RECOVERY_LABELS = {
  retry: "chat.recovery.tryAgain",
  continue: "common.continue",
  choose_model: "chat.recovery.chooseAnotherModel",
  open_models: "chat.recovery.openModels",
  start_new_session: "chat.recovery.startNewSession",
  refresh: "common.refresh",
};

export type ChatRunFailureAction = (
  | { id: keyof typeof RECOVERY_LABELS }
  | { id: "schedule_retry"; label: string; title: string }
) & {
  run: () => void;
  href?: string;
};

export function ChatRunFailureNotice(props: {
  feedback?: ControlUiSurfaceProps["run-failure-feedback"];
  title: string;
  description?: string;
  repeatCount?: number;
  actions: readonly ChatRunFailureAction[];
  waiting?: { resetAt: number; time: string; title: string; cancel: () => void };
  onFocusComposer?: () => void;
}) {
  const waiting = () => (props.description ? props.waiting : undefined);
  return (
    <openclaw-chat-run-failure-notice style={{ display: "contents" }}>
      <div
        class={["chat-run-failure", { "chat-run-failure--card": Boolean(props.description) }]}
        role="status"
      >
        <div class="chat-run-failure__body">
          <div class="chat-run-failure__heading">
            <Icon name={waiting() ? "clock" : "circleX"} class="chat-run-failure__icon" />
            <bdi class="chat-run-failure__title">
              <Show when={waiting()} fallback={props.title}>
                {(wait) => (
                  <Show
                    when={wait().resetAt - readVisibleTime(1_000) <= 60_000}
                    fallback={t("chat.recovery.tryingAt", { time: wait().time })}
                  >
                    <ChatRetryStatus retryAt={wait().resetAt} />
                  </Show>
                )}
              </Show>
            </bdi>
            <Show when={(props.repeatCount ?? 1) > 1}>
              <span class="chat-run-failure__repeat">
                · {t("chat.recovery.failedRepeatCount", { count: String(props.repeatCount) })}
              </span>
            </Show>
          </div>
          <Show when={props.description}>
            <p class="chat-run-failure__description" dir="auto">
              {props.description}
            </p>
          </Show>
          <Show when={props.description && (waiting() || props.actions.length > 0)}>
            <div class="chat-run-failure__actions">
              <Show
                when={!waiting()}
                fallback={
                  <button
                    type="button"
                    class="btn btn--sm chat-run-failure__action"
                    title={waiting()?.title}
                    onClick={(event) => {
                      if (event.currentTarget.ownerDocument.activeElement === event.currentTarget) {
                        props.onFocusComposer?.();
                      }
                      waiting()?.cancel();
                    }}
                  >
                    {t("common.cancel")}
                  </button>
                }
              >
                <For each={props.actions}>
                  {(action, index) =>
                    action.id === "open_models" ? (
                      <a
                        class={[
                          "btn btn--sm chat-run-failure__action",
                          {
                            primary: index() === props.actions.length - 1,
                          },
                        ]}
                        href={action.href}
                        onClick={(event) => {
                          event.preventDefault();
                          action.run();
                        }}
                      >
                        {t(RECOVERY_LABELS.open_models)}
                      </a>
                    ) : (
                      <button
                        type="button"
                        title={action.id === "schedule_retry" ? action.title : undefined}
                        class={[
                          "btn btn--sm chat-run-failure__action",
                          {
                            "chat-run-failure__retry":
                              action.id === "retry" || action.id === "continue",
                            primary: index() === props.actions.length - 1,
                          },
                        ]}
                        onClick={(event) => {
                          if (
                            (action.id === "retry" ||
                              action.id === "continue" ||
                              action.id === "schedule_retry") &&
                            event.currentTarget.ownerDocument.activeElement === event.currentTarget
                          ) {
                            props.onFocusComposer?.();
                          }
                          action.run();
                        }}
                      >
                        {action.id === "schedule_retry"
                          ? action.label
                          : t(RECOVERY_LABELS[action.id])}
                      </button>
                    )
                  }
                </For>
              </Show>
            </div>
          </Show>
        </div>
        <Show when={props.feedback}>
          {(feedback) => (
            <PluginSurface
              surface="run-failure-feedback"
              props={feedback()}
              renderDefault={() => null}
            />
          )}
        </Show>
      </div>
    </openclaw-chat-run-failure-notice>
  );
}
