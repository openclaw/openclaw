import {
  createMemo,
  createSignal,
  Errored,
  lazy,
  Loading,
  onSettled,
  Show,
  type ComponentProps,
} from "solid-js";
import { splitTrailingAuthProfile } from "../../../../src/agents/model-ref-profile.js";
import type { ApplicationContext } from "../../app/context-types.ts";
import { RetryAction, SettingsLoadingSkeleton } from "../../components/solid/settings-ui.tsx";
import { formatUiExternalText } from "../../lib/format-error.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { findPreparedModelCandidate } from "../model-setup/prepare-options.ts";
import { modelCatalogRef } from "./data.ts";
import { buildLoginProviders } from "./login-providers.ts";
import { ModelProviderAccountRecovery, ModelProviderLoginView } from "./login-view.tsx";
import { createModelProviders, type ModelProvidersOwner } from "./model-providers-controller.ts";
import { LocalCatalog, ProviderCatalog } from "./provider-catalog.tsx";
import type { ModelProvidersRouteData } from "./route.ts";
import {
  ModelProviders,
  renderModelProvidersPageShell as ModelProvidersPageShell,
} from "./view.tsx";

const FirstRunModelSetup = lazy(() => import("../model-setup/model-setup-page.tsx"), {
  export: "FirstRunModelSetup",
});
const ModelSetup = lazy(() => import("../model-setup/model-setup-page.tsx"), {
  export: "ModelSetupPage",
});
const settingsSetupRoute = { firstRun: false } as const;

export function ModelProvidersContent(props: {
  controller: ModelProvidersOwner;
  firstRun?: boolean;
}) {
  const current = createMemo(() => props.controller.viewProps());
  let initialLoadComplete = false;
  const showProviderDetails = createMemo(() => {
    const snapshot = current();
    if (
      snapshot.props.connected &&
      !snapshot.props.loading &&
      props.controller.installedAgents.initialized
    ) {
      initialLoadComplete = true;
    }
    return initialLoadComplete || !snapshot.props.connected;
  });
  const Recovery = () => <ModelProviderAccountRecovery controller={props.controller.login} />;
  const Login = () => <ModelProviderLoginView controller={props.controller.login} />;
  const cards = createMemo(() => current().cards);
  const configuredProviders = createMemo(() =>
    cards().flatMap((card) => card.configKeys.concat(card.id)),
  );
  const catalogDiscovering = createMemo(() => current().props.catalogDiscovering);
  const discoveryData = createMemo(() => current().discovery);
  const InstalledAgents = () =>
    props.controller.installedAgents.render(
      cards,
      props.controller.retryCatalog,
      catalogDiscovering,
    );
  const installedAgents = <InstalledAgents />;
  const modelPull = (
    <props.controller.ModelPullSection
      onPulled={() => current().props.onRefresh()}
      configuredProviders={configuredProviders()}
    />
  );
  const [firstRunDiscovery, setFirstRunDiscovery] = createSignal(false);
  const discoveryAgent = createMemo(() => discoveryData().agentId);
  const setupAccess = createMemo<"allowed" | "unsupported" | "denied" | undefined>((previous) => {
    if (!discoveryAgent()) {
      return undefined;
    }
    if (!current().props.connected) {
      return previous;
    }
    if (!discoveryData().canAdmin) {
      return "denied";
    }
    return discoveryData().supported ? "allowed" : "unsupported";
  });
  const [advancedOpen, setAdvancedOpen] = createSignal(() => {
    discoveryAgent();
    setupAccess();
    return false;
  });
  const [advancedReady, setAdvancedReady] = createSignal(false);
  const InlineCatalog = (catalog: ComponentProps<typeof ProviderCatalog>) => (
    <ProviderCatalog
      {...catalog}
      discoverDisabled={
        catalog.discoverDisabled ||
        (setupAccess() !== "unsupported" && (setupAccess() !== "allowed" || !advancedReady()))
      }
      onDiscover={() => setAdvancedOpen(true)}
      renderLocal={(search) => (
        <>
          <Show when={setupAccess() === "unsupported" || setupAccess() === "denied"}>
            <p role="note">
              {t(
                setupAccess() === "unsupported"
                  ? "modelSetup.access.gatewayTooOld"
                  : "modelSetup.access.adminRequired",
              )}
            </p>
          </Show>
          <Show when={advancedReady() || advancedOpen() || setupAccess() === "allowed"}>
            <Errored
              fallback={(_error, reset) => (
                <div role="alert">
                  {t("modelProviders.catalog.localLoadError")}{" "}
                  <RetryAction
                    label={t("modelProviders.catalog.retryLocal")}
                    disabled={setupAccess() !== "allowed" || catalog.discoverDisabled}
                    onRetry={reset}
                  />
                </div>
              )}
            >
              <Loading
                fallback={
                  <div class="plugin-catalog-section" aria-busy="true">
                    <h3 class="settings-section__heading">{t("modelProviders.catalog.local")}</h3>
                    <SettingsLoadingSkeleton rows={2} />
                  </div>
                }
              >
                <ModelSetup
                  routeData={settingsSetupRoute}
                  onSetupState={({ detected }) => {
                    if (detected) {
                      search.onSettled();
                    }
                  }}
                  agentLabel={discoveryData().agentLabel}
                  credentialChoices={discoveryData().credentialChoices}
                  discoveryOpen={advancedOpen()}
                  onPrepared={() => setAdvancedOpen(true)}
                  onClose={() => setAdvancedOpen(false)}
                  inlineCatalog={(setup) => {
                    onSettled(() => {
                      setAdvancedReady(true);
                    });
                    const result = createMemo(() =>
                      setup.page.phase === "ready" ? setup.page.result : undefined,
                    );
                    const providers = createMemo(() => {
                      const detection = result();
                      if (!detection) {
                        return [];
                      }
                      return (detection.prepareOptions ?? [])
                        .map((option) => {
                          const prepared = Boolean(
                            findPreparedModelCandidate(detection, option.id),
                          );
                          return {
                            id: option.id,
                            brandId: option.brandId ?? option.id,
                            prepared,
                            label: option.label,
                            description: formatUiExternalText(option.hint ?? ""),
                            detected: Boolean(
                              prepared ||
                              detection.unavailableCandidates?.some(
                                (candidate) => candidate.id === option.id,
                              ),
                            ),
                            actionLabel: option.actionLabel ?? t("modelProviders.catalog.connect"),
                            onConnect: () => setup.onStartPrepare(option),
                          };
                        })
                        .toSorted((a, b) => a.label.localeCompare(b.label));
                    });
                    return (
                      <Show when={setupAccess() === "allowed"}>
                        <LocalCatalog
                          query={search.query}
                          connected={catalog.connected}
                          onManage={catalog.onManage}
                          providers={providers()}
                          scanning={setup.detecting === true || setup.page.phase === "loading"}
                          disabled={
                            catalog.disabled ||
                            !setup.canPrepare ||
                            setup.actionsDisabled ||
                            setup.activationUnresolved === true
                          }
                          scanDisabled={setup.actionsDisabled}
                          failed={setup.page.phase === "detect-error"}
                          scan={setup.onDetect}
                        />
                      </Show>
                    );
                  }}
                />
              </Loading>
            </Errored>
          </Show>
        </>
      )}
    />
  );
  // First-run state: an unresolved activation may still commit, so no catalog attempt may
  // replace it; detection finishing after the catalog paints sends its results below.
  const [firstRunState, setFirstRunState] = createSignal({ unresolved: false, detected: false });
  const resultsBelow = createMemo<boolean | undefined>((placed) => {
    if (placed !== undefined) {
      return placed;
    }
    const view = current().props;
    return showProviderDetails() && !view.loading ? !firstRunState().detected : undefined;
  });
  const firstRunSetup = (
    <Show when={props.firstRun}>
      <Loading>
        <FirstRunModelSetup
          discoveryOpen={firstRunDiscovery()}
          agentLabel={discoveryData().agentLabel}
          credentialChoices={discoveryData().credentialChoices}
          onSetupState={setFirstRunState}
          resultsBelow={resultsBelow() === true}
          onClose={() => {
            setFirstRunDiscovery(false);
            current().props.onRefresh();
          }}
        />
      </Loading>
    </Show>
  );
  const agentFailuresOnly = createMemo(() => {
    const failures = current().cards.filter((card) => card.catalogStatus === "unavailable");
    return (
      failures.length > 0 &&
      failures.every((card) => props.controller.installedAgents.owns(card.id))
    );
  });
  const loginGroups = (providers?: string[]) =>
    buildLoginProviders({
      providers,
      authStatus: props.controller.mutations.authStatus(),
      allowQuickApiKey: true,
    });
  const catalogProviders = createMemo(() => loginGroups());
  const connectableProviders = createMemo(
    () => new Set(catalogProviders().flatMap((group) => group.authProviders)),
  );
  const agentModel = createMemo(() => {
    const view = current().props;
    const model = view.agentModelRef ? splitTrailingAuthProfile(view.agentModelRef).model : "";
    if (!model || model === splitTrailingAuthProfile(view.defaultModels.primary).model) {
      return undefined;
    }
    const name = view.configuredModels.find((entry) => modelCatalogRef(entry) === model)?.name;
    return t("modelProviders.defaults.agentModel", {
      agent: view.credentialAgentLabel,
      model: name ?? model,
    });
  });
  return (
    <ModelProvidersPageShell
      body={
        <ModelProviders
          {...current().props}
          defaultsSaving={props.controller.mutations.defaultsSaving()}
          defaultsSavingField={props.controller.mutations.defaultsSavingField()}
          defaultsSaved={props.controller.mutations.defaultsSaved()}
          logoutSaving={props.controller.logoutSaving()}
          providerDetailsReady={showProviderDetails()}
          initialConfigPending={current().initialConfigPending}
          localDiscoveryAvailable={setupAccess() === "allowed"}
          accountRecovery={<Recovery />}
          firstRunSetup={firstRunSetup}
          firstRunUnresolved={firstRunState().unresolved}
          installedAgents={current().installedAgentsAvailable ? installedAgents : undefined}
          modelPull={modelPull}
          agentModel={agentModel()}
          catalogReceipt={agentFailuresOnly() ? undefined : current().props.catalogReceipt}
          catalogDiscoveryError={agentFailuresOnly() ? null : current().props.catalogDiscoveryError}
          catalogProviders={catalogProviders()}
          renderCatalog={props.firstRun ? undefined : InlineCatalog}
          canConnect={(card) => {
            const providers = connectableProviders();
            return (
              providers.has(card.id) || card.credentialProviderIds.some((id) => providers.has(id))
            );
          }}
          onCatalogConnect={(providerId, trigger, owner) => {
            const { login } = props.controller;
            const groups = owner ? loginGroups([owner]) : catalogProviders();
            const group = groups.find((entry) => entry.id === providerId);
            if (group && current().props.canMutate && !login.busy && !firstRunState().unresolved) {
              login.setReturnFocusTarget(trigger);
              if (!login.enter(group)) {
                void login.open(group.authProviders, { select: group.id, returnTarget: trigger });
              }
            }
          }}
          onDiscover={() => setFirstRunDiscovery(true)}
          discoverDisabled={
            !current().props.canMutate ||
            firstRunDiscovery() ||
            current().props.loginBusy ||
            current().props.addProviderOpen
          }
        />
      }
      loginMessage={current().loginMessage}
      login={
        <>
          <Login />
        </>
      }
    />
  );
}

type ModelProvidersPageProps = {
  routeData?: ModelProvidersRouteData;
  loaderPending?: boolean;
};

function SettingsModelProviders(props: ModelProvidersPageProps) {
  const controller = createModelProviders(useApplication(), props);
  return <ModelProvidersContent controller={controller} />;
}

function FirstRunModelProviders(props: ModelProvidersPageProps) {
  const context: ApplicationContext = useApplication();
  const firstRunContext: ApplicationContext = Object.create(context, {
    settingsAgentSelection: { value: context.agentSelection },
  });
  const controller = createModelProviders(firstRunContext, props);
  return <ModelProvidersContent controller={controller} firstRun />;
}

function ModelProvidersPageBody(props: ModelProvidersPageProps) {
  const context = useApplication();
  const waitingForMode = () =>
    !props.routeData &&
    new URLSearchParams(context.router.getState().location.search).has("firstRun");
  return (
    <Show
      when={!waitingForMode()}
      fallback={
        <ModelProvidersPageShell
          body={
            <div class="model-providers__loading">
              <SettingsLoadingSkeleton rows={2} />
            </div>
          }
          login={undefined}
        />
      }
    >
      <Show
        when={props.routeData?.firstRun === true}
        fallback={<SettingsModelProviders {...props} />}
      >
        <FirstRunModelProviders {...props} />
      </Show>
    </Show>
  );
}

export function ModelProvidersPage(props: ModelProvidersPageProps) {
  return (
    <openclaw-model-providers-page>
      <ModelProvidersPageBody {...props} />
    </openclaw-model-providers-page>
  );
}
