import type { JSX } from "@solidjs/web";
import { Show, createMemo, createSignal, onSettled } from "solid-js";
import { t } from "../../lib/reactive/i18n.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { Icon } from "../solid/icon.tsx";
import { PanelEmptyState } from "../solid/panel-empty-state.tsx";
import { desktopCanvas } from "./desktop-client.ts";
import { hostDesktopSetupCopy, type DesktopHostSetup } from "./host-desktop-setup.ts";

// Systems hints sit under the selected machine's row; the panel names the Gateway host instead.
const HOST_SETUP_HINTS: Record<string, string> = {
  "systems.desktopSetupEnableHint": "desktop.hostDesktopEnableHint",
  "systems.screenSharingSetupHint": "desktop.hostScreenSharingSetupHint",
  "systems.desktopServerSetupHint": "desktop.hostDesktopServerSetupHint",
};

export function DesktopHostSetupNotice(props: { setup: DesktopHostSetup; loading: boolean }) {
  const state = () => props.setup.environment.desktopSetup?.state;
  const ready = () => state() === "ready" || state() === "managed";
  const mac = () => props.setup.environment.platform === "darwin";
  const copy = () => hostDesktopSetupCopy(state(), mac(), false);
  return (
    <div class="desktop-status" role="status">
      <div>{t("desktop.hostDesktopOff")}</div>
      <h2>{t(copy().title)}</h2>
      <div>{t(HOST_SETUP_HINTS[copy().hint] ?? copy().hint)}</div>
      {state() === "needs-server" || state() === "ready" ? (
        <div>{t(mac() ? "desktop.screenSharingNetwork" : "desktop.desktopServerNetwork")}</div>
      ) : null}
      {state() === "ready" ? (
        <div>
          {t(mac() ? "desktop.hostScreenSharingAccount" : "desktop.hostDesktopServerAccount")}
        </div>
      ) : null}
      {state() === "unsupported" && props.setup.environment.desktopSetup?.detail ? (
        <div>{props.setup.environment.desktopSetup.detail}</div>
      ) : null}
      {props.setup.error ? (
        <div class="desktop-note--error" role="alert">
          {props.setup.error}
        </div>
      ) : null}
      {ready() ? (
        <>
          <button
            class="desktop-button desktop-button--primary"
            type="button"
            disabled={!props.setup.canEnable || props.setup.busy}
            onClick={() => props.setup.onEnable()}
          >
            {t(props.setup.busy ? "systems.desktopSetupEnabling" : "systems.enableDesktopAccess")}
          </button>
          <div>
            {t(
              props.setup.canEnable
                ? "systems.desktopSetupApplyHint"
                : "systems.desktopSetupAdminHint",
            )}
          </div>
        </>
      ) : null}
      {/* Systems polls; the panel retests on request whenever it cannot enable here. */}
      {!ready() || !props.setup.canEnable ? (
        <button
          class="desktop-button"
          type="button"
          disabled={props.loading}
          onClick={() => props.setup.onCheckAgain()}
        >
          {t(props.loading ? "desktop.refreshing" : "systems.desktopSetupCheckAgain")}
        </button>
      ) : null}
    </div>
  );
}

/** Status chrome is a sibling of the retained remote surface, never its owner. */
export function DesktopStatusSurface(props: {
  heading: string;
  description?: string | null;
  pending?: boolean;
  overlay?: boolean;
  action?: JSX.Element;
}) {
  const icon = () => (
    <span class="desktop-status-surface__icon" aria-hidden="true">
      <Icon name="monitor" />
      {props.pending && <Icon name="loader" class="desktop-status-surface__spinner" />}
    </span>
  );
  return (
    <Show
      when={props.overlay}
      fallback={
        <div class="desktop-status-surface desktop-status-surface--anchored">
          <PanelEmptyState
            presentation="desktop"
            icon={icon()}
            heading={props.heading}
            description={props.description ?? ""}
            action={props.action}
          />
        </div>
      }
    >
      <div
        class={["desktop-status-surface", { "desktop-status-surface--overlay": props.overlay }]}
        role="status"
      >
        {icon()}
        <strong>{props.heading}</strong>
        {props.description && <p>{props.description}</p>}
        {props.action && <div class="desktop-status-surface__action">{props.action}</div>}
      </div>
    </Show>
  );
}

export function DesktopViewerHint(props: {
  stage: () => HTMLElement;
  active: boolean;
  fullscreen: boolean;
}) {
  let hint!: HTMLSpanElement;
  const followsPointer = createMemo(() => props.active && props.fullscreen);
  // Pointer position belongs to the current active fullscreen presentation.
  const [point, setPoint] = createSignal<{ x: number; y: number } | null>(() => {
    followsPointer();
    return null;
  });
  const position = createMemo(() => {
    const current = point();
    return props.fullscreen && current
      ? { left: `${current.x}px`, top: `${current.y}px` }
      : undefined;
  });
  onSettled(() => {
    const stage = props.stage();
    const hide = () => {
      setPoint(null);
    };
    const move = (event: PointerEvent) => {
      if (!followsPointer()) {
        return;
      }
      const canvas = desktopCanvas(stage);
      if (!canvas) {
        hide();
        return;
      }
      const remote = canvas.getBoundingClientRect();
      const frame = stage.getBoundingClientRect();
      const left = Math.max(remote.left, frame.left);
      const right = Math.min(remote.right, frame.right);
      const top = Math.max(remote.top, frame.top);
      const bottom = Math.min(remote.bottom, frame.bottom);
      if (
        event.clientX < left ||
        event.clientX > right ||
        event.clientY < top ||
        event.clientY > bottom
      ) {
        hide();
        return;
      }
      setPoint({
        x:
          Math.max(left + 8, Math.min(event.clientX + 16, right - hint.offsetWidth - 8)) -
          frame.left,
        y:
          Math.max(top + 8, Math.min(event.clientY + 18, bottom - hint.offsetHeight - 8)) -
          frame.top,
      });
    };
    const stopMove = listen(stage, "pointermove", move);
    const stopLeave = listen(stage, "pointerleave", hide);
    return () => {
      stopMove();
      stopLeave();
    };
  });
  return (
    <span
      ref={(element) => (hint = element)}
      class="desktop-viewer-hint"
      aria-hidden="true"
      data-active={props.active ? "true" : "false"}
      data-fullscreen={props.fullscreen ? "true" : "false"}
      data-positioned={point() ? "true" : "false"}
      style={position()}
    >
      {t("desktop.clickToTakeControl")}
    </span>
  );
}
