import { For, Show } from "solid-js";
import type { ControlUiSurfaceProps } from "../../../../../src/plugin-sdk/control-ui.js";
import {
  CLAUDE_CODE_HOST_LOGIN_PRESENTATION,
  CLAUDE_CODE_UNKNOWN_LOGIN_PRESENTATION,
} from "../../../../../src/shared/provider-run-failure-presentation.js";
import { ErrorDetails } from "../../../components/config-error.tsx";
import { buildExternalLinkRel, EXTERNAL_LINK_TARGET } from "../../../lib/external-link.ts";
import { t } from "../../../lib/reactive/i18n.ts";
import { readVisibleTime } from "../../../lib/reactive/visible-clock.ts";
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
};

export type ChatRunFailureAction = (
  | { id: keyof typeof RECOVERY_LABELS; title?: never }
  | { id: "schedule_retry"; label: string; title: string }
) & {
  run: () => void;
};

function recoveryLabel(action: ChatRunFailureAction) {
  return action.id === "schedule_retry" ? action.label : t(RECOVERY_LABELS[action.id]);
}

export function ChatRunFailureNotice(props: {
  feedback?: ControlUiSurfaceProps["run-failure-feedback"];
  title: string;
  description?: string;
  details?: string;
  files?: string;
  repeatCount?: number;
  actions: readonly ChatRunFailureAction[];
  waiting?: { resetAt: number; time: string; title: string; cancel: () => void };
  onFocusComposer?: () => void;
}) {
  const isClaudeLogin = () =>
    props.description === CLAUDE_CODE_HOST_LOGIN_PRESENTATION.description ||
    props.description === CLAUDE_CODE_UNKNOWN_LOGIN_PRESENTATION.description;
  const waiting = () => (props.description ? props.waiting : undefined);
  return (
    <openclaw-chat-run-failure-notice style={{ display: "contents" }}>
      <div
        class={["chat-run-failure", { "chat-run-failure--card": Boolean(props.description) }]}
        role="status"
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
                    when={wait().resetAt - readVisibleTime(1_000) <= 60_000}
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
              {/* Keep plain-text receipts readable. Only this known guide can become a link. */}
              <For
                each={(props.description ?? "").split(
                  isClaudeLogin()
                    ? /(claude auth login|Claude configuration)/u
                    : /(`[^`\n]+`|\bclaude auth login\b)/u,
                )}
              >
                {(part, index) => (
                  <Show when={index() % 2 === 1} fallback={part}>
                    <Show
                      when={part === "Claude configuration"}
                      fallback={
                        <span class="chat-text">
                          <code dir="ltr">{part.startsWith("`") ? part.slice(1, -1) : part}</code>
                        </span>
                      }
                    >
                      <a
                        href="https://docs.openclaw.ai/gateway/cli-backends#separate-claude-configuration"
                        target={EXTERNAL_LINK_TARGET}
                        rel={buildExternalLinkRel()}
                      >
                        {part}
                      </a>
                    </Show>
                  </Show>
                )}
              </For>
            </p>
          </Show>
          <ErrorDetails error={props.files} label={props.title} />
          <Show when={props.details}>
            <p class="chat-run-failure__details" dir="auto">
              {props.details}
            </p>
          </Show>
          <Show when={props.description && (waiting() || props.actions.length > 0)}>
            <div class="chat-run-failure__actions">
              <For
                each={
                  waiting()
                    ? props.actions.filter((action) => action.id === "choose_model")
                    : props.actions
                }
                keyed={(action) => action.id}
              >
                {(current, index) => (
                  <button
                    type="button"
                    title={current().title}
                    class={[
                      "btn btn--sm chat-run-failure__action",
                      {
                        "chat-run-failure__retry":
                          current().id === "retry" || current().id === "continue",
                        primary: !waiting() && index() === props.actions.length - 1,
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
