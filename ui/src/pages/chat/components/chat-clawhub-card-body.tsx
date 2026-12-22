// This client-only card uses the signals export to keep its deferred runtime lazy.
import { createDeferred } from "@solidjs/signals";
import { createMemo, createSignal, Errored, isPending, Loading, onSettled, Show } from "solid-js";
import type { ClawHubRecommendation } from "../../../../../src/shared/clawhub-recommendations.js";
import { Icon } from "../../../components/solid/icon.tsx";
import { registerPluginManagementEnglish } from "../../../i18n/locales/en-plugin-management.ts";
import { createGatewayConnectionLifecycle } from "../../../lib/gateway-connection-lifecycle.ts";
import { canCallGatewayMethod } from "../../../lib/gateway-methods.ts";
import {
  loadPluginDiscoveryDetail,
  type PluginInstallRequest,
  type PluginsInspectResult,
} from "../../../lib/plugins/index.ts";
import { useApplication } from "../../../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import type { ClawHubSkillDetail } from "../../../lib/skills/index.ts";
import { loadSkillStatusReport } from "../../../lib/skills/status-report.ts";
import { PluginIconOwner, pluginIconFetchContext } from "../../plugins/plugin-icon-owner.ts";
import { installRequestForDiscoveryDetail } from "../../plugins/plugins-page-model.ts";
import { resolvePluginCatalogIconUrl } from "../../plugins/presentation.ts";
import { installPluginFromChatCard } from "./chat-clawhub-card-install.ts";
import { subscribeClawHubCardUpdates } from "./chat-clawhub-card-updates.ts";
import type { ChatClawHubCardProps } from "./chat-clawhub-card.tsx";

registerEnglishCatalog(registerPluginManagementEnglish);

type CardPresentation = Pick<
  ClawHubRecommendation,
  "id" | "kind" | "name" | "description" | "iconUrl"
> & {
  registry?: string;
  pluginId?: string;
  author?: string;
  official: boolean;
};
type CardStatus = CardPresentation & {
  installed: boolean;
  canInstall: boolean;
  install?: PluginInstallRequest;
  /** An installed plugin still has an account this operator can sign in to. */
  needsSignIn: boolean;
};
type StatusRead =
  | { status: "empty" }
  | { status: "ready"; result: CardStatus }
  | { status: "failed"; error: unknown };

/** Catalog owners authorize status; icon controllers own their object URLs through disposal. */
export function ChatClawHubCardBody(
  props: ChatClawHubCardProps & { onOpenListing: (install?: boolean) => void },
) {
  const context = useApplication();
  let active = true;
  const [revision, setRevision] = createSignal(0, { ownedWrite: true });
  const notify = () => active && setRevision((value) => value + 1);
  const [statusRequest, setStatusRequest] = createSignal<Promise<StatusRead>>();
  // Admission stays synchronous; the deferred read lets existing artwork remain visible.
  const status = createDeferred<StatusRead>(() => statusRequest() ?? { status: "empty" });
  const statusPending = () => status().status === "empty" || isPending(() => status());
  const readyStatus = () => {
    const current = status();
    return !statusPending() && current.status === "ready" ? current.result : undefined;
  };
  const readFailure = () => {
    const current = status();
    if (!statusPending() && current.status === "failed") {
      throw current.error;
    }
    return null;
  };
  const state: {
    iconUrls: Record<string, string>;
    pluginIconUrls: Record<string, string>;
    loadedImage?: string;
    failedImages: Set<string>;
    presentation?: CardPresentation;
  } = {
    iconUrls: {},
    pluginIconUrls: {},
    loadedImage: undefined,
    failedImages: new Set<string>(),
    presentation: undefined,
  };
  const read = () => {
    revision();
    return state;
  };
  let attempt: "pending" | "review" | "installed" | "retry" | undefined;
  const installState = () => {
    revision();
    return attempt;
  };
  let generation = 0;
  let controller: AbortController | undefined;
  let previousArgs: unknown[] = [];
  const connection = createGatewayConnectionLifecycle({ client: null, phase: "stopped" });
  const createIcons = (catalog: boolean) =>
    new PluginIconOwner({
      kind: catalog ? "catalog" : undefined,
      getFetchContext: () => pluginIconFetchContext(context),
      isConnected: () => active && context.gateway.snapshot.phase === "connected",
      onUrlsChange: (urls) => {
        if (catalog) {
          state.iconUrls = urls;
        } else {
          state.pluginIconUrls = urls;
        }
        notify();
      },
      onLoadingChange: notify,
    });
  const catalogIcons = createIcons(true);
  const pluginIcons = createIcons(false);
  function resetIcons() {
    catalogIcons.reset();
    pluginIcons.reset();
    state.loadedImage = undefined;
    state.failedImages = new Set();
    state.presentation = undefined;
  }
  function presentCard(card: CardPresentation) {
    if (card.pluginId !== state.presentation?.pluginId) {
      pluginIcons.reset();
    }
    state.presentation = card;
    if (card.pluginId) {
      pluginIcons.load(card.pluginId);
    }
    catalogIcons.syncCatalog([], card.iconUrl ? [card.iconUrl] : []);
    notify();
  }
  function load(force = false) {
    const snapshot = context.gateway.snapshot;
    if (connection.transition(snapshot)) {
      attempt = undefined;
      resetIcons();
    }
    const card = props.recommendation;
    const agentId = props.agentId;
    const scope = connection.capture();
    const args = [
      scope?.client,
      agentId,
      connection.epoch,
      card?.kind === "plugin" ? snapshot.pluginCapabilities?.generation : undefined,
      card?.id,
      card?.kind,
      card?.kind === "skill" ? card.registry : undefined,
    ];
    if (!force && args.every((arg, index) => arg === previousArgs[index])) {
      return;
    }
    previousArgs = args;
    controller?.abort();
    const requestGeneration = ++generation;
    if (!scope || !card) {
      setStatusRequest(undefined);
      notify();
      return;
    }
    const client = scope.client;
    controller = new AbortController();
    const signal = controller.signal;
    const current = () => active && generation === requestGeneration && connection.isCurrent(scope);
    const previous = state.presentation;
    if (
      !previous ||
      previous.id !== card.id ||
      previous.kind !== card.kind ||
      (previous.kind === "skill" && card.kind === "skill" && previous.registry !== card.registry)
    ) {
      attempt = undefined;
      resetIcons();
      presentCard(card);
    }
    void setStatusRequest(
      (async (): Promise<StatusRead> => {
        try {
          const result = await (async (): Promise<CardStatus> => {
            if (card.kind === "plugin") {
              const detail = await loadPluginDiscoveryDetail(client, card.id, signal);
              const { plugin } = detail;
              signal.throwIfAborted();
              const pluginId = plugin.local.installed ? plugin.local.pluginId : undefined;
              // The plugin page owns sign-in; only offer it where that page can start it.
              const inspection =
                pluginId && canCallGatewayMethod(snapshot, "mcp.authLogin", "operator.admin")
                  ? await client.request<PluginsInspectResult>(
                      "plugins.inspect",
                      { pluginId },
                      { signal },
                    )
                  : undefined;
              signal.throwIfAborted();
              const action = plugin.catalog.official && installRequestForDiscoveryDetail(detail);
              // Copy only catalog identity. A recommendation cannot grant consent.
              const install: PluginInstallRequest | undefined = !action
                ? undefined
                : action.source === "official"
                  ? { source: action.source, pluginId: action.pluginId }
                  : action.source === "clawhub"
                    ? { source: action.source, packageName: action.packageName }
                    : undefined;
              return {
                ...card,
                name: plugin.catalog.name,
                author: plugin.catalog.author,
                description: plugin.catalog.summary,
                iconUrl: plugin.catalog.imageUrl,
                pluginId: plugin.local.pluginId,
                official: plugin.catalog.official,
                installed: plugin.local.installed,
                canInstall: plugin.local.action === "install",
                install,
                needsSignIn: Boolean(
                  inspection?.mcpAuth?.some((server) => server.state !== "authorized"),
                ),
              };
            }
            if (!agentId) {
              throw new Error("Skill recommendations require an agent.");
            }
            const [detail, report] = await Promise.all([
              client.request<ClawHubSkillDetail>("skills.detail", { slug: card.id }, { signal }),
              loadSkillStatusReport(client, agentId),
            ]);
            signal.throwIfAborted();
            if (!detail.skill || !report) {
              throw new Error("Skill details are unavailable.");
            }
            const installed = report.skills.some(
              ({ clawhub }) =>
                clawhub?.status === "linked" &&
                clawhub.valid &&
                !clawhub.requestedReference &&
                clawhub.registry === card.registry &&
                `@${clawhub.ownerHandle}/${clawhub.slug}` === card.id,
            );
            return {
              ...card,
              name: detail.skill.displayName,
              author: detail.owner?.handle ?? undefined,
              pluginId: undefined,
              description: detail.skill.summary ?? undefined,
              official: detail.skill.isOfficial === true,
              installed,
              canInstall: detail.skill.isOfficial === true && !installed,
              needsSignIn: false,
            };
          })();
          if (!current()) {
            return { status: "empty" };
          }
          if (result.iconUrl && !state.iconUrls[result.iconUrl]) {
            catalogIcons.invalidate(result.iconUrl);
          }
          presentCard(result);
          return { status: "ready", result };
        } catch (error) {
          return current() ? { status: "failed", error } : { status: "empty" };
        }
      })(),
    );
  }
  onSettled(() => {
    // Connection edges retire request generations and icon URLs before later replies arrive.
    const stop = subscribeClawHubCardUpdates(context.gateway, document, load);
    return () => {
      active = false;
      ++generation;
      controller?.abort();
      stop();
      connection.dispose();
      resetIcons();
    };
  });
  const card = (): CardPresentation | undefined => read().presentation ?? props.recommendation;
  const icon = createMemo(() => {
    const current = card();
    return current
      ? resolvePluginCatalogIconUrl(
          { pluginId: current.pluginId, imageUrl: current.iconUrl },
          { pluginIconUrls: read().pluginIconUrls, iconUrls: read().iconUrls },
          read().failedImages,
        )
      : undefined;
  });
  const iconPending = () => {
    const currentState = read();
    const current = card();
    return icon()
      ? currentState.loadedImage !== icon()
      : Boolean(current?.pluginId && pluginIcons.isLoading(current.pluginId)) ||
          Boolean(current?.iconUrl && catalogIcons.isLoading(current.iconUrl)) ||
          (statusPending() && !current?.pluginId && !current?.iconUrl);
  };
  async function handleInstall() {
    const result = readyStatus();
    const scope = connection.capture();
    if (
      !scope ||
      !result ||
      result.installed ||
      result.id !== props.recommendation?.id ||
      attempt === "pending"
    ) {
      return;
    }
    const allowed = canCallGatewayMethod(
      context.gateway.snapshot,
      "plugins.install",
      "operator.admin",
    );
    if (!result.install || !allowed || attempt === "review" || attempt === "installed") {
      props.onOpenListing(!result.official && allowed && result.canInstall);
      return;
    }
    // Synchronous admission precedes the config queue and Solid's next flush.
    attempt = "pending";
    notify();
    // Bind the target to this click, never to a reusable catalog action or retry receipt.
    const { sessionKey, agentId } = props;
    const outcome = await installPluginFromChatCard(
      context,
      scope.client,
      sessionKey ? { ...result.install, sessionKey, agentId } : result.install,
      result.id,
    );
    if (!connection.isCurrent(scope) || result.id !== props.recommendation?.id) {
      return;
    }
    attempt = outcome === "pending" ? undefined : outcome;
    notify();
    if (outcome === "review" && sessionKey === props.sessionKey && agentId === props.agentId) {
      props.onOpenListing();
    } else if (outcome === "installed") {
      load(true);
    }
  }
  const statusSkeleton = (
    <>
      <span class="skeleton chat-clawhub-card__status-skeleton" aria-hidden="true" />
      <span class="sr-only">{t("common.loading")}</span>
    </>
  );
  return (
    <>
      <Show when={[props.recommendation, props.agentId]} keyed>
        {(_input) => {
          onSettled(() => {
            load();
          });
          return null;
        }}
      </Show>
      <Show when={props.recommendation && card()}>
        {(current) => (
          <div
            class="card chat-clawhub-card"
            data-clawhub-id={current().id}
            aria-busy={statusPending() || iconPending() ? "true" : "false"}
          >
            <button
              class="chat-clawhub-card__listing"
              type="button"
              onClick={() => props.onOpenListing()}
            >
              <span
                class={["chat-clawhub-card__icon", { skeleton: iconPending() }]}
                aria-hidden="true"
              >
                <Show
                  when={icon()}
                  keyed
                  fallback={
                    <Show when={!iconPending()}>
                      <Icon name="plug" />
                    </Show>
                  }
                >
                  {(src) => (
                    <img
                      src={src}
                      alt=""
                      hidden={iconPending()}
                      onLoad={() => {
                        state.loadedImage = src;
                        notify();
                      }}
                      onError={() => {
                        state.failedImages.add(src);
                        notify();
                      }}
                    />
                  )}
                </Show>
              </span>
              <span class="chat-clawhub-card__identity">
                <span class="card-title chat-clawhub-card__name">
                  <span>{current().name}</span>{" "}
                  <Show when={current().author}>
                    {(author) => (
                      <span class="plugin-card-author">@{author().replace(/^@+/, "")}</span>
                    )}
                  </Show>
                  <Show when={current().official}>
                    <span
                      class="plugin-official-badge"
                      role="img"
                      aria-label={t("pluginsPage.official")}
                      title={t("pluginsPage.official")}
                    >
                      <Icon name="badgeCheck" />
                    </span>
                  </Show>
                </span>
                <Show when={current().description}>
                  {(description) => <span class="card-sub">{description()}</span>}
                </Show>
              </span>
            </button>
            <div class="chat-clawhub-card__actions" aria-live="polite">
              <Loading fallback={statusSkeleton}>
                <Show when={statusPending()}>{statusSkeleton}</Show>
                <Errored
                  fallback={() => (
                    <button
                      type="button"
                      class="btn chat-clawhub-card__dismiss"
                      onClick={() => load(true)}
                    >
                      {t("chat.clawhub.retryStatus")}
                    </button>
                  )}
                >
                  {readFailure()}
                </Errored>
                <Show when={readyStatus()}>
                  {(result) => (
                    <Show
                      when={result().installed}
                      fallback={
                        <button
                          type="button"
                          class="btn primary chat-clawhub-card__install"
                          disabled={installState() === "pending"}
                          onClick={() => void handleInstall()}
                        >
                          {installState() === "pending"
                            ? t("pluginsPage.installing")
                            : installState() === "retry"
                              ? t("pluginsPage.retryInstall")
                              : t("pluginsPage.install")}
                        </button>
                      }
                    >
                      <Show
                        when={result().needsSignIn}
                        fallback={
                          <span class="chip chip-ok chat-clawhub-card__installed">
                            <Icon name="check" />
                            <span>{t("pluginsPage.installed")}</span>
                          </span>
                        }
                      >
                        <button
                          type="button"
                          class="btn primary chat-clawhub-card__sign-in"
                          onClick={() => props.onOpenListing()}
                        >
                          {t("chat.clawhub.signIn")}
                        </button>
                      </Show>
                    </Show>
                  )}
                </Show>
              </Loading>
            </div>
          </div>
        )}
      </Show>
    </>
  );
}
