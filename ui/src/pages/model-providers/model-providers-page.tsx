import {
  createMemo,
  createSignal,
  Errored,
  lazy,
  Loading,
  Show,
  type ComponentProps,
} from "solid-js";
import { splitTrailingAuthProfile } from "../../../../src/agents/model-ref-profile.js";
import type { ApplicationContext } from "../../app/context-types.ts";
import { SettingsLoadingSkeleton } from "../../components/solid/settings-ui.tsx";
import { formatUiExternalText } from "../../lib/format-error.ts";
import { useApplication } from "../../lib/reactive/context.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { findPreparedModelCandidate } from "../model-setup/prepare-options.ts";
import { modelCatalogRef } from "./data.ts";
import { buildLoginProviders } from "./login-providers.ts";
import { ModelProviderAccountRecovery, ModelProviderLoginView } from "./login-view.tsx";
import { createModelProviders, type ModelProvidersOwner } from "./model-providers-controller.ts";
import { LocalCatalog, ProviderCatalog } from "./provider-catalog.tsx";
import { modelProvidersFirstRun, type ModelProvidersRouteData } from "./route.ts";
import {
  ModelProviders,
  renderModelProvidersPageShell as ModelProvidersPageShell,
} from "./view.tsx";

// The route loader starts this import with first-run data, so detected models arrive with the page.
const FirstRunModelSetup = lazy(() => import("../model-setup/model-setup-page.tsx"), {
  export: "FirstRunModelSetup",
});
const ModelSetup = lazy(() => import("../model-setup/model-setup-page.tsx"), {
  export: "ModelSetupPage",
});
const settingsSetupRoute = { firstRun: false } as const;

export function ModelProvidersContent(props: {
  controller: ModelProvidersOwner;
  /** First-run setup adds detected models, activation recovery and the onboarding handoff. */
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
  const catalogDiscovering = createMemo(() => current().props.catalogDiscovering);
  const discoveryData = createMemo(() => current().discovery);
  const InstalledAgents = () =>
    props.controller.installedAgents.render(
      cards,
      props.controller.retryCatalog,
      catalogDiscovering,
    );
  const installedAgents = <InstalledAgents />;
  // First-run setup owns local discovery, so its activations keep their recovery receipt.
  const [firstRunDiscovery, setFirstRunDiscovery] = createSignal(false);
  const [advancedOpen, setAdvancedOpen] = createSignal(false);
  const InlineCatalog = (catalog: ComponentProps<typeof ProviderCatalog>) => (
    <ProviderCatalog
      {...catalog}
      onDiscover={() => setAdvancedOpen(true)}
      renderLocal={(search) => (
        <Errored fallback={() => <p role="alert">{t("modelProviders.catalog.localLoadError")}</p>}>
          <Loading
            fallback={
              <div aria-busy="true">
                <h3>{t("modelProviders.catalog.local")}</h3>
                <SettingsLoadingSkeleton rows={2} />
              </div>
            }
          >
            <ModelSetup
              routeData={settingsSetupRoute}
              onSetupState={({ detected }) => {
                if (detected) search.onSettled();
              }}
              agentLabel={discoveryData().agentLabel}
              credentialChoices={discoveryData().credentialChoices}
              discoveryOpen={advancedOpen()}
              onClose={() => {
                setAdvancedOpen(false);
                current().props.onRefresh();
              }}
              inlineCatalog={(setup) => {
                const result = createMemo(() =>
                  setup.page.phase === "ready" ? setup.page.result : undefined,
                );
                const providers = createMemo(() => {
                  const detection = result();
                  if (!detection) {
                    return [];
                  }
                  return (detection.prepareOptions ?? [])
                    .map((option) => ({
                      id: option.id,
                      brandId: option.brandId ?? option.id,
                      label: option.label,
                      description: formatUiExternalText(option.hint ?? ""),
                      detected: Boolean(
                        findPreparedModelCandidate(detection, option.id) ||
                        detection.unavailableCandidates?.some(
                          (candidate) => candidate.id === option.id,
                        ),
                      ),
                      actionLabel: option.actionLabel ?? t("modelProviders.catalog.connect"),
                      onConnect: () => setup.onStartPrepare(option),
                    }))
                    .toSorted((a, b) => a.label.localeCompare(b.label));
                });
                return (
                  <Show
                    when={setup.canAdmin && !setup.gatewayTooOld}
                    fallback={
                      <p role="note">
                        {t(
                          setup.canAdmin
                            ? "modelSetup.access.gatewayTooOld"
                            : "modelSetup.access.adminRequired",
                        )}
                      </p>
                    }
                  >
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
  // Installed agents report their own listing failures on their rows; an error naming only them
  // repeats that. A failing provider without a card isn't set up, so it stays quiet too.
  const agentFailuresOnly = createMemo(() => {
    const failures = current().cards.filter((card) => card.catalogStatus === "unavailable");
    return (
      failures.length > 0 &&
      failures.every((card) => props.controller.installedAgents.owns(card.id))
    );
  });
  // The catalog and provider rows show the same ways to connect. Typing doesn't change them.
  const catalogProviders = createMemo(() =>
    buildLoginProviders({
      authStatus: props.controller.mutations.authStatus(),
      allowQuickApiKey: true,
    }),
  );
  const connectableProviders = createMemo(
    () => new Set(catalogProviders().flatMap((group) => group.authProviders)),
  );
  // Sign-in sets the agent's own model and leaves the global default alone, so the default row
  // names the model this agent really uses when the two differ.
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
          accountRecovery={<Recovery />}
          firstRunSetup={firstRunSetup}
          firstRunUnresolved={firstRunState().unresolved}
          installedAgents={current().installedAgentsAvailable ? installedAgents : undefined}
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
          onCatalogConnect={(providerId) => {
            const { login } = props.controller;
            const group = catalogProviders().find((entry) => entry.id === providerId);
            // A provider with one way in starts it; the rest open its method step.
            if (
              group &&
              current().props.canMutate &&
              !login.busy &&
              !firstRunState().unresolved &&
              !login.enter(group)
            ) {
              void login.open(group.authProviders, { select: group.id });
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

export type ModelProvidersPageProps = {
  routeData?: ModelProvidersRouteData;
  loaderPending?: boolean;
};

function SettingsModelProviders(props: ModelProvidersPageProps) {
  const controller = createModelProviders(useApplication(), props);
  return <ModelProvidersContent controller={controller} />;
}

function FirstRunModelProviders(props: ModelProvidersPageProps) {
  const context: ApplicationContext = useApplication();
  // First run sets up the agent the app uses, so that is the agent this Models page edits.
  const firstRunContext: ApplicationContext = Object.create(context, {
    settingsAgentSelection: { value: context.agentSelection },
  });
  const controller = createModelProviders(firstRunContext, props);
  return <ModelProvidersContent controller={controller} firstRun />;
}

export function ModelProvidersPageBody(props: ModelProvidersPageProps) {
  // Each mode keeps one selection owner for its mount; changing mode remounts the page body.
  const context = useApplication();
  // A first-run URL does not yet identify the agent that owns its activation receipt.
  const waitingForFirstRun = () =>
    !props.routeData && modelProvidersFirstRun(context.router.getState().location.search);
  return (
    <Show
      when={!waitingForFirstRun()}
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
