import { For, Show, createMemo, createSignal, onSettled } from "solid-js";
import type { NativeTerminalHost } from "../../app/native-terminal-toolbar.ts";
import { registerTerminalEnglish } from "../../i18n/locales/en-terminal.ts";
import { elementRef } from "../../lib/reactive/element-ref.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { listen } from "../../lib/reactive/listener.ts";
import type { TabFocus } from "../../lib/tabs.ts";
import { PanelTabStrip } from "../panel-tab-strip-solid.tsx";
import type { PanelTabStripTab } from "../panel-tab-strip-types.ts";
import { MaterialIcon, type MaterialIconName } from "../solid/material-icon.tsx";
import { PhoneSheet } from "../solid/phone-sheet.tsx";
import type { PopoverHandle } from "../solid/popover.tsx";
import { terminalTabStatusLabel, type TerminalPanelTab } from "./terminal-panel-tabs.tsx";
import type { TerminalPanelViewState } from "./terminal-panel-view-types.ts";

registerEnglishCatalog(registerTerminalEnglish);

function toolbarStatus(tab: TerminalPanelTab, connected: boolean): string {
  if (tab.status === "exited") {
    return t("terminal.statusExited");
  }
  if (!connected) {
    return t("terminal.statusPaused");
  }
  if (tab.status === "connecting") {
    return t("terminal.connecting");
  }
  return t(tab.unread ? "terminal.statusUnread" : "terminal.statusRunning");
}

function TabMark(props: { tab: TerminalPanelTab; active: boolean; connected: boolean }) {
  const stopped = () => props.tab.status === "exited" || !props.connected;
  return (
    <Show
      when={stopped()}
      fallback={
        <Show when={props.tab.status === "live" && (props.active || props.tab.unread)}>
          <span class={["tp-toolbar__light", { "is-unread": props.tab.unread }]} />
        </Show>
      }
    >
      <MaterialIcon name={props.tab.status === "exited" ? "stop" : "pause"} size={16} />
    </Show>
  );
}

function exitLabel(tab: TerminalPanelTab): string | null {
  return tab.status === "exited" ? terminalTabStatusLabel(tab) : null;
}

function SheetRow(props: { icon: MaterialIconName; label: string; onClick: () => void }) {
  return (
    <button class="tp-sheet__row" type="button" onClick={() => props.onClick()}>
      <MaterialIcon name={props.icon} size={22} />
      <span>{props.label}</span>
    </button>
  );
}

function terminalTabName(tab: TerminalPanelTab): string {
  return tab.folderName ?? t("terminal.title");
}

export function TerminalToolbar(props: {
  state: TerminalPanelViewState;
  tabs: PanelTabStripTab[];
  focusOwner: TabFocus;
  idPrefix: string;
  viewportId: string;
  gatewayNameRef: (read: () => string) => void;
}) {
  const [nativeHost, setNativeHost] = createSignal<NativeTerminalHost>({});
  const keyboardOpen = () => nativeHost().keyboardVisible === true;
  const gatewayName = () => nativeHost().gatewayName ?? "";
  props.gatewayNameRef(gatewayName);
  const [activeOutside, setActiveOutside] = createSignal(false);
  let sheet: PopoverHandle | undefined;
  let sessionsSheet: PopoverHandle | undefined;
  const sessionRows = new Map<string, HTMLElement>();
  let afterSheet: (() => void) | undefined;
  const sessions = createMemo(() => props.state.tabs.map((tab) => ({ ...tab })));
  const active = () => sessions().find((tab) => tab.id === props.state.activeId);
  const receiving = (tab: TerminalPanelViewState["tabs"][number]) =>
    props.state.connected && !(tab.status === "live" && tab.controller.readOnly);
  const status = (tab: TerminalPanelViewState["tabs"][number]) =>
    toolbarStatus(tab, receiving(tab));
  const countText = () => {
    const tab = activeOutside() ? active() : undefined;
    return tab
      ? terminalTabName(tab)
      : t("terminal.sessionCount", { count: String(props.state.tabs.length) });
  };
  const paused = (tab: TerminalPanelTab) => !props.state.connected && tab.status !== "exited";
  const sessionRowRef = (id: string) =>
    elementRef<HTMLElement>((element) => {
      sessionRows.set(id, element);
      return () => {
        if (sessionRows.get(id) === element) {
          sessionRows.delete(id);
        }
      };
    });
  const hideKeyboard = () => {
    const focused = document.activeElement;
    if (focused instanceof HTMLElement) {
      focused.blur();
    }
  };
  const chooseFromSheet = (action: () => void) => {
    afterSheet = action;
    sheet?.hide();
  };
  const tabs = () =>
    props.tabs.map((tab) => {
      const session = sessions().find((entry) => entry.id === tab.id);
      const selected = tab.id === props.state.activeId;
      const label = session ? terminalTabName(session) : tab.label;
      return Object.assign({}, tab, {
        label,
        closeLabel: `${t("terminal.closeSession")}: ${label}`,
        closable: selected,
        statusLabel: session ? status(session) : null,
        icon: session ? (
          <TabMark tab={session} active={selected} connected={receiving(session)} />
        ) : undefined,
      });
    });

  onSettled(() => {
    const { toolbar } = props.state;
    if (!toolbar) {
      return undefined;
    }
    const stops = [
      toolbar.onHost(setNativeHost),
      listen(window, "openclaw:native-file-back", (event) => {
        if (props.state.onCancelClose() || sheet?.hide() || sessionsSheet?.hide()) {
          event.preventDefault();
        }
      }),
    ];
    toolbar.setVisible(true);
    return () => {
      stops.forEach((stop) => stop());
      toolbar.setVisible(false);
    };
  });

  return (
    <header class="tp-toolbar">
      <div class="tp-toolbar__bar">
        <button
          class="tp-toolbar__button"
          type="button"
          aria-label={t("common.back")}
          onClick={() => (keyboardOpen() ? hideKeyboard() : props.state.toolbar?.back())}
        >
          <MaterialIcon name="arrow_back" size={24} />
        </button>
        <h2 id={`${props.idPrefix}-title`} class="tp-toolbar__title">
          <Show
            when={props.state.tabs.length > 1}
            fallback={
              <Show when={active()} fallback={<span>{t("terminal.title")}</span>}>
                {(tab) => (
                  <>
                    <span>{terminalTabName(tab())}</span>
                    <TabMark tab={tab()} active connected={receiving(tab())} />
                    <span class="sr-only">{status(tab())}</span>
                  </>
                )}
              </Show>
            }
          >
            <PhoneSheet
              id={`${props.idPrefix}-sessions`}
              label={t("terminal.allSessions")}
              class="tp-sheet"
              triggerClass="tp-toolbar__count"
              triggerAriaLabel={`${countText()}, ${t("terminal.allSessions")}`}
              trigger={
                <>
                  <span>{countText()}</span>
                  <MaterialIcon name="expand_more" size={20} />
                </>
              }
              ref={(handle) => {
                sessionsSheet = handle;
              }}
              onOpenChange={(open) => {
                const action = afterSheet;
                if (open) {
                  queueMicrotask(() =>
                    sessionRows
                      .get(props.state.activeId ?? "")
                      ?.scrollIntoView({ block: "center" }),
                  );
                } else if (action) {
                  afterSheet = undefined;
                  queueMicrotask(action);
                }
              }}
            >
              <For each={sessions()} keyed={(tab) => tab.id}>
                {(tab) => (
                  <button
                    ref={[sessionRowRef(tab().id)]}
                    class="tp-sheet__row tp-sheet__session"
                    type="button"
                    aria-current={tab().id === props.state.activeId ? "true" : undefined}
                    onClick={() => {
                      const { id } = tab();
                      afterSheet = () => props.state.onSelect(id);
                      sessionsSheet?.hide();
                    }}
                  >
                    <span>
                      <span>{terminalTabName(tab())}</span>
                      <small>{exitLabel(tab()) ?? status(tab())}</small>
                    </span>
                    <Show when={tab().id === props.state.activeId}>
                      <MaterialIcon name="check" size={20} />
                    </Show>
                  </button>
                )}
              </For>
            </PhoneSheet>
          </Show>
        </h2>
        <button
          class="tp-toolbar__button"
          type="button"
          aria-label={t("terminal.newSession")}
          disabled={!props.state.connected || props.state.booting}
          onClick={() => props.state.onNew()}
        >
          <MaterialIcon name="add" size={24} />
        </button>
        <Show when={active()}>
          {(tab) => (
            <PhoneSheet
              id={`${props.idPrefix}-options`}
              label={t("terminal.title")}
              class="tp-sheet"
              triggerClass="tp-toolbar__button"
              triggerAriaLabel={t("terminal.options")}
              trigger={<MaterialIcon name="more_vert" size={24} />}
              ref={(handle) => {
                sheet = handle;
              }}
              onOpenChange={(open) => {
                const action = afterSheet;
                if (!open && action) {
                  afterSheet = undefined;
                  queueMicrotask(action);
                }
              }}
            >
              <div class="tp-sheet__info">
                <strong>{terminalTabName(tab())}</strong>
                <small>
                  {[tab().shellName, gatewayName(), exitLabel(tab()) ?? status(tab())]
                    .filter(Boolean)
                    .join(" · ")}
                </small>
                <small>{tab().cwd}</small>
              </div>
              <Show when={paused(tab())}>
                <SheetRow
                  icon="refresh"
                  label={t("terminal.reconnect")}
                  onClick={() => chooseFromSheet(props.state.onReconnect)}
                />
              </Show>
              <Show when={tab().status === "live" && props.state.connected}>
                <SheetRow
                  icon={keyboardOpen() ? "keyboard_hide" : "keyboard"}
                  label={t(keyboardOpen() ? "terminal.hideKeyboard" : "terminal.showKeyboard")}
                  onClick={() => {
                    const { terminal } = tab().controller;
                    const hide = keyboardOpen();
                    chooseFromSheet(() => {
                      hideKeyboard();
                      if (!hide) {
                        terminal.focus();
                      }
                    });
                  }}
                />
              </Show>
              <Show
                when={
                  tab().status === "live" &&
                  props.state.connected &&
                  nativeHost().choosesFiles &&
                  props.state.upload.uploadsEnabled() &&
                  !props.state.upload.hasPendingBatch()
                }
              >
                <SheetRow
                  icon="attach_file"
                  label={t("terminal.addFilesLabel")}
                  onClick={() => chooseFromSheet(props.state.upload.chooseFiles)}
                />
              </Show>
              <Show
                when={
                  !paused(tab()) && (props.state.tabs.length === 1 || tab().status === "exited")
                }
              >
                <SheetRow
                  icon="close"
                  label={t("terminal.closeSessionAction")}
                  onClick={() => {
                    const { id } = tab();
                    chooseFromSheet(() => void props.state.onClose(id, gatewayName()));
                  }}
                />
              </Show>
            </PhoneSheet>
          )}
        </Show>
      </div>
      <Show when={props.state.tabs.length > 1}>
        <PanelTabStrip
          ariaLabel={t("terminal.sessions")}
          focusOwner={props.focusOwner}
          tabs={tabs()}
          activeId={props.state.activeId}
          ariaControls={props.viewportId}
          onSelect={props.state.onSelect}
          onClose={(id) => props.state.onClose(id, gatewayName())}
          closeIcon={() => <MaterialIcon name="close" size={18} />}
          onNew={props.state.onNew}
          newLabel={t("terminal.newSession")}
          newControl={null}
          onActiveOutside={setActiveOutside}
        />
      </Show>
    </header>
  );
}

function StatusStrip(props: {
  icon?: MaterialIconName;
  danger?: boolean;
  text: string;
  action?: string;
  disabled?: boolean;
  onAction?: () => void;
}) {
  return (
    <div class="tp-strip" role={props.danger ? "alert" : "status"}>
      <Show
        when={props.icon}
        fallback={<span class="tp-strip__spinner" aria-hidden="true" />}
        keyed
      >
        {(icon) => (
          <span class={["tp-strip__icon", { "is-danger": props.danger }]}>
            <MaterialIcon name={icon} size={20} />
          </span>
        )}
      </Show>
      <span class="tp-strip__text">{props.text}</span>
      <Show when={props.action}>
        <button
          class="tp-strip__action"
          type="button"
          disabled={props.disabled}
          onClick={() => props.onAction?.()}
        >
          {props.action}
        </button>
      </Show>
    </div>
  );
}

export function TerminalToolbarStatus(props: {
  state: TerminalPanelViewState;
  gatewayName: () => string;
}) {
  const transfer = () => {
    const progress = props.state.upload.progress();
    return progress && progress.tab.controller === props.state.activeTab?.controller
      ? progress
      : undefined;
  };
  const recoverable = (progress: NonNullable<ReturnType<typeof transfer>>) =>
    progress.state === "failed" && (progress.retryable || progress.canInsert);
  const transferText = (progress: NonNullable<ReturnType<typeof transfer>>) => {
    const file = progress.fileName;
    if (progress.state === "uploading") {
      return t("terminal.uploadingFile", {
        file,
        current: String(progress.current),
        total: String(progress.total),
      });
    }
    const { reason } = progress;
    if (reason && progress.completed === 0 && reason.includes(file)) {
      return reason;
    }
    const outcome =
      progress.completed === 0
        ? t("terminal.uploadFileFailed", { file })
        : progress.completed === 1
          ? t("terminal.uploadPartFailed", { done: progress.completedName, file })
          : t("terminal.uploadPartsFailed", { count: String(progress.completed), file });
    return reason ? `${outcome} ${reason}` : outcome;
  };
  const inputPaused = () => {
    const { activeTab, connected, error } = props.state;
    return (
      activeTab?.status !== "exited" &&
      (!connected || (!error && activeTab?.status === "live" && activeTab.controller.readOnly))
    );
  };
  return (
    <>
      <Show when={props.state.activeTab?.inputUncertain}>
        <p class="tp-toolbar__uncertain" role="status">
          {t("terminal.inputUncertain", {
            gateway: props.gatewayName() || t("terminal.inputUncertainGateway"),
          })}
        </p>
      </Show>
      <Show when={inputPaused()}>
        <StatusStrip
          icon="cloud_off"
          text={t("terminal.pausedShort")}
          action={props.state.connected ? undefined : t("terminal.reconnect")}
          onAction={props.state.onReconnect}
        />
      </Show>
      <Show when={props.state.connected && props.state.error}>
        {(error) => (
          <StatusStrip
            icon="error"
            danger
            text={error().text}
            action={error().retry ? t("common.retry") : undefined}
            onAction={() => error().retry?.()}
          />
        )}
      </Show>
      <Show when={transfer()}>
        {(progress) => (
          <div class="tp-toolbar__transfer">
            <StatusStrip
              icon={progress().state === "failed" ? "error" : undefined}
              danger={progress().state === "failed"}
              text={transferText(progress())}
              action={
                progress().state === "uploading"
                  ? t("common.cancel")
                  : progress().retryable
                    ? t("terminal.retryUpload")
                    : progress().canInsert
                      ? t("terminal.insertUploadedPaths")
                      : t("common.dismiss")
              }
              disabled={recoverable(progress()) && !props.state.connected}
              onAction={() => {
                const { upload } = props.state;
                if (!recoverable(progress())) {
                  upload.cancel();
                } else if (progress().retryable) {
                  upload.retry();
                } else {
                  upload.insertCompleted();
                }
              }}
            />
            <Show when={recoverable(progress())}>
              <button
                class="tp-strip__action"
                type="button"
                onClick={() => props.state.upload.cancel()}
              >
                {t("common.cancel")}
              </button>
            </Show>
          </div>
        )}
      </Show>
    </>
  );
}

export function TerminalToolbarEmpty(props: { state: TerminalPanelViewState }) {
  return (
    <div class="tp-toolbar-empty" role="status">
      <MaterialIcon name="terminal" size={36} />
      <h3>{t("terminal.noSessionsHeading")}</h3>
      <button
        class="tp-toolbar-empty__action"
        type="button"
        disabled={!props.state.connected}
        onClick={() => props.state.onNew()}
      >
        {t("terminal.newSession")}
      </button>
    </div>
  );
}
