import type { GatewayBrowserClient } from "../../api/gateway.ts";
import type { FastMode, ModelsProbeResult } from "../../api/types.ts";
import type { ApplicationContext } from "../../app/context.ts";
import { hasOperatorAdminAccess } from "../../app/operator-access.ts";
import { t } from "../../i18n/index.ts";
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
import type {
  DefaultModelSelection,
  DefaultsDraft,
  ModelBehaviorConfig,
  ModelRuntimeEdit,
} from "./data.ts";

export type ModelDefaultsSaveField = "thinking" | "fastMode" | "defaults";
export type ModelRuntimePick = { id: string; base: string };
export type DefaultsEdit =
  | Partial<DefaultsDraft>
  | ((current: DefaultsDraft) => Partial<DefaultsDraft>);

function replaceFirstFallback(fallbacks: string[], model: string | null): string[] {
  return model ? [model, ...fallbacks.slice(1).filter((fallback) => fallback !== model)] : [];
}

export function modelDefaultsActions(
  _getDefaults: () => DefaultModelSelection & {
    runtimeEdits?: Record<string, ModelRuntimeEdit>;
  },
  stageDefaults: (edit: DefaultsEdit, field?: ModelDefaultsSaveField) => void,
) {
  function runtimePatch(
    current: DefaultModelSelection & { runtimeEdits?: Record<string, ModelRuntimeEdit> },
    model: string,
    pick?: ModelRuntimePick,
  ): Partial<DefaultsDraft> {
    if (!pick) {
      return {};
    }
    const runtimes = current.runtimes;
    const prior = runtimes?.[model];
    const previous = prior?.id ?? pick.base;
    const choices = prior?.pickerRuntimes;
    const pickerRuntimes =
      previous !== pick.id && choices?.includes(pick.id) && !choices.includes(previous)
        ? choices.map((id) => (id === pick.id ? previous : id))
        : undefined;
    const existingEdit = current.runtimeEdits?.[model];
    const effectivePickerRuntimes = pickerRuntimes ?? existingEdit?.pickerRuntimes;
    const changed: ModelRuntimeEdit = {
      id: pick.id,
      ...(effectivePickerRuntimes ? { pickerRuntimes: effectivePickerRuntimes } : {}),
    };
    return {
      runtimes: { [model]: { ...prior, ...changed } },
      runtimeEdits: { [model]: changed },
    };
  }
  return {
    onPrimaryChange: (model: string, runtime?: ModelRuntimePick) => {
      stageDefaults((current) => ({
        ...runtimePatch(current, model, runtime),
        primary: model,
        fallbacks: current.fallbacks.filter((fallback) => fallback !== model),
      }));
    },
    onFallbackChange: (model: string | null, runtime?: ModelRuntimePick) => {
      stageDefaults((current) => ({
        ...(model ? runtimePatch(current, model, runtime) : {}),
        fallbacks: replaceFirstFallback(current.fallbacks, model),
      }));
    },
    onUtilityChange: (model: string | null) =>
      stageDefaults((current) => ({
        utilityModel: withModelSettingPrimary(current.utilityModel, model),
      })),
    onUtilityFallbackChange: (model: string | null) => {
      stageDefaults((current) => {
        const primary = modelSettingPrimary(current.utilityModel);
        return {
          utilityModel: {
            ...(primary !== undefined ? { primary } : {}),
            fallbacks: replaceFirstFallback(modelSettingFallbacks(current.utilityModel), model),
          },
        };
      });
    },
    onDecisionChange: (model: string | null) => stageDefaults({ decisionModel: model }),
    onSubagentChange: (model: string | null) => {
      stageDefaults((current) => {
        const subagent = current.subagentModel;
        const fallbacks = typeof subagent === "object" ? subagent?.fallbacks : undefined;
        return {
          subagentModel: fallbacks
            ? { ...(model !== null ? { primary: model } : {}), fallbacks }
            : model,
        };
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

const DEFAULT_MODELS_REPLACE_PATHS = [
  "agents.defaults.model.fallbacks",
  "agents.defaults.utilityModel.fallbacks",
];

const PROBE_STATUS_PRIORITY: readonly ModelsProbeResult["status"][] = [
  "auth",
  "billing",
  "rate_limit",
  "timeout",
  "format",
  "no_model",
  "unknown",
  "skipped",
];

export function mergeProbeResults(cardId: string, results: ModelsProbeResult[]): ModelsProbeResult {
  if (results.length === 1) {
    return results[0]!;
  }
  const status = results.some((result) => result.status === "ok")
    ? "ok"
    : (PROBE_STATUS_PRIORITY.find((candidate) =>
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
  kind: "success" | "info" | "warning" | "error";
  text: string;
  warning?: string;
  help?: { url: string; label: string };
};

export function modelProviderConfigBusy(
  context: ApplicationContext,
  options?: { ignoreSaving?: boolean },
): boolean {
  const runtimeState = context.runtimeConfig.state;
  const update = context.overlays.snapshot;
  return (
    runtimeState.configLoading ||
    (!options?.ignoreSaving && runtimeState.configSaving) ||
    runtimeState.configApplying ||
    update.updateRunning ||
    update.updateReconciliationPending
  );
}

type ModelProviderConfigMutation = {
  raw: Record<string, unknown>;
  note: string;
  replacePaths?: string[];
  isSuperseded?: () => boolean;
};

export function applyDefaultsPatches(
  base: DefaultsDraft,
  edits: readonly DefaultsEdit[],
): DefaultsDraft {
  const next: DefaultsDraft = { ...base };
  for (const edit of edits) {
    const patch = typeof edit === "function" ? edit(next) : edit;
    const runtimes =
      patch.runtimes || next.runtimes ? { ...next.runtimes, ...patch.runtimes } : undefined;
    const runtimeEdits =
      patch.runtimeEdits || next.runtimeEdits
        ? { ...next.runtimeEdits, ...patch.runtimeEdits }
        : undefined;
    Object.assign(next, patch);
    if (runtimes) {
      next.runtimes = runtimes;
    }
    if (runtimeEdits) {
      next.runtimeEdits = runtimeEdits;
    }
  }
  return next;
}

type ModelProviderConfigMutationOwner = {
  runtimeConfig: RuntimeConfigCapability;
  isCurrentClient: () => boolean;
  isCurrentAgent: () => boolean;
  setBusy: (busy: boolean) => void;
  setMessage: (message: ModelProviderRowMessage | null) => void;
};

export function buildModelProviderDefaultsMutation(
  params: DefaultsDraft,
): ModelProviderConfigMutation {
  const runtimeEntries = Object.entries(params.runtimeEdits ?? {});
  const runtimeModels = runtimeEntries.length
    ? {
        models: Object.fromEntries(
          runtimeEntries.map(([model, edit]) => [
            model,
            {
              agentRuntime: { id: edit.id },
              ...(edit.pickerRuntimes ? { pickerRuntimes: edit.pickerRuntimes } : {}),
            },
          ]),
        ),
      }
    : {};
  const runtimeReplacePaths = runtimeEntries.flatMap(([model, edit]) =>
    edit.pickerRuntimes ? [`agents.defaults.models.${model}.pickerRuntimes`] : [],
  );
  return {
    raw: {
      agents: {
        defaults: {
          ...runtimeModels,
          ...(params.primary
            ? {
                model:
                  params.fallbacks.length > 0
                    ? { primary: params.primary, fallbacks: [...params.fallbacks] }
                    : params.primary,
              }
            : {}),
          utilityModel: modelSettingPatch(params.utilityModel),
          ...(params.decisionModel !== undefined ? { decisionModel: params.decisionModel } : {}),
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
    replacePaths: runtimeReplacePaths.length
      ? [...DEFAULT_MODELS_REPLACE_PATHS, ...runtimeReplacePaths]
      : DEFAULT_MODELS_REPLACE_PATHS,
  };
}

export function runModelProviderDefaultsMutation(
  context: ApplicationContext,
  gateway: Pick<GatewayPageBinding, "capture" | "isCurrent">,
  owner: Omit<ModelProviderConfigMutationOwner, "runtimeConfig" | "isCurrentClient"> & {
    defaults: DefaultsDraft;
    busy: boolean;
    isSuperseded?: () => boolean;
  },
): Promise<boolean | null> {
  const scope = gateway.capture();
  if (
    !scope ||
    owner.busy ||
    modelProviderConfigMutationBlockedReason(context) ||
    modelProviderConfigBusy(context)
  ) {
    return Promise.resolve(null);
  }
  return runModelProviderConfigMutation(
    {
      runtimeConfig: context.runtimeConfig,
      isCurrentClient: () => gateway.isCurrent(scope),
      isCurrentAgent: owner.isCurrentAgent,
      setBusy: owner.setBusy,
      setMessage: owner.setMessage,
    },
    {
      ...buildModelProviderDefaultsMutation(owner.defaults),
      ...(owner.isSuperseded ? { isSuperseded: owner.isSuperseded } : {}),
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
      ...(params.isSuperseded ? { isSuperseded: params.isSuperseded } : {}),
    });
    if (!owner.isCurrentClient()) {
      return null;
    }
    if (!patched && !runtimeConfig.state.lastError && !params.isSuperseded?.()) {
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
    profileId?: string;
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
        const { provider, agentId, profileId, apiKey } = params;
        const receipt = await client.request<{
          warning?: string;
          billingRouteWarnings?: string[];
          profileId?: string;
        }>("models.authSetApiKey", { provider, agentId, profileId, apiKey });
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
