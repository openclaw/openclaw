import { isRecord } from "@openclaw/normalization-core/record-coerce";
import {
  Errored,
  For,
  Loading,
  Repeat,
  Show,
  action,
  createEffect,
  createMemo,
  createOptimistic,
  latest,
  onSettled,
} from "solid-js";
import { hostDesktopSetupCopy } from "../../components/desktop/host-desktop-setup.ts";
import { DESKTOP_PANEL_TOGGLE_EVENT } from "../../components/panel-toggle-contract.ts";
import "../../components/desktop/desktop-panel-solid.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import { registerSystemsEnglish } from "../../i18n/locales/en-systems.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { handleNavigationClick } from "../../lib/navigation-click.ts";
import { projectRuntimeConfig } from "../../lib/reactive/domain-capabilities.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { projectOwner } from "../../lib/reactive/projection.ts";
import { resolveSessionDisplayName } from "../../lib/session-display.ts";
import {
  resolveSessionNavigationAgentId,
  resolveSessionPreferredFace,
  sessionNavigationTarget,
} from "../../lib/sessions/route-navigation.ts";
import {
  isUiGlobalSessionKey,
  resolveUiConfiguredMainKey,
} from "../../lib/sessions/session-key.ts";
import { SystemsBackups } from "./systems-backups.tsx";
import { indexSystemsAttachedSessions, type SystemsInventoryRow } from "./systems-data.ts";
import { SystemMeasurements } from "./systems-measurements.tsx";
import { createSystemsRead } from "./systems-read.ts";
import { systemKindLabel, systemName, systemPlatform, systemStatus } from "./systems-sidebar.tsx";
import type { Systems } from "./systems-state.ts";
import "../../styles/systems.css";

registerEnglishCatalog(registerSystemsEnglish);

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
  // The systems owner starts and parks its Gateway polling with page visibility.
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
      const needsInventory = active.needsInventoryRefresh();
      if (needsInventory) {
        void active.refresh();
      } else if (active.statsVisible() || active.state.showDetails) {
        void active.refreshTelemetry();
      }
      if ((!active.selected() || active.state.selectedId === "gateway") && !needsInventory) {
        void active.refreshBackups();
      }
    };
    let timer: ReturnType<typeof setInterval> | undefined;
    const visibility = () => {
      if (document.visibilityState === "hidden") {
        clearInterval(timer);
        timer = undefined;
      } else if (timer === undefined) {
        timer = setInterval(tick, 15_000);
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
      if (detail.open === false || environmentId === active.state.selectedId) {
        desktopPanel?.handleToggleRequest(event);
      } else if (environmentId) {
        active.select(environmentId);
        if (!active.state.rows.some((row) => row.environment.id === environmentId)) {
          void active.refresh();
        }
      }
    };
    if (document.visibilityState !== "hidden") {
      timer = setInterval(tick, 15_000);
    }
    const stopVisibility = listen(document, "visibilitychange", visibility);
    const stopToggle = listen(window, DESKTOP_PANEL_TOGGLE_EVENT, desktopToggle);
    return () => {
      clearInterval(timer);
      stopVisibility();
      stopToggle();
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

function SystemsDetails(props: { controller: Systems; row?: SystemsInventoryRow }) {
  const controller = () => props.controller;
  const related = createMemo(() => props.row?.sessions);
  const attachmentIds = createMemo(() => props.row?.environment.worker?.attachedSessionIds);
  const hasLiveRoster = createMemo(() => !controller().context.sessions.state.resultCached);
  const attachedSessions = createMemo(() =>
    hasLiveRoster() ? indexSystemsAttachedSessions(attachmentIds(), related()) : undefined,
  );
  const navigation = createMemo(() => {
    const context = controller().context;
    return {
      basePath: context.basePath,
      fallbackAgentId: resolveSessionNavigationAgentId(context),
      mainKey: resolveUiConfiguredMainKey({
        agentsList: context.agents.state.agentsList,
        hello: context.gateway.snapshot.hello,
      }),
    };
  });
  let panel!: HTMLElement;
  onSettled(() => {
    const opener = document.activeElement;
    panel.focus();
    return () => {
      if (panel.contains(document.activeElement) && opener instanceof HTMLElement) {
        opener.focus();
      }
    };
  });
  return (
    <aside
      ref={(element) => (panel = element)}
      class="systems-details"
      tabindex={-1}
      aria-label={t("systems.details")}
    >
      <header>
        <h2>{t("systems.details")}</h2>
        <button
          class="systems-icon-button systems-focus"
          aria-label={t("systems.closeDetails")}
          onClick={() =>
            controller().updatePresentation({ showDetails: !controller().state.showDetails })
          }
        >
          <Icon name="x" />
        </button>
      </header>
      <Show when={props.row}>
        {(row) => {
          const environment = () => row().environment;
          return (
            <>
              <dl>
                <dt>{t("systems.identifier")}</dt>
                <dd>{environment().id}</dd>
                <dt>{t("systems.status")}</dt>
                <dd>{controller().connected() ? systemStatus(row()) : t("systems.offline")}</dd>
                <dt>{t("systems.platform")}</dt>
                <dd>{systemPlatform(row()) ?? t("systems.unknown")}</dd>
              </dl>
              <h3>{t("systems.telemetry")}</h3>
              <SystemMeasurements row={row()} controller={controller()} />
              <h3>{t("systems.relatedSessions")}</h3>
              <p class="systems-detail-hint">{t("systems.relatedHint")}</p>
              {row().sessions.length ? (
                <For each={related()}>
                  {(relation) => {
                    const session = relation.session;
                    const face = resolveSessionPreferredFace(session);
                    const target = () => {
                      const options = {
                        face,
                        sessionKey: session.key,
                        preferenceDerivedFace: true,
                      };
                      // Only the unqualified global key needs the shared owner-scope check.
                      return isUiGlobalSessionKey(session.key)
                        ? sessionNavigationTarget({ ...options, context: controller().context })
                        : sessionNavigationTarget({ ...options, ...navigation(), row: session });
                    };
                    return (
                      <a
                        class="systems-session-link"
                        href={target().href}
                        onClick={(event: MouseEvent) =>
                          handleNavigationClick(event, () => {
                            controller().context.navigate(face, target().options);
                          })
                        }
                      >
                        <strong class="systems-session-link__title">
                          {resolveSessionDisplayName(session.key, session)}
                        </strong>
                        <span class="muted">{t("systems.relations." + relation.kind)}</span>
                      </a>
                    );
                  }}
                </For>
              ) : (
                <p class="systems-detail-hint">{t("systems.noRelatedSessions")}</p>
              )}
              {attachmentIds()?.length ? (
                <>
                  <h3>{t("systems.attachedSessions")}</h3>
                  <p class="systems-detail-hint">{t("systems.attachedHint")}</p>
                  <ul>
                    <For each={attachmentIds()}>
                      {(id) => {
                        const label = () => {
                          const session = attachedSessions()?.get(id);
                          return session ? resolveSessionDisplayName(session.key, session) : id;
                        };
                        return <li>{label()}</li>;
                      }}
                    </For>
                  </ul>
                </>
              ) : null}
              <h3>{t("systems.capabilities")}</h3>
              <div class="systems-capabilities">
                <For each={environment().capabilities ?? []}>
                  {(capability) => <span>{capability}</span>}
                </For>
              </div>
            </>
          );
        }}
      </Show>
      {controller().connected() && (!props.row || props.row.environment.id === "gateway") ? (
        <SystemsBackups controller={controller()} />
      ) : null}
    </aside>
  );
}

function HostDesktopSetup(props: {
  controller: Systems;
  row: SystemsInventoryRow;
  loading: boolean;
}) {
  const controller = () => props.controller;
  const row = () => props.row;
  const setup = () => row()!.environment.desktopSetup;
  const enabled = () => controller().hostDesktopEnabled();
  const isMac = () => systemPlatform(row())?.startsWith("macOS") === true;
  const ready = () => setup()?.state === "ready" || setup()?.state === "managed";
  const copy = () => hostDesktopSetupCopy(setup()?.state, isMac(), enabled());
  const [enabling, setEnabling] = createOptimistic(false);
  const presentEnable = action(function* (
    operation: NonNullable<ReturnType<Systems["enableHostDesktop"]>>,
  ) {
    setEnabling(true);
    yield Promise.race([operation.completion, operation.retired]);
  });
  const enable = async () => {
    const operation = controller().enableHostDesktop();
    if (!operation) {
      return;
    }
    // Let the owner's admission publish before starting its optimistic presentation.
    await Promise.resolve();
    await presentEnable(operation);
  };
  return (
    <div class="systems-state" role="status">
      <span class="systems-state__icon" aria-hidden="true">
        <Icon name="monitor" />
      </span>
      <h2>{t(copy().title)}</h2>
      <p>{t(copy().hint)}</p>
      {setup()?.state === "unsupported" && setup()!.detail ? <p>{setup()!.detail}</p> : null}
      {controller().state.desktopSetupError ? (
        <p class="systems-callout--error" role="alert">
          {controller().state.desktopSetupError}
        </p>
      ) : null}
      {!enabled() && ready() ? (
        <>
          <button
            class="btn primary systems-text-button systems-focus"
            disabled={
              enabling() || controller().desktopSetupBusy() || !controller().canEnableHostDesktop()
            }
            onClick={() => void enable()}
          >
            {t(enabling() ? "systems.desktopSetupEnabling" : "systems.enableDesktopAccess")}
          </button>
          <p>
            {t(
              controller().context.runtimeConfig.canPatch === true
                ? "systems.desktopSetupApplyHint"
                : "systems.desktopSetupAdminHint",
            )}
          </p>
        </>
      ) : null}
      {!enabled() && !ready() ? (
        <button
          class="systems-text-button systems-focus"
          disabled={props.loading || !controller().connected()}
          onClick={() => void controller().refresh("manual")}
        >
          {t("systems.desktopSetupCheckAgain")}
        </button>
      ) : null}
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
  const inventoryKnown = () => controller().state.inventory !== null;
  const initialInventoryPending = () => !inventoryKnown() && props.inventoryRead.pending();
  const readStatus = () => {
    latest(props.inventoryRead.read);
    return null;
  };
  const canView = () =>
    Boolean(
      row()?.environment.desktop &&
      row()!.environment.status === "available" &&
      controller().desktopAvailable() &&
      props.presented,
    );
  const title = () => (row() ? systemName(row()!) : t("systems.select"));
  const auxiliaryErrors = () => Object.values(controller().state.inventory?.errors ?? {});
  const emptyTitle = () =>
    !controller().connected()
      ? t("systems.offlineGateway")
      : initialInventoryPending()
        ? t("systems.loading")
        : controller().state.selectedId && !row()
          ? t("systems.missingTitle")
          : !row()
            ? t("systems.select")
            : row()!.environment.status !== "available"
              ? row()!.environment.status === "unavailable"
                ? t("systems.offlineTitle")
                : systemStatus(row()!)
              : !row()!.environment.desktop
                ? t("systems.noDesktopTitle")
                : t("systems.accessTitle");
  const emptyHint = () =>
    controller().state.selectedId && !row()
      ? t("systems.missingHint")
      : !row()
        ? t("systems.selectHint")
        : row()!.environment.status !== "available"
          ? t("systems.offlineHint")
          : !row()!.environment.desktop
            ? t(
                row()!.environment.id === "gateway"
                  ? "systems.noHostDesktopHint"
                  : "systems.noDesktopHint",
              )
            : t(
                controller().desktopAccessDenied()
                  ? "systems.desktopAccessRequired"
                  : "systems.accessHint",
              );
  const backups = () =>
    controller().connected() && (!row() || row()!.environment.id === "gateway") ? (
      <SystemsBackups
        controller={controller()}
        onDetails={() => controller().updatePresentation({ showDetails: true })}
      />
    ) : null;
  const Desktop = () => {
    let panel!: HTMLElementTagNameMap["openclaw-desktop-panel"];
    onSettled(() => {
      props.onDesktopPanel(panel);
      return () => props.onDesktopPanel(undefined);
    });
    return (
      <openclaw-desktop-panel
        ref={(element) => (panel = element)}
        embedded
        data-chat-autotype-exempt
        prop:client={controller().context.gateway.snapshot.client}
        prop:available={controller().desktopAvailable()}
        prop:presented={props.presented}
        prop:workspaceControls={true}
        prop:suppliedEnvironments={controller().state.inventory?.environments ?? []}
        prop:requestedSource={row()!.environment.id}
        prop:basePath={controller().context.basePath}
      />
    );
  };
  return (
    <section class="systems-workspace" aria-label={t("systems.title")}>
      <header class="systems-toolbar">
        <div
          class="systems-heading"
          style={{ visibility: inventoryKnown() ? undefined : "hidden" }}
        >
          <h1 class="page-title">{title()}</h1>
          <span class="systems-heading__facts" data-status={row()?.environment.status}>
            {row() ? <i class="systems-machine__dot" aria-hidden="true" /> : null}
            {row()
              ? [systemKindLabel(row()!), systemPlatform(row()!)].filter(Boolean).join(" · ")
              : t("systems.selectHint")}
          </span>
        </div>
        <select
          class="settings-select systems-mobile-picker"
          aria-label={t("systems.select")}
          title={row() ? systemName(row()!) : undefined}
          onChange={(event) => controller().select(event.currentTarget.value)}
        >
          <option value="" disabled selected={!row()}>
            {t("systems.select")}
          </option>
          <For each={controller().state.rows}>
            {(entry) => (
              <option
                value={entry.environment.id}
                title={systemName(entry)}
                selected={entry.environment.id === controller().state.selectedId}
              >
                {systemName(entry)}
              </option>
            )}
          </For>
        </select>
        <button
          class="systems-icon-button systems-focus"
          title={t(controller().statsVisible() ? "systems.hideStats" : "systems.stats")}
          aria-label={t(controller().statsVisible() ? "systems.hideStats" : "systems.stats")}
          aria-pressed={controller().statsVisible() ? "true" : "false"}
          onClick={() => {
            const show = !controller().statsVisible();
            controller().updatePresentation({ showStats: show });
            if (show) {
              // Hidden stats aren't polled, so revealing them must not show an old sample.
              void controller().refreshTelemetry();
            }
          }}
        >
          <Icon name="activity" />
        </button>
        <button
          class="systems-icon-button systems-focus"
          title={t("systems.details")}
          aria-label={t("systems.details")}
          aria-pressed={controller().state.showDetails ? "true" : "false"}
          onClick={() =>
            controller().updatePresentation({ showDetails: !controller().state.showDetails })
          }
        >
          <Icon name="panelRightOpen" />
        </button>
      </header>
      <div
        class={["systems-overview", { "systems-overview--compact": !controller().statsVisible() }]}
        role="region"
        aria-label={`${t("systems.telemetry")} / ${t("systems.backups.title")}`}
        tabindex={0}
      >
        <Show when={props.inventoryRead.receipt()} keyed>
          {(receipt) => (
            <Errored
              fallback={(error) => (
                <div class="systems-callout systems-callout--error" role="alert">
                  {formatUiError(error())}
                  <button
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
        {controller().statsVisible() ? (
          <div
            class={[
              "systems-overview__telemetry",
              { "systems-overview__telemetry--collapsed": controller().state.healthCollapsed },
            ]}
          >
            <Show
              when={row()}
              fallback={
                <Show when={initialInventoryPending()} fallback={backups()}>
                  <div class="systems-metrics">
                    <div class="systems-vitals">
                      <Repeat count={3}>
                        {() => <div class="systems-vital skeleton" aria-hidden="true" />}
                      </Repeat>
                      {backups()}
                    </div>
                    <div class="systems-metrics-caption" />
                  </div>
                </Show>
              }
            >
              {(selected) => (
                <SystemMeasurements
                  row={selected()}
                  controller={controller()}
                  summary
                  onDetails={() => controller().updatePresentation({ showDetails: true })}
                  cards={backups()}
                  collapsed={controller().state.healthCollapsed}
                  onCollapsedChange={(collapsed) => controller().setHealthCollapsed(collapsed)}
                />
              )}
            </Show>
          </div>
        ) : (
          backups()
        )}
      </div>
      <div class="systems-body">
        <div class="systems-desktop">
          {canView() && row() ? (
            <Desktop />
          ) : row()?.environment.id === "gateway" &&
            controller().connected() &&
            row()!.environment.status === "available" &&
            (row()!.environment.desktopSetup ||
              (row()!.environment.desktop &&
                controller().hostDesktopEnabled() &&
                controller().context.runtimeConfig.canPatch === true)) ? (
            <HostDesktopSetup
              controller={controller()}
              row={row()!}
              loading={props.inventoryRead.pending()}
            />
          ) : (
            <div
              class="systems-state"
              role="status"
              style={{
                visibility: controller().connected() && !inventoryKnown() ? "hidden" : undefined,
              }}
            >
              <span class="systems-state__icon" aria-hidden="true">
                <Icon name="monitor" />
              </span>
              <h2>{emptyTitle()}</h2>
              {controller().connected() ? <p>{emptyHint()}</p> : null}
              {row() ? (
                <button
                  class="systems-text-button systems-focus"
                  onClick={() =>
                    controller().updatePresentation({
                      showDetails: !controller().state.showDetails,
                    })
                  }
                >
                  {t("systems.details")}
                </button>
              ) : null}
            </div>
          )}
        </div>
        {controller().state.showDetails ? (
          <SystemsDetails controller={controller()} row={row()} />
        ) : null}
      </div>
    </section>
  );
}
