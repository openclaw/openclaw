import { createMemo, createSignal, Match, onSettled, Show, Switch } from "solid-js";
import type { ControlUiSurfaceProps } from "../../../../../src/plugin-sdk/control-ui.js";
import {
  HARNESS_UPDATE_REQUIRED_CODE,
  type RunFailureCause,
} from "../../../../../src/shared/run-failure-notice.js";
import { formatWebUiIconErrorText } from "../../../components/error-presentation.ts";
import {
  providerDisplayLabel,
  type ProviderPresentation,
} from "../../../components/provider-icon-data.ts";
import { CopyButton } from "../../../components/solid/copy-button.tsx";
import { Icon } from "../../../components/solid/icon.tsx";
import { Popover, type PopoverHandle } from "../../../components/solid/popover.tsx";
import { registerChatSystemNoticeEnglish } from "../../../i18n/locales/en-chat-system-notice.ts";
import { useOptionalApplication } from "../../../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import { createScrollStateRef } from "../../../lib/reactive/scroll-state.ts";
import { readVisibleTime } from "../../../lib/reactive/visible-clock.ts";
import { PluginSurface } from "../../../plugins/control-ui-view.solid.tsx";
import { openModelProviderSettings } from "../../model-providers/navigation.ts";
import { ChatRetryStatus } from "./chat-retry-status.tsx";
import type { ChatThreadProps } from "./chat-thread-interactions.ts";

registerEnglishCatalog(registerChatSystemNoticeEnglish);

let nextPanelId = 0;
// A rejected key or billing problem is fixed under Models, not by another attempt.
const FIX_TITLES = new Map([
  ["auth", "credentialsRejected"],
  ["auth_permanent", "credentialsRejected"],
  ["billing", "billingProblem"],
]);

/** Details open away from the conversation's edges, so they never cover the composer. */
function panelPlacement(line: HTMLElement, panel: HTMLElement): "bottom" | "top" {
  const thread = line.closest(".chat-thread")?.getBoundingClientRect();
  const { top, bottom } = line.getBoundingClientRect();
  const distance = Number.parseFloat(getComputedStyle(panel).marginBlockStart) || 0;
  const below = (thread?.bottom ?? window.innerHeight) - bottom;
  const above = top - (thread?.top ?? 0);
  return below >= panel.offsetHeight + distance || below >= above ? "bottom" : "top";
}

/** One terminal notice, separate from assistant prose and preserved partial output. */
export function ChatRunFailureNotice(props: {
  feedback?: ControlUiSurfaceProps["run-failure-feedback"];
  summary: string;
  summaryAsTitle?: true;
  cause?: RunFailureCause;
  /** The cause provider's presentation from the chat's model catalog. */
  presentation?: Pick<ProviderPresentation, "providerName">;
  repeatCount?: number;
  onRetry?: () => void;
  runId?: string;
  onStartNewSession?: () => void;
  retryTimer?: ChatThreadProps["retryTimer"];
}) {
  const schedule = createMemo(() => {
    const resetAt = props.cause?.rateLimitResetAt;
    if (
      !props.onRetry ||
      !props.runId ||
      !props.retryTimer ||
      resetAt === undefined ||
      props.cause?.failoverReason !== "rate_limit"
    ) {
      return undefined;
    }
    const waiting = props.retryTimer.runId === props.runId;
    return waiting || resetAt > readVisibleTime(1_000)
      ? {
          waiting,
          runId: props.runId,
          resetAt,
          time: new Date(resetAt).toLocaleTimeString(undefined, {
            hour: "numeric",
            minute: "2-digit",
          }),
        }
      : undefined;
  });
  const panelId = `chat-run-failure-${++nextPanelId}`;
  const [line, setLine] = createSignal<HTMLElement>();
  const [open, setOpen] = createSignal(false);
  const [placement, setPlacement] = createSignal<"bottom" | "top">("bottom");
  let panel: PopoverHandle | undefined;
  const fixTitle = () => props.cause && FIX_TITLES.get(props.cause.failoverReason!);
  const app = useOptionalApplication();
  const openModels = () => (app && fixTitle() ? props.cause?.provider : undefined);
  const startNewSession = () =>
    props.cause?.code === HARNESS_UPDATE_REQUIRED_CODE && props.onStartNewSession;
  const detail = createMemo(() => formatWebUiIconErrorText(props.summary).trim());
  const concise = createMemo(() => {
    const firstLine = detail().split(/\r?\n/u)[0] ?? "";
    return firstLine.length <= 240 ? firstLine : undefined;
  });
  const title = () =>
    (props.summaryAsTitle ? concise() : undefined) ||
    t(`chat.recovery.${fixTitle() ?? "failedTitle"}`, {
      provider: providerDisplayLabel(props.cause?.provider ?? "", props.presentation),
    });
  // The well always holds the full error, so a one-line error is not repeated above it.
  const lead = createMemo(() => (concise() === detail() ? undefined : concise()));
  const logRef = createScrollStateRef(
    (log, state) => {
      log.toggleAttribute("data-fade-top", !state.atStart);
      log.toggleAttribute("data-fade-bottom", !state.atEnd);
    },
    { presented: open, content: detail },
  );
  const place = () => {
    const anchor = line();
    if (anchor && panel) {
      setPlacement(panelPlacement(anchor, panel.overlay.surface));
    }
  };
  let stopFollowing: (() => void) | undefined;
  onSettled(() => () => stopFollowing?.());
  return (
    <openclaw-chat-run-failure-notice style={{ display: "contents" }}>
      <div class="chat-run-failure" role="status" data-placement={placement()} ref={setLine}>
        <Popover
          id={panelId}
          class="chat-run-failure__panel"
          label={title()}
          positionAnchor={line()}
          placement={placement()}
          triggerClass="chat-run-failure__toggle"
          triggerAriaLabel={null}
          trigger={
            <>
              <span
                class="chat-run-failure__icon"
                style={{ color: schedule()?.waiting ? "inherit" : undefined }}
                aria-hidden="true"
              >
                <Icon name={schedule()?.waiting ? "clock" : "circleX"} />
              </span>
              <span class="chat-run-failure__title">
                <Show when={schedule()?.waiting} fallback={title()}>
                  <Show
                    when={schedule()!.resetAt - readVisibleTime(1_000) <= 60_000}
                    fallback={t("chat.recovery.tryingAt", { time: schedule()!.time })}
                  >
                    <ChatRetryStatus retryAt={schedule()!.resetAt} />
                  </Show>
                </Show>
              </span>
              <Show when={schedule() && !schedule()!.waiting}>
                <span class="chat-run-failure__repeat">
                  · {t("chat.recovery.limitResetsAt", { time: schedule()!.time })}
                </span>
              </Show>
              <Show when={!schedule() && (props.repeatCount ?? 1) > 1}>
                <span class="chat-run-failure__repeat">
                  · {t("chat.recovery.failedRepeatCount", { count: String(props.repeatCount) })}
                </span>
              </Show>
              <span class="chat-run-failure__chevron" aria-hidden="true">
                <Icon name="chevronRight" />
              </span>
            </>
          }
          ref={(handle) => {
            panel = handle;
          }}
          onOpenChange={(next) => {
            stopFollowing?.();
            stopFollowing = undefined;
            if (next) {
              place();
              const initialAnchor = line();
              const thread = initialAnchor?.closest(".chat-thread");
              if (initialAnchor && thread) {
                // The accepted overlay lifetime owns following its transcript anchor.
                const follow = () => {
                  const { top, bottom } = initialAnchor.getBoundingClientRect();
                  const bounds = thread.getBoundingClientRect();
                  if (bottom <= bounds.top || top >= bounds.bottom) {
                    panel?.hide();
                  } else {
                    place();
                  }
                };
                const stops = [
                  listen(thread, "scroll", follow, { passive: true }),
                  listen(window, "resize", place),
                ];
                stopFollowing = () => stops.forEach((stop) => stop());
              }
            }
            setOpen(next);
          }}
        >
          <Show when={lead()}>
            <p class="chat-run-failure__summary">
              <bdi>{lead()}</bdi>
            </p>
          </Show>
          {/* Logs are technical strings, so they stay left to right in every locale. */}
          <div class="chat-run-failure__well" dir="ltr">
            <pre
              ref={logRef}
              class="chat-run-failure__log"
              tabindex="0"
              aria-label={t("chat.errorDetails")}
            >
              {detail()}
            </pre>
            <span class="chat-run-failure__copy">
              <CopyButton text={props.summary} idleLabel={t("chat.copyError")} bare iconFeedback />
            </span>
          </div>
        </Popover>
        <Switch>
          <Match when={openModels()}>
            {(provider) => (
              <button
                type="button"
                class="btn primary btn--sm chat-run-failure__retry"
                onClick={() => openModelProviderSettings(app, provider())}
              >
                {t("chat.recovery.openModels")}
              </button>
            )}
          </Match>
          <Match when={startNewSession()}>
            <button
              type="button"
              class="btn primary btn--sm chat-run-failure__retry"
              onClick={() => props.onStartNewSession?.()}
            >
              {t("chat.recovery.startNewSession")}
            </button>
          </Match>
          <Match when={props.onRetry && !schedule()?.waiting}>
            <button
              type="button"
              class="btn primary btn--sm chat-run-failure__retry"
              onClick={() => props.onRetry?.()}
            >
              <Icon name="refresh" />
              {t("chat.recovery.tryAgain")}
            </button>
          </Match>
        </Switch>
        <Show when={schedule()}>
          {(scheduled) => (
            <button
              type="button"
              class="btn btn--sm btn--ghost chat-run-failure__retry"
              title={new Date(scheduled().resetAt).toLocaleString()}
              onClick={() => {
                if (scheduled().waiting) {
                  props.retryTimer?.cancel();
                } else if (props.onRetry) {
                  props.retryTimer?.schedule(scheduled().runId, scheduled().resetAt, props.onRetry);
                }
              }}
            >
              <Show when={!scheduled().waiting}>
                <Icon name="clock" />
              </Show>
              {scheduled().waiting
                ? t("common.cancel")
                : t("chat.recovery.tryAt", { time: scheduled().time })}
            </button>
          )}
        </Show>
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
