import {
  normalizeOptionalLowercaseString,
  normalizeOptionalString,
} from "@openclaw/normalization-core/string-coerce";
import { resolveAuthStorePathForDisplayAsync } from "../../agents/auth-profiles/paths.js";
import { resolveConfiguredModelEntries } from "../../agents/configured-model-entries.js";
import { dedupeModelCatalogEntries } from "../../agents/model-selection-shared.js";
import {
  type ModelAliasIndex,
  buildConfiguredModelCatalog,
  modelKey,
  normalizeProviderId,
} from "../../agents/model-selection.js";
import {
  createModelVisibilityPolicy,
  RUNTIME_MODEL_VISIBILITY_NORMALIZATION,
} from "../../agents/model-visibility-policy.js";
import { resolveEffectiveAgentRuntime } from "../../agents/thinking-runtime.js";
import { getChannelPlugin } from "../../channels/plugins/index.js";
import type { InternalSessionEntry } from "../../config/sessions.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { readSessionFallbackModelAsync } from "../../status/session-fallback-model.js";
import { shortenHomePath } from "../../utils.js";
import { resolveSelectedAndActiveModel } from "../model-runtime.js";
import { resolveSupportedThinkingLevel } from "../thinking.js";
import type { ThinkingCatalogEntry } from "../thinking.shared.js";
import type { ReplyPayload } from "../types.js";
import { resolveModelsCommandReply } from "./commands-models.js";
import type { InlineDirectives } from "./directive-handling.parse.js";
import type { ThinkLevel } from "./directives.js";

type ModelPickerCatalogEntry = { provider: string; id: string; name?: string };

async function describeCurrentModel(params: {
  cfg: OpenClawConfig;
  activeAgentId: string;
  provider: string;
  model: string;
  sessionKey?: string;
  storePath?: string;
  sessionEntry?: InternalSessionEntry;
}): Promise<string[]> {
  const modelParams = {
    selectedProvider: params.provider,
    selectedModel: params.model,
    sessionEntry: params.sessionEntry,
  };
  const completedModel = await readSessionFallbackModelAsync({
    ...modelParams,
    config: params.cfg,
    sessionScope: {
      agentId: params.activeAgentId,
      sessionKey: params.sessionKey,
      storePath: params.storePath,
    },
  });
  const modelRefs = resolveSelectedAndActiveModel({
    ...modelParams,
    sessionEntry: completedModel ?? params.sessionEntry,
  });
  return [
    `Current: ${modelRefs.selected.label}${modelRefs.activeDiffers ? " (selected)" : ""}`,
    modelRefs.activeDiffers ? `Active: ${modelRefs.active.label} (runtime)` : null,
  ].filter((line): line is string => Boolean(line));
}

export async function maybeHandleModelDirectiveInfo(params: {
  directives: InlineDirectives;
  cfg: OpenClawConfig;
  agentDir: string;
  activeAgentId: string;
  provider: string;
  /** Undefined when nothing configured or selected a model. */
  model: string | undefined;
  defaultProvider: string;
  defaultModel: string | undefined;
  aliasIndex: ModelAliasIndex;
  allowedModelCatalog: Array<{ provider: string; id?: string; name?: string }>;
  currentThinkLevel: ThinkLevel;
  thinkingCatalog?: ThinkingCatalogEntry[];
  runtimePolicySessionKey?: string;
  sessionKey?: string;
  storePath?: string;
  resetModelOverride: boolean;
  workspaceDir?: string;
  surface?: string;
  sessionEntry?: InternalSessionEntry;
}): Promise<ReplyPayload | undefined> {
  if (!params.directives.hasModelDirective) {
    return undefined;
  }

  const directive = normalizeOptionalLowercaseString(params.directives.rawModelDirective);
  const isLiteralModelDirective = params.directives.modelDirectiveSource !== "alias";
  const wantsStatus = isLiteralModelDirective && directive === "status";
  const wantsSummary = isLiteralModelDirective && !directive;
  const wantsLegacyList = isLiteralModelDirective && directive === "list";
  if (!wantsSummary && !wantsStatus && !wantsLegacyList) {
    return undefined;
  }

  if (params.directives.rawModelProfile) {
    return { text: "Auth profile override requires a model selection.", isError: true };
  }
  if (params.directives.rawModelRuntime) {
    return { text: "Runtime override requires a model selection.", isError: true };
  }
  if (params.directives.modelScope) {
    const scopeLabel =
      params.directives.modelScope === "session"
        ? "Session-only"
        : params.directives.modelScope === "agent"
          ? "Agent"
          : "Global";
    return {
      text: `${scopeLabel} scope requires a model selection.`,
      isError: true,
    };
  }

  if (wantsLegacyList) {
    const reply = await resolveModelsCommandReply({
      cfg: params.cfg,
      commandBodyNormalized: "/models",
      surface: params.surface,
      currentModel: params.model ? `${params.provider}/${params.model}` : undefined,
      agentId: params.activeAgentId,
      agentDir: params.agentDir,
      workspaceDir: params.workspaceDir,
      sessionEntry: params.sessionEntry,
    });
    return reply ?? { text: "No models available." };
  }

  const selectedModel = params.model;
  const lines = selectedModel
    ? await describeCurrentModel({ ...params, model: selectedModel })
    : ["Current: not configured"];
  if (wantsSummary && selectedModel) {
    const thinkingRuntime = resolveEffectiveAgentRuntime({
      cfg: params.cfg,
      provider: params.provider,
      modelId: selectedModel,
      agentId: params.activeAgentId,
      sessionKey: params.runtimePolicySessionKey,
      sessionEntry: params.sessionEntry,
    });
    const effectiveThinkLevel = resolveSupportedThinkingLevel({
      provider: params.provider,
      model: selectedModel,
      level: params.currentThinkLevel,
      catalog: params.thinkingCatalog,
      agentRuntime: thinkingRuntime,
    });
    const commandPlugin = params.surface ? getChannelPlugin(params.surface) : null;
    const channelData = commandPlugin?.commands?.buildModelBrowseChannelData?.();
    const instructions = channelData
      ? [
          "Tap below to select a model, or use:",
          "/model <provider/model> -s for this session only",
          "/model <provider/model> -a to update this agent's default",
          "/model <provider/model> -g to update the global default",
          "/model <provider/model> --runtime <runtime> -s to switch harnesses",
          "/model status for details",
        ]
      : [
          "Session: /model <provider/model> -s",
          "Agent default: /model <provider/model> -a",
          "Global default: /model <provider/model> -g",
          "Runtime: /model <provider/model> --runtime <runtime> -s",
          "Browse: /models (providers) or /models <provider> (models)",
          "More: /model status",
        ];
    return {
      text: [
        ...lines,
        `Think: ${effectiveThinkLevel} (change with /think <level>)`,
        ...instructions,
      ].join("\n"),
      ...(channelData ? { channelData } : {}),
    };
  }

  const configured = resolveConfiguredModelEntries({
    cfg: params.cfg,
    defaultProvider: params.defaultProvider,
    defaultModel: params.defaultModel,
    agentId: params.activeAgentId,
    aliasIndex: params.aliasIndex,
    ...RUNTIME_MODEL_VISIBILITY_NORMALIZATION,
  });
  const catalog = dedupeModelCatalogEntries([
    ...params.allowedModelCatalog.flatMap((entry) => {
      const id = normalizeOptionalString(entry.id);
      const provider = normalizeProviderId(entry.provider);
      return id && provider ? [{ provider, id, name: entry.name ?? id }] : [];
    }),
    ...configured.entries.map(({ ref }) => ({
      provider: ref.provider,
      id: ref.model,
      name: ref.model,
    })),
  ]);
  const pickerCatalog = createModelVisibilityPolicy({
    cfg: params.cfg,
    agentId: params.activeAgentId,
    defaultProvider: params.defaultProvider,
    defaultModel: configured.defaultRef,
    catalog,
    ...RUNTIME_MODEL_VISIBILITY_NORMALIZATION,
  }).allowedCatalog;
  if (pickerCatalog.length === 0) {
    return { text: "No models available." };
  }

  const { loadPreparedModelCatalogView } = await import("../../agents/model-catalog-view.js");
  const prepared = await loadPreparedModelCatalogView({
    kind: "status",
    config: params.cfg,
    agentId: params.activeAgentId,
    agentDir: params.agentDir,
    workspaceDir: params.workspaceDir,
    entries: pickerCatalog,
    sessionEntry: params.sessionEntry,
  });
  const authByProvider = prepared.providerAuthLabels;

  lines.push(
    `Default: ${params.defaultModel ? `${params.defaultProvider}/${params.defaultModel}` : "not configured"}`,
    `Agent: ${params.activeAgentId}`,
    `Auth store: ${shortenHomePath(await resolveAuthStorePathForDisplayAsync(params.agentDir))}`,
  );
  if (params.resetModelOverride) {
    lines.push(`(previous selection reset to default)`);
  }

  const configuredKeys = new Set(
    buildConfiguredModelCatalog({ cfg: params.cfg }).map((entry) =>
      modelKey(entry.provider, entry.id),
    ),
  );
  const wrapperKeys = new Set(
    pickerCatalog.flatMap((entry) => {
      const id = normalizeOptionalString(entry.id) ?? "";
      const slash = id.indexOf("/");
      if (slash <= 0) {
        return [];
      }
      const nestedProvider = normalizeProviderId(id.slice(0, slash));
      const nestedModel = normalizeOptionalString(id.slice(slash + 1));
      return nestedProvider && nestedModel && nestedProvider !== normalizeProviderId(entry.provider)
        ? [modelKey(nestedProvider, nestedModel)]
        : [];
    }),
  );
  const byProvider = new Map<string, ModelPickerCatalogEntry[]>();
  for (const entry of pickerCatalog) {
    const provider = normalizeProviderId(entry.provider);
    if (wrapperKeys.size > 0) {
      const key = modelKey(provider, normalizeOptionalString(entry.id) ?? "");
      const authLabel = authByProvider.get(provider);
      // Explicit no-auth changes the diagnostic, not which wrapper shadows are hidden.
      if (
        !configuredKeys.has(key) &&
        (authLabel === "missing" || authLabel === `none (models.providers.${provider}.auth)`) &&
        wrapperKeys.has(key)
      ) {
        continue;
      }
    }
    const models = byProvider.get(provider) ?? [];
    models.push(entry);
    byProvider.set(provider, models);
  }

  for (const [provider, models] of byProvider) {
    const authLabel = authByProvider.get(provider) ?? "missing";
    const endpoint = prepared.providerEndpoints.get(provider);
    const endpointSuffix = endpoint?.endpoint
      ? ` endpoint: ${endpoint?.endpoint}`
      : " endpoint: default";
    const apiSuffix = endpoint?.api ? ` api: ${endpoint?.api}` : "";
    lines.push("");
    lines.push(`[${provider}]${endpointSuffix}${apiSuffix} auth: ${authLabel}`);
    for (const entry of models) {
      const label = `${provider}/${entry.id}`;
      const aliases = params.aliasIndex.byKey.get(label);
      const aliasSuffix = aliases && aliases.length > 0 ? ` (${aliases.join(", ")})` : "";
      lines.push(`  • ${label}${aliasSuffix}`);
    }
  }
  return { text: lines.join("\n") };
}
