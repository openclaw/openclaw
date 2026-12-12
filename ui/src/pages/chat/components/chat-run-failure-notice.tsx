import { For, Show } from "solid-js";
import type { ControlUiSurfaceProps } from "../../../../../src/plugin-sdk/control-ui.js";
import { Icon } from "../../../components/solid/icon.tsx";
import { t } from "../../../lib/reactive/i18n.ts";
import { PluginSurface } from "../../../plugins/control-ui-view.solid.tsx";

const RECOVERY_LABELS = {
  retry: "chat.recovery.tryAgain",
  continue: "common.continue",
  choose_model: "chat.recovery.chooseAnotherModel",
  open_models: "chat.recovery.openModels",
  start_new_session: "chat.recovery.startNewSession",
  refresh: "common.refresh",
};

export type ChatRunFailureAction = {
  id: keyof typeof RECOVERY_LABELS;
  run: () => void;
  href?: string;
};

export function ChatRunFailureNotice(props: {
  feedback?: ControlUiSurfaceProps["run-failure-feedback"];
  title: string;
  description?: string;
  actions: readonly ChatRunFailureAction[];
  onFocusComposer?: () => void;
}) {
  return (
    <openclaw-chat-run-failure-notice style={{ display: "contents" }}>
      <div
        class={["chat-run-failure", { "chat-run-failure--card": Boolean(props.description) }]}
        role="status"
      >
        <div class="chat-run-failure__body">
          <div class="chat-run-failure__heading">
            <Icon name="circleX" class="chat-run-failure__icon" />
            <bdi class="chat-run-failure__title">{props.title}</bdi>
          </div>
          <Show when={props.description}>
            <p class="chat-run-failure__description" dir="auto">
              {props.description}
            </p>
          </Show>
          <Show when={props.description && props.actions.length > 0}>
            <div class="chat-run-failure__actions">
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
                          (action.id === "retry" || action.id === "continue") &&
                          event.currentTarget.ownerDocument.activeElement === event.currentTarget
                        ) {
                          props.onFocusComposer?.();
                        }
                        action.run();
                      }}
                    >
                      {t(RECOVERY_LABELS[action.id])}
                    </button>
                  )
                }
              </For>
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
