import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { ModelAuthStatusProvider, ModelsProbeResult } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { t } from "../../i18n/index.ts";
import { formatUiExternalText } from "../../lib/format-error.ts";
import { isGatewayMethodAdvertised } from "../../lib/gateway-methods.ts";
import type { GatewayPageBinding } from "../../lib/gateway-page-binding.ts";
import { canonicalModelAuthProviderId } from "../../lib/model-auth.ts";
import { activateAddedKey } from "./add-provider-activation.ts";
import type { createModelProviderMutationPresentation } from "./config-mutation-presentation.ts";
import {
  applyDefaultsPatches,
  buildModelProviderDefaultsMutation,
  modelProviderConfigBusy,
  modelProviderConfigMutationBlockedReason,
  modelProviderErrorMessage,
  runModelProviderApiKeyMutation,
  runModelProviderDefaultsMutation,
  type DefaultsEdit,
  type ModelDefaultsSaveField,
  type ModelProviderRowMessage,
} from "./config-mutation.ts";
import type { DefaultsDraft } from "./data.ts";
import { openModelProviderChat } from "./login-start-chat.ts";
import type { ModelProvidersState } from "./page-state.ts";
import { profileIdentity } from "./profiles-view.tsx";

export function createModelProviderConfigActions(deps: {
  context: ApplicationContext;
  gateway: GatewayPageBinding;
  state: ModelProvidersState;
  mutations: ReturnType<typeof createModelProviderMutationPresentation>;
  getAgentEpoch: () => number;
  getConfirmedDefaults: () => DefaultsDraft;
  isFirstRun: () => boolean;
  canMutate: () => boolean;
  clearProbe: (provider: string) => () => boolean;
  setProbeResult: (provider: string, result: ModelsProbeResult) => void;
  refresh: () => Promise<void>;
  setBusy: (key: string, busy: boolean) => void;
  setMessage: (key: string, message: ModelProviderRowMessage | null) => void;
}) {
  const {
    context,
    gateway,
    state,
    mutations,
    getAgentEpoch,
    getConfirmedDefaults,
    canMutate,
    clearProbe,
    setProbeResult,
    refresh,
    setBusy,
    setMessage,
  } = deps;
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
      });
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
    const result = await mutations.run(
      "apiKey",
      () =>
        runModelProviderApiKeyMutation(
          {
            runtimeConfig: context.runtimeConfig,
            isCurrentClient: isCurrent,
            isCurrentAgent: isCurrent,
            canMutate: () => canMutate(),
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
              try {
                return await checkSavedKey({
                  client,
                  agentId,
                  provider,
                  configKey,
                  action: adding ? "add" : "edit",
                  profileId: receipt.profileId,
                  activate,
                  ownsProbe: () => isCurrent() && isLatestProbe(),
                });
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
        if (!result.warning) {
          state.addProvider = null;
        }
        state.addProviderKey = "";
      }
    } else if (state.keyEditorProvider === provider && state.keyDraft.trim() === apiKey) {
      closeKeyEditor();
    }
  }

  let defaultsSaveLoopActive = false;
  let pendingDefaultsField: ModelDefaultsSaveField = "defaults";
  let pendingPatches: DefaultsEdit[] = [];

  function resetDefaultsQueue() {
    pendingPatches = [];
    pendingDefaultsField = "defaults";
    defaultsSaveLoopActive = false;
  }

  function hasPendingDefaults() {
    return pendingPatches.length > 0;
  }

  function stageDefaults(edit: DefaultsEdit, field: ModelDefaultsSaveField = "defaults") {
    const current: DefaultsDraft = state.defaultsDraft ?? getConfirmedDefaults();
    state.defaultsDraft = applyDefaultsPatches(current, [edit]);
    pendingPatches.push(edit);
    pendingDefaultsField = field;
    setMessage("defaults", null);
    void saveDefaults(field);
  }

  function resumePendingDefaults() {
    if (defaultsSaveLoopActive || pendingPatches.length === 0) {
      return;
    }
    void saveDefaults(pendingDefaultsField);
  }

  async function saveDefaults(field: ModelDefaultsSaveField) {
    pendingDefaultsField = field;
    if (defaultsSaveLoopActive) {
      return;
    }
    defaultsSaveLoopActive = true;
    try {
      let previousBase: DefaultsDraft | null = null;
      let previousSavedPayload: string | null = null;
      while (pendingPatches.length > 0) {
        const batchPatches = pendingPatches.splice(0);
        const base = previousBase ?? getConfirmedDefaults();
        const defaults = applyDefaultsPatches(base, batchPatches);
        const payload = JSON.stringify(buildModelProviderDefaultsMutation(defaults));
        if (previousSavedPayload !== null && payload === previousSavedPayload) {
          if (pendingPatches.length === 0) {
            state.defaultsDraft = null;
          }
          break;
        }
        state.defaultsDraft =
          pendingPatches.length > 0 ? applyDefaultsPatches(defaults, pendingPatches) : defaults;
        const nextField = pendingDefaultsField;
        const scope = gateway.capture();
        const capturedAgentEpoch = getAgentEpoch();
        let pendingError: ModelProviderRowMessage | null = null;
        const settled = await mutations.run(
          nextField,
          (onAdmitted) =>
            runModelProviderDefaultsMutation(context, gateway, {
              defaults,
              busy: Boolean(state.busy.defaults),
              isCurrentAgent: () => getAgentEpoch() === capturedAgentEpoch,
              isSuperseded: () => pendingPatches.length > 0,
              setBusy: (busy) => {
                if (busy) {
                  onAdmitted();
                }
                setBusy("defaults", busy);
              },
              setMessage: (message) => {
                if (message?.kind === "error") {
                  pendingError = message;
                  return;
                }
                setMessage("defaults", message);
              },
            }),
          (error) => {
            pendingError = { kind: "error", text: modelProviderErrorMessage(error) };
          },
        );
        const stillCurrent =
          scope !== null && gateway.isCurrent(scope) && getAgentEpoch() === capturedAgentEpoch;
        if (settled == null) {
          if (scope !== null && gateway.client === scope.client) {
            pendingPatches.unshift(...batchPatches);
          }
          break;
        }
        if (!stillCurrent) {
          if (pendingPatches.length === 0 && state.defaultsDraft === defaults) {
            state.defaultsDraft = null;
          }
          break;
        }
        if (context.runtimeConfig.state.configRecoveryError !== null) {
          if (pendingError) {
            setMessage("defaults", pendingError);
          }
          if (state.defaultsDraft === defaults) {
            state.defaultsDraft = null;
          }
          break;
        }
        if (pendingPatches.length > 0) {
          if (settled === true) {
            const { runtimeEdits: _savedRuntimeEdits, ...savedBase } = defaults;
            previousBase = savedBase;
            previousSavedPayload = payload;
          } else {
            previousBase = null;
            previousSavedPayload = null;
          }
          continue;
        }
        if (pendingError) {
          setMessage("defaults", pendingError);
        }
        if (state.defaultsDraft === defaults) {
          state.defaultsDraft = null;
        }
        break;
      }
    } finally {
      defaultsSaveLoopActive = false;
      if (
        pendingPatches.length > 0 &&
        modelProviderConfigMutationBlockedReason(context) === null &&
        !modelProviderConfigBusy(context)
      ) {
        void saveDefaults(pendingDefaultsField);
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
    stageDefaults,
    resumePendingDefaults,
    hasPendingDefaults,
    resetDefaultsQueue,
    addProviderActions,
  };
}
