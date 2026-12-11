import { asPositiveFiniteNumber } from "@openclaw/normalization-core/number-coercion";
import { createMemo, createSignal, createUniqueId, onSettled, Show } from "solid-js";
import { HARNESS_UPDATE_REQUIRED_CODE } from "../../../../../src/shared/run-failure-notice.js";
import { formatWebUiIconErrorText } from "../../../components/error-presentation.ts";
import { providerDisplayLabel } from "../../../components/provider-icon-data.ts";
import { CopyButton } from "../../../components/solid/copy-button.tsx";
import { Icon } from "../../../components/solid/icon.tsx";
import { Popover, type PopoverHandle } from "../../../components/solid/popover.tsx";
import { createCompactMsFormatter } from "../../../lib/format.ts";
import { useOptionalApplication } from "../../../lib/reactive/context.ts";
import { getLocale, t } from "../../../lib/reactive/i18n.ts";
import { listen } from "../../../lib/reactive/listener.ts";
import { createScrollStateRef } from "../../../lib/reactive/scroll-state.ts";
import { PluginSurface } from "../../../plugins/control-ui-view.solid.tsx";
import { openModelProviderSettings } from "../../model-providers/navigation.ts";
import { chatFailureState } from "../chat-failure-state.ts";
import type { ChatNoticeProps } from "./chat-divider.tsx";

const formatFailureTime = createCompactMsFormatter({ dateStyle: "short", timeStyle: "short" });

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
export function ChatRunFailureNotice(props: ChatNoticeProps) {
  const failure = () => props.item.runError!;
  const timestamp = () => asPositiveFiniteNumber(props.item.timestamp);
  const feedbackProps = () => {
    const recovery = props.recovery;
    const agentId = recovery?.currentAgentId ?? recovery?.fullMessageAgentId;
    return recovery?.sessionKey && agentId
      ? {
          sessionKey: recovery.sessionKey,
          agentId,
          runId: failure().runId,
          repeatCount: props.item.repeatCount ?? 1,
        }
      : undefined;
  };
  const panelId = createUniqueId();
  const [line, setLine] = createSignal<HTMLElement>();
  const [open, setOpen] = createSignal(false);
  const [placement, setPlacement] = createSignal<"bottom" | "top">("bottom");
  let panel: PopoverHandle | undefined;
  const fixTitle = () => FIX_TITLES.get(failure().cause?.failoverReason ?? "");
  const app = useOptionalApplication();
  const failureState = () => chatFailureState(failure().runId, props.recovery);
  const action = createMemo(() => {
    const { runId: initialRunId, summary: initialSummary, cause } = failure();
    const recovery = props.recovery;
    if (!recovery || failureState() !== "current") {
      return undefined;
    }
    const provider = cause?.provider;
    if (app && fixTitle() && provider) {
      return { kind: "openModels", run: () => openModelProviderSettings(app, provider) };
    }
    if (cause?.code === HARNESS_UPDATE_REQUIRED_CODE && recovery.onStartNewSession) {
      return {
        kind: "startNewSession",
        run: () => recovery.onStartNewSession?.(initialRunId, initialSummary),
      };
    }
    return (
      recovery.onRetryRun && { kind: "tryAgain", run: () => recovery.onRetryRun?.(initialRunId) }
    );
  });
  const detail = createMemo(() => formatWebUiIconErrorText(failure().summary).trim());
  const concise = createMemo(() => {
    const firstLine = detail().split(/\r?\n/u)[0] ?? "";
    return firstLine.length <= 240 ? firstLine : undefined;
  });
  const title = () => {
    const provider = failure().cause?.provider;
    return (
      (failure().summaryAsTitle && concise()) ||
      t(`chat.recovery.${fixTitle() ?? "failedTitle"}`, {
        provider: providerDisplayLabel(
          provider ?? "",
          props.modelCatalog?.find((model) => model.provider === provider),
        ),
      })
    );
  };
  const metadata = () => {
    const { repeatCount } = props.item;
    const savedTime = timestamp();
    getLocale();
    return (
      ((repeatCount ?? 1) > 1
        ? ` · ${t("chat.recovery.failedRepeatCount", { count: String(repeatCount) })}`
        : "") +
      (failureState() === "previous" ? ` · ${t("common.previous")}` : "") +
      (savedTime ? ` · ${formatFailureTime(savedTime)}` : "")
    );
  };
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
    <div
      data-chat-row-key={props.item.key}
      data-ts={timestamp()}
      data-run-failure={failure().runId}
    >
      <openclaw-chat-run-failure-notice
        class="chat-run-failure"
        role="status"
        data-placement={placement()}
        ref={setLine}
      >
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
              <Icon name="circleX" class="chat-run-failure__icon" />
              <span class="chat-run-failure__title">{title()}</span>
              <Show when={metadata()}>
                {(text) => <span class="chat-run-failure__repeat">{text()}</span>}
              </Show>
              <Icon name="chevronRight" class="chat-run-failure__chevron" />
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
          <Show when={concise() !== detail() && concise()}>
            {(lead) => (
              <p class="chat-run-failure__summary">
                <bdi>{lead()}</bdi>
              </p>
            )}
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
              <CopyButton
                text={failure().summary}
                idleLabel={t("chat.copyError")}
                bare
                iconFeedback
              />
            </span>
          </div>
        </Popover>
        <Show when={action()}>
          {(current) => (
            <button
              type="button"
              class="btn primary btn--sm chat-run-failure__retry"
              onClick={() => current().run()}
            >
              <Show when={current().kind === "tryAgain"}>
                <Icon name="refresh" />
              </Show>
              {t(`chat.recovery.${current().kind}`)}
            </button>
          )}
        </Show>
        <Show when={feedbackProps()}>
          {(feedback) => (
            <PluginSurface
              surface="run-failure-feedback"
              props={feedback()}
              renderDefault={() => null}
            />
          )}
        </Show>
      </openclaw-chat-run-failure-notice>
    </div>
  );
}
