import type { JSX } from "@solidjs/web";
import { createMemo, createSignal, Errored, lazy, Loading, onSettled, Show } from "solid-js";
import { splitTrailingAuthProfile } from "../../../../src/agents/model-ref-profile.js";
import type { ApplicationContext } from "../../app/context-types.ts";
import { InlineAlert } from "../../components/solid/inline-alert.tsx";
import { canonicalModelAuthProviderId } from "../../lib/model-auth.ts";
import { ApplicationProvider, useApplication } from "../../lib/reactive/context.ts";
import { t } from "../../lib/reactive/i18n.ts";
import { createPendingFocus } from "../../lib/reactive/pending-focus.ts";
import { ModelDialog, ModelDialogHost } from "../model-setup/model-dialog.tsx";
import type { ModelSetupFirstRunState } from "../model-setup/model-setup-owner.ts";
import type { ModelSetupViewProps } from "../model-setup/view-types.ts";
import { ModelSetupWizard } from "../model-setup/wizard-view-solid.tsx";
import { modelCatalogRef } from "./data.ts";
import type { HowToStartAnswer } from "./how-to-start.tsx";
import { buildLoginProviders, findFreeStart } from "./login-providers.ts";
import { createModelProviders, type ModelProvidersOwner } from "./model-providers-controller.ts";
import type { ModelProvidersRouteData } from "./route.ts";
import { isProviderUsable, providerSignInRejected } from "./view-status.tsx";
import {
  ModelProviderAccountRecovery,
  ModelProviders,
  renderModelProvidersPageShell as ModelProvidersPageShell,
} from "./view.tsx";

const ModelProviderLoginView = lazy(() => import("./login-view.tsx"), {
  export: "ModelProviderLoginView",
});
const AddProvider = lazy(() => import("./login-view.tsx"), { export: "AddProvider" });
const ProviderCatalog = lazy(() => import("./provider-catalog.tsx"), { export: "ProviderCatalog" });
const FirstRunProviderSetup = lazy(() => import("../model-setup/view.tsx"), {
  export: "FirstRunProviderSetup",
});

export function ModelProvidersContent(props: {
  controller: ModelProvidersOwner;
  firstRun?: boolean;
}) {
  const current = createMemo(() => props.controller.viewProps());
  let catalogSearch: HTMLInputElement | undefined;
  let opener: HTMLElement | undefined;
  const captureOpener = () => {
    const active = document.activeElement;
    opener = active instanceof HTMLButtonElement ? active : undefined;
  };
  createPendingFocus(
    () =>
      props.controller.discovery.busy ||
      props.controller.login.busy ||
      current().props.addProviderOpen,
    {
      requested: (open, wasOpen) => !open && wasOpen === true,
      focus: () => {
        const target = opener;
        opener = undefined;
        onSettled(() => {
          if (target?.isConnected && document.activeElement === document.body) {
            target.focus({ preventScroll: true });
          }
        });
      },
    },
  );
  let initialLoadComplete = false;
  const showProviderDetails = createMemo(() => {
    const snapshot = current();
    if (
      snapshot.props.connected &&
      !snapshot.props.loading &&
      (!snapshot.initialConfigLoading ||
        snapshot.props.configuredModels.length > 0 ||
        snapshot.props.cards.length > 0 ||
        snapshot.props.error) &&
      props.controller.installedAgents.initialized
    ) {
      initialLoadComplete = true;
    }
    return initialLoadComplete || !snapshot.props.connected;
  });
  const Recovery = () => <ModelProviderAccountRecovery controller={props.controller.login} />;
  const keyWizard = () => props.controller.keyWizard().viewProps({ mode: "activate" });
  const Login = () => (
    <ModelProviderLoginView
      controller={props.controller.login}
      onClose={() => {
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
  const discoveryData = createMemo(
    () => ({
      ...current().discovery,
      firstRun: props.firstRun === true,
    }),
    { lazy: true },
  );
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
    { lazy: true },
  );
  const Catalog = (data: { setup: ModelSetupViewProps | undefined; retrySetup?: () => void }) => (
    <ProviderCatalog
      providers={catalogProviders()}
      connected={connectedProviders()}
      method={catalogMethod()}
      inventory={current().props}
      onBack={catalogMethod() ? () => props.controller.discovery.close() : undefined}
      agentLabel={discoveryData().agentLabel}
      setup={data.setup}
      retrySetup={current().discovery.browseOnly ? undefined : data.retrySetup}
      active={!props.controller.login.busy && !current().props.addProviderOpen}
      disabled={!current().props.canMutate || firstRunState().unresolved}
      providerQuery={current().props.providerQuery}
      searchRef={(element) => {
        catalogSearch = element;
        current().props.catalogSearchRef(element);
      }}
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
    props.controller.discovery.render(discoveryData, (setup, retrySetup) => (
      <Catalog setup={setup()} retrySetup={retrySetup()} />
    ));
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
  const resultsBelow = createMemo<boolean | undefined>(
    (placed) => {
      if (placed !== undefined) {
        return placed;
      }
      const view = current().props;
      return showProviderDetails() && !view.loading ? !firstRunState().detected : undefined;
    },
    { lazy: true },
  );
  const agentFailuresOnly = createMemo(() => {
    const failures = current().cards.filter((card) => card.catalogStatus === "unavailable");
    return (
      failures.length > 0 &&
      failures.every((card) => props.controller.installedAgents.owns(card.id))
    );
  });
  const catalogProviders = createMemo(
    () =>
      buildLoginProviders({
        authStatus: props.controller.mutations.authStatus(),
        allowQuickApiKey: true,
      }),
    { lazy: true },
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
    { lazy: true },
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
  const closeAccount = () => {
    if (current().props.addProviderOpen) {
      current().props.onAddProviderToggle();
      return;
    }
    const { login } = props.controller;
    const picker = login.pickerView();
    if (picker) {
      picker.onClose();
      return;
    }
    const wizard = login.wizardViewProps;
    if (wizard.state.phase === "starting" || wizard.state.phase === "step") {
      wizard.onCancel();
    } else {
      wizard.onClose();
    }
  };
  const DeferredPane = (pane: { account?: boolean; children: JSX.Element }) => {
    const close = () => (pane.account ? closeAccount() : props.controller.discovery.close());
    const label = () =>
      t(pane.account ? "modelProviders.login.title" : "modelProviders.catalog.title");
    const Feedback = (state: { retry?: () => void }) => {
      let closeButton: HTMLButtonElement | undefined;
      let retryButton: HTMLButtonElement | undefined;
      return (
        <ModelDialog
          label={label()}
          initialFocus={() => (state.retry ? retryButton : closeButton) ?? null}
          onCancel={close}
          onBack={pane.account ? close : undefined}
        >
          <div
            class="oc-dialog model-setup-wizard"
            style={{ "grid-template-rows": "minmax(0, 1fr) auto" }}
          >
            <div
              class="oc-dialog__body model-setup-wizard__body"
              role={state.retry ? "alert" : "status"}
            >
              {t(state.retry ? "modelProviders.requestFailed" : "common.loading")}
            </div>
            <openclaw-modal-actions class="oc-dialog__footer">
              <button
                class="btn"
                ref={(element) => {
                  closeButton = element;
                }}
                onClick={close}
              >
                {t("common.close")}
              </button>
              <button
                class="btn primary"
                ref={(element) => {
                  retryButton = element;
                }}
                disabled={!state.retry}
                style={{ visibility: state.retry ? undefined : "hidden" }}
                aria-label={t("modelProviders.actionNamed", {
                  action: t("common.retry"),
                  name: label(),
                })}
                onClick={() => state.retry?.()}
              >
                {t("common.retry")}
              </button>
            </openclaw-modal-actions>
          </div>
        </ModelDialog>
      );
    };
    return (
      <Errored fallback={(_, retry) => <Feedback retry={retry} />}>
        <Loading
          fallback={pane.account ? <Feedback /> : <p role="status">{t("common.loading")}</p>}
        >
          {pane.children}
        </Loading>
      </Errored>
    );
  };
  const Content = (page: {
    setup?: () => ModelSetupViewProps;
    summary?: JSX.Element;
    dialogs?: () => JSX.Element;
    retrySetup?: () => void;
  }) => (
    <ModelProvidersPageShell
      firstRun={props.firstRun}
      body={
        <ModelProviders
          {...current().props}
          defaultsSaving={props.controller.mutations.defaultsSaving()}
          defaultsSavingField={props.controller.mutations.defaultsSavingField()}
          defaultsSaved={props.controller.mutations.defaultsSaved()}
          logoutSaving={props.controller.logoutSaving()}
          providerDetailsReady={showProviderDetails()}
          accountRecovery={<Recovery />}
          firstRunSetup={
            props.firstRun
              ? { summary: page.summary, resultsBelow: resultsBelow() === true }
              : undefined
          }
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
          aiAlreadyFound={
            props.firstRun && !firstRunState().detected && !page.retrySetup ? undefined : aiFound()
          }
          onStartFree={() => {
            const free = freeStart();
            if (free && canConnect()) {
              captureOpener();
              props.controller.login.startChoice(free.choice, true);
            }
          }}
          onSignInAgain={(provider, account) => {
            captureOpener();
            void current().props.onSignInAgain(provider, account);
          }}
          onConnect={(card) => {
            captureOpener();
            void current().props.onConnect(card);
          }}
          onBrowseProviders={(answer) => {
            captureOpener();
            setCatalogMethod(answer);
            current().props.onDiscover();
          }}
          onDiscover={() => {
            captureOpener();
            setCatalogMethod(undefined);
            current().props.onDiscover();
          }}
          discoverDisabled={!current().discovery.canBrowse}
        />
      }
      loginMessage={current().loginMessage}
      login={
        <ModelDialogHost
          catalogLabel={
            current().discovery.browseOnly ? t("modelProviders.catalog.browse") : undefined
          }
          catalogFocus={() => catalogSearch}
          catalogOpen={props.controller.discovery.busy}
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
              page.setup?.().onManualProviderChange("");
              props.controller.discovery.close();
            }
          }}
        >
          <Show when={props.controller.login.busy || current().props.addProviderOpen}>
            <DeferredPane account>
              <Show when={current().props.addProviderOpen} fallback={<Login />}>
                <Show
                  when={keyWizard().state.phase === "idle"}
                  fallback={
                    <ModelSetupWizard
                      {...keyWizard()}
                      onBack={keyWizard().onCancel}
                      cancellationNotice={t("modelProviders.catalog.checkingSavedKey")}
                    />
                  }
                >
                  <AddProvider
                    {...current().props}
                    onNewFirstKey={() => {
                      const view = current().props;
                      const setup = page.setup?.() ?? props.controller.discovery.setup;
                      if (
                        view.canMutate &&
                        props.controller.discovery.busy &&
                        setup?.page.phase === "ready" &&
                        setup.page.result.manualProviders.some(
                          (option) =>
                            option.id === view.addProviderId &&
                            option.modelTarget !== "utility" &&
                            !setup.credentialChoices?.includes(option.id),
                        )
                      ) {
                        const provider = view.addProviderId;
                        const key = view.addProviderKey;
                        view.onAddProviderToggle();
                        setup.onManualProviderChange(provider);
                        setup.onManualApiKeyChange(key);
                        setup.onManualConnect();
                        return;
                      }
                      view.onAddProvider(true);
                    }}
                  />
                </Show>
              </Show>
            </DeferredPane>
          </Show>
          <DeferredPane>
            <Show when={props.firstRun} fallback={<Discovery />}>
              <Show when={props.controller.discovery.busy}>
                <Catalog setup={page.setup?.()} retrySetup={page.retrySetup} />
              </Show>
              {page.dialogs?.()}
            </Show>
          </DeferredPane>
        </ModelDialogHost>
      }
    />
  );
  const FirstRun = () => {
    const [owner, setOwner] = createSignal<{
      setup: () => ModelSetupViewProps;
      dialogs: () => JSX.Element;
    }>();
    const [retrySetup, setRetrySetup] = createSignal<() => void>();
    const summary = (
      <Errored
        fallback={(_, retry) => {
          onSettled(() => {
            setRetrySetup(() => retry);
            return () => setRetrySetup(undefined);
          });
          return (
            <Show when={!props.controller.discovery.busy}>
              <div class="model-setup__results--below">
                <InlineAlert tone="warning" role="alert">
                  <p>{t("modelProviders.catalog.localUnavailable")}</p>
                  <button
                    class="btn btn--sm"
                    aria-label={t("modelProviders.actionNamed", {
                      action: t("common.retry"),
                      name: t("modelProviders.catalog.localModels"),
                    })}
                    onClick={() => retry()}
                  >
                    {t("common.retry")}
                  </button>
                </InlineAlert>
              </div>
            </Show>
          );
        }}
      >
        <Loading>
          <FirstRunProviderSetup
            onReady={(page) => {
              setOwner(page);
              return () => setOwner(undefined);
            }}
            discoveryOpen={props.controller.discovery.busy}
            agentLabel={discoveryData().agentLabel}
            credentialChoices={discoveryData().credentialChoices}
            resultsBelow={resultsBelow() === true}
            onFirstRunState={setFirstRunState}
            onClose={() => {
              if (props.controller.discovery.busy) {
                props.controller.discovery.close();
              } else {
                current().props.onRefresh();
              }
            }}
          />
        </Loading>
      </Errored>
    );
    return (
      <Content
        summary={summary}
        setup={owner()?.setup}
        dialogs={owner()?.dialogs}
        retrySetup={retrySetup()}
      />
    );
  };
  return (
    <Show when={props.firstRun} fallback={<Content />}>
      <FirstRun />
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
