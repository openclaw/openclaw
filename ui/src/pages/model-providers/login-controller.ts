import { createSignal, onSettled } from "solid-js";
import type { ModelAuthStatusResult, ModelCatalogEntry } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import type { OpenClawModalDialog } from "../../components/modal-dialog.tsx";
import { createWizardLogin } from "../../components/wizard-login-controller.tsx";
import { registerSettingsEnglish } from "../../i18n/locales/en-settings.ts";
import { currentConfigObject } from "../../lib/config/config-state-model.ts";
import { formatUiError } from "../../lib/format-error.ts";
import { invalidateModelAuthStatusRequests } from "../../lib/model-auth-request-state.ts";
import { canonicalModelAuthProviderId, loadModelAuthStatus } from "../../lib/model-auth.ts";
import { ModelCatalogReader } from "../../lib/model-catalog-reader.ts";
import { readAgentModelCatalog } from "../../lib/model-catalog-store.ts";
import { registerEnglishCatalog, t } from "../../lib/reactive/i18n.ts";
import { projectSource } from "../../lib/reactive/projection.ts";
import type { ModelSetupWizardCompletion } from "../model-setup/wizard-runner.ts";
import type { ModelProviderRowMessage } from "./config-mutation.ts";
import type { ModelProviderCard } from "./data.ts";
import { createProviderModelSelection, verifiedStarterModel } from "./login-completion-models.ts";
import { createLoginSavingPresentation } from "./login-presentation.ts";
import {
  buildLoginProviders,
  directEntry,
  filterLoginProviders,
  providerAccounts,
  resolveLoginSelection,
  type LoginChoice,
  type LoginProvider,
} from "./login-providers.ts";
import { createLoginSignIn } from "./login-sign-in.ts";
import { createModelProviderStartChat } from "./login-start-chat.ts";
import "../../styles/model-providers.css";
registerEnglishCatalog(registerSettingsEnglish);

export function createModelProviderLogin(options: {
  getScope: () => {
    context: ApplicationContext;
    agentId: string | null;
    connectionEpoch: number;
    firstRun: boolean;
    authStatus?: ModelAuthStatusResult | null;
  };
  canStart: () => boolean;
  canContinue: () => boolean;
  refresh: (providerId?: string) => Promise<unknown>;
  onDiscover?: () => void;
  onApiKey?: (provider: string) => void;
}) {
  let publish: (() => void) | undefined;
  const notify = () => publish?.();
  const [query, setQuery] = createSignal("");
  const [providerSelection, setProvider] = createSignal("");
  let currentPicker: {
    providers?: string[];
    pluginId?: string;
    signInAs?: string;
    allowSetup: boolean;
    isCurrent: () => boolean;
    inventory: { value: ModelAuthStatusResult | Promise<ModelAuthStatusResult | null> };
  } | null = null;
  let inventoryRequest:
    | {
        controller: AbortController;
        result: ReturnType<typeof Promise.withResolvers<ModelAuthStatusResult | null>>;
      }
    | undefined;
  let searchInput: HTMLInputElement | undefined;
  let methodChoices: HTMLDivElement | undefined;
  let apiKeyChoice: HTMLButtonElement | undefined;
  let focusPicker: "search" | "method" | null = null;
  let returnFocusTarget: HTMLElement | undefined;
  let generation = 0;
  let mutationActive = false;
  let presentationReady: (() => void) | undefined;
  let refreshWarning: string | null = null;
  let message: ModelProviderRowMessage | undefined;
  let completionModel: ModelCatalogEntry | undefined;
  let verifiedModelRef: string | undefined;

  const wizard = createWizardLogin({
    getClient: () => options.getScope().context.gateway.snapshot.client,
    getAgentId: () => options.getScope().agentId,
    onClose: () => reset(),
    onPresentationChange: () => presentationReady?.(),
    onAnswer: (value, includeValue) => void run(() => runner.answer(value, includeValue)),
    onBackgroundCompletion: (completion) => run(() => Promise.resolve(completion), true),
    onStart: (method, intent) => signIn.onStart(method, intent),
    requestFailedMessage: () => t("modelProviders.requestFailed"),
    sessionExpiredMessage: () => t("modelProviders.login.sessionExpired"),
    recovery: {
      get onRetry() {
        return signIn.restart;
      },
      onOpenSettings: () => {
        reset();
        options.getScope().context.navigate("connection");
      },
    },
  });
  const runner = wizard.runner;
  const signIn = createLoginSignIn(options, {
    runner,
    run,
    reset,
    synchronizePresentation: () => presentation.synchronize(),
    allowSetup: () => !selection().modelRef,
    loginProviders,
  });
  const modelSelection = createProviderModelSelection({
    canChoose: () => !chat.busy && runner.state.phase === "done" && options.canContinue(),
    getModel: () => completionModel,
    setModel: (model) => (completionModel = model),
    notify,
  });
  const completionCatalog = new ModelCatalogReader(notify, {
    onResult: (catalog) =>
      modelSelection.updateCatalog(
        catalog.models,
        signIn.authProviderId,
        signIn.mode === "activate",
        verifiedModelRef,
        signIn.free,
      ),
  });
  const view = projectSource(null, {
    read: () => null,
    subscribe: (_, listener) => {
      publish = listener;
      return () => (publish = undefined);
    },
    equality: "revision",
  });

  const presentation = createLoginSavingPresentation({
    observe: () => view.read(),
    getScope: options.getScope,
    notify,
  });
  const chat = createModelProviderStartChat({
    getScope: options.getScope,
    getGeneration: () => generation,
    getModel: () => completionModel,
    canStart: options.canContinue,
    onCreated: reset,
    onError: (error) => {
      refreshWarning = error;
      notify();
    },
    notify,
  });

  function busy(): boolean {
    view.read();
    wizard.state();
    return (
      currentPicker !== null || mutationActive || wizard.cancelling || runner.state.phase !== "idle"
    );
  }

  function selection() {
    const { context, agentId, authStatus } = options.getScope();
    return resolveLoginSelection(
      currentConfigObject(context.runtimeConfig.state),
      agentId,
      authStatus,
    );
  }

  function recoveryView() {
    view.read();
    const missing = selection().missing;
    if (!missing) {
      return null;
    }
    const providers = options
      .getScope()
      .authStatus?.providerCapabilities?.filter(
        (capability) => canonicalModelAuthProviderId(capability.provider) === missing.provider,
      )
      .map((capability) => capability.provider);
    return {
      model: missing.model,
      disabled: !options.canStart() || busy(),
      onChoose: () => void open(providers),
    };
  }

  async function activateSavedProfile(profileId: string, modelRef: string): Promise<void> {
    const previousModel = selection().modelRef;
    if (!options.canStart() || mutationActive || selection().missing?.model !== modelRef) {
      return;
    }
    currentPicker = null;
    signIn.mode = "activate";
    message = undefined;
    refreshWarning = null;
    const kind = `saved-auth:${encodeURIComponent(profileId)}` as const;
    await run(() => {
      if (selection().modelRef !== previousModel) {
        throw new Error(t("modelProviders.login.selectionChanged"));
      }
      return runner.activate({ kind, modelRef }, profileId);
    });
  }

  function loginProviders(
    providers?: string[],
    authStatus = options.getScope().authStatus,
    filter?: { pluginId?: string; signInAs?: string },
  ) {
    return buildLoginProviders({
      providers,
      pluginId: filter?.pluginId,
      oauthOnly: filter?.signInAs !== undefined,
      authStatus,
      allowQuickApiKey: Boolean(options.onApiKey),
    });
  }

  async function open(
    providers?: string[],
    {
      pluginId,
      select,
      signInAs,
      returnTarget,
    }: {
      pluginId?: string;
      select?: string;
      signInAs?: string;
      returnTarget?: HTMLElement;
    } = {},
  ): Promise<void> {
    if (!options.canStart() || busy()) {
      return;
    }
    if (!providers && !pluginId && !select && options.onDiscover) {
      options.onDiscover();
      return;
    }
    const scope = options.getScope();
    const { client } = scope.context.gateway.snapshot;
    if (!client || !scope.agentId) {
      return;
    }
    returnFocusTarget = returnTarget;
    const allowSetup = signInAs === undefined && !pluginId && !selection().modelRef;
    const currentGeneration = ++generation;
    const request = {
      controller: new AbortController(),
      result: Promise.withResolvers<ModelAuthStatusResult | null>(),
    };
    inventoryRequest = request;
    void request.result.promise.catch(() => {});
    const isCurrent = () => {
      const current = options.getScope();
      return (
        currentGeneration === generation &&
        current.context.gateway.snapshot.client === client &&
        current.agentId === scope.agentId &&
        options.canContinue()
      );
    };
    const picker = {
      providers,
      pluginId,
      signInAs,
      isCurrent,
      allowSetup,
      inventory: { value: scope.authStatus ?? request.result.promise },
    };
    setQuery("");
    setProvider("");
    currentPicker = picker;
    focusPicker = null;
    message = undefined;
    notify();
    try {
      const authStatus =
        scope.authStatus ??
        (await loadModelAuthStatus(client, {
          agentId: scope.agentId,
          signal: request.controller.signal,
        }));
      if (inventoryRequest === request && isCurrent()) {
        const available = loginProviders(providers, authStatus, picker);
        const only =
          (providers || pluginId) && available.length === 1 ? available[0]?.id : undefined;
        const provider = available.find((group) => group.id === (select ?? only));
        setProvider(provider?.id ?? "");
        if (provider || !scope.authStatus) {
          focusPicker = provider ? "method" : "search";
        }
        request.result.resolve(authStatus);
      }
    } catch (error) {
      if (inventoryRequest === request && isCurrent()) {
        request.result.reject(error);
      }
    } finally {
      if (inventoryRequest === request && currentGeneration === generation) {
        inventoryRequest = undefined;
        if (!isCurrent()) {
          currentPicker = null;
          request.result.resolve(null);
        }
        notify();
        onSettled(focusPickerTarget);
      }
    }
  }

  function invalidateInventory(): void {
    inventoryRequest?.controller.abort();
    inventoryRequest?.result.reject(new Error(t("modelProviders.requestFailed")));
    inventoryRequest = undefined;
  }

  function reset(): void {
    presentation.reset();
    generation += 1;
    chat.reset();
    inventoryRequest?.controller.abort();
    inventoryRequest?.result.resolve(null);
    inventoryRequest = undefined;
    currentPicker = null;
    focusPicker = null;
    returnFocusTarget = undefined;
    searchInput = undefined;
    methodChoices = undefined;
    apiKeyChoice = undefined;
    mutationActive = false;
    presentationReady = undefined;
    refreshWarning = null;
    message = undefined;
    modelSelection.clear();
    completionModel = undefined;
    verifiedModelRef = undefined;
    completionCatalog.clear();
    wizard.reset();
    signIn.forget();
    notify();
  }

  function setDialog(element: OpenClawModalDialog): void {
    if (returnFocusTarget) {
      element.setReturnFocusTarget(returnFocusTarget);
    }
  }

  function pickerTarget(method: boolean) {
    const target = method ? (methodChoices?.firstElementChild ?? apiKeyChoice) : searchInput;
    return target instanceof HTMLElement && target.isConnected ? target : null;
  }

  function focusPickerTarget() {
    if (focusPicker && currentPicker) {
      const target = pickerTarget(focusPicker === "method");
      if (target) {
        focusPicker = null;
        target.focus({ preventScroll: true });
      }
    }
  }
  onSettled(() => {
    const stopConfig = options.getScope().context.runtimeConfig.subscribe(signIn.synchronize);
    return () => {
      stopConfig();
      presentation.dispose();
      publish = undefined;
      generation += 1;
      chat.reset();
      inventoryRequest?.controller.abort();
      inventoryRequest?.result.resolve(null);
      completionCatalog.clear();
    };
  });

  function doneAction() {
    view.read();
    return (
      modelSelection.action() ??
      (completionModel
        ? {
            label: t("modelProviders.login.startChat", { model: completionModel.name }),
            disabled: presentation.chatSaving() || chat.busy,
            onClick: () => void startChat(),
          }
        : undefined)
    );
  }

  function pickerView(authStatus?: ModelAuthStatusResult | null) {
    view.read();
    const picker = currentPicker;
    if (!picker || wizard.state().phase !== "idle") {
      return null;
    }
    const canSelect = () => currentPicker === picker && Boolean(authStatus) && picker.isCurrent();
    const groups = authStatus ? loginProviders(picker.providers, authStatus, picker) : [];
    const provider = groups.find((group) => group.id === providerSelection());
    const accounts =
      provider && picker.signInAs === undefined ? providerAccounts(provider, authStatus) : [];
    const docsUrl =
      provider?.choices.find((choice) => choice.docsUrl)?.docsUrl ??
      "https://docs.openclaw.ai/concepts/model-providers";
    const missing = selection().missing;
    const recovery =
      missing && accounts.some((card) => card.id === missing.provider) ? missing : null;
    const matches = filterLoginProviders(groups, query());

    return {
      inventory: picker.inventory,
      initialFocus: () => pickerTarget(Boolean(provider)),
      unavailable: authStatus?.unavailable,
      query: query(),
      provider,
      accounts,
      recovery,
      docsUrl,
      matches,
      disabled: !authStatus || !picker.isCurrent(),
      canStart: options.canStart(),
      showDiscover: !picker.providers && !picker.pluginId && Boolean(options.onDiscover),
      showBack: !picker.providers,
      discoverDisabled: !picker.isCurrent(),
      description:
        picker.signInAs !== undefined
          ? t("modelProviders.profiles.signInAgainFor", { account: picker.signInAs })
          : recovery
            ? t("modelProviders.login.useAccountDescription", { model: recovery.model })
            : picker.allowSetup
              ? t("modelProviders.login.setupDescription")
              : provider?.choices.some((choice) => choice.requiresSetup)
                ? t("modelProviders.login.nativeDescription")
                : t("modelProviders.login.description"),
      onClose: () => reset(),
      onQuery: (value: string) => {
        setQuery(value);
      },
      onProvider: (providerId: string) => {
        const selected = groups.find((group) => group.id === providerId);
        if (
          !canSelect() ||
          !selected ||
          (selected.apiKeyProviders.length && enter(selected, authStatus))
        ) {
          return;
        }
        setProvider(providerId);
        focusPicker = "method";
        notify();
        onSettled(focusPickerTarget);
      },
      onChoice: (selected: LoginChoice) => canSelect() && startChoice(selected, picker.allowSetup),
      onApiKey: (apiKeyProvider: string) => {
        if (!canSelect() || !provider?.apiKeyProviders.includes(apiKeyProvider)) {
          return;
        }
        reset();
        options.onApiKey?.(apiKeyProvider);
      },
      onUseProfile: (profileId: string) => {
        if (recovery && currentPicker === picker && picker.isCurrent()) {
          void activateSavedProfile(profileId, recovery.model);
        }
      },
      onDiscover: () => {
        if (currentPicker !== picker || !picker.isCurrent()) {
          return;
        }
        reset();
        options.onDiscover?.();
      },
      onBack: () => {
        if (currentPicker !== picker) {
          return;
        }
        if (returnFocusTarget) {
          reset();
          return;
        }
        if (!picker.isCurrent()) {
          return;
        }
        if (options.onDiscover) {
          reset();
          options.onDiscover();
          return;
        }
        picker.providers = undefined;
        picker.pluginId = undefined;
        setProvider("");
        focusPicker = "search";
        notify();
        onSettled(focusPickerTarget);
      },
    };
  }

  function startChoice(selected: LoginChoice, allowSetup: boolean): void {
    currentPicker = null;
    refreshWarning = null;
    signIn.choose(selected, allowSetup);
  }

  function enter(
    group: LoginProvider,
    authStatus = options.getScope().authStatus,
    allowSetup = !selection().modelRef,
  ): boolean {
    const entry = directEntry(group, authStatus);
    if (entry && "choice" in entry) {
      startChoice(entry.choice, allowSetup);
    } else if (entry) {
      reset();
      options.onApiKey?.(entry.apiKeyProvider);
    }
    return entry !== null;
  }

  function showVerifiedStarter(completion: ModelSetupWizardCompletion): void {
    const modelRef = completion.modelActivation?.modelRef;
    if (!modelRef) {
      return;
    }
    const { context, agentId } = options.getScope();
    verifiedModelRef = modelRef;
    completionModel = verifiedStarterModel(
      readAgentModelCatalog(context.gateway.snapshot.client, agentId),
      modelRef,
      signIn.authProviderId,
      completion.modelActivation?.modelName,
      signIn.free,
    );
    notify();
  }

  async function complete(
    completion: ModelSetupWizardCompletion,
    refreshing: Promise<string | null>,
  ): Promise<void> {
    const { context, agentId } = options.getScope();
    const client = context.gateway.snapshot.client;
    const currentGeneration = generation;
    const providerId = signIn.authProviderId;
    const activating = signIn.mode === "activate";
    if (activating && !completion.modelActivation) {
      runner.fail(t("modelSetup.errors.activationFailed"));
      return;
    }
    verifiedModelRef = completion.modelActivation?.modelRef;
    const label = runner.state.authLabel;
    if (activating && !signIn.authProviderId) {
      runner.close();
    }
    message = {
      kind: "success",
      text: activating
        ? t("modelProviders.login.activated")
        : [
            label,
            t(
              signIn.mode === "access"
                ? "modelProviders.login.nativeDone"
                : "modelProviders.login.done",
            ),
          ]
            .filter(Boolean)
            .join(": "),
      warning:
        [
          completion.modelActivation?.gatewayRestartRequired ? t("labsPage.restartRequired") : null,
          refreshWarning,
        ]
          .filter(Boolean)
          .join("\n") || undefined,
    };
    notify();
    const error = await refreshing;
    if (currentGeneration !== generation || context.gateway.snapshot.client !== client) {
      return;
    }
    if (error) {
      refreshWarning = error;
      notify();
    }
    if (client && agentId && providerId) {
      completionCatalog.bind(context.gateway, { agentId });
      void completionCatalog.read();
    }
  }

  async function startChat(): Promise<void> {
    presentation.synchronize();
    const retired = presentation.retired();
    const admitted = chat.start();
    if (!admitted) {
      return;
    }
    void presentation.run("chat", admitted.completion, retired, admitted.isCurrent, (error) => {
      refreshWarning = formatUiError(error, t("modelProviders.requestFailed"));
      notify();
    });
    return admitted.completion;
  }

  async function run(
    task: () => Promise<ModelSetupWizardCompletion | null>,
    settling = false,
  ): Promise<void> {
    const client = options.getScope().context.gateway.snapshot.client;
    if (!client || (mutationActive && !settling) || !options.canContinue()) {
      return;
    }
    presentation.synchronize();
    const retired = presentation.retired();
    const { connectionEpoch, agentId } = options.getScope();
    const currentGeneration = ++generation;
    mutationActive = true;
    notify();
    const isCurrent = () =>
      currentGeneration === generation &&
      options.getScope().context.gateway.snapshot.client === client &&
      options.getScope().connectionEpoch === connectionEpoch &&
      options.getScope().agentId === agentId;
    const checkpoint = Promise.withResolvers<void>();
    presentationReady = checkpoint.resolve;
    const operation = settleRun();
    void presentation.run(
      "wizard",
      operation,
      Promise.race([retired, checkpoint.promise]),
      isCurrent,
      (error) => {
        runner.fail(formatUiError(error, t("modelProviders.requestFailed")));
      },
    );
    return operation;

    async function settleRun(): Promise<void> {
      try {
        const mutation = await options.getScope().context.runtimeConfig.runExternalMutation(
          async (mutationClient) => {
            if (mutationClient !== client) {
              throw new Error(t("modelProviders.requestFailed"));
            }
            const completion = await task();
            if (!completion) {
              return null;
            }
            invalidateModelAuthStatusRequests(mutationClient);
            if (!isCurrent() || completion.isCurrent?.() === false) {
              return null;
            }
            showVerifiedStarter(completion);
            const refreshing = options.refresh(signIn.authProviderId).then(
              () => null,
              (error: unknown) => formatUiError(error, t("modelProviders.requestFailed")),
            );
            return { completion, refreshing };
          },
          {
            canDispatch: () =>
              currentGeneration === generation &&
              options.getScope().context.gateway.snapshot.client === client &&
              options.canContinue(),
            dispatchError: t("modelProviders.requestFailed"),
          },
        );
        if (currentGeneration !== generation) {
          return;
        }
        if (!mutation.ok) {
          runner.fail(mutation.error);
          return;
        }
        refreshWarning = mutation.refresh.ok ? null : mutation.refresh.error;
        if (mutation.value && mutation.value.completion.isCurrent?.() !== false) {
          await complete(mutation.value.completion, mutation.value.refreshing);
        }
      } catch (error) {
        if (currentGeneration === generation) {
          runner.fail(formatUiError(error, t("modelProviders.requestFailed")));
        }
      } finally {
        if (presentationReady === checkpoint.resolve) {
          presentationReady = undefined;
        }
        if (currentGeneration === generation) {
          mutationActive = false;
          notify();
        }
      }
    }
  }

  return {
    get busy() {
      return busy();
    },
    get providerActions() {
      view.read();
      return {
        canMutate: options.canStart(),
        loginBusy: busy(),
        canSignInAgain: (provider: string, signInAs: string) =>
          loginProviders([provider], undefined, { signInAs }).length > 0,
        onSignInAgain: (provider: string, signInAs: string) => open([provider], { signInAs }),
        onConnect: (card: ModelProviderCard) => open([card.id, ...card.credentialProviderIds]),
      };
    },
    get loginMessage() {
      view.read();
      return message;
    },
    get wizardViewProps() {
      view.read();
      const connectedLabel = signIn.authProviderLabel ?? runner.state.authLabel;
      const current = wizard.viewProps({
        mode: signIn.mode === "access" ? "auth" : signIn.mode,
        busy: mutationActive,
        refreshWarning,
        doneMessage: connectedLabel
          ? t("modelSetup.providerConnected", { provider: connectedLabel })
          : t("modelSetup.wizard.connected"),
        doneDescription: `${signIn.signedInEmail ?? ""}\n${
          completionModel && !modelSelection.choosing
            ? t("modelProviders.login.modelReady", { model: completionModel.name })
            : ""
        }`.trim(),
      });
      return {
        ...current,
        onBack: returnFocusTarget
          ? current.state.phase === "starting" || current.state.phase === "step"
            ? current.onCancel
            : current.onClose
          : undefined,
        onDialogRef: setDialog,
        admissionPending: mutationActive && current.state.phase === "idle",
      };
    },
    saving: presentation.wizardSaving,
    doneAction,
    completionPickerRequested: () => modelSelection.requested,
    completionModelPicker: () => {
      view.read();
      return modelSelection.picker();
    },
    synchronize: signIn.synchronize,
    recoveryView,
    pickerView,
    setDialog,
    setReturnFocusTarget(target: HTMLElement) {
      returnFocusTarget = target;
    },
    setSearchInput(element: HTMLInputElement) {
      searchInput = element;
    },
    setMethodChoices(element: HTMLDivElement) {
      methodChoices = element;
    },
    setApiKeyChoice(element: HTMLButtonElement) {
      apiKeyChoice = element;
    },
    open,
    enter,
    startChoice,
    invalidateInventory,
    reset: () => (signIn.active ? signIn.synchronize() : reset()),
  };
}

export type ModelProviderLogin = ReturnType<typeof createModelProviderLogin>;
