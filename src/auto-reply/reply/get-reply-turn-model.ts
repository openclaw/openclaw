import type { ActiveMediaModel } from "../../../packages/media-understanding-common/src/active-model.js";
import { findModelInCatalog } from "../../agents/model-catalog-lookup.js";
import type { ModelCatalogEntry } from "../../agents/model-catalog.types.js";
import {
  resolveEffectiveModelFallbacks,
  sessionModelFallbackSelection,
} from "../../agents/model-selection-config.js";
import { resolveFallbackModelSelection } from "../../agents/model-selection-resolve.js";
import {
  resolveModelRefFromString,
  type ModelAliasIndex,
  type ModelRef,
} from "../../agents/model-selection.js";
import { createModelVisibilityPolicy } from "../../agents/model-visibility-policy.js";
import type { PreparedOperatorModelPolicy } from "../../agents/operator-model-policy.types.js";
import { resolveSessionModelRef } from "../../agents/session-model-ref.js";
import { resolveEffectiveAgentRuntime } from "../../agents/thinking-runtime.js";
import { normalizeChatType } from "../../channels/chat-type.js";
import { resolveSessionChannelModelOverride } from "../../channels/model-overrides.js";
import { resolveSessionParentSessionKey } from "../../channels/plugins/session-conversation.js";
import { resolveAgentModelFallbackValues } from "../../config/model-input.js";
import { resolveGroupSessionKey } from "../../config/sessions/group.js";
import { resolveSessionModelOverrideSource } from "../../config/sessions/model-override-provenance.js";
import type { SessionEntry } from "../../config/sessions/types.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { normalizeMediaFacts, resolveMediaFactKind } from "../../media/media-facts.js";
import { hasGlobalHooks } from "../../plugins/hook-runner-global.js";
import type { RuntimeMsgContext as MsgContext } from "../templating.js";
import { resolveSessionResetCommand } from "./session-reset-command.js";

function couldResetSession(cfg: OpenClawConfig, agentId: string, ctx: MsgContext): boolean {
  const resetTriggers = cfg.session?.resetTriggers;
  if (!resetTriggers?.length) {
    return false;
  }
  const chatType = normalizeChatType(ctx.ChatType);
  const commandText = ctx.commandText ?? ctx.CommandBody ?? "";
  const reset = resolveSessionResetCommand({
    cfg,
    agentId,
    ctx,
    isGroup: Boolean((chatType && chatType !== "direct") || resolveGroupSessionKey(ctx)),
    commandText,
    rawText: ctx.rawText ?? ctx.RawBody ?? commandText,
    resetTriggers,
    resetAuthorized: true,
  });
  return reset.matchedResetTriggerLower !== undefined;
}

export function resolveActiveMediaModel(
  provider: string,
  model: string | undefined,
  catalog: readonly ModelCatalogEntry[] | undefined,
): ActiveMediaModel | undefined {
  return model
    ? { provider, model, api: findModelInCatalog(catalog ?? [], provider, model)?.api }
    : undefined;
}

export function resolveReplyChannelModel(
  params: Parameters<typeof resolveSessionChannelModelOverride>[0] & {
    agentId: string;
    aliasIndex: ModelAliasIndex;
    defaultProvider: string;
    hasTurnOverride: boolean;
  },
) {
  if (
    !params.cfg.channels?.modelByChannel ||
    params.hasTurnOverride ||
    params.sessionEntry?.modelSelectionLocked
  ) {
    return null;
  }
  const override = resolveSessionChannelModelOverride(params);
  return override
    ? resolveModelRefFromString({
        cfg: params.cfg,
        agentId: params.agentId,
        raw: override.model,
        defaultProvider: params.defaultProvider,
        aliasIndex: params.aliasIndex,
      })
    : null;
}

export function resolvePreprocessingReplyModels(params: {
  cfg: OpenClawConfig;
  agentId: string;
  sessionKey?: string;
  sessionEntry?: SessionEntry;
  ctx: MsgContext;
  hasInlineImages?: boolean;
  aliasIndex: ModelAliasIndex;
  defaultProvider: string;
  defaultModel?: string;
  turnModel?: ModelRef;
  producingRunModel?: ModelRef;
  operatorModelPolicy?: PreparedOperatorModelPolicy;
}): ModelRef[] | undefined {
  const { cfg, agentId, sessionKey, sessionEntry, ctx, aliasIndex, defaultProvider } = params;
  if (
    // Other media in the message can push the video out of the reply request.
    params.producingRunModel ||
    params.hasInlineImages ||
    normalizeMediaFacts(ctx.media).some((fact) => resolveMediaFactKind(fact) !== "video") ||
    hasGlobalHooks("before_model_resolve") ||
    hasGlobalHooks("before_model_request") ||
    couldResetSession(cfg, agentId, ctx) ||
    (cfg.channels?.modelByChannel && !sessionEntry && !sessionKey) ||
    (params.turnModel && sessionEntry?.modelSelectionLocked) ||
    ctx.ModelParentSessionKey ||
    ctx.ParentSessionKey ||
    sessionEntry?.parentSessionKey ||
    // A thread key can supply a parent whose saved model the reply inherits.
    resolveSessionParentSessionKey(sessionKey) ||
    /(?:^|\s)\/\w/.test(ctx.CommandBody ?? "")
  ) {
    return undefined;
  }
  const override = sessionModelFallbackSelection(sessionEntry);
  if (
    override.modelOverrideSource === "auto" ||
    // A recovered fallback has no source, and the reply may try its primary model first.
    resolveSessionModelOverrideSource(sessionEntry) === "auto"
  ) {
    return undefined;
  }
  const channel = cfg.channels?.modelByChannel
    ? resolveReplyChannelModel({
        cfg,
        agentId,
        aliasIndex,
        defaultProvider,
        sessionEntry,
        sessionKey,
        ctx,
        groupResolution: resolveGroupSessionKey(ctx) ?? undefined,
        hasTurnOverride: Boolean(params.turnModel),
      })
    : null;
  const selected =
    params.turnModel ??
    (override.hasSessionModelOverride
      ? resolveSessionModelRef(cfg, sessionEntry, agentId)
      : (channel?.ref ??
        (params.defaultModel
          ? { provider: defaultProvider, model: params.defaultModel }
          : undefined)));
  if (!selected) {
    return undefined;
  }
  // The reply discards a model that the agent's model policy no longer allows.
  const visibility = createModelVisibilityPolicy({
    cfg,
    catalog: [],
    agentId,
    defaultProvider,
    ...(params.defaultModel
      ? { defaultModel: { provider: defaultProvider, model: params.defaultModel } }
      : {}),
  });
  if (!visibility.allows(selected)) {
    return undefined;
  }
  const fallbacksOverride = resolveEffectiveModelFallbacks({
    cfg,
    agentId,
    sessionKey,
    selectedModel: selected,
    selectionContext: "chat",
    ...sessionModelFallbackSelection(sessionEntry, selected),
    modelSelectionLocked: sessionEntry?.modelSelectionLocked,
  });
  const fallbacks =
    fallbacksOverride ?? resolveAgentModelFallbackValues(cfg.agents?.defaults?.model);
  const models: ModelRef[] = [{ provider: selected.provider, model: selected.model }];
  for (const raw of fallbacks) {
    const ref = resolveModelRefFromString({ cfg, agentId, raw, defaultProvider, aliasIndex })?.ref;
    if (!ref) {
      return undefined;
    }
    models.push(ref);
  }
  // Inherited routes also try the configured primary after the requested model.
  if (fallbacksOverride === undefined) {
    const { primary } = resolveFallbackModelSelection({
      cfg,
      agentId,
      allowPluginNormalization: false,
    });
    if (
      primary &&
      !models.some((ref) => ref.provider === primary.provider && ref.model === primary.model)
    ) {
      models.push({ provider: primary.provider, model: primary.model });
    }
  }
  // A role that forbids one of these models makes the reply switch to another one later.
  if (
    params.operatorModelPolicy &&
    !models.every((ref) => params.operatorModelPolicy?.allows(ref))
  ) {
    return undefined;
  }
  // Only the built-in runtime attaches the original video.
  const builtIn = models.every(
    ({ provider, model }) =>
      resolveEffectiveAgentRuntime({
        cfg,
        provider,
        modelId: model,
        agentId,
        sessionKey,
        sessionEntry,
      }) === "openclaw",
  );
  return builtIn ? models : undefined;
}
