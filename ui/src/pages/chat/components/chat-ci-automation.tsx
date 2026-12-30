import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { For, Show, type Element } from "solid-js";
import type { CronJob } from "../../../api/types.ts";
import { Checkbox } from "../../../components/solid/checkbox.tsx";
import { Icon } from "../../../components/solid/icon.tsx";
import type { MenuControls } from "../../../components/solid/menu.tsx";
import { ShimmerLight } from "../../../components/solid/shimmer-light.tsx";
import { Switch } from "../../../components/solid/switch.tsx";
import { registerChatCiEnglish } from "../../../i18n/locales/en-chat-ci.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import type {
  CiAutomationOption,
  CiAutomationOptions,
} from "../../../lib/session-pr-automation-spec.ts";
import type { CiAutomationJobs } from "../../../lib/session-pr-automation.ts";

registerEnglishCatalog(registerChatCiEnglish);

export type ChatCiAutomationProps = {
  options: CiAutomationOptions;
  pending: Partial<CiAutomationOptions>;
  jobs?: CiAutomationJobs;
  schedulerEnabled?: boolean;
  loading: boolean;
  reading?: boolean;
  saving: boolean;
  error: string | null;
  errorContent?: Element;
  disabled?: boolean;
  disabledReason?: string;
  retryDisabled?: boolean;
  menuPresentation?: boolean;
  controls?: MenuControls;
  onChange: (option: CiAutomationOption, enabled: boolean) => void;
  onRetry: () => void;
};
const OPTIONS = [
  ["autoFix", "chat.pullRequests.automationAutoFix"],
  ["autoMerge", "chat.pullRequests.automationAutoMerge"],
  ["autoArchive", "chat.pullRequests.automationAutoArchive"],
] as const;
const MENU_OPTIONS = {
  autoFix: { icon: "wrench", descriptionKey: "chat.pullRequests.automationAutoFixDescription" },
  autoMerge: {
    icon: "gitMerge",
    descriptionKey: "chat.pullRequests.automationAutoMergeDescription",
  },
  autoArchive: {
    icon: "archive",
    descriptionKey: "chat.pullRequests.automationAutoArchiveDescription",
  },
} as const;

function JobError(props: { job?: CronJob; option: CiAutomationOption }) {
  const blocker = () => {
    const state = props.job?.state.triggerState;
    return props.option === "autoFix" && isRecord(state) && typeof state.blocked === "string"
      ? state.blocked
      : undefined;
  };
  return (
    <Show when={props.job?.state.autoDisabled || props.job?.state.lastError || blocker()}>
      <div class="chat-ci__automation-job-error" role="status">
        <Show when={props.job?.state.autoDisabled}>
          {(disabled) => (
            <div>
              {t(
                disabled().reason === "schedule-errors"
                  ? "chat.pullRequests.automationScheduleDisabled"
                  : "chat.pullRequests.automationFailureDisabled",
                { count: String(disabled().consecutiveErrors) },
              )}
            </div>
          )}
        </Show>
        <Show when={props.job?.state.lastError}>
          {(error) => <div>{t("chat.pullRequests.automationLastError", { error: error() })}</div>}
        </Show>
        <Show when={blocker()}>{(message) => <div>{message()}</div>}</Show>
      </div>
    </Show>
  );
}

export function ChatCiAutomationView(props: ChatCiAutomationProps) {
  return (
    <div class="chat-ci__automation">
      <fieldset
        class="chat-ci__automation-options"
        aria-label={t("chat.pullRequests.automationLabel")}
        aria-busy={props.reading ? "true" : undefined}
        disabled={props.disabled}
      >
        <For each={OPTIONS}>
          {(entry) => (
            <Show when={{ ref: props.controls?.ref() }} keyed>
              {(binding) => (
                <div class="chat-ci__automation-row">
                  <Show
                    when={props.menuPresentation}
                    fallback={
                      <label class="chat-ci__automation-option">
                        <Checkbox
                          ref={(element) => binding.ref?.(element)}
                          name={entry[0]}
                          checked={props.options[entry[0]]}
                          disabled={props.pending[entry[0]] !== undefined}
                          onChange={(event) =>
                            props.onChange(entry[0], event.currentTarget.checked)
                          }
                        />
                        <span
                          class={["chat-ci__automation-label", { "text-shimmer": props.reading }]}
                        >
                          {t(entry[1])}
                          <ShimmerLight active={props.reading} text={t(entry[1])} />
                        </span>
                      </label>
                    }
                  >
                    <label class="chat-ci__automation-option chat-ci__automation-option--menu">
                      <Icon name={MENU_OPTIONS[entry[0]].icon} />
                      <span
                        class={["chat-ci__automation-label", { "text-shimmer": props.reading }]}
                      >
                        {t(
                          entry[0] === "autoArchive"
                            ? "chat.pullRequests.automationAutoArchiveSession"
                            : entry[1],
                        )}
                        <span class="chat-ci__automation-description">
                          {t(MENU_OPTIONS[entry[0]].descriptionKey)}
                        </span>
                        <ShimmerLight active={props.reading}>
                          {t(
                            entry[0] === "autoArchive"
                              ? "chat.pullRequests.automationAutoArchiveSession"
                              : entry[1],
                          )}
                          <span class="chat-ci__automation-description">
                            {t(MENU_OPTIONS[entry[0]].descriptionKey)}
                          </span>
                        </ShimmerLight>
                      </span>
                      <Switch
                        inputRef={binding.ref}
                        ariaLabel={t(
                          entry[0] === "autoArchive"
                            ? "chat.pullRequests.automationAutoArchiveSession"
                            : entry[1],
                        )}
                        checked={props.options[entry[0]]}
                        disabled={props.disabled}
                        saving={props.pending[entry[0]] !== undefined}
                        onChange={(enabled) => props.onChange(entry[0], enabled)}
                      />
                    </label>
                  </Show>
                  <JobError job={props.jobs?.[entry[0]]} option={entry[0]} />
                </div>
              )}
            </Show>
          )}
        </For>
      </fieldset>
      <Show when={props.schedulerEnabled === false}>
        <p class="chat-ci__automation-warning" role="status">
          {t("chat.pullRequests.automationSchedulerDisabled")}
        </p>
      </Show>
      <Show when={props.reading}>
        <span class="sr-only" role="status">
          {t("common.loading")}
        </span>
      </Show>
      <Show when={props.disabledReason}>
        {(reason) => (
          <div class="chat-ci__automation-status" role="status">
            {reason()}
          </div>
        )}
      </Show>
      <Show when={props.error}>
        {(error) => <ChatCiAutomationError {...props} error={error()} />}
      </Show>
      {props.errorContent}
    </div>
  );
}

export function ChatCiAutomationError(
  props: Pick<
    ChatCiAutomationProps,
    "loading" | "saving" | "retryDisabled" | "onRetry" | "controls"
  > & {
    error: string;
  },
) {
  return (
    <Show when={{ ref: props.controls?.ref() }} keyed>
      {(binding) => (
        <div class="chat-ci__automation-error">
          <span role="alert">{props.error}</span>
          <button
            ref={binding.ref}
            class="chat-ci__automation-retry"
            type="button"
            disabled={props.loading || props.saving || props.retryDisabled}
            onClick={() => props.onRetry()}
          >
            {t("chat.pullRequests.automationRetry")}
          </button>
        </div>
      )}
    </Show>
  );
}
