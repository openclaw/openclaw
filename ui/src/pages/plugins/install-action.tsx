import type { JSX as SolidJSX } from "@solidjs/web";
import { createMemo, createSignal, onSettled, For } from "solid-js";
import { Icon } from "../../components/solid/icon.tsx";
import { Popover, type PopoverHandle } from "../../components/solid/popover.tsx";
import { registerPluginManagementEnglish } from "../../i18n/locales/en-plugin-management.ts";
import { formatUnit } from "../../lib/format.ts";
import { t, registerEnglishCatalog } from "../../lib/reactive/i18n.ts";
import { readVisibleTime } from "../../lib/reactive/visible-clock.ts";
import { generateUUID } from "../../lib/uuid.ts";
import "./install-action.css";
import type { PluginInstallProgress } from "./install-progress.ts";

registerEnglishCatalog(registerPluginManagementEnglish);

export type PluginInstallActionHandle = {
  readonly open: boolean;
  dismiss(): void;
};

export type PluginInstallActionProps = {
  registerInstallAction?: (action: PluginInstallActionHandle) => () => void;
  onButtonRef?: (button: HTMLButtonElement) => void;
  progress?: PluginInstallProgress;
  busy?: boolean;
  disabled?: boolean;
  title?: string;
  pluginName?: string;
  buttonClass?: string;
  primary?: boolean;
  actionLabel?: string;
  busyLabel?: string;
  onInstall?: () => void;
  onRetry?: () => void;
};

type PluginInstallActionElement = HTMLElement & { dismiss(): void };

export function PluginInstallAction(props: PluginInstallActionProps): SolidJSX.Element {
  let host!: HTMLElement;
  const [button, setButton] = createSignal<HTMLButtonElement>();
  const [open, setOpen] = createSignal(false);
  let popover: PopoverHandle | undefined;
  const idle = createMemo(() => !props.progress && !props.busy);
  const [pinned, setPinned] = createSignal<boolean>((previous) => !idle() && Boolean(previous));
  let hovering = false;
  const progressId = `plugin-install-progress-${generateUUID()}`;
  const dismiss = () => {
    setPinned(false);
    popover?.overlay.request(false, "return");
  };
  onSettled(() => {
    const unregister = props.registerInstallAction?.({
      get open() {
        return open() && Boolean(props.progress);
      },
      dismiss,
    });
    return () => {
      unregister?.();
      popover = undefined;
    };
  });
  const progress = () => props.progress;
  const failed = () => props.progress?.finishedAt !== undefined;
  const active = () => Boolean(progress()) || props.busy;
  const retry = () => {
    const intent = props.progress?.retry;
    if (!failed() || !intent) {
      return undefined;
    }
    return props.onRetry ?? (intent.kind === "install" ? props.onInstall : undefined);
  };
  const rowRetry = () => props.onRetry && retry();
  const showOnHover = () => {
    hovering = true;
    popover?.show();
  };
  const buttonLabel = () => {
    if (retry()) {
      return t(rowRetry() ? "common.retry" : "pluginsPage.retryInstall");
    }
    if (failed()) {
      return t("pluginsPage.installProgress.viewStatus");
    }
    if (props.progress?.operation === "reload") {
      return t("pluginsPage.installProgress.runtime.started");
    }
    if (active()) {
      return props.busyLabel ?? t("pluginsPage.installing");
    }
    return props.actionLabel ?? t("pluginsPage.install");
  };
  const toggleDetails = () => {
    const nextPinned = !pinned();
    setPinned(nextPinned);
    if (nextPinned) {
      popover?.show();
    } else {
      popover?.hide();
    }
  };
  const duration = () =>
    props.progress
      ? Math.max(
          0,
          Math.floor(
            ((props.progress.finishedAt ?? readVisibleTime(1_000)) - props.progress.startedAt) /
              1000,
          ),
        )
      : 0;
  return (
    <openclaw-plugin-install-action
      open={open() && Boolean(props.progress)}
      ref={(element) => {
        host = Object.assign(element, { dismiss });
      }}
    >
      <span
        class="plugin-install-action"
        onPointerEnter={(event) => {
          if (rowRetry() && event.pointerType !== "touch") {
            showOnHover();
          }
        }}
        onMouseEnter={() => {
          if (!rowRetry()) {
            showOnHover();
          }
        }}
        onMouseLeave={() => {
          hovering = false;
          if (!pinned() && !host.contains(document.activeElement)) {
            popover?.hide();
          }
        }}
        onFocusIn={(event: FocusEvent) => {
          if (
            popover?.overlay.phase !== "closing" &&
            !(event.relatedTarget instanceof Node && host.contains(event.relatedTarget))
          ) {
            popover?.show();
          }
        }}
        onFocusOut={(event: FocusEvent) => {
          if (
            !pinned() &&
            !hovering &&
            !(event.relatedTarget instanceof Node && host.contains(event.relatedTarget))
          ) {
            popover?.hide();
          }
        }}
      >
        <button
          ref={[setButton, props.onButtonRef]}
          type="button"
          class={[
            props.buttonClass ?? "btn",
            "plugin-install-action__button",
            {
              primary: props.primary && !failed(),
              "oc-action-secondary": !props.primary || failed(),
              "plugin-install-action__button--failed": failed() && !rowRetry(),
              "plugin-install-action__button--retry": Boolean(rowRetry()),
            },
          ]}
          disabled={props.disabled && (!active() || Boolean(retry()))}
          title={props.title}
          aria-label={
            props.pluginName && !rowRetry() && (!active() || failed())
              ? t(
                  retry()
                    ? "pluginsPage.retryInstallNamed"
                    : failed()
                      ? "pluginsPage.viewInstallStatusNamed"
                      : "pluginsPage.installNamed",
                  { name: props.pluginName },
                )
              : undefined
          }
          aria-busy={active() && !failed() ? "true" : undefined}
          aria-expanded={progress() ? (open() ? "true" : "false") : undefined}
          aria-controls={progress() ? progressId : undefined}
          onClick={(event: MouseEvent) => {
            event.preventDefault();
            event.stopPropagation();
            if (retry()) {
              if (!props.disabled && !props.busy) {
                retry()?.();
              }
            } else if (!active()) {
              if (!props.disabled) {
                props.onInstall?.();
              }
            } else {
              toggleDetails();
            }
          }}
        >
          {active() && !failed() ? <span class="btn__spinner" aria-hidden="true" /> : undefined}
          {buttonLabel()}
          {progress() && !rowRetry() ? <Icon name="chevronDown" /> : undefined}
        </button>
        {rowRetry() ? (
          <button
            type="button"
            class="btn--sm btn--ghost plugin-install-action__touch-details"
            aria-controls={progressId}
            aria-expanded={open() ? "true" : "false"}
            onClick={toggleDetails}
          >
            {t("pluginsPage.installProgress.details")}
          </button>
        ) : undefined}
        {progress() && button() ? (
          <Popover
            id={progressId}
            label={t("pluginsPage.installProgress.title")}
            anchor={button()}
            positionAnchor={rowRetry() ? host : undefined}
            class="plugin-install-action__popup"
            placement="bottom-start"
            ref={(handle) => {
              popover = handle;
              setOpen(handle.overlay.open);
              if (hovering || pinned() || host.contains(document.activeElement)) {
                handle.show();
              }
            }}
            dismissOutsidePointer={Boolean(rowRetry())}
            dismissOutsideFocus={false}
            onOpenChange={(value) => {
              if (!value) {
                setPinned(false);
              }
              setOpen(value);
            }}
          >
            <section
              class="plugin-install-progress"
              role="status"
              aria-label={t("pluginsPage.installProgress.title")}
            >
              <div class="row plugin-install-progress__header">
                <strong>
                  {props.progress!.failure?.title ??
                    t(
                      failed()
                        ? "pluginsPage.installProgress.stopped"
                        : "pluginsPage.installProgress.title",
                    )}
                </strong>
                <span class="muted" aria-hidden="true">
                  {formatUnit({ value: duration(), unit: "second" })}
                </span>
              </div>
              {props.progress!.failure?.recovery && !retry() ? (
                <p class="plugin-install-progress__recovery">{props.progress!.failure.recovery}</p>
              ) : undefined}
              <ol class="stack plugin-install-progress__activities">
                <For each={props.progress!.activities}>
                  {(activity) => (
                    <li
                      class={[
                        "row plugin-install-progress__activity",
                        `plugin-install-progress__activity--${activity.status}`,
                      ]}
                    >
                      <span class="plugin-install-progress__icon" aria-hidden="true">
                        {activity.status === "completed" ? (
                          <Icon name="check" />
                        ) : activity.status === "failed" ? (
                          "!"
                        ) : undefined}
                      </span>
                      <span>
                        {t(`pluginsPage.installProgress.${activity.stage}.${activity.status}`)}
                      </span>
                    </li>
                  )}
                </For>
                {failed() &&
                !props.progress!.activities.some((activity) => activity.status === "failed") ? (
                  <li class="row plugin-install-progress__activity plugin-install-progress__activity--failed">
                    <span class="plugin-install-progress__icon" aria-hidden="true">
                      !
                    </span>
                    <span>{t("pluginsPage.installProgress.failure")}</span>
                  </li>
                ) : undefined}
              </ol>
              {props.progress!.failure && rowRetry() ? (
                <p class="plugin-install-progress__failure">{props.progress!.failure.detail}</p>
              ) : props.progress!.failure ? (
                <details class="plugin-install-progress__failure">
                  <summary>{t("pluginsPage.installProgress.details")}</summary>
                  <p>{props.progress!.failure.detail}</p>
                </details>
              ) : undefined}
            </section>
          </Popover>
        ) : undefined}
      </span>
    </openclaw-plugin-install-action>
  );
}

declare global {
  interface HTMLElementTagNameMap {
    "openclaw-plugin-install-action": PluginInstallActionElement;
  }
}

declare module "@solidjs/web" {
  namespace JSX {
    interface IntrinsicElements {
      "openclaw-plugin-install-action": HTMLAttributes<HTMLElement> & { open?: boolean };
    }
  }
}
