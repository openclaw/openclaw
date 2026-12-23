import { createDeferred } from "@solidjs/signals";
import {
  createMemo,
  createSignal,
  isPending,
  Loading,
  onSettled,
  Show,
  useContext,
} from "solid-js";
import { pathForPluginCatalogEntry, pathForPluginSettings } from "../../../app-route-paths.ts";
import { hasOperatorAdminAccess, hasOperatorReadAccess } from "../../../app/operator-access.ts";
import {
  DependencyInstallCard,
  presentPluginDependencies,
} from "../../../components/dependency-install-card.tsx";
import { Icon } from "../../../components/solid/icon.tsx";
import { WizardLogin } from "../../../components/wizard-login-controller.tsx";
import { registerPluginManagementEnglish } from "../../../i18n/locales/en-plugin-management.ts";
import { createGatewayConnectionLifecycle } from "../../../lib/gateway-connection-lifecycle.ts";
import { canCallGatewayMethod } from "../../../lib/gateway-methods.ts";
import { resolveSafeExternalUrl } from "../../../lib/open-external-url.ts";
import {
  pluginDependencyOperations,
  readPluginDependencies,
} from "../../../lib/plugins/dependencies.ts";
import {
  loadPluginDiscoveryDetail,
  type PluginInstallRequest,
  type PluginsInspectResult,
} from "../../../lib/plugins/index.ts";
import { useApplication } from "../../../lib/reactive/context.ts";
import { registerEnglishCatalog, t } from "../../../lib/reactive/i18n.ts";
import { projectOwner } from "../../../lib/reactive/projection.ts";
import type { ClawHubSkillDetail } from "../../../lib/skills/index.ts";
import { loadSkillStatusReport } from "../../../lib/skills/status-report.ts";
import { installDependencyPlugin } from "../../plugins/dependency-install.ts";
import { pluginInstallOperations } from "../../plugins/install-progress.ts";
import { PluginIconOwner, pluginIconFetchContext } from "../../plugins/plugin-icon-owner.ts";
import { createPluginMcpLogin } from "../../plugins/plugin-mcp-login.ts";
import { installRequestForDiscoveryDetail } from "../../plugins/plugins-page-model.ts";
import { resolvePluginCatalogIconUrl } from "../../plugins/presentation.tsx";
import { installPluginFromChatCard } from "./chat-clawhub-card-install.ts";
import { ChatClawHubCardRow } from "./chat-clawhub-card-row.tsx";
import type { CardPresentation, CardStatus } from "./chat-clawhub-card-status.ts";
import { subscribeClawHubCardUpdates, TranscriptPluginCards } from "./chat-clawhub-card-updates.ts";
import type { ChatClawHubCardProps } from "./chat-clawhub-card.tsx";

registerEnglishCatalog(registerPluginManagementEnglish);

const selectedCards = new WeakMap<object, Set<string>>();

type StatusRead =
  | { status: "empty" }
  | { status: "ready"; result: CardStatus }
  | { status: "failed"; error: unknown };

export function ChatClawHubCardBody(
  props: ChatClawHubCardProps & { onOpenListing: (install?: boolean) => void },
) {
  const context = useApplication();
  const cards = useContext(TranscriptPluginCards);
  let active = true;
  const [revision, setRevision] = createSignal(0, { ownedWrite: true });
  const notify = () => active && setRevision((value) => value + 1);
  const [statusRequest, setStatusRequest] = createSignal<StatusRead | Promise<StatusRead>>();
  const status = createDeferred<StatusRead>(() => statusRequest() ?? { status: "empty" });
  const [retained, setRetained] = createSignal<CardStatus>();
  const pending = () => status().status === "empty" || isPending(() => status());
  const statusPending = () => pending() && !retained();
  const readyStatus = () => {
    const current = status();
    return pending() ? retained() : current.status === "ready" ? current.result : undefined;
  };
  const readFailed = () => !pending() && status().status === "failed";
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
  let admittedStatus: CardStatus | undefined;
  let generation = 0;
  let controller: AbortController | undefined;
  let previousArgs: unknown[] = [];
  let selection:
    | { id: string; sessionKey?: string; agentId?: string; intent?: "install" | "manage" }
    | undefined;
  const connection = createGatewayConnectionLifecycle({ client: null, phase: "stopped" });
  const installations = pluginInstallOperations(context.gateway);
  const dependencyOperations = pluginDependencyOperations(context.gateway);
  const dependencyProgress = projectOwner(dependencyOperations, (owner) => owner.progress);
  const dependencyKey = () =>
    JSON.stringify([props.sessionKey, props.agentId, props.recommendation?.id]);
  const dependencyState = () => dependencyProgress.read().get(dependencyKey());
  const mcpLogin = createPluginMcpLogin(
    {
      get client() {
        return context.gateway.snapshot.client;
      },
      get snapshot() {
        return context.gateway.snapshot;
      },
      capture: () => connection.capture(),
      isCurrent: (scope) => connection.isCurrent(scope),
    },
    {
      getDetail: () => {
        const current = state.presentation;
        return current?.pluginId && current.inspection
          ? { pluginId: current.pluginId, inspection: current.inspection }
          : null;
      },
      getName: () => state.presentation?.name,
      getChatOrigin: () =>
        props.sessionKey && props.agentId
          ? { sessionKey: props.sessionKey, agentId: props.agentId }
          : undefined,
      refresh: async () => {
        load(true);
      },
      setMessage: () => {},
    },
  );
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
      mcpLogin.reset();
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
      if (selection) {
        selection.intent = undefined;
      }
      mcpLogin.reset();
      resetIcons();
    }
    const card = props.recommendation;
    const agentId = props.agentId;
    const sessionKey = props.sessionKey;
    const scope = connection.capture();
    if (
      selection &&
      (selection.id !== card?.id ||
        selection.sessionKey !== sessionKey ||
        selection.agentId !== agentId)
    ) {
      selection = undefined;
    }
    const lazy = card?.kind === "plugin" && card.loadOn === "interaction";
    if (
      lazy &&
      !selection &&
      cards &&
      selectedCards.get(cards)?.has(JSON.stringify([sessionKey, agentId, card.id]))
    ) {
      selection = { id: card.id, sessionKey, agentId };
    }
    const preview = lazy && !selection;
    const args = [
      scope?.client,
      agentId,
      sessionKey,
      snapshot.hello,
      preview ? card : undefined,
      connection.epoch,
      card?.kind === "plugin" && !preview ? snapshot.pluginCapabilities?.generation : undefined,
      card?.id,
      card?.kind,
      card?.kind === "skill" ? card.registry : undefined,
    ];
    if ((!force || preview) && args.every((arg, index) => arg === previousArgs[index])) {
      return;
    }
    previousArgs = args;
    admittedStatus = undefined;
    setRetained(undefined);
    controller?.abort();
    const requestGeneration = ++generation;
    if (!scope || !card) {
      setStatusRequest(undefined);
      notify();
      return;
    }
    if (preview) {
      if (state.presentation) {
        mcpLogin.reset();
        resetIcons();
      }
      const admin = hasOperatorAdminAccess(snapshot.hello?.auth ?? null);
      const result: CardStatus = {
        ...card,
        preview: true,
        canInstall: !card.installed && admin,
        restricted: !admin,
        disabled: false,
      };
      admittedStatus = result;
      setStatusRequest({ status: "ready", result });
      notify();
      return;
    }
    const canRead = hasOperatorReadAccess(snapshot.hello?.auth ?? null);
    const entry =
      card.kind === "plugin" && sessionKey && agentId && canRead
        ? cards?.admit(card.id, sessionKey, agentId, force || requestGeneration !== 1)
        : undefined;
    if (entry?.status) {
      admittedStatus = entry.status;
      presentCard(entry.status);
      setRetained(entry.status);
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
      resetIcons();
      presentCard(card);
    }
    void setStatusRequest(
      (async (): Promise<StatusRead> => {
        try {
          const result = await (async (): Promise<CardStatus> => {
            if (card.kind === "plugin") {
              if (!canRead) {
                return {
                  ...card,
                  installed: false,
                  canInstall: false,
                  restricted: true,
                  disabled: false,
                };
              }
              const admin = hasOperatorAdminAccess(snapshot.hello?.auth ?? null);
              let detail = await loadPluginDiscoveryDetail(client, card.id, signal);
              const reviewedVersion = detail.detail?.selectedRelease?.version;
              if (
                !detail.plugin.local.installed &&
                admin &&
                detail.plugin.catalog.official &&
                reviewedVersion
              ) {
                detail = await loadPluginDiscoveryDetail(
                  client,
                  card.id,
                  signal,
                  reviewedVersion,
                  true,
                );
              }
              const { plugin } = detail;
              signal.throwIfAborted();
              const pluginId = plugin.local.installed ? plugin.local.pluginId : undefined;
              const inspection =
                pluginId && canCallGatewayMethod(snapshot, "mcp.authLogin", "operator.admin")
                  ? await client.request<PluginsInspectResult>(
                      "plugins.inspect",
                      { pluginId },
                      { signal },
                    )
                  : undefined;
              const declaredSkills = detail.detail?.skills ?? [];
              const selectedVersion = detail.detail?.selectedRelease?.version;
              const needsDependencies =
                !plugin.local.installed &&
                admin &&
                plugin.catalog.official &&
                (declaredSkills.length > 0 ||
                  Boolean(detail.detail?.dependencyPlan?.plugins.length) ||
                  Boolean(detail.detail?.dependencyPlan?.blockers.length));
              if (needsDependencies && !selectedVersion) {
                throw new Error(t("chat.clawhub.dependenciesUnavailable"));
              }
              const dependencies =
                needsDependencies && selectedVersion
                  ? await readPluginDependencies(
                      client,
                      card.id,
                      selectedVersion,
                      declaredSkills,
                      signal,
                      detail.detail?.dependencyPlan,
                    )
                  : undefined;
              const installRequest =
                admin && plugin.catalog.official && installRequestForDiscoveryDetail(detail);
              signal.throwIfAborted();
              return {
                ...card,
                name: plugin.catalog.name,
                author: plugin.catalog.author,
                description: plugin.catalog.summary,
                iconUrl: plugin.catalog.imageUrl ?? detail.detail?.author?.imageUrl,
                pluginId: plugin.local.pluginId,
                official: plugin.catalog.official,
                inspection,
                installed: plugin.local.installed,
                canInstall: plugin.local.action === "install" && admin,
                install: installRequest
                  ? installRequest.source === "clawhub" && dependencies?.length && selectedVersion
                    ? { ...installRequest, version: selectedVersion }
                    : installRequest
                  : undefined,
                dependencies,
                packageName: detail.detail?.packageName,
                selectedVersion,
                restricted: !admin,
                disabled: plugin.local.installed && plugin.local.state === "disabled",
                connection: inspection?.mcpAuth?.length
                  ? inspection.mcpAuth.some((server) => server.state !== "authorized")
                    ? "sign-in"
                    : "connected"
                  : undefined,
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
              restricted: false,
              disabled: false,
            };
          })();
          if (!current()) {
            return { status: "empty" };
          }
          if (result.kind === "plugin" && result.installed) {
            installations.reconcilePluginInventory("installed", result.id, result.pluginId);
          }
          if (result.iconUrl && !state.iconUrls[result.iconUrl]) {
            catalogIcons.invalidate(result.iconUrl);
          }
          if (entry) {
            entry.status =
              result.installed && !result.connection
                ? { ...result, install: undefined, inspection: undefined }
                : undefined;
          }
          admittedStatus = result;
          presentCard(result);
          const intent = selection?.intent;
          if (selection && intent) {
            selection.intent = undefined;
            if (
              (intent === "install" &&
                result.canInstall &&
                !result.dependencies?.some((dependency) => !dependency.installed)) ||
              (intent === "manage" && result.installed)
            ) {
              runPrimary(result);
            }
          }
          return { status: "ready", result };
        } catch (error) {
          if (entry && current()) {
            entry.status = undefined;
          }
          if (current() && selection) {
            selection.intent = undefined;
          }
          return current() ? { status: "failed", error } : { status: "empty" };
        }
      })(),
    );
  }
  function onInstallProgress(event: { identity?: string; settled: boolean }) {
    if (
      !event.identity ||
      event.identity === "install:" + state.presentation?.id ||
      event.identity === "plugin:" + state.presentation?.pluginId
    ) {
      notify();
      if (event.settled) {
        load(true);
      }
    }
  }
  onSettled(() => {
    if (props.recommendation?.kind === "plugin") {
      cards?.watch(installations);
    }
    const stop = subscribeClawHubCardUpdates(context.gateway, document, load);
    const stopInstallations = installations.subscribe(onInstallProgress);
    return () => {
      active = false;
      ++generation;
      controller?.abort();
      stop();
      stopInstallations();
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
  const installProgress = () => {
    read();
    return (
      installations.progress.get("install:" + props.recommendation?.id) ??
      installations.progress.get("plugin:" + card()?.pluginId)
    );
  };
  const installing = () =>
    Boolean(installProgress() && installProgress()?.finishedAt === undefined);
  const authState = () => mcpLogin.dialog.state();
  const signedInPluginId = (result = readyStatus()) => {
    return result?.connection === "connected" && !result.disabled ? result.pluginId : undefined;
  };
  const authorizing = () => authState().phase === "starting" || authState().phase === "step";
  const authFailure = () =>
    Boolean(card()?.inspection?.mcpAuth?.some((entry) => entry.state !== "authorized")) &&
    (Boolean(mcpLogin.outcome()) || authState().phase === "error");
  const authorizationUrl = () => {
    const current = authState();
    return current.phase === "step" && current.step.externalUrl
      ? resolveSafeExternalUrl(current.step.externalUrl, window.location.href)
      : undefined;
  };
  const interactiveAuth = () => {
    const current = authState();
    if (current.phase !== "step") {
      return false;
    }
    const { step } = current;
    if (step.type === "note") {
      return !step.externalUrl;
    }
    return !(
      step.type === "progress" &&
      step.executor === "gateway" &&
      !step.deviceCode &&
      !step.reason &&
      authorizationUrl()
    );
  };
  const connect = () => {
    const server = card()?.inspection?.mcpAuth?.find((entry) => entry.state !== "authorized");
    if (server) {
      void (authFailure() ? mcpLogin.retry(server.serverName) : mcpLogin.start(server.serverName));
    }
  };
  let installAdmission = false;
  async function install(request: PluginInstallRequest) {
    const scope = connection.capture();
    const id = props.recommendation?.id;
    const agentId = props.agentId;
    const sessionKey = props.sessionKey;
    const key = dependencyKey();
    if (!scope || !id || installAdmission) {
      return;
    }
    installAdmission = true;
    const dependencies = readyStatus()?.dependencies ?? [];
    if (dependencies.length) {
      const complete = await dependencyOperations.run(key, dependencies, agentId, (dependency) =>
        installDependencyPlugin(context, scope.client, dependency, { sessionKey, agentId }),
      );
      if (!complete || !connection.isCurrent(scope)) {
        installAdmission = false;
        return;
      }
    }
    const review = await installPluginFromChatCard(
      context,
      scope.client,
      sessionKey ? { ...request, sessionKey, agentId } : request,
      id,
    );
    installAdmission = false;
    if (review && connection.isCurrent(scope)) {
      props.onOpenListing();
    }
  }
  const statusLabel = () => {
    const progress = installProgress();
    if (progress && progress.finishedAt === undefined) {
      const activity =
        progress.activities.findLast((step) => step.status === "started") ??
        progress.activities.at(-1);
      return activity
        ? t(`pluginsPage.installProgress.${activity.stage}.${activity.status}`)
        : t("chat.clawhub.installing");
    }
    if (progress?.failure) {
      return progress.retry?.kind === "install"
        ? t("chat.clawhub.installFailed")
        : progress.failure.title;
    }
    if (authorizing()) {
      return t("chat.clawhub.connecting");
    }
    if (authFailure()) {
      return t(
        mcpLogin.outcome() === "cancelled"
          ? "chat.clawhub.connectionCancelled"
          : mcpLogin.outcome() === "expired"
            ? "chat.clawhub.connectionExpired"
            : "chat.clawhub.connectionFailed",
      );
    }
    const result = readyStatus();
    if (!result) {
      return t("chat.clawhub.statusUnavailable");
    }
    if (!result.installed) {
      return result.canInstall
        ? t("chat.clawhub.readyToInstall")
        : t(result.restricted ? "chat.clawhub.permissionRequired" : "chat.clawhub.unavailable");
    }
    return t(
      result.disabled
        ? "chat.clawhub.disabled"
        : signedInPluginId()
          ? "chat.clawhub.connected"
          : "pluginsPage.installed",
    );
  };
  const primaryLabel = () => {
    if (installing()) {
      return t("chat.clawhub.installing");
    }
    if (authorizing()) {
      return t("common.cancel");
    }
    if (authFailure()) {
      return t("common.retry");
    }
    const progress = installProgress();
    if (progress?.failure) {
      return t(progress.retry?.kind === "install" ? "common.retry" : "chat.clawhub.manage");
    }
    if (readFailed() || !online()) {
      return t("common.retry");
    }
    const result = readyStatus();
    if (result?.preview && result.installed) {
      return t("common.continue");
    }
    if (signedInPluginId()) {
      return t("pluginsPage.detailSettings");
    }
    return result?.installed
      ? t(
          result.connection === "sign-in" && !result.disabled
            ? "chat.clawhub.signIn"
            : "chat.clawhub.manage",
        )
      : result?.canInstall
        ? t("pluginsPage.install")
        : undefined;
  };
  const runPrimary = (result = readyStatus()) => {
    if (!active || installing() || (result && result !== admittedStatus)) {
      return;
    }
    if (authorizing()) {
      mcpLogin.dialog.viewProps().onCancel?.();
      return;
    }
    if (authFailure()) {
      connect();
      return;
    }
    const progress = installProgress();
    if (result?.preview && online() && (!progress?.failure || progress.retry?.kind === "install")) {
      if (!selection) {
        selection = {
          id: result.id,
          sessionKey: props.sessionKey,
          agentId: props.agentId,
          intent: result.installed ? "manage" : "install",
        };
        if (cards) {
          const selected = selectedCards.get(cards) ?? new Set();
          selectedCards.set(cards, selected);
          selected.add(JSON.stringify([props.sessionKey, props.agentId, result.id]));
        }
        load(true);
      }
      return;
    }
    const retryInstall = progress?.retry?.kind === "install";
    if (result?.install && online() && (!progress || retryInstall)) {
      void install(result.install);
      return;
    }
    if (progress?.failure) {
      props.onOpenListing(retryInstall);
      return;
    }
    if (readFailed() || !online()) {
      if (!online()) {
        context.gateway.connect();
      }
      load(true);
      return;
    }
    const pluginId = signedInPluginId(result);
    if (pluginId) {
      context.navigate("plugin-settings", {
        pathname: pathForPluginSettings(pluginId, context.basePath),
        search: "?view=settings",
      });
    } else if (result?.installed && result.connection === "sign-in" && !result.disabled) {
      connect();
    } else {
      props.onOpenListing(!result?.installed && result?.canInstall === true);
    }
  };
  const online = () => {
    read();
    return context.gateway.snapshot.phase === "connected";
  };
  const statusSkeleton = (
    <span class="row chat-clawhub-card__status-skeleton">
      <Show when={online()}>
        <span class="btn__spinner" aria-hidden="true" />
      </Show>
      <span class="text-ellipsis">
        {t(online() ? "chat.clawhub.checking" : "chat.clawhub.statusUnavailable")}
      </span>
    </span>
  );
  return (
    <>
      <Show when={[props.recommendation, props.agentId, props.sessionKey]} keyed>
        {(_input) => {
          onSettled(() => {
            load();
          });
          return null;
        }}
      </Show>
      <Show when={readyStatus()?.dependencies?.length ? undefined : props.recommendation && card()}>
        {(current) => (
          <ChatClawHubCardRow
            id={current().id}
            busy={statusPending() || iconPending() || installing() || authorizing()}
          >
            <button
              class="row chat-clawhub-card__listing"
              type="button"
              onClick={() => props.onOpenListing()}
            >
              <span
                class={["chat-clawhub-card__icon muted", { skeleton: iconPending() }]}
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
              <span class="stack chat-clawhub-card__identity">
                <span class="card-title row chat-clawhub-card__name">
                  <span class="text-ellipsis" title={current().name}>
                    {current().name}
                  </span>
                  <Show when={current().author}>
                    {(author) => (
                      <span
                        class="text-ellipsis plugin-card-author muted"
                        title={"@" + author().replace(/^@+/, "")}
                      >
                        @{author().replace(/^@+/, "")}
                      </span>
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
                <span class="chat-clawhub-card__status muted" aria-live="polite">
                  <Loading fallback={statusSkeleton}>
                    <Show
                      when={
                        statusPending() &&
                        !installing() &&
                        !authorizing() &&
                        !authFailure() &&
                        !installProgress()?.failure
                      }
                      fallback={
                        <span
                          class={[
                            "row chat-clawhub-card__status-content",
                            { "chat-clawhub-card__installed": readyStatus()?.installed },
                          ]}
                        >
                          <Show when={(installing() || authorizing()) && !readyStatus()?.disabled}>
                            <span class="btn__spinner" aria-hidden="true" />
                          </Show>
                          <Show
                            when={
                              readyStatus()?.kind === "plugin" &&
                              readyStatus()?.installed &&
                              !readyStatus()?.disabled &&
                              !installing() &&
                              !authorizing() &&
                              !authFailure() &&
                              !installProgress()?.failure
                            }
                          >
                            <Icon
                              name="check"
                              style={{ width: "16px", height: "16px", color: "var(--ok)" }}
                            />
                          </Show>
                          <span class="text-ellipsis" title={statusLabel()}>
                            {statusLabel()}
                          </span>
                        </span>
                      }
                    >
                      {statusSkeleton}
                    </Show>
                  </Loading>
                </span>
              </span>
            </button>
            <div class="row chat-clawhub-card__actions">
              <Show when={!authorizing()}>
                <button
                  type="button"
                  class="btn chat-clawhub-card__details chat-clawhub-card__secondary"
                  title={t("chat.clawhub.details")}
                  aria-label={t("chat.clawhub.details")}
                  onClick={() => props.onOpenListing()}
                >
                  <Icon name="info" />
                  <span>{t("chat.clawhub.details")}</span>
                </button>
              </Show>
              <Loading>
                <Show when={primaryLabel()}>
                  {(label) => (
                    <button
                      type="button"
                      class={[
                        "btn",
                        {
                          primary: !authorizationUrl(),
                          "chat-clawhub-card__install":
                            !installing() &&
                            !installProgress()?.failure &&
                            readyStatus()?.canInstall,
                          "chat-clawhub-card__installing": installing(),
                          "chat-clawhub-card__sign-in":
                            readyStatus()?.connection === "sign-in" && !readyStatus()?.disabled,
                          "chat-clawhub-card__retry":
                            readFailed() ||
                            !online() ||
                            authFailure() ||
                            installProgress()?.retry?.kind === "install",
                          "chat-clawhub-card__manage":
                            readyStatus()?.installed && readyStatus()?.connection !== "sign-in",
                        },
                      ]}
                      disabled={installing() || (authorizing() && mcpLogin.dialog.cancelling)}
                      onClick={() => runPrimary()}
                    >
                      {label()}
                    </button>
                  )}
                </Show>
              </Loading>
              <Show when={authorizationUrl()}>
                {(url) => (
                  <a
                    class="btn primary chat-clawhub-card__reopen"
                    data-link-reader-external
                    href={url()}
                    target="_blank"
                    rel="noopener noreferrer"
                  >
                    {t("chat.clawhub.reopenAuthorization")}
                  </a>
                )}
              </Show>
            </div>
          </ChatClawHubCardRow>
        )}
      </Show>
      <Show when={readyStatus()?.dependencies?.length ? props.recommendation && card() : undefined}>
        {(current) => (
          <DependencyInstallCard
            name={current().name}
            packageName={
              (readyStatus()?.packageName ?? current().id) +
              (readyStatus()?.selectedVersion ? "@" + readyStatus()?.selectedVersion : "")
            }
            rows={presentPluginDependencies(
              readyStatus()?.dependencies ?? [],
              dependencyState(),
              (catalogId) =>
                context.navigate("plugins", {
                  pathname: pathForPluginCatalogEntry(catalogId, context.basePath),
                  search: "",
                }),
            )}
            busy={dependencyState()?.running === true || installing()}
            disabled={!online() || !readyStatus()?.canInstall}
            error={dependencyState()?.error ?? installProgress()?.failure?.detail}
            warnings={dependencyState()?.warnings}
            onInstall={() => runPrimary()}
            onDetails={() => props.onOpenListing()}
          />
        )}
      </Show>
      <Show when={authorizing() && !interactiveAuth()}>
        {mcpLogin.dialog.viewProps().cancellationFeedback}
      </Show>
      <Show when={interactiveAuth()}>
        <WizardLogin controller={mcpLogin.dialog} />
      </Show>
    </>
  );
}
