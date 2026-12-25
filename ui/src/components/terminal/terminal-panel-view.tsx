import { For, Show, createMemo, createSignal } from "solid-js";
import { shellViewport } from "../../app/shell-viewport.ts";
import { registerTerminalEnglish } from "../../i18n/locales/en-terminal.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { projectOwner } from "../../lib/reactive/projection.ts";
import { createTabFocus } from "../../lib/tabs.ts";
import { generateUUID } from "../../lib/uuid.ts";
import { DockResizer } from "../dock-layout-solid.tsx";
import { PanelTabStrip } from "../panel-tab-strip-solid.tsx";
import { Icon } from "../solid/icon.tsx";
import { PanelEmptyState } from "../solid/panel-empty-state.tsx";
import { PanelIconButton } from "../solid/panel-icon-button.tsx";
import { PanelLoadingSkeleton } from "../solid/panel-loading-skeleton.tsx";
import { terminalPanelTabIcon, terminalPanelHostedTabs } from "./terminal-panel-tabs.tsx";
import {
  TerminalToolbar,
  TerminalToolbarEmpty,
  TerminalToolbarStatus,
} from "./terminal-panel-toolbar.tsx";
import { Actions, SessionMenu, TerminalRail } from "./terminal-panel-view-chrome.tsx";
import type { TerminalPanelViewState } from "./terminal-panel-view-types.ts";

registerEnglishCatalog(registerTerminalEnglish);

function UploadLayer(props: { state: TerminalPanelViewState }) {
  const progress = createMemo(() => props.state.upload.progress());
  const label = () => {
    const current = progress();
    return (
      current &&
      (current.state === "failed"
        ? t("terminal.uploadFailed")
        : t("terminal.uploadProgress", {
            current: String(current.current),
            total: String(current.total),
          }))
    );
  };
  return (
    <>
      <Show when={props.state.upload.dragActive()}>
        <div class="tp-drop-overlay">{t("terminal.dropFiles")}</div>
      </Show>
      <Show when={progress()}>
        {(current) => (
          <div
            class={["tp-upload-card", { "tp-upload-card--failed": current().state === "failed" }]}
            role={current().state === "failed" ? "alert" : "status"}
            aria-live={current().state === "failed" ? "assertive" : "polite"}
          >
            <div class="tp-upload-card__header">
              <div class="tp-upload-card__copy">
                <div class="tp-upload-card__title">{label()}</div>
                <div class="tp-upload-card__file">{current().fileName}</div>
              </div>
              <div class="tp-upload-card__actions">
                <Show when={current().state === "failed" && current().retryable}>
                  <button
                    class="tp-upload-card__action tp-upload-retry"
                    type="button"
                    disabled={!props.state.connected}
                    onClick={() => props.state.upload.retry()}
                  >
                    {t("terminal.retryUpload")}
                  </button>
                </Show>
                <button
                  class="tp-upload-card__action tp-upload-cancel"
                  type="button"
                  onClick={() => props.state.upload.cancel()}
                >
                  {t("common.cancel")}
                </button>
              </div>
            </div>
            <div
              class="tp-upload-progress"
              role="progressbar"
              aria-label={label() ?? undefined}
              aria-valuemin="0"
              aria-valuemax={String(current().total)}
              aria-valuenow={String(current().completed)}
            >
              <span
                class="tp-upload-progress__fill"
                style={{
                  transform: `translateX(${(current().completed / current().total - 1) * 100}%)`,
                }}
              />
              <Show when={current().state === "uploading"}>
                <span class="tp-upload-progress__activity" />
              </Show>
            </div>
            <Show when={current().error}>
              <div class="tp-upload-card__error">{current().error}</div>
            </Show>
            <Show when={current().state === "failed" && current().canInsert}>
              <div class="tp-upload-card__recovery">
                <button
                  class="tp-upload-card__action tp-upload-insert"
                  type="button"
                  disabled={!props.state.connected}
                  onClick={() => props.state.upload.insertCompleted()}
                >
                  {t("terminal.insertUploadedPaths")}
                </button>
              </div>
            </Show>
          </div>
        )}
      </Show>
    </>
  );
}

const cursorKeyCodes = { up: "A", down: "B", right: "C", left: "D" };

function TerminalTouchControls(props: { state: TerminalPanelViewState }) {
  const keyboardVisible = projectOwner(
    shellViewport,
    (viewport) => viewport.snapshot?.keyboardVisible ?? false,
    Object.is,
  ).read;
  const [nativePaste, setNativePaste] = createSignal<"open" | "closed">();

  function move(direction: keyof typeof cursorKeyCodes) {
    const terminal = props.state.inputTerminal();
    if (terminal) {
      const prefix = terminal.getMode(1) ? "\x1bO" : "\x1b[";
      terminal.input(prefix + cursorKeyCodes[direction], true);
    }
  }

  async function paste() {
    const terminal = props.state.inputTerminal();
    if (!terminal) {
      return;
    }
    const text = await navigator.clipboard?.readText?.().catch(() => undefined);
    if (terminal !== props.state.inputTerminal()) {
      return;
    }
    if (text === undefined) {
      setNativePaste(keyboardVisible() ? "open" : "closed");
    } else if (text) {
      terminal.paste(text);
    }
  }

  function toggleKeyboard() {
    const visible = keyboardVisible();
    setNativePaste(undefined);
    const terminal = props.state.inputTerminal();
    terminal?.textarea?.blur();
    if (visible) {
      terminal?.blur();
    } else {
      terminal?.textarea?.focus({ preventScroll: true });
    }
  }

  return (
    <div
      class="tp-touch-controls"
      onPointerDown={(event) => {
        if (!(event.target instanceof HTMLTextAreaElement)) {
          event.preventDefault();
        }
      }}
    >
      <button type="button" aria-label={t("terminal.cursorLeft")} onClick={() => move("left")}>
        <Icon name="arrowLeft" />
      </button>
      <button type="button" aria-label={t("terminal.cursorUp")} onClick={() => move("up")}>
        <Icon name="arrowUp" />
      </button>
      <button type="button" aria-label={t("terminal.cursorDown")} onClick={() => move("down")}>
        <Icon name="arrowDown" />
      </button>
      <button type="button" aria-label={t("terminal.cursorRight")} onClick={() => move("right")}>
        <Icon name="arrowRight" />
      </button>
      <Show
        when={nativePaste()}
        fallback={
          <button type="button" onClick={paste}>
            {t("terminal.paste")}
          </button>
        }
      >
        <textarea
          rows={1}
          aria-label={t("terminal.nativePaste")}
          placeholder={t("terminal.nativePaste")}
          autocomplete="off"
          autocapitalize="off"
          spellcheck="false"
          onInput={(event) => {
            if (event.isComposing) {
              return;
            }
            const text = event.currentTarget.value;
            const terminal = props.state.inputTerminal();
            const restoreFocus = nativePaste() === "open";
            setNativePaste(undefined);
            if (restoreFocus) {
              terminal?.textarea?.focus({ preventScroll: true });
            }
            if (text) {
              terminal?.paste(text);
            }
          }}
        />
      </Show>
      <button
        type="button"
        aria-label={keyboardVisible() ? t("terminal.hideKeyboard") : t("terminal.showKeyboard")}
        onClick={toggleKeyboard}
      >
        <Icon name={keyboardVisible() ? "check" : "keyboard"} />
      </button>
    </div>
  );
}

function TerminalComposer(props: { state: TerminalPanelViewState }) {
  return (
    <Show when={props.state.activeTab?.status === "live"}>
      <Show when={props.state.attachments.length}>
        <div class="tp-attachments">
          <For each={props.state.attachments} keyed={(attachment) => attachment}>
            {(attachment, index) => (
              <span class="tp-attachment">
                <Icon name="paperclip" />
                <span title={attachment().name}>{attachment().name}</span>
                <PanelIconButton
                  class="tp-attachment__remove"
                  label={`${t("common.remove")}: ${attachment().name}`}
                  title={false}
                  icon={<Icon name="x" />}
                  onClick={() => props.state.onRemoveAttachment(index())}
                />
              </span>
            )}
          </For>
        </div>
      </Show>
      <form
        class="tp-composer"
        onSubmit={(event) => {
          event.preventDefault();
          props.state.onSubmit();
        }}
      >
        <span class="tp-composer__prompt" aria-hidden="true">
          ›
        </span>
        <input
          aria-label={t("terminal.inputLabel")}
          value={props.state.draft}
          autocomplete="off"
          autocapitalize="off"
          spellcheck="false"
          onInput={(event) => props.state.onDraft(event.currentTarget.value)}
          onPaste={(event) => props.state.upload.handlePaste(event)}
        />
        <Show when={!props.state.mobile && props.state.upload.uploadsEnabled()}>
          <PanelIconButton
            class="tp-composer__attach tp-upload"
            label={t("terminal.addFiles")}
            title={t("terminal.addFilesLabel")}
            icon={<Icon name="paperclip" />}
            disabled={
              !props.state.connected ||
              props.state.upload.hasPendingBatch() ||
              !props.state.upload.hasActiveTab()
            }
            onClick={props.state.upload.chooseFiles}
          />
        </Show>
        <button
          class="tp-composer__submit"
          type="submit"
          aria-label={t("terminal.sendInput")}
          disabled={
            !props.state.connected || (!props.state.draft.trim() && !props.state.attachments.length)
          }
        >
          <Icon name="arrowUp" />
        </button>
      </form>
    </Show>
  );
}

export function TerminalPanelView(props: { view: () => TerminalPanelViewState }) {
  const tabFocus = createTabFocus();
  const replayTab = createMemo(() => {
    const tab = props.view().activeTab;
    return tab?.status === "exited" ? tab : undefined;
  });
  let gesture: { tabId: string; x: number; y: number; scrolling: boolean } | undefined;

  function startReplayTouch(event: TouchEvent) {
    const tab = replayTab();
    const touch = event.touches.item(0);
    gesture =
      tab &&
      event.target instanceof Node &&
      tab.host.contains(event.target) &&
      event.touches.length === 1 &&
      touch
        ? { tabId: tab.id, x: touch.clientX, y: touch.clientY, scrolling: false }
        : undefined;
  }

  function moveReplayTouch(event: TouchEvent) {
    const tab = replayTab();
    const touch = event.touches.item(0);
    if (!gesture || !tab || gesture.tabId !== tab.id || event.touches.length !== 1 || !touch) {
      gesture = undefined;
      return;
    }
    const delta = gesture.y - touch.clientY;
    if (!gesture.scrolling) {
      if (Math.abs(delta) < Math.max(8, Math.abs(gesture.x - touch.clientX))) {
        return;
      }
      gesture.scrolling = true;
    }
    const terminal = tab.controller.terminal;
    const lineHeight = terminal.renderer?.getMetrics().height;
    if (!lineHeight) {
      return;
    }
    const lines = Math.trunc(delta / lineHeight);
    if (lines) {
      terminal.scrollLines(lines);
      gesture.y -= lines * lineHeight;
    }
  }

  function finishReplayTouch() {
    gesture = undefined;
  }

  let toolbarGatewayName = () => "";
  const idPrefix = `terminal-${generateUUID()}`;
  const viewportId = `${idPrefix}-panel`;
  const dialogId = `${idPrefix}-session-picker-dialog`;
  const tabs = createMemo(() =>
    terminalPanelHostedTabs(props.view().tabs, props.view().connected).map((tab) =>
      Object.assign(tab, {
        icon: terminalPanelTabIcon(),
        domId: `${idPrefix}-tab-${tab.id}`,
        closeLabel: `${t("terminal.closeSession")}: ${tab.label}`,
        onActivate: () => props.view().onSelect(tab.id),
      }),
    ),
  );
  return (
    <Show when={props.view().open}>
      <section
        class={[
          "tp",
          `tp--${props.view().mode}`,
          { "tp--mobile": props.view().mobile, "tp--toolbar": Boolean(props.view().toolbar) },
        ]}
        style={props.view().style}
        aria-label={t("terminal.title")}
      >
        <Show when={!props.view().embedded}>
          <DockResizer
            controller={props.view().dockLayout}
            classPrefix="tp"
            label={t("terminal.resize")}
          />
        </Show>
        <Show when={props.view().toolbar}>
          <TerminalToolbar
            state={props.view()}
            tabs={tabs()}
            focusOwner={tabFocus}
            idPrefix={idPrefix}
            viewportId={viewportId}
            gatewayNameRef={(read) => {
              toolbarGatewayName = read;
            }}
          />
        </Show>
        <Show when={!props.view().hosted && !props.view().toolbar}>
          <header class="rail-header tp-header">
            <PanelTabStrip
              ariaLabel={t("terminal.title")}
              focusOwner={tabFocus}
              presentation={props.view().mobile ? "mobile" : "desktop"}
              tabs={tabs()}
              activeId={props.view().activeId}
              ariaControls={viewportId}
              onSelect={props.view().onSelect}
              onClose={props.view().onClose}
              onNew={props.view().onNew}
              newLabel={t("terminal.newSession")}
              newDisabled={!props.view().connected || props.view().booting}
            />
            <Actions state={props.view()} dialogId={dialogId} />
          </header>
        </Show>
        <Show when={!props.view().connected && !props.view().toolbar}>
          <div class="tp-error" role="status">
            {t("terminal.inputPaused")}
          </div>
        </Show>
        <Show when={!props.view().toolbar && props.view().error}>
          {(error) => (
            <div class="tp-error" role="alert">
              <span>{error().text}</span>
              <Show when={error().retry}>
                <button
                  class="btn btn--sm"
                  type="button"
                  disabled={!props.view().connected}
                  onClick={() => error().retry?.()}
                >
                  {t("common.retry")}
                </button>
              </Show>
            </div>
          )}
        </Show>
        <div class="tp-content">
          <Show when={props.view().embedded}>
            <SessionMenu
              state={props.view().picker}
              dialogId={dialogId}
              inline
              mobile={props.view().mobile}
              onNew={props.view().onNew}
              dockDisabled={props.view().dockDisabled}
              onDock={props.view().fullscreen ? undefined : () => props.view().onDock("bottom")}
            />
            <Show when={!props.view().picker.open()}>
              <TerminalRail state={props.view()} />
            </Show>
          </Show>
          <div
            id={viewportId}
            ref={(element) => props.view().viewportRef(element)}
            class={[
              "tp-viewport",
              {
                "tp-viewport--covered": props.view().embedded && props.view().picker.open(),
                "tp-viewport--replay": Boolean(replayTab()),
              },
            ]}
            inert={props.view().embedded && props.view().picker.open()}
            aria-disabled={props.view().connected ? "false" : "true"}
            role="tabpanel"
            aria-hidden={props.view().embedded && props.view().picker.open() ? "true" : "false"}
            aria-labelledby={
              !props.view().activeId || props.view().hosted
                ? undefined
                : props.view().toolbar && props.view().tabs.length === 1
                  ? `${idPrefix}-title`
                  : `${idPrefix}-tab-${props.view().activeId}`
            }
            aria-label={props.view().hosted ? t("terminal.title") : undefined}
            onTouchStart={startReplayTouch}
            onTouchMove={moveReplayTouch}
            onTouchEnd={finishReplayTouch}
            onTouchCancel={finishReplayTouch}
            onDragEnter={(event: DragEvent) => props.view().upload.handleDragEnter(event)}
            onDragOver={(event: DragEvent) => props.view().upload.handleDragOver(event)}
            onDragLeave={(event: DragEvent) => props.view().upload.handleDragLeave(event)}
            onDrop={(event: DragEvent) => props.view().upload.handleDrop(event)}
          >
            <Show when={props.view().connecting}>
              <PanelLoadingSkeleton variant="terminal" overlay label={t("terminal.connecting")} />
            </Show>
            <Show when={!props.view().activeId && !props.view().connecting && !props.view().error}>
              <Show
                when={!props.view().toolbar}
                fallback={<TerminalToolbarEmpty state={props.view()} />}
              >
                <PanelEmptyState
                  presentation={
                    props.view().embedded ? (props.view().mobile ? "mobile" : "desktop") : undefined
                  }
                  heading={t("chat.sidePanel.terminal")}
                  description={t("chat.sidePanel.terminalEmpty")}
                  icon={<Icon name="terminal" />}
                />
              </Show>
            </Show>
            <Show when={props.view().upload.uploadsEnabled()}>
              <input
                ref={(element) => props.view().fileInputRef(element)}
                class="tp-file-input"
                type="file"
                multiple
                aria-hidden="true"
                tabindex="-1"
                onChange={(event) => props.view().upload.handleFileSelection(event)}
              />
            </Show>
          </div>
          <Show
            when={!props.view().toolbar}
            fallback={
              <TerminalToolbarStatus
                state={props.view()}
                gatewayName={() => toolbarGatewayName()}
              />
            }
          >
            <UploadLayer state={props.view()} />
          </Show>
          <Show when={props.view().mode === "fullscreen" && props.view().inputTerminal()}>
            <TerminalTouchControls state={props.view()} />
          </Show>
          <Show when={props.view().embedded && !props.view().picker.open()}>
            <TerminalComposer state={props.view()} />
          </Show>
        </div>
      </section>
    </Show>
  );
}
