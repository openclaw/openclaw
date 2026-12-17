import type { JSX as SolidJSX } from "@solidjs/web";
import { createSignal, onSettled, Show } from "solid-js";
import {
  cancelStaleChunkRecovery,
  isStaleChunkImportError,
  retryStaleChunkReloadWhenReachable,
} from "../../app/stale-chunk-reload.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { ErrorDetails } from "../config-error.tsx";
import { statusIconPaths } from "../icon-data-status.ts";
import { LoadingState } from "./loading-state.tsx";
import { StrokeIcon } from "./stroke-icon.tsx";

export function AgentStartupState() {
  return (
    <section class="agent-startup-state" role="status" aria-live="polite">
      <span class="btn__spinner" aria-hidden="true" />
      <div>{t("agentStartup.title")}</div>
      <div>{t("agentStartup.description")}</div>
    </section>
  );
}

export type LazyElementState =
  | { status: "loading"; element: { label: string } }
  | { status: "error"; element: { label: string }; error: unknown; stale: boolean };

export function LazyElementStateView(props: {
  state: LazyElementState;
  onRetry: () => void;
  onClose: () => void;
}) {
  const error = () => (props.state.status === "error" ? props.state : undefined);
  return (
    <Show when={error()} fallback={<LoadingState />}>
      {(state) => (
        <LazyViewError
          actionLabel={t("common.retry")}
          error={state().error}
          stale={state().stale}
          subtitle={state().element.label}
          onRetry={props.onRetry}
          onClose={props.onClose}
        />
      )}
    </Show>
  );
}

export function LazyElementModal(props: {
  state: LazyElementState | undefined;
  onRetry: () => void;
  onClose: () => void;
}) {
  return (
    <Show when={props.state}>
      {(state) => (
        <openclaw-modal-dialog
          class={state().status === "loading" ? "lazy-element-loading-modal" : undefined}
          label={state().element.label}
          onModal-cancel={() => props.onClose()}
        >
          <Show
            when={state().status === "loading"}
            fallback={
              <LazyElementStateView
                state={state()}
                onRetry={props.onRetry}
                onClose={props.onClose}
              />
            }
          >
            <section class="lazy-element-loading">
              <header class="lazy-element-loading__header">
                <h2>{state().element.label}</h2>
                <button
                  class="oc-icon-button"
                  type="button"
                  aria-label={t("common.close")}
                  onClick={() => props.onClose()}
                >
                  <StrokeIcon aria-hidden="true">
                    <path d={statusIconPaths.x[0]} />
                    <path d={statusIconPaths.x[1]} />
                  </StrokeIcon>
                </button>
              </header>
              <div
                class="lazy-element-loading__status"
                role="status"
                aria-live="polite"
                aria-label={t("common.loading")}
              >
                <span class="btn__spinner" aria-hidden="true" />
                <span>{t("common.loading")}</span>
              </div>
            </section>
          </Show>
        </openclaw-modal-dialog>
      )}
    </Show>
  );
}

export function StaleChunkLazyError(props: {
  error: unknown;
  reset: () => void;
  canReload?: () => boolean;
  captureCanReload?: () => () => boolean;
  cancelOnDispose?: boolean;
  resetOnReloadFailure?: boolean;
  trackRetrying?: boolean;
  isPending?: () => boolean;
  pendingFallback?: SolidJSX.Element;
  subtitle?: string;
  actionLabel?: string;
  inline?: boolean;
  onClose?: (event: Event) => void;
}) {
  let active = true;
  const [retrying, setRetrying] = createSignal(false);
  onSettled(() => {
    active = true;
    const stale = isStaleChunkImportError(props.error);
    return () => {
      active = false;
      if (props.cancelOnDispose && stale) {
        cancelStaleChunkRecovery();
      }
    };
  });
  const canContinue = () => active && (props.canReload?.() ?? true);
  const retry = async () => {
    if (!canContinue()) {
      return;
    }
    const failure = props.error;
    const stale = isStaleChunkImportError(failure);
    if (!props.resetOnReloadFailure) {
      if (!stale) {
        props.reset();
        return;
      }
      const captured = props.captureCanReload?.();
      void retryStaleChunkReloadWhenReachable({
        canReload: () => canContinue() && props.error === failure && (captured ? captured() : true),
      });
      return;
    }
    if (props.trackRetrying) {
      setRetrying(true);
    }
    const captured = props.captureCanReload?.();
    const reloadAllowed = () => canContinue() && (captured ? captured() : true);
    const reloading =
      stale && (await retryStaleChunkReloadWhenReachable({ canReload: reloadAllowed }));
    if (canContinue() && !reloading) {
      if (props.trackRetrying) {
        setRetrying(false);
      }
      props.reset();
    }
  };
  const view = () => (
    <LazyViewError
      error={props.error}
      stale={isStaleChunkImportError(props.error)}
      subtitle={props.subtitle}
      actionLabel={props.actionLabel}
      inline={props.inline}
      onClose={props.onClose}
      onRetry={() => void retry()}
    />
  );
  return (
    <Show
      when={(!props.trackRetrying || !retrying()) && !(props.isPending?.() ?? false)}
      fallback={props.pendingFallback}
    >
      {view()}
    </Show>
  );
}

export function LazyViewError(props: {
  actionLabel?: string;
  error: unknown;
  hideDetail?: boolean;
  onClose?: (event: Event) => void;
  onRetry: (event: Event) => void;
  retryRef?: (element: HTMLButtonElement) => void;
  render?: () => SolidJSX.Element;
  inline?: boolean;
  stale?: boolean;
  subtitle?: string;
}) {
  return (
    <>
      {props.render?.()}
      <PanelErrorState
        title={props.stale ? t("lazyView.staleTitle") : t("lazyView.errorTitle")}
        subtitle={
          props.subtitle ??
          (props.stale ? t("lazyView.staleSubtitle") : t("lazyView.genericSubtitle"))
        }
        actions={
          <>
            {props.onClose ? (
              <button class="btn" type="button" onClick={(event) => props.onClose?.(event)}>
                {t("common.close")}
              </button>
            ) : undefined}
            <button
              ref={props.retryRef}
              class="btn lazy-view-error__action"
              onClick={(event) => props.onRetry(event)}
            >
              {props.actionLabel ?? (props.stale ? t("common.reload") : t("lazyView.retry"))}
            </button>
          </>
        }
        detail={props.hideDetail ? undefined : props.error}
        inline={props.inline ?? Boolean(props.render)}
        stale={props.stale}
      />
    </>
  );
}

export function PanelErrorState(props: {
  actions?: SolidJSX.Element;
  class?: string;
  detail?: unknown;
  inline?: boolean;
  role?: "alert" | "status";
  stale?: boolean;
  subtitle: string;
  title: string;
}) {
  return (
    <div
      class={[
        "lazy-view-error",
        props.class,
        { "lazy-view-error--inline": props.inline, "lazy-view-error--stale": props.stale },
      ]}
      role={props.role ?? "alert"}
    >
      <div class="lazy-view-error__icon" aria-hidden="true">
        <StrokeIcon aria-hidden="true">
          <path d={statusIconPaths[props.stale ? "refresh" : "alertTriangle"].join(" ")} />
        </StrokeIcon>
      </div>
      <div class="lazy-view-error__title">{props.title}</div>
      <div class="lazy-view-error__subtitle">{props.subtitle}</div>
      <ErrorDetails error={props.detail} />
      {props.actions ? (
        <openclaw-modal-actions class="lazy-view-error__actions">
          {props.actions}
        </openclaw-modal-actions>
      ) : undefined}
    </div>
  );
}
