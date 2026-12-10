import type { ClosedPermanentPortal, PortalSummary } from "@openclaw/gateway-protocol";
import type { JSX } from "@solidjs/web";
import {
  Errored,
  For,
  Loading,
  Show,
  createMemo,
  createUniqueId,
  latest,
  onCleanup,
  onSettled,
  useContext,
} from "solid-js";
import { ShellLayoutBoundary, ShellLayoutProvider } from "../../app/shell-layout-traits-solid.tsx";
import type { PortalPanelToggleDetail } from "../../components/panel-toggle-contract.ts";
import { HubPageHeader } from "../../components/solid/hub-page-header.tsx";
import { IconButton } from "../../components/solid/icon-button.tsx";
import { Icon } from "../../components/solid/icon.tsx";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { Menu } from "../../components/solid/menu.tsx";
import { PanelEmptyState } from "../../components/solid/panel-empty-state.tsx";
import { registerPortalsEnglish } from "../../i18n/locales/en-portals.ts";
import { copyToClipboard } from "../../lib/clipboard.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { registerPortalsSidebarSource } from "../../lib/portals-sidebar-source.ts";
import {
  findClosedPermanentPortal,
  permanentPortalKey,
  portalPinKey,
  portalSidebarEntry,
} from "../../lib/portals/portal-directory.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { listen } from "../../lib/reactive/listener.ts";
import { defineSolidBridge, type SolidBridgeElement } from "../../lib/solid-bridge.ts";
import { showToast } from "../../lib/toast.ts";
import { PendingEnvironment, PortalProbeLoading } from "./portals-read-states.tsx";
import { portalsRouteSearch, readPortalsRoute } from "./portals-route-search.ts";
import { createPortals, type PortalsModel, type PortalsPresentation } from "./portals-state.ts";
import sessionPanelRailStyles from "../../styles/session-panel-rail.css?inline";
import portalStyles from "./portals.css?inline";

registerEnglishCatalog(registerPortalsEnglish);
const PORTAL_FRAME_SANDBOX =
  "allow-forms allow-popups allow-popups-to-escape-sandbox allow-same-origin allow-scripts";
export type PortalsPageProps = PortalsPresentation & { mobile?: boolean };

type PortalsPageMethods = { handleToggleRequest(event: Event): void };
type PortalsPageElement = SolidBridgeElement<PortalsPageProps, PortalsPageMethods>;
const owners = new WeakMap<HTMLElement, PortalsModel>();

function PortalsPageContent(props: PortalsPageProps, host: PortalsPageElement) {
  const model = createPortals(useApplication(), () => host);
  onSettled(() => (host.embedded ? undefined : registerPortalsSidebarSource(model)));
  owners.set(host, model);
  onCleanup(() => owners.delete(host));
  return (
    <>
      <style>{`${sessionPanelRailStyles}\n${portalStyles}`}</style>
      <Show when={model.state().previewEpoch} keyed>
        {(_previewEpoch) => <PortalContent model={model} mobile={props.mobile} />}
      </Show>
    </>
  );
}

function EmptyState(props: { model: PortalsModel; mobile?: boolean }) {
  const application = useApplication();
  const requested = () =>
    props.model.presentation().requestedPortalId ?? props.model.presentation().routePortalId;
  const state = () => props.model.state();
  return (
    <Show
      when={
        props.model.presentation().embedded &&
        state().loaded &&
        state().portalListSupported &&
        !state().error &&
        (!state().connected || state().canReadPortalState) &&
        (!props.mobile || !props.model.presentation().requestedPortalId)
      }
      fallback={
        <section class="portals-empty" role="status" aria-live="polite">
          <Show
            when={state().connected && !state().canReadPortalState}
            fallback={
              <>
                <Show
                  when={!state().loaded && !state().connected}
                  fallback={
                    <PanelEmptyState
                      icon={<Icon name="portals" />}
                      heading={t(requested() ? "portalsPage.unavailable" : "portalsPage.emptyHint")}
                      description=""
                      details={
                        <Show when={!requested()}>
                          <div class="portals-empty__prompts">
                            <span>{t("portalsPage.promptShow")}</span>
                            <span>{t("portalsPage.promptStart")}</span>
                            <span>{t("portalsPage.promptMakeAvailable")}</span>
                          </div>
                        </Show>
                      }
                      action={
                        props.model.presentation().routePortalId ? (
                          <button
                            type="button"
                            class="btn"
                            aria-label={t("portalsPage.restore")}
                            onClick={() => application.replace("portals", { search: "" })}
                          >
                            {t("portalsPage.restore")}
                          </button>
                        ) : undefined
                      }
                    />
                  }
                >
                  <div class="portals-empty__title">{t("portalsPage.loading")}</div>
                </Show>
                <Show when={!state().portalListSupported}>
                  <div class="portals-empty__note">{t("portalsPage.unsupported")}</div>
                </Show>
                <Show when={state().error}>
                  <InlineAlert tone="danger" role="none">
                    {state().error}
                  </InlineAlert>
                </Show>
              </>
            }
          >
            <div class="portals-empty__note">{t("portalsPage.readPermissionDenied")}</div>
          </Show>
        </section>
      }
    >
      <PanelEmptyState
        presentation={props.mobile ? "mobile" : "desktop"}
        icon={<Icon name="panelsTopLeft" />}
        heading={t(
          props.model.presentation().requestedPortalId
            ? "portalsPage.embeddedUnavailableTitle"
            : "portalsPage.embeddedEmptyTitle",
        )}
        description={t(
          props.model.presentation().requestedPortalId
            ? "portalsPage.embeddedUnavailableBody"
            : "portalsPage.embeddedEmptyBody",
        )}
      />
    </Show>
  );
}

/** Mounted only while expanded: Escape restores the list unless the focused app or a menu claims it. */
function ExpandedKeys(props: { onRestore: () => void }) {
  onSettled(() =>
    // A key typed inside the cross-origin frame stays with the app; the restore button stays reachable.
    listen(document, "keydown", (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) {
        event.preventDefault();
        props.onRestore();
      }
    }),
  );
  return null;
}

function PortalPreview(props: {
  model: PortalsModel;
  portal: PortalSummary;
  mobile?: boolean;
  expanded?: boolean;
  onExpand?: (next: boolean) => void;
  pinned?: boolean;
  onTogglePin?: () => void;
}) {
  const state = () => props.model.state();
  const embedded = () => props.model.presentation().embedded;
  const desktop = () => embedded() && !props.mobile;
  const menuId = createUniqueId();
  let originLabel: HTMLSpanElement | undefined;
  onSettled(() => {
    const label = originLabel;
    if (!label) {
      return undefined;
    }
    const update = () =>
      label.toggleAttribute("data-overflow", label.scrollWidth > label.clientWidth);
    const observer = new ResizeObserver(update);
    observer.observe(label);
    if (label.firstElementChild) {
      observer.observe(label.firstElementChild);
    }
    update();
    return () => observer.disconnect();
  });
  const portalUrl = () => props.portal.url ?? "";
  const previewError = () => state().error ?? state().closeFailures.get(props.portal.id);
  const closeDisabled = () =>
    !state().canClosePortal || state().closingPortalIds.has(props.portal.id);
  const origin = () => new URL(props.portal.publicUrl).origin;
  const canLaunch = () => Boolean(props.portal.tokenQuery && portalUrl());
  const displayUrl = () => {
    if (!portalUrl()) {
      return "";
    }
    const value = new URL(portalUrl());
    value.search = "";
    return value.href;
  };
  const frameKey = () => `${props.portal.id}\u0000${portalUrl()}`;
  const probeStatus = () =>
    state().portalProbeState?.key === frameKey() ? state().portalProbeState!.status : "probing";
  const probeRead = createMemo(() => {
    const probe = state().portalProbeState;
    return probe?.key === frameKey() ? probe : undefined;
  });
  const probeReady = createMemo(async () => {
    await probeRead()?.result;
  });
  const noticeKey = () =>
    probeStatus() === "new-tab-required"
      ? "newTabRequired"
      : probeStatus() === "ingress-required"
        ? "ingressRequired"
        : "unreachable";
  const needsNotice = () =>
    ["unreachable", "ingress-required", "new-tab-required"].includes(probeStatus());
  const embeddedNoticeKey = () =>
    probeStatus() === "new-tab-required"
      ? "embeddedNewTabRequired"
      : probeStatus() === "ingress-required"
        ? "embeddedIngressRequired"
        : "embeddedUnreachable";
  return (
    <section
      class="portals-preview"
      aria-label={props.expanded ? props.portal.title : undefined}
      data-expanded={props.expanded ? "" : undefined}
    >
      {/* A pinned portal is a page of its own: no bar, so no Escape shortcut back to the list. */}
      <Show when={props.expanded && !props.pinned}>
        <ExpandedKeys onRestore={() => props.onExpand?.(false)} />
      </Show>
      <Show when={embedded()}>
        <header
          class="session-panel-rail portals-embedded__header"
          data-presentation={props.mobile ? "mobile" : "desktop"}
        >
          <span class="portals-embedded__mark">
            <Icon name="panelsTopLeft" />
          </span>
          <div class="session-panel-rail__identity portals-embedded__identity">
            <span class="portals-embedded__name" title={props.portal.title}>
              <bdi>{props.portal.title}</bdi>
            </span>
            <span
              class="portals-embedded__origin"
              title={origin()}
              ref={(node) => (originLabel = node)}
            >
              <span>{origin()}</span>
            </span>
          </div>
          <div class="session-panel-rail__group">
            <Show when={!props.mobile}>
              <button
                class="session-panel-rail__button portals-embedded__action"
                type="button"
                aria-label={t("portalsPage.embeddedRefresh")}
                disabled={!canLaunch() || probeStatus() === "probing"}
                onClick={() => props.model.ensurePortalProbe(props.portal, true)}
              >
                <Icon name="refresh" />
              </button>
            </Show>
            <Menu
              id={`portal-${menuId}`}
              label={t("portalsPage.embeddedOptions")}
              trigger={<Icon name="moreHorizontal" />}
              triggerClass="session-panel-rail__button portals-embedded__action"
              placement="bottom-end"
              items={[
                ...(!props.mobile
                  ? [
                      {
                        id: "copy",
                        label: t("portalsPage.embeddedCopyLink"),
                        icon: <Icon name="copy" class="portals-embedded__menu-icon" />,
                      },
                    ]
                  : []),
                ...(props.onExpand
                  ? [
                      {
                        id: "expand",
                        label: t("portalsPage.expand", {
                          title: props.portal.title,
                        }),
                        icon: (
                          <Icon name="sessionPanelExpand" class="portals-embedded__menu-icon" />
                        ),
                        disabled: !canLaunch(),
                      },
                    ]
                  : []),
                {
                  id: "open",
                  label: t(
                    props.mobile ? "portalsPage.embeddedOpenBrowser" : "portalsPage.embeddedOpen",
                  ),
                  icon: <Icon name="externalLink" class="portals-embedded__menu-icon" />,
                  href: portalUrl(),
                  attributes: { target: "_blank", rel: "noopener noreferrer" },
                  disabled: !canLaunch(),
                },
                {
                  id: "close",
                  label: t(
                    props.portal.permanent
                      ? "portalsPage.embeddedClosePermanent"
                      : "portalsPage.embeddedClose",
                  ),
                  icon: <Icon name="x" class="portals-embedded__menu-icon" />,
                  disabled: closeDisabled(),
                },
              ]}
              onSelect={(item) => {
                if (item.id === "close") {
                  void props.model.closePortal(props.portal);
                }
                if (item.id === "expand") {
                  props.onExpand?.(true);
                }
                if (item.id === "copy") {
                  void copyToClipboard(props.portal.publicUrl).then((copied) =>
                    showToast({
                      severity: copied ? "success" : "error",
                      message: t(
                        copied ? "portalsPage.embeddedCopied" : "portalsPage.embeddedCopyFailed",
                      ),
                    }),
                  );
                }
              }}
            />
          </div>
        </header>
      </Show>
      {/* Expanded and pinned: only the app, edge to edge; the rail and the Portals page unpin it.
            Expanded and unpinned: title, Pin and the way back, nothing that closes the portal. */}
      <Show when={!embedded() && (props.expanded ? !props.pinned : canLaunch())}>
        <header class="portals-preview__header">
          <Show
            when={props.expanded}
            fallback={
              <a
                class="portals-preview__url"
                href={portalUrl()}
                target="_blank"
                rel="noopener noreferrer"
                title={displayUrl()}
              >
                <span>{displayUrl()}</span>
                <Icon name="externalLink" />
                <span class="sr-only">{t("portalsPage.openNewTab")}</span>
              </a>
            }
          >
            <span class="portals-preview__title" title={props.portal.title}>
              <bdi>{props.portal.title}</bdi>
            </span>
          </Show>
          <Show when={props.onTogglePin}>
            <IconButton
              class={["portals-preview__pin", { "portals-preview__pin--pinned": props.pinned }]}
              icon="pin"
              label={t(props.pinned ? "nav.unpin" : "nav.pin")}
              onClick={() => props.onTogglePin?.()}
            />
          </Show>
          <Show when={props.onExpand}>
            <IconButton
              class="portals-preview__expand"
              icon={props.expanded ? "sessionPanelRestore" : "sessionPanelExpand"}
              label={t(props.expanded ? "portalsPage.restore" : "portalsPage.expand", {
                title: props.portal.title,
              })}
              onClick={() => props.onExpand?.(!props.expanded)}
            />
          </Show>
          <Show when={!props.expanded}>
            <IconButton
              class="portals-preview__close"
              icon="x"
              label={t(
                props.portal.permanent
                  ? "portalsPage.closePermanentPortal"
                  : "portalsPage.closePortal",
                { title: props.portal.title },
              )}
              tooltip={false}
              disabled={closeDisabled()}
              onClick={() => void props.model.closePortal(props.portal)}
            />
          </Show>
        </header>
      </Show>
      <Show
        when={props.portal.tokenQuery && props.portal.url}
        fallback={
          <Show
            when={desktop()}
            fallback={
              <div class="portals-preview__notice" role="status">
                <div class="portals-preview__notice-title">
                  {t("portalsPage.writeAccessRequiredTitle")}
                </div>
                <p>{t("portalsPage.writeAccessRequiredBody")}</p>
              </div>
            }
          >
            <PanelEmptyState
              presentation="desktop"
              icon={<Icon name="lock" />}
              heading={t("portalsPage.writeAccessRequiredTitle")}
              description={t("portalsPage.embeddedWriteAccessBody")}
            />
          </Show>
        }
      >
        <Show when={previewError()}>
          <InlineAlert tone="danger" class="portals-preview__error" role="alert">
            {previewError()}
          </InlineAlert>
        </Show>
        <Show when={probeRead()} fallback={<PortalProbeLoading />}>
          <Loading on={probeRead()} fallback={<PortalProbeLoading />}>
            {probeReady()}
            <Show
              when={needsNotice()}
              fallback={
                <Show when={probeRead()} keyed>
                  {(_frameKey) => (
                    <iframe
                      class="portals-preview__frame"
                      src={portalUrl()}
                      title={t("portalsPage.previewTitle", {
                        title: props.portal.title,
                      })}
                      referrerpolicy="no-referrer"
                      sandbox={PORTAL_FRAME_SANDBOX}
                    />
                  )}
                </Show>
              }
            >
              <Show
                when={desktop()}
                fallback={
                  <div class="portals-preview__notice" role="status">
                    <div class="portals-preview__notice-title">
                      {t(`portalsPage.${noticeKey()}Title`)}
                    </div>
                    <p>{t(`portalsPage.${noticeKey()}Body`)}</p>
                    <a
                      class="portals-preview__notice-url"
                      href={portalUrl()}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      {displayUrl()}
                    </a>
                    <button
                      class="btn"
                      type="button"
                      onClick={() => props.model.ensurePortalProbe(props.portal, true)}
                    >
                      {t("portalsPage.retry")}
                    </button>
                  </div>
                }
              >
                <PanelEmptyState
                  presentation="desktop"
                  icon={<Icon name="panelsTopLeft" />}
                  heading={t(`portalsPage.${embeddedNoticeKey()}Title`)}
                  description={t(`portalsPage.${embeddedNoticeKey()}Body`)}
                  action={
                    <div
                      class="portals-embedded__recovery"
                      data-external-primary={probeStatus() === "new-tab-required" ? "" : undefined}
                    >
                      <button
                        class={["btn", { primary: probeStatus() !== "new-tab-required" }]}
                        type="button"
                        onClick={() => props.model.ensurePortalProbe(props.portal, true)}
                      >
                        <Icon name="refresh" />
                        {t("portalsPage.retry")}
                      </button>
                      <a
                        class={["btn", { primary: probeStatus() === "new-tab-required" }]}
                        href={portalUrl()}
                        target="_blank"
                        rel="noopener noreferrer"
                      >
                        <Icon name="externalLink" />
                        {t("portalsPage.openNewTab")}
                      </a>
                    </div>
                  }
                />
              </Show>
            </Show>
          </Loading>
        </Show>
      </Show>
    </section>
  );
}

/** A closed permanent portal: what happened and a one-click Reopen, also behind its rail pin. */
function ClosedPortal(props: { model: PortalsModel; entry: ClosedPermanentPortal }) {
  const state = () => props.model.state();
  return (
    <section class="portals-preview" aria-label={props.entry.title}>
      <div class="portals-preview__notice" role="status">
        <div class="portals-preview__notice-title">
          {t("portalsPage.closedTitle", { title: props.entry.title })}
        </div>
        <p>{t("portalsPage.closedBody")}</p>
        <Show when={state().reopenFailure}>
          <InlineAlert tone="danger" role="alert">
            {state().reopenFailure}
          </InlineAlert>
        </Show>
        <button
          class="btn primary"
          type="button"
          disabled={!state().canOpenPortal || state().reopeningName !== null}
          onClick={() => void props.model.reopenPortal(props.entry)}
        >
          <Icon name="refresh" />
          {t("portalsPage.reopen")}
        </button>
      </div>
    </section>
  );
}

function PortalReadiness(props: {
  model: PortalsModel;
  readReady: () => null;
  children: JSX.Element;
}) {
  return (
    <Loading
      on={!props.model.state().listReady ? props.model.state().listRead : null}
      fallback={
        <section class="portals-empty" role="status" aria-live="polite">
          <div class="portals-empty__title">{t("portalsPage.loading")}</div>
        </section>
      }
    >
      <Errored
        fallback={(error, reset) => (
          <section class="portals-empty" role="alert">
            <InlineAlert tone="danger" role="none">
              {formatUiError(error())}
            </InlineAlert>
            <button
              class="btn"
              type="button"
              onClick={() => {
                void props.model.loadPresentation();
                reset();
              }}
            >
              {t("portalsPage.retry")}
            </button>
          </section>
        )}
      >
        {props.readReady()}
        {props.children}
      </Errored>
    </Loading>
  );
}

// The session host supplies mobile presentation; pane width is not a platform signal.
export function PortalContent(props: { model: PortalsModel; mobile?: boolean }) {
  const state = () => props.model.state();
  const receipt = createMemo(() => state().listRead);
  const ready = createMemo(async () => {
    const model = props.model;
    await receipt().result;
    const current = model.state();
    if (!current.listReady && current.error) {
      throw new Error(current.error);
    }
  });
  const readReady = () => {
    if (state().listReady) {
      latest(ready);
    } else {
      ready();
    }
    return null;
  };
  const environmentReceipt = createMemo(() => state().environmentRead);
  const environmentReady = createMemo(async () => {
    const read = environmentReceipt();
    const model = props.model;
    await read.result;
    const current = model.state();
    if (
      current.environmentRead === read &&
      current.environmentFailure?.environmentId === current.pendingEnvironmentId
    ) {
      throw new Error(current.environmentFailure.message);
    }
  });
  const layout = useContext(ShellLayoutProvider);
  const sidebarLists = () => layout?.sidebarAlongsidePage === true;
  const selectedPortal = createMemo(() =>
    state().portals.find(
      (portal) =>
        portal.id === (props.model.presentation().requestedPortalId ?? state().selectedPortalId),
    ),
  );
  // The route's closed permanent portal, else the first one when no open portal is selected.
  const selectedClosed = createMemo(() => {
    if (selectedPortal()) {
      return undefined;
    }
    const closed = state().closedPermanent;
    const routePortalId = props.model.presentation().routePortalId;
    return routePortalId ? findClosedPermanentPortal(closed, routePortalId) : closed[0];
  });
  const application = useApplication();
  // The Portals page URL owns its selection and expanded state, so rail pins, links and Back
  // restore them. A permanent portal is addressed by its config name, as its rail pin is.
  const showPortal = (portal: PortalSummary, expanded: boolean, push = false) =>
    (push ? application.navigate : application.replace)("portals", {
      search: portalsRouteSearch({ portalId: portalPinKey(portal), expanded }),
    });
  const expanded = () => props.model.presentation().expanded;
  const pinned = (portal: PortalSummary) =>
    state().sidebarEntries.includes(portalSidebarEntry(portalPinKey(portal)));
  const headerPortal = () => (sidebarLists() ? (selectedPortal() ?? selectedClosed()) : undefined);
  const headerSubtitle = () => {
    const portal = headerPortal();
    if (!portal) {
      return undefined;
    }
    const port = t("portalsPage.portLabel", { port: String(portal.port) });
    return portal.description ? `${port} · ${portal.description}` : port;
  };
  return (
    <Show
      when={state().pendingEnvironmentId && (!state().connected || state().canReadPortalState)}
      fallback={
        <Show
          when={props.model.presentation().embedded}
          fallback={
            <ShellLayoutBoundary traits={{ portalsPage: true, portalExpanded: expanded() }}>
              {/* Expanded keeps the preview mounted and drops the page around it, so the app never reloads. */}
              <Show when={!expanded()}>
                <HubPageHeader
                  active="portals"
                  wide={Boolean(headerPortal())}
                  title={headerPortal()?.title}
                  subtitle={headerSubtitle()}
                  docsUrl={headerPortal() ? undefined : "https://docs.openclaw.ai/gateway/portals"}
                />
              </Show>
              <PortalReadiness model={props.model} readReady={readReady}>
                <Show
                  when={selectedPortal() || selectedClosed()}
                  fallback={<EmptyState model={props.model} />}
                >
                  <section
                    class={[
                      sidebarLists() && !expanded() ? "portals-opened" : "portals-layout",
                      { "portals-layout--expanded": expanded() },
                    ]}
                  >
                    <Show when={!expanded() && !sidebarLists()}>
                      <aside class="portals-rail" aria-label={t("portalsPage.listLabel")}>
                        <For each={state().portals} keyed={(portal) => portal.id}>
                          {(portal) => (
                            <button
                              class={[
                                "portals-rail__item",
                                {
                                  active: portal().id === selectedPortal()?.id,
                                },
                              ]}
                              type="button"
                              aria-current={
                                portal().id === selectedPortal()?.id ? "true" : undefined
                              }
                              onClick={() => {
                                props.model.selectPortal(portal());
                                showPortal(portal(), false);
                              }}
                            >
                              <span class="portals-rail__title" title={portal().title}>
                                <bdi>{portal().title}</bdi>
                              </span>
                              <span class="portals-rail__port">
                                {t("portalsPage.portLabel", {
                                  port: String(portal().port),
                                })}
                                <Show when={portal().permanent}>
                                  <span
                                    class="portals-rail__permanent"
                                    title={t("portalsPage.permanentHint")}
                                  >
                                    <Icon name="lock" />
                                    {t("portalsPage.permanentLabel")}
                                  </span>
                                </Show>
                              </span>
                              <Show when={portal().description}>
                                <span class="portals-rail__description">
                                  {portal().description}
                                </span>
                              </Show>
                            </button>
                          )}
                        </For>
                        <For each={state().closedPermanent} keyed={(entry) => entry.name}>
                          {(entry) => (
                            <button
                              class={[
                                "portals-rail__item",
                                "portals-rail__item--closed",
                                {
                                  active: entry().name === selectedClosed()?.name,
                                },
                              ]}
                              type="button"
                              aria-current={
                                entry().name === selectedClosed()?.name ? "true" : undefined
                              }
                              onClick={() =>
                                application.replace("portals", {
                                  search: portalsRouteSearch({
                                    portalId: permanentPortalKey(entry().name),
                                    expanded: false,
                                  }),
                                })
                              }
                            >
                              <span class="portals-rail__title" title={entry().title}>
                                <bdi>{entry().title}</bdi>
                              </span>
                              <span class="portals-rail__port">
                                {t("portalsPage.portLabel", {
                                  port: String(entry().port),
                                })}
                                <span class="portals-rail__permanent">
                                  {t("portalsPage.closedLabel")}
                                </span>
                              </span>
                            </button>
                          )}
                        </For>
                      </aside>
                    </Show>
                    <Show
                      when={selectedPortal()}
                      fallback={<ClosedPortal model={props.model} entry={selectedClosed()!} />}
                    >
                      <PortalPreview
                        model={props.model}
                        portal={selectedPortal()!}
                        expanded={expanded()}
                        onExpand={(next) => showPortal(selectedPortal()!, next, next)}
                        pinned={pinned(selectedPortal()!)}
                        onTogglePin={() => props.model.togglePin(selectedPortal()!)}
                      />
                    </Show>
                  </section>
                </Show>
              </PortalReadiness>
            </ShellLayoutBoundary>
          }
        >
          <div
            class="portals-embedded portals-page--embedded"
            data-mobile={props.mobile ? "" : undefined}
          >
            <PortalReadiness model={props.model} readReady={readReady}>
              <Show
                when={selectedPortal()}
                fallback={<EmptyState model={props.model} mobile={props.mobile} />}
              >
                <PortalPreview
                  model={props.model}
                  portal={selectedPortal()!}
                  mobile={props.mobile}
                  onExpand={
                    props.mobile ? undefined : () => showPortal(selectedPortal()!, true, true)
                  }
                />
              </Show>
            </PortalReadiness>
          </div>
        </Show>
      }
    >
      <Loading on={environmentReceipt()} fallback={<PendingEnvironment model={props.model} />}>
        <Errored
          fallback={(error, reset) => (
            <PendingEnvironment
              model={props.model}
              error={formatUiError(error())}
              retry={() => {
                void props.model.loadPendingEnvironment();
                reset();
              }}
            />
          )}
        >
          {environmentReady()}
          <PendingEnvironment model={props.model} />
        </Errored>
      </Loading>
    </Show>
  );
}

export const PortalsPage = defineSolidBridge<PortalsPageProps, PortalsPageMethods>(
  "openclaw-portals-page",
  PortalsPageContent,
  {
    properties: {
      mobile: { default: false, type: Boolean },
      embedded: { default: false, type: Boolean, reflect: true },
      presented: { default: true, type: Boolean },
      requestedPortalId: { default: null, attribute: false },
      requestedEnvironmentId: { default: null, attribute: false },
      routePortalId: { default: null, attribute: false },
      expanded: { default: false, attribute: false },
    },
    propertyChanged: (host) => owners.get(host)?.presentationChanged(),
    methods: {
      handleToggleRequest(host: PortalsPageElement, event: Event) {
        const detail =
          // SAFETY: Portal panel toggle events use the shared panel-toggle-contract detail.
          event instanceof CustomEvent ? (event.detail as PortalPanelToggleDetail) : null;
        if (detail?.open === false) {
          return;
        }
        if (detail?.requestId) {
          owners.get(host)?.observePresentation(detail.requestId, detail.portalId);
        }
        if (
          detail?.portalId &&
          (detail.portalId !== host.requestedPortalId || host.requestedEnvironmentId !== null)
        ) {
          host.requestedPortalId = detail.portalId;
          host.requestedEnvironmentId = null;
        } else if (
          detail?.environmentId &&
          (detail.environmentId !== host.requestedEnvironmentId || host.requestedPortalId !== null)
        ) {
          host.requestedEnvironmentId = detail.environmentId;
          host.requestedPortalId = null;
        } else {
          void owners.get(host)?.loadPresentation();
        }
      },
    },
  },
);

/** The Portals route passes its URL selection to the standalone page. */
export function PortalsRoutePage(props: { routeData: string | undefined }) {
  const route = createMemo(() => readPortalsRoute({ search: props.routeData ?? "" }));
  return <PortalsPage routePortalId={route().portalId} expanded={route().expanded} />;
}

declare global {
  interface HTMLElementTagNameMap {
    "openclaw-portals-page": PortalsPageElement;
  }
}
