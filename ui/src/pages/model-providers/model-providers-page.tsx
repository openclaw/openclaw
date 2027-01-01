import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, Show } from "solid-js";
import { splitTrailingAuthProfile } from "../../../../src/agents/model-ref-profile.js";
import type { ApplicationContext } from "../../app/context-types.ts";
import { canonicalModelAuthProviderId } from "../../lib/model-auth.ts";
import { ApplicationProvider, useApplication } from "../../lib/reactive/context.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { ModelDialogHost } from "../model-setup/model-dialog.tsx";
import {
  createModelSetup,
  type ModelSetupFirstRunState,
} from "../model-setup/model-setup-owner.ts";
import type { ModelSetupViewProps } from "../model-setup/view-types.ts";
import { FirstRunSummary, ModelSetupView } from "../model-setup/view.tsx";
import { modelCatalogRef } from "./data.ts";
import type { HowToStartAnswer } from "./how-to-start.tsx";
import { buildLoginProviders, findFreeStart } from "./login-providers.ts";
import { ModelProviderAccountRecovery, ModelProviderLoginView } from "./login-view.tsx";
import { createModelProviders, type ModelProvidersOwner } from "./model-providers-controller.ts";
import { ProviderCatalog } from "./provider-catalog.tsx";
import type { ModelProvidersRouteData } from "./route.ts";
import { isProviderUsable, providerSignInRejected } from "./view-status.tsx";
import {
  AddProvider,
  ModelProviders,
  renderModelProvidersPageShell as ModelProvidersPageShell,
} from "./view.tsx";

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
  const Login = () => (
    <ModelProviderLoginView
      controller={props.controller.login}
      onComplete={() => {
        if (props.controller.discovery.busy) {
          props.controller.discovery.close();
        }
      }}
    />
  );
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
  const [catalogMethod, setCatalogMethod] = createSignal<HowToStartAnswer | "local">();
  const connectedProviders = createMemo(
    () =>
      new Set(
        cards()
          .filter((card) => isProviderUsable(card) && !providerSignInRejected(card))
          .flatMap((card) =>
            [card.id, ...card.credentialProviderIds].map(canonicalModelAuthProviderId),
          ),
      ),
  );
  const Catalog = (data: { setup: ModelSetupViewProps | undefined }) => (
    <ProviderCatalog
      providers={catalogProviders().filter(
        (provider) =>
          !catalogMethod() ||
          catalogMethod() === "local" ||
          (catalogMethod() === "api-key"
            ? provider.apiKeyProviders.length > 0 ||
              provider.choices.some((choice) => choice.kind === "secret")
            : provider.choices.some((choice) => choice.kind !== "secret")),
      )}
      connected={connectedProviders()}
      accountsOnly={Boolean(catalogMethod()) && catalogMethod() !== "local"}
      initialLocalOnly={catalogMethod() === "local"}
      onBack={catalogMethod() ? () => props.controller.discovery.close() : undefined}
      description={
        catalogMethod() === "subscription"
          ? t("modelProviders.start.subscriptionDescription")
          : t("modelSetup.discovery.description", { agent: discoveryData().agentLabel })
      }
      setup={data.setup}
      active={!props.controller.login.busy && !current().props.addProviderOpen}
      disabled={!current().props.canMutate || firstRunState().unresolved}
      providerQuery={current().props.providerQuery}
      searchRef={current().props.catalogSearchRef}
      onClose={() => props.controller.discovery.close()}
      onConnect={(group, trigger) => {
        const { login } = props.controller;
        if (canConnect()) {
          login.setReturnFocusTarget(trigger);
          if (!login.enter(group)) {
            void login.open(group.authProviders, { select: group.id, returnTarget: trigger });
          }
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
  const [firstRunState, setFirstRunState] = createSignal<ModelSetupFirstRunState>({
    unresolved: false,
    detected: false,
    candidates: [],
  });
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
          firstRunSetup={page.summary ? () => page.summary : undefined}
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
          freeProvider={freeStart()}
          aiAlreadyFound={props.firstRun && !firstRunState().detected ? undefined : aiFound()}
          onStartFree={() => {
            const free = freeStart();
            if (free && canConnect()) {
              props.controller.login.startChoice(free.choice, true);
            }
          }}
          onBrowseProviders={(answer) => {
            setCatalogMethod(answer);
            current().props.onDiscover();
          }}
          onDiscover={() => {
            setCatalogMethod(undefined);
            current().props.onDiscover();
          }}
          discoverDisabled={!current().props.canMutate}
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
  const FirstRunContent = () => {
    let host!: HTMLElement;
    const owner = createModelSetup(
      {
        routeData: { firstRun: true },
        get host() {
          return host;
        },
        get discoveryOpen() {
          return props.controller.discovery.busy;
        },
        get agentLabel() {
          return discoveryData().agentLabel;
        },
        get credentialChoices() {
          return discoveryData().credentialChoices;
        },
        get resultsBelow() {
          return resultsBelow() === true;
        },
        onFirstRunState: setFirstRunState,
        onClose: () => {
          if (props.controller.discovery.busy) {
            props.controller.discovery.close();
          } else {
            current().props.onRefresh();
          }
        },
      },
      useApplication(),
    );
    const setup = createMemo(owner.view);
    return (
      <openclaw-model-setup-page
        ref={(element) => {
          host = element;
        }}
      >
        <Content
          setup={setup}
          summary={<FirstRunSummary {...setup()} />}
          dialogs={() => (
            <ModelSetupView
              {...setup()}
              discoveryOpen={false}
              showSummary={false}
              wizardBusy={owner.wizardSaving()}
              revision={owner.revision}
            />
          )}
        />
      </openclaw-model-setup-page>
    );
  };
  return (
    <Show when={props.firstRun} fallback={<Content />}>
      <FirstRunContent />
    </Show>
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
    <ApplicationProvider value={firstRunContext}>
      <ModelProvidersContent controller={controller} firstRun />
    </ApplicationProvider>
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
