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
  modelProviderErrorMessage,
  runModelProviderApiKeyMutation,
  runModelProviderDefaultsMutation,
  runModelProviderGlobalMutation,
  type ModelDefaultsSaveField,
  type ModelProviderRowMessage,
} from "./config-mutation.ts";
import type { DefaultsDraft } from "./data.ts";
import {
  applyLocalModelChange,
  localModelPatch,
  readLocalModelSettings,
  readProviderUnloadOverrides,
  type LocalModelChange,
} from "./local-models.ts";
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
  setBusy: (key: string, busy: boolean) => void;
  setMessage: (key: string, message: ModelProviderRowMessage | null) => void;
  setAddProviderOpen: (open: boolean | ((open: boolean) => boolean)) => void;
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
    setAddProviderOpen,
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
    action: "edit" | "add" = "edit",
    activate = false,
  ) {
    const client = gateway.client;
    const key = action === "add" ? "add" : `key:${provider}`;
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
                  action,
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
              if (action === "add") {
                setMessage("add", message);
              }
            },
          },
          {
            client,
            agentId,
            provider: configKey,
            apiKey,
            success: t(
              action === "add" ? "modelProviders.add.saved" : "modelProviders.apiKey.saved",
              { provider },
            ),
          },
        ),
      (error) =>
        setMessage(action === "add" ? "add" : provider, {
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
    if (action === "add") {
      if (state.addStartChat) {
        state.addProviderKey = "";
        return;
      }
      if (state.addProviderId === provider && state.addProviderKey.trim() === apiKey) {
        setAddProviderOpen(Boolean(result.warning));
        if (!result.warning) {
          state.addProviderId = "";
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

  function stageDefaults(
    configured: DefaultsDraft,
    patch: Partial<DefaultsDraft>,
    field: ModelDefaultsSaveField = "defaults",
  ) {
    state.defaultsDraft = {
      ...(state.defaultsDraft ?? configured),
      ...patch,
    };
    setMessage("defaults", null);
    void saveDefaults(field);
  }

  /**
   * The one owner of the pending Local models write: it counts while the connection it was sent
   * on is current. A reconnect, another Gateway, lost write access or the page closing ends that
   * connection and retires the write; an agent switch does not (the setting is global).
   */
  function pendingLocalModelChange(): LocalModelChange | null {
    const pending = state.localModelChange;
    return pending && gateway.isCurrent(pending.scope) ? pending.change : null;
  }

  // One write at a time; its control shows the new value until the config owner settles it.
  async function changeLocalModel(change: LocalModelChange) {
    const scope = gateway.capture();
    if (!scope || pendingLocalModelChange()) {
      return;
    }
    state.localModelChange = { change, scope };
    setMessage("localModels", null);
    // The config mutation reports its own failure; it does not reject.
    await runModelProviderGlobalMutation(
      context,
      gateway,
      {
        busy: Boolean(state.busy.localModels),
        isCurrentAgent: () => pendingLocalModelChange() === change,
        setBusy: (busy) => setBusy("localModels", busy),
        setMessage: (message) => setMessage("localModels", message),
      },
      { raw: localModelPatch(change), note: t("modelProviders.notes.localModels") },
    );
    // Saved, failed or refused: the control returns to the config owner's value.
    if (state.localModelChange?.change === change) {
      state.localModelChange = null;
    }
  }

  /** The Local models section: editable on the same terms as the defaults. */
  function localModelsView(page: {
    defaultsMutationBlockedReason: string | null;
    configBusy: boolean;
  }) {
    const config = mutations.configObject();
    const saving = pendingLocalModelChange();
    return {
      settings: applyLocalModelChange(readLocalModelSettings(config), saving),
      providerOverrides: readProviderUnloadOverrides(config),
      saving,
      pending: config === null,
      disabled: page.defaultsMutationBlockedReason !== null || page.configBusy,
      title: page.defaultsMutationBlockedReason,
      message: state.messages.localModels,
      onChange: (change: LocalModelChange) => void changeLocalModel(change),
    };
  }

  const addProviderActions = {
    onAddProviderToggle: () => {
      setAddProviderOpen((open) => !open);
      state.addProviderKey = "";
      state.addStartChat = null;
      setMessage("add", null);
    },
    onAddProviderKeyChange: (value: string) => (state.addProviderKey = value),
    onAddProvider: (activate: boolean) => {
      const provider = state.addProviderId;
      if (provider) {
        void mutateApiKey(provider, provider, state.addProviderKey.trim(), "add", activate);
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
        state.addProviderId = "";
        setAddProviderOpen(false);
      } finally {
        setBusy("add", false);
      }
    },
  };

  return { closeKeyEditor, mutateApiKey, stageDefaults, localModelsView, addProviderActions };
}
