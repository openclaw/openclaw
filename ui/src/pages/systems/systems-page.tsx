import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { JSX } from "@solidjs/web";
import { Errored, For, Loading, Show, createEffect, createMemo, latest, onSettled } from "solid-js";
import { nativeEmbedHost } from "../../app/native-web-chrome.ts";
import { openDesktopFocus } from "../../components/desktop/desktop-focus-window.ts";
import { DESKTOP_PANEL_TOGGLE_EVENT } from "../../components/panel-toggle-contract.ts";
import { HubPageHeader } from "../../components/solid/hub-page-header.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import { SettingsWorkspace } from "../../components/solid/settings-workspace.tsx";
import { registerSystemsEnglish } from "../../i18n/locales/en-systems.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { formatTimeAgo } from "../../lib/format.ts";
import { projectRuntimeConfig } from "../../lib/reactive/domain-capabilities.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { projectOwner } from "../../lib/reactive/projection.ts";
import { isSshMachine, systemKindLabel, systemName, systemStatus } from "./systems-format.ts";
import { SystemsMachinePage } from "./systems-machine.tsx";
import { FleetOverview, FleetSkeleton } from "./systems-overview.tsx";
import { createSystemsRead } from "./systems-read.ts";
import { SystemsInventory } from "./systems-sidebar.tsx";
import { SYSTEMS_OVERVIEW_ID, type Systems } from "./systems-state.ts";
import { SYSTEMS_RANGES } from "./systems-telemetry.ts";
import "../../styles/systems.css";

registerEnglishCatalog(registerSystemsEnglish);

const REFRESH_MS = 15_000;

export function SystemsPage(props: { controller: Systems; presented: boolean }) {
  let desktopPanel: HTMLElementTagNameMap["openclaw-desktop-panel"] | undefined;
  const source = createMemo(() => props.controller);
  const isPresented = createMemo(() => props.presented);
  const projection = createMemo(() => projectOwner(source(), (value) => value));
  const config = createMemo(() => projectRuntimeConfig(source().context.runtimeConfig));
  const controller = () => {
    config().revision();
    return projection().read();
  };
  const inventoryRead = createSystemsRead(() => controller().inventoryRead);
  createEffect(
    () => ({ controller: source(), presented: isPresented() }),
    ({ controller: active, presented }) => {
      active.setPresented(presented);
      return () => active.setPresented(false);
    },
  );
  onSettled(() => {
    const tick = () => {
      const active = controller();
      if (!props.presented) {
        return;
      }
      if (active.needsInventoryRefresh()) {
        void active.refresh();
      } else {
        void active.refreshTelemetry();
      }
    };
    let timer: ReturnType<typeof setInterval> | undefined;
    const visibility = () => {
      if (document.visibilityState === "hidden") {
        clearInterval(timer);
        timer = undefined;
      } else if (timer === undefined) {
        timer = setInterval(tick, REFRESH_MS);
        tick();
      }
    };
    const desktopToggle = (event: Event) => {
      const active = controller();
      if (!props.presented || !active.current() || !(event instanceof CustomEvent)) {
        return;
      }
      const detail = isRecord(event.detail) ? event.detail : {};
      const environmentId =
        typeof detail.environmentId === "string" ? detail.environmentId : undefined;
      event.preventDefault();
      event.stopImmediatePropagation();
      if (desktopPanel && (detail.open === false || environmentId === active.state.selectedId)) {
        desktopPanel.handleToggleRequest(event);
      } else if (detail.open === false) {
        active.updatePresentation({ screenOpen: false });
      } else if (environmentId) {
        active.select(environmentId);
        active.updatePresentation({ screenOpen: true });
        if (!active.state.rows.some((row) => row.environment.id === environmentId)) {
          void active.refresh();
        }
      }
    };
    const nativeBack = (event: Event) => {
      const active = controller();
      if (props.presented && active.current() && !active.overviewSelected()) {
        event.preventDefault();
        active.select(SYSTEMS_OVERVIEW_ID);
      }
    };
    if (document.visibilityState !== "hidden") {
      timer = setInterval(tick, REFRESH_MS);
    }
    const stopVisibility = listen(document, "visibilitychange", visibility);
    const stopToggle = listen(window, DESKTOP_PANEL_TOGGLE_EVENT, desktopToggle);
    const stopNativeBack = listen(window, "openclaw:native-file-back", nativeBack);
    return () => {
      clearInterval(timer);
      stopVisibility();
      stopToggle();
      stopNativeBack();
    };
  });
  return (
    <openclaw-systems-page>
      <Show
        when={controller().current()}
        fallback={
          <p class="systems-state" role="status">
            {t("systems.loading")}
          </p>
        }
      >
        <SystemsWorkspace
          controller={controller()}
          inventoryRead={inventoryRead}
          presented={props.presented}
          onDesktopPanel={(panel) => {
            desktopPanel = panel;
          }}
        />
      </Show>
    </openclaw-systems-page>
  );
}

function RangeControl(props: { controller: Systems }) {
  return (
    <div
      class="settings-segmented settings-segmented--compact"
      role="group"
      aria-label={t("systems.range")}
    >
      <For each={SYSTEMS_RANGES}>
        {(range) => (
          <button
            type="button"
            class={[
              "settings-segmented__btn systems-num",
              { "settings-segmented__btn--active": props.controller.state.range === range.id },
            ]}
            aria-pressed={props.controller.state.range === range.id ? "true" : "false"}
            onClick={() => props.controller.setRange(range.id)}
          >
            {t(`systems.ranges.${range.id}`)}
          </button>
        )}
      </For>
    </div>
  );
}

function SystemsWorkspace(props: {
  controller: Systems;
  inventoryRead: ReturnType<typeof createSystemsRead>;
  presented: boolean;
  onDesktopPanel: (panel: HTMLElementTagNameMap["openclaw-desktop-panel"] | undefined) => void;
}) {
  const controller = () => props.controller;
  const row = () => controller().selected();
  const overview = () => controller().overviewSelected();
  const inventoryKnown = () => controller().state.inventory !== null;
  const listsDevices = nativeEmbedHost()?.platform === "android";
  const loadingOverview = () => !listsDevices && overview() && controller().connecting();
  const toggleScreen = () => {
    if (listsDevices) {
      openDesktopFocus(controller().context.basePath, controller().state.selectedId);
    } else {
      controller().updatePresentation({ screenOpen: !controller().state.screenOpen });
    }
  };
  const readStatus = () => {
    latest(props.inventoryRead.read);
    return null;
  };
  const auxiliaryErrors = () => Object.values(controller().state.inventory?.errors ?? {});
  const now = () => {
    void controller().state.rows;
    void controller().telemetryHistory("gateway");
    return Date.now();
  };
  const title = () =>
    overview() || !inventoryKnown()
      ? t("systems.overview")
      : row()
        ? systemName(row()!)
        : t("systems.missingTitle");
  const subtitle = (): JSX.Element => {
    if (!controller().connected() && !loadingOverview()) {
      return t("systems.offlineGateway");
    }
    if (overview()) {
      return (
        <span class="systems-subtitle">
          <i
            class="systems-dot"
            data-status={loadingOverview() ? undefined : "available"}
            aria-hidden="true"
          />
          {loadingOverview() ? t("connection.connecting") : t("systems.liveHint")}
        </span>
      );
    }
    const selected = row();
    if (!selected) {
      return inventoryKnown() ? t("systems.missingHint") : "";
    }
    if (isSshMachine(selected)) {
      return t("systems.sshCommands");
    }
    const observed =
      selected.environment.id === "gateway"
        ? controller().sampledAtMs()
        : (selected.node?.hostStats?.updatedAtMs ?? null);
    return (
      <span class="systems-subtitle">
        <i class="systems-dot" data-status={selected.environment.status} aria-hidden="true" />
        {systemStatus(selected)}
        <Show when={observed !== null}>
          {" · "}
          {t("systems.sampled", { time: formatTimeAgo(now() - observed!) })}
        </Show>
        <span class="systems-subtitle__kind">{systemKindLabel(selected)}</span>
      </span>
    );
  };
  return (
    <>
      <HubPageHeader
        active="systems"
        class="sessions-hub-header"
        title={title()}
        subtitle={subtitle()}
        actions={
          <Show
            when={
              loadingOverview() ||
              (controller().connected() && (!inventoryKnown() || overview() || row()))
            }
          >
            <div class="systems-actions">
              <RangeControl controller={controller()} />
              <Show when={!overview() && controller().canViewScreen(row())}>
                <button
                  type="button"
                  class="btn btn--sm systems-focus"
                  aria-pressed={controller().state.screenOpen ? "true" : "false"}
                  onClick={toggleScreen}
                >
                  <Icon name="monitor" />
                  {t(controller().state.screenOpen ? "systems.hideScreen" : "systems.viewScreen")}
                </button>
              </Show>
            </div>
          </Show>
        }
      />
      <SettingsWorkspace>
        <section class="systems-workspace" aria-label={t("systems.title")}>
          <Show when={props.inventoryRead.receipt()} keyed>
            {(receipt) => (
              <Errored
                fallback={(error) => (
                  <div class="systems-callout systems-callout--error" role="alert">
                    {formatUiError(error())}
                    <button
                      type="button"
                      class="btn btn--sm"
                      onClick={() => void controller().refresh("manual")}
                      disabled={props.inventoryRead.pending()}
                    >
                      {t("common.retry")}
                    </button>
                  </div>
                )}
              >
                <Loading on={receipt}>{readStatus()}</Loading>
              </Errored>
            )}
          </Show>
          {auxiliaryErrors().length ? (
            <details class="systems-callout">
              <summary>{t("systems.errors")}</summary>
              <For each={auxiliaryErrors()}>{(error) => <p>{error}</p>}</For>
            </details>
          ) : null}
          <Show
            when={inventoryKnown()}
            fallback={
              <Show
                when={controller().connected() || loadingOverview()}
                fallback={<p class="systems-state">{t("systems.offlineGateway")}</p>}
              >
                <FleetSkeleton controller={controller()} compact={listsDevices || !overview()} />
              </Show>
            }
          >
            <Show
              when={!overview()}
              fallback={
                listsDevices ? (
                  <SystemsInventory controller={controller()} inPage />
                ) : (
                  <FleetOverview controller={controller()} now={now()} />
                )
              }
            >
              <Show
                when={row()}
                fallback={
                  <div class="systems-state" role="status">
                    <h2>{t("systems.missingTitle")}</h2>
                    <p>{t("systems.missingHint")}</p>
                    <button
                      type="button"
                      class="btn btn--sm systems-focus"
                      onClick={() => controller().select("overview")}
                    >
                      {t("systems.backToOverview")}
                    </button>
                  </div>
                }
              >
                {(selected) => (
                  <SystemsMachinePage
                    controller={controller()}
                    row={selected()}
                    now={now()}
                    presented={props.presented}
                    loading={props.inventoryRead.pending()}
                    onDesktopPanel={props.onDesktopPanel}
                  />
                )}
              </Show>
            </Show>
          </Show>
        </section>
      </SettingsWorkspace>
    </>
  );
}
