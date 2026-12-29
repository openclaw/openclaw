import { createMemo, createSignal, lazy, Loading, Show } from "solid-js";
import { splitTrailingAuthProfile } from "../../../../src/agents/model-ref-profile.js";
import type { ApplicationContext } from "../../app/context-types.ts";
import { ComputerControl } from "../../components/computer-control.tsx";
import { useApplication } from "../../lib/reactive/context.ts";
import { t } from "../../lib/reactive/i18n.ts";
import type { ModelSetupFirstRunState } from "../model-setup/model-setup-owner.ts";
import { modelCatalogRef } from "./data.ts";
import { buildLoginProviders, findFreeStart } from "./login-providers.ts";
import { ModelProviderAccountRecovery, ModelProviderLoginView } from "./login-view.tsx";
import { createModelProviders, type ModelProvidersOwner } from "./model-providers-controller.ts";
import type { ModelProvidersRouteData } from "./route.ts";
import {
  ModelProviders,
  renderModelProvidersPageShell as ModelProvidersPageShell,
} from "./view.tsx";

const FirstRunModelSetup = lazy(() => import("../model-setup/model-setup-page.tsx"), {
  export: "FirstRunModelSetup",
});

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
  const Discovery = () => props.controller.discovery.render(discoveryData);
  const installedAgents = <InstalledAgents />;
  const modelPull = (
    <props.controller.ModelPullSection
      onPulled={() => current().props.onRefresh()}
      configuredProviders={configuredProviders()}
    />
  );
  const [firstRunDiscovery, setFirstRunDiscovery] = createSignal(false);
  const [firstRunState, setFirstRunState] = createSignal<ModelSetupFirstRunState>({
    unresolved: false,
    detected: false,
    candidates: [],
  });
  const firstRunSetup = (findingAi: () => boolean) => {
    const resultsBelow = createMemo<boolean | undefined>((placed) => {
      if (placed !== undefined) {
        return placed;
      }
      return showProviderDetails() && !current().props.loading && !findingAi()
        ? !firstRunState().detected
        : undefined;
    });
    return (
      <Loading>
        <FirstRunModelSetup
          discoveryOpen={firstRunDiscovery()}
          agentLabel={discoveryData().agentLabel}
          credentialChoices={discoveryData().credentialChoices}
          onFirstRunState={setFirstRunState}
          resultsBelow={resultsBelow() === true}
          onClose={() => {
            setFirstRunDiscovery(false);
            current().props.onRefresh();
          }}
        />
      </Loading>
    );
  };
  const agentFailuresOnly = createMemo(() => {
    const failures = current().cards.filter((card) => card.catalogStatus === "unavailable");
    return (
      failures.length > 0 &&
      failures.every((card) => props.controller.installedAgents.owns(card.id))
    );
  });
  const catalogProviders = createMemo(() =>
    buildLoginProviders({
      authStatus: props.controller.mutations.authStatus(),
      allowQuickApiKey: true,
    }),
  );
  const freeStart = createMemo(() => {
    const choice = findFreeStart(props.controller.mutations.authStatus());
    return choice && { id: choice.authProvider, label: choice.groupLabel ?? choice.label, choice };
  });
  // An installed tool without a sign-in, a refused sign-in or a utility model cannot answer.
  const aiFound = () =>
    firstRunState().candidates.some(
      ({ credentials, modelTarget }) => credentials !== false && modelTarget !== "utility",
    );
  const canConnect = () =>
    current().props.canMutate && !props.controller.login.busy && !firstRunState().unresolved;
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
          accountRecovery={<Recovery />}
          firstRunSetup={props.firstRun ? firstRunSetup : undefined}
          firstRunUnresolved={firstRunState().unresolved}
          installedAgents={current().installedAgentsAvailable ? installedAgents : undefined}
          modelPull={modelPull}
          agentModel={agentModel()}
          catalogReceipt={agentFailuresOnly() ? undefined : current().props.catalogReceipt}
          catalogDiscoveryError={agentFailuresOnly() ? null : current().props.catalogDiscoveryError}
          catalogProviders={catalogProviders()}
          canConnect={(card) => {
            const providers = connectableProviders();
            return (
              providers.has(card.id) || card.credentialProviderIds.some((id) => providers.has(id))
            );
          }}
          onCatalogConnect={(providerId, trigger) => {
            const { login } = props.controller;
            const group = catalogProviders().find((entry) => entry.id === providerId);
            if (group && canConnect()) {
              login.setReturnFocusTarget(trigger);
              if (!login.enter(group)) {
                void login.open(group.authProviders, { select: group.id, returnTarget: trigger });
              }
            }
          }}
          freeProvider={freeStart()}
          aiAlreadyFound={props.firstRun && !firstRunState().detected ? undefined : aiFound()}
          onStartFree={() => {
            const free = freeStart();
            if (free && canConnect()) {
              props.controller.login.startChoice(free.choice, true);
            }
          }}
          onDiscover={() =>
            props.firstRun ? setFirstRunDiscovery(true) : current().props.onDiscover()
          }
          discoverDisabled={
            !current().props.canMutate ||
            props.controller.discovery.busy ||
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
          <Discovery />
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
  return (
    <>
      <ModelProvidersContent controller={controller} firstRun />
      <Show when={controller.computerHandoff()} keyed>
        {(next) => <ComputerControl onContinue={next} />}
      </Show>
    </>
  );
}

function ModelProvidersPageBody(props: ModelProvidersPageProps) {
  // Until the loader answers, the URL decides. Starting as plain Settings would replace the page,
  // and drop what the person already chose, once the data arrives.
  const firstRun = createMemo(
    () =>
      props.routeData?.firstRun ??
      ["1", "explicit"].includes(new URLSearchParams(window.location.search).get("firstRun") ?? ""),
  );
  return (
    <Show when={firstRun()} fallback={<SettingsModelProviders {...props} />}>
      <FirstRunModelProviders {...props} />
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
