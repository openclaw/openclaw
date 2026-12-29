import type { JSX } from "@solidjs/web";
import { createMemo, For, Show } from "solid-js";
import type { ControlUiSurfaceProps } from "../../../../../src/plugin-sdk/control-ui.js";
import { ErrorDetails } from "../../../components/config-error.tsx";
import { LinkedText } from "../../../components/solid/linked-text.tsx";
import { t } from "../../../lib/reactive/i18n.ts";
import { usePresentedTime } from "../../../lib/solid/presentation.ts";
import { PluginSurface } from "../../../plugins/control-ui-view.solid.tsx";
import { ChatRetryStatus } from "./chat-retry-status.tsx";
import { ChatRunFailureHeading } from "./chat-run-failure-heading.tsx";

const RECOVERY_LABELS = {
  retry: "chat.recovery.tryAgain",
  continue: "common.continue",
  choose_model: "chat.recovery.chooseAnotherModel",
  open_models: "chat.recovery.openModels",
  start_new_session: "chat.recovery.startNewSession",
  refresh: "common.refresh",
  check_status: "chat.checkStatus",
  usage_limit_details: "chat.details",
};

export type ChatRunFailureAction = (
  | { id: keyof typeof RECOVERY_LABELS; title?: never }
  | { id: "schedule_retry"; label: string; title: string }
) & {
  run: () => void;
  disabled?: boolean;
};

function recoveryLabel(action: ChatRunFailureAction) {
  return action.id === "schedule_retry" ? action.label : t(RECOVERY_LABELS[action.id]);
}

export function ChatRunFailureNotice(props: {
  feedback?: ControlUiSurfaceProps["run-failure-feedback"];
  usageDetails?: () => void;
  alert?: boolean;
  title: string;
  description?: string;
  card?: boolean;
  details?: string;
  files?: string;
  detailsAction?: JSX.Element;
  repeatCount?: number;
  actions: readonly ChatRunFailureAction[];
  waiting?: { resetAt: number; time: string; dated: boolean; title: string; cancel: () => void };
  onFocusComposer?: () => void;
}) {
  const readTime = usePresentedTime();
  const actions = createMemo((): readonly ChatRunFailureAction[] => {
    const run = props.usageDetails;
    return run ? [...props.actions, { id: "usage_limit_details", run }] : props.actions;
  });
  const isCard = () => Boolean(props.card || props.description || props.usageDetails);
  const waiting = () => (isCard() ? props.waiting : undefined);
  return (
    <openclaw-chat-run-failure-notice style={{ display: "contents" }}>
      <div
        class={["chat-run-failure", { "chat-run-failure--card": isCard() }]}
        role={props.alert ? "alert" : "status"}
      >
        <div class="chat-run-failure__body">
          <ChatRunFailureHeading
            repeatCount={props.repeatCount}
            waiting={Boolean(waiting())}
            title={props.title}
            waitingTitle={
              <Show when={waiting()}>
                {(wait) => (
                  <Show
                    when={!wait().dated && wait().resetAt - readTime(1_000) <= 60_000}
                    fallback={t("chat.recovery.tryingAt", { time: wait().time })}
                  >
                    <ChatRetryStatus retryAt={wait().resetAt} />
                  </Show>
                )}
              </Show>
            }
          />
          <Show when={props.description}>
            <p class="chat-run-failure__description" dir="auto">
              {props.description}
            </p>
          </Show>
          <ErrorDetails error={props.files} label={props.title} action={props.detailsAction} />
          <Show when={props.details}>
            <p class="chat-run-failure__details" dir="auto">
              <LinkedText text={props.details ?? ""} />
            </p>
          </Show>
          <Show when={isCard() && (waiting() || actions().length > 0)}>
            <div class="chat-run-failure__actions">
              <For
                each={
                  waiting() ? actions().filter((action) => action.id === "choose_model") : actions()
                }
                keyed={(action) => action.id}
              >
                {(current, index) => (
                  <button
                    type="button"
                    disabled={current().disabled}
                    title={current().title}
                    class={[
                      "btn btn--sm chat-run-failure__action",
                      {
                        "chat-run-failure__retry":
                          current().id === "retry" || current().id === "continue",
                        primary: !waiting() && index() === actions().length - 1,
                      },
                    ]}
                    onClick={(event) => {
                      const action = current();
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
                    {recoveryLabel(current())}
                  </button>
                )}
              </For>
              <Show when={waiting()}>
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
