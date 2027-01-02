import { createMemo } from "solid-js";
import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type {
  ModelAuthStatusProvider,
  ModelsProbeResult,
  SystemAgentSetupActivateResult,
} from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { createWizardLogin } from "../../components/wizard-login-controller.tsx";
import { t } from "../../i18n/index.ts";
import { formatUiExternalText } from "../../lib/format-error.ts";
import { isGatewayMethodAdvertised } from "../../lib/gateway-methods.ts";
import type { GatewayPageBinding } from "../../lib/gateway-page-binding.ts";
import { canonicalModelAuthProviderId } from "../../lib/model-auth.ts";
import { activateAddedKey } from "./add-provider-activation.ts";
import type { createModelProviderMutationPresentation } from "./config-mutation-presentation.ts";
import {
  modelProviderErrorMessage,
  runModelProviderApiKeyMutation,
  runModelProviderDefaultsMutation,
  type ModelDefaultsSaveField,
  type ModelProviderRowMessage,
} from "./config-mutation.ts";
import { openModelProviderChat } from "./login-start-chat.ts";
import type { ModelProvidersState } from "./page-state.ts";
import { profileIdentity } from "./profiles-view.tsx";

export function createModelProviderConfigActions(deps: {
  context: ApplicationContext;
  gateway: GatewayPageBinding;
  state: ModelProvidersState;
  mutations: ReturnType<typeof createModelProviderMutationPresentation>;
  getAgentEpoch: () => number;
  isFirstRun: () => boolean;
  canMutate: () => boolean;
  clearProbe: (provider: string) => () => boolean;
  setProbeResult: (provider: string, result: ModelsProbeResult) => void;
  refresh: () => Promise<void>;
  onKeySaved: (profileId: string) => void;
  setBusy: (key: string, busy: boolean) => void;
  setMessage: (key: string, message: ModelProviderRowMessage | null) => void;
}) {
  const {
    context,
    gateway,
    state,
    mutations,
    getAgentEpoch,
    canMutate,
    clearProbe,
    setProbeResult,
    refresh,
    setBusy,
    setMessage,
  } = deps;
  let verification: PromiseWithResolvers<SystemAgentSetupActivateResult> | undefined;
  function closeVerification() {
    if (!verification) {
      return;
    }
    state.addProvider = null;
    state.addProviderKey = "";
    verification.resolve({
      ok: false,
      error: t("modelProviders.catalog.verificationCancelled"),
    });
  }
  const keyWizard = createMemo(
    () =>
      createWizardLogin({
        getClient: () => gateway.client,
        getAgentId: () => state.selectedAgentId,
        requestFailedMessage: () => t("modelSetup.errors.requestFailed"),
        sessionExpiredMessage: () => t("modelSetup.wizard.sessionExpired"),
        onStart: () => {
          const pending = verification;
          return (result) => {
            if (!pending || verification !== pending || !result.done) {
              return;
            }
            if (result.status === "cancelled") {
              if (keyWizard().runner.cancellationRequested) {
                closeVerification();
              }
            } else if (result.status === "done" && result.modelActivation) {
              pending.resolve({ ok: true, ...result.modelActivation });
            } else {
              pending.resolve({
                ok: false,
                status:
                  "activationRejection" in result ? result.activationRejection?.status : undefined,
                error: result.error,
              });
            }
          };
        },
        onAnswer: (value, includeValue) => {
          if (verification) {
            watchVerification(verification, keyWizard().runner.answer(value, includeValue));
          }
        },
        onClose: closeVerification,
      }),
    { lazy: true },
  );
  function resetVerification() {
    if (!verification) {
      return;
    }
    verification.resolve({ ok: false });
    verification = undefined;
    keyWizard().runner.close({ retireOwner: true });
  }
  function watchVerification(
    pending: PromiseWithResolvers<SystemAgentSetupActivateResult>,
    task: Promise<unknown>,
  ) {
    void task.then(() => {
      if (verification !== pending) {
        return;
      }
      const phase = keyWizard().runner.state;
      if (phase.phase === "error" || phase.phase === "cancelled") {
        pending.resolve({ ok: false, error: phase.message });
      }
    }, pending.reject);
  }
  async function verifySavedKey(profileId: string): Promise<SystemAgentSetupActivateResult> {
    const pending = Promise.withResolvers<SystemAgentSetupActivateResult>();
    verification = pending;
    watchVerification(
      pending,
      keyWizard().runner.activate(
        { kind: `saved-auth:${encodeURIComponent(profileId)}` },
        profileId,
      ),
    );
    try {
      return await pending.promise;
    } finally {
      if (verification === pending) {
        resetVerification();
      }
    }
  }
  function closeKeyEditor() {
    state.keyEditorProvider = null;
    state.keyDraft = "";
  }

  function providerCatalogWarning(provider: string): string | null {
    const id = canonicalModelAuthProviderId(provider);
    const own = (state.data?.providerOutcomes ?? []).filter(
      (outcome) => canonicalModelAuthProviderId(outcome.provider) === id,
    );
    if (own.length === 0) {
      if (
        !state.data?.catalogRequestFailed &&
        state.data?.pendingProviders.some(
          (pendingProvider) => canonicalModelAuthProviderId(pendingProvider) === id,
        )
      ) {
        return null;
      }
      return state.data?.catalogError ?? null;
    }
    return own.some((outcome) => outcome.status !== "ready")
      ? t("modelProviders.defaults.discoverFailed")
      : null;
  }

  async function checkSavedKey(params: {
    client: GatewayBrowserClient;
    agentId: string;
    provider: string;
    configKey: string;
    action: "edit" | "add";
    profileId: string;
    activate: boolean;
    ownsProbe: () => boolean;
  }): Promise<ModelProviderRowMessage | null> {
    if (params.activate) {
      const activated = await activateAddedKey({
        context,
        client: params.client,
        agentId: params.agentId,
        profileId: params.profileId,
        provider: params.provider,
        verify:
          isGatewayMethodAdvertised(context.gateway.snapshot, "openclaw.setup.activate.start") ===
          true
            ? () => verifySavedKey(params.profileId)
            : undefined,
      });
      if (!params.ownsProbe()) {
        return null;
      }
      state.addStartChat = activated.model ?? null;
      if (activated.model) {
        void context.runtimeConfig.refresh({ background: true });
        void refresh();
      }
      return activated.message;
    }
    if (
      !params.ownsProbe() ||
      isGatewayMethodAdvertised(context.gateway.snapshot, "models.probe") === false
    ) {
      return null;
    }
    let result: ModelsProbeResult;
    try {
      result = await params.client.request<ModelsProbeResult>("models.probe", {
        provider: params.configKey,
        agentId: params.agentId,
        profileId: params.profileId,
      });
    } catch (error) {
      if (!params.ownsProbe()) {
        return null;
      }
      const detail = modelProviderErrorMessage(error);
      setProbeResult(params.provider, {
        provider: params.configKey,
        status: "unknown",
        error: detail,
        results: [],
      });
      return {
        kind: "warning",
        text: t("modelProviders.apiKey.checkUnavailable"),
        warning: detail,
      };
    }
    if (!params.ownsProbe()) {
      return null;
    }
    setProbeResult(params.provider, result);
    if (result.status === "skipped") {
      return null;
    }
    if (result.status === "ok") {
      return {
        kind: "success",
        text: t(
          params.action === "add"
            ? "modelProviders.add.verified"
            : "modelProviders.apiKey.verified",
          { provider: params.provider },
        ),
      };
    }
    const reason = formatUiExternalText(
      result.error ?? t(`modelProviders.probe.status.${result.status}`),
    );
    const inconclusive = result.status !== "auth" && result.status !== "billing";
    return {
      kind: inconclusive ? "warning" : "error",
      text: t(
        inconclusive
          ? "modelProviders.apiKey.checkInconclusive"
          : result.status === "billing"
            ? "modelProviders.apiKey.checkBillingFailed"
            : "modelProviders.apiKey.checkFailed",
        { reason },
      ),
    };
  }

  async function mutateApiKey(
    provider: string,
    configKey: string,
    apiKey: string,
    profileId?: string,
    target: ModelProvidersState["addProvider"] = null,
    modelRequired = false,
  ) {
    const client = gateway.client;
    const adding = target !== null && !target.profileId;
    const activate = adding && modelRequired;
    const key = target ? "add" : `key:${provider}`;
    if (!client || !canMutate() || state.busy[key] || apiKey === "") {
      return;
    }
    const clientEpoch = gateway.epoch;
    const capturedAgentEpoch = getAgentEpoch();
    const agentId = state.selectedAgentId;
    const isCurrent = () =>
      gateway.isCurrent({ client, epoch: clientEpoch }) && getAgentEpoch() === capturedAgentEpoch;
    const isLatestProbe = clearProbe(provider);
    let refreshedProvider: ModelAuthStatusProvider | undefined;
    let retryProfileId: string | undefined;
    const result = await mutations.run(
      "apiKey",
      (_, onPresented) =>
        runModelProviderApiKeyMutation(
          {
            runtimeConfig: context.runtimeConfig,
            isCurrentClient: isCurrent,
            isCurrentAgent: isCurrent,
            canMutate: () => canMutate(),
            onKeySaved: deps.onKeySaved,
            checkSavedKey: async (receipt) => {
              if (!receipt.profileId) {
                return null;
              }
              const profile = refreshedProvider?.profiles.find(
                (p) => p.profileId === receipt.profileId,
              );
              if (
                !activate &&
                profile?.type === "api_key" &&
                (profile.source === "saved" || profile.source === "inherited") &&
                refreshedProvider?.profileOrder?.includes(receipt.profileId) === false &&
                refreshedProvider.effectiveProfileOrder?.includes(receipt.profileId) === false
              ) {
                const name = profileIdentity(profile, refreshedProvider.profiles);
                return {
                  kind: "info",
                  text: t("modelProviders.apiKey.outsideOrder", {
                    name:
                      name === profile.profileId ? t("modelProviders.profiles.kindApiKey") : name,
                  }),
                  help: {
                    url: "https://docs.openclaw.ai/concepts/model-failover#rotation-order",
                    label: t("modelProviders.apiKey.outsideOrderHelp"),
                  },
                };
              }
              setBusy(`check:${key}`, true);
              if (activate) {
                onPresented();
              }
              try {
                const message = await checkSavedKey({
                  client,
                  agentId,
                  provider,
                  configKey,
                  action: adding ? "add" : "edit",
                  profileId: receipt.profileId,
                  activate,
                  ownsProbe: () => isCurrent() && isLatestProbe(),
                });
                if (target && message?.kind === "warning") {
                  retryProfileId = receipt.profileId;
                }
                return message;
              } finally {
                setBusy(`check:${key}`, false);
              }
            },
            refreshProviders: async () => {
              const previous = state.data;
              await refresh();
              if (isCurrent() && state.data?.error) {
                const warning = state.data.error;
                state.data = previous;
                return warning;
              }
              const status = state.data?.authStatus;
              if (status && status !== previous?.authStatus) {
                refreshedProvider = status.providers.find((entry) => entry.provider === configKey);
              }
              return state.data?.error ?? providerCatalogWarning(provider) ?? null;
            },
            setBusy: (busy) => setBusy(key, busy),
            setMessage: (message) => {
              setMessage(provider, message);
              if (target) {
                setMessage("add", message);
              }
            },
          },
          {
            client,
            agentId,
            provider: configKey,
            profileId,
            apiKey,
            success: t(adding ? "modelProviders.add.saved" : "modelProviders.apiKey.saved", {
              provider,
            }),
          },
        ),
      (error) =>
        setMessage(target ? "add" : provider, {
          kind: "error",
          text: modelProviderErrorMessage(error),
        }),
    );
    if (!result?.ok || !isCurrent()) {
      return;
    }
    if (result.rejected) {
      return;
    }
    if (target) {
      if (state.addStartChat) {
        state.addProviderKey = "";
        return;
      }
      if (state.addProvider === target && state.addProviderKey.trim() === apiKey) {
        if (retryProfileId) {
          state.addProvider = { ...target, retry: { profileId: retryProfileId, activate } };
        } else if (!result.warning && !state.messages.add?.warning) {
          state.addProvider = null;
        }
        state.addProviderKey = "";
      }
    } else if (state.keyEditorProvider === provider && state.keyDraft.trim() === apiKey) {
      closeKeyEditor();
    }
  }

  async function saveDefaults(field: ModelDefaultsSaveField) {
    const defaults = state.defaultsDraft;
    if (!defaults) {
      return;
    }
    const capturedAgentEpoch = getAgentEpoch();
    const settled = await mutations.run(
      field,
      (onAdmitted) =>
        runModelProviderDefaultsMutation(context, gateway, {
          defaults,
          busy: Boolean(state.busy.defaults),
          isCurrentAgent: () => getAgentEpoch() === capturedAgentEpoch,
          setBusy: (busy) => {
            if (busy) {
              onAdmitted();
            }
            setBusy("defaults", busy);
          },
          setMessage: (message) => setMessage("defaults", message),
        }),
      (error) => setMessage("defaults", { kind: "error", text: modelProviderErrorMessage(error) }),
    );
    if (settled != null && state.defaultsDraft === defaults) {
      state.defaultsDraft = null;
    }
  }

  async function retryAddedKey(modelRequired: boolean) {
    const target = state.addProvider;
    const connection = gateway.capture();
    if (!connection || !target?.retry || !canMutate() || state.busy.add) {
      return;
    }
    const agentEpoch = getAgentEpoch();
    const isCurrent = () => gateway.isCurrent(connection) && agentEpoch === getAgentEpoch();
    const isLatestProbe = clearProbe(target.provider);
    setBusy("add", true);
    try {
      const message = await checkSavedKey({
        client: connection.client,
        agentId: state.selectedAgentId,
        provider: target.provider,
        configKey: target.provider,
        action: "add",
        profileId: target.retry.profileId,
        activate: modelRequired && target.retry.activate,
        ownsProbe: () => isCurrent() && state.addProvider === target && isLatestProbe(),
      });
      if (!message || !isCurrent() || state.addProvider !== target) {
        return;
      }
      setMessage(target.provider, message);
      setMessage("add", message);
      if (message.kind === "success" && !state.addStartChat) {
        state.addProvider = null;
      } else if (message.kind !== "warning") {
        state.addProvider = { provider: target.provider, profileId: target.profileId };
      }
    } finally {
      if (isCurrent()) {
        setBusy("add", false);
      }
    }
  }

  const addProviderActions = {
    onAddProviderToggle: () => {
      state.addProvider = null;
      state.addProviderKey = "";
      state.addStartChat = null;
      setMessage("add", null);
    },
    onAddProviderKeyChange: (value: string) => (state.addProviderKey = value),
    onAddProvider: (modelRequired: boolean, profileId?: string) => {
      const target = state.addProvider;
      if (target) {
        void mutateApiKey(
          target.provider,
          target.provider,
          state.addProviderKey.trim(),
          profileId,
          target,
          modelRequired,
        );
      }
    },
    onAddStartChat: async () => {
      const model = state.addStartChat;
      const connection = gateway.capture();
      if (!model || !connection || state.busy.add) {
        return;
      }
      setBusy("add", true);
      try {
        const agentEpoch = getAgentEpoch();
        const isCurrent = () => gateway.isCurrent(connection) && agentEpoch === getAgentEpoch();
        const error = await openModelProviderChat({
          context,
          agentId: state.selectedAgentId,
          model: `${model.provider}/${model.id}`,
          ...(model.agentRuntime ? { agentRuntime: model.agentRuntime } : {}),
          firstRun: deps.isFirstRun(),
          isCurrent,
        });
        if (!isCurrent()) {
          return;
        }
        if (error) {
          setMessage("add", { kind: "error", text: error });
          return;
        }
        state.addStartChat = null;
        state.addProvider = null;
      } finally {
        setBusy("add", false);
      }
    },
  };

  return {
    closeKeyEditor,
    mutateApiKey,
    saveDefaults,
    addProviderActions,
    retryAddedKey,
    keyWizard,
    resetVerification,
  };
}
