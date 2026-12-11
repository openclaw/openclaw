import { createMemo, For, Show } from "solid-js";
import type { ControlUiSurfaceProps } from "../../../../../src/plugin-sdk/control-ui.js";
import {
  HARNESS_UPDATE_REQUIRED_CODE,
  type RunFailureCause,
  type RunFailurePresentation,
  type RunFailureRecovery,
} from "../../../../../src/shared/run-failure-notice.js";
import { formatWebUiIconErrorText } from "../../../components/error-presentation.ts";
import {
  providerDisplayLabel,
  type ProviderPresentation,
} from "../../../components/provider-icon-data.ts";
import { Icon } from "../../../components/solid/icon.tsx";
import { t } from "../../../lib/reactive/i18n.ts";
import { PluginSurface } from "../../../plugins/control-ui-view.solid.tsx";
import type { ModelProviderSettingsLink } from "../../model-providers/settings-link.ts";

const RECOVERY_LABELS = {
  retry: "chat.recovery.tryAgain",
  continue: "common.continue",
  choose_model: "chat.recovery.chooseAnotherModel",
  open_models: "chat.recovery.openModels",
  start_new_session: "chat.recovery.startNewSession",
  refresh: "common.refresh",
};

type AvailableRecovery = keyof typeof RECOVERY_LABELS;

/** One terminal notice, separate from assistant prose and preserved partial output. */
export function ChatRunFailureNotice(props: {
  feedback?: ControlUiSurfaceProps["run-failure-feedback"];
  historical?: boolean;
  curatedTitle?: string;
  cause?: RunFailureCause;
  presentation?: RunFailurePresentation;
  /** The cause provider's label for old notices that didn't carry a title. */
  providerPresentation?: Pick<ProviderPresentation, "providerName">;
  onRetry?: () => void;
  onContinue?: () => void;
  onChooseModel?: () => void;
  onStartNewSession?: () => void;
  modelsLink?: ModelProviderSettingsLink;
  onRefresh?: () => void;
}) {
  const updateRequired = () => props.cause?.code === HARNESS_UPDATE_REQUIRED_CODE;
  const handler = (action: AvailableRecovery) =>
    ({
      retry: props.onRetry,
      continue: props.onContinue,
      open_models: props.modelsLink?.open,
      start_new_session: props.onStartNewSession,
      refresh: props.onRefresh,
      choose_model: props.onChooseModel,
    })[action];
  const recoveries = createMemo(() => {
    const requested: readonly RunFailureRecovery[] = props.presentation
      ? (props.presentation.recoveries ?? [])
      : updateRequired()
        ? ["start_new_session"]
        : ["retry"];
    const actions: AvailableRecovery[] = [];
    const chatAction = requested.find(
      (action) => action !== "open_models" && action !== "choose_model" && Boolean(handler(action)),
    );
    if (props.onChooseModel) {
      actions.push("choose_model");
    }
    if (props.onContinue) {
      actions.push("continue");
    }
    if (chatAction) {
      actions.push(chatAction);
    }
    if (requested.includes("open_models") && handler("open_models")) {
      actions.push("open_models");
    }
    return actions;
  });
  const description = () => props.presentation?.description;
  const card = () => !props.historical && Boolean(description() || recoveries().length);
  const title = () => {
    if (props.presentation) {
      return props.presentation.title;
    }
    // Only the receipt owner's explicit title may come from legacy summary text.
    if (!props.presentation && props.curatedTitle) {
      const firstLine = formatWebUiIconErrorText(props.curatedTitle).trim().split(/\r?\n/u, 1)[0];
      if (firstLine && firstLine.length <= 240) {
        return firstLine;
      }
    }
    return t("chat.recovery.failedTitle", {
      provider: providerDisplayLabel(props.cause?.provider ?? "", props.providerPresentation),
    });
  };
  return (
    <openclaw-chat-run-failure-notice style={{ display: "contents" }}>
      <div class={["chat-run-failure", { "chat-run-failure--card": card() }]} role="status">
        <div class="chat-run-failure__body">
          <div class="chat-run-failure__heading">
            <Icon name="circleX" class="chat-run-failure__icon" />
            <bdi class="chat-run-failure__title">{title()}</bdi>
          </div>
          <Show when={description()}>
            <p class="chat-run-failure__description" dir="auto">
              {description()}
            </p>
          </Show>
          <Show when={recoveries().length > 0}>
            <div class="chat-run-failure__actions">
              <For each={recoveries()}>
                {(action, index) =>
                  action === "open_models" ? (
                    <a
                      class={[
                        "btn btn--sm chat-run-failure__action",
                        {
                          primary: index() === recoveries().length - 1,
                        },
                      ]}
                      href={props.modelsLink?.href}
                      onClick={(event) => {
                        event.preventDefault();
                        props.modelsLink?.open();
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
                          "chat-run-failure__retry": action === "retry" || action === "continue",
                          primary: index() === recoveries().length - 1,
                        },
                      ]}
                      onClick={() => handler(action)?.()}
                    >
                      {t(RECOVERY_LABELS[action])}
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
