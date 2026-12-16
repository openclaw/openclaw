import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { FastMode, ModelsProbeResult } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { hasOperatorAdminAccess } from "../../app/operator-access.ts";
import { t } from "../../i18n/index.ts";
import {
  modelChainEntryFromRef,
  modelChainEntryToRef,
  readModelChainFallbacks,
  type ModelChainEntry,
} from "../../lib/agents/model-chain.ts";
import { currentConfigObject } from "../../lib/config/config-state-model.ts";
import type { RuntimeConfigCapability } from "../../lib/config/runtime-config-capability.ts";
import { formatUiError } from "../../lib/format-error.ts";
import type { GatewayPageBinding } from "../../lib/gateway-page-binding.ts";
import { invalidateModelAuthStatusRequests } from "../../lib/model-auth-request-state.ts";
import {
  modelSettingPrimary,
  modelSettingFallbacks,
  modelSettingPatch,
  withModelSettingPrimary,
} from "../../lib/model-setting.ts";
import type { DefaultModelSelection, DefaultsDraft, ModelBehaviorConfig } from "./data.ts";

export type ModelDefaultsSaveField = "thinking" | "fastMode" | "defaults";
export type ModelRuntimePick = { id: string; base: string };

/** Replaces the head of a plain fallback ref list, the utility chain's shape. */
function replaceFirstFallback(fallbacks: string[], model: string | null): string[] {
  return model ? [model, ...fallbacks.slice(1).filter((fallback) => fallback !== model)] : [];
}

/** The draft's ordered chat fallback entries; a legacy ref list projects to entries. */
function chatChainOf(defaults: DefaultModelSelection): ModelChainEntry[] {
  return defaults.fallbackChain ?? readModelChainFallbacks({ fallbacks: defaults.fallbacks });
}

/** Keeps the ref projection and the ordered chain in lockstep for the one chat-model writer. */
function chatChainPatch(entries: readonly ModelChainEntry[]): Partial<DefaultsDraft> {
  return { fallbacks: entries.map(modelChainEntryToRef), fallbackChain: [...entries] };
}

/** The global chat model setting: the bare ref when nothing is authored beyond it, else the chain. */
function defaultsModelSetting(params: DefaultsDraft): unknown {
  const primaryThinking = params.primaryThinking?.trim();
  const entries = (params.fallbackChain ?? readModelChainFallbacks({ fallbacks: params.fallbacks }))
    .filter((entry) => entry.model.trim())
    .map((entry) => {
      const ref = modelChainEntryToRef(entry);
      const thinking = entry.thinking.trim();
      return thinking ? { model: ref, thinking } : ref;
    });
  if (entries.length === 0 && !primaryThinking) {
    return params.primary;
  }
  return {
    primary: params.primary,
    ...(primaryThinking ? { primaryThinking } : {}),
    fallbacks: entries,
  };
}

export function modelDefaultsActions(
  getDefaults: () => DefaultModelSelection,
  stageDefaults: (patch: Partial<DefaultsDraft>, field?: ModelDefaultsSaveField) => void,
) {
  function runtimePatch(model: string, pick?: ModelRuntimePick): Partial<DefaultsDraft> {
    if (!pick) {
      return {};
    }
    const runtimes = getDefaults().runtimes;
    const prior = runtimes?.[model];
    const previous = prior?.id ?? pick.base;
    // The catalog omits its default from alternatives. Keep the old route selectable
    // when the operator promotes its only configured alternative.
    const choices = prior?.pickerRuntimes;
    const pickerRuntimes =
      previous !== pick.id && choices?.includes(pick.id) && !choices.includes(previous)
        ? choices.map((id) => (id === pick.id ? previous : id))
        : undefined;
    const changed = { id: pick.id, ...(pickerRuntimes ? { pickerRuntimes } : {}) };
    return {
      runtimes: { ...runtimes, [model]: { ...prior, ...changed } },
      runtimeEdit: { model, ...changed },
    };
  }
  return {
    onPrimaryChange: (model: string, runtime?: ModelRuntimePick) => {
      stageDefaults({
        ...runtimePatch(model, runtime),
        primary: model,
        // Promoting a model to primary drops it from the chain with its chain metadata.
        ...chatChainPatch(
          chatChainOf(getDefaults()).filter((entry) => modelChainEntryToRef(entry) !== model),
        ),
      });
    },
    onFallbackChange: (model: string | null, runtime?: ModelRuntimePick) => {
      // The head picker replaces the chain's first entry; the tail keeps its own metadata.
      const tail = chatChainOf(getDefaults())
        .slice(1)
        .filter((entry) => modelChainEntryToRef(entry) !== model);
      stageDefaults({
        ...(model ? runtimePatch(model, runtime) : {}),
        ...chatChainPatch(model ? [modelChainEntryFromRef(model), ...tail] : []),
      });
    },
    // The ordered chain editor is the single writer of the chat fallback list: each entry
    // keeps its own auth profile and reasoning level, and the list has no cap.
    onFallbackChainChange: (entries: readonly ModelChainEntry[]) =>
      stageDefaults(chatChainPatch(entries)),
    onUtilityChange: (model: string | null) =>
      stageDefaults({ utilityModel: withModelSettingPrimary(getDefaults().utilityModel, model) }),
    onUtilityFallbackChange: (model: string | null) => {
      const current = getDefaults().utilityModel;
      const primary = modelSettingPrimary(current);
      stageDefaults({
        utilityModel: {
          ...(primary !== undefined ? { primary } : {}),
          fallbacks: replaceFirstFallback(modelSettingFallbacks(current), model),
        },
      });
    },
    onDecisionChange: (model: string | null) => stageDefaults({ decisionModel: model }),
    // The picker edits only the primary; a saved fallback chain is kept exactly as written.
    onSubagentChange: (model: string | null) => {
      const current = getDefaults().subagentModel;
      const fallbacks = typeof current === "object" ? current?.fallbacks : undefined;
      stageDefaults({
        subagentModel: fallbacks
          ? { ...(model !== null ? { primary: model } : {}), fallbacks }
          : model,
      });
    },
    onThinkingChange: (level: string) =>
      stageDefaults({ thinkingLevel: level, thinkingOverridden: true }, "thinking"),
    onThinkingReset: () =>
      stageDefaults({ thinkingLevel: undefined, thinkingOverridden: false }, "thinking"),
    onFastModeChange: (mode: FastMode) =>
      stageDefaults({ fastMode: mode, fastModeOverridden: true }, "fastMode"),
    onFastModeReset: () =>
      stageDefaults({ fastMode: undefined, fastModeOverridden: false }, "fastMode"),
  };
}

export function readModelBehaviorConfig(
  agentsDefaults: Record<string, unknown> | null,
): ModelBehaviorConfig {
  const thinkingValue = agentsDefaults?.thinkingDefault;
  const fastValue = agentsDefaults?.fastModeDefault;
  return {
    thinkingLevel: typeof thinkingValue === "string" ? thinkingValue : undefined,
    thinkingOverridden: agentsDefaults !== null && Object.hasOwn(agentsDefaults, "thinkingDefault"),
    fastMode:
      fastValue === "auto" || fastValue === "ultrafast" || typeof fastValue === "boolean"
        ? fastValue
        : undefined,
    fastModeOverridden: agentsDefaults !== null && Object.hasOwn(agentsDefaults, "fastModeDefault"),
  };
}

/**
 * Removing or reordering fallbacks shrinks a config array; the gateway's
 * destructive-array guard rejects such merge patches unless the exact path is
 * confirmed via replacePaths.
 */
const DEFAULT_MODELS_REPLACE_PATHS = [
  "agents.defaults.model.fallbacks",
  "agents.defaults.utilityModel.fallbacks",
];

const PROBE_FAILURE_PRIORITY: readonly ModelsProbeResult["status"][] = [
  "auth",
  "billing",
  "rate_limit",
  "timeout",
  "format",
  "no_model",
  "unknown",
];

export function mergeProbeResults(cardId: string, results: ModelsProbeResult[]): ModelsProbeResult {
  if (results.length === 1) {
    return results[0]!;
  }
  const status = results.some((result) => result.status === "ok")
    ? "ok"
    : (PROBE_FAILURE_PRIORITY.find((candidate) =>
        results.some((result) => result.status === candidate),
      ) ?? "unknown");
  const error = results.find((result) => result.status === status)?.error;
  return {
    provider: cardId,
    status,
    ...(error ? { error } : {}),
    results: results.flatMap((result) =>
      result.results.map((target) => ({
        ...target,
        label: `${result.provider}: ${target.label}`,
      })),
    ),
  };
}

export type ModelProviderRowMessage = {
  kind: "success" | "warning" | "error";
  text: string;
  warning?: string;
};

export function modelProviderConfigBusy(context: ApplicationContext): boolean {
  const runtimeState = context.runtimeConfig.state;
  const update = context.overlays.snapshot;
  return (
    runtimeState.configLoading ||
    runtimeState.configSaving ||
    runtimeState.configApplying ||
    update.updateRunning ||
    update.updateReconciliationPending
  );
}

type ModelProviderConfigMutation = {
  raw: Record<string, unknown>;
  note: string;
  replacePaths?: string[];
};

type ModelProviderConfigMutationOwner = {
  runtimeConfig: RuntimeConfigCapability;
  isCurrentClient: () => boolean;
  isCurrentAgent: () => boolean;
  setBusy: (busy: boolean) => void;
  setMessage: (message: ModelProviderRowMessage | null) => void;
};

export function runModelProviderDefaultsMutation(
  context: ApplicationContext,
  gateway: Pick<GatewayPageBinding, "capture" | "isCurrent">,
  owner: Omit<ModelProviderConfigMutationOwner, "runtimeConfig" | "isCurrentClient"> & {
    defaults: DefaultsDraft;
    busy: boolean;
  },
): Promise<boolean | null> {
  const scope = gateway.capture();
  // Global defaults remain editable when the configured roster is empty.
  if (
    !scope ||
    owner.busy ||
    modelProviderConfigMutationBlockedReason(context) ||
    modelProviderConfigBusy(context)
  ) {
    return Promise.resolve(null);
  }
  const params = owner.defaults;
  return runModelProviderConfigMutation(
    {
      runtimeConfig: context.runtimeConfig,
      isCurrentClient: () => gateway.isCurrent(scope),
      isCurrentAgent: owner.isCurrentAgent,
      setBusy: owner.setBusy,
      setMessage: owner.setMessage,
    },
    {
      raw: {
        agents: {
          defaults: {
            ...(params.runtimeEdit
              ? {
                  models: {
                    [params.runtimeEdit.model]: {
                      agentRuntime: { id: params.runtimeEdit.id },
                      ...(params.runtimeEdit.pickerRuntimes
                        ? { pickerRuntimes: params.runtimeEdit.pickerRuntimes }
                        : {}),
                    },
                  },
                }
              : {}),
            ...(params.primary ? { model: defaultsModelSetting(params) } : {}),
            utilityModel: modelSettingPatch(params.utilityModel),
            ...(params.decisionModel !== undefined ? { decisionModel: params.decisionModel } : {}),
            // Untouched and unset stays out of the patch, so no empty subagents object is written.
            ...(params.subagentModel !== undefined
              ? { subagents: { model: modelSettingPatch(params.subagentModel) } }
              : {}),
            thinkingDefault:
              params.thinkingOverridden && params.thinkingLevel ? params.thinkingLevel : null,
            fastModeDefault:
              params.fastModeOverridden && params.fastMode !== undefined ? params.fastMode : null,
          },
        },
      },
      note: t("modelProviders.notes.defaultModel"),
      replacePaths: params.runtimeEdit?.pickerRuntimes
        ? [
            ...DEFAULT_MODELS_REPLACE_PATHS,
            `agents.defaults.models.${params.runtimeEdit.model}.pickerRuntimes`,
          ]
        : DEFAULT_MODELS_REPLACE_PATHS,
    },
  );
}

export function modelProviderConfigMutationBlockedReason(
  context: Pick<ApplicationContext, "gateway" | "runtimeConfig">,
): string | null {
  const snapshot = context.gateway.snapshot;
  if (snapshot.phase !== "connected") {
    return t("modelProviders.readOnly.disconnected");
  }
  if (context.runtimeConfig.canPatch !== true) {
    return t(
      hasOperatorAdminAccess(snapshot.hello?.auth ?? null)
        ? "modelProviders.configUnavailable"
        : "modelProviders.readOnly.adminRequired",
    );
  }
  const config = context.runtimeConfig.state;
  if (!snapshot.client || config.client !== snapshot.client || !currentConfigObject(config)) {
    return t("modelProviders.configUnavailable");
  }
  return null;
}

export function modelProviderErrorMessage(error: unknown): string {
  const summary = t("modelProviders.requestFailed");
  const detail = formatUiError(error, summary);
  return detail === summary ? summary : `${summary} ${detail}`;
}

export async function modelProviderMutationWarnings(
  result: {
    value: { warning?: string };
    refresh: { ok: true } | { ok: false; error: string };
  },
  refreshProviders: () => Promise<string | null | undefined>,
): Promise<string | null> {
  const warnings = result.value.warning ? [result.value.warning] : [];
  if (!result.refresh.ok) {
    warnings.push(result.refresh.error);
  } else {
    try {
      const warning = await refreshProviders();
      if (warning) {
        warnings.push(warning);
      }
    } catch (error) {
      warnings.push(modelProviderErrorMessage(error));
    }
  }
  return warnings.length ? warnings.join(" ") : null;
}

/**
 * The config owner adopts the committed snapshot and reconciles application.
 * Saving ends at its acknowledgement, not at a second read or provider discovery.
 * Null keeps an undispatched or superseded draft; false reports a settled failure.
 */
export async function runModelProviderConfigMutation(
  owner: ModelProviderConfigMutationOwner,
  params: ModelProviderConfigMutation,
): Promise<boolean | null> {
  const { runtimeConfig } = owner;
  owner.setBusy(true);
  owner.setMessage(null);
  try {
    await runtimeConfig.ensureLoaded();
    if (!owner.isCurrentClient()) {
      return null;
    }
    const patched = await runtimeConfig.patch({
      raw: params.raw,
      note: params.note,
      ...(params.replacePaths ? { replacePaths: params.replacePaths } : {}),
    });
    if (!owner.isCurrentClient()) {
      return null;
    }
    // No dispatched write or recorded failure leaves the caller's draft intact.
    if (!patched && !runtimeConfig.state.lastError) {
      return null;
    }
    if (!patched && owner.isCurrentAgent()) {
      owner.setMessage({
        kind: "error",
        text: runtimeConfig.state.lastError ?? t("modelProviders.configUnavailable"),
      });
    }
    return patched;
  } catch (error) {
    if (!owner.isCurrentClient()) {
      return null;
    }
    if (owner.isCurrentAgent()) {
      owner.setMessage({ kind: "error", text: modelProviderErrorMessage(error) });
    }
    return false;
  } finally {
    if (owner.isCurrentClient() && owner.isCurrentAgent()) {
      owner.setBusy(false);
    }
  }
}

/**
 * Credential writes share config serialization and retain acknowledged success during refresh.
 * A saved key is then checked against its provider while the form stays busy, so the message
 * the user sees is the check's outcome rather than a save receipt for a key that doesn't work.
 */
export async function runModelProviderApiKeyMutation(
  owner: ModelProviderConfigMutationOwner & {
    canMutate: () => boolean;
    refreshProviders: () => Promise<string | null>;
    checkSavedKey: (receipt: { profileId?: string }) => Promise<ModelProviderRowMessage | null>;
  },
  params: {
    client: GatewayBrowserClient;
    agentId: string;
    provider: string;
    apiKey: string;
    success: string;
  },
): Promise<{ ok: false } | { ok: true; warning: string | null; rejected: boolean }> {
  const isCurrent = () => owner.isCurrentClient() && owner.isCurrentAgent();
  owner.setBusy(true);
  owner.setMessage(null);
  try {
    const result = await owner.runtimeConfig.runExternalMutation(
      async (client) => {
        if (client !== params.client) {
          throw new Error(t("modelProviders.requestFailed"));
        }
        const target = { provider: params.provider, agentId: params.agentId };
        const receipt = await client.request<{
          warning?: string;
          billingRouteWarnings?: string[];
          profileId?: string;
        }>("models.authSetApiKey", { ...target, apiKey: params.apiKey });
        invalidateModelAuthStatusRequests(client);
        return receipt;
      },
      { canDispatch: () => isCurrent() && owner.canMutate() },
    );
    if (!isCurrent()) {
      return { ok: false };
    }
    if (!result.ok) {
      owner.setMessage({ kind: "error", text: result.error });
      return { ok: false };
    }
    const warning = await modelProviderMutationWarnings(result, () => owner.refreshProviders());
    if (!isCurrent()) {
      return { ok: false };
    }
    const checked = await owner.checkSavedKey(result.value);
    if (!isCurrent()) {
      return { ok: false };
    }
    const message = checked ?? { kind: "success" as const, text: params.success };
    // Billing notices describe a successful save, so they are shown without holding the form open.
    const billing = result.value.billingRouteWarnings ?? [];
    const warnings = [message.warning, warning, ...billing].filter(Boolean).join(" ");
    owner.setMessage({ ...message, ...(warnings ? { warning: warnings } : {}) });
    return { ok: true, warning, rejected: message.kind === "error" };
  } finally {
    if (isCurrent()) {
      owner.setBusy(false);
    }
  }
}
