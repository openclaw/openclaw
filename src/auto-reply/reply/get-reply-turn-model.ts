import { normalizeMimeType } from "@openclaw/media-core/mime";
import type { ActiveMediaModel } from "../../../packages/media-understanding-common/src/active-model.js";
import { findModelInCatalog } from "../../agents/model-catalog-lookup.js";
import type { ModelCatalogEntry } from "../../agents/model-catalog.types.js";
import { resolveModelRefFromString, type ModelAliasIndex } from "../../agents/model-selection.js";
import { resolveSessionChannelModelOverride } from "../../channels/model-overrides.js";
import { resolveGroupSessionKey } from "../../config/sessions/group.js";
import { loadSessionEntryReadOnly } from "../../config/sessions/session-accessor.js";
import type { OpenClawConfig } from "../../config/types.openclaw.js";
import { isModelSelectionLocked } from "../../sessions/model-overrides.js";
import type { MsgContext } from "../templating.js";
import type { ReplySessionPreprocessingState } from "./session-init.types.js";
import { resolveReplyStoredModelSelection } from "./stored-model-override.js";

export function resolveActiveMediaModel(
  provider: string,
  model: string | undefined,
  catalog: readonly ModelCatalogEntry[] | undefined,
): ActiveMediaModel | undefined {
  return model
    ? { provider, model, api: findModelInCatalog(catalog ?? [], provider, model)?.api }
    : undefined;
}

/**
 * The channel or session override model for an Ogg upload. Media understanding runs before session
 * initialization so spoken commands are read in time; it cannot wait for the final model choice.
 * A later change to a model without Ogg is still covered by the per-attempt upload fallback.
 */
export async function resolveOggReplyModel(params: {
  cfg: OpenClawConfig;
  agentId: string;
  ctx: MsgContext;
  session: ReplySessionPreprocessingState | undefined;
  defaultProvider: string;
  defaultModel: string | undefined;
  aliasIndex: ModelAliasIndex;
  provider: string;
  model: string | undefined;
  hasResolvedTurnModelOverride: boolean;
  catalog: readonly ModelCatalogEntry[] | undefined;
}): Promise<ActiveMediaModel | undefined> {
  const { cfg, agentId, ctx, session, defaultProvider, defaultModel, aliasIndex } = params;
  if (!session || !ctx.media?.some((fact) => normalizeMimeType(fact.contentType) === "audio/ogg")) {
    return undefined;
  }
  const { sessionKey, storePath } = session;
  const sessionEntry = session.sessionEntry ?? { sessionId: "", updatedAt: 0 };
  const locked = isModelSelectionLocked(sessionEntry);
  if (params.hasResolvedTurnModelOverride) {
    return locked
      ? resolveActiveMediaModel(defaultProvider, defaultModel, params.catalog)
      : resolveActiveMediaModel(params.provider, params.model, params.catalog);
  }
  const override =
    cfg.channels?.modelByChannel && !locked
      ? resolveSessionChannelModelOverride({
          cfg,
          sessionEntry,
          sessionKey,
          ctx,
          groupResolution: resolveGroupSessionKey(ctx) ?? undefined,
        })
      : null;
  const channel = override
    ? resolveModelRefFromString({ cfg, agentId, raw: override.model, defaultProvider, aliasIndex })
    : null;
  const stored = await resolveReplyStoredModelSelection({
    sessionEntry,
    sessionStore: {},
    loadSessionEntry: (key) => loadSessionEntryReadOnly({ agentId, storePath, sessionKey: key }),
    sessionKey,
    parentSessionKey:
      sessionEntry.parentSessionKey ?? ctx.ModelParentSessionKey ?? ctx.ParentSessionKey,
    defaultProvider,
    defaultModel,
    primaryProvider: channel?.ref.provider ?? defaultProvider,
    primaryModel: channel?.ref.model ?? defaultModel,
    sessionModelSelectionLocked: locked,
    hasResolvedTurnModelOverride: false,
  });
  const ref = stored.modelOverride ??
    (stored.hasEffectiveStoredModelOverride ? undefined : channel?.ref) ?? {
      provider: params.provider,
      model: params.model,
    };
  return resolveActiveMediaModel(ref.provider, ref.model, params.catalog);
}
