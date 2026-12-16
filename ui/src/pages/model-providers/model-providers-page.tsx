import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, lazy, Loading, Show } from "solid-js";
import { splitTrailingAuthProfile } from "../../../../src/agents/model-ref-profile.js";
import type { ApplicationContext } from "../../app/context-types.ts";
import { ApplicationProvider, useApplication } from "../../lib/reactive/context.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { ModelDialogHost } from "../model-setup/model-dialog.tsx";
import type { ModelSetupViewProps } from "../model-setup/view-types.ts";
import { modelCatalogRef } from "./data.ts";
import { buildLoginProviders } from "./login-providers.ts";
import { ModelProviderAccountRecovery, ModelProviderLoginView } from "./login-view.tsx";
import { createModelProviders, type ModelProvidersOwner } from "./model-providers-controller.ts";
import { ProviderCatalog } from "./provider-catalog.tsx";
import type { ModelProvidersRouteData } from "./route.ts";
import {
  AddProvider,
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
  const discoveryData = createMemo(() => ({
    ...current().discovery,
    firstRun: props.firstRun === true,
  }));
  const InstalledAgents = () =>
    props.controller.installedAgents.render(
      cards,
      props.controller.retryCatalog,
      catalogDiscovering,
    );
  const Catalog = (data: { setup: ModelSetupViewProps }) => (
    <ProviderCatalog
      providers={catalogProviders()}
      setup={data.setup}
      active={!props.controller.login.busy && !current().props.addProviderOpen}
      disabled={!current().props.canMutate || firstRunState().unresolved}
      providerQuery={current().props.providerQuery}
      searchRef={current().props.catalogSearchRef}
      onClose={() => props.controller.discovery.close()}
      onConnect={(group) => {
        const { login } = props.controller;
        if (current().props.canMutate && !login.busy && !login.enter(group)) {
          void login.open(group.authProviders, { select: group.id });
        }
      }}
    />
  );
  const Discovery = () =>
    props.controller.discovery.render(discoveryData, (setup) => <Catalog setup={setup()} />);
  const installedAgents = <InstalledAgents />;
  const modelPull = (
    <props.controller.ModelPullSection
      onPulled={() => current().props.onRefresh()}
      configuredProviders={configuredProviders()}
    />
  );
  const [firstRunState, setFirstRunState] = createSignal({ unresolved: false, detected: false });
  const resultsBelow = createMemo<boolean | undefined>((placed) => {
    if (placed !== undefined) {
      return placed;
    }
    const view = current().props;
    return showProviderDetails() && !view.loading ? !firstRunState().detected : undefined;
  });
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
  const Content = (page: {
    setup?: () => ModelSetupViewProps;
    summary?: JSX.Element;
    dialogs?: () => JSX.Element;
  }) => (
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
          firstRunSetup={page.summary}
          firstRunUnresolved={firstRunState().unresolved}
          installedAgents={current().installedAgentsAvailable ? installedAgents : undefined}
          modelPull={modelPull}
          agentModel={agentModel()}
          catalogReceipt={agentFailuresOnly() ? undefined : current().props.catalogReceipt}
          catalogDiscoveryError={agentFailuresOnly() ? null : current().props.catalogDiscoveryError}
          canConnect={(card) => {
            const providers = connectableProviders();
            return (
              providers.has(card.id) || card.credentialProviderIds.some((id) => providers.has(id))
            );
          }}
          onDiscover={() => current().props.onDiscover()}
          discoverDisabled={
            !current().props.canMutate ||
            props.controller.discovery.busy ||
            current().props.loginBusy ||
            current().props.addProviderOpen ||
            Boolean(
              page.setup &&
              (page.setup().wizard.phase !== "idle" || page.setup().activation.phase === "success"),
            )
          }
        />
      }
      loginMessage={current().loginMessage}
      login={
        <ModelDialogHost
          open={
            props.controller.discovery.busy ||
            props.controller.login.busy ||
            current().props.addProviderOpen ||
            Boolean(
              page.setup &&
              (page.setup().wizard.phase !== "idle" || page.setup().activation.phase === "success"),
            )
          }
          onClose={() => {
            if (props.controller.discovery.busy) {
              props.controller.discovery.close();
            }
          }}
        >
          <Login />
          <Show when={page.setup} fallback={<Discovery />}>
            {(setup) => (
              <>
                <Show when={props.controller.discovery.busy}>
                  <Catalog setup={setup()()} />
                </Show>
                {page.dialogs?.()}
              </>
            )}
          </Show>
          <AddProvider {...current().props} />
        </ModelDialogHost>
      }
    />
  );
  return (
    <Show when={props.firstRun} fallback={<Content />}>
      <Loading>
        <FirstRunModelSetup
          discoveryOpen={props.controller.discovery.busy}
          agentLabel={discoveryData().agentLabel}
          credentialChoices={discoveryData().credentialChoices}
          onFirstRunState={setFirstRunState}
          resultsBelow={resultsBelow() === true}
          onClose={() => {
            if (props.controller.discovery.busy) {
              props.controller.discovery.close();
            } else {
              current().props.onRefresh();
            }
          }}
          renderContent={(setup, Summary, Dialogs) => (
            <Content setup={setup} summary={<Summary />} dialogs={Dialogs} />
          )}
        />
      </Loading>
    </Show>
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
  const firstRunContext: ApplicationContext = Object.create(context, {
    settingsAgentSelection: { value: context.agentSelection },
  });
  const controller = createModelProviders(firstRunContext, props);
  return (
    <ApplicationProvider value={firstRunContext}>
      <ModelProvidersContent controller={controller} firstRun />
    </ApplicationProvider>
  );
}

export function ModelProvidersPageBody(props: ModelProvidersPageProps) {
  const firstRun = createMemo(() => props.routeData?.firstRun === true);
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
