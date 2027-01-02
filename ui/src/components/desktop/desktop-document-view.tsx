import type { JSX } from "@solidjs/web";
import { registerDesktopEnglish } from "../../i18n/locales/en-desktop.ts";
import { createDocumentTitle } from "../../lib/reactive/document-title.ts";
import { t, registerEnglishCatalog } from "../../lib/reactive/i18n.ts";
import { Icon } from "../solid/icon.tsx";
import { PanelLoadingSkeleton } from "../solid/panel-loading-skeleton.tsx";
import { StrokeIcon } from "../solid/stroke-icon.tsx";
import type { DesktopMobileKeyboard } from "./desktop-mobile-keyboard.ts";
import { DesktopSandboxToggle, type DesktopSandboxChoice } from "./desktop-panel-rail.tsx";
import {
  DesktopPanelContent,
  DesktopSizing,
  DesktopSurface,
  type DesktopSizingOptions,
} from "./desktop-panel-view.tsx";

registerEnglishCatalog(registerDesktopEnglish);

type DesktopDocumentViewOptions = Omit<Parameters<typeof DesktopPanelContent>[0], "connection"> & {
  surfaceRef: (element: HTMLElement | undefined) => void;
  machineName: string | null;
  controlling: boolean;
  sizing: DesktopSizingOptions;
  sandboxChoice: DesktopSandboxChoice | null;
  keyboard: DesktopMobileKeyboard;
  pictureInPictureControl: JSX.Element;
  clipboardControl?: JSX.Element;
  audioControl?: JSX.Element;
  onControlToggle: () => void;
  onClose: () => void;
};

export function DesktopDocumentView(props: DesktopDocumentViewOptions) {
  createDocumentTitle(() => {
    const viewing =
      props.state === "connecting" || props.state === "connected" || props.state === "disconnected";
    return viewing && props.machineName
      ? `${t("desktop.title")} · ${props.machineName}`
      : t("desktop.title");
  });
  return (
    <section class="desktop-document" aria-label={t("desktop.title")}>
      <DesktopPanelContent
        {...props}
        notice={() => (
          <>
            {props.state !== "connecting" && props.state !== "connected" && (
              <div class="desktop-toolbar">
                <button class="desktop-button" type="button" onClick={() => props.onClose()}>
                  {t("desktop.back")}
                </button>
                <DesktopSandboxToggle choice={props.sandboxChoice} class="desktop-button" />
              </div>
            )}
            {props.notice()}
          </>
        )}
        connection={() => (
          <>
            <div class="desktop-stage">
              <DesktopSurface bind={props.surfaceRef} />
              {props.state === "connecting" && (
                <PanelLoadingSkeleton variant="desktop" label={t("desktop.connecting")} overlay />
              )}
              <textarea
                ref={props.keyboard.inputRef}
                class="desktop-keyboard-input"
                inputmode="text"
                autocomplete="off"
                autocapitalize="off"
                spellcheck="false"
                tabindex={-1}
                aria-label={t("desktop.keyboardInput")}
                disabled={props.state !== "connected" || !props.controlling}
                onKeyDown={(event) => props.keyboard.handleKeyboardEvent(event)}
                onKeyUp={(event) => props.keyboard.handleKeyboardEvent(event)}
                onInput={(event) => props.keyboard.handleInput(event)}
              />
            </div>
            <nav class="desktop-touch-toolbar" aria-label={t("desktop.touchControls")}>
              {props.clipboardControl}
              <div class="desktop-touch-actions">
                <DesktopSandboxToggle choice={props.sandboxChoice} class="desktop-touch-action" />
                {props.audioControl}
                {props.pictureInPictureControl}
                <button
                  class="desktop-touch-action desktop-touch-action--control"
                  type="button"
                  aria-label={t(
                    props.controlling ? "desktop.switchToViewOnly" : "desktop.takeControl",
                  )}
                  aria-pressed={props.controlling ? "true" : "false"}
                  disabled={props.state !== "connected"}
                  onClick={() => props.onControlToggle()}
                >
                  <span class="desktop-touch-action__icon" aria-hidden="true">
                    <Icon name={props.controlling ? "hand" : "eye"} />
                  </span>
                  <span class="desktop-touch-action__label">
                    {t(props.controlling ? "desktop.control" : "desktop.takeControl")}
                  </span>
                </button>
                <button
                  class="desktop-touch-action"
                  type="button"
                  aria-label={t("desktop.keyboard")}
                  disabled={props.state !== "connected" || !props.controlling}
                  onClick={(event) => props.keyboard.focus(event)}
                >
                  <span class="desktop-touch-action__icon" aria-hidden="true">
                    <StrokeIcon>
                      <rect width="20" height="14" x="2" y="5" rx="2" />
                      <path d="M6 9h.01M10 9h.01M14 9h.01M18 9h.01M6 13h.01M10 13h.01M14 13h.01M18 13h.01M8 17h8" />
                    </StrokeIcon>
                  </span>
                  <span class="desktop-touch-action__label">{t("desktop.keyboard")}</span>
                </button>
                <DesktopSizing {...props.sizing} />
                <button
                  class="desktop-touch-action"
                  type="button"
                  aria-label={t("desktop.back")}
                  onClick={() => props.onClose()}
                >
                  <span class="desktop-touch-action__icon" aria-hidden="true">
                    <Icon name="arrowLeft" />
                  </span>
                  <span class="desktop-touch-action__label">{t("desktop.back")}</span>
                </button>
              </div>
            </nav>
          </>
        )}
      />
    </section>
  );
}
