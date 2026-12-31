import { For, Show, createMemo, createSignal, onSettled } from "solid-js";
import type { NativeTerminalHost } from "../../app/native-terminal-toolbar.ts";
import { registerTerminalEnglish } from "../../i18n/locales/en-terminal.ts";
import { elementRef } from "../../lib/reactive/element-ref.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { observeWindowResize } from "../../lib/reactive/window-resize.ts";
import type { TabFocus } from "../../lib/tabs.ts";
import { PanelTabStrip } from "../panel-tab-strip-solid.tsx";
import type { PanelTabStripTab } from "../panel-tab-strip-types.ts";
import { MaterialIcon, type MaterialIconName } from "../solid/material-icon.tsx";
import { PhoneSheet } from "../solid/phone-sheet.tsx";
import type { PopoverHandle } from "../solid/popover.tsx";
import type { TerminalPanelTab } from "./terminal-panel-tabs.tsx";
import type { TerminalPanelViewState } from "./terminal-panel-view-types.ts";

registerEnglishCatalog(registerTerminalEnglish);

const KEYBOARD_MIN_HEIGHT = 120;

function createKeyboardState() {
  const [open, setOpen] = createSignal(false);
  let width = 0;
  let tallest = 0;
  const measure = () => {
    if (window.innerWidth !== width) {
      width = window.innerWidth;
      tallest = 0;
    }
    tallest = Math.max(tallest, window.innerHeight);
    setOpen(tallest - window.innerHeight > KEYBOARD_MIN_HEIGHT);
  };
  onSettled(() => {
    measure();
    return observeWindowResize(window, measure);
  });
  return open;
}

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

function SheetRow(props: { icon: MaterialIconName; label: string; onClick: () => void }) {
  return (
    <button class="tp-sheet__row" type="button" onClick={() => props.onClick()}>
      <MaterialIcon name={props.icon} size={22} />
      <span>{props.label}</span>
    </button>
  );
}

export function terminalTabName(tab: TerminalPanelTab): string {
  return tab.folderName ?? t("terminal.title");
}

export function TerminalToolbar(props: {
  state: TerminalPanelViewState;
  tabs: PanelTabStripTab[];
  focusOwner: TabFocus;
  idPrefix: string;
  viewportId: string;
}) {
  const keyboardOpen = createKeyboardState();
  const [nativeHost, setNativeHost] = createSignal<NativeTerminalHost>({});
  const gatewayName = () => nativeHost().gatewayName ?? "";
  const [activeOutside, setActiveOutside] = createSignal(false);
  let sheet: PopoverHandle | undefined;
  let sessionsSheet: PopoverHandle | undefined;
  const sessionRows = new Map<string, HTMLElement>();
  let afterSheet: (() => void) | undefined;
  const sessions = createMemo(() => props.state.tabs.map((tab) => ({ ...tab })));
  const active = () => sessions().find((tab) => tab.id === props.state.activeId);
  const status = (tab: TerminalPanelTab) => toolbarStatus(tab, props.state.connected);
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
          <TabMark tab={session} active={selected} connected={props.state.connected} />
        ) : undefined,
      });
    });

  onSettled(() => {
    const { toolbar } = props.state;
    if (!toolbar) {
      return undefined;
    }
    toolbar.setVisible(true);
    const stops = [
      toolbar.onHost(setNativeHost),
      listen(window, "openclaw:native-file-back", (event) => {
        if (props.state.onCancelClose() || sheet?.hide() || sessionsSheet?.hide()) {
          event.preventDefault();
        }
      }),
    ];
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
        <h2 class="tp-toolbar__title">
          <Show
            when={props.state.tabs.length > 1}
            fallback={
              <Show when={active()} fallback={<span>{t("terminal.title")}</span>}>
                {(tab) => (
                  <>
                    <span>{terminalTabName(tab())}</span>
                    <TabMark tab={tab()} active connected={props.state.connected} />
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
              triggerAriaLabel={t("terminal.allSessionsCount", {
                count: String(props.state.tabs.length),
              })}
              trigger={
                <>
                  <span>
                    {activeOutside() && active()
                      ? terminalTabName(active()!)
                      : t("terminal.sessionCount", { count: String(props.state.tabs.length) })}
                  </span>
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
                      <small>{status(tab())}</small>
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
                  {[tab().shellName, gatewayName(), status(tab())].filter(Boolean).join(" · ")}
                </small>
                <small>{tab().cwd}</small>
              </div>
              <Show when={tab().status === "live"}>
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
              <Show when={props.state.tabs.length === 1 || tab().status === "exited"}>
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
